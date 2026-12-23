import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRun, pruneRuns, readEvents } from '../src/agent/journal.js';
import { sweepDeadRuns } from '../src/dead-runs.js';
import { gcWorktrees, listWorktrees } from '../src/worktrees.js';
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
