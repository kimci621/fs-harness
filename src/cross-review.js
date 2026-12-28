// Мягкий шаг кросс-ревью перед пушем: личный скилл владельца my-review через claude -p.
// Решение владельца (2026-12-21): падение шага пуш не блокирует — наружу уходит {ok:false, skipped}.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { saveArtifact } from './agent/journal.js';
import { gitInTurn } from './checks.js';
import { CliError } from './errors.js';
import { activeLimit, isPlanLimit, limitLine, limitUntil, rememberLimit } from './limits.js';

const execFileAsync = promisify(execFile);

// 20 минут: скилл гоняет панель внешних ревьюеров, это долго.
export const CROSS_REVIEW_TIMEOUT_MS = 20 * 60 * 1000;
export const MIN_CHANGED_LINES = 30;

export function isSignificant({ changedLines = 0, newFiles = 0, minChangedLines = MIN_CHANGED_LINES } = {}) {
  return newFiles > 0 || changedLines >= minChangedLines;
}

// Свои коммиты рана = первые родители base..head без merge-коммитов:
// merge целевой ветки приносит чужое вторым родителем и в счёт не идёт.
const OWN_COMMITS = ['--first-parent', '--no-merges', '--format='];

// Тот же счёт, но по готовому тексту диффа: у conflict работа агента лежит внутри мерж-коммита,
// и журналом коммитов её не достать — дифф решения уже посчитан (resolutionScope).
export function diffStat(diff) {
  let changedLines = 0;
  let newFiles = 0;
  // Заголовки ---/+++ отличаем по месту в патче, а не по префиксу: удалённая строка «---»
  // выглядит как «----», и по префиксу её съело бы. Считаем только внутри ханка (после @@).
  let inHunk = false;
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('diff --git')) inHunk = false;
    else if (line.startsWith('@@')) inHunk = true;
    else if (!inHunk) { if (line.startsWith('new file mode')) newFiles += 1; }
    else if (line.startsWith('+') || line.startsWith('-')) changedLines += 1;
    // «\ No newline at end of file» и пустая строка-хвост ханк не закрывают, а вот
    // всё остальное без ведущего пробела — уже следующая секция патча.
    else if (line && !line.startsWith(' ') && !line.startsWith('\\')) inHunk = false;
  }
  return { changedLines, newFiles };
}

// Падение git наружу громкое: тихий ноль здесь молча пропустил бы кросс-ревью.
export function ownDiffStat(git, { base, head = 'HEAD', cwd } = {}) {
  const range = `${base}..${head}`;
  const numstat = git(['log', ...OWN_COMMITS, '--numstat', range], cwd);
  let changedLines = 0;
  // ponytail: счёт по коммитам, а не по итоговому диффу — строка, правленная дважды, считается дважды.
  // Точнее был бы diff base..head, но тогда merge целевой ветки не выкинуть через --first-parent.
  for (const line of numstat.split('\n')) {
    const [added, deleted] = line.split('\t');
    // Бинарные файлы git печатает как «-\t-\tпуть»: в строках их не посчитать.
    if (added === '-' || !line.trim()) continue;
    changedLines += Number(added || 0) + Number(deleted || 0);
  }
  const names = git(['log', ...OWN_COMMITS, '--name-only', '--diff-filter=A', range], cwd);
  // ponytail: файл, добавленный и удалённый внутри рана, остаётся в счёте новых.
  // Апгрейд — сверять с `git diff --name-status base..head`, если порог начнёт врать на практике.
  const added = new Set(names.split('\n').map((l) => l.trim()).filter(Boolean));
  return { changedLines, newFiles: added.size };
}

// execImpl инжектируется: сюда может прилететь что угодно, включая не-Error.
export function skipReason(err, bin = 'claude') {
  if (!err || typeof err !== 'object') return String(err ?? '').trim() || 'неизвестная ошибка запуска';
  // Обрыв проверяем до killed: abort тоже ставит killed, и иначе остановка демона звалась бы таймаутом.
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return 'остановка демона';
  if (err.killed || err.signal === 'SIGTERM') return 'таймаут';
  if (err.code === 'ENOENT') return `нет ${bin} в PATH`;
  // message у execFile — это «Command failed: claude -p /my-review», причина лежит в stderr.
  const detail = String(err.stderr ?? '').trim() || String(err.message ?? '').trim();
  const exit = typeof err.code === 'number' ? ` (код выхода ${err.code})` : '';
  return `${detail.slice(-300) || 'ошибка запуска'}${exit}`;
}

// work - границы работы рана. Отдельно от /my-review: слова после него скилл читает как имя ревьюера.
const scopeArgs = (work) => (work ? ['--append-system-prompt', `Твоя работа здесь - только ${work}. Баги, которые внесла она, чини. Всё, что было в ветке раньше или пришло из цели, не правь, даже если там баг: такие находки только перечисли в ответе.`] : []);

export async function runCrossReview({ cwd, work, timeoutMs = CROSS_REVIEW_TIMEOUT_MS, execImpl = execFileAsync, signal } = {}) {
  try {
    const { stdout } = await execImpl('claude', ['-p', '--model', 'claude-opus-5-6', '--effort', 'high', ...scopeArgs(work), '/my-review'], {
      cwd,
      timeout: timeoutMs,
      // Сигнал рана: человек гасит fsh up — двадцатиминутный claude умирает вместе с демоном.
      signal,
      maxBuffer: 20 * 1024 * 1024,
      // stdin закрыт: с открытым pipe `claude -p` ждёт ввода и висит до таймаута.
      // ponytail: SIGTERM по таймауту убивает только claude, запущенные им ревьюеры остаются
      // сиротами. Лечится группой процессов (detached + kill(-pid)), но своим killSignal
      // execFile этого не умеет — апгрейд через spawn, когда сироты начнут мешать.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: String(stdout ?? '').trim() };
  } catch (err) {
    return { ok: false, skipped: skipReason(err) };
  }
}

// Панель ревьюеров скилла живёт на моделях opencode. Без них он висит до таймаута, поэтому сначала
// короткий вопрос одной из этих моделей. Решение владельца (2026-12-23): нет ответа - ревью пропускаем.
const PROBE = ['run', '--archived', '--agent', 'plan', '-m', 'opencode-go/deepseek-v4.1-flash#high', 'Ответь одним словом: OK'];
export async function opencodeOff({ execImpl = execFileAsync, signal, limitsRoot } = {}) {
  const known = limitsRoot && activeLimit('opencode', { root: limitsRoot });
  if (known) return `opencode на лимите: ${known.text}`;
  try {
    await execImpl('opencode', PROBE, { cwd: tmpdir(), timeout: 60_000, signal });
    return null;
  } catch (err) {
    const said = stripVTControlCharacters(`${err.stderr ?? ''}\n${err.stdout ?? ''}`);
    if (limitsRoot && isPlanLimit(said)) rememberLimit('opencode', { until: limitUntil(said), text: limitLine(said) }, { root: limitsRoot });
    return `opencode недоступен: ${stripVTControlCharacters(skipReason(err, 'opencode')).trim().split('\n').at(-1)}`;
  }
}

export async function reviewIfOpencode({ cwd, work, execImpl, signal, limitsRoot } = {}) {
  const skipped = await opencodeOff({ execImpl, signal, limitsRoot });
  return skipped ? { ok: false, skipped } : runCrossReview({ cwd, work, execImpl, signal });
}

// Пути, которые изменил кросс-ревью, из `git status --porcelain -z`. Именно пути, а не
// `git add -A`: правило проекта запрещает заметать в коммит всё подряд. В записи о
// переименовании (R/C) путей два — новый, потом старый, и в коммит нужны оба.
export function changedPaths(git, dir) {
  // -uall обязателен: без него git схлопывает неотслеживаемый каталог в одну запись «.claude/»,
  // и дальше это уходит в add и в hash-object как путь, которого нет.
  const items = git(['status', '--porcelain', '-uall', '-z'], dir).split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < items.length; i++) {
    // Статус — два знака и пробел, но у первой записи ведущий пробел съедает trim вывода git,
    // поэтому границу ищем регуляркой, а не фиксированным срезом.
    const m = /^(.{1,2}) (.+)$/s.exec(items[i]);
    if (!m) continue;
    paths.push(m[2]);
    if (/[RC]/.test(m[1])) paths.push(items[++i]);
  }
  return paths;
}

// Отпечаток грязного worktree: путь → хэш содержимого (удалённый файл — null). По разнице
// двух отпечатков видно, что правил скилл кросс-ревью, а что было мусором агента и им и осталось.
export function dirtyFingerprint(git, dir) {
  // ponytail: все пути одной командой — на грязном worktree в тысячи файлов упрёмся в ARG_MAX.
  // Апгрейд — батчами по сотне, если такое встретится.
  const paths = changedPaths(git, dir);
  const present = paths.filter((p) => existsSync(path.join(dir, p)));
  const hashes = present.length ? git(['hash-object', '--', ...present], dir).split('\n') : [];
  const map = new Map(paths.map((p) => [p, null]));
  present.forEach((p, i) => map.set(p, hashes[i]));
  return map;
}

// Кросс-ревью (skill my-review) — мягкий шаг перед фактами: его правки обязаны пройти
// checks и судью, поэтому он идёт до них, а свои изменения мы коммитим сами (скилл не коммитит).
// Падение git или самого скилла пуш не блокирует, но и тихо не проходит: причина уходит
// в факты, в тред и в вердикт судьи.
// statOf — чем мерить свою работу рана. Дефолт (journal своих коммитов) верен для threads и
// urgent-fix; conflict передаёт свой: его решение живёт внутри мерж-коммита.
export async function crossReviewStep({ ws, cfg, say, runImpl = reviewIfOpencode, statOf, signal, run, work, limitsRoot }) {
  let stat;
  try {
    stat = statOf ? statOf() : ownDiffStat(ws.git, { base: ws.base, cwd: ws.dir });
  } catch (err) {
    say(`⚠ Кросс-ревью не прогнано: ${err.message}`);
    return { ran: false, skipped: err.message };
  }
  if (!isSignificant({ ...stat, minChangedLines: cfg?.review?.minChangedLines })) {
    say(`✓ Правка мелкая (${stat.changedLines} строк, новых файлов ${stat.newFiles}) — кросс-ревью не нужно.`);
    return { ran: false, skipped: null };
  }

  say('🔎 Кросс-ревью (my-review) в worktree…');
  // Что лежало в worktree до скилла и в каком виде: заметки агента и прочий мусор — не его
  // правки, и в коммит, а значит в MR, они попасть не должны. Сравниваем по содержимому, а не
  // по списку путей: файл мог быть грязным до скилла, а скилл правит именно его — такая правка
  // обязана уехать в коммит, иначе находка ревьюера пропадает молча.
  const before = dirtyFingerprint(ws.git, ws.dir);
  const res = await runImpl({ cwd: ws.dir, work, signal, limitsRoot });
  if (!res.ok) {
    say(`⚠ Кросс-ревью не прогнано: ${res.skipped}`);
    return { ran: false, skipped: res.skipped };
  }
  // Скилл правит файлы, но не коммитит: без этого его находки остались бы вне ветки,
  // то есть вне диффа судьи и вне пуша. Коммитим только разницу с тем, что было до него,
  // и никогда .claude/** — судья этих файлов не видит (ACCEPTANCE_PATHSPECS), значит
  // принять их он не мог.
  // Вместе с правкой скилла в коммит уедет и то, что агент не закоммитил в этом же файле.
  // Это честно: дифф и checks снимаются после коммита, значит судья увидит всё целиком.
  const after = dirtyFingerprint(ws.git, ws.dir);
  const touched = [...after.keys()].filter((p) => !p.startsWith('.claude/') && after.get(p) !== before.get(p));
  // Коммит — часть шага, а не отдельная уверенность: pre-commit hook проекта (husky, lint-staged)
  // отказывает, и без этой ловушки CliError из makeGit улетал бы в engine и рубил весь ран.
  // §D: падение шага пуш не останавливает — находки скилла остаются в worktree некоммиченными.
  if (touched.length) {
    try {
      ws.git(['add', '--', ...touched], ws.dir);
      const { code, stdout, stderr } = await gitInTurn(ws, ['commit', '-m', 'fix: правки по кросс-ревью'], { signal });
      if (code !== 0) throw new CliError((stderr || stdout).trim().slice(-500) || `код ${code}`, 1, 'git_failed');
    } catch (err) {
      say(`⚠ Кросс-ревью не прогнано: коммит его правок не прошёл — ${err.message}`);
      return { ran: false, skipped: `коммит правок кросс-ревью не прошёл: ${err.message}` };
    }
    say(`✅ Кросс-ревью внесло правки (${touched.length} файлов) — закоммитил, проверки и судья увидят их.`);
  }
  // Отчёт скилла — в журнал рана (say пишет события рана), а не в факты: судье он не нужен,
  // а двадцать минут чужого вывода раздули бы его payload.
  // Файл читает сессия проверок: неисправленное она переносит в отчёт людям.
  if (res.output && run) saveArtifact(run, 'cross-review.txt', res.output);
  if (res.output) say(`Кросс-ревью:\n${res.output}`);
  return { ran: true, skipped: null };
}
