// Главные ветки локальных репозиториев догоняют origin: только fast-forward, без checkout, stash и reset.
// Правки и чужие ветки не трогаем: где git отказывает, ветку пропускаем и пишем причину строкой лога.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { expandHome } from './config.js';

export const MAIN_BRANCHES = ['dev', 'master', 'main'];
// Таймаут только у fetch: зависшая сеть иначе остановила бы синхронизацию навсегда.
const FETCH_TIMEOUT_MS = 120_000;

const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';

function git(cwd, args, { timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    // Без запроса логина: в терминале fsh up он повис бы до таймаута.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, env }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      err.detail = err.killed ? `таймаут ${timeout / 1000} с` : firstLine(stderr) || err.message;
      reject(err);
    });
  });
}

// Ветка → каталоги worktree, где она выписана (main tree или linked).
export function checkedOutBranches(porcelain) {
  const map = new Map();
  for (const block of porcelain.split('\n\n')) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (dir && branch) map.set(branch, [...(map.get(branch) ?? []), dir]);
  }
  return map;
}

const refusalReason = (err, worktree) => (/would be overwritten/.test(err.detail)
  ? `локальные правки в ${worktree} пересекаются с входящими`
  : `git отказал: ${err.detail}`);

export async function syncRepo(dir, { log, isStopped = () => false }) {
  const root = expandHome(dir);
  if (!path.isAbsolute(root)) {
    log(`"${dir}": пустой или относительный путь - нужен абсолютный или от ~`);
    return;
  }
  try {
    await git(root, ['fetch', '--quiet', 'origin'], { timeout: FETCH_TIMEOUT_MS });
  } catch (err) {
    log(`${dir}: fetch origin не удался - ${err.detail}`);
    return;
  }
  const refs = new Set((await git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'])).split('\n'));
  const branches = MAIN_BRANCHES.filter((b) => refs.has(`refs/heads/${b}`) && refs.has(`refs/remotes/origin/${b}`));
  const where = checkedOutBranches(await git(root, ['worktree', 'list', '--porcelain']));

  for (const b of branches) {
    if (isStopped()) return;
    const out = await git(root, ['rev-list', '--left-right', '--count', `refs/heads/${b}...refs/remotes/origin/${b}`]);
    const [ahead, behind] = out.trim().split(/\s+/).map(Number);
    if (ahead && behind) {
      log(`${dir} ${b}: пропущена - разошлась с origin (своих коммитов ${ahead}, новых на origin ${behind})`);
      continue;
    }
    if (ahead) {
      log(`${dir} ${b}: пропущена - впереди origin на ${ahead} коммитов`);
      continue;
    }
    if (!behind) continue;
    const worktrees = where.get(b) ?? [];
    // Двинуть ветку можно только в одном дереве: второе осталось бы со старым индексом.
    if (worktrees.length > 1) {
      log(`${dir} ${b}: пропущена - выписана в нескольких worktree (${worktrees.join(', ')})`);
      continue;
    }
    const [worktree] = worktrees;
    try {
      // autostash из конфига спрятал бы правки, без флага ignored-файл (.env) молча перезаписался бы.
      if (worktree) await git(worktree, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--quiet', `refs/remotes/origin/${b}`]);
      // Невыписанную ветку двигает fetch в ссылку: git сам откажет на не-fast-forward.
      else await git(root, ['fetch', '--quiet', 'origin', `refs/heads/${b}:refs/heads/${b}`], { timeout: FETCH_TIMEOUT_MS });
      log(`${dir} ${b}: подтянуто коммитов ${behind}${worktree ? ` (дерево ${worktree})` : ''}`);
    } catch (err) {
      log(`${dir} ${b}: пропущена - ${worktree ? refusalReason(err, worktree) : `git отказал: ${err.detail}`}`);
    }
  }
}

// Репозитории по очереди; сбой одного не мешает остальным и наружу не выходит.
export async function syncMainBranches(dirs, { log, isStopped = () => false }) {
  for (const dir of dirs) {
    if (isStopped()) return;
    try {
      await syncRepo(dir, { log, isStopped });
    } catch (err) {
      log(`${dir}: синхронизация упала - ${err.detail ?? err.message}`);
    }
  }
}
