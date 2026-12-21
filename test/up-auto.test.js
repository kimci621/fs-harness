import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cmdUp } from '../src/commands/up.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';

const upWith = (opts, mm = false) => {
  const started = [];
  const spawn = (node, args) => {
    const p = new EventEmitter();
    Object.assign(p, { pid: 1, exitCode: null, signalCode: null, kill() {} });
    started.push(args.slice(1).join(' '));
    return p;
  };
  cmdUp(opts, {
    env: { FS_HARNESS_TELEGRAM: 't' },
    readSecretImpl: () => (mm ? 'mm' : null),
    spawn, argv: ['node', 'fsh'], onSignal: () => {}, log: () => {},
  });
  return started;
};

test('up --auto поднимает mentions и передаёт watch флаг --auto-resolve', () => {
  assert.deepEqual(upWith({ auto: true }), ['bot', 'watch --daemon --auto-resolve', 'mentions --daemon']);
});

test('up --auto: qa-bot по-прежнему только при токене', () => {
  assert.deepEqual(upWith({ auto: true }, true), ['bot', 'watch --daemon --auto-resolve', 'mentions --daemon', 'qa-bot']);
});

test('без --auto список процессов прежний', () => {
  assert.deepEqual(upWith({}), ['bot', 'watch --daemon']);
});

test('autoResolve из opts перекрывает выключённый конфиг', async () => {
  const run = async (opts) => {
    const resolved = [];
    let clock = 0;
    await cmdWatchDaemon(opts, {
      env: {},
      loadCfg: (env, { project } = {}) => ({
        projects: { front: {} }, activeProject: project ?? '', repo: project ? `org/${project}` : '',
        watch: { enabled: true, intervalSeconds: 10, autoResolve: false },
        judge: { roles: {}, profiles: {} }, telegram: {},
      }),
      makeCtx: (cfg) => ({ cfg, repo: cfg.repo }),
      poll: async () => ({ events: [{ iid: 7 }], notified: 1 }),
      resolveAllImpl: async (ctx, o) => { resolved.push(o.only[0]); return { ok: true, mrs: [] }; },
      sayImpl: async () => {},
      runWaitsImpl: async () => {},
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      cycles: 1,
      log: () => {},
    });
    return resolved;
  };
  assert.deepEqual(await run({ autoResolve: true }), [7]);
  assert.deepEqual(await run({}), []);
});

// --- задача 2: перезапуск ---
import { restartDelayMs } from '../src/commands/up.js';

test('restartDelayMs растёт и упирается в 5 минут', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(restartDelayMs), [30000, 60000, 120000, 300000, 300000, 300000]);
});

// Стенд: процессы-заглушки, ручные таймеры и часы.
const rig = (opts) => {
  const procs = [];
  const timers = [];
  const logs = [];
  const notes = [];
  let clock = 0;
  const spawn = (node, args) => {
    const p = new EventEmitter();
    Object.assign(p, { pid: 1, exitCode: null, signalCode: null, args: args.slice(1).join(' '), killed: 0, kill() { this.killed++; } });
    procs.push(p);
    return p;
  };
  const result = cmdUp(opts, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null,
    spawn, argv: ['node', 'fsh'], onSignal: () => {}, log: (m) => logs.push(m),
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.cleared = true; },
    now: () => clock,
    notify: async (m) => { notes.push(m); },
  });
  result.catch(() => {});
  return { procs, timers, logs, notes, result, tick: (ms) => { clock += ms; } };
};

test('в --auto упавший процесс поднимается, остальные живут', () => {
  const r = rig({ auto: true });
  const [bot, watch, mentions] = r.procs;
  mentions.exitCode = 1;
  mentions.emit('exit', 1, null);
  assert.equal(r.timers.at(-1).ms, 30000);
  r.timers.at(-1).fn();
  assert.equal(r.procs.length, 4);
  assert.equal(r.procs[3].args, 'mentions --daemon');
  assert.equal(bot.killed + watch.killed, 0);
});

test('в --auto подряд падающий процесс ждёт дольше, стабильный запуск сбрасывает счётчик', () => {
  const r = rig({ auto: true });
  const crash = () => { const p = r.procs.at(-1); p.emit('exit', 1, null); const t = r.timers.at(-1); t.fn(); return t.ms; };
  r.procs.length = 1; // следим только за последним запущенным
  const first = r.procs[0];
  first.emit('exit', 1, null);
  assert.equal(r.timers.at(-1).ms, 30000);
  r.timers.at(-1).fn();
  assert.equal(crash(), 60000);
  r.tick(11 * 60 * 1000);
  assert.equal(crash(), 30000);
});

test('в --auto пятый подряд перезапуск уходит в лог и в Telegram', () => {
  const r = rig({ auto: true });
  for (let i = 0; i < 5; i++) {
    r.procs.at(-1).emit('exit', 1, null);
    r.timers.at(-1).fn();
  }
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /5 раз подряд/);
});

test('в --auto остановка во время паузы перед перезапуском не зависает', async () => {
  const signals = {};
  const procs = [];
  const timers = [];
  const p = cmdUp({ auto: true }, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null,
    spawn: () => { const e = new EventEmitter(); Object.assign(e, { pid: 1, exitCode: null, signalCode: null, kill() { this.exitCode = 0; setImmediate(() => this.emit('exit', 0, null)); } }); procs.push(e); return e; },
    argv: ['node', 'fsh'], onSignal: (s, fn) => { signals[s] = fn; }, log: () => {},
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimer: () => {},
  });
  procs[2].exitCode = 1;
  procs[2].emit('exit', 1, null);
  signals.SIGTERM();
  assert.deepEqual(await p, { ok: true });
});

test('без --auto падение одного гасит всех (поведение прежнее)', async () => {
  const r = rig({});
  const [bot, watch] = r.procs;
  watch.exitCode = 1;
  watch.emit('exit', 1, null);
  assert.equal(bot.killed, 1);
  assert.equal(r.timers.length, 0);
  bot.emit('exit', 0, null);
  await assert.rejects(r.result, /процесс упал/);
});
