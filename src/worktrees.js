import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { GIT_MAX_BUFFER, GONE, WORKTREE_ROOT, dropFolder, makeGit, removeWorktree } from './workspace.js';
import { RUNS_DIR, readMetas } from './agent/journal.js';
import { hasLocalWork, saveLocalWork } from './left-work.js';
import { stopLeft } from './tmp.js';
import { expandHome } from './config.js';
import { CliError } from './errors.js';

// Знаком ли коммит нашему идущему рану по этому MR: с него начали или он есть в рабочей копии.
// null - копии ещё нет, сравнивать не с чем.
export function runHasCommit({ repo, iid }, sha, { runsRoot = RUNS_DIR } = {}) {
  const run = readMetas(runsRoot)
    .filter(({ meta: m }) => m.state === 'running' && m.pid === process.pid && m.repo === repo && m.mr === iid && m.isolation === 'ephemeral-worktree' && existsSync(m.worktree))
    .sort((a, b) => String(b.meta.created_at).localeCompare(String(a.meta.created_at)))[0];
  if (!run) return null;
  if (sha === run.meta.base_sha) return true;
  // Посреди rebase HEAD стоит не на ветке рана, поэтому смотрим оба.
  return ['HEAD', `refs/heads/${run.meta.branch}`].some((ref) => {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, ref], { cwd: run.meta.worktree, stdio: 'ignore' });
      return true;
    } catch (err) {
      // 1 - коммит не предок, 128 - такого коммита или ветки в копии вовсе нет.
      if (Number.isInteger(err.status)) return false;
      throw err;
    }
  });
}

// Инвентаризация каталогов worktree: статус, возраст, привязка к ранам.
export function listWorktrees({
  root = WORKTREE_ROOT,
  runsRoot = RUNS_DIR,
  projectDirs = [],
  now = Date.now(),
  sizes = false,
} = {}) {
  if (!existsSync(root)) return [];

  // Собираем мету всех ранов для сопоставления
  const runsByWorktree = new Map();
  for (const { id, meta } of readMetas(runsRoot)) {
    if (!meta.worktree) continue;
    const prev = runsByWorktree.get(meta.worktree);
    const isLive = meta.state === 'running' || meta.state === 'pending_approval';
    const prevLive = prev?.meta?.state === 'running' || prev?.meta?.state === 'pending_approval';
    if (!prev || (isLive && !prevLive) || (!prevLive && new Date(meta.created_at || 0) > new Date(prev.meta?.created_at || 0))) {
      runsByWorktree.set(meta.worktree, { id, meta });
    }
  }

  const entries = [];
  for (const entry of readdirSync(root)) {
    const p = path.join(root, entry);
    let stat;
    try { stat = statSync(p); } catch { continue; }
    if (!stat.isDirectory()) continue;

    if (existsSync(path.join(p, '.git'))) {
      entries.push({ dir: p, project: entry, name: entry, stat });
    } else {
      for (const sub of readdirSync(p).filter((name) => !name.startsWith(GONE))) {
        const subPath = path.join(p, sub);
        try {
          const subStat = statSync(subPath);
          if (subStat.isDirectory()) {
            entries.push({ dir: subPath, project: entry, name: sub, stat: subStat });
          }
        } catch {}
      }
    }
  }

  const result = [];
  for (const item of entries) {
    const git = makeGit(item.dir);
    const runInfo = runsByWorktree.get(item.dir);
    const meta = runInfo?.meta;
    let branch = null;
    try {
      branch = git(['branch', '--show-current'], item.dir, { allowFail: true }).trim() || null;
    } catch {}
    // Агент мог перейти в своей копии на другую ветку, ветку рана знает журнал. В папке задачи
    // после рана работает человек, там верим тому, что сейчас открыто.
    if (meta?.branch && (!branch || meta.isolation !== 'task-worktree')) branch = meta.branch;
    if (!branch) branch = `fs-harness/${item.name}`;

    // Классификация статуса:
    // run-alive: живой ран (running / pending_approval)
    // task: ветка не fs-harness/* (task-worktree под задачу)
    // run-done: завершённый ран (done / failed / expired) или брошенный (abandoned)
    // orphan: сирота (рана в журнале нет)
    let status = 'orphan';
    if (meta?.state === 'running' || meta?.state === 'pending_approval') {
      status = 'run-alive';
    } else if (branch && !branch.startsWith('fs-harness/')) {
      status = 'task';
    } else if (meta && ['done', 'failed', 'expired', 'abandoned'].includes(meta.state)) {
      status = 'run-done';
    } else {
      status = 'orphan';
    }

    let action = 'unknown';
    let key = item.name;
    if (meta?.action) {
      action = meta.action;
      key = meta.key || meta.issue || meta.mr ? String(meta.key || meta.issue || meta.mr) : item.name;
    } else if (item.name.startsWith('ci-fix-')) {
      action = 'ci-fix';
      const rest = item.name.slice(7);
      const lastDash = rest.lastIndexOf('-');
      key = lastDash > 0 ? rest.slice(0, lastDash) : rest;
    } else {
      const parts = item.name.split('-');
      if (parts.length >= 3) {
        action = parts[0];
        key = parts.slice(1, -1).join('-');
      }
    }

    let createdMs = item.stat.birthtimeMs || item.stat.mtimeMs;
    if (meta?.created_at) {
      const t = new Date(meta.created_at).getTime();
      if (!Number.isNaN(t)) createdMs = t;
    }
    const age_days = Math.max(0, Math.floor((now - createdMs) / (24 * 3600 * 1000)));

    let size_mb;
    if (sizes) {
      try {
        const out = execFileSync('du', ['-sk', item.dir], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
        }).trim();
        const kb = parseInt(out.split(/\s+/)[0], 10);
        if (!Number.isNaN(kb)) size_mb = Math.round(kb / 1024);
      } catch {
        size_mb = null;
      }
    }

    result.push({
      dir: item.dir,
      project: item.project,
      branch,
      action,
      key,
      age_days,
      ...(sizes ? { size_mb } : {}),
      status,
      run: runInfo?.id ?? null,
      run_state: meta?.state ?? null,
    });
  }

  return result.sort((a, b) => b.age_days - a.age_days);
}

// Определение корневого репозитория по worktree каталогу
export function resolveProjectDir(dir, projectDirs = []) {
  if (projectDirs.length) {
    const byBase = projectDirs.find((p) => path.basename(dir).includes(path.basename(p)) || dir.includes(path.basename(p)));
    if (byBase) return byBase;
  }
  const gitFile = path.join(dir, '.git');
  if (existsSync(gitFile)) {
    try {
      const content = readFileSync(gitFile, 'utf8').trim();
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (match) {
        let gitDir = match[1].trim();
        if (!path.isAbsolute(gitDir)) gitDir = path.resolve(dir, gitDir);
        const commonDir = path.resolve(gitDir, '..', '..');
        return path.dirname(commonDir);
      }
    } catch {}
  }
  return projectDirs[0] || null;
}

const MR_OVER = { merged: 'MR влит', closed: 'MR закрыт' };

// Почему папка рана больше не нужна, не дожидаясь срока. null - пока нужна: ран ещё можно доиграть.
async function uselessBecause({ id, meta }, runs, mrState) {
  if (meta.state === 'abandoned') return 'ран брошен: его процесс умер';
  if (meta.state === 'expired') return 'аппрув протух';
  if (meta.state !== 'failed' || !meta.repo || !meta.mr) return null;
  const again = runs.some((r) => r.id !== id && r.meta.repo === meta.repo && r.meta.mr === meta.mr && r.meta.action === meta.action
    && Date.parse(r.meta.created_at) > Date.parse(meta.created_at));
  if (again) return `после него был новый ран по !${meta.mr}`;
  return (mrState && MR_OVER[await mrState(meta.repo, meta.mr)]) ?? null;
}

// Остатки папок, чьё удаление оборвалось: работа из них уже сохранена.
function dropGone(root) {
  if (!existsSync(root)) return;
  for (const project of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    for (const name of readdirSync(path.join(root, project.name)).filter((n) => n.startsWith(GONE))) {
      try { rmSync(path.join(root, project.name, name), { recursive: true, force: true }); } catch { /* следующая уборка попробует снова */ }
    }
  }
}

// Очистка worktree: брошенные и протухшие раны, упавшие, которые уже не доиграть, orphan и run-done старше olderThanDays,
// упавшие без локальной работы, а также закрытые/смёрдженные task-worktree.
// Незапушенное уходит в журнал рана; у orphan журнала нет, поэтому с незапушенным он остаётся.
// mrState(repo, iid) → состояние MR в GitLab.
export async function gcWorktrees({
  root = WORKTREE_ROOT,
  runsRoot = RUNS_DIR,
  projectDirs = [],
  olderThanDays = 7,
  dryRun = false,
  g = null,
  repo = null,
  mrState = null,
  say = () => {},
  now = Date.now(),
} = {}) {
  const runs = readMetas(runsRoot);
  const runOf = (wt) => (wt.status === 'run-done' ? runs.find((r) => r.id === wt.run) : null);
  const all = listWorktrees({ root, runsRoot, projectDirs, now, sizes: false });
  const candidates = [];

  for (const wt of all) {
    if (wt.status === 'run-alive') continue;

    if (wt.status === 'orphan' || wt.status === 'run-done') {
      const run = runOf(wt);
      const useless = run && await uselessBecause(run, runs, mrState).catch((err) => {
        say(`⚠ !${run.meta.mr}: не узнал, жив ли MR - ${err.message}`);
        return null;
      });
      if (useless) {
        candidates.push({ ...wt, reason: useless });
      } else if (wt.age_days >= olderThanDays && !run && hasLocalWork(wt.dir, wt.branch)) {
        say(`⚠ Папка без рана в журнале, а в ней незапушенная работа. Не трогаю, разбери сам: ${wt.dir}`);
      } else if (wt.age_days >= olderThanDays) {
        candidates.push({ ...wt, reason: `${wt.status} старше ${olderThanDays} дн (${wt.age_days} дн)` });
      } else if (wt.run_state === 'failed' && wt.age_days >= 1 && !hasLocalWork(wt.dir, wt.branch)) {
        // Агент упал, ничего не сделав: сутки на resume, потом копия проекта не нужна
        candidates.push({ ...wt, reason: 'упавший ран без локальной работы старше суток' });
      }
    } else if (wt.status === 'task') {
      let shouldDelete = false;
      if (g && typeof g.listOpenMRs === 'function') {
        try {
          const targetRepo = repo || wt.project;
          const openMRs = await g.listOpenMRs(targetRepo, { source_branch: wt.branch });
          if (Array.isArray(openMRs) && openMRs.length === 0) {
            shouldDelete = true;
          }
        } catch {}
      } else if (olderThanDays > 0 && wt.age_days >= olderThanDays) {
        shouldDelete = true;
      }
      if (shouldDelete && hasLocalWork(wt.dir, wt.branch)) {
        say(`⚠ В папке на ветке ${wt.branch} незапушенная работа. Не трогаю, разбери сам: ${wt.dir}`);
      } else if (shouldDelete) {
        candidates.push({ ...wt, reason: 'task: MR закрыт или смёрджен' });
      }
    }
  }

  if (dryRun) {
    return candidates;
  }

  const deleted = [];
  dropGone(root);
  // Пока спрашивали GitLab и убирали соседей, упавший ран могли начать доигрывать.
  const free = (wt) => !readMetas(runsRoot).some(({ meta: m }) => m.worktree === wt.dir && ['running', 'pending_approval'].includes(m.state));
  for (const wt of candidates) {
    const run = runOf(wt);
    try {
      if (run && free(wt)) await stopLeft(run);
      if (run && free(wt)) saveLocalWork(run, wt.dir, wt.branch);
    } catch (err) {
      say(`⚠ Незапушенную работу не сохранил, папка остаётся ${wt.dir}: ${err.message}`);
      continue;
    }
    if (!free(wt)) continue;
    const projDir = resolveProjectDir(wt.dir, projectDirs);
    try {
      // Ветки fsh - только fs-harness/*, остальные принадлежат людям.
      removeWorktree(projDir || wt.dir, wt.dir, wt.branch.startsWith('fs-harness/') ? wt.branch : null, say);
      deleted.push(wt);
    } catch (err) {
      say(`⚠ Не удалось удалить worktree ${wt.dir}: ${err.message}`);
    }
  }
  return deleted;
}

// Каталоги, в которых сейчас сидит любой наш процесс. Не узнали - ошибка: вслепую не удаляем.
function busyDirs() {
  const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-u', String(process.getuid()), '-F', 'n'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, LC_ALL: 'en_US.UTF-8' }, // в другой локали кириллица в путях приходит кодами
  });
  const dirs = out.split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1));
  if (!dirs.length) throw new CliError('lsof не показал ни одного каталога, занятые папки не отличить от свободных.', 1, 'lsof_empty');
  return dirs;
}

// Каталоги узнаём по номеру на диске: один и тот же бывает записан через ссылку и другим регистром букв.
const inode = (p) => {
  const st = statSync(p, { bigint: true, throwIfNoEntry: false });
  return st && `${st.dev}:${st.ino}`;
};

// Сами каталоги и всё, что над ними: удаление любого из этих унесёт и их.
function withParents(dirs) {
  const ids = new Set();
  const seen = new Set();
  for (let dir of dirs) {
    for (; !seen.has(dir); dir = path.dirname(dir)) {
      seen.add(dir);
      const id = inode(dir);
      if (id) ids.add(id);
    }
  }
  return ids;
}

const listCopies = (git) => git(['worktree', 'list', '--porcelain']).split('\n\n').map((block) => ({
  path: block.match(/^worktree (.+)$/m)?.[1],
  branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1],
}));

// Что стоит за папкой перед удалением. Рабочие копии ищем на любой глубине: агенты кладут их и в игнорируемые каталоги.
// keep - удаление унесёт незапушенное, запертую копию или репозиторий, на котором держится копия снаружи.
// owners - чужие репозитории, где останутся записи об удалённых копиях.
function inspect(dir) {
  const id = inode(dir);
  const inside = (p) => withParents([realpathSync(p)]).has(id);
  const found = execFileSync('find', [dir, '-name', 'node_modules', '-prune', '-o', '-name', '.git', '-print0', '-prune'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER,
  });
  const owners = new Set();
  const keep = found.split('\0').filter(Boolean).map((p) => path.dirname(p)).some((repo) => {
    if (hasLocalWork(repo)) return true;
    const git = makeGit(repo);
    if (existsSync(path.resolve(repo, git(['rev-parse', '--git-path', 'locked'])))) return true;
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!inside(common)) {
      owners.add(common);
      return false;
    }
    // Репозиторий уйдёт целиком: с остальными ветками и stash.
    return git(['rev-list', '--count', '--exclude=refs/tags/*', '--all', '--not', '--remotes']) !== '0'
      || listCopies(git).some((w) => existsSync(w.path) && !inside(w.path));
  });
  return { keep, owners };
}

// Каталог лежит внутри репозитория. Чистить такой можно, только если git игнорирует его целиком, вместе с содержимым.
function belongsToRepo(dir) {
  let up = realpathSync(dir);
  while (!existsSync(path.join(up, '.git'))) {
    if (up === path.dirname(up)) return false;
    up = path.dirname(up);
  }
  const git = makeGit(dir);
  try {
    git(['check-ignore', '-q', '.']);
    return git(['ls-files', '--cached', '--others', '--exclude-standard']) !== '';
  } catch {
    return true; // не игнорируется, или это внутренности .git
  }
}

// В папке что-то меняли за последние days дней. Время самой папки правку файла поглубже не показывает.
// Внутрь .git не смотрим: его обновляет даже наша же проверка git status.
const changedInside = (dir, days) =>
  execFileSync('find', [dir, '-name', '.git', '-prune', '-o', '-mmin', `-${Math.ceil(days * 24 * 60)}`, '-print', '-quit'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) !== '';

function dropCopy(dir, owners) {
  dropFolder(dir);
  for (const repo of owners) {
    try { makeGit(repo)(['worktree', 'prune']); } catch { /* папки уже нет, запись о ней уберёт сам git */ }
  }
}

// Чистка каталогов вне WORKTREE_ROOT по правилам workspace.cleanup: {path, days}, путь может начинаться
// с ~ или $TMPDIR. Убираем то, что не менялось days дней, не занято процессом и не хранит незапушенного.
export function gcScratchPaths({
  rules = [],
  now = Date.now(),
  dryRun = false,
  say = () => {},
  here = process.cwd(),
  busy = null,
} = {}) {
  if (!rules.length) return [];
  const inUse = withParents([...(busy ?? busyDirs()), here]);
  const home = withParents([homedir()]);
  const cleaned = [];
  for (const rule of rules) {
    const root = expandHome(String(rule?.path ?? '').replace(/^\$TMPDIR(?=\/|$)/, tmpdir()));
    // Опечатка в правиле не должна стоить домашней папки или проекта.
    if (!path.isAbsolute(root) || home.has(inode(root)) || !(typeof rule.days === 'number' && rule.days >= 0)) {
      say(`⚠ workspace.cleanup: правило ${JSON.stringify(rule)} не выполняю, нужны полный path (не домашняя папка) и days числом.`);
      continue;
    }
    if (!existsSync(root)) continue;
    if (!statSync(root).isDirectory()) {
      say(`⚠ workspace.cleanup: ${root} не каталог, правило не выполняю.`);
      continue;
    }
    if (belongsToRepo(root)) {
      say(`⚠ workspace.cleanup: ${root} - часть репозитория, правило не выполняю. Можно только каталог, который git игнорирует целиком.`);
      continue;
    }
    for (const name of readdirSync(root)) {
      const p = path.join(root, name);
      try {
        const st = lstatSync(p);
        if (now - st.mtimeMs < rule.days * 24 * 3600 * 1000) continue;
        // Остаток GONE проверять нечем и незачем: его работа уже проверена.
        if (st.isDirectory() && !name.startsWith(GONE)) {
          if (inUse.has(inode(p))) continue;
          // У рабочей копии свежесть файлов не важна: незапушенное проверяется отдельно.
          if (!existsSync(path.join(p, '.git')) && changedInside(p, rule.days)) continue;
          const { keep, owners } = inspect(p);
          if (keep) {
            say(`⚠ В папке незапушенная работа или запертая копия. Не трогаю, разбери сам: ${p}`);
            continue;
          }
          if (!dryRun) dropCopy(p, owners);
        } else if (!dryRun) {
          rmSync(p, { recursive: true, force: true });
        }
        cleaned.push({ path: p });
      } catch (err) {
        say(`⚠ Не удалось удалить ${p}: ${err.message}`);
      }
    }
  }
  return cleaned;
}

// Папки людей на ветке задачи, когда она ушла в ревью. Остаются занятые, запертые, с незапушенным и папки тредов bb.
export function cleanupTaskWorktrees({ projectDir, branch, say = () => {} } = {}) {
  const [, ...copies] = listCopies(makeGit(projectDir)); // первым git называет основной чекаут
  const mine = copies.filter((w) => w.branch === branch && existsSync(w.path) && !w.path.includes('environment-git-worktree'));
  if (!mine.length) return [];
  const inUse = withParents(busyDirs());
  return mine.map((w) => w.path).filter((dir) => {
    if (inUse.has(inode(dir))) return false;
    const { keep, owners } = inspect(dir);
    if (keep) {
      say(`⚠ В папке незапушенная работа или запертая копия, она остаётся: ${dir}`);
      return false;
    }
    dropCopy(dir, owners);
    return true;
  });
}
