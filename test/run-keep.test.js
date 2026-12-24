import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAction } from '../src/engine.js';

let root;
let project;
let marker; // агент дошёл до места, где его можно останавливать
const oldPath = process.env.PATH;

const git = (args, cwd) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function agent(name, body) {
  const bin = path.join(root, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncat >/dev/null\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${oldPath}`;
}
const COMMIT = 'echo two >> f.txt; git -c user.name=t -c user.email=t@e.st commit -qam work';
const hold = () => `touch ${marker}; sleep 30`;

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fsh-keep-'));
  marker = path.join(root, 'started');
  const origin = path.join(root, 'origin.git');
  project = path.join(root, 'project');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', origin, project], root);
  mkdirSync(path.join(project, '.fs-harness', 'prompts'), { recursive: true });
  writeFileSync(path.join(project, '.fs-harness', 'prompts', 'keep-test.md'), '---\nvars: [where]\n---\nработай в {{where}}\n');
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
  name: 'keep-test', kind: 'action', usage: 'keep-test',
  action: {
    title: 'тест', target: 'none', writes: true, isolation: 'ephemeral-worktree', prompt: 'keep-test',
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

function start(over, { keep = false, ...opts } = {}) {
  rmSync(marker, { force: true });
  const ac = new AbortController();
  const runs = mkdtempSync(path.join(root, 'runs-'));
  const workspace = { root: path.join(root, 'worktrees'), ...(keep ? {} : { keepFailedWorktree: false }) };
  const run = runAction(spec(over), {}, {}, {
    agent: 'claude', yes: true, asObject: true, runsDir: runs, costsRoot: root, signal: ac.signal, makeProvider: judge(),
    cfg: { agents: { claude: { bin: 'claude' } }, workspace, judge: { profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'] } } },
    ...opts,
  });
  const dir = () => path.join(runs, readdirSync(runs)[0]);
  return {
    run, dir,
    meta: () => JSON.parse(readFileSync(path.join(dir(), 'meta.json'), 'utf8')),
    cancel: () => ac.abort(),
    working: async () => { while (!existsSync(marker)) await new Promise((r) => setTimeout(r, 10)); },
  };
}

// keepFailedWorktree: false - папка упавшего рана не остаётся, если её уже никто не доиграет.
const reject = JSON.stringify({ ...JSON.parse(approve), decision: 'reject', summary: 'не то' });

test('keepFailedWorktree: false - судья отказал: папки нет, работа в left.bundle, ошибка говорит где', async () => {
  agent('done', COMMIT);
  const r = start({}, { makeProvider: judge(async () => ({ text: reject, cost: 0 })) });
  await assert.rejects(r.run.result, (e) => e.code === 'judge_rejected' && /left\.bundle/.test(e.message) && !/Worktree сохранён/.test(e.message));
  assert.equal(existsSync(r.meta().worktree), false);
  git(['fetch', path.join(r.dir(), 'left.bundle'), 'HEAD'], project);
  assert.equal(git(['show', 'FETCH_HEAD:f.txt'], project), 'one\ntwo');
});

test('keepFailedWorktree: false - прерванный ран, сбой судьи и сбой публикации доигрываются, папка остаётся', async () => {
  agent('works', `${COMMIT}; ${hold()}`);
  const stopped = start();
  await stopped.working();
  stopped.cancel();
  await assert.rejects(stopped.run.result);
  assert.equal(existsSync(stopped.meta().worktree), true, 'прерванный');

  agent('done', COMMIT);
  const mute = start({}, { makeProvider: judge(async () => { throw Object.assign(new Error('судья молчит'), { code: 'judge_failed' }); }) });
  await assert.rejects(mute.run.result, (e) => e.code === 'judge_failed');
  assert.equal(existsSync(mute.meta().worktree), true, 'сбой судьи');

  const push = start({ publish: async () => { throw new Error('push не прошёл'); } });
  await assert.rejects(push.run.result, /push не прошёл/);
  assert.equal(existsSync(push.meta().worktree), true, 'сбой публикации');
});

test('по умолчанию папка упавшего рана остаётся, ошибка называет её', async () => {
  agent('done', COMMIT);
  const r = start({}, { keep: true, makeProvider: judge(async () => ({ text: reject, cost: 0 })) });
  await assert.rejects(r.run.result, (e) => e.message.includes(`Worktree сохранён: ${r.meta().worktree}`));
  assert.equal(existsSync(r.meta().worktree), true);
  assert.equal(existsSync(path.join(r.dir(), 'left.bundle')), false);
});

test('keepFailedWorktree: false - судья не запустился из-за настроек: правки агента остаются в папке', async () => {
  agent('done', COMMIT);
  for (const code of ['config_invalid', 'secret_missing']) {
    const r = start({}, { makeProvider: async () => { throw Object.assign(new Error('судья не настроен'), { code }); } });
    await assert.rejects(r.run.result, (e) => e.code === code);
    assert.equal(existsSync(r.meta().worktree), true, code);
  }
});
