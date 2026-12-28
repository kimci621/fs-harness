import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { GIT_MAX_BUFFER, makeGit } from './workspace.js';

// Локальная работа: незакоммиченные правки, начатый merge/rebase/cherry-pick или коммиты
// HEAD и ветки рана, которых нет ни в одной удалённой ветке.
const IN_PROGRESS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply'];
const uncommitted = (git, dir) =>
  Boolean(git(['status', '--porcelain', '--untracked-files=normal'])) || IN_PROGRESS.some((m) => existsSync(path.resolve(dir, git(['rev-parse', '--git-path', m]))));
const known = (git, ref) => Boolean(git(['rev-parse', '--verify', '--quiet', ref], undefined, { allowFail: true }));
// HEAD нет, пока в репозитории ни одного коммита.
const runHeads = (git, branch) => ['HEAD', ...(branch ? [`refs/heads/${branch}`] : [])].filter((ref) => known(git, ref));

// Рабочие копии в папке, считая её саму. Ищем на любой глубине: агенты кладут их и в игнорируемые каталоги.
export const findCopies = (dir) =>
  execFileSync('find', [dir, '-name', 'node_modules', '-prune', '-o', '-name', '.git', '-print0', '-prune'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER,
  }).split('\0').filter(Boolean).map((p) => path.dirname(p));

const real = (p) => (existsSync(p) ? realpathSync.native(p) : path.resolve(p));
const within = (p, dir) => `${real(p)}${path.sep}`.startsWith(`${real(dir)}${path.sep}`);

// Репозиторий копии уйдёт целиком, с остальными ветками и stash: он лежит в самой папке
// или это сабмодуль, а его git держит в записи об этой папке (.git/worktrees/<папка>/modules).
function goesWhole(git, dir) {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return within(common, dir) || (existsSync(path.join(dir, '.git')) && within(common, git(['rev-parse', '--absolute-git-dir'], dir)));
}
const ALL_REFS = ['--exclude=refs/tags/*', '--exclude=refs/remotes/*', '--all'];

// Что уже лежит на сервере. Remote внутри удаляемой папки не сервер: он уйдёт вместе с ней.
// Двоеточие до первого слеша - адрес, а не путь (так же решает сам git).
function onServer(git, repo, dir) {
  const isServer = (name) => {
    const url = git(['remote', 'get-url', name], undefined, { allowFail: true }).replace(/^file:\/\//, '');
    return /^[^/]*:/.test(url) || !within(path.resolve(repo, url), dir);
  };
  return ['--not', ...git(['remote']).split('\n').filter(Boolean).filter(isServer).map((name) => `--remotes=${name}`), '--'];
}

// Унесёт ли удаление папки dir незапушенное из копии repo внутри неё.
export function losesWork(repo, dir, branch = null) {
  const git = makeGit(repo);
  try {
    if (uncommitted(git, repo)) return true;
    const refs = [...runHeads(git, branch), ...(goesWhole(git, dir) ? ALL_REFS : [])];
    return git(['rev-list', '--count', ...refs, ...onServer(git, repo, dir)]) !== '0';
  } catch {
    return true; // не смогли проверить — считаем, что работа есть
  }
}

const isRoot = (repo, dir) => path.resolve(repo) === path.resolve(dir);
const losing = (dir, branch) => findCopies(dir).filter((repo) => losesWork(repo, dir, isRoot(repo, dir) ? branch : null));

export function hasLocalWork(dir, branch = null) {
  if (!existsSync(dir)) return false;
  try {
    return losing(dir, branch).length > 0;
  } catch {
    return true; // папку не прочитать
  }
}

// Незапушенную работу временной папки складываем в журнал рана обычными git bundle с тем, чего нет на сервере:
// left.bundle - сама папка, left.<путь>.bundle - вложенная копия. Возвращает пути. Не патч: он теряет мержи.
export function saveLocalWork(run, dir, branch = null) {
  if (!existsSync(dir)) return [];
  // Сначала глубокие: внешняя копия запоминает коммит вложенной.
  return losing(dir, branch).sort((a, b) => b.length - a.length).map((repo) => {
    const root = isRoot(repo, dir);
    // Кодируем только / и %: имя остаётся одним файлом, у разных копий не совпадёт, а кириллица не раздувает его втрое.
    const name = root ? 'left.bundle' : `left.${path.relative(dir, repo).replace(/[%/]/g, encodeURIComponent)}.bundle`;
    return bundle(repo, dir, root ? branch : null, path.join(run.dir, name));
  });
}

// То же перед удалением папки, с отчётом в say. null - не сохранилось, папку удалять нельзя.
export function saveBeforeDrop(run, dir, branch, say) {
  try {
    const files = saveLocalWork(run, dir, branch);
    if (files.length) say(`📦 Незапушенное из папки рана сохранил: ${files.join(', ')}`);
    return files;
  } catch (err) {
    say(`⚠ Незапушенную работу не сохранил, папка остаётся ${dir}: ${err.message}`);
    return null;
  }
}

// Правки, которые rebase и merge с --autostash отложили до своего конца. Ссылка refs/worktree видна только этой копии.
const AUTOSTASH = 'refs/worktree/fsh-autostash';
function keepAutostash(git, repo) {
  const file = ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH']
    .map((name) => path.resolve(repo, git(['rev-parse', '--git-path', name]))).find((f) => existsSync(f));
  if (file) git(['update-ref', AUTOSTASH, readFileSync(file, 'utf8').trim()]);
  return known(git, AUTOSTASH) ? [AUTOSTASH] : [];
}

function bundle(repo, dir, branch, file) {
  const git = makeGit(repo);
  const autostash = keepAutostash(git, repo);
  if (uncommitted(git, repo)) {
    // Коммит только ради bundle, его никто не пушит: хуки и подпись не нужны.
    const quiet = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=fsh', '-c', 'user.email=fsh@localhost'];
    // Отцепляем HEAD на месте: агент мог перейти на чужую ветку, служебному коммиту там не место.
    if (known(git, 'HEAD')) git(['update-ref', '--no-deref', 'HEAD', 'HEAD']);
    // Пустой вложенный репозиторий git добавить не может, а терять в нём нечего.
    const empty = findCopies(repo).filter((p) => !isRoot(p, repo) && !known(makeGit(p), 'HEAD')).map((p) => `:(exclude,literal)${path.relative(repo, p)}`);
    git(['add', '-A', '--', '.', ...empty]);
    git([...quiet, 'commit', '--allow-empty', '-m', 'fsh: незакоммиченное из брошенной рабочей копии']);
  }
  const whole = goesWhole(git, dir);
  if (whole) {
    // refs/stash указывает только на последнюю запись, остальным нужны свои ссылки.
    git(['stash', 'list', '--format=%H']).split('\n').filter(Boolean).forEach((sha, i) => git(['update-ref', `refs/fsh-stash/${i}`, sha]));
  }
  git(['bundle', 'create', file, ...runHeads(git, branch), ...autostash, ...(whole ? ALL_REFS : []), ...onServer(git, repo, dir)]);
  return file;
}
