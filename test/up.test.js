import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdUp, BRANCH_SYNC_INTERVAL_MS } from '../src/commands/up.js';

const fakeSpawn = (calls) => (node, args, opts) => {
  const p = new EventEmitter();
  Object.assign(p, { pid: calls.length + 1, exitCode: null, signalCode: null, killed: [] });
  p.kill = (sig) => { p.killed.push(sig); p.signalCode = sig; queueMicrotask(() => p.emit('exit', null, sig)); };
  calls.push({ args, env: opts.env, p });
  return p;
};

test('up: токен из файла уходит в env бота и демона, Ctrl+C гасит обоих', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsh-up-'));
  const tokenFile = path.join(dir, 'tok');
  writeFileSync(tokenFile, '123:abc\n');
  const calls = [];
  const signals = {};
  const done = cmdUp({}, { env: {}, tokenFile, readSecretImpl: () => null, spawn: fakeSpawn(calls), argv: ['node', 'fsh'], onSignal: (s, fn) => { signals[s] = fn; }, log: () => {} });
  assert.deepEqual(calls.map((c) => c.args), [['fsh', 'bot'], ['fsh', 'watch', '--daemon']]);
  assert.ok(calls.every((c) => c.env.FS_HARNESS_TELEGRAM === '123:abc'));
  signals.SIGINT();
  assert.deepEqual(await done, { ok: true });
  assert.ok(calls.every((c) => c.p.killed[0] === 'SIGINT'));
  rmSync(dir, { recursive: true, force: true });
});

test('up: упал один — второй погашен, команда падает', async () => {
  const calls = [];
  const done = cmdUp({}, { env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: fakeSpawn(calls), argv: ['node', 'fsh'], onSignal: () => {}, log: () => {} });
  calls[0].p.exitCode = 1;
  calls[0].p.emit('exit', 1, null);
  await assert.rejects(done, { code: 'child_failed' });
  assert.deepEqual(calls[1].p.killed, ['SIGTERM']);
});

test('up: нет ни файла, ни env — понятная ошибка', () => {
  assert.throws(() => cmdUp({}, { env: {}, tokenFile: '/nonexistent/tok', spawn: () => assert.fail() }), { code: 'secret_missing' });
});

test('up: есть токен MM-бота — поднимает всех троих (bot, watch, qa-bot)', async () => {
  const calls = [];
  const signals = {};
  const done = cmdUp({}, {
    env: { FS_HARNESS_TELEGRAM: 'tok:dev' },
    readSecretImpl: (name) => (name === 'mattermost-qa' ? 'mm-qa' : null),
    spawn: fakeSpawn(calls),
    argv: ['node', 'fsh'],
    onSignal: (s, fn) => { signals[s] = fn; },
    log: () => {},
  });
  assert.deepEqual(calls.map((c) => c.args), [['fsh', 'bot'], ['fsh', 'watch', '--daemon'], ['fsh', 'qa-bot']]);
  signals.SIGINT();
  assert.deepEqual(await done, { ok: true });
  assert.ok(calls.every((c) => c.p.killed[0] === 'SIGINT'));
});

// Ручной таймер: ловит, что и на сколько поставлено, и что снято.
const fakeTimers = () => {
  const t = { pending: null, ms: null, cleared: [] };
  t.setTimer = (fn, ms) => { t.pending = fn; t.ms = ms; return 'timer'; };
  t.clearTimer = (id) => { t.cleared.push(id); };
  return t;
};
const tick = () => new Promise((r) => setImmediate(r));

test('up: синхронизация веток сразу на старте и снова через час, Ctrl+C снимает таймер', async () => {
  const calls = [];
  const signals = {};
  const timers = fakeTimers();
  const runs = [];
  const done = cmdUp({}, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: fakeSpawn(calls), argv: ['node', 'fsh'],
    onSignal: (s, fn) => { signals[s] = fn; }, log: () => {},
    branchRepos: ['~/a', '~/b'], syncImpl: async (dirs) => { runs.push(dirs); }, ...timers,
  });
  await tick();
  assert.deepEqual(runs, [['~/a', '~/b']]);
  assert.equal(timers.ms, BRANCH_SYNC_INTERVAL_MS);
  await timers.pending();
  assert.equal(runs.length, 2);
  signals.SIGINT();
  assert.deepEqual(timers.cleared, ['timer']);
  assert.deepEqual(await done, { ok: true });
});

test('up: сбой синхронизации пишется в лог, процессы живы, следующий круг по расписанию', async () => {
  const calls = [];
  const signals = {};
  const timers = fakeTimers();
  const lines = [];
  const done = cmdUp({}, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: fakeSpawn(calls), argv: ['node', 'fsh'],
    onSignal: (s, fn) => { signals[s] = fn; }, log: (m) => lines.push(m),
    branchRepos: ['~/a'], syncImpl: async () => { throw new Error('git сломался'); }, ...timers,
  });
  await tick();
  assert.ok(lines.includes('fsh up: ветки: синхронизация упала - git сломался'));
  assert.ok(calls.every((c) => c.p.killed.length === 0));
  assert.equal(timers.ms, BRANCH_SYNC_INTERVAL_MS);
  signals.SIGINT();
  assert.deepEqual(await done, { ok: true });
});

test('up: пустой branchSync.repos — синхронизации нет; не список — config_invalid', async () => {
  const timers = fakeTimers();
  const signals = {};
  let ran = false;
  const done = cmdUp({}, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: fakeSpawn([]), argv: ['node', 'fsh'],
    onSignal: (s, fn) => { signals[s] = fn; }, log: () => {},
    branchRepos: [], syncImpl: async () => { ran = true; }, ...timers,
  });
  await tick();
  assert.equal(ran, false);
  assert.equal(timers.pending, null);
  signals.SIGINT();
  await done;
  assert.throws(() => cmdUp({}, { env: { FS_HARNESS_TELEGRAM: 't' }, branchRepos: '~/a', spawn: () => assert.fail() }), { code: 'config_invalid' });
});

// --- задача 15: mentions.enabled ---

test('up --auto: дети получают FS_HARNESS_AUTO, без флага его нет', () => {
  const auto = [];
  cmdUp({ auto: true }, { env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: fakeSpawn(auto), argv: ['node', 'fsh'], onSignal: () => {}, log: () => {} });
  assert.ok(auto.every((c) => c.env.FS_HARNESS_AUTO === '1'));
  const plain = [];
  cmdUp({}, { env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: fakeSpawn(plain), argv: ['node', 'fsh'], onSignal: () => {}, log: () => {} });
  assert.ok(plain.every((c) => c.env.FS_HARNESS_AUTO === undefined));
});

// --- скиллы на старте ---
const upSkills = (extra = {}) => {
  const order = [];
  const timers = [];
  const signals = {};
  const p = () => Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill() {} });
  cmdUp({}, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn: p, argv: ['node', 'fsh'],
    onSignal: (sig, fn) => { signals[sig] = fn; }, log: () => {},
    setTimer: (fn) => { timers.push(fn); return {}; }, clearTimer: () => {},
    branchRepos: ['~/a'], syncImpl: async () => { order.push('ветки'); },
    skillRepos: ['~/a', '~/b'], syncSkillsImpl: async (dirs, o) => { order.push(`скиллы ${dirs.join(' ')}`); order.signal = o.signal; },
    ...extra,
  }).catch(() => {});
  return { order, timers, signals };
};
const settle = () => new Promise((r) => setImmediate(r));

test('up: fsk sync один раз на старте, после подтягивания веток, а не каждый час', async () => {
  const r = upSkills();
  await settle();
  assert.deepEqual(r.order.slice(), ['ветки', 'скиллы ~/a ~/b']);
  r.timers.at(-1)();
  await settle();
  assert.deepEqual(r.order.slice(), ['ветки', 'скиллы ~/a ~/b', 'ветки']);
});

test('up: скиллы идут и без списка веток, сбой не роняет процессы, стоп их обрывает', async () => {
  const off = upSkills({ branchRepos: [] });
  await settle();
  assert.deepEqual(off.order.slice(), ['скиллы ~/a ~/b']);
  off.signals.SIGINT();
  assert.equal(off.order.signal.aborted, true);
  upSkills({ syncSkillsImpl: async () => { throw new Error('сломалось'); } });
  await settle();
});

test('up: порченый skillSync.repos - ошибка конфигурации', () => {
  assert.throws(() => cmdUp({}, { env: { FS_HARNESS_TELEGRAM: 't' }, skillRepos: '~/a', spawn: () => assert.fail() }), { code: 'config_invalid' });
});
