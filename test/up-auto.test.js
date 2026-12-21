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
