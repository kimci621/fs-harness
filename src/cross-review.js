// Мягкий шаг кросс-ревью перед пушем: личный скилл владельца my-review через claude -p.
// Решение владельца (2026-12-21): падение шага пуш не блокирует — наружу уходит {ok:false, skipped}.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
export function skipReason(err) {
  if (!err || typeof err !== 'object') return String(err ?? '').trim() || 'неизвестная ошибка запуска';
  if (err.killed || err.signal === 'SIGTERM') return 'таймаут';
  if (err.code === 'ENOENT') return 'нет claude в PATH';
  // message у execFile — это «Command failed: claude -p /my-review», причина лежит в stderr.
  const detail = String(err.stderr ?? '').trim() || String(err.message ?? '').trim();
  const exit = typeof err.code === 'number' ? ` (код выхода ${err.code})` : '';
  return `${detail.slice(-300) || 'ошибка запуска'}${exit}`;
}

export async function runCrossReview({ cwd, timeoutMs = CROSS_REVIEW_TIMEOUT_MS, execImpl = execFileAsync } = {}) {
  try {
    const { stdout } = await execImpl('claude', ['-p', '/my-review'], {
      cwd,
      timeout: timeoutMs,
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
