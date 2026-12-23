import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { autoJobs, claimJob, closeJob, failJob, findJob, finishJob, nextJob, patchJob, prepareQueue, pruneJobs, putJob, releaseJobs } from '../src/auto-queue.js';
import { beadId, beadsDir, forgetBeads, gcBeads } from '../src/beads.js';

const MIN = 60_000;
// Один набор на оба bd: `npm test` берёт подмену из test/bin, `npm run test:bd` - настоящий.
const version = execFileSync('bd', ['version'], { encoding: 'utf8', env: { ...process.env, DO_NOT_TRACK: '1' } }).trim();
const fake = version.includes('подмена');

describe(`дела в beads, ${version}`, () => {
  let home;
  let seed;
  let root;
  let now;
  before(() => {
    home = mkdtempSync(path.join(tmpdir(), 'fsh-beads-'));
    // Пустая база одна на набор: настоящий bd создаёт её четыре секунды.
    seed = path.join(home, 'seed');
    mkdirSync(seed);
    prepareQueue(seed, { locksRoot: seed });
  });
  after(() => rmSync(home, { recursive: true, force: true }));
  beforeEach(() => {
    root = mkdtempSync(path.join(home, 'q-'));
    execFileSync('cp', ['-R', beadsDir(seed), beadsDir(root)]);
    now = Date.now();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const job = (over = {}) => ({ key: 'mr:o/f!7', kind: 'mr', lane: 'mr', project: 'front', iid: 7, print: 'a', title: '!7 «Кнопка» \'раз\'\nдва', url: 'https://gl/7', ...over });
  const bd = (...args) => {
    const out = execFileSync('bd', ['-C', beadsDir(root), ...args], { encoding: 'utf8', env: { ...process.env, DO_NOT_TRACK: '1' } });
    forgetBeads();
    return out;
  };
  const bead = (key = 'mr:o/f!7') => JSON.parse(bd('show', beadId(key), '--json'))[0];

  test('статус записи говорит, что с делом: можно брать, в работе, ждёт срока, ждёт владельца, сделано', () => {
    putJob(root, job(), { now });
    assert.equal(bead().status, 'open');
    assert.deepEqual([...bead().labels].sort(), ['front', 'mr']);
    assert.match(bead().title, /!7 «Кнопка»/);
    assert.match(bead().description, /https:\/\/gl\/7/);

    const taken = claimJob(root, nextJob(root, 'mr', { now }), { now });
    assert.equal(taken.status, 'work');
    assert.equal(taken.run.pid, process.pid);
    assert.equal(bead().status, 'in_progress');
    assert.match(bead().description, new RegExp(`процесс ${process.pid}`));
    assert.equal(nextJob(root, 'mr', { now }), null, 'начатое второй раз не берём');

    failJob(root, taken, Object.assign(new Error('красный тест'), { code: 'checks_failed' }), { now });
    assert.equal(bead().status, 'deferred');
    assert.ok(Math.abs(Date.parse(bead().defer_until) - now - 5 * MIN) < 1000, 'срок повтора виден в beads');
    assert.match(bead().description, /красный тест/);
    assert.equal(findJob(root, 'mr:o/f!7', { now }).next_at, now + 5 * MIN);

    const again = claimJob(root, nextJob(root, 'mr', { now: now + 5 * MIN }), { now: now + 5 * MIN });
    assert.equal(again.attempts, 1);
    failJob(root, again, { code: 'waiting_owner', postpone: true, retry_after: 3600, message: 'жду ответа' }, { now });
    assert.equal(bead().status, 'blocked');
    patchJob(root, 'mr:o/f!7', { next_at: now });
    assert.equal(bead().status, 'open', 'владелец ответил');

    finishJob(root, claimJob(root, nextJob(root, 'mr', { now }), { now }), { now, result: { ok: 1 } });
    assert.equal(bead().status, 'closed');
    assert.ok(bead().closed_at);
    const { status, result, run, error } = findJob(root, 'mr:o/f!7', { now });
    assert.deepEqual({ status, result, run, error }, { status: 'done', result: { ok: 1 }, run: null, error: null });
  });

  test('событие во время работы: дело остаётся в работе, а потом берётся ещё раз', () => {
    putJob(root, job(), { now });
    const taken = claimJob(root, nextJob(root, 'mr', { now }), { now });
    putJob(root, job({ print: 'b' }), { now });
    assert.equal(bead().status, 'in_progress');
    assert.equal(putJob(root, job({ print: 'c' }), { now, fresh: false }), false, 'сверка начатое не трогает');
    finishJob(root, taken, { now });
    assert.equal(nextJob(root, 'mr', { now }).print, 'b');

    const second = claimJob(root, nextJob(root, 'mr', { now }), { now });
    putJob(root, job({ print: 'd' }), { now });
    assert.equal(failJob(root, second, new Error('упал'), { now }).tell, false);
    assert.equal(nextJob(root, 'mr', { now }).print, 'd', 'сбой старого разбора новый не задерживает');
  });

  test('процесс умер посреди дела: дело помечено брошенным и берётся заново, живое не трогаем', () => {
    putJob(root, job(), { now });
    putJob(root, job({ key: 'mr:o/f!8', iid: 8 }), { now });
    for (const j of autoJobs(root, { now })) claimJob(root, j, { now });
    assert.deepEqual(releaseJobs(root, { now, keep: (j) => j.iid === 8 }).map((j) => j.iid), [7]);
    assert.equal(bead().status, 'open');
    assert.ok(bead().labels.includes('abandoned'));
    assert.match(bead().description, /Брошено/);
    assert.equal(bead('mr:o/f!8').status, 'in_progress');
    const again = claimJob(root, nextJob(root, 'mr', { now }), { now });
    assert.equal(again.attempts, 0, 'смерть процесса - не попытка');
    assert.ok(!bead().labels.includes('abandoned'));
  });

  test('человек правит дела обычным bd: закрыл - не берём, открыл, отложил, придержал', () => {
    putJob(root, job(), { now });
    const id = beadId('mr:o/f!7');
    bd('close', id);
    assert.equal(nextJob(root, 'mr', { now }), null);
    assert.equal(putJob(root, job(), { now, fresh: false }), false, 'закрытое руками сверка не возвращает');
    bd('update', id, '--status', 'open');
    assert.equal(nextJob(root, 'mr', { now }).iid, 7);

    failJob(root, nextJob(root, 'mr', { now }), new Error('упал'), { now });
    bd('update', id, '--status', 'open', '--defer', '');
    assert.equal(nextJob(root, 'mr', { now })?.iid, 7, 'открыл раньше срока - берём сразу');

    const until = Math.floor((now + 90 * MIN) / 1000) * 1000;
    bd('update', id, '--status', 'deferred', '--defer', new Date(until).toISOString());
    assert.equal(findJob(root, 'mr:o/f!7', { now }).next_at, until);
    bd('update', id, '--status', 'blocked');
    assert.equal(nextJob(root, 'mr', { now: now + 1000 * MIN }), null, 'придержанное руками не берём');
    bd('update', id, '--status', 'in_progress');
    assert.equal(nextJob(root, 'mr', { now }), null);
    assert.deepEqual(releaseJobs(root, { now }), [], 'взятое человеком не отнимаем');
    bd('create', 'заметка руками');
    assert.equal(autoJobs(root, { now }).length, 1, 'чужие записи - не дела');
  });

  test('название начинается с дефиса: это название, а не ключ программы', () => {
    putJob(root, job({ title: '--force и -y в деплое' }), { now });
    assert.equal(bead().title, '--force и -y в деплое');
    failJob(root, claimJob(root, nextJob(root, 'mr', { now }), { now }), new Error('сбой'), { now });
    assert.deepEqual([bead().title, bead().status], ['--force и -y в деплое', 'deferred']);
  });

  test('закрыть дело с причиной; закрытое по новой просьбе открывается', () => {
    putJob(root, job(), { now });
    closeJob(root, 'mr:o/f!7', 'MR влит', { now });
    assert.equal(bead().status, 'closed');
    assert.match(bead().description, /MR влит/);
    assert.equal(putJob(root, job(), { now }), true);
    assert.deepEqual([bead().status, findJob(root, 'mr:o/f!7', { now }).rev], ['open', 2]);
    assert.doesNotMatch(bead().description, /MR влит/);
  });

  test('старая очередь переносится один раз, сделанное второй раз не берётся', () => {
    const old = path.join(root, 'auto-queue');
    mkdirSync(old);
    const write = (j) => writeFileSync(path.join(old, `${j.iid}.json`), JSON.stringify({
      ...job({ key: `mr:o/f!${j.iid}` }), attempts: 0, rev: 1, next_at: now, created_at: new Date(now).toISOString(), expires_at: new Date(now + 1000 * MIN).toISOString(), ...j,
    }));
    write({ iid: 1, status: 'done', done_at: now });
    write({ iid: 2, status: 'wait' });
    write({ iid: 3, status: 'wait', attempts: 2, next_at: now + 30 * MIN, error: { code: 'x', message: 'упал' } });
    write({ iid: 4, status: 'wait', expires_at: new Date(now - 1).toISOString() });
    putJob(root, job({ key: 'mr:o/f!2', iid: 2, print: 'новее' }), { now });

    assert.equal(prepareQueue(root, { now, locksRoot: root }).moved, 2);
    const by = Object.fromEntries(autoJobs(root, { now }).map((j) => [j.iid, j]));
    assert.deepEqual(Object.keys(by), ['1', '2', '3'], 'просроченное не переносим');
    assert.equal(by[1].status, 'done');
    assert.equal(by[2].print, 'новее', 'то, что уже есть в базе, не затираем');
    assert.deepEqual([by[3].attempts, by[3].next_at], [2, now + 30 * MIN]);
    assert.deepEqual([bead('mr:o/f!1').status, bead('mr:o/f!3').status], ['closed', 'deferred']);
    assert.ok(!existsSync(old) && readdirSync(root).includes('auto-queue.old'), 'исходные файлы остаются рядом');
    assert.equal(prepareQueue(root, { now, locksRoot: root }).moved, 0);
  });

  test('уборка раз в сутки: просроченное ждущее закрывается, свежее остаётся', async () => {
    const past = now - 31 * 86_400_000;
    putJob(root, job(), { now: past });
    putJob(root, job({ key: 'mr:o/f!8', iid: 8 }), { now });
    assert.equal(await pruneJobs(root, { now }), true);
    assert.equal(bead().status, 'closed');
    assert.match(bead().description, /срок вышел/);
    assert.equal(bead('mr:o/f!8').status, 'open');
    assert.equal(await pruneJobs(root, { now: now + 3600_000 }), false, 'второй раз - через сутки');
    assert.equal(await pruneJobs(root, { now: now + 25 * 3600_000 }), true);
  });

  test('закрытое больше месяца назад удаляется, свежее и открытое остаётся', async () => {
    const old = path.join(root, 'auto-queue');
    mkdirSync(old);
    const day = 86_400_000;
    for (const [iid, status, days] of [[1, 'done', 40], [2, 'done', 20], [3, 'wait', 40]]) {
      const at = now - days * day;
      writeFileSync(path.join(old, `${iid}.json`), JSON.stringify({
        ...job({ key: `mr:o/f!${iid}`, iid }), status, attempts: 0, rev: 1, next_at: at, done_at: at, created_at: new Date(at).toISOString(), expires_at: new Date(now + day).toISOString(),
      }));
    }
    prepareQueue(root, { now, locksRoot: root });
    await gcBeads(root);
    assert.deepEqual(autoJobs(root, { now }).map((j) => j.iid).sort(), [2, 3]);
  });
});

test('четыре процесса пишут разом: ни одно дело не потеряно, правки одного дела складываются', { skip: fake && 'подмена пишет без замка' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fsh-beads-many-'));
  try {
    const src = new URL('../src/auto-queue.js', import.meta.url).href;
    // База ещё не создана: первым её создаёт кто успел, остальные пользуются готовой.
    const code = (n) => `const { putJob } = await import(${JSON.stringify(src)});
      for (let i = 0; i < 3; i++) putJob(${JSON.stringify(root)}, { key: 'own:${n}:' + i, kind: 'mr', lane: 'mr' });
      putJob(${JSON.stringify(root)}, { key: 'common', kind: 'mr', lane: 'mr', print: '${n}' });`;
    const codes = await Promise.all([1, 2, 3, 4].map((n) => new Promise((resolve) => {
      spawn(process.execPath, ['--input-type=module', '-e', code(n)], { stdio: 'inherit' }).on('exit', resolve);
    })));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    forgetBeads();
    assert.equal(autoJobs(root).length, 13);
    assert.equal(findJob(root, 'common').rev, 4);
    assert.deepEqual(readdirSync(root), ['beads'], 'лишних заготовок базы не осталось');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('нет bd: понятная ошибка вместо молчащей очереди', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fsh-beads-none-'));
  const was = process.env.PATH;
  process.env.PATH = root;
  try {
    assert.throws(() => putJob(root, { key: 'a', kind: 'mr', lane: 'mr' }), (e) => e.code === 'bd_missing' && /brew install beads/.test(e.message));
    assert.throws(() => prepareQueue(root, { locksRoot: root }), { code: 'bd_missing' });
  } finally {
    process.env.PATH = was;
    rmSync(root, { recursive: true, force: true });
  }
});

test('bd удалили, когда база уже есть: режим не стартует', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fsh-beads-gone-'));
  mkdirSync(beadsDir(root));
  const was = process.env.PATH;
  process.env.PATH = root;
  try {
    assert.throws(() => prepareQueue(root, { locksRoot: root }), (e) => e.code === 'bd_missing' && /brew install beads/.test(e.message));
  } finally {
    process.env.PATH = was;
    rmSync(root, { recursive: true, force: true });
  }
});

test('старый режим ещё работает: его очередь из-под него не забираем', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fsh-beads-live-'));
  try {
    mkdirSync(path.join(root, 'auto-queue'));
    writeFileSync(path.join(root, 'daemon-watch.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    assert.throws(() => prepareQueue(root, { locksRoot: root }), { code: 'already_running' });
    assert.ok(existsSync(path.join(root, 'auto-queue')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
