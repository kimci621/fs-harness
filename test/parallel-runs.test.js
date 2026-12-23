import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inTurn, runChecksInTurn } from '../src/checks.js';
import { crossReviewStep } from '../src/cross-review.js';
import { pushInTurn, redGates } from '../src/gates.js';
import { acquireWorkspace } from '../src/workspace.js';

// Соседние MR разбирает один процесс: долгая команда одного не должна останавливать остальных.
let dir;
before(() => { dir = mkdtempSync(path.join(tmpdir(), 'fsh-parallel-')); });
after(() => rmSync(dir, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Файл есть, только пока команда работает: увидеть его может лишь живой цикл событий.
async function watching(file, work) {
  let seen = false;
  const timer = setInterval(() => { seen ||= existsSync(file); }, 10);
  try {
    const value = await work();
    return { value, seen };
  } finally {
    clearInterval(timer);
  }
}

test('inTurn: тяжёлая работа идёт по одной, сбой одной не держит следующую', async () => {
  const log = [];
  const work = (name, fail) => async () => { log.push(`+${name}`); await sleep(10); log.push(`-${name}`); if (fail) throw new Error(name); return name; };
  const all = await Promise.allSettled([inTurn(work('a')), inTurn(work('b', true)), inTurn(work('c'))]);
  assert.deepEqual(log, ['+a', '-a', '+b', '-b', '+c', '-c']);
  assert.deepEqual(all.map((r) => r.value ?? r.reason.message), ['a', 'b', 'c']);
});

test('inTurn: демон остановили, пока ждали очереди, - работа не начинается', async () => {
  const ac = new AbortController();
  let started = false;
  const first = inTurn(() => sleep(20));
  const second = inTurn(() => { started = true; }, ac.signal);
  ac.abort();
  await first;
  await assert.rejects(second, (e) => e.code === 'canceled');
  assert.equal(started, false);
});

test('проверки: процесс не замирает, результат и повтор те же, что у runChecks, две пачки не идут разом', async () => {
  const said = [];
  const trace = path.join(dir, 'trace.txt');
  const on = path.join(dir, 'check-on');
  const slow = (name) => `echo +${name} >> ${trace}; touch ${on}; sleep 0.3; rm ${on}; echo -${name} >> ${trace}`;
  const { seen, value } = await watching(on, () => Promise.all([
    runChecksInTurn([slow('a'), 'echo сломано; exit 3'], dir, { say: (t) => said.push(t) }),
    runChecksInTurn([slow('b')], dir, {}),
  ]));
  assert.ok(seen, 'пока шла проверка, процесс стоял');
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), ['+a', '-a', '+b', '-b']);
  assert.deepEqual(value[0].map((c) => c.exit_code), [0, 3]);
  assert.deepEqual([value[0][1].attempts, value[0][1].tail], [2, 'сломано']);
  assert.ok(said.some((t) => t.startsWith('🔁 echo сломано')), said.join('\n'));
  assert.deepEqual(value[1].map((c) => c.exit_code), [0]);
});

test('проверки: остановка демона гасит саму проверку, а не только ждёт её', async () => {
  const ac = new AbortController();
  const alive = path.join(dir, 'alive.txt');
  const t0 = Date.now();
  const run = runChecksInTurn([`echo $$ > ${alive}; sleep 20; echo дожил >> ${alive}`], dir, { signal: ac.signal });
  while (!existsSync(alive) || !readFileSync(alive, 'utf8').trim()) await sleep(20);
  ac.abort();
  await assert.rejects(run, (e) => e.code === 'canceled');
  assert.ok(Date.now() - t0 < 5000);
  await sleep(50);
  assert.throws(() => process.kill(Number(readFileSync(alive, 'utf8').trim()), 0), 'процесс проверки остался жить');
});

test('проверки: упал сам запуск - это ошибка, а не зелёный результат', async () => {
  await assert.rejects(runChecksInTurn(['true'], path.join(dir, 'нет-такого'), {}), (e) => e.code === 'checks_broken' || e.code === 'ENOENT');
});

// Проект с origin, медленным pre-push и медленным cp.
function repo() {
  const root = mkdtempSync(path.join(dir, 'repo-'));
  const project = path.join(root, 'project');
  const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(path.join(project, 'node_modules'), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'origin.git')]);
  git('init', '-q', '-b', 'dev');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('remote', 'add', 'origin', path.join(root, 'origin.git'));
  writeFileSync(path.join(project, 'package-lock.json'), '{}');
  writeFileSync(path.join(project, 'node_modules', 'x.txt'), 'x');
  git('add', 'package-lock.json');
  git('commit', '-qm', 'base');
  git('push', '-q', 'origin', 'dev');
  return { root, project };
}

test('копия зависимостей в worktree не останавливает соседей', async () => {
  const { root, project } = repo();
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const on = path.join(root, 'cp-on');
  writeFileSync(path.join(bin, 'cp'), `#!/bin/sh\ntouch ${on}\nsleep 0.3\nrm ${on}\nexec /bin/cp "$@"\n`);
  chmodSync(path.join(bin, 'cp'), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const { seen, value: ws } = await watching(on, () => acquireWorkspace({ mode: 'ephemeral-worktree', action: 'x', project, ref: 'dev', key: '1', root: path.join(root, 'wt') }));
    assert.ok(seen, 'пока шла копия, процесс стоял');
    assert.equal(ws.deps.available, true);
    assert.ok(existsSync(path.join(ws.dir, 'node_modules', 'x.txt')));
  } finally {
    process.env.PATH = PATH;
  }
});

test('пробный push ждёт своей очереди: проверки двух MR не идут разом', async () => {
  const { root, project } = repo();
  const trace = path.join(root, 'trace.txt');
  writeFileSync(path.join(project, '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho + >> ${trace}\nsleep 0.3\necho - >> ${trace}\n`);
  chmodSync(path.join(project, '.git', 'hooks', 'pre-push'), 0o755);
  const open = (key) => acquireWorkspace({ mode: 'ephemeral-worktree', action: 'x', project, ref: 'dev', key, root: path.join(root, 'wt') });
  const plan = (branch) => ({ branch, commands: [], about: '' });
  const [a, b] = [await open('1'), await open('2')];
  assert.deepEqual(await Promise.all([redGates(a, plan('one')), redGates(b, plan('two'))]), [[], []]);
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), ['+', '-', '+', '-']);
});

const hook = (project, name, body) => {
  const file = path.join(project, '.git', 'hooks', name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};

test('коммит правок кросс-ревью идёт с pre-commit проекта и не останавливает соседей', async () => {
  const { root, project } = repo();
  const on = path.join(root, 'commit-on');
  hook(project, 'pre-commit', `touch ${on}\nsleep 0.3\nrm ${on}`);
  const ws = await acquireWorkspace({ mode: 'ephemeral-worktree', action: 'x', project, ref: 'dev', key: '1', root: path.join(root, 'wt') });
  const { seen, value } = await watching(on, () => crossReviewStep({
    ws, cfg: {}, say: () => {}, statOf: () => ({ changedLines: 500, newFiles: 1 }),
    runImpl: async () => { writeFileSync(path.join(ws.dir, 'fix.txt'), 'правка ревьюера'); return { ok: true, output: '' }; },
  }));
  assert.deepEqual(value, { ran: true, skipped: null });
  assert.equal(ws.git(['show', 'HEAD:fix.txt'], ws.dir), 'правка ревьюера');
  assert.ok(seen, 'пока шёл pre-commit, процесс стоял');
});

test('проверки: редкий перевод строки U+2028 в выводе не рвёт ответ', async () => {
  const [check] = await runChecksInTurn(["printf 'до\\342\\200\\250после'"], dir, {});
  assert.deepEqual([check.exit_code, check.tail], [0, 'до\u2028после']);
});

test('push завис: снимаем его по таймауту вместе с pre-push, очередь идёт дальше', async () => {
  const { root, project } = repo();
  const pid = path.join(root, 'push.pid');
  hook(project, 'pre-push', `echo $$ > ${pid}\nsleep 20`);
  const ws = await acquireWorkspace({ mode: 'ephemeral-worktree', action: 'x', project, ref: 'dev', key: '1', root: path.join(root, 'wt') });
  const t0 = Date.now();
  await assert.rejects(pushInTurn(ws, 'feature/x', { timeoutMs: 500 }), (e) => e.code === 'git_failed' && /не уложился/.test(e.message));
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(await inTurn(() => 'дальше'), 'дальше');
  assert.throws(() => process.kill(Number(readFileSync(pid, 'utf8')), 0), 'pre-push остался жить');
  assert.equal(ws.git(['ls-remote', 'origin', 'refs/heads/feature/x']), '');
});

test('основа рана не сдвигается, когда сосед подтянул ту же ветку', async () => {
  const { root, project } = repo();
  const ws = await acquireWorkspace({ mode: 'ephemeral-worktree', action: 'x', project, ref: 'dev', key: '1', root: path.join(root, 'wt') });
  writeFileSync(path.join(project, 'other.txt'), 'чужое');
  const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('add', 'other.txt');
  git('commit', '-qm', 'чужой MR');
  git('push', '-q', 'origin', 'dev');
  assert.equal(ws.git(['diff', '--name-only', `${ws.base}..HEAD`], ws.dir), '');
});
