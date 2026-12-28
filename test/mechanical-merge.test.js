import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runActionCLI } from '../src/engine.js';
import { conflictAction } from '../src/actions/conflict.js';
import { gone } from './gone.js';

let root, origin, project, called;
const git = (args, cwd = project) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (file, text, msg) => { writeFileSync(path.join(project, file), text); git(['add', file]); git(['commit', '-qm', msg]); };

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fsh-mech-'));
  origin = path.join(root, 'origin.git');
  project = path.join(root, 'project');
  called = path.join(root, 'agent-prompt.txt');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(['init', '-q', '-b', 'target']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  git(['remote', 'add', 'origin', origin]);
  put('a.txt', 'a\n', 'base');
  for (const b of ['green', 'red', 'bare', 'broken', 'slow', 'refused', 'stopped', 'cut', 'moved']) { git(['switch', '-qc', b, 'target']); put(`${b}.txt`, 'моё\n', b); }
  git(['switch', '-q', 'target']);
  put('b.txt', 'сломано\n', 'target ушёл вперёд');
  git(['push', '-q', 'origin', 'target', 'green', 'red', 'bare', 'broken', 'slow', 'refused', 'stopped', 'cut', 'moved']);
  mkdirSync(path.join(project, 'node_modules'));
  writeFileSync(path.join(root, 'fixer'), `#!/bin/sh\ncat > ${called}\necho починено > b.txt\ngit add b.txt && git commit -qm "fix: проверка"\necho '{"type":"result","subtype":"success","result":"починил"}'\n`);
  chmodSync(path.join(root, 'fixer'), 0o755);
});
after(() => rmSync(root, { recursive: true, force: true }));

const run = async (branch, checks, over = {}) => {
  rmSync(called, { force: true });
  let judged = 0;
  let asked = '';
  const job = { id: 5, name: 'build_image', stage: 'build', status: 'success', web_url: 'u' };
  const g = {
    getMR: async (_r, iid) => ({ iid: Number(iid), title: 't', web_url: 'u', sha: 'x', source_branch: branch, target_branch: 'target', head_pipeline: { id: 9, sha: pushed(branch), status: 'created', web_url: 'u' } }),
    createMRPipeline: async () => ({ id: 9, status: 'created', web_url: 'u' }),
    getPipeline: async () => ({ id: 9, status: 'success', web_url: 'u' }),
    getJobs: async () => [job], getJob: async () => job, playJob: async () => job, retryJob: async () => job,
  };
  const res = await runActionCLI(conflictAction, { g, repo: 'r/r' }, ['7'], {
    agent: 'fixer', yes: true, asObject: true, sync: true, projectDir: project, runsDir: path.join(root, 'runs'), costsRoot: root,
    makeProvider: async () => ({ name: 'f', complete: async (q) => {
      judged++;
      asked = JSON.stringify(q);
      return { text: JSON.stringify({ decision: 'approve', confidence: 1, summary: 'ок', findings: [], checks: [], next: { action: 'push', hint: '' } }), cost: 0 };
    } }),
    cfg: {
      agents: { fixer: { bin: path.join(root, 'fixer') } }, checks,
      workspace: { root: path.join(root, 'wt'), deps: { strategy: 'link' } },
      judge: { enabled: true, profiles: { f: { provider: 'fake' } }, roles: { acceptance: ['f'] } },
    },
    ...over,
  });
  return { res, judged, asked, prompt: existsSync(called) ? readFileSync(called, 'utf8') : null };
};
const pushed = (branch) => git(['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s+/)[0];

test('отставание без конфликта: fsh мержит сам, ни агента, ни судьи', async () => {
  const { res, judged, prompt } = await run('green', ['test -f green.txt', 'test -f b.txt']);
  assert.equal(prompt, null, 'агент не запускался');
  assert.equal(judged, 0);
  assert.equal(pushed('green'), res.head_sha);
  assert.deepEqual(git(['log', '-1', '--format=%s', res.head_sha]), "Merge branch 'target' into green");
});

test('после мержа покраснела проверка - её чинит агент, и судья это видит', async () => {
  const { res, judged, prompt } = await run('red', ['grep -q починено b.txt || { echo "b.txt сломан"; exit 1; }']);
  assert.match(prompt, /Merge target уже сделан/);
  assert.match(prompt, /b\.txt сломан/, 'вывод упавшей проверки ушёл агенту');
  assert.equal(judged, 1);
  assert.equal(pushed('red'), res.head_sha);
  assert.equal(git(['show', `${res.head_sha}:b.txt`]), 'починено');
});

test('проект без проверок: чистый мерж уходит без агента и судьи', async () => {
  const { res, judged, prompt } = await run('bare', []);
  assert.deepEqual([prompt, judged], [null, 0]);
  assert.equal(pushed('bare'), res.head_sha);
});

// pre-push проекта идёт минуты: пока он работает, соседние MR должны жить.
const withHook = async (body, work) => {
  const hook = path.join(project, '.git', 'hooks', 'pre-push');
  writeFileSync(hook, `#!/bin/sh\n${body}\n`);
  chmodSync(hook, 0o755);
  try { return await work(); } finally { rmSync(hook); }
};

test('чистый мерж: проверки и pre-push проекта не останавливают весь процесс', async () => {
  // Файл есть, только пока команда работает: увидеть его может лишь живой цикл событий.
  const during = (name) => `touch ${path.join(root, name)}; sleep 0.3; rm ${path.join(root, name)}`;
  const seen = new Set();
  const timer = setInterval(() => ['check', 'push'].filter((n) => existsSync(path.join(root, n))).forEach((n) => seen.add(n)), 10);
  try {
    const { res } = await withHook(during('push'), () => run('slow', [during('check')]));
    assert.equal(pushed('slow'), res.head_sha);
  } finally {
    clearInterval(timer);
  }
  assert.deepEqual([...seen], ['check', 'push']);
});

test('чистый мерж: pre-push проекта отказал - ничего не ушло, причина видна', async () => {
  const was = pushed('refused');
  await withHook('echo "линт красный" >&2; exit 1', () => assert.rejects(run('refused', []), (e) => e.code === 'git_failed' && /линт красный/.test(e.message)));
  assert.equal(pushed('refused'), was);
});

// Остановка демона приходит сигналом в opts: ран обязан погаснуть вместе со всем, что запустил.
const stopWhen = async (file, start) => {
  const ac = new AbortController();
  const work = start(ac.signal).then(() => assert.fail('ран дошёл до конца'), (e) => e);
  while (!existsSync(file) || !readFileSync(file, 'utf8').trim()) await new Promise((r) => setTimeout(r, 20));
  const at = Date.now();
  ac.abort();
  const err = await work;
  assert.equal(err.code, 'canceled', err.message);
  assert.ok(Date.now() - at < 5000, 'ждали конца команды');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(await gone(file), 'команда проекта осталась жить');
};

test('демон остановили во время проверки: она погашена, ничего не запушено', async () => {
  const was = pushed('stopped');
  const pid = path.join(root, 'check.pid');
  await stopWhen(pid, (signal) => run('stopped', [`echo $$ > ${pid}; sleep 20`], { signal }));
  assert.equal(pushed('stopped'), was);
});

test('демон остановили во время push: pre-push погашен, ничего не запушено', async () => {
  const was = pushed('cut');
  const pid = path.join(root, 'push.pid');
  await withHook(`echo $$ > ${pid}; sleep 20`, () => stopWhen(pid, (signal) => run('cut', [], { signal })));
  assert.equal(pushed('cut'), was);
});

test('пока чинили проверку, в target влили чужое: судья видит только правки этого MR', async () => {
  // Соседний ран подтянул target: ссылка origin/target на весь проект одна.
  const neighbour = path.join(root, 'neighbour');
  writeFileSync(neighbour, `#!/bin/sh\ncd ${project} && echo чужое > other.txt && git add other.txt && git commit -qm "чужой MR" && git push -q origin target\n`);
  chmodSync(neighbour, 0o755);
  const { asked, judged } = await run('moved', [`grep -q починено b.txt || { ${neighbour}; exit 1; }`]);
  assert.equal(judged, 1);
  assert.match(asked, /починено/);
  assert.doesNotMatch(asked, /other\.txt/);
});
