import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAction } from '../src/engine.js';

let root;
let project;
let marker; // агент дошёл до места, где его можно останавливать
const oldPath = process.env.PATH;

const git = (args, cwd) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Агент коммитит, оставляет незакоммиченный файл и работает дальше, пока его не остановят.
function agent(name, body) {
  const bin = path.join(root, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncat >/dev/null\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${oldPath}`;
}
const COMMIT = 'echo two >> f.txt; git -c user.name=t -c user.email=t@e.st commit -qam work';
const hold = () => `touch ${marker}; sleep 30`;

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fsh-drop-'));
  marker = path.join(root, 'started');
  const origin = path.join(root, 'origin.git');
  project = path.join(root, 'project');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', origin, project], root);
  mkdirSync(path.join(project, '.fs-harness', 'prompts'), { recursive: true });
  writeFileSync(path.join(project, '.fs-harness', 'prompts', 'drop-test.md'), '---\nvars: [where]\n---\nработай в {{where}}\n');
  writeFileSync(path.join(project, 'f.txt'), 'one\n');
  git(['add', 'f.txt'], project);
  git(['commit', '-m', 'база'], project);
  git(['push', 'origin', 'main'], project);
});
after(() => {
  process.env.PATH = oldPath;
  rmSync(root, { recursive: true, force: true });
});

const spec = (over = {}) => ({
  name: 'drop-test', kind: 'action', usage: 'drop-test',
  action: {
    title: 'тест', target: 'none', writes: true, isolation: 'ephemeral-worktree', prompt: 'drop-test',
    agent: { default: 'claude' }, judge: { gate: 'pre-push', role: 'acceptance' },
    precheck: () => ({ projectDir: project, workspace: { project, ref: 'main', baseRef: 'main', key: 'x' }, meta: { repo: 'r/r', mr: 7, project_dir: project } }),
    context: ({ ws }) => ({ where: ws.dir }),
    goal: () => 'цель',
    verify: ({ ws }) => ({ commits_ahead: 1, head_sha: ws.git(['rev-parse', 'HEAD'], ws.dir), diff: 'diff' }),
    publish: () => ({}),
    result: () => ({ ok: true }),
    ...over,
  },
});

const approve = JSON.stringify({ decision: 'approve', confidence: 0.9, summary: 'ок', findings: [], checks: [], next: { action: 'push', hint: '' } });
const judge = (complete = async () => ({ text: approve, cost: 0 })) => async () => ({ name: 'fake', complete });

// Ран, который можно бросить: drop() - то, что делает раз в минуту автономный режим.
function start(over, opts = {}) {
  rmSync(marker, { force: true });
  const ac = new AbortController();
  const chat = [];
  const runs = mkdtempSync(path.join(root, 'runs-'));
  const run = runAction(spec(over), {}, {}, {
    agent: 'claude', yes: true, asObject: true, runsDir: runs, costsRoot: root, signal: ac.signal, makeProvider: judge(),
    fetchImpl: async (_, { body }) => { chat.push(JSON.parse(body).text); return { ok: true }; },
    cfg: {
      agents: { claude: { bin: 'claude' } }, telegram: { chat_id: '1', bot_token: 'x' },
      workspace: { root: path.join(root, 'worktrees') },
      judge: { profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'] } },
    },
    ...opts,
  });
  const dir = () => path.join(runs, readdirSync(runs)[0]);
  return {
    run, chat, runs, dir,
    meta: () => JSON.parse(readFileSync(path.join(dir(), 'meta.json'), 'utf8')),
    drop: () => ac.abort(Object.assign(new Error('MR уже влит'), { code: 'run_dropped' })),
    cancel: () => ac.abort(),
    working: async () => { while (!existsSync(marker)) await new Promise((r) => setTimeout(r, 10)); },
  };
}

test('ран бросили: папки и ветки нет, незапушенное лежит в left.bundle, о сбое не кричим', async () => {
  agent('works', `${COMMIT}; echo draft > g.txt; ${hold()}`);
  const interrupted = [];
  const r = start({ interrupted: (x) => interrupted.push(x.run.id) });
  await r.working();
  const { worktree, branch } = r.meta();
  r.drop();
  await assert.rejects(r.run.result);

  assert.equal(existsSync(worktree), false);
  assert.equal(git(['branch', '--list', branch], project), '');
  const { state, error } = r.meta();
  assert.deepEqual([state, error.code, error.message], ['failed', 'run_dropped', 'MR уже влит']);
  assert.deepEqual(r.chat, []);
  assert.equal(interrupted.length, 1);

  // Из файла восстанавливается всё: и коммит агента, и то, что он не успел закоммитить.
  git(['fetch', path.join(r.dir(), 'left.bundle'), 'HEAD'], project);
  assert.equal(git(['show', 'FETCH_HEAD:f.txt'], project), 'one\ntwo');
  assert.equal(git(['show', 'FETCH_HEAD:g.txt'], project), 'draft');
});

test('ран бросили до первых правок: сохранять нечего, left.bundle не появляется', async () => {
  agent('idle', hold());
  const r = start();
  await r.working();
  r.drop();
  await assert.rejects(r.run.result);
  assert.equal(existsSync(path.join(r.dir(), 'left.bundle')), false);
  assert.equal(existsSync(r.meta().worktree), false);
});

test('ран бросили, а незапушенное не сохранилось: папка остаётся', async () => {
  agent('works', `${COMMIT}; ${hold()}`);
  const r = start();
  await r.working();
  mkdirSync(path.join(r.dir(), 'left.bundle')); // на месте файла каталог, git туда не запишет
  r.drop();
  await assert.rejects(r.run.result);
  assert.equal(existsSync(r.meta().worktree), true);
  assert.match(readFileSync(path.join(r.dir(), 'events.jsonl'), 'utf8'), /не сохранил/i);
});

test('публикация началась: ран уже не бросаем', async () => {
  agent('done', COMMIT);
  let r;
  const sent = [];
  r = start({
    publish: async ({ signal }) => {
      r.drop();
      await new Promise((ok) => setTimeout(ok, 10));
      signal.throwIfAborted();
      sent.push('push');
      return {};
    },
  });
  assert.equal((await r.run.result).ok, true);
  assert.deepEqual(sent, ['push']);
  assert.equal(r.meta().state, 'done');
});

test('ран бросили перед самой публикацией: ничего не публикуем', async () => {
  agent('done', COMMIT);
  const sent = [];
  const r = start({ publish: () => { sent.push('push'); return {}; } }, {
    makeProvider: judge(async () => { r.drop(); return { text: approve, cost: 0 }; }),
  });
  await assert.rejects(r.run.result);
  assert.deepEqual(sent, []);
  assert.equal(r.meta().error.code, 'run_dropped');
});

test('ран бросили до старта: рабочую копию не заводим', async () => {
  const r = start({ precheck: () => assert.fail('дошли до precheck') }, { signal: AbortSignal.abort(Object.assign(new Error('MR закрыт'), { code: 'run_dropped' })) });
  await assert.rejects(r.run.result, /MR закрыт/);
  assert.deepEqual(readdirSync(r.runs), []);
});

test('обычная остановка папку не трогает: ран доигрывается через resume, время старта новое', async () => {
  agent('works', `${COMMIT}; ${hold()}`);
  const r = start();
  await r.working();
  r.cancel();
  await assert.rejects(r.run.result);
  const old = r.meta();
  assert.equal(existsSync(old.worktree), true);
  assert.equal(old.error.code, 'canceled');

  agent('done', 'true');
  const again = start({}, { runsDir: r.runs, resumeOf: r.run.id ?? path.basename(r.dir()) });
  await again.run.result;
  assert.ok(Date.parse(r.meta().started_at) > Date.parse(old.started_at));
});

test('живой ран раз в минуту обновляет журнал, закончившийся - нет', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  agent('done', COMMIT);
  const age = (r) => {
    const file = path.join(r.dir(), 'events.jsonl');
    utimesSync(file, 1, 1);
    t.mock.timers.tick(60_000);
    return statSync(file).mtimeMs;
  };
  let during;
  let r;
  r = start({ publish: () => { during = age(r); return {}; } });
  await r.run.result;
  assert.ok(Date.now() - during < 60_000);
  assert.equal(age(r), 1000);
});

test('ран успешен, а в папке осталось незапушенное: папки нет, работа в left.bundle, в журнале сказано где', async () => {
  agent('done', `${COMMIT}; echo draft > g.txt`);
  const r = start();
  assert.equal((await r.run.result).ok, true);
  assert.equal(r.meta().state, 'done');
  assert.equal(existsSync(r.meta().worktree), false);
  const bundle = path.join(r.dir(), 'left.bundle');
  git(['fetch', bundle, 'HEAD'], project);
  assert.equal(git(['show', 'FETCH_HEAD:g.txt'], project), 'draft');
  assert.ok(readFileSync(path.join(r.dir(), 'events.jsonl'), 'utf8').includes(bundle));
});

test('ран успешен и всё запушено: left.bundle не появляется', async () => {
  agent('done', COMMIT);
  const r = start({ publish: ({ ws }) => { ws.git(['push', '-q', 'origin', 'HEAD:refs/heads/pushed'], ws.dir); return {}; } });
  await r.run.result;
  assert.equal(existsSync(r.meta().worktree), false);
  assert.equal(existsSync(path.join(r.dir(), 'left.bundle')), false);
});

test('ран успешен, но незапушенное не сохранилось: итог прежний, папка остаётся', async () => {
  agent('done', `${COMMIT}; echo draft > g.txt`); // один коммит мог бы совпасть по хешу с запушенным соседним тестом
  let r;
  r = start({ publish: () => { mkdirSync(path.join(r.dir(), 'left.bundle')); return {}; } });
  assert.equal((await r.run.result).ok, true);
  assert.equal(existsSync(r.meta().worktree), true);
});
