import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mark, upStatus } from '../src/alive.js';
import { claimJob, failJob, nextJob, putJob, patchJob, releaseJobs } from '../src/auto-queue.js';
import { cmdUp } from '../src/commands/up.js';
import { cmdWatchDaemon, serviceText } from '../src/commands/watch.js';

const MIN = 60_000;
const T0 = new Date(2026, 11, 22, 12).getTime();
const NAMES = ['bot', 'watch', 'mentions'];

function rig(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'up-status-'));
  const up = (at = T0) => mark('up', { auto: true, processes: NAMES }, { root, now: at, pid: 10 });
  const see = (now, more = {}) => upStatus({ root, now, alive: () => true, ...more });
  try { fn({ root, up, see }); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('status: все живы, потом один замолчал', () => rig(({ root, up, see }) => {
  up();
  for (const n of NAMES) mark(n, {}, { root, now: T0 + MIN });
  const good = see(T0 + 2 * MIN);
  assert.equal(good.ok, true);
  assert.deepEqual(good.lines.slice(1), ['✅ bot: работал 1 мин назад', '✅ watch: работал 1 мин назад', '✅ mentions: работал 1 мин назад', 'Очередь: пусто']);

  mark('bot', {}, { root, now: T0 + 30 * MIN });
  mark('mentions', {}, { root, now: T0 + 30 * MIN });
  const bad = see(T0 + 31 * MIN);
  assert.equal(bad.ok, false);
  assert.match(bad.lines[0], /^❌ fsh up --auto с 22\.12/);
  assert.equal(bad.lines[2], '❌ watch: работал 30 мин назад');
}));

test('status: отметка прошлого запуска не считается, на старт есть время', () => rig(({ root, up, see }) => {
  mark('watch', {}, { root, now: T0 - MIN });
  up();
  mark('bot', {}, { root, now: T0 + MIN });
  mark('mentions', {}, { root, now: T0 + MIN });
  assert.equal(see(T0 + 2 * MIN).lines[2], '✅ watch: запускается');
  assert.equal(see(T0 + 25 * MIN).lines[2], '❌ watch: молчит с самого старта, 25 мин');
}));

test('status: не запускали или родитель умер', () => rig(({ up, see }) => {
  assert.deepEqual(see(T0).lines, ['❌ fsh up не запущен.']);
  up();
  const dead = see(T0 + MIN, { alive: () => false });
  assert.equal(dead.ok, false);
  assert.match(dead.lines[0], /не запущен, последний старт 22\.12/);
}));

test('status: очередь, застрявшие дела и PAUSE', () => rig(({ root, up, see }) => {
  up();
  putJob(root, { key: 'a', kind: 'mr', lane: 'mr' }, { now: T0 });
  putJob(root, { key: 'b', kind: 'mr', lane: 'mr' }, { now: T0 });
  patchJob(root, 'b', { attempts: 3, error: { message: 'красный тест' } });
  const res = see(T0 + MIN, { paused: () => true });
  assert.deepEqual(res.lines.slice(-2), ['Очередь: ждут 2, из них не выходит 1', '⏸ Поднят PAUSE: новые дела не берутся. Снять: fsh auto resume']);
  assert.deepEqual(res.stuck, [{ key: 'b', error: 'красный тест' }]);
}));

test('status: видно, что в работе и сколько, что брошено, что ждёт владельца и где смотреть всё', () => rig(({ root, up, see }) => {
  up();
  const put = (key, title) => putJob(root, { key, kind: 'mr', lane: 'mr', iid: Number(key), title }, { now: T0 });
  const take = () => claimJob(root, nextJob(root, 'mr', { now: T0 }), { now: T0 });
  put('1', '!1 Кнопка');
  take();
  releaseJobs(root, { now: T0 });
  put('2', '!2 Форма');
  claimJob(root, { key: '2' }, { now: T0 });
  put('3', '!3 Вопрос');
  failJob(root, claimJob(root, { key: '3' }, { now: T0 }), { code: 'waiting_owner', message: 'жду ответа', postpone: true, retry_after: 3600 }, { now: T0 });
  const { lines } = see(T0 + 12 * MIN);
  assert.deepEqual(lines.slice(4), [
    `Все дела: bd -C ${path.join(root, 'beads')} list`,
    '🔧 !2 Форма: в работе 12 мин',
    '💀 !1 Кнопка: брошено, процесс умер, возьму заново',
    'Очередь: ждут 2, из них твоего ответа 1',
  ]);
}));

test('up записывает, кого поднял; watch ставит отметку на каждом круге', async () => {
  const beats = [];
  const spawn = () => Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill() {} });
  cmdUp({ auto: true }, { env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null, spawn, argv: ['node', 'fsh'], onSignal: () => {}, log: () => {}, beat: (x) => beats.push(x) });
  assert.deepEqual(beats, [{ auto: true, processes: NAMES }]);

  let turns = 0;
  await cmdWatchDaemon({}, {
    env: {}, loadCfg: () => ({ projects: { front: {} }, repo: 'org/front', watch: { intervalSeconds: 10 }, telegram: {} }),
    makeCtx: () => ({}), poll: async () => { throw new Error('GitLab лежит'); }, sleep: async () => {}, runWaitsImpl: async () => {}, cycles: 2, log: () => {}, beat: () => { turns++; },
  });
  assert.equal(turns, 2, 'сбой GitLab - не смерть демона');
});

test('install: юнит поднимает fsh up --auto, ключей в файле нет', () => {
  const mac = serviceText({ telegram: { chat_id: '1' } }, { unit: 'up', platform: 'darwin', node: '/n', script: '/s/fsh.js', home: '/h', path: '/bin' });
  assert.equal(mac.file, '/h/Library/LaunchAgents/com.fitstars.fs-harness.up.plist');
  assert.match(mac.text, /<string>up<\/string>\s*<string>--auto<\/string>/);
  assert.match(mac.text, /<string>\/h\/\.local\/state\/fs-harness\/up\.log<\/string>/);
  assert.doesNotMatch(mac.text, /FS_HARNESS|<значение>/);
  assert.match(mac.hint[0], /останови fsh up/);
  const linux = serviceText({}, { unit: 'up', platform: 'linux', node: '/n', script: '/s/fsh.js', home: '/h', path: '/bin' });
  assert.match(linux.file, /fsh-up\.service$/);
  assert.match(linux.text, /ExecStart=\/n \/s\/fsh\.js up --auto\n/);
});

test('CLI: status без запуска - код 1, опечатка не поднимает демонов', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'up-cli-'));
  mkdirSync(path.join(home, '.config', 'gl-helper'), { recursive: true });
  writeFileSync(path.join(home, '.config', 'gl-helper', 'config.json'), '{"version":2,"projects":{}}');
  const fsh = (...args) => {
    try { return { code: 0, out: execFileSync(process.execPath, ['bin/fsh.js', ...args], { env: { ...process.env, HOME: home, CLAUDECODE: '' }, encoding: 'utf8', stdio: 'pipe', timeout: 20_000 }) }; } catch (e) { return { code: e.status, out: e.stdout + e.stderr }; }
  };
  const st = fsh('up', 'status');
  assert.deepEqual([st.code, st.out.trim()], [1, '❌ fsh up не запущен.']);
  const typo = fsh('up', 'stauts');
  assert.equal(typo.code, 1);
  assert.match(typo.out, /Неизвестные аргументы up: stauts/);
  assert.match(fsh('up', 'install').out, /<string>--auto<\/string>/);
  rmSync(home, { recursive: true, force: true });
});

test('status: база дел не читается - видно строкой, а без --auto она и не нужна', () => rig(({ root, up, see }) => {
  up();
  for (const n of NAMES) mark(n, {}, { root, now: T0 + MIN });
  mkdirSync(path.join(root, 'beads')); // каталог есть, базы в нём нет
  const broken = see(T0 + 2 * MIN);
  assert.equal(broken.ok, false);
  assert.match(broken.lines[0], /^❌/);
  assert.match(broken.lines.at(-1), /❌ База дел не отвечает: .*bd list/);
  mark('up', { auto: false, processes: NAMES }, { root, now: T0, pid: 10 });
  const plain = see(T0 + 2 * MIN);
  assert.deepEqual([plain.ok, plain.stuck], [true, []]);
}));
