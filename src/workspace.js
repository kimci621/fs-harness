import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CliError } from './errors.js';

const execFileAsync = promisify(execFile);

// Дефолтный буфер execFileSync — мегабайт, а дифф ветки после мержа target легко больше:
// на нём ран падал с ENOBUFS уже после работы агента.
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// git с рабочим каталогом по умолчанию.
// allowFail — для команд, у которых ненулевой код это ответ, а не поломка (git grep).
export function makeGit(defaultCwd) {
  return (args, cwd = defaultCwd, { allowFail = false } = {}) => {
    try {
      return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER }).trim();
    } catch (err) {
      if (allowFail) return String(err.stdout ?? '').trim();
      const detail = String(err.stderr || err.message).trim();
      throw new CliError(`git ${args.join(' ')} не удался: ${detail}${authHint(args, detail)}`, 1, 'git_failed');
    }
  };
}

// Отказ доступа к origin выглядит одинаково и в push, и в fetch: подсказываем, что чинить.
// Другие git-ошибки (non-fast-forward, ENOBUFS) не трогаем.
const ACCESS_DENIED = /HTTP Basic: Access denied|Authentication failed|could not read Username|Permission denied \(publickey\)/i;
export function authHint(args, detail) {
  if (!['push', 'fetch', 'ls-remote', 'clone'].includes(args[0])) return '';
  if (!ACCESS_DENIED.test(detail)) return '';
  return '\nПохоже, нет доступа к origin. Проверь: glab auth login, credential helper (git config --global credential.helper) или SSH-remote (git remote -v).';
}

export const MODES = ['checkout', 'ephemeral-worktree', 'task-worktree'];
export const DEPS_STRATEGIES = ['clone', 'link', 'install', 'none'];

// Рут worktree вне репозитория: в $projectDir/.worktrees чужие файлы видны git status
// основного чекаута и лезут в чужие сборки. Том тот же, git worktree это устраивает.
export const WORKTREE_ROOT = path.join(homedir(), '.local', 'state', 'fs-harness', 'worktrees');

// Изоляция как сервис. Возвращает {dir, branch, base, created, deps, git, snapshot, cleanup}.
export async function acquireWorkspace({
  mode,
  action,
  project,
  ref,
  baseRef,
  key,
  refs = [],
  deps = {},
  rules = false,
  root = WORKTREE_ROOT,
  onEvent = () => {},
}) {
  if (!MODES.includes(mode)) throw new CliError(`Неизвестный режим изоляции "${mode}". Допустимо: ${MODES.join(', ')}.`, 1, 'config_invalid');
  const git = makeGit(project);
  const base = ref ? `origin/${ref}` : 'HEAD';

  if (mode === 'checkout') {
    return workspace({ dir: project, branch: null, base, baseSha: revSha(git, base, project), created: false, git, deps: { available: true, strategy: 'checkout' }, cleanup: () => {} });
  }

  if (refs.length) git(['fetch', 'origin', ...refs.map((r) => `${r}:refs/remotes/origin/${r}`)]);

  const stamp = Date.now().toString(36);
  const name = `${action}-${key}-${stamp}`;
  const dir = path.join(root, path.basename(project), name);
  const branch = `fs-harness/${name}`;
  try {
    mkdirSync(path.dirname(dir), { recursive: true });
  } catch (err) {
    throw new CliError(`Не удалось создать рут worktree ${path.dirname(dir)}: ${err.message}`, 1, 'workspace_failed');
  }
  git(['worktree', 'add', '--detach', dir, base]);
  git(['checkout', '-b', branch], dir);
  // Коммит, а не origin/<ветка>: эту ссылку двигает fetch любого соседнего рана.
  const baseSha = git(['rev-parse', 'HEAD'], dir);
  const copied = rules ? copyRules(git, project, dir) : [];

  const resolved = await provideDeps(git, deps.strategy ?? 'clone', project, dir, onEvent);
  if (copied.length) formatRules(dir, copied, onEvent);

  return workspace({
    dir,
    branch,
    base: baseSha,
    baseSha,
    created: true,
    git,
    deps: { ...resolved, available: resolved.available && lockMatches(git, project, dir) },
    // task-worktree — заготовка под задачи Jira: живёт дольше рана, сама не убирается.
    cleanup: (keep) => {
      if (keep || mode === 'task-worktree') {
        onEvent(`📁 Worktree сохранён: ${dir}`);
        return;
      }
      removeWorktree(git, dir, branch, onEvent);
    },
  });
}

// Папку сначала переименовываем: оборванное удаление не оставит под её именем половину файлов,
// которую следующая уборка сохранила бы как чью-то работу. Остатки GONE добирает gc.
export const GONE = '.gone-';
export function dropFolder(dir) {
  const gone = path.join(path.dirname(dir), `${GONE}${Date.now().toString(36)}-${path.basename(dir)}`);
  renameSync(dir, gone);
  try { rmSync(gone, { recursive: true, force: true }); } catch { /* своего имени у папки уже нет, остаток доберёт gc */ }
}

// Уборка worktree и ветки: одна на acquireWorkspace, gc и на доигрывание упавшего рана.
export function removeWorktree(gitOrProjectDir, dir, branch, onEvent = () => {}) {
  const git = typeof gitOrProjectDir === 'function' ? gitOrProjectDir : makeGit(gitOrProjectDir);
  try { dropFolder(dir); } catch { /* уже удалён */ }
  try { git(['worktree', 'prune']); } catch { /* не критично */ }
  if (branch) {
    try { git(['branch', '-D', branch]); } catch { /* не критично */ }
  }
  onEvent('🧹 Временный worktree и ветка удалены.');
}

// Переподключиться к worktree сохранённого рана: resume не создаёт изоляцию заново,
// а возвращает тот же объект, что acquireWorkspace. Ноль новых git-команд.
export function reopenWorkspace({
  mode = 'ephemeral-worktree',
  project,
  dir,
  branch,
  base,
  git = makeGit(project),
  deps = {},
  onEvent = () => {},
}) {
  return workspace({
    dir,
    branch,
    base,
    created: mode !== 'checkout',
    git,
    deps,
    cleanup: mode === 'checkout'
      ? () => {}
      : (keep) => {
          // task-worktree живёт дольше рана (AGENTS.md): resume/publish не сносит ветку задачи.
          if (keep || mode === 'task-worktree') {
            onEvent(`📁 Worktree сохранён: ${dir}`);
            return;
          }
          removeWorktree(git, dir, branch, onEvent);
        },
  });
}

// Переподключение к worktree сохранённого рана по его meta: одно место маппинга полей
// для resume и publish, чтобы они не разъехались.
export function reopenRunWorkspace(meta, action, { onEvent = () => {}, deps } = {}) {
  return reopenWorkspace({
    mode: meta.isolation ?? action.isolation,
    project: meta.project_dir,
    dir: meta.worktree,
    branch: meta.branch,
    base: meta.base,
    onEvent,
    deps: deps ?? { available: meta.facts?.deps_available ?? true },
  });
}

function revSha(git, ref, cwd) {
  try { return git(['rev-parse', ref], cwd); } catch { return null; }
}

function workspace(w) {
  return {
    ...w,
    // Снимок для режима checkout: читающее действие не имеет права ничего менять.
    snapshot: () => `${w.git(['rev-parse', 'HEAD'], w.dir)}\n${w.git(['status', '--porcelain'], w.dir)}`,
    assertClean(before) {
      if (this.snapshot() !== before) {
        throw new CliError(`Действие изменило рабочий чекаут ${w.dir}, хотя не должно было. Проверь: git -C ${w.dir} status.`, 1, 'dirty_checkout');
      }
    },
  };
}

// Правила и настройки владельца лежат мимо git, поэтому в worktree сами не попадают.
const RULES = ['CLAUDE.local.md', 'AGENTS.md', '.claude', '.agents', '.fsk', '.husky/_', '.npmrc', '.env', ':!.claude/tmp', ':!**/__pycache__'];
const ownerFiles = (git) => git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...RULES]).split('\0').filter((f) => f && !f.endsWith('/'));

// Файлы владельца, которые попали в свои коммиты рана (git add -f). Смотрим каждый коммит, а не итог:
// удалённое следующим коммитом тоже уехало бы в origin. Коммиты из origin и их мерж не в счёт.
export function leakedFiles({ git, dir }) {
  const own = new Set(ownerFiles(git));
  const added = git(['log', '-c', '-z', '--format=', '--name-only', '--no-renames', '--diff-filter=A', 'HEAD', '--not', '--remotes=origin'], dir);
  return [...new Set(added.split(/[\0\n]/))].filter((f) => own.has(f));
}

function copyRules(git, project, dir) {
  const copied = [];
  for (const f of ownerFiles(git)) {
    const dest = path.join(dir, f);
    if (existsSync(dest)) continue;
    copied.push(f);
    mkdirSync(path.dirname(dest), { recursive: true });
    execFileSync('cp', ['-Rc', path.join(project, f), dest], { stdio: ['ignore', 'pipe', 'pipe'] }); // ссылки копируются ссылками
  }
  return copied;
}

// Prettier не знает про .git/info/exclude и краснел бы на копиях правил, а не на коде задачи.
function formatRules(dir, files, onEvent) {
  const bin = path.join(dir, 'node_modules', '.bin', 'prettier');
  const own = files.filter((f) => !lstatSync(path.join(dir, f)).isSymbolicLink());
  if (!existsSync(bin) || !own.length) return;
  try {
    execFileSync(bin, ['--write', '--ignore-unknown', '--log-level', 'error', ...own], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    onEvent(`⚠ Копии правил не отформатированы: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
  }
}

// Зависимости проекта, которых нет в git: каталог и lock-файл, по которому он собран.
const DEPS = [['node_modules', 'package-lock.json'], ['vendor', 'composer.lock']];

// node_modules и vendor в worktree. cp -Rc — APFS clonefile: секунды и ноль байт, при этом
// полная изоляция (общий .cache не мешает параллельным ранам). Асинхронно: соседние раны не ждут копию.
async function provideDeps(git, strategy, project, dir, onEvent) {
  if (!DEPS_STRATEGIES.includes(strategy)) throw new CliError(`Неизвестная стратегия deps "${strategy}". Допустимо: ${DEPS_STRATEGIES.join(', ')}.`, 1, 'config_invalid');
  const have = DEPS.filter(([name, lock]) => existsSync(path.join(project, name)) && (name === 'node_modules' || existsSync(path.join(project, lock)))).map(([name]) => name);
  if (strategy === 'none') return { available: false, strategy, reason: 'strategy: none' };
  if (strategy !== 'install' && !have.length) return { available: false, strategy, reason: 'в основном чекауте нет node_modules' };

  try {
    if (strategy === 'install') await execFileAsync('npm', ['ci', '--prefer-offline'], { cwd: dir, maxBuffer: GIT_MAX_BUFFER });
    else {
      for (const name of have) {
        const [src, dest] = [path.join(project, name), path.join(dir, name)];
        // vendor лежит в git: он уже в копии, повторный cp вложил бы его сам в себя.
        if (name === 'vendor' && existsSync(dest)) continue;
        // vendor ссылкой нельзя: автозагрузчик PHP ушёл бы по ней в код основного чекаута.
        if (strategy === 'link' && name !== 'vendor') symlinkSync(src, dest);
        else await execFileAsync('cp', ['-Rc', src, dest]);
      }
      // По ссылке он писал бы в основной чекаут, а с чужим набором пакетов проверок всё равно не будет.
      if (strategy === 'clone' && lockMatches(git, project, dir)) await postinstall(dir);
    }
    return { available: true, strategy };
  } catch (err) {
    // Не падаем: без зависимостей агент просто не гоняет линт, и об этом ему говорит промпт.
    const reason = String(err.stderr || err.message).trim().split('\n')[0];
    onEvent(`⚠ Зависимости не перенесены (${strategy}): ${reason}. Линт и тесты агенту будут запрещены.`);
    return { available: false, strategy, reason };
  }
}

// npm ci сам зовёт postinstall, копия node_modules - нет. Без него во фронтенде нет .nuxt/tsconfig.json, и тесты падают.
async function postinstall(dir) {
  const file = path.join(dir, 'package.json');
  if (!existsSync(path.join(dir, 'node_modules')) || !existsSync(file) || !JSON.parse(readFileSync(file, 'utf8')).scripts?.postinstall) return;
  await execFileAsync('npm', ['run', 'postinstall'], { cwd: dir, maxBuffer: GIT_MAX_BUFFER, timeout: 5 * 60_000 }).catch((err) => {
    throw new Error(`postinstall не прошёл: ${String(err.stderr || err.message).trim()}`);
  });
}

// Зависимости годны, только если lock-файлы ветки совпали с основным чекаутом.
function lockMatches(git, project, dir) {
  const hash = (cwd, lock) => {
    try {
      return git(['hash-object', lock], cwd);
    } catch {
      return null; // нет lock-файла — сравнивать нечего
    }
  };
  return DEPS.every(([, lock]) => hash(project, lock) === hash(dir, lock));
}
