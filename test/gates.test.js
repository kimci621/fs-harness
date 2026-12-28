import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { ciFixAction } from '../src/actions/ci-fix.js';
import { conflictAction } from '../src/actions/conflict.js';
import { threadsAction } from '../src/actions/threads.js';
import { urgentFixAction } from '../src/actions/urgent-fix.js';
import { runAction, runActionCLI } from '../src/engine.js';
import { redGates } from '../src/gates.js';
import { publishRun } from '../src/publish.js';
import { acquireWorkspace, makeGit } from '../src/workspace.js';

let root;
let project;
let home;
const ID = ['-c', 'user.name=test', '-c', 'user.email=t@e.st'];
const git = (args, cwd) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, file, text, mode = 0o644) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text, { mode });
};

// pre-push как у проекта: агенту нужна отметка ревью на имя ветки, на detached HEAD - на имя из push.
const PRE_PUSH = `#!/bin/sh
[ -n "$CLAUDECODE" ] || exit 0
read local sha remote rsha
name=$(git branch --show-current); [ -n "$name" ] || name=\${remote#refs/heads/}
[ -f "$(git rev-parse --git-common-dir)/marks/$(echo $name | tr / _)" ] || { echo "$name: ревью не было" >&2; exit 1; }
`;

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fs-harness-gates-'));
  project = path.join(root, 'project');
  home = path.join(root, 'home');
  const origin = path.join(root, 'origin.git');
  git(['init', '--bare', '-b', 'dev', origin], root);
  git(['clone', origin, project], root);
  put(project, 'f.txt', 'файл\n');
  put(project, '.gitignore', 'CLAUDE.local.md\n.claude/local.yaml\n.claude/tmp\n.claude/skills/fsh\n.husky/_\n');
  put(project, '.claude/rule.md', 'правило из git\n');
  put(project, '.fs-harness/prompts/gates-test.md', '---\nvars: [where]\n---\nработай в {{where}}\n');
  git(['add', '.'], project);
  git(['commit', '-m', 'база'], project);
  git(['push', 'origin', 'dev', 'dev:feature/FIT-1'], project);
  // То, что лежит мимо git.
  put(project, 'CLAUDE.local.md', 'мои правила\n');
  put(project, '.claude/local.yaml', 'a: 1\n');
  put(project, '.claude/tmp/shot.png', 'мусор');
  mkdirSync(path.join(project, '.claude', 'skills'), { recursive: true });
  symlinkSync('../../нет-такого', path.join(project, '.claude/skills/fsh'));
  put(project, '.husky/_/pre-push', PRE_PUSH, 0o755);
  git(['config', 'core.hooksPath', '.husky/_'], project);
  git(['config', 'user.name', 'test'], project);
  git(['config', 'user.email', 't@e.st'], project);
});
after(() => rmSync(root, { recursive: true, force: true }));

const work = (key, ref = 'dev') => acquireWorkspace({ mode: 'ephemeral-worktree', action: 'gates', project, ref, key, rules: true, deps: { strategy: 'none' }, root: path.join(root, 'wt') });
const mark = (name) => put(project, `.git/marks/${name.replaceAll('/', '_')}`, '');
const settings = (hooks) => put(home, '.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: hooks.map(([matcher, command]) => ({ matcher, hooks: [{ type: 'command', command }] })) } }));

test('правила владельца попадают в worktree, мусор и файлы из git - нет', async () => {
  const ws = await work('rules');
  assert.equal(readFileSync(path.join(ws.dir, 'CLAUDE.local.md'), 'utf8'), 'мои правила\n');
  assert.ok(existsSync(path.join(ws.dir, '.claude/local.yaml')));
  assert.equal(readlinkSync(path.join(ws.dir, '.claude/skills/fsh')), '../../нет-такого');
  assert.ok(!existsSync(path.join(ws.dir, '.claude/tmp')));
  assert.equal(ws.git(['status', '--porcelain'], ws.dir), '', 'скопированное не видно git');
  ws.cleanup(false);

  const plain = await acquireWorkspace({ mode: 'ephemeral-worktree', action: 'gates', project, ref: 'dev', key: 'plain', deps: { strategy: 'none' }, root: path.join(root, 'wt') });
  assert.ok(!existsSync(path.join(plain.dir, 'CLAUDE.local.md')), 'без автономного режима всё как раньше');
  plain.cleanup(false);
});

test('копии правил форматируются, чтобы prettier проекта не краснел на них', async () => {
  put(project, 'node_modules/.bin/prettier', '#!/bin/sh\nfor f in "$@"; do case "$f" in --*|error) ;; *) echo "ровно" >> "$f" ;; esac; done\n', 0o755);
  try {
    const ws = await acquireWorkspace({ mode: 'ephemeral-worktree', action: 'gates', project, ref: 'dev', key: 'fmt', rules: true, deps: { strategy: 'clone' }, root: path.join(root, 'wt') });
    assert.match(readFileSync(path.join(ws.dir, 'CLAUDE.local.md'), 'utf8'), /ровно/);
    assert.equal(readFileSync(path.join(ws.dir, '.claude/rule.md'), 'utf8'), 'правило из git\n', 'файлы из git не трогаем');
    assert.equal(readFileSync(path.join(project, 'CLAUDE.local.md'), 'utf8'), 'мои правила\n', 'оригинал не трогаем');
    assert.equal(readlinkSync(path.join(ws.dir, '.claude/skills/fsh')), '../../нет-такого');
    ws.cleanup(false);
  } finally {
    rmSync(path.join(project, 'node_modules'), { recursive: true, force: true });
  }
});

test('новая ветка: хуки владельца решают, пускать ли команду', async () => {
  const ws = await work('hooks');
  const plan = { branch: 'feature/FIT-2', fresh: true, commands: ['git push origin HEAD:feature/FIT-2'], files: [] };
  mark(ws.branch);
  const deny = (d) => `echo '${JSON.stringify({ hookSpecificOutput: { permissionDecision: d, permissionDecisionReason: `ответ ${d}` } })}'`;
  settings([
    ['Bash', 'grep -q "git push" && { echo "нет отчёта" >&2; exit 2; }'],
    ['Bash|Write', deny('deny')],
    ['', deny('ask')],
    ['Bash', deny('allow')],
    ['Edit|Write', 'echo "не про нас" >&2; exit 2'],
    ['Bash', `echo '{"hookSpecificOutput":{"additionalContext":"правило"}}'`],
  ]);
  const red = await redGates(ws, plan, { home });
  assert.equal(red.length, 3);
  for (const why of [/нет отчёта/, /ответ deny/, /ответ ask/]) assert.ok(red.some((r) => why.test(r)), String(why));

  settings([['Bash', 'true']]);
  assert.deepEqual(await redGates(ws, plan, { home }), []);
  const missing = path.join(root, 'mr.md');
  assert.match((await redGates(ws, { ...plan, files: [{ path: missing, what: 'Напиши описание.' }] }, { home })).join(), /mr\.md\. Напиши описание/);

  settings([['Bash', 'exit 1']]);
  await assert.rejects(redGates(ws, plan, { home }), { code: 'gate_broken' });
  settings([]);
  ws.cleanup(false);
});

test('ветка из origin: засчитывается и старая отметка её имени, и новая отметка worktree', async () => {
  const ws = await work('old', 'feature/FIT-1');
  git(['commit', '--allow-empty', '-m', 'правка'], ws.dir);
  const plan = { branch: 'feature/FIT-1' };
  assert.match((await redGates(ws, plan, { home })).join(), /ревью не было/);
  mark(ws.branch);
  assert.deepEqual(await redGates(ws, plan, { home }), []);
  assert.equal(ws.git(['branch', '--show-current'], ws.dir), ws.branch, 'worktree остался на своей ветке');
  ws.cleanup(false);

  const again = await work('again', 'feature/FIT-1');
  git(['commit', '--allow-empty', '-m', 'правка'], again.dir);
  mark('feature/FIT-1');
  assert.deepEqual(await redGates(again, plan, { home }), []);
  rmSync(path.join(project, '.git/marks'), { recursive: true });
  again.cleanup(false);
});

const verdict = { decision: 'approve', confidence: 0.9, summary: 'ок', findings: [], checks: [], next: { action: 'push', hint: '' } };
function autoRun(seen, over = {}, bin = 'echo', meta = {}) {
  const action = {
    title: 'тест', target: 'none', writes: true, isolation: 'ephemeral-worktree', prompt: 'gates-test',
    agent: { default: 'echo' }, judge: { gate: 'pre-push', role: 'acceptance' },
    precheck: () => ({ projectDir: project, workspace: { project, ref: 'feature/FIT-1', key: 'run' }, meta }),
    context: ({ ws }) => ({ where: ws.dir }),
    goal: () => 'гейты',
    verify: ({ ws }) => ({ head_sha: makeGit(ws.dir)(['rev-parse', 'HEAD']), diff: 'diff' }),
    gates: () => ({ branch: 'feature/FIT-1', about: 'MR: https://gl/1' }),
    publish: ({ ws, facts }) => { seen.push('push'); ws.git(['push', 'origin', 'HEAD:feature/FIT-1'], ws.dir); return { sha: facts.head_sha }; },
    result: ({ published }) => published,
  };
  return runAction({ name: 'gates-test', kind: 'action', usage: 'x', action }, {}, {}, {
    agent: 'echo', yes: true, asObject: true, projectDir: project, runsDir: path.join(root, 'runs'), home, gates: true,
    cfg: { agents: { echo: { bin } }, workspace: { root: path.join(root, 'wt'), deps: { strategy: 'none' } }, judge: { profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'] } } },
    makeProvider: async () => ({ name: 'fake', complete: async () => { seen.push('judge'); return { text: JSON.stringify(verdict), cost: 0 }; } }),
    ...over,
  });
}

test('красная проверка: ревью чинит код, судья смотрит снова, и только потом push', async () => {
  const seen = [];
  const run = autoRun(seen, {
    runSkillImpl: async ({ prompt, cwd }) => {
      seen.push('review');
      assert.match(prompt, /ревью не было/);
      assert.match(prompt, /https:\/\/gl\/1/);
      put(cwd, 'f.txt', 'починено\n');
      git(['commit', '-am', 'fix: находка ревью'], cwd);
      mark(git(['branch', '--show-current'], cwd));
      return 'готово';
    },
  });
  const res = await run.result;
  assert.deepEqual(seen, ['judge', 'review', 'judge', 'push']);
  assert.equal(git(['ls-remote', 'origin', 'refs/heads/feature/FIT-1'], project).split(/\s/)[0], res.sha);
});

test('проверку не прошли за три захода - push нет, причина в ошибке', async () => {
  const seen = [];
  const run = autoRun(seen, { runSkillImpl: async () => { seen.push('review'); return 'не смог'; } });
  await assert.rejects(run.result, (e) => e.code === 'gates_red' && /ревью не было/.test(e.message));
  assert.deepEqual(seen, ['judge', 'review', 'review', 'review']);
  assert.ok(readdirSync(path.join(root, 'runs', run.id)).includes('gates-3-answer.txt'));
});

test('без автономного режима проверки не зовутся', async () => {
  const seen = [];
  await autoRun(seen, { gates: undefined }).result;
  assert.deepEqual(seen, ['judge', 'push']);
});

const script = (name, body) => { put(root, name, `#!/bin/sh\nexport GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t\n${body}\necho готово\n`, 0o755); return path.join(root, name); };

test('файл владельца, который агент добавил в коммит силой, не видят ни судья, ни origin', async () => {
  for (const [name, body] of [
    ['leak', 'git add -f CLAUDE.local.md && git commit -qm правка'],
    ['leak-and-hide', 'git add -f CLAUDE.local.md && git commit -qm раз && git rm -q --cached CLAUDE.local.md && git commit -qm два'],
    ['leak-unignored', 'echo > .gitignore; git add .gitignore CLAUDE.local.md && git commit -qm правка'],
  ]) {
    const seen = [];
    await assert.rejects(autoRun(seen, {}, script(name, body)).result, (e) => e.code === 'rules_committed' && /CLAUDE\.local\.md/.test(e.message), name);
    assert.deepEqual(seen, [], name);
  }
});

// GitLab сам создаёт пайплайн на то, что лежит в ветке после push.
const autoPipeline = (branch) => ({ id: 9, sha: git(['ls-remote', 'origin', `refs/heads/${branch}`], project).split(/\s/)[0], status: 'created', web_url: 'u' });

test('конфликт: решение агента проходит проверки владельца, чистый мерж - нет', async () => {
  // Коллега положил в git файл, который у владельца лежит мимо git: это не утечка.
  const mate = path.join(root, 'mate');
  git(['clone', '-q', path.join(root, 'origin.git'), mate], root);
  const branch = (name, from, file, text) => { git(['checkout', '-qb', name, from], mate); put(mate, file, text); git(['add', '-f', file], mate); git(['commit', '-qm', name], mate); };
  branch('both', 'origin/dev', 'f.txt', 'ветка\n');
  branch('clean', 'origin/dev', 'new.txt', 'ветка\n');
  branch('epic', 'origin/dev', 'f.txt', 'эпик\n');
  put(mate, '.claude/local.yaml', 'b: 2\n');
  git(['add', '-f', '.claude/local.yaml'], mate);
  git(['commit', '-qm', 'настройки в git'], mate);
  git(['push', '-q', 'origin', 'both', 'clean', 'epic'], mate);

  const job = { id: 5, name: 'build_image', stage: 'build', status: 'success', web_url: 'u' };
  const resolve = script('resolve', 'git merge -q origin/epic; echo обе > f.txt; git add f.txt; git commit -qm merge');
  const run = async (source_branch) => {
    const seen = [];
    const g = {
      getMR: async () => ({ iid: 7, title: 't', web_url: 'https://gl/7', sha: 'x', source_branch, target_branch: 'epic', head_pipeline: autoPipeline(source_branch) }),
      createMRPipeline: async () => ({ id: 9, status: 'created', web_url: 'u' }), getPipeline: async () => ({ id: 9, status: 'success', web_url: 'u' }),
      getJobs: async () => [job], getJob: async () => job, playJob: async () => job, retryJob: async () => job,
    };
    const res = await runActionCLI(conflictAction, { g, repo: 'r/r' }, ['7'], {
      agent: 'fixer', yes: true, asObject: true, sync: true, gates: true, projectDir: project, runsDir: path.join(root, 'runs'), costsRoot: root, home,
      cfg: { agents: { fixer: { bin: resolve } }, checks: [], workspace: { root: path.join(root, 'wt'), deps: { strategy: 'none' } }, judge: { profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'] } } },
      makeProvider: async () => ({ name: 'fake', complete: async () => { seen.push('judge'); return { text: JSON.stringify(verdict), cost: 0 }; } }),
      runSkillImpl: async ({ prompt, cwd }) => { seen.push('review'); assert.match(prompt, /https:\/\/gl\/7/); mark(git(['branch', '--show-current'], cwd)); return 'готово'; },
    });
    assert.equal(git(['ls-remote', 'origin', `refs/heads/${source_branch}`], project).split(/\s/)[0], res.head_sha);
    return seen;
  };
  // Настоящий push чистого мержа идёт от человека, как из демона.
  const { CLAUDECODE } = process.env;
  delete process.env.CLAUDECODE;
  try {
    assert.deepEqual(await run('both'), ['judge', 'review']);
    assert.deepEqual(await run('clean'), []);
  } finally {
    if (CLAUDECODE !== undefined) process.env.CLAUDECODE = CLAUDECODE;
  }
});

test('opencode недоступен: напоминание my-review push не держит, остальные хуки держат', async () => {
  const ws = await work('no-opencode');
  const deny = (why) => `echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"${why}"}}'`;
  put(home, '.claude/skills/my-review/push_reminder.sh', `${deny('первый пуш, запусти my-review')}\n`);
  const reminder = `sh ${path.join(home, '.claude/skills/my-review/push_reminder.sh')}`;
  const plan = { branch: 'feature/new', fresh: true, commands: ['git push origin HEAD:feature/new', 'glab mr create'] };
  put(project, '.git/marks/' + ws.branch.replaceAll('/', '_'), '');
  const asked = [];
  const said = [];
  const gate = (off) => redGates(ws, plan, { home, say: (t) => said.push(t), opencodeOff: async () => { asked.push(off); return off; } });

  settings([['Bash', reminder]]);
  assert.match((await gate(null)).join(), /первый пуш/, 'opencode жив: ревью нужно');
  assert.deepEqual(asked.splice(0), [null], 'спрашиваем один раз на обе команды');
  assert.deepEqual(await gate('opencode недоступен: лимит'), []);
  assert.deepEqual(said, ['⚠ my-review перед push пропускаю: opencode недоступен: лимит']);

  settings([['Bash', reminder], ['Bash', deny('нет отклонений в описании')]]);
  const red = (await gate('opencode недоступен: лимит')).join();
  assert.match(red, /нет отклонений/);
  assert.doesNotMatch(red, /первый пуш/);

  asked.length = 0;
  settings([]);
  await gate(null);
  assert.deepEqual(asked, [], 'напоминание молчит - opencode не трогаем');
  ws.cleanup(false);
});

// Живой MR на ветке: агент - скрипт, сессия проверок - skill. o - настройки рана, g - подмены GitLab.
async function mrRun(action, branch, { agent, skill, judge = () => verdict, checks = [], strategy = 'none', g = {}, cfg = {}, ...o }) {
  const [seen, tg] = [[], []];
  const job = { id: 5, name: 'build_image', stage: 'build', status: 'success', web_url: 'u' };
  const { CLAUDECODE } = process.env;
  delete process.env.CLAUDECODE; // настоящий push идёт от человека, как из демона
  let [res, err] = [null, null];
  try {
    res = await runActionCLI(action, { repo: 'r/r', g: {
      getMR: async () => ({ iid: 7, title: 't', web_url: 'https://gl/7', sha: 'x', source_branch: branch, target_branch: 'dev', head_pipeline: autoPipeline(branch) }),
      createMRPipeline: async () => ({ id: 9, status: 'created', web_url: 'u' }), getPipeline: async () => ({ id: 9, status: 'success', web_url: 'u' }),
      getJobs: async () => [job], getJob: async () => job, playJob: async () => job, retryJob: async () => job,
      me: async () => ({ username: 'me' }), getDiscussions: async () => [THREAD],
      createNote: async (_r, iid, body) => { seen.push(`note !${iid}: ${body}`); return { id: 1 }; },
      replyDiscussion: async (_r, _i, id, body) => { seen.push(`reply ${id}: ${body}`); return { id: 2 }; },
      ...g,
    } }, o.resumeOf ? [] : ['7'], {
      agent: 'fixer', yes: true, asObject: true, sync: true, gates: true, projectDir: project, runsDir: path.join(root, 'runs'), costsRoot: root, home,
      cfg: { agents: { fixer: { bin: agent, family: 'claude' } }, checks, workspace: { root: path.join(root, 'wt'), deps: { strategy } }, judge: { profiles: { fake: { provider: 'fake' } }, roles: { acceptance: ['fake'] } }, telegram: { chat_id: '1', bot_token: 't' }, ...cfg },
      fetchImpl: async (_url, { body }) => { tg.push(JSON.parse(body).text); return { ok: true }; },
      makeProvider: async () => ({ name: 'fake', complete: async () => { seen.push('judge'); return { text: JSON.stringify(judge(seen.filter((s) => s === 'judge').length)), cost: 0 }; } }),
      runSkillImpl: async (s) => { seen.push('review'); return skill({ ...s, pass: () => mark(git(['branch', '--show-current'], s.cwd)), report: s.prompt.match(/\S+gates-report\.md/)?.[0], round: seen.filter((x) => x === 'review').length }); },
      ...o,
    });
    assert.equal(git(['ls-remote', 'origin', `refs/heads/${branch}`], project).split(/\s/)[0], res.head_sha, 'запушено');
  } catch (e) {
    err = e;
  } finally {
    if (CLAUDECODE !== undefined) process.env.CLAUDECODE = CLAUDECODE;
  }
  return { res, err, seen, tg: tg.filter((t) => !/^[✅❌]/u.test(t)) }; // без «ран готов» от движка
}

const THREAD = { id: 'aaa1', notes: [{ id: 1, resolvable: true, resolved: false, system: false, body: 'покажи обе темы', author: { username: 'rev' } }] };
// Агент тредов: первый заход правит файл и отвечает, доделка по замечаниям судьи - ещё один коммит.
const answer = (name, reply) => script(`answer-${name}`, `f=$(cat | grep -o "[^ ]*replies.json" | head -1)
if [ -n "$f" ]; then echo правка > ${name}.txt; printf '[{"id":"aaa1","reply":"${reply}","resolve":false}]' > "$f"; else echo доделка > ${name}.txt; fi
git commit -qam правка`);
const RESOLVE = 'git merge -q origin/dev; echo обе > f.txt; git add f.txt; git commit -qm merge';

// Ветка name с правкой file и ушедший вперёд dev; ahead - что dev меняет сам.
function mrBranch(name, file, ahead) {
  const dir = path.join(root, `mate-${name}`);
  git(['clone', '-q', path.join(root, 'origin.git'), dir], root);
  git(['checkout', '-qb', name], dir);
  put(dir, file, `${name}\n`);
  git(['add', file], dir);
  git(['commit', '-qm', name], dir);
  git(['checkout', '-q', 'dev'], dir);
  put(dir, ahead, `dev против ${name}\n`);
  git(['add', ahead], dir);
  git(['commit', '-qm', `dev: ${ahead}`], dir);
  git(['push', '-q', 'origin', 'dev', name], dir);
}

test('ветку просто обновили от target: ревью не зовём, даже если проверки покраснели и агент ничего не поменял', async () => {
  mrBranch('upd', 'upd.txt', 'dev-upd.txt');
  mkdirSync(path.join(project, 'node_modules'));
  try {
    const { err, seen, tg } = await mrRun(conflictAction, 'upd', { agent: script('idle', ':'), checks: ['false'], strategy: 'link', skill: () => assert.fail('ревью ветки') });
    assert.ifError(err);
    assert.deepEqual([seen, tg], [['judge'], []]);
  } finally {
    rmSync(path.join(project, 'node_modules'), { recursive: true });
  }
});

test('конфликт: баги, которые были в ветке раньше, проверки не чинят, находки уходят владельцу сразу после push', async () => {
  mrBranch('old-bugs', 'f.txt', 'f.txt');
  // Сборка упала уже после push: на следующей попытке работы не найдётся, и находки пропали бы.
  const { err, seen, tg } = await mrRun(conflictAction, 'old-bugs', {
    agent: script('resolve-old', RESOLVE),
    g: { getJobs: async () => { throw new Error('GitLab 502'); } },
    skill: ({ prompt, pass, report }) => {
      assert.match(prompt, /решение конфликт/);
      assert.match(prompt, /было в ветке раньше[^\n]*не правь/);
      assert.doesNotMatch(prompt, /critical и high почини и закоммить в этой ветке, остальное/);
      writeFileSync(report, 'BCC без телефона\n');
      pass();
      return 'готово';
    },
  });
  assert.match(err.message, /502/);
  assert.deepEqual(seen, ['judge', 'review'], 'в MR ничего не пишем');
  assert.equal(tg.length, 1);
  assert.match(tg[0], /!7[^]*BCC без телефона/);

  mrBranch('no-report', 'f.txt', 'f.txt');
  const silent = await mrRun(conflictAction, 'no-report', { agent: script('resolve-silent', RESOLVE), skill: ({ pass }) => { pass(); return 'готово'; } });
  assert.ifError(silent.err);
  assert.match(silent.tg[0], /отчёта не оставили.*gates-1-answer\.txt/, 'push идёт, но владелец знает, где искать');
});

test('треды: отчёт проверок уходит в MR до ответов, исправленный ответ судья видит снова', async () => {
  mrBranch('thr', 'thr.txt', 'dev-thr.txt');
  const { err, seen } = await mrRun(threadsAction, 'thr', {
    agent: answer('thr', 'скриншотов пока нет'),
    skill: ({ prompt, pass, report, round }) => {
      pass();
      if (round === 1) return 'отчёт забыл';
      assert.match(prompt, /Нет файла \S+gates-report\.md/);
      writeFileSync(report, '## Скриншоты\n');
      writeFileSync(prompt.match(/\S+replies\.json/)[0], '[{"id":"aaa1","reply":"снял обе темы","resolve":false}]');
      return 'готово';
    },
  });
  assert.ifError(err);
  assert.deepEqual(seen, ['judge', 'review', 'review', 'judge', 'note !7: ## Скриншоты', 'reply aaa1: снял обе темы']);
});

test('отчёт для MR: пустой или с локальными путями просим переписать', async () => {
  mrBranch('bad-report', 'bad.txt', 'dev-bad.txt');
  const { err, seen } = await mrRun(threadsAction, 'bad-report', {
    agent: answer('bad', 'готово'),
    skill: ({ prompt, pass, report, round }) => {
      pass();
      if (round === 3) assert.match(prompt, /локальные пути/);
      writeFileSync(report, ['\n', `Дифф: ${homedir()}/x\n`, 'Чисто\n'][round - 1]);
      return 'готово';
    },
  });
  assert.ifError(err);
  assert.deepEqual(seen, ['judge', 'review', 'review', 'review', 'note !7: Чисто', 'reply aaa1: готово']);
});

test('отчёт для MR: судья вернул код агенту - отчёт обновляем под последний коммит', async () => {
  mrBranch('stale', 'stale.txt', 'dev-stale.txt');
  const { err, seen, res } = await mrRun(threadsAction, 'stale', {
    agent: answer('stale', 'готово'),
    judge: (n) => (n === 2 ? { ...verdict, decision: 'revise' } : verdict),
    skill: ({ cwd, pass, report, round }) => {
      if (round === 1) { put(cwd, 'stale.txt', 'от проверок\n'); git(['commit', '-qam', 'от проверок'], cwd); }
      writeFileSync(report, `про ${git(['rev-parse', 'HEAD'], cwd)}`);
      pass();
      return 'готово';
    },
  });
  assert.ifError(err);
  assert.deepEqual(seen, ['judge', 'review', 'judge', 'judge', 'review', `note !7: про ${res.head_sha}`, 'reply aaa1: готово']);
});

test('отчёт для MR доезжает и при доигрывании рана', async () => {
  mrBranch('again', 'again.txt', 'dev-again.txt');
  const o = {
    agent: script('answer-again', `f=$(cat | grep -o "[^ ]*replies.json" | head -1); [ -n "$f" ] || exit 0
echo правка > again.txt; git commit -qam правка; printf '[{"id":"aaa1","reply":"скриншоты в MR","resolve":false}]' > "$f"`),
    skill: ({ cwd, pass, report }) => {
      put(cwd, 'again.txt', 'от проверок\n');
      git(['commit', '-qam', 'от проверок'], cwd);
      writeFileSync(report, '## Скриншоты\n');
      pass();
      return 'готово';
    },
  };
  const first = await mrRun(threadsAction, 'again', { ...o, judge: (n) => { if (n === 2) throw Object.assign(new Error('usage limit reached'), { code: 'judge_rate_limited' }); return verdict; } });
  assert.equal(first.err.code, 'judge_rate_limited');
  const { err, seen } = await mrRun(threadsAction, 'again', { ...o, resumeOf: first.err.run });
  assert.ifError(err);
  assert.deepEqual(seen, ['judge', 'note !7: ## Скриншоты', 'reply aaa1: скриншоты в MR']);
});

test('комментарий в MR не ушёл: ответы в треды уходят, отчёт получает владелец', async () => {
  mrBranch('no-note', 'note.txt', 'dev-note.txt');
  const { err, seen, tg } = await mrRun(threadsAction, 'no-note', {
    agent: answer('note', 'готово'),
    g: { createNote: async () => { throw new Error('GitLab 502'); } },
    skill: ({ pass, report }) => { pass(); writeFileSync(report, `## Скриншоты\n${'x'.repeat(5000)}`); return 'готово'; },
  });
  assert.ifError(err);
  assert.ok(tg[0].length <= 4096, 'длиннее Telegram не примет');
  assert.deepEqual(seen, ['judge', 'review', 'reply aaa1: готово']);
  assert.match(tg[0], /!7[^]*GitLab 502[^]*## Скриншоты/);
});

test('кросс-ревью в живом MR знает границы работы, его ответ достаётся сессии проверок', async () => {
  mrBranch('cross', 'cross.txt', 'dev-cross.txt');
  let work;
  const { err } = await mrRun(threadsAction, 'cross', {
    agent: answer('cross', 'готово'), crossReview: true, cfg: { review: { minChangedLines: 1 } },
    runCrossReview: async (o) => { work = o.work; return { ok: true, output: 'за рамками: старый баг' }; },
    skill: ({ prompt, pass, report }) => {
      assert.match(readFileSync(prompt.match(/\S+cross-review\.txt/)[0], 'utf8'), /старый баг/);
      pass();
      writeFileSync(report, 'ок\n');
      return 'готово';
    },
  });
  assert.ifError(err);
  assert.match(work, /правки по тредам/);
});

test('починка CI и срочная правка в живом MR: отчёт уходит в MR после push, его сбой работу не роняет', async () => {
  const mr = { iid: 7, title: 't', web_url: 'https://gl/7', source_branch: 'b', target_branch: 'dev' };
  const run = { id: 'r', dir: path.join(root, 'report-run') };
  const ws = { dir: project, base: 'abc', git: ([cmd]) => (cmd === 'ls-remote' ? 'sha\tref' : '') };
  const urgent = { branch: 'b', target: 'dev', mr, post: { channel_id: 'c', root_id: 'p' } };
  for (const note of [async () => {}, async () => { throw new Error('502'); }]) {
    const calls = [];
    const g = { createNote: async (_r, iid, body) => { calls.push([iid, body]); await note(); }, getMR: async () => { throw new Error('дальше пайплайн'); } };
    const opts = { isPaused: () => false, cfg: { telegram: { chat_id: '1', bot_token: 't' } }, fetchImpl: async (_u, { body }) => { calls.push(JSON.parse(body).text); return { ok: true }; } };
    const x = { ctx: { g, repo: 'r/r', mm: () => ({ post: async () => { calls.push('чат'); } }) }, opts, target: mr, ws, run, report: '## Скриншоты', facts: { head_sha: 'sha', commits_ahead: 1, checks: 'нет' }, say: () => {} };
    await assert.rejects(ciFixAction.action.publish({ ...x, pre: { attempts: {}, failed: [] } }), /дальше пайплайн/);
    const told = calls.splice(0);
    assert.deepEqual(told[0], [7, '## Скриншоты']);
    await urgentFixAction.action.publish({ ...x, pre: urgent });
    assert.deepEqual(calls[0], [7, '## Скриншоты']);
    assert.equal(calls.at(-1), 'чат');
    assert.equal(told.length, calls.length - 1, 'о сбое комментария владелец узнаёт в обоих случаях');
  }

  const x = { target: mr, ws, run, facts: { commits_ahead: 1 } };
  for (const plan of [ciFixAction.action.gates({ ...x, pre: {} }), urgentFixAction.action.gates({ ...x, pre: urgent })]) {
    assert.equal(plan.report.path, path.join(run.dir, 'gates-report.md'));
    assert.ok(plan.work, 'чужой код ветки не чинят');
  }
  assert.equal(urgentFixAction.action.gates({ ...x, pre: { ...urgent, mr: null } }).work, undefined, 'в новой ветке весь код свой');
});

const crossOnly = { crossReview: true, cfg: { review: { minChangedLines: 1 } }, runCrossReview: async () => ({ ok: true, output: 'за рамками: старый баг' }), skill: () => assert.fail('сессия проверок') };

test('проверки зелёные сразу, сессии не было: ответ кросс-ревью получает владелец, а не MR', async () => {
  mrBranch('green-c', 'f.txt', 'f.txt');
  mark('green-c');
  const c = await mrRun(conflictAction, 'green-c', { ...crossOnly, agent: script('resolve-green', RESOLVE) });
  mrBranch('green-t', 'green.txt', 'dev-green.txt');
  mark('green-t');
  const t = await mrRun(threadsAction, 'green-t', { ...crossOnly, agent: answer('green', 'готово') });
  for (const { err, seen, tg } of [c, t]) {
    assert.ifError(err);
    assert.equal(tg.length, 1);
    assert.match(tg[0], /!7[^]*старый баг/);
    assert.ok(!seen.some((s) => s.startsWith('note')), 'коллегам сырой ответ не показываем');
  }
});

// Агент тредов, которому на доигрывании делать уже нечего.
const answerOnce = (name) => script(`once-${name}`, `f=$(cat | grep -o "[^ ]*replies.json" | head -1); [ -n "$f" ] || exit 0
echo правка > ${name}.txt; git commit -qam правка; printf '[{"id":"aaa1","reply":"скриншоты в MR","resolve":false}]' > "$f"`);
const limit = () => { throw Object.assign(new Error('лимит'), { code: 'agent_rate_limited' }); };

test('сессию проверок прервали: после доигрывания без отчёта в MR не пушим, владельцу об этом говорим', async () => {
  for (const [name, half] of [['cut-before', null], ['cut-after', 'половина']]) {
    mrBranch(name, `${name}.txt`, `dev-${name}.txt`);
    const agent = answerOnce(name);
    const first = await mrRun(threadsAction, name, { agent, skill: ({ pass, report }) => { if (half) writeFileSync(report, half); pass(); limit(); } });
    assert.equal(first.err.code, 'agent_rate_limited');
    const { err, seen } = await mrRun(threadsAction, name, { agent, resumeOf: first.err.run, skill: ({ report }) => { writeFileSync(report, 'целиком'); return 'готово'; } });
    assert.ifError(err);
    assert.deepEqual(seen, ['judge', 'review', 'note !7: целиком', 'reply aaa1: скриншоты в MR'], name);
  }

  mrBranch('cut-owner', 'f.txt', 'f.txt');
  const agent = script('resolve-once', `[ -f .git ] && grep -q обе f.txt || { ${RESOLVE}; }`);
  const first = await mrRun(conflictAction, 'cut-owner', { agent, skill: ({ pass }) => { pass(); limit(); } });
  const { err, seen, tg } = await mrRun(conflictAction, 'cut-owner', { agent, resumeOf: first.err.run, skill: () => assert.fail('из-за сообщения владельцу push не держим') });
  assert.ifError(err);
  assert.deepEqual(seen, ['judge']);
  assert.match(tg[0], /!7[^]*отчёта не оставили/);
});

test('конфликт: код поменялся после отчёта - вторую сессию ради него не зовём, владелец видит, про какой он коммит', async () => {
  mrBranch('opt', 'f.txt', 'f.txt');
  let about;
  const { err, seen, tg } = await mrRun(conflictAction, 'opt', {
    agent: script('resolve-opt', `if grep -q проверок f.txt; then echo ещё >> f.txt; git commit -qam доделка; else ${RESOLVE}; fi`),
    judge: (n) => (n === 2 ? { ...verdict, decision: 'revise' } : verdict),
    skill: ({ cwd, pass, report }) => {
      put(cwd, 'f.txt', 'обе, от проверок\n');
      git(['commit', '-qam', 'от проверок'], cwd);
      about = git(['rev-parse', 'HEAD'], cwd).slice(0, 8);
      writeFileSync(report, 'BCC без телефона');
      pass();
      return 'готово';
    },
  });
  assert.ifError(err);
  assert.deepEqual(seen, ['judge', 'review', 'judge', 'judge']);
  assert.match(tg[0], new RegExp(`${about}[^]*BCC без телефона`));
});

test('отчёт с локальными путями в MR не попадает и через fsh publish: его получает владелец', async () => {
  mrBranch('leak', 'leak.txt', 'dev-leak.txt');
  const first = await mrRun(threadsAction, 'leak', { agent: answer('leak', 'готово'), skill: ({ pass, report }) => { pass(); writeFileSync(report, `Дифф: ${homedir()}/x`); return 'готово'; } });
  assert.equal(first.err.code, 'gates_red');
  const [notes, tg] = [[], []];
  const { CLAUDECODE } = process.env;
  delete process.env.CLAUDECODE;
  try {
    await publishRun(first.err.run, {
      ctx: { repo: 'r/r', cfg: { telegram: { chat_id: '1', bot_token: 't' } }, g: { createNote: async (_r, _i, b) => { notes.push(b); }, replyDiscussion: async () => ({ id: 2 }) } },
      find: () => threadsAction, runsDir: path.join(root, 'runs'), notify: false,
      fetchImpl: async (_u, { body }) => { tg.push(JSON.parse(body).text); return { ok: true }; },
    });
  } finally {
    if (CLAUDECODE !== undefined) process.env.CLAUDECODE = CLAUDECODE;
  }
  assert.deepEqual(notes, []);
  assert.match(tg[0], /https:\/\/gl\/7[^]*Дифф: /);
});

test('срочная правка в живом MR: доигрывание не трогает одноимённую ветку владельца и пушит только работу рана', async () => {
  mrBranch('own', 'own.txt', 'dev-own.txt');
  mark('own');
  // Незапушенный коммит владельца в его локальной ветке задачи.
  const mine = path.join(root, 'own-wip');
  git(['fetch', '-q', 'origin'], project);
  git(['worktree', 'add', '-q', '-b', 'own', mine, 'origin/own'], project);
  git(['commit', '-q', '--allow-empty', '-m', 'не готово'], mine);
  const wip = git(['rev-parse', 'HEAD'], mine);
  git(['worktree', 'remove', '--force', mine], project);

  const mr = { iid: 7, title: 't', web_url: 'https://gl/7', source_branch: 'own', target_branch: 'dev', author: { username: 'me' } };
  const o = {
    agent: script('fix-own', 'cat > /dev/null; [ "$(git log -1 --format=%s)" = правка ] || { echo правка > own.txt; git commit -qam правка; }'),
    cfg: { branchPattern: 'own', targetBranch: 'dev' }, g: { listOpenMRs: async () => [mr] }, isPaused: () => false,
    runCrossReview: async () => ({ ok: false, skipped: 'нет opencode' }), skill: () => assert.fail('сессия проверок'),
  };
  const first = await mrRun(urgentFixAction, 'own', { ...o, post: { id: 'post12345', channel_id: 'c', message: 'упало' }, intent: { taskKey: 'FIT-9' }, judge: () => { throw Object.assign(new Error('usage limit reached'), { code: 'judge_rate_limited' }); } });
  assert.equal(first.err.code, 'judge_rate_limited');
  const { err } = await mrRun(urgentFixAction, 'own', { ...o, resumeOf: first.err.run });
  assert.ifError(err);
  assert.equal(git(['log', '-1', '--format=%s', 'own'], path.join(root, 'origin.git')), 'правка');
  assert.equal(git(['rev-parse', 'refs/heads/own'], project), wip, 'ветка владельца цела и после уборки worktree');
});

test('в meta рана ветка всегда от worktree: по ней его убирают, чужую так можно удалить', async () => {
  const run = autoRun([], { gates: undefined, noJudge: true }, 'echo', { branch: 'feature/FIT-1' });
  await run.result;
  assert.match(JSON.parse(readFileSync(path.join(root, 'runs', run.id, 'meta.json'), 'utf8')).branch, /^fs-harness\//);
});
