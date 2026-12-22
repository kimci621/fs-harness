import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { implementAction } from '../src/actions/implement.js';
import { runActionCLI } from '../src/engine.js';

// implement в автономном режиме: лимит посреди кода → продолжение → проверки владельца → MR с описанием.
let root;
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (file, text, mode = 0o644) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text, { mode });
  return path.join(root, file);
};

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fs-harness-implement-gates-'));
  git(['init', '--bare', '-b', 'dev', path.join(root, 'origin.git')], root);
  git(['clone', path.join(root, 'origin.git'), path.join(root, 'project')], root);
  git(['config', 'user.name', 'test'], path.join(root, 'project'));
  git(['config', 'user.email', 't@e.st'], path.join(root, 'project'));
  put('project/app.txt', 'база\n');
  git(['add', 'app.txt'], path.join(root, 'project'));
  git(['commit', '-m', 'база'], path.join(root, 'project'));
  git(['push', 'origin', 'dev'], path.join(root, 'project'));
});
after(() => rmSync(root, { recursive: true, force: true }));

test('лимит посреди кода: продолжаем, проверяем и открываем MR с описанием от агента', async () => {
  const plan = put('bin/plan', '#!/bin/sh\ncat > /dev/null\necho \'{"type":"result","subtype":"success","result":"## План"}\'\n', 0o755);
  const exec = put('bin/exec', `#!/bin/sh
cat >> ${root}/stdin.txt
[ -f ${root}/limited ] || { touch ${root}/limited; echo '{"event":"init","conversation_id":"c1"}'; echo 'Error: 429 Too Many Requests, retry after 90 seconds' >&2; exit 1; }
echo сделано > app.txt
git commit -qam "FIT-1 feat: кнопка"
echo '{"event":"result","result":{"response":"сделано","status":"SUCCESS"}}'
`, 0o755);
  const passport = put('FIT-1.md', '---\nstatus: dev\n---\nРешение владельца: кнопка справа\n');
  const created = [];
  const seen = [];
  const verdict = { decision: 'approve', confidence: 0.9, summary: 'ок', findings: [], checks: [], next: { action: 'push', hint: '' } };
  const ctx = {
    repo: 'r/r',
    g: { listOpenMRs: async () => [], createMR: async (repo, f) => { created.push(f); return { iid: 4, title: f.title, web_url: 'https://gl/4' }; } },
    jira: () => ({
      issue: async () => ({ key: 'FIT-1', fields: { summary: 'Кнопка', status: { name: 'В работе' }, assignee: { accountId: 'me' } } }),
      myself: async () => ({ accountId: 'me' }),
      comments: async () => ({ comments: [] }),
    }),
  };
  const opts = {
    yes: true, asObject: true, projectDir: path.join(root, 'project'), runsDir: path.join(root, 'runs'), limitsRoot: path.join(root, 'state'), home: root,
    agent: 'exec', gates: true, noApprovals: true,
    cfg: {
      agents: { opus: { bin: plan }, exec: { bin: exec, family: 'agy' } },
      workspace: { root: path.join(root, 'wt'), deps: { strategy: 'none' } }, checks: [],
      judge: { enabled: true, maxRevise: 1, profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'], 'task-review': ['fake'] } },
      branchPattern: 'feature/{key}', jira: { baseUrl: 'https://j' }, telegram: { chat_id: 1 },
      taskFlow: { requiredFields: ['Контент'], mrBlocks: ['Было / Стало'] },
    },
    makeProvider: async () => ({ name: 'fake', complete: async () => ({ text: JSON.stringify(verdict), cost: 0 }) }),
    runSkillImpl: async ({ prompt }) => {
      seen.push(prompt);
      const file = (name) => prompt.match(new RegExp(`\\S+/${name.replace('.', '\\.')}`))[0];
      writeFileSync(file('mr.md'), '## Было / Стало\n\nhttps://j/browse/FIT-1\n');
      writeFileSync(file('fields.json'), '{"Контент":"нет"}');
      return 'готово';
    },
  };

  const err = await runActionCLI(implementAction, ctx, ['FIT-1'], { ...opts, target: 'dev', passport }).then(() => assert.fail('лимита не было'), (e) => e);
  assert.equal(err.code, 'agent_rate_limited');
  assert.equal(created.length, 0);

  rmSync(path.join(root, 'state'), { recursive: true, force: true }); // лимит прошёл
  const res = await runActionCLI(implementAction, ctx, [], { ...opts, resumeOf: err.run });
  assert.equal(created[0].description, '## Было / Стало\n\nhttps://j/browse/FIT-1\n');
  assert.equal(created[0].source_branch, 'feature/FIT-1');
  assert.equal(created[0].target_branch, 'dev');
  assert.deepEqual(res.fields, { Контент: 'нет' });
  assert.equal(res.mr.iid, 4);
  assert.match(seen[0], /«Было \/ Стало»/);
  assert.match(seen[0], new RegExp(passport));
  assert.match(execFileSync('cat', [path.join(root, 'stdin.txt')], { encoding: 'utf8' }), /кнопка справа/, 'паспорт дошёл до исполнителя');
  assert.ok(git(['ls-remote', 'origin', 'refs/heads/feature/FIT-1'], path.join(root, 'project')), 'ветка в origin');
  assert.ok(existsSync(path.join(root, 'runs', res.run, 'gates-1.txt')));
});

test('задачу отдали другому, пока писался код: ни push, ни MR', async () => {
  const log = [];
  const issue = (accountId) => ({ key: 'FIT-1', fields: { summary: 'Кнопка', assignee: { accountId } } });
  const publish = () => implementAction.action.publish({
    ctx: {
      repo: 'r/r', jira: () => ({ issue: async () => issue('other'), myself: async () => ({ accountId: 'me' }) }),
      g: { listOpenMRs: async () => [], createMR: async () => { log.push('MR'); return { iid: 4 }; } },
    },
    ws: { dir: '/копия', git: (args) => { log.push(args[0]); return 'sha ref'; } },
    opts: { gates: true }, target: issue('me'), pre: { branch: 'feature/FIT-1', target: 'dev' }, run: { dir: root }, facts: { head_sha: 'sha' }, say: () => {},
  });
  await assert.rejects(publish(), (e) => e.code === 'issue_taken' && /\/копия/.test(e.message));
  assert.deepEqual(log, []);
});
