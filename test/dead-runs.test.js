import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRun, pruneRuns, readEvents, sweepExpiredApprovals } from '../src/agent/journal.js';
import { sweepDeadRuns } from '../src/dead-runs.js';
import { dropRunTmp, runTmp } from '../src/tmp.js';
import { gcWorktrees, listWorktrees, runHasCommit } from '../src/worktrees.js';
import { cmdBot } from '../src/commands/bot.js';
import { cmdRuns } from '../src/commands/runs.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';

let root;
let project;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const git = (args, cwd = project) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const DEAD = 99_999_999; // такого pid в системе не бывает

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fsh-dead-'));
  const origin = path.join(root, 'origin.git');
  project = path.join(root, 'project');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', origin, project], root);
  writeFileSync(path.join(project, 'f.txt'), 'one\n');
  git(['add', 'f.txt']);
  git(['commit', '-m', 'база']);
  git(['push', 'origin', 'main']);
});
after(() => rmSync(root, { recursive: true, force: true }));

// Свой журнал и свои рабочие копии на каждый тест.
function rig() {
  const base = mkdtempSync(path.join(root, 'rig-'));
  const runs = path.join(base, 'runs');
  const trees = path.join(base, 'worktrees');
  mkdirSync(runs);
  let n = 0;
  return {
    runs, trees,
    // work - что запуск успел сделать в своей папке до смерти.
    add(meta = {}, work) {
      const id = `conflict-${++n}`;
      const run = { id, dir: path.join(runs, id) };
      mkdirSync(run.dir);
      let copy = {};
      if (work) {
        const dir = path.join(trees, 'project', `${path.basename(base)}-${id}`);
        const branch = `fs-harness/${path.basename(dir)}`;
        git(['worktree', 'add', '-b', branch, dir, 'main']);
        work(dir);
        copy = { worktree: dir, branch, isolation: 'ephemeral-worktree' };
      }
      writeFileSync(path.join(run.dir, 'meta.json'), JSON.stringify({ id, action: 'conflict', repo: 'o/f', mr: 7, created_at: iso(Date.now() - 1000), state: 'failed', ...copy, ...meta }));
      return { ...run, worktree: copy.worktree, bundle: path.join(run.dir, 'left.bundle'), meta: () => JSON.parse(readFileSync(path.join(run.dir, 'meta.json'), 'utf8')) };
    },
    gc: (over = {}) => gcWorktrees({ root: trees, runsRoot: runs, projectDirs: [project], ...over }),
  };
}
const idle = () => {};
const commit = (dir) => { writeFileSync(path.join(dir, 'w.txt'), 'work\n'); git(['add', 'w.txt'], dir); git(['commit', '-m', 'work'], dir); };

test('процесс рана умер: ран брошен, причина видна в журнале и в fsh runs', () => {
  const r = rig();
  const dead = r.add({ state: 'running', pid: DEAD });
  const live = r.add({ state: 'running', pid: process.pid, started_at: iso(Date.now()) });
  const waits = r.add({ state: 'pending_approval', pid: null });
  assert.deepEqual(sweepDeadRuns({ root: r.runs }).map((x) => x.id), [dead.id]);
  assert.deepEqual([dead, live, waits].map((x) => x.meta().state), ['abandoned', 'running', 'pending_approval']);
  assert.match(dead.meta().error.message, /процесс 99999999 умер/);
  assert.equal(readEvents(dead).at(-1).code, 'abandoned');
  assert.deepEqual(sweepDeadRuns({ root: r.runs }), [], 'второй раз не находим');
});

test('под номером умершего процесса работает чужой: ран тоже брошен', async () => {
  const r = rig();
  const other = spawn('sleep', ['30']);
  try {
    const reused = r.add({ state: 'running', pid: other.pid, started_at: iso(Date.now() - 3600_000) });
    const own = r.add({ state: 'running', pid: other.pid, started_at: iso(Date.now() + 5000) });
    sweepDeadRuns({ root: r.runs });
    assert.deepEqual([reused.meta().state, own.meta().state], ['abandoned', 'running']);
  } finally {
    other.kill();
  }
});

test('fsh runs сам замечает умершие раны', () => {
  const r = rig();
  r.add({ state: 'running', pid: DEAD });
  assert.equal(cmdRuns({}, ['list'], { runsDir: r.runs, asObject: true }).runs[0].state, 'abandoned');
});

test('починка CI умерла на полпути: попытка не засчитана, иначе повтор решит, что коммит уже чинили', () => {
  const r = rig();
  const file = path.join(root, 'attempts.json');
  const key = '7:lint';
  writeFileSync(file, JSON.stringify({ [key]: { attempts: 1, shas: ['aaa'] } }));
  r.add({ action: 'ci-fix', state: 'running', pid: DEAD, pre: { attempts: { file, key, before: null } } });
  sweepDeadRuns({ root: r.runs });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
});

test('брошенный ран: папка удаляется сразу, незапушенное остаётся в left.bundle вместе с мержем', async () => {
  const r = rig();
  git(['branch', '-f', 'side', 'main']);
  const dead = r.add({ state: 'abandoned' }, (dir) => {
    commit(dir);
    git(['checkout', '-q', '--detach', 'side'], dir);
    writeFileSync(path.join(dir, 's.txt'), 'side\n');
    git(['add', 's.txt'], dir);
    git(['commit', '-m', 'side'], dir);
    const side = git(['rev-parse', 'HEAD'], dir);
    git(['checkout', '-q', '-'], dir);
    git(['merge', '--no-commit', '--no-ff', side], dir);
  });
  const clean = r.add({ state: 'abandoned', mr: 8 }, idle);
  assert.equal((await r.gc()).length, 2);
  assert.deepEqual([dead, clean].map((x) => [existsSync(x.worktree), existsSync(x.bundle)]), [[false, true], [false, false]]);
  git(['fetch', dead.bundle, 'HEAD']);
  assert.equal(git(['show', 'FETCH_HEAD:w.txt']), 'work');
  assert.equal(git(['show', 'FETCH_HEAD:s.txt']), 'side');
  assert.equal(git(['log', '-1', '--format=%p', 'FETCH_HEAD']).split(' ').length, 2, 'мерж остался мержем');
});

test('незапушенное не сохранилось: папку не трогаем и говорим об этом', async () => {
  const r = rig();
  const dead = r.add({ state: 'abandoned' }, commit);
  mkdirSync(dead.bundle);
  const said = [];
  assert.deepEqual(await r.gc({ say: (t) => said.push(t) }), []);
  assert.equal(existsSync(dead.worktree), true);
  assert.match(said.join('\n'), /не сохранил/i);
});

test('упавший ран: папка не нужна, если по той же цели был новый; последний и чужие ждут срока', async () => {
  const r = rig();
  const at = (h) => iso(Date.now() - h * 3600_000);
  const old = r.add({ created_at: at(3) }, commit);
  const last = r.add({ created_at: at(2) }, commit);
  const otherMr = r.add({ created_at: at(3), mr: 8 }, commit);
  const otherAction = r.add({ created_at: at(3), action: 'threads' }, commit);
  const saved = r.add({ created_at: at(3), state: 'done' }, commit); // папку сохранили нарочно
  const deleted = await r.gc();
  assert.deepEqual(deleted.map((w) => w.dir), [old.worktree]);
  assert.match(deleted[0].reason, /новый/);
  assert.equal(existsSync(old.bundle), true);
  for (const x of [last, otherMr, otherAction, saved]) assert.equal(existsSync(x.worktree), true);
});

test('MR влит или закрыт: папка упавшего рана не нужна; GitLab молчит - ждём', async () => {
  const r = rig();
  const runs = Object.fromEntries([1, 2, 3, 4].map((mr) => [mr, r.add({ mr }, commit)]));
  const states = { 1: 'merged', 2: 'closed', 3: 'opened' };
  const said = [];
  await r.gc({ say: (t) => said.push(t), mrState: async (repo, iid) => { assert.equal(repo, 'o/f'); if (!states[iid]) throw new Error('GitLab 502'); return states[iid]; } });
  assert.deepEqual(Object.values(runs).map((x) => existsSync(x.worktree)), [false, false, true, true]);
  assert.equal(existsSync(runs[1].bundle), true);
  assert.match(said.join('\n'), /!4.*GitLab 502/);
});

test('ран начали доигрывать, пока уборка спрашивала GitLab: папка остаётся', async () => {
  const r = rig();
  const run = r.add({}, commit);
  await r.gc({ mrState: async () => { writeFileSync(path.join(run.dir, 'meta.json'), JSON.stringify({ ...run.meta(), state: 'running', pid: process.pid })); return 'merged'; } });
  assert.equal(existsSync(run.worktree), true);
});

test('ветку задачи и рабочий чекаут не удаляем, даже если ран брошен', async () => {
  const r = rig();
  const dir = path.join(r.trees, 'project', 'implement-fd1');
  git(['worktree', 'add', '-b', 'feature/FD-1', dir, 'main']);
  r.add({ state: 'abandoned', worktree: dir, branch: 'feature/FD-1', isolation: 'task-worktree' });
  assert.deepEqual(await r.gc(), []);
  assert.equal(listWorktrees({ root: r.trees, runsRoot: r.runs })[0].status, 'task');
});

test('в папке задачи работает человек на своей ветке: пока MR открыт, она остаётся', async () => {
  const r = rig();
  const run = r.add({ state: 'done', isolation: 'task-worktree' }, (dir) => git(['checkout', '-qb', 'feature/FIT-77'], dir));
  const g = { listOpenMRs: async () => [{ iid: 7 }] };
  assert.deepEqual(await r.gc({ now: Date.now() + 8 * DAY, g }), []);
  assert.equal(existsSync(run.worktree), true);
});

test('агент оставил незакоммиченное на чужой ветке: в left.bundle оно есть, в самой ветке нет', async () => {
  const r = rig();
  git(['branch', '-f', 'feature/theirs', 'main']);
  const run = r.add({ state: 'abandoned' }, (dir) => { git(['checkout', '-q', 'feature/theirs'], dir); writeFileSync(path.join(dir, 'debug.log'), 'мусор'); });
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  assert.equal(git(['rev-parse', 'feature/theirs']), git(['rev-parse', 'main']));
  git(['fetch', run.bundle, 'HEAD']);
  assert.equal(git(['show', 'FETCH_HEAD:debug.log']), 'мусор');
});

test('ротация журнала не выбрасывает свежую незапушенную работу', () => {
  const r = rig();
  const kept = r.add({ created_at: iso(Date.now() - 2 * DAY) });
  const old = r.add({ created_at: iso(Date.now() - 8 * DAY) });
  for (const x of [kept, old]) writeFileSync(x.bundle, 'x');
  const plain = r.add({ created_at: iso(Date.now() - DAY) });
  assert.deepEqual(pruneRuns({ root: r.runs, keep: 0 }).sort(), [old.id, plain.id].sort());
  assert.equal(existsSync(kept.dir), true);
  createRun('x', { root: r.runs, keep: 1 });
  assert.equal(existsSync(kept.dir), true);
});

test('демон раз в минуту находит умершие раны и сразу убирает их папки', async () => {
  const r = rig();
  let t = 0;
  let dead;
  const lines = [];
  await cmdWatchDaemon({ runsDir: r.runs }, {
    env: {}, now: () => t, cycles: 3, log: (l) => lines.push(l), locksRoot: root, gcLocksImpl: () => [], runWaitsImpl: async () => {},
    loadCfg: () => ({ repo: 'o/f', workspace: { root: r.trees }, projects: { front: { dir: project } }, watch: { enabled: true, intervalSeconds: 60 }, telegram: {} }),
    makeCtx: () => ({ g: { getMR: async () => ({ state: 'opened' }) } }), poll: async () => ({ events: [], notified: 0 }),
    sleep: async () => { t += 60_000; dead ??= r.add({ state: 'running', pid: DEAD }, commit); },
  });
  assert.equal(dead.meta().state, 'abandoned');
  assert.equal(existsSync(dead.worktree), false);
  assert.equal(existsSync(dead.bundle), true);
  assert.match(lines.join('\n'), /умер/);
});

test('ротация журнала не трогает ран, пока жива его папка: иначе работу в ней уберут как ничью', async () => {
  const r = rig();
  const old = r.add({ created_at: iso(Date.now() - 40 * DAY) }, commit);
  assert.deepEqual(pruneRuns({ root: r.runs, keep: 0, olderThanDays: 30 }), []);
  await r.gc();
  assert.deepEqual([existsSync(old.worktree), existsSync(old.bundle)], [false, true]);
  assert.deepEqual(pruneRuns({ root: r.runs, keep: 0, olderThanDays: 30 }), [old.id], 'папки нет - ротация обычная');
});

test('старая папка без рана в журнале: с незапушенной работой остаётся, и о ней сказано', async () => {
  const r = rig();
  const [work, clean] = [r.add({}, commit), r.add({}, idle)];
  for (const x of [work, clean]) {
    rmSync(x.dir, { recursive: true });
    utimesSync(x.worktree, Date.now() / 1000 - 9 * 86_400, Date.now() / 1000 - 9 * 86_400);
  }
  const said = [];
  const deleted = await r.gc({ now: Date.now() + 9 * DAY, say: (t) => said.push(t) });
  assert.deepEqual(deleted.map((w) => w.dir), [clean.worktree]);
  assert.equal(existsSync(work.worktree), true);
  assert.ok(said.some((t) => t.includes(work.worktree)), said.join('\n'));
});

test('аппрув протух: папки нет, незапушенное в left.bundle; не сохранилось - папка ждёт уборки', async () => {
  const r = rig();
  const waits = { state: 'pending_approval', approval: { nonce: 'n', issued_at: iso(Date.now() - 2 * DAY) } };
  const [ok, stuck] = [r.add(waits, commit), r.add(waits, commit)];
  mkdirSync(stuck.bundle); // на месте файла каталог: записать некуда
  assert.deepEqual(sweepExpiredApprovals({ root: r.runs }).sort(), [ok.id, stuck.id].sort());
  assert.deepEqual([ok, stuck].map((x) => [x.meta().state, existsSync(x.worktree)]), [['expired', false], ['expired', true]]);
  git(['fetch', ok.bundle, 'HEAD']);
  assert.equal(git(['show', 'FETCH_HEAD:w.txt']), 'work');
  rmSync(stuck.bundle, { recursive: true });
  await r.gc();
  assert.deepEqual([existsSync(stuck.worktree), existsSync(stuck.bundle)], [false, true], 'срока не ждём');
});

test('аппрув протух у бота: владелец видит, где лежит незапушенное', async () => {
  const r = rig();
  const run = r.add({ state: 'pending_approval', project_dir: project, approval: { nonce: 'n', chat_id: 555, issued_at: iso(Date.now() - 2 * DAY) } }, commit);
  const sent = [];
  await cmdBot({}, {
    env: {}, loadCfg: () => ({ projects: {}, telegram: { chat_id: '555', bot_token: 'tok', allowed_user_ids: [10] } }), makeCtx: () => ({}), stateRoot: r.trees, runsDir: r.runs,
    sleep: async () => {}, log: () => {}, cycles: 1,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
      return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
    },
  });
  assert.equal(existsSync(run.worktree), false);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(run.bundle), sent[0]);
});

test('ран начали доигрывать, пока убирали соседний: его папка остаётся', async () => {
  const r = rig();
  const runs = [r.add({ state: 'abandoned' }, commit), r.add({ state: 'abandoned' }, commit)];
  const left = () => runs.filter((x) => existsSync(x.worktree));
  await r.gc({ say: () => { for (const x of left()) writeFileSync(path.join(x.dir, 'meta.json'), JSON.stringify({ ...x.meta(), state: 'running', pid: process.pid })); } });
  assert.equal(left().length, 1);
});

test('ран закончился, пока решали, жив ли он: его итог не затираем', (t) => {
  const r = rig();
  const run = r.add({ state: 'running', pid: DEAD });
  t.mock.method(process, 'kill', () => {
    writeFileSync(path.join(run.dir, 'meta.json'), JSON.stringify({ ...run.meta(), state: 'pending_approval', pid: null }));
    throw new Error('ESRCH');
  });
  assert.deepEqual(sweepDeadRuns({ root: r.runs }), []);
  assert.equal(run.meta().state, 'pending_approval');
});

test('на машине сменился часовой пояс: живой ран не выглядит умершим', () => {
  const r = rig();
  const bin = mkdtempSync(path.join(root, 'bin-'));
  // ps считает по поясу машины, а наш процесс помнит прежний.
  writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nTZ=${TZ:-Pacific/Kiritimati} exec /bin/ps "$@"\n', { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    r.add({ state: 'running', pid: process.pid, started_at: iso(Date.now()) });
    assert.deepEqual(sweepDeadRuns({ root: r.runs }), []);
  } finally {
    process.env.PATH = oldPath;
  }
});

test('fsh убили, а его агент ещё пишет: сначала гасим агента, потом сохраняем и удаляем папку', async () => {
  const r = rig();
  const dead = r.add({ state: 'abandoned' }, commit);
  const code = 'process.on("SIGTERM", () => setTimeout(() => { require("fs").writeFileSync("late.txt", "late"); process.exit(); }, 300)); setInterval(() => {}, 1000); console.log(1)';
  const agent = spawn(process.execPath, ['-e', code], { cwd: dead.worktree, detached: true, env: { PATH: process.env.PATH, TMPDIR: runTmp(dead) } });
  try {
    await new Promise((res) => agent.stdout.once('data', res));
    await r.gc();
    assert.notEqual(agent.exitCode ?? agent.signalCode, null, 'агент закончился раньше папки');
    assert.equal(existsSync(dead.worktree), false);
    git(['fetch', dead.bundle, 'HEAD']);
    assert.equal(git(['show', 'FETCH_HEAD:late.txt']), 'late');
  } finally {
    agent.kill('SIGKILL');
    dropRunTmp(dead);
  }
});

test('чужой коммит в ветке: свой узнаём по HEAD, по ветке рана и по коммиту, с которого начали', () => {
  const r = rig();
  const sha = (dir, ref = 'HEAD') => git(['rev-parse', ref], dir);
  const run = r.add({ state: 'running', pid: process.pid, base_sha: 'f'.repeat(40) }, commit);
  const at = (commitSha) => runHasCommit({ repo: 'o/f', iid: 7 }, commitSha, { runsRoot: r.runs });
  const pushed = sha(run.worktree);
  assert.equal(at(pushed), true);
  git(['checkout', '-q', '--detach', 'main'], run.worktree); // посреди rebase HEAD не на ветке
  assert.equal(at(pushed), true);
  assert.equal(at('f'.repeat(40)), true, 'ветку на сервере никто не двигал');
  assert.equal(at('a'.repeat(40)), false);
  assert.equal(runHasCommit({ repo: 'o/f', iid: 8 }, pushed, { runsRoot: r.runs }), null);
});

// Демон на две минуты: act - что случилось после первого круга.
async function twoMinutes(r, act) {
  let t = 0;
  const base = mkdtempSync(path.join(root, 'base-'));
  await cmdWatchDaemon({ runsDir: r.runs }, {
    env: {}, now: () => t, cycles: 3, log: () => {}, locksRoot: root, tmpBase: base, gcLocksImpl: () => [], runWaitsImpl: async () => {},
    loadCfg: () => ({ repo: 'o/f', workspace: { root: r.trees }, projects: { front: { dir: project } }, watch: { enabled: true, intervalSeconds: 60 }, telegram: {} }),
    makeCtx: () => ({ g: { getMR: async () => ({ state: 'opened' }) } }), poll: async () => ({ events: [], notified: 0 }),
    sleep: async () => { if (t === 0) act(base); t += 60_000; },
  });
}

test('умерший ран первым заметил fsh runs: демон убирает папку в ту же минуту, а не через час', async () => {
  const r = rig();
  let dead;
  await twoMinutes(r, () => { dead = r.add({ state: 'abandoned' }, commit); });
  assert.deepEqual([existsSync(dead.worktree), existsSync(dead.bundle)], [false, true]);
});

test('опубликовали кнопкой или отклонили: временная папка уходит в ту же минуту', async () => {
  const r = rig();
  const runs = [];
  await twoMinutes(r, (base) => {
    for (const state of ['done', 'rejected', 'expired']) {
      const run = r.add({ state, worktree: '/нет/уже' });
      mkdirSync(path.join(run.dir, 'tmp'));
      runs.push(run);
    }
    mkdirSync(path.join(base, 'fsh-pid99999999-aB3dE6'));
    runs.base = base;
  });
  assert.deepEqual(runs.map((x) => existsSync(path.join(x.dir, 'tmp'))), [false, false, false]);
  assert.deepEqual(readdirSync(runs.base), []);
});

// Удаление папки застревает на полпути: внутри каталог, из которого нельзя удалять.
const halfway = (dir) => {
  commit(dir);
  for (let i = 0; i < 30; i++) {
    mkdirSync(path.join(dir, `d${i}`));
    writeFileSync(path.join(dir, `d${i}`, 'f.txt'), `${i}\n`);
  }
  chmodSync(path.join(dir, 'd15'), 0o500);
};

for (const [name, drop] of [
  ['аппрув протух', (r) => sweepExpiredApprovals({ root: r.runs })],
  ['ран брошен', (r) => r.gc()],
]) {
  test(`${name}, удаление папки оборвалось: сохранённая работа не перезаписана остатком`, async () => {
    const r = rig();
    const state = name === 'ран брошен' ? { state: 'abandoned' } : { state: 'pending_approval', approval: { nonce: 'n', issued_at: iso(Date.now() - 2 * DAY) } };
    const run = r.add(state, halfway);
    await drop(r);
    await r.gc();
    git(['fetch', run.bundle, 'HEAD']);
    const saved = git(['ls-tree', '-r', '--name-only', 'FETCH_HEAD']).split('\n');
    for (const d of readdirSync(path.join(r.trees, 'project'))) {
      const stuck = path.join(r.trees, 'project', d, 'd15');
      if (existsSync(stuck)) chmodSync(stuck, 0o700);
    }
    assert.equal(saved.length, 32, saved.join(' '));
    assert.equal(existsSync(run.worktree), false);
    assert.deepEqual(listWorktrees({ root: r.trees, runsRoot: r.runs }), [], 'остаток - не рабочая копия');
    await r.gc();
    assert.deepEqual(readdirSync(path.join(r.trees, 'project')), [], 'остаток убран следующей уборкой');
  });
}

test('папок ещё нет или рядом с ними посторонний файл: уборка не падает', async () => {
  const r = rig();
  assert.deepEqual(await r.gc(), []);
  const run = r.add({}, idle);
  writeFileSync(path.join(r.trees, '.DS_Store'), '');
  await r.gc({ now: Date.now() + 8 * DAY });
  assert.equal(existsSync(run.worktree), false);
});

test('агент перешёл в копии на другую ветку: работа в left.bundle, чужая ветка цела', async () => {
  const r = rig();
  git(['branch', '-f', 'feature/mine', 'main']);
  const [own, alien] = [
    r.add({}, (dir) => { git(['checkout', '-qb', 'FIT-1-fix'], dir); commit(dir); }),
    r.add({}, (dir) => { git(['checkout', '-q', 'feature/mine'], dir); commit(dir); }),
  ];
  const before = git(['rev-parse', 'feature/mine']);
  await r.gc({ now: Date.now() + 8 * DAY });
  for (const x of [own, alien]) {
    assert.equal(existsSync(x.worktree), false);
    git(['fetch', x.bundle, 'HEAD']);
    assert.equal(git(['show', 'FETCH_HEAD:w.txt']), 'work');
  }
  assert.equal(git(['rev-parse', 'feature/mine']), before);
});

test('папка без журнала на чужой ветке: с незапушенным остаётся, без него уходит, а ветка цела', async () => {
  const r = rig();
  const [work, clean] = ['alien-work', 'alien-clean'].map((branch) => {
    const dir = path.join(r.trees, 'project', branch);
    git(['worktree', 'add', '-q', '-b', branch, dir, 'main']);
    if (branch === 'alien-work') commit(dir);
    return dir;
  });
  const said = [];
  await r.gc({ now: Date.now() + 8 * DAY, say: (t) => said.push(t) });
  assert.deepEqual([existsSync(work), existsSync(clean)], [true, false]);
  assert.ok(said.some((t) => t.includes(work)), said.join('\n'));
  assert.ok(git(['branch', '--list', 'alien-clean']));
});

test('кнопку нажали под конец суток: идущую публикацию протухший срок не обрывает', () => {
  const r = rig();
  const at = (days) => r.add({ state: 'pending_approval', approval: { nonce: null, issued_at: iso(Date.now() - days * DAY - 1000) } }, idle);
  const [going, forgotten] = [at(1), at(2)];
  assert.deepEqual(sweepExpiredApprovals({ root: r.runs }), [forgotten.id]);
  assert.equal(existsSync(going.worktree), true);
});

// Клон внутри игнорируемого каталога: git status самой папки рана его не показывает.
const NESTED = 'left.cache%2Flib.bundle';
const nested = (work = idle) => (dir) => {
  writeFileSync(path.join(project, '.git', 'info', 'exclude'), 'cache/\n');
  const lib = path.join(dir, 'cache', 'lib');
  git(['clone', '-q', path.join(root, 'origin.git'), lib], root);
  work(lib);
  assert.equal(git(['status', '--porcelain'], dir), '', 'снаружи копия выглядит чистой');
};
const freshClone = () => {
  const dir = mkdtempSync(path.join(root, 'restore-'));
  git(['clone', '-q', path.join(root, 'origin.git'), dir], root);
  return dir;
};
const stash = (dir, text) => { writeFileSync(path.join(dir, 'f.txt'), text); git(['stash'], dir); };

test('вложенный клон в игнорируемом каталоге: коммиты, ветки, stash и правки уходят в свой bundle', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, nested((lib) => {
    git(['checkout', '-qb', 'side'], lib);
    commit(lib);
    git(['checkout', '-q', 'main'], lib);
    stash(lib, 'stash-1\n');
    stash(lib, 'stash-2\n');
    writeFileSync(path.join(lib, 'dirty.txt'), 'dirty\n');
  }));
  assert.equal((await r.gc()).length, 1);
  assert.deepEqual([existsSync(run.worktree), existsSync(run.bundle)], [false, false], 'в самой папке сохранять нечего');
  const back = freshClone();
  git(['fetch', path.join(run.dir, NESTED), 'HEAD', '+refs/*:refs/left/*'], back);
  assert.equal(git(['show', 'FETCH_HEAD:dirty.txt'], back), 'dirty');
  assert.equal(git(['show', 'refs/left/heads/side:w.txt'], back), 'work');
  const saved = git(['for-each-ref', '--format=%(refname)', 'refs/left'], back).split('\n').map((ref) => git(['show', `${ref}:f.txt`], back));
  for (const text of ['stash-1', 'stash-2']) assert.ok(saved.includes(text), `${text} сохранён`);
});

test('вложенный git worktree с коммитом вне веток: работа уходит в bundle', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, (dir) => {
    writeFileSync(path.join(project, '.git', 'info', 'exclude'), 'cache/\n');
    git(['worktree', 'add', '-q', '--detach', path.join(dir, 'cache', 'lib'), 'main']);
    commit(path.join(dir, 'cache', 'lib'));
  });
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  const back = freshClone();
  git(['fetch', path.join(run.dir, NESTED), 'HEAD'], back);
  assert.equal(git(['show', 'FETCH_HEAD:w.txt'], back), 'work');
});

test('вложенный клон без незапушенного уборке не мешает', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, nested());
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  assert.deepEqual(readdirSync(run.dir), ['meta.json']);
});

test('вложенную копию не сохранить: папка остаётся', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, nested(commit));
  mkdirSync(path.join(run.dir, NESTED)); // на месте файла каталог: записать некуда
  const said = [];
  assert.deepEqual(await r.gc({ say: (t) => said.push(t) }), []);
  assert.equal(existsSync(path.join(run.worktree, 'cache', 'lib', 'w.txt')), true);
  assert.match(said.join('\n'), /не сохранил/i);
});

test('вложенный репозиторий без коммитов: пустой не мешает, файлы из него сохраняются', async () => {
  const r = rig();
  const init = (fill) => nested((lib) => { rmSync(lib, { recursive: true }); git(['init', '-q', lib], root); fill(lib); });
  const empty = r.add({ state: 'abandoned' }, init(idle));
  const files = r.add({ state: 'abandoned' }, init((lib) => writeFileSync(path.join(lib, 'a.txt'), 'a\n')));
  await r.gc();
  assert.deepEqual([empty, files].map((x) => [existsSync(x.worktree), existsSync(path.join(x.dir, NESTED))]), [[false, false], [false, true]]);
  const back = freshClone();
  git(['fetch', path.join(files.dir, NESTED), 'HEAD'], back);
  assert.equal(git(['show', 'FETCH_HEAD:a.txt'], back), 'a');
});

test('origin вложенного клона лежит в той же папке: сервером его не считаем, bundle полный', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, nested((lib) => {
    commit(lib);
    git(['clone', '-q', lib, `${lib}2`], root);
    git(['reset', '-q', '--hard', 'HEAD~1'], lib); // коммит остался только в клоне клона
  }));
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  const back = freshClone();
  git(['fetch', path.join(run.dir, 'left.cache%2Flib2.bundle'), 'HEAD'], back);
  assert.equal(git(['show', 'FETCH_HEAD:w.txt'], back), 'work');
});

test('сабмодуль папки рана: его ветки и stash сохраняются, git хранит их вне самой папки', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, (dir) => {
    git(['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', path.join(root, 'origin.git'), 'sm'], dir);
    const sm = path.join(dir, 'sm');
    git(['checkout', '-qb', 'side'], sm);
    commit(sm);
    git(['checkout', '-q', 'main'], sm);
    stash(sm, 'stash\n');
  });
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  const back = freshClone();
  git(['fetch', path.join(run.dir, 'left.sm.bundle'), '+refs/*:refs/left/*'], back);
  assert.equal(git(['show', 'refs/left/heads/side:w.txt'], back), 'work');
  assert.equal(git(['show', 'refs/left/fsh-stash/0:f.txt'], back), 'stash');
});

test('длинный русский путь вложенной копии влезает в имя файла', async () => {
  const r = rig();
  const deep = path.join('cache', 'проверка-миграции', 'временная-копия-бэкенда', 'репозиторий');
  const run = r.add({ state: 'abandoned' }, (dir) => {
    nested()(dir);
    git(['clone', '-q', path.join(root, 'origin.git'), path.join(dir, deep)], root);
    commit(path.join(dir, deep));
  });
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  assert.equal(existsSync(path.join(run.dir, `left.${deep.replaceAll('/', '%2F')}.bundle`)), true);
});

test('упавший ран с работой только во вложенном клоне ждёт срока, а не суток', async () => {
  const r = rig();
  const run = r.add({ created_at: iso(Date.now() - 2 * DAY) }, nested(commit));
  assert.deepEqual(await r.gc(), []);
  assert.equal(existsSync(run.worktree), true);
});

test('папка без журнала и папка задачи с работой только во вложенном клоне остаются, о них сказано', async () => {
  const r = rig();
  const orphan = r.add({}, nested((lib) => stash(lib, 'x\n')));
  rmSync(orphan.dir, { recursive: true });
  const task = r.add({ branch: 'feature/FIT-88', isolation: 'task-worktree' }, (dir) => { git(['checkout', '-qb', 'feature/FIT-88'], dir); nested(commit)(dir); });
  const said = [];
  assert.deepEqual(await r.gc({ now: Date.now() + 9 * DAY, say: (t) => said.push(t) }), []);
  for (const x of [orphan, task]) {
    assert.equal(existsSync(x.worktree), true);
    assert.ok(said.some((t) => t.includes(x.worktree)), said.join('\n'));
  }
});

test('ротация журнала бережёт и bundle вложенной копии', () => {
  const r = rig();
  const kept = r.add({ created_at: iso(Date.now() - 2 * DAY) });
  writeFileSync(path.join(kept.dir, NESTED), 'x');
  assert.deepEqual(pruneRuns({ root: r.runs, keep: 0 }), []);
});

test('аппрув протух: onExpired получает все сохранённые файлы', () => {
  const r = rig();
  const waits = { state: 'pending_approval', approval: { nonce: 'n', issued_at: iso(Date.now() - 2 * DAY) } };
  const run = r.add(waits, (dir) => { nested(commit)(dir); commit(dir); });
  let left;
  sweepExpiredApprovals({ root: r.runs, onExpired: (_, files) => { left = files; } });
  assert.deepEqual(left?.toSorted(), [run.bundle, path.join(run.dir, NESTED)].toSorted());
});

test('отклонённый ран, чью работу не удалось сохранить сразу: уборка досохраняет и удаляет папку', async () => {
  const r = rig();
  const run = r.add({ state: 'rejected' }, commit);
  await r.gc();
  assert.deepEqual([existsSync(run.worktree), existsSync(run.bundle)], [false, true]);
});

test('origin вложенного клона задан относительным путём внутри папки: это тоже не сервер', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, nested((lib) => {
    commit(lib);
    git(['clone', '-q', lib, `${lib}2`], root);
    git(['remote', 'set-url', 'origin', '../lib'], `${lib}2`);
    git(['reset', '-q', '--hard', 'HEAD~1'], lib);
  }));
  await r.gc();
  const back = freshClone();
  git(['fetch', path.join(run.dir, 'left.cache%2Flib2.bundle'), 'HEAD'], back);
  assert.equal(git(['show', 'FETCH_HEAD:w.txt'], back), 'work');
});

test('пустой git init на виду и файл с именем HEAD сохранению не мешают', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, (dir) => {
    commit(dir);
    git(['init', '-q', path.join(dir, 'sandbox')], root);
    writeFileSync(path.join(dir, 'HEAD'), 'x\n');
  });
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  git(['fetch', run.bundle, 'HEAD']);
  assert.equal(git(['show', 'FETCH_HEAD:HEAD']), 'x');
});

test('rebase --autostash встал на конфликте: отложенные правки тоже сохраняются', async () => {
  const r = rig();
  const run = r.add({ state: 'abandoned' }, (dir) => {
    const put = (text) => { writeFileSync(path.join(dir, 'f.txt'), text); git(['commit', '-qam', text], dir); };
    git(['checkout', '-q', '--detach'], dir);
    put('theirs');
    const theirs = git(['rev-parse', 'HEAD'], dir);
    git(['checkout', '-q', '-'], dir);
    put('ours');
    commit(dir);
    writeFileSync(path.join(dir, 'w.txt'), 'отложено\n');
    assert.throws(() => git(['rebase', '--autostash', theirs], dir));
  });
  await r.gc();
  assert.equal(existsSync(run.worktree), false);
  git(['fetch', run.bundle, 'refs/worktree/fsh-autostash']);
  assert.equal(git(['show', 'FETCH_HEAD:w.txt']), 'отложено');
});
