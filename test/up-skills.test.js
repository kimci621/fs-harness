import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cmdUp } from '../src/commands/up.js';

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
