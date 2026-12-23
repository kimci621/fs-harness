import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claimJob, closeJob, failJob, findJob, nextJob, putJob } from '../src/auto-queue.js';
import { createRunner } from '../src/auto-runner.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';

let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'fsh-autow-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const job = (over = {}) => ({ key: 'mr:o/f!7', kind: 'mr', lane: 'mr', project: 'front', iid: 7, title: '!7 Кнопка', print: 'a', ...over });
const state = (key = 'mr:o/f!7') => findJob(root, key, { now: 0 });

// Разборщик, чьё дело идёт, пока его не остановят или тест не отпустит.
const rig = (deps = {}) => {
  const ac = new AbortController();
  const said = [];
  const started = [];
  let finish;
  const work = (j, { signal }) => new Promise((resolve, reject) => {
    started.push({ key: j.key, status: state(j.key).status, signal });
    finish = resolve;
    signal.addEventListener('abort', () => reject(Object.assign(new Error('остановлен'), { code: 'canceled' })), { once: true });
  });
  const runner = createRunner({
    stateRoot: root, env: {}, log: () => {}, signal: ac.signal, now: () => 0, loadCfg: () => ({ repo: 'o/f' }), makeCtx: () => ({ g: deps.g, repo: 'o/f' }),
    say: async (_, text) => { said.push(text); }, handlers: { mr: work, ci: work, remind: work, task: work }, ...deps,
  });
  return { ac, runner, said, started, finish: (res = {}) => finish(res), settle: () => new Promise((r) => setTimeout(r, 5)) };
};

test('пока дело делают, оно в работе, потом сделано', async () => {
  putJob(root, job(), { now: 0 });
  const { runner, started, finish } = rig();
  runner.kick('mr');
  assert.equal(started[0].status, 'work');
  assert.equal(state().run.pid, process.pid);
  finish();
  await runner.idle();
  assert.equal(state().status, 'done');
});

test('остановка демона возвращает дело: можно брать, попытка не потрачена, брошенным не считается', async () => {
  putJob(root, job(), { now: 0 });
  const { ac, runner } = rig();
  runner.kick('mr');
  ac.abort();
  await runner.idle();
  assert.deepEqual([state().status, state().next_at, state().attempts, state().abandoned], ['wait', 0, 0, null]);
});

test('процесс умер посреди дела: следующий помечает его брошенным и берёт заново', async () => {
  putJob(root, job(), { now: 0 });
  claimJob(root, nextJob(root, 'mr', { now: 0 }), { now: 0 });
  const { runner, started, finish } = rig();
  assert.equal(state().abandoned.pid, process.pid);
  runner.kick('mr');
  assert.deepEqual(started.map((s) => s.key), ['mr:o/f!7']);
  assert.equal(state().abandoned, null);
  finish();
  await runner.idle();
});

test('дело закрыли, пока до него шла очередь: не берём', async () => {
  putJob(root, job(), { now: 0 });
  const { runner, started } = rig();
  closeJob(root, 'mr:o/f!7', 'закрыл сам', { now: 0 });
  runner.kick('mr');
  await runner.idle();
  assert.deepEqual(started, []);
});

// GitLab, который отвечает заданным MR и считает запросы.
const gitlab = (mr) => {
  const asked = [];
  return { asked, getMR: async (repo, iid) => { asked.push(iid); if (mr instanceof Error) throw mr; return { iid, state: 'opened', sha: 'aaa', ...mr }; } };
};

for (const [status, word] of [['merged', 'влит'], ['closed', 'закрыт']]) {
  test(`раз в минуту: MR ${word} - работа остановлена, дело закрыто, владельцу одна строка`, async () => {
    putJob(root, job(), { now: 0 });
    const { runner, said, started } = rig({ g: gitlab({ state: status }) });
    runner.kick('mr');
    await runner.sweep();
    await runner.idle();
    assert.equal(started[0].signal.reason.code, 'run_dropped');
    assert.equal(state().status, 'done');
    assert.match(state().closed, new RegExp(word));
    assert.equal(said.length, 1);
    assert.match(said[0], new RegExp(`!7.*${word}`, 's'));
    assert.equal(started.length, 1, 'второй раз не берём');
  });
}

test('раз в минуту: ждущее дело влитого MR закрывается молча, чужое по виду дело не трогаем', async () => {
  putJob(root, job(), { now: 0 });
  failJob(root, nextJob(root, 'mr', { now: 0 }), new Error('упал'), { now: 0 });
  putJob(root, job({ key: 'remind:o/f!7', kind: 'remind', lane: 'chat' }), { now: 0 });
  putJob(root, job({ key: 'task:1', kind: 'task', lane: 'long', iid: undefined }), { now: 0 });
  const g = gitlab({ state: 'merged' });
  const { runner, said } = rig({ g });
  await runner.sweep();
  assert.deepEqual(['mr:o/f!7', 'remind:o/f!7', 'task:1'].map((k) => state(k).status), ['done', 'done', 'wait']);
  assert.deepEqual(said, []);
  assert.deepEqual(g.asked, [7], 'один MR - один запрос');
});

test('раз в минуту: в ветку пришёл чужой коммит - работа начинается заново, по одному коммиту один раз', async () => {
  putJob(root, job(), { now: 0 });
  const { runner, said, started, finish, settle } = rig({ g: gitlab({ sha: 'чужой' }), hasCommit: () => false });
  runner.kick('mr');
  await runner.sweep();
  await settle();
  assert.equal(started[0].signal.aborted, true);
  assert.equal(started.length, 2, 'взято заново');
  assert.deepEqual([state().status, state().attempts], ['work', 0]);
  await runner.sweep();
  await settle();
  assert.equal(started.length, 2, 'тот же коммит второй раз работу не прерывает');
  assert.deepEqual(said, []);
  finish();
  await runner.idle();
});

test('раз в минуту: свой push и рано начатая работа дело не прерывают', async () => {
  putJob(root, job(), { now: 0 });
  const seen = [];
  let has = null; // рабочей копии ещё нет
  const { runner, started, finish } = rig({ g: gitlab({ sha: 'bbb' }), hasCommit: (where, sha) => { seen.push([where, sha]); return has; } });
  runner.kick('mr');
  await runner.sweep();
  has = true;
  await runner.sweep();
  assert.equal(started[0].signal.aborted, false);
  assert.deepEqual(seen[0], [{ repo: 'o/f', iid: 7 }, 'bbb']);
  finish();
  await runner.idle();
});

test('раз в минуту: GitLab не ответил - ничего не бросаем', async () => {
  putJob(root, job(), { now: 0 });
  const { runner, started, finish } = rig({ g: gitlab(new Error('502')) });
  runner.kick('mr');
  await runner.sweep();
  assert.equal(started[0].signal.aborted, false);
  assert.equal(state().status, 'work');
  finish();
  await runner.idle();
});

test('раз в минуту: дело закрыли руками - работа остановлена, закрытым и осталось', async () => {
  putJob(root, job(), { now: 0 });
  const { runner, started } = rig({ g: gitlab({}), hasCommit: () => true });
  runner.kick('mr');
  closeJob(root, 'mr:o/f!7', 'закрыл сам', { now: 0 });
  await runner.sweep();
  await runner.idle();
  assert.equal(started[0].signal.aborted, true);
  assert.deepEqual([state().status, state().closed, started.length], ['done', 'закрыл сам', 1]);
});

test('дело успело закончиться, хотя его уже бросали: итог сохраняется', async () => {
  putJob(root, job(), { now: 0 });
  let release;
  const { runner, said } = rig({ g: gitlab({ state: 'merged' }), handlers: { mr: () => new Promise((r) => { release = r; }) } });
  runner.kick('mr');
  await runner.sweep();
  release({ text: 'запушено', result: { mr: 'done' } });
  await runner.idle();
  assert.deepEqual(state().result, { mr: 'done' });
  assert.deepEqual(said, ['запушено']);
});

test('демон сам проверяет начатое раз в минуту: MR влили посреди разбора - агент остановлен', async () => {
  let clock = 0;
  const calls = [];
  const said = [];
  await cmdWatchDaemon({ autoResolve: true }, {
    env: {}, stateRoot: root, locksRoot: root, now: () => clock, cycles: 14, log: () => {},
    loadCfg: (env, { project } = {}) => ({ projects: { front: {} }, activeProject: project ?? '', repo: 'org/front', watch: { enabled: true, intervalSeconds: 3600 }, judge: { roles: {}, profiles: {} }, telegram: {} }),
    makeCtx: (cfg) => ({ cfg, repo: cfg.repo, g: { getMR: async (repo, iid) => { calls.push(clock / 1000); return { iid, state: clock < 100_000 ? 'opened' : 'merged', sha: 'a' }; } } }),
    poll: async () => ({ events: [], rows: [{ iid: 7, title: 'MR', threads: [{ id: 'd', last: 't1' }], files: [], behind: 0 }], notified: 0 }),
    resolveAllImpl: (ctx, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ ok: false, mrs: [{ iid: 7, sync: { status: 'failed', code: 'canceled', error: 'остановлен' }, threads: { status: 'blocked' } }] }), { once: true });
    }),
    sayImpl: async (cfg, text) => { said.push(text); }, gcWorktreesImpl: async () => [], gcLocksImpl: () => [], runWaitsImpl: async () => {},
    sleep: async () => { await new Promise((r) => setTimeout(r, 5)); clock += 10_000; },
  });
  assert.deepEqual(calls, [60, 120], 'каждую минуту, а не каждый круг');
  assert.equal(findJob(root, 'mr:org/front!7', { now: clock }).status, 'done');
  assert.equal(said.length, 1);
  assert.match(said[0], /MR уже влит/);
});

test('база дел сломалась: демон жив, владельцу одно сообщение', async () => {
  let clock = 0;
  const said = [];
  const { cycles } = await cmdWatchDaemon({ autoResolve: true }, {
    env: {}, stateRoot: root, locksRoot: root, now: () => clock, cycles: 5, log: () => {},
    loadCfg: () => ({ projects: { front: {} }, repo: 'org/front', watch: { enabled: true, intervalSeconds: 3600 }, judge: { roles: {}, profiles: {} }, telegram: {} }),
    makeCtx: () => ({}),
    poll: async () => { mkdirSync(path.join(root, 'beads')); return { events: [], rows: [], notified: 0 }; }, // каталог есть, базы в нём нет
    sayImpl: async (cfg, text) => { said.push(text); }, gcWorktreesImpl: async () => [], gcLocksImpl: () => [], runWaitsImpl: async () => {},
    sleep: async () => { clock += 60_000; },
  });
  assert.equal(cycles, 5);
  assert.equal(said.length, 1);
  assert.match(said[0], /База дел не отвечает/);
});
