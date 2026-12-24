import { existsSync } from 'node:fs';
import path from 'node:path';
import { makeGit } from './workspace.js';

// Локальная работа: незакоммиченные правки, начатый merge/rebase/cherry-pick или коммиты
// HEAD и ветки рана, которых нет ни в одной удалённой ветке.
const IN_PROGRESS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply'];
const uncommitted = (git, dir) =>
  Boolean(git(['status', '--porcelain', '--untracked-files=normal'])) || IN_PROGRESS.some((m) => existsSync(path.resolve(dir, git(['rev-parse', '--git-path', m]))));
const runHeads = (git, dir, branch) =>
  ['HEAD', ...(branch && git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], dir, { allowFail: true }) ? [`refs/heads/${branch}`] : [])];

export function hasLocalWork(dir, branch = null) {
  if (!existsSync(path.join(dir, '.git'))) return false; // не рабочая копия: git сохранять нечего
  const git = makeGit(dir);
  try {
    if (uncommitted(git, dir)) return true;
    return git(['rev-list', '--count', ...runHeads(git, dir, branch), '--not', '--remotes']) !== '0';
  } catch {
    return true; // не смогли проверить — считаем, что работа есть
  }
}

// Незапушенную работу временной копии складываем в журнал рана: left.bundle, обычный git bundle с тем, чего нет
// на сервере. Возвращает путь или null, если сохранять нечего. Не патч: он теряет мержи.
export function saveLocalWork(run, dir, branch = null) {
  if (!hasLocalWork(dir, branch)) return null;
  const git = makeGit(dir);
  if (uncommitted(git, dir)) {
    // Коммит только ради bundle, его никто не пушит: хуки и подпись не нужны.
    const quiet = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=fsh', '-c', 'user.email=fsh@localhost'];
    // Отцепляем HEAD на месте: агент мог перейти на чужую ветку, служебному коммиту там не место.
    git(['update-ref', '--no-deref', 'HEAD', 'HEAD']);
    git(['add', '-A']);
    git([...quiet, 'commit', '--allow-empty', '-m', 'fsh: незакоммиченное из брошенной рабочей копии']);
  }
  const file = path.join(run.dir, 'left.bundle');
  git(['bundle', 'create', file, ...runHeads(git, dir, branch), '--not', '--remotes']);
  return file;
}
