import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { putJob, nextJob, finishJob, failJob, findJob, autoJobs } from '../src/auto-queue.js';
import { createRunner } from '../src/auto-runner.js';
import { pause } from '../src/pause.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';
import { snapshot, diffSnapshots, workPrint } from '../src/watch.js';

const MIN = 60_000;
let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'fsh-autoq-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const job = (over = {}) => ({ key: 'mr:o/f!7', kind: 'mr', lane: 'mr', project: 'front', iid: 7, print: 'a', ...over });

test('очередь: паузы растут 5 мин, 30 мин, 2 ч, 6 ч, 24 ч и дальше сутки; человека зовём на третьем сбое', () => {
  putJob(root, job(), { now: 0 });
  let now = 0;
  const pauses = [];
  const tells = [];
  for (let i = 0; i < 6; i++) {
    const j = nextJob(root, 'mr', { now });
    assert.ok(j, `дело на месте после сбоя ${i}`);
    const r = failJob(root, j, new Error('упал'), { now });
    pauses.push((r.next_at - now) / MIN);
    tells.push(r.tell);
    assert.equal(nextJob(root, 'mr', { now: r.next_at - 1 }), null, 'раньше срока не берём');
    now = r.next_at;
  }
  assert.deepEqual(pauses, [5, 30, 120, 360, 1440, 1440]);
  assert.deepEqual(tells, [false, false, true, false, false, false]);
});

test('очередь: ожидание снаружи попыткой не считается и ждёт названный срок', () => {
  putJob(root, job(), { now: 0 });
  const r = failJob(root, nextJob(root, 'mr', { now: 0 }), { postpone: true, retry_after: 7200, message: 'лимит' }, { now: 0 });
  assert.deepEqual([r.attempts, r.next_at, r.tell], [0, 7_200_000, false]);
});

test('очередь: событие во время работы не теряется, сделанное сверка второй раз не берёт', () => {
  putJob(root, job(), { now: 0 });
  const running = nextJob(root, 'mr', { now: 0 });
  putJob(root, job({ print: 'b' }), { now: 1 });
  finishJob(root, running, { now: 2 });
  const again = nextJob(root, 'mr', { now: 2 });
  assert.equal(again?.print, 'b', 'новое событие берётся ещё раз');
  finishJob(root, again, { now: 3 });
  assert.equal(putJob(root, job({ print: 'b' }), { now: 4, fresh: false }), false, 'та же работа уже сделана');
  assert.equal(putJob(root, job({ print: 'c' }), { now: 5, fresh: false }), true, 'другая работа - берём');
});

const cfgOf = (env, { project } = {}) => ({
  projects: { front: {} }, activeProject: project ?? '', repo: 'org/front',
  watch: { enabled: true, intervalSeconds: 10 }, judge: { roles: {}, profiles: {} }, telegram: { allowed_user_ids: [1] },
});
const row = (over = {}) => ({ iid: 7, title: 'MR', threads: [{ id: 'd', last: 't1' }], files: [], behind: 0, ...over });
const fail = (sync) => ({ ok: false, mrs: [{ iid: 7, sync: { status: 'failed', error: 'упал', code: 'agent_failed', ...sync }, threads: { status: 'blocked' }, mm: { status: 'not_needed' } }] });
const done = { ok: true, mrs: [{ iid: 7, sync: { status: 'done' }, threads: { status: 'not_needed' }, mm: { status: 'not_needed' } }] };

// Один запуск демона: опрос отдаёт rows, часы идут на stepMs за круг.
const daemon = async ({ results, rows = [row()], events = [], cycles = 1, clock, stepMs = 0 }) => {
  const calls = [];
  const said = [];
  await cmdWatchDaemon({ autoResolve: true }, {
    env: {}, loadCfg: cfgOf, makeCtx: (cfg) => ({ cfg, repo: cfg.repo }), stateRoot: root, locksRoot: root,
    poll: async () => ({ events: events.splice(0), rows, notified: 0 }),
    resolveAllImpl: async (ctx, o) => { calls.push({ at: clock.now, ...o }); return results.shift() ?? done; },
    sayImpl: async (cfg, text, buttons) => { said.push({ text, buttons }); },
    gcWorktreesImpl: async () => [], gcLocksImpl: () => [], runWaitsImpl: async () => {},
    sleep: async () => { await new Promise((r) => setTimeout(r, 5)); clock.now += stepMs; },
    now: () => clock.now, cycles, log: () => {},
  });
  return { calls, said };
};

test('демон --auto-resolve: сбой переживает перезапуск, повтор приходит в срок', async () => {
  const clock = { now: 1_000_000 };
  const first = await daemon({ results: [fail()], clock });
  assert.equal(first.calls.length, 1, 'работа из снимка взята без события');
  assert.equal(first.calls[0].limitsRoot, root, 'лимиты читаются из общего состояния');
  assert.equal(first.calls[0].crossReview, true);
  assert.deepEqual(first.said, [], 'о первом сбое молчим');
  clock.now += 4 * MIN;
  assert.equal((await daemon({ results: [], clock })).calls.length, 0, 'рано');
  clock.now += 2 * MIN;
  const second = await daemon({ results: [done], clock });
  assert.equal(second.calls.length, 1, 'новый процесс продолжил');
  assert.match(second.said[0].text, /!7/);
  assert.equal(findJob(root, 'mr:org/front!7', { now: clock.now }).status, 'done');
  clock.now += 60 * MIN;
  assert.equal((await daemon({ results: [], clock })).calls.length, 0, 'те же треды (ждут человека) второй раз не гоняем');
});

test('демон --auto-resolve: на третьем сбое сообщение с кнопкой, повторы продолжаются', async () => {
  const clock = { now: 0 };
  const { calls, said } = await daemon({ results: [fail(), fail(), fail(), fail(), done], clock, cycles: 60, stepMs: 10 * MIN });
  assert.equal(calls.length, 5, 'четыре сбоя и успех');
  assert.equal(said.length, 2);
  assert.match(said[0].text, /Сбой 3-й раз подряд/);
  assert.equal(said[0].buttons[0][0].text, '🔁 Повторить');
  assert.match(said[1].text, /✅/);
});

test('демон --auto-resolve: лимит подписки - очередь ждёт сброса и говорит об этом один раз', async () => {
  const clock = { now: 0 };
  const limited = () => fail({ code: 'agent_rate_limited', transient: true, retry_after: 3 * 3600 });
  const { calls, said } = await daemon({ results: [limited(), done], clock, cycles: 20, stepMs: 10 * MIN });
  assert.deepEqual(calls.map((c) => c.at / MIN), [0, 180]);
  assert.match(said[0].text, /Лимит подписки до/);
  assert.equal(autoJobs(root, { now: clock.now })[0].attempts, 0, 'лимит - не попытка');
});

test('снимок: MR без реплик и коммитов 14 дней от target не догоняем, конфликт на нём - работа', async () => {
  const now = Date.parse('2026-12-22T00:00:00Z');
  const mrs = [{ iid: 1, title: 'старый', source_branch: 'a', target_branch: 'dev', web_url: 'u', created_at: '2026-10-01T00:00:00Z' }];
  const ctx = (notes) => ({ repo: 'o/f', g: {
    me: async () => ({ username: 'me' }), listOpenMRs: async () => mrs.map((m) => ({ ...m })), listMRPipelines: async () => [], getApprovals: async () => ({}),
    getDiscussions: async () => [{ id: 'd', notes }],
  } });
  const note = (created_at, system = false) => ({ resolvable: false, system, author: { username: 'rev' }, created_at, body: 'x' });
  const take = async (notes, git) => (await snapshot(ctx(notes), { probe: () => git, staleDays: 14, now })).mrs[0];

  const quiet = await take([note('2026-12-01T00:00:00Z'), note('2026-12-21T00:00:00Z', true)], { files: [], behind: 50 });
  assert.equal(quiet.stale, true, 'системная запись движением не считается');
  assert.equal(workPrint(quiet), null);
  const prev = { v: 2, mrs: [{ ...quiet, behind: 2 }] };
  assert.deepEqual(diffSnapshots(prev, { v: 2, mrs: [quiet] }), [], 'переход порога на застрявшем - не событие');

  const conflicted = await take([], { files: ['a.js'], behind: 50 });
  assert.ok(workPrint(conflicted), 'конфликт решаем и на застрявшем');

  const alive = await take([note('2026-12-21T00:00:00Z')], { files: [], behind: 50 });
  assert.equal(alive.stale, false);
  assert.equal(diffSnapshots({ v: 2, mrs: [quiet] }, { v: 2, mrs: [alive] })[0].behind, 50, 'ожил - отставание снова новость');
  const committed = await take([], { files: [], behind: 50, moved_at: '2026-12-20T00:00:00Z' });
  assert.equal(committed.stale, false, 'свой коммит - движение');
});

test('демон остановили, когда дело уже вышло: после перезапуска оно не повторяется', async () => {
  const ac = new AbortController();
  const said = [];
  putJob(root, job({ key: 'remind:o/f!7', kind: 'remind', lane: 'chat' }), { now: 0 });
  const runner = createRunner({
    stateRoot: root, env: {}, log: () => {}, signal: ac.signal, now: () => 0, loadCfg: () => ({ repo: 'o/f' }), makeCtx: () => ({}),
    say: async (_, text) => { said.push(text); },
    handlers: { remind: async () => { ac.abort(); return { text: 'напомнил' }; } },
  });
  runner.kick('chat');
  await runner.idle();
  assert.equal(findJob(root, 'remind:o/f!7', { now: 0 }).status, 'done');
  assert.deepEqual(said, ['напомнил']);
});

test('MR из главной ветки: ни событие, ни сверка дела не заводят', async () => {
  const clock = { now: 0 };
  const rows = [row({ iid: 8, branch: 'master', target: 'dev' }), row({ iid: 9, branch: 'release/12', target: 'dev' }), row({ branch: 'feature/a', target: 'dev' })];
  const { calls } = await daemon({ results: [], rows, events: [{ iid: 8, title: 'MR', branch: 'master', target: 'dev', threads: 1 }], clock });
  assert.deepEqual(calls.map((c) => c.only), [[7]]);
  assert.deepEqual(autoJobs(root, { now: 0 }).map((j) => j.iid), [7]);
});

// Разборщик с делами, которые заканчиваются по команде теста.
const lanes = (signal = new AbortController().signal) => {
  const open = new Map();
  const order = [];
  const hold = (j) => new Promise((resolve) => { order.push(j.key); open.set(j.key, () => { open.delete(j.key); resolve({}); }); });
  const runner = createRunner({
    stateRoot: root, env: {}, log: () => {}, signal, now: () => 0, loadCfg: () => ({ repo: 'o/f' }), makeCtx: () => ({}), say: async () => {},
    handlers: { mr: hold, ci: hold, task: hold },
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return { runner, open, order, close: async (key) => { open.get(key)(); await settle(); } };
};
const mrJobs = (...iids) => iids.forEach((iid) => putJob(root, job({ key: `mr:o/f!${iid}`, iid }), { now: 0 }));

test('MR разбираются отдельно: до пяти разом, шестой берётся на освободившееся место', async () => {
  mrJobs(1, 2, 3, 4, 5, 6, 7);
  const { runner, open, order, close } = lanes();
  runner.kick('mr');
  assert.deepEqual([...open.keys()], [1, 2, 3, 4, 5].map((i) => `mr:o/f!${i}`));
  runner.kick('mr');
  assert.equal(open.size, 5, 'повторный толчок не добавляет шестого');
  await close('mr:o/f!3');
  assert.deepEqual([open.size, order.at(-1)], [5, 'mr:o/f!6']);
  for (const key of ['mr:o/f!1', 'mr:o/f!2', 'mr:o/f!4', 'mr:o/f!5', 'mr:o/f!6', 'mr:o/f!7']) await close(key);
  await runner.idle();
  assert.equal(order.length, 7, 'каждый MR взяли один раз');
});

test('MR, который пришёл позже, занимает свободное место и не ждёт начатых', async () => {
  mrJobs(1);
  const { runner, open, close } = lanes();
  runner.kick('mr');
  mrJobs(2);
  runner.kick('mr');
  assert.deepEqual([...open.keys()], ['mr:o/f!1', 'mr:o/f!2']);
  await close('mr:o/f!1');
  await close('mr:o/f!2');
  await runner.idle();
});

test('разбор и починка CI одного MR идут по очереди: ветка у них одна', async () => {
  mrJobs(1, 2);
  putJob(root, job({ key: 'ci:o/f!1', kind: 'ci', iid: 1 }), { now: 0 });
  putJob(root, job({ key: 'ci:o/g!1', kind: 'ci', iid: 1, project: 'back' }), { now: 0 });
  const { runner, open, close } = lanes();
  runner.kick('mr');
  assert.deepEqual([...open.keys()].sort(), ['ci:o/f!1', 'ci:o/g!1', 'mr:o/f!2'], 'тот же номер в другом проекте - другой MR');
  await close('ci:o/f!1');
  assert.ok(open.has('mr:o/f!1'), 'дождался своей очереди');
  for (const key of [...open.keys()]) await close(key);
  await runner.idle();
});

test('остальные полосы по-прежнему по одному делу, а стоп-файл не даёт занять свободное место', async () => {
  for (const n of [1, 2]) putJob(root, { key: `task:${n}`, kind: 'task', lane: 'long', project: 'front', print: 'a' }, { now: 0 });
  mrJobs(1, 2, 3, 4, 5, 6);
  const { runner, open, close } = lanes();
  runner.kick('long');
  assert.deepEqual([...open.keys()], ['task:1']);
  runner.kick('mr');
  pause(root);
  await close('mr:o/f!1');
  await close('task:1');
  assert.deepEqual([...open.keys()], [2, 3, 4, 5].map((i) => `mr:o/f!${i}`), 'начатое доделываем, новое не берём');
  for (const key of [...open.keys()]) await close(key);
  await runner.idle();
});
