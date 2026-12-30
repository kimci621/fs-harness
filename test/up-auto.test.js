import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { behindMaster, cmdUp } from '../src/commands/up.js';
import { execFileSync } from 'node:child_process';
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

test('up --auto из отставшей папки не стартует, обычный up стартует', () => {
  const spawned = [];
  const deps = {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, onSignal: () => {}, log: () => {}, behind: () => 4,
    spawn: () => { spawned.push(1); return Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill() {} }); },
  };
  for (const dryRun of [false, true]) assert.throws(() => cmdUp({ auto: true, dryRun }, deps), (e) => e.code === 'fsh_outdated' && /на 4 коммитов/.test(e.message));
  assert.equal(spawned.length, 0);
  cmdUp({}, deps);
  assert.equal(spawned.length, 2);
});

test('behindMaster считает коммиты origin/master, которых нет в папке', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsh-behind-'));
  try {
    assert.equal(behindMaster(dir), 0, 'не git-копия');
    const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'a');
    const old = git('rev-parse', 'HEAD');
    git('commit', '-q', '--allow-empty', '-m', 'b');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    assert.equal(behindMaster(dir), 0);
    git('reset', '-q', '--hard', old);
    assert.equal(behindMaster(dir), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
const rig = (opts, extra = {}) => {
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
    ...extra,
  });
  result.catch(() => {});
  return { procs, timers, logs, notes, result, tick: (ms) => { clock += ms; } };
};

test('в --auto паузы перезапуска берутся из конфига', () => {
  const r = rig({ auto: true }, { restartBackoffSeconds: [1, 2] });
  r.procs.at(-1).emit('exit', 1, null);
  assert.equal(r.timers.at(-1).ms, 1000);
  r.timers.at(-1).fn();
  r.procs.at(-1).emit('exit', 1, null);
  assert.equal(r.timers.at(-1).ms, 2000);
});

test('порченый restartBackoffSeconds в конфиге — ошибка конфигурации, а не тихий дефолт', () => {
  assert.throws(() => rig({ auto: true }, { restartBackoffSeconds: [30, 'минута'] }), { code: 'config_invalid' });
  assert.throws(() => rig({ auto: true }, { restartBackoffSeconds: [] }), { code: 'config_invalid' });
});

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

// --- хвосты задачи 1 ---
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdWatch } from '../src/commands/watch.js';

const daemonCfg = (autoResolve) => ({
  projects: { front: {} }, activeProject: '', repo: 'org/front',
  watch: { enabled: true, intervalSeconds: 10, autoResolve },
  judge: { roles: {}, profiles: {} }, telegram: {},
});

test('cmdWatch: форсированный autoResolve убирает кнопку resolve-all', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fs-up-auto-'));
  const state = { mrs: [{ iid: 5, title: 'MR', source_branch: 'f', target_branch: 'dev', web_url: 'https://gl/5', user_notes_count: 1 }], discussions: {} };
  const g = {
    me: async () => ({ username: 'me' }),
    listOpenMRs: async () => state.mrs,
    listMRPipelines: async () => [],
    getApprovals: async () => ({}),
    getDiscussions: async (repo, iid) => state.discussions[iid] ?? [],
  };
  const ctx = { g, repo: 'a/b', cfg: { activeProject: 'front', telegram: { chat_id: '42', bot_token: 'tok', allowed_user_ids: [1] }, watch: { autoResolve: false } } };
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) }; };
  const base = { asObject: true, file: path.join(dir, 's.json'), stateRoot: path.join(dir, 'st'), fetchImpl, probe: () => ({ files: [], behind: 0 }) };
  await cmdWatch(ctx, base);
  const ask = async (extra) => {
    state.discussions[5] = [...(state.discussions[5] ?? []), { id: `d${sent.length}`, notes: [{ resolvable: true, resolved: false, system: false, author: { username: 'rev' }, created_at: `t${sent.length}`, body: 'поправь' }] }];
    await cmdWatch(ctx, { ...base, ...extra });
    return sent.at(-1);
  };
  assert.ok((await ask({})).reply_markup, 'без форсирования кнопка есть');
  const forced = await ask({ autoResolve: true });
  assert.equal(forced.reply_markup, undefined);
  assert.match(forced.text, /Разбираю сам/);
  rmSync(dir, { recursive: true, force: true });
});

test('демон передаёт форсированный autoResolve в poll', async () => {
  const seen = [];
  await cmdWatchDaemon({ autoResolve: true }, {
    env: {}, loadCfg: () => daemonCfg(false), makeCtx: (cfg) => ({ cfg, repo: cfg.repo }),
    poll: async (ctx, o) => { seen.push(o.autoResolve); return { events: [], notified: 0 }; },
    resolveAllImpl: async () => ({ ok: true, mrs: [] }), sayImpl: async () => {}, runWaitsImpl: async () => {},
    sleep: async () => {}, now: () => 0, cycles: 1, log: () => {},
  });
  assert.deepEqual(seen, [true]);
});

test('повтор после сбоя перечитывает конфиг: выключенный autoResolve отменяет его', async () => {
  const run = async (freshAuto) => {
    const timers = [];
    const resolved = [];
    const logs = [];
    let phase = 0;
    await cmdWatchDaemon({}, {
      env: {},
      loadCfg: () => daemonCfg(phase === 0 ? true : freshAuto),
      makeCtx: (cfg) => ({ cfg, repo: cfg.repo }),
      poll: async () => ({ events: [{ iid: 7 }], notified: 1 }),
      resolveAllImpl: async (ctx, o) => {
        resolved.push(o.only[0]);
        return { ok: false, mrs: [{ iid: 7, sync: { status: 'locked' }, threads: { status: 'ok' }, mm: { status: 'skipped' } }] };
      },
      sayImpl: async () => {}, runWaitsImpl: async () => {},
      schedule: (fn) => { timers.push(fn); return () => {}; },
      sleep: async () => {}, now: () => 0, cycles: 1, log: (m) => logs.push(m),
    });
    // Разбор идёт в фоновой цепочке: даём ей дойти до schedule.
    for (let i = 0; i < 50 && !timers.length; i++) await new Promise((r) => setImmediate(r));
    assert.equal(timers.length, 1, 'повтор запланирован');
    phase = 1;
    timers[0]();
    await new Promise((r) => setImmediate(r));
    return { resolved, logs };
  };
  const off = await run(false);
  assert.deepEqual(off.resolved, [7], 'второго разбора нет');
  assert.ok(off.logs.some((m) => /повтор !7 отменён — autoResolve выключен/.test(m)));
  const on = await run(true);
  assert.deepEqual(on.resolved, [7, 7], 'при включённом повтор идёт');
});

// --- задача 15: --dry-run ---

const dryRun = (opts, extra = {}) => {
  const logs = [];
  const res = cmdUp({ ...opts, dryRun: true }, {
    env: { FS_HARNESS_TELEGRAM: 't' },
    readSecretImpl: () => null,
    spawn: () => assert.fail('dry-run не должен ничего запускать'),
    argv: ['node', 'fsh'],
    onSignal: () => assert.fail('dry-run не должен вешать обработчики сигналов'),
    log: (m) => logs.push(m),
    mentions: {
      intervalSeconds: 300, allowed: ['oksana', 'amkopyt'], maxFixesPerDay: 3,
      onVacationUntil: '2026-12-27', fallbackContact: '@emil.latypov',
    },
    isPausedImpl: () => false,
    stateRoot: '/tmp/fsh-dry',
    ...extra,
  });
  return { logs, out: logs.join('\n'), res };
};

test('up --auto --dry-run: ничего не запускает и печатает состав режима', () => {
  const { out, res } = dryRun({ auto: true });
  assert.deepEqual(res, { ok: true, dryRun: true });
  // Процессы берутся из того же списка, что и настоящий запуск.
  assert.match(out, /bot, watch --daemon --auto-resolve, mentions --daemon/);
  assert.match(out, /oksana, amkopyt/);
  assert.match(out, /срочных фиксов в сутки 3/);
  assert.match(out, /раз в 300 с/);
  assert.match(out, /30, 60, 120, 300 с/);
  assert.match(out, /2026-12-27/);
  assert.match(out, /@emil\.latypov/);
  assert.match(out, /\/tmp\/fsh-dry\/PAUSE/);
  assert.match(out, /не поднят/);
});

test('up --dry-run без --auto: список процессов обычный', () => {
  const { out } = dryRun({});
  assert.match(out, /Процессы: bot, watch --daemon$/m);
});

test('up --auto --dry-run: поднятый стоп-файл и пустой белый список видны', () => {
  const { out } = dryRun({ auto: true }, { isPausedImpl: () => true, mentions: { allowed: [] } });
  assert.match(out, /поднят/);
  assert.match(out, /пуст/);
});

test('up --auto --dry-run: паузы перезапуска берутся из конфига', () => {
  const { out } = dryRun({ auto: true }, { restartBackoffSeconds: [5, 10] });
  assert.match(out, /5, 10 с/);
});

// --- ревью задачи 15: dry-run не врёт и проверяет живое ---

test('up --dry-run без --auto: про автономный режим не печатает ничего', () => {
  const { out } = dryRun({});
  assert.match(out, /Процессы: bot, watch --daemon$/m);
  // Лестница перезапуска, белый список, лимиты и отпуск работают только в --auto.
  assert.doesNotMatch(out, /перезапуск упавшего/);
  assert.doesNotMatch(out, /Белый список/);
  assert.doesNotMatch(out, /Отпуск до/);
  assert.doesNotMatch(out, /Стоп-файл/);
});

test('up --auto --dry-run: интервал печатается тот, что возьмёт демон', () => {
  for (const intervalSeconds of [null, 0, undefined, 'ой']) {
    const { out } = dryRun({ auto: true }, { mentions: { allowed: [], intervalSeconds } });
    assert.match(out, /раз в 300 с/, `intervalSeconds: ${String(intervalSeconds)}`);
  }
  const { out } = dryRun({ auto: true }, { mentions: { allowed: [], intervalSeconds: 60 } });
  assert.match(out, /раз в 60 с/);
});

test('up --auto --dry-run: опечатка в белом списке видна и даёт ненулевой код', async () => {
  const { logs, res } = dryRun({ auto: true }, {
    probeMentions: async () => ({ me: { username: 'amir' }, unknown: ['oksana'] }),
  });
  assert.equal((await res).ok, false);
  assert.match(logs.join('\n'), /нет логинов из mentions\.allowed: oksana/);
});

test('up --auto --dry-run: мёртвая сессия чата видна и даёт ненулевой код', async () => {
  const logs = [];
  const res = await cmdUp({ auto: true, dryRun: true }, {
    env: { FS_HARNESS_TELEGRAM: 't' },
    readSecretImpl: () => null,
    spawn: () => assert.fail('dry-run не должен ничего запускать'),
    argv: ['node', 'fsh'],
    log: (m) => logs.push(m),
    mentions: { allowed: ['oksana'] },
    isPausedImpl: () => false,
    stateRoot: '/tmp/fsh-dry',
    probeMentions: async () => { throw new Error('Mattermost отклонил токен (401)'); },
  });
  assert.equal(res.ok, false);
  assert.match(logs.join('\n'), /fsh mm login/);
});

test('up --auto --dry-run: живая проверка прошла — ok', async () => {
  const { res } = dryRun({ auto: true }, {
    probeMentions: async () => ({ me: { username: 'amir' }, unknown: [] }),
  });
  assert.deepEqual(await res, { ok: true, dryRun: true });
});

// --- автономный режим кладёт рабочие токены детям ---

test('up --auto: читает mattermost и jira при старте и отдаёт детям в env', () => {
  const started = [];
  cmdUp({ auto: true }, {
    env: { FS_HARNESS_TELEGRAM: 't' },
    readSecretImpl: (name) => ({ mattermost: 'mm-t0ken', jira: 'jira-t0ken' })[name] ?? null,
    spawn: (_node, _args, o) => { started.push(o.env); return { pid: 1, on: () => {}, kill: () => {} }; },
    argv: ['node', 'fsh'],
    onSignal: () => {},
    log: () => {},
  });
  assert.ok(started.length);
  // Экран при старте разблокирован, дальше гаснет: детям достаётся только то, что уже в env.
  assert.ok(started.every((e) => e.FS_HARNESS_MATTERMOST === 'mm-t0ken' && e.FS_HARNESS_JIRA === 'jira-t0ken'));
});

test('up без --auto: рабочие токены детям не раздаются', () => {
  const started = [];
  cmdUp({}, {
    env: { FS_HARNESS_TELEGRAM: 't' },
    readSecretImpl: (name) => ({ mattermost: 'mm-t0ken', jira: 'jira-t0ken' })[name] ?? null,
    spawn: (_node, _args, o) => { started.push(o.env); return { pid: 1, on: () => {}, kill: () => {} }; },
    argv: ['node', 'fsh'],
    onSignal: () => {},
    log: () => {},
  });
  assert.ok(started.every((e) => e.FS_HARNESS_MATTERMOST === undefined && e.FS_HARNESS_JIRA === undefined));
});

test('up --auto: нет ключа — предупреждение, но запуск идёт', () => {
  const logs = [];
  const started = [];
  cmdUp({ auto: true }, {
    env: { FS_HARNESS_TELEGRAM: 't' },
    readSecretImpl: () => null,
    spawn: (_node, _args, o) => { started.push(o.env); return { pid: 1, on: () => {}, kill: () => {} }; },
    argv: ['node', 'fsh'],
    onSignal: () => {},
    log: (m) => logs.push(m),
  });
  assert.ok(started.length);
  assert.match(logs.join('\n'), /нет ключа mattermost/);
  assert.match(logs.join('\n'), /нет ключа jira/);
});

test('up --auto готовит базу дел до старта процессов; нет bd - не стартует ничего', () => {
  const order = [];
  const up = (opts, prepare) => cmdUp(opts, {
    env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, argv: ['node', 'fsh'], onSignal: () => {}, log: () => {}, prepare,
    spawn: (node, args) => { order.push(args[1]); return Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill() {} }); },
  });
  up({ auto: true }, () => { order.push('база'); return { moved: 0 }; });
  assert.deepEqual(order.splice(0), ['база', 'bot', 'watch', 'mentions']);
  up({}, () => order.push('база'));
  assert.deepEqual(order.splice(0), ['bot', 'watch'], 'без --auto база дел не нужна');
  up({ auto: true, dryRun: true }, () => order.push('база'));
  assert.deepEqual(order, [], '--dry-run ничего не создаёт');
  assert.throws(() => up({ auto: true }, () => { throw Object.assign(new Error('Нет программы bd'), { code: 'bd_missing' }); }), { code: 'bd_missing' });
  assert.deepEqual(order, []);
});
