import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAction } from '../src/engine.js';
import { spawnAgent } from '../src/agent/spawn.js';
import { fixGates } from '../src/gates.js';
import { dropRunTmp, runTmp, stopLeft, sweepTmp } from '../src/tmp.js';

let root;
let project;
const oldPath = process.env.PATH;
const git = (args, cwd = project) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fsh-tmp-'));
  const origin = path.join(root, 'origin.git');
  project = path.join(root, 'project');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', origin, project], root);
  mkdirSync(path.join(project, '.fs-harness', 'prompts'), { recursive: true });
  writeFileSync(path.join(project, '.fs-harness', 'prompts', 'tmp-test.md'), 'работай\n');
  writeFileSync(path.join(project, 'f.txt'), 'one\n');
  git(['add', 'f.txt']);
  git(['commit', '-m', 'база']);
  git(['push', 'origin', 'main']);
});
after(() => {
  process.env.PATH = oldPath;
  rmSync(root, { recursive: true, force: true });
});

const lines = async (child) => {
  const out = [];
  child.events.on((e) => { if (e.t === 'log') out.push(e.text); });
  await child.result;
  return out;
};
const PRINT = ['-c', 'echo log > "$TMPDIR/a.log"; echo "$TMPDIR"; echo "$CLAUDE_CODE_TMPDIR"'];

test('у каждой сессии своя временная папка, после сессии её нет', async () => {
  const seen = await Promise.all([1, 2].map(() => lines(spawnAgent({ bin: 'sh', args: PRINT, env: process.env }))));
  assert.notEqual(seen[0][0], seen[1][0]);
  for (const [tmp, claude] of seen) {
    assert.equal(claude, tmp);
    assert.match(tmp, new RegExp(`^/tmp/fsh-pid${process.pid}-`));
    assert.equal(existsSync(tmp), false);
  }
});

test('программы нет: временная папка сессии тоже не остаётся', async () => {
  const mine = () => readdirSync('/tmp').filter((f) => f.startsWith(`fsh-pid${process.pid}-`));
  await assert.rejects(spawnAgent({ bin: 'нет-такой-программы', env: process.env }).result);
  assert.deepEqual(mine(), []);
});

test('папку, которую дал вызывающий, сессия не удаляет', async () => {
  const tmp = mkdtempSync(path.join(root, 'given-'));
  assert.deepEqual(await lines(spawnAgent({ bin: 'sh', args: PRINT, env: process.env, tmp })), [tmp, tmp]);
  assert.equal(existsSync(path.join(tmp, 'a.log')), true);
});

test('временная папка рана лежит в его журнале, а путь к ней короткий', () => {
  const run = { id: `t-${process.pid}-a`, dir: path.join(root, 'run-a') };
  mkdirSync(run.dir);
  const tmp = runTmp(run);
  assert.equal(tmp, `/tmp/fsh-${run.id}`);
  writeFileSync(path.join(tmp, 'a.log'), 'x');
  assert.equal(runTmp(run), tmp, 'второй заход получает ту же папку');
  assert.equal(readFileSync(path.join(run.dir, 'tmp', 'a.log'), 'utf8'), 'x');
  dropRunTmp(run);
  assert.equal(existsSync(path.join(run.dir, 'tmp')), false);
  assert.throws(() => lstatSync(tmp), /ENOENT/);
});

test('вместе с папкой гасим то, что в ней осталось работать, чужое не трогаем', async () => {
  const run = { id: `t-${process.pid}-b`, dir: path.join(root, 'run-b') };
  mkdirSync(run.dir);
  const start = (TMPDIR) => spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { env: { PATH: oldPath, TMPDIR }, detached: true });
  const [left, other] = [start(runTmp(run)), start(`/tmp/fsh-${run.id}2`)];
  try {
    await Promise.all([left, other].map((c) => new Promise((r) => c.stdout.once('data', r))));
    const gone = new Promise((r) => left.once('exit', (_, sig) => r(sig)));
    dropRunTmp(run);
    assert.equal(await gone, 'SIGTERM');
    assert.equal(other.exitCode ?? other.signalCode, null);
  } finally {
    left.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('уборка: битые ссылки, папки мёртвых процессов и ненужное ранов; живое и чужое остаётся', () => {
  const base = mkdtempSync(path.join(root, 'base-'));
  const runs = path.join(base, 'runs');
  mkdirSync(runs);
  const add = (id, meta) => {
    mkdirSync(path.join(runs, id, 'tmp'), { recursive: true });
    writeFileSync(path.join(runs, id, 'meta.json'), JSON.stringify(meta));
    symlinkSync(path.join(runs, id, 'tmp'), path.join(base, `fsh-${id}`));
  };
  add('live', { state: 'running', worktree: '/нет/ещё' });
  add('waits', { state: 'pending_approval', worktree: base });
  add('resumable', { state: 'failed', worktree: base });
  add('published', { state: 'done', worktree: '/нет/уже' });
  add('dead', { state: 'abandoned', worktree: '/нет/уже' });
  add('checkout', { state: 'failed', isolation: 'checkout', worktree: base });
  symlinkSync(path.join(runs, 'gone', 'tmp'), path.join(base, 'fsh-gone'));
  symlinkSync('/нет/такого', path.join(base, 'fsh-alien')); // ссылка в никуда, но не на наш журнал
  mkdirSync(path.join(base, 'fsh-2026-notes'));
  mkdirSync(path.join(base, 'fsh-2026-review'));
  mkdirSync(path.join(base, 'fsh-pid99999999-aB3dE6'));
  mkdirSync(path.join(base, `fsh-pid${process.pid}-aB3dE6`));
  mkdirSync(path.join(base, 'fsh-shots')); // не наше: ни ссылка, ни номер процесса
  mkdirSync(path.join(base, 'mr3520'));
  sweepTmp({ runsRoot: runs, base });
  assert.deepEqual(readdirSync(base).sort(), [`fsh-pid${process.pid}-aB3dE6`, 'fsh-2026-notes', 'fsh-2026-review', 'fsh-alien', 'fsh-live', 'fsh-resumable', 'fsh-shots', 'fsh-waits', 'mr3520', 'runs'].sort());
  assert.deepEqual(readdirSync(runs).filter((id) => existsSync(path.join(runs, id, 'tmp'))).sort(), ['live', 'resumable', 'waits']);
});

test('уборка: папка, которую не стереть, не мешает остальным, и о ней сказано', () => {
  const base = mkdtempSync(path.join(root, 'base-'));
  const runs = path.join(base, 'runs');
  for (const id of ['a-stuck', 'b-next']) {
    mkdirSync(path.join(runs, id, 'tmp', 'in'), { recursive: true });
    writeFileSync(path.join(runs, id, 'tmp', 'in', 'f'), '');
    writeFileSync(path.join(runs, id, 'meta.json'), JSON.stringify({ state: 'failed' }));
  }
  mkdirSync(path.join(base, 'fsh-pid99999999-aB3dE6'));
  const locked = path.join(runs, 'a-stuck', 'tmp', 'in');
  chmodSync(locked, 0o500);
  const said = [];
  try {
    sweepTmp({ runsRoot: runs, base, say: (m) => said.push(m) });
  } finally {
    chmodSync(locked, 0o700);
  }
  assert.equal(existsSync(path.join(runs, 'b-next', 'tmp')), false);
  assert.equal(existsSync(path.join(base, 'fsh-pid99999999-aB3dE6')), false);
  assert.equal(said.length, 1);
  assert.match(said[0], /a-stuck/);
});

// Ран целиком: агент печатает, где его временная папка, и что ему сказали.
async function ran({ exit = 0, ...over } = {}) {
  const bin = mkdtempSync(path.join(root, 'bin-'));
  const seen = path.join(bin, 'seen');
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncat > ${bin}/prompt\necho log > "$TMPDIR/a.log"\necho "$TMPDIR" > ${seen}\necho two >> f.txt\ngit -c user.name=t -c user.email=t@e.st commit -qam work\nexit ${exit}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${oldPath}`;
  const runsDir = mkdtempSync(path.join(root, 'runs-'));
  const verdict = JSON.stringify({ decision: 'approve', confidence: 0.9, summary: 'ок', findings: [], checks: [], next: { action: 'push', hint: '' } });
  const run = runAction({
    name: 'tmp-test', kind: 'action', usage: 'tmp-test',
    action: {
      title: 'тест', target: 'none', writes: true, isolation: 'ephemeral-worktree', prompt: 'tmp-test',
      agent: { default: 'claude' }, judge: { gate: 'pre-push', role: 'acceptance' },
      precheck: () => ({ projectDir: project, workspace: { project, ref: 'main', baseRef: 'main', key: 'x' }, meta: { project_dir: project } }),
      context: () => ({}), goal: () => 'цель', publish: () => ({}), result: () => ({ ok: true }),
      verify: ({ ws }) => ({ commits_ahead: 1, head_sha: ws.git(['rev-parse', 'HEAD'], ws.dir), diff: 'diff' }), ...over,
    },
  }, {}, {}, {
    agent: 'claude', yes: true, asObject: true, runsDir, costsRoot: root,
    makeProvider: async () => ({ name: 'fake', complete: async () => ({ text: verdict, cost: 0 }) }),
    cfg: {
      agents: { claude: { bin: 'claude' } }, workspace: { root: path.join(root, 'worktrees') },
      judge: { profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'] } },
    },
  });
  const ok = await run.result.then(() => true, () => false);
  const id = readdirSync(runsDir)[0];
  return { ok, id, dir: path.join(runsDir, id), tmp: readFileSync(seen, 'utf8').trim(), prompt: readFileSync(path.join(bin, 'prompt'), 'utf8') };
}

test('агент рана пишет временное в папку рана и знает об этом; после успеха нет ни папки, ни ссылки', async () => {
  const r = await ran();
  assert.equal(r.ok, true);
  assert.equal(r.tmp, `/tmp/fsh-${r.id}`);
  assert.match(r.prompt, /\$TMPDIR/);
  assert.equal(existsSync(path.join(r.dir, 'tmp')), false);
  assert.throws(() => lstatSync(r.tmp), /ENOENT/);
});

test('ран упал и его можно доиграть: временная папка ждёт вместе с рабочей копией', async () => {
  const r = await ran({ exit: 3 });
  assert.equal(r.ok, false);
  assert.equal(readFileSync(path.join(r.dir, 'tmp', 'a.log'), 'utf8'), 'log\n');
  assert.throws(() => lstatSync(r.tmp), /ENOENT/, 'ссылка нужна только работающему рану');
});

test('сессия проверок перед push работает в той же временной папке и знает о ней', async () => {
  let got;
  await fixGates({ dir: root, branch: 'b' }, { branch: 'b', about: '' }, ['красно'], { tmp: '/tmp/fsh-x', run: async (o) => { got = o; } });
  assert.equal(got.tmp, '/tmp/fsh-x');
  assert.match(got.prompt, /\$TMPDIR/);
});

test('забытый процесс не слушается SIGTERM: ждём и убиваем', async () => {
  const run = { id: `t-${process.pid}-c`, dir: mkdtempSync(path.join(root, 'run-')) };
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log(1)'], { env: { PATH: process.env.PATH, TMPDIR: runTmp(run) } });
  const gone = new Promise((r) => child.once('exit', (_, how) => r(how)));
  await new Promise((r) => child.stdout.once('data', r));
  try {
    await stopLeft(run, { waitMs: 200 });
    assert.equal(await gone, 'SIGKILL');
  } finally {
    child.kill('SIGKILL');
    dropRunTmp(run);
  }
});
