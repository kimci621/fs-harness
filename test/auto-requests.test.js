import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { handleMention, mrRefs, sanitizeIntent } from '../src/mentions.js';
import { projectByRepo } from '../src/config.js';
import { autoJobs, findJob, putJob } from '../src/auto-queue.js';
import { forgetBeads } from '../src/beads.js';
import { createRunner } from '../src/auto-runner.js';
import { answerAsk, listAsks } from '../src/asks.js';
import { countFindings, draftJob, issueJob, reviewJob, splitSources } from '../src/auto-chat.js';
import { jsonFrom, runSkill } from '../src/skill-run.js';
import { pause, resume } from '../src/pause.js';

// Просьбы из чата, которые уходят в очередь: ревью чужого MR и новая задача.
const tmp = async (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-req-'));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const URL1 = 'https://gl.example/team/front/-/merge_requests/11';
const URL2 = 'https://gl.example/team/back/-/merge_requests/22';
const cfg = { activeProject: 'front', repo: 'team/front', projects: { front: { repo: 'team/front' }, back: { repo: 'team/back' } }, mentions: { onVacationUntil: '2026-12-27', fallbackContact: '@bob' } };
const ME = { id: 'me', username: 'amir' };
const intent = (over) => sanitizeIntent({ kind: 'review', ...over });

test('ссылки на MR берутся из текста: обе формы, без повторов', () => {
  assert.deepEqual(mrRefs(`фронт ${URL1}/diffs#note_5, бэк (${URL2}) и ${URL1}, ещё !33`), [
    { repo: 'team/front', iid: 11 }, { repo: 'team/back', iid: 22 }, { repo: null, iid: 33 },
  ]);
  assert.deepEqual(mrRefs('ура!!! 100!5 готово'), []);
  assert.equal(projectByRepo(cfg, 'team/back'), 'back');
  assert.equal(projectByRepo(cfg, null), 'front');
  assert.equal(projectByRepo(cfg, 'team/else'), '');
});

function mention(over = {}, deps = {}) {
  const calls = { posted: [], reacted: [], put: [] };
  const mm = {
    post: async (_, text, o) => { calls.posted.push([text, o.rootId]); },
    react: async (_, id) => { calls.reacted.push(id); },
    getPost: async () => ({ message: `посмотри ${URL2}` }),
  };
  const post = { id: 'p1', channel_id: 'c1', user_id: 'ann', root_id: '', message: '@amir глянь', ...over };
  const run = (i) => handleMention(post, i, { cfg, mm, me: ME, allowed: new Set(['ann']), putWork: (j) => calls.put.push(j), stateRoot: '/nonexistent', ...deps });
  return { calls, run };
}

test('просьба о ревью: дело на каждый MR, ссылка из начала треда, без ссылки - вопрос', async () => {
  const two = mention({ message: `глянь ${URL1} ${URL2}` });
  assert.deepEqual(await two.run(intent()), { action: 'review', replied: false });
  assert.deepEqual(two.calls.put.map((j) => [j.key, j.project, j.lane]), [['review:front!11', 'front', 'long'], ['review:back!22', 'back', 'long']]);
  assert.deepEqual(two.calls.reacted, ['p1']);
  assert.deepEqual(two.calls.posted, []);

  const again = mention({ root_id: 'r1', message: 'поправил, глянь ещё раз' });
  await again.run(intent());
  assert.deepEqual(again.calls.put.map((j) => [j.key, j.chat.root]), [['review:back!22', 'r1']]);

  const none = mention();
  assert.equal((await none.run(intent())).action, 'review-unclear');
  assert.match(none.calls.posted[0][0], /кинь ссылку/);

  // День внутри отпуска: после него об этом узнаёт владелец, а не чат.
  const alien = mention({ message: 'глянь https://gl.example/x/y/-/merge_requests/1' }, { now: () => new Date(2026, 11, 26, 12).getTime() });
  await alien.run(intent());
  assert.deepEqual(alien.calls.put, []);
  assert.match(alien.calls.posted[0][0], /x\/y!1/);
});

test('без очереди просьбы остаются человеку, новая задача - только от своих и не под стоп-файлом', async () => tmp(async (root) => {
  const manual = mention({ message: `глянь ${URL1}` }, { putWork: null });
  assert.equal((await manual.run(intent())).action, 'fyi');

  const mine = mention({ message: 'сделай кнопку' }, { stateRoot: root });
  assert.equal((await mine.run(intent({ kind: 'task' }))).action, 'task');
  assert.deepEqual(mine.calls.put.map((j) => [j.key, j.kind]), [['issue:p1', 'issue']]);
  const known = mention({ message: 'возьми FD-7' }, { stateRoot: root, jira: () => { throw new Error('статус не нужен'); } });
  await known.run(intent({ kind: 'task', taskKey: 'FD-7' }));
  assert.deepEqual(known.calls.put.map((j) => [j.key, j.issue]), [['task:FD-7', 'FD-7']]);

  const alien = mention({ user_id: 'eve' }, { stateRoot: root });
  assert.equal((await alien.run(intent({ kind: 'task' }))).action, 'declined');
  pause(root);
  assert.equal((await mine.run(intent({ kind: 'task' }))).action, 'paused');
  assert.equal(mine.calls.put.length, 1);
}));

const chat = { channel: 'c1', root: 'r1', post: 'p1', text: 'сделай' };
function bench(root, handler, { mr = {}, mmPost } = {}) {
  const said = [];
  const posted = [];
  let clock = 1000;
  const mm = {
    post: async (_, text, o) => { mmPost?.(); posted.push([text, o.rootId]); },
    teams: async () => [{ id: 't', name: 'team' }], channel: async () => ({ team_id: 't' }),
    thread: async () => ({ order: ['b', 'a'], posts: { a: { message: 'первое', create_at: 1 }, b: { message: 'второе', create_at: 2 } } }),
  };
  const ctx = {
    cfg: { mattermost: { baseUrl: 'https://mm.example' } }, repo: 'team/front', mm: () => mm,
    g: { me: async () => ME, getMR: async () => ({ iid: 11, title: 'Кнопка', state: 'opened', web_url: URL1, author: { username: 'ann' }, ...mr }) },
  };
  const projectDir = path.join(root, 'project');
  mkdirSync(projectDir, { recursive: true });
  const runner = createRunner({
    stateRoot: root, env: {}, log: () => {}, signal: new AbortController().signal, now: () => clock, retryMs: 5,
    loadCfg: () => ({ repo: 'team/front', projectDir, jira: { projectKey: 'FIT' }, auto: { issue: { bug: 'Bug', task: 'Task', component: 'Frontend', set: ['Нужен контент=Нет'] } } }),
    makeCtx: () => ctx, say: async (_, text, buttons) => { said.push(text); return { message_id: said.length, chat: { id: 1 } }; },
    handlers: { review: handler, issue: handler, draft: handler },
  });
  const go = async (ms = 0) => { clock += ms; runner.kick('long'); runner.kick('chat'); await runner.idle(); };
  return { said, posted, projectDir, go, runner, clock: () => clock };
}

const FOUND = [{ file: 'a.vue', line: 4, severity: 'BLOCKER', body: 'Падает', sources: ['opus'] }, { file: 'b.vue', line: 9, severity: 'nit', body: 'Имя' }];
const review = { key: 'review:front!11', kind: 'review', lane: 'long', project: 'front', iid: 11, title: 'Ревью !11', chat };

test('ревью: до «да» владельца в MR и чат ничего не уходит, сбой чата не публикует второй раз', async () => tmp(async (root) => {
  const calls = { skill: 0, exec: [] };
  let broken = true;
  const b = bench(root, (job, api) => reviewJob(job, api, {
    skill: async ({ prompt }) => {
      calls.skill += 1;
      assert.match(prompt, /--no-post/);
      const dir = /Папка прогона: (\S+)\. /.exec(prompt)[1];
      writeFileSync(path.join(dir, 'findings.json'), JSON.stringify(FOUND));
      writeFileSync(path.join(dir, 'summary.md'), 'Итог');
    },
    exec: async (bin, args) => { calls.exec.push(args); },
  }), { mmPost: () => { if (broken) throw new Error('чат лежит'); } });
  writeFileSync(path.join(b.projectDir, 'mr_review.py'), '');
  putJob(root, review, { now: 1000 });

  await b.go();
  assert.equal(calls.skill, 1);
  assert.deepEqual([calls.exec.length, b.posted.length], [0, 0]);
  assert.match(b.said[0], /1 блокер, 1 мелочь/);
  assert.match(b.said[0], /BLOCKER a\.vue:4\nПадает/);

  answerAsk(root, listAsks(root)[0].id, { option: 0 }, { now: b.clock() });
  await b.go(25 * 3600_000 - 1);
  assert.equal(calls.exec.length, 1);
  assert.equal(calls.exec[0][calls.exec[0].indexOf('--mr') + 1], '11');
  assert.equal(findJob(root, review.key, { now: b.clock() }).status, 'wait');
  broken = false;
  await b.go(3600_000);
  assert.deepEqual([calls.skill, calls.exec.length], [1, 1]);
  assert.deepEqual(b.posted, [[`Посмотрел, написал в MR: 1 блокер, 1 мелочь.\n${URL1}`, 'r1']]);
  assert.equal(findJob(root, review.key, { now: b.clock() }).status, 'done');

  // «Глянь ещё раз» - ревью заново, а не старые находки.
  putJob(root, review, { now: b.clock() });
  await b.go();
  assert.equal(calls.skill, 2);
}));

test('ревью: отказ владельца, свой MR и влитый MR ничего не публикуют', async () => tmp(async (root) => {
  const never = { skill: async () => assert.fail('ревью не нужно'), exec: async () => assert.fail('публикации быть не должно') };
  const own = bench(root, (job, api) => reviewJob(job, api, never), { mr: { author: ME } });
  putJob(root, review, { now: 1000 });
  await own.go();
  assert.match(own.said[0], /твой же MR.*mm\.example\/team\/pl\/p1/);
  assert.deepEqual(own.posted, []);

  const merged = bench(root, (job, api) => reviewJob(job, api, never), { mr: { state: 'merged' } });
  putJob(root, review, { now: 1000 });
  await merged.go();
  assert.match(merged.posted[0][0], /уже влит/);

  // Проект без mr_review.py ревьюит сам fsh, в MR из него ничего не пишет.
  let opts = null;
  const refused = bench(root, (job, api) => reviewJob(job, api, { ...never, run: async (_, __, ___, o) => { opts = o; return { judge: { summary: 'ок', findings: FOUND } }; } }));
  putJob(root, review, { now: 1000 });
  await refused.go();
  assert.ok(!opts.post);
  answerAsk(root, listAsks(root).find((a) => a.status === 'open').id, { option: 1 }, { now: 1000 });
  await refused.go(25 * 3600_000);
  assert.match(refused.said.at(-1), /не отправил/);
  assert.deepEqual(refused.posted, []);
}));

test('ревью без списка находок - сбой, а не «замечаний нет»', async () => tmp(async (root) => {
  const b = bench(root, (job, api) => reviewJob(job, api, { run: async () => ({ judge: { skipped: true } }) }));
  putJob(root, review, { now: 1000 });
  await b.go();
  assert.equal(findJob(root, review.key, { now: 1000 }).error.code, 'review_empty');
  assert.equal(countFindings([]), 'замечаний нет');
}));

test('задача из чата: заводится один раз, ссылка в тред, поля из конфига', async () => tmp(async (root) => {
  const made = [];
  let broken = true;
  const b = bench(root, (job, api) => issueJob(job, api, {
    agent: async ({ prompt }) => {
      assert.match(prompt, /первое[\s\S]*второе/);
      return { response: 'Вот:\n```json\n{"type":"task","summary":"Кнопка","description":"Сделать {кнопку}"}\n```' };
    },
    jira: async (_, args, o) => { made.push([args, o.set, o.component, readFileSync(o.file, 'utf8')]); return { key: 'FIT-1', url: 'https://jira/FIT-1' }; },
  }), { mmPost: () => { if (broken) throw new Error('чат лежит'); } });
  putJob(root, { key: 'issue:p1', kind: 'issue', lane: 'chat', project: 'front', title: 'Задача', chat }, { now: 1000 });
  await b.go();
  broken = false;
  await b.go(3600_000);
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].slice(0, 3), [['create', 'FIT', 'Task', 'Кнопка'], ['Нужен контент=Нет'], 'Frontend']);
  assert.match(made[0][3], /Сделать \{кнопку\}\n\nОткуда: https:\/\/mm\.example\/team\/pl\/p1/);
  assert.match(b.posted[0][0], /Кнопка\nhttps:\/\/jira\/FIT-1/);
}));

test('задача из чата: ответ Jira потерялся - повтор находит созданную, а не заводит вторую', async () => tmp(async (root) => {
  const made = [];
  const asked = [];
  const b = bench(root, (job, api) => issueJob(job, { ...api, ctx: { ...api.ctx, jira: () => ({ searchJql: async (q) => {
    asked.push(q.jql);
    // Jira v3 отдаёт описание деревом, а не строкой.
    return { issues: [
      { key: 'FIT-8', fields: { summary: 'Чужая', description: null } },
      { key: 'FIT-9', fields: { summary: 'Кнопка', description: { type: 'doc', content: [{ text: 'https://mm.example/team/pl/p1' }] } } },
    ] };
  } }) } }, {
    agent: async () => ({ response: '{"type":"task","summary":"Кнопка","description":"Сделать"}' }),
    jira: async (_, args) => { made.push(args); throw new Error('socket hang up'); },
  }));
  putJob(root, { key: 'issue:p1', kind: 'issue', lane: 'chat', project: 'front', title: 'Задача', chat }, { now: 1000 });
  await b.go();
  assert.deepEqual([made.length, asked.length], [1, 0]);
  await b.go(3600_000);
  assert.equal(made.length, 1);
  assert.match(asked[0], /project = "?FIT"? AND reporter = currentUser\(\)/);
  assert.equal(findJob(root, 'issue:p1', { now: b.clock() }).result.issue, 'FIT-9');
  assert.match(b.posted[0][0], /Кнопка\n\/browse\/FIT-9/);
}));

test('ответ в чат: с источниками уходит сразу, без них ждёт владельца', async () => {
  const sure = '[SOURCES]\nуверенность: высокая\n- кнопка скрыта - a.vue:4\n[/SOURCES]';
  assert.deepEqual(splitSources(`Ответ\n\n${sure}`), { text: 'Ответ', sources: ['- кнопка скрыта - a.vue:4'], sure: true });
  assert.equal(splitSources('Ответ\n[SOURCES]\nуверенность: высокая\n[/SOURCES]').sure, false, 'источников нет');
  assert.equal(splitSources(sure.replace('высокая', 'низкая')).sure, false);
  assert.equal(splitSources(sure.replace('высокая', 'высокая | низкая')).sure, false, 'агент вернул образец');
  assert.deepEqual(splitSources('Ответ\n[SOURCES]\nуверенность: высокая'), { text: 'Ответ', sources: [], sure: false });

  const ask = async (response, deps) => {
    const m = mention({ message: 'почему кнопки нет?' }, { projectDir: tmpdir(), agent: async ({ prompt }) => { m.prompt = prompt; return { response }; }, ...deps });
    m.res = await m.run(intent({ kind: 'question' }));
    return m;
  };
  const good = await ask(`Скрыта\n${sure}`);
  assert.match(good.prompt, /\[SOURCES\]/);
  assert.deepEqual([good.res.action, good.calls.posted], ['question', [['Скрыта', 'p1']]]);
  const weak = await ask('Наверное, скрыта');
  assert.deepEqual([weak.res.action, weak.calls.posted, weak.calls.reacted], ['question-draft', [], ['p1']]);
  assert.deepEqual(weak.calls.put.map((j) => [j.key, j.draft]), [['draft:p1', 'Наверное, скрыта']]);
  // Человек за машиной: всё как раньше.
  const manual = await ask('Наверное, скрыта', { putWork: null });
  assert.ok(!manual.prompt.includes('[SOURCES]'));
  assert.deepEqual(manual.calls.posted, [['Наверное, скрыта', 'p1']]);
});

test('черновик ответа: кнопка, свой текст и отказ', async () => tmp(async (root) => {
  const b = bench(root, draftJob);
  const go = async (n, reply) => {
    putJob(root, { key: `draft:${n}`, kind: 'draft', lane: 'chat', project: 'front', title: 'Ответ', draft: 'Черновик', sources: [], chat }, { now: 1000 });
    await b.go();
    answerAsk(root, listAsks(root).find((a) => a.status === 'open').id, reply, { now: 1000 });
    putJob(root, { ...findJob(root, `draft:${n}`, { now: 1000 }) }, { now: 1000 });
    await b.go();
  };
  await go(1, { option: 0 });
  await go(2, { text: 'Сам отвечу: да' });
  await go(3, { option: 1 });
  assert.deepEqual(b.posted, [['Черновик', 'r1'], ['Сам отвечу: да', 'r1']]);
  assert.match(b.said.at(-1), /тред ждёт тебя/);
}));

test('стоп-файл держит очередь, снятие отпускает', async () => tmp(async (root) => {
  let ran = 0;
  const b = bench(root, async () => { ran += 1; });
  putJob(root, review, { now: 1000 });
  pause(root);
  await b.go();
  assert.equal(ran, 0);
  assert.equal(autoJobs(root, { now: 1000 }).length, 1);
  resume(root);
  await b.go();
  assert.equal(ran, 1);
}));

const fake = (lines, { ok = true, code = 0 } = {}) => () => ({
  events: { on: (fn) => lines.forEach((text) => fn({ t: 'log', stream: 'stdout', text })) },
  result: Promise.resolve({ ok, code }),
});

test('скилл через claude -p: ответ, лимит и сбой различаются', async () => {
  const run = (o, res) => runSkill({ prompt: 'x', cwd: '/', timeoutMs: 1000, spawnImpl: fake([JSON.stringify(o)], res) });
  assert.equal(await run({ result: 'готово' }), 'готово');
  await assert.rejects(run({ is_error: true, result: "You've hit your limit · resets 9am (Europe/Moscow)" }, { ok: false, code: 1 }), (e) => e.code === 'agent_rate_limited');
  await assert.rejects(run({ is_error: true, result: 'сломалось' }, { ok: false, code: 1 }), (e) => e.code === 'agent_failed');
  await assert.rejects(runSkill({ prompt: 'x', cwd: '/', timeoutMs: 1000, spawnImpl: fake(['не json'], { ok: false, code: 2 }) }), /кодом 2/);
  assert.throws(() => jsonFrom('нет объекта'), (e) => e.code === 'agent_failed');
});

test('ревью: начатую публикацию остановка дела не рвёт, а не начатую не даёт начать', async () => tmp(async (root) => {
  // Публикация пишет тред за тредом: оборвать её посередине значит повторить уже написанное.
  const poster = path.join(root, 'poster.mjs');
  writeFileSync(poster, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2] + '-begin', ''); setTimeout(() => writeFileSync(process.argv[2] + '-end', ''), 300);");
  const ac = new AbortController();
  const at = path.join(root, 'post');
  const ctx = {
    cfg: { mattermost: { baseUrl: 'https://mm.example' } }, repo: 'team/front', mm: () => ({ post: async () => {} }),
    g: { me: async () => ME, getMR: async () => ({ iid: 11, title: 'Кнопка', state: 'opened', web_url: URL1, author: { username: 'ann' } }) },
  };
  putJob(root, review, { now: 1000 });
  const job = findJob(root, review.key, { now: 1000 });
  let ran = 0;
  const go = () => reviewJob(job, { cfg: { projectDir: root }, ctx, signal: ac.signal, stateRoot: root, ask: async () => ({ answer: 'Отправить' }) }, {
    run: async () => ({ judge: { summary: 'ок', findings: FOUND } }),
    exec: async (bin, args, opts) => {
      ran += 1;
      const work = promisify(execFile)(process.execPath, [poster, at], opts);
      while (!existsSync(`${at}-begin`)) await new Promise((r) => setTimeout(r, 10));
      ac.abort(new Error('MR влит'));
      await work;
    },
  });
  await go();
  assert.equal(existsSync(`${at}-end`), true);
  assert.equal(findJob(root, review.key, { now: 1000 }).posted, job.rev);
  await assert.rejects(go(), /MR влит/);
  assert.equal(ran, 1);
}));

// База дел пропадает на время: ms - через сколько вернётся сама, без него возвращает тест.
function outage(root, ms) {
  const store = path.join(root, 'beads', '.beads');
  const back = () => { renameSync(`${store}-off`, store); forgetBeads(); };
  renameSync(store, `${store}-off`);
  forgetBeads();
  if (ms) setTimeout(back, ms);
  return back;
}

test('база моргнула сразу после публикации ревью: второй раз в MR не пишем', async () => tmp(async (root) => {
  let published = 0;
  const b = bench(root, (job, api) => reviewJob(job, { ...api, ask: async () => ({ answer: 'Отправить' }) }, {
    run: async () => ({ judge: { summary: 'ок', findings: FOUND } }),
    exec: async () => { published += 1; outage(root, 30); },
  }));
  putJob(root, review, { now: 1000 });
  await b.go();
  await b.go(3600_000);
  assert.deepEqual([published, b.posted.length, findJob(root, review.key, { now: b.clock() }).status], [1, 1, 'done']);
}));

test('база моргнула сразу после создания задачи: вторую не заводим', async () => tmp(async (root) => {
  let made = 0;
  const b = bench(root, (job, api) => issueJob(job, api, {
    agent: async () => ({ response: '{"type":"task","summary":"Кнопка","description":"Сделать"}' }),
    jira: async () => { made += 1; outage(root, 30); return { key: `FIT-${made}`, url: `https://jira/FIT-${made}` }; },
  }));
  putJob(root, { key: 'issue:p1', kind: 'issue', lane: 'chat', project: 'front', title: 'Задача', chat }, { now: 1000 });
  await b.go();
  await b.go(3600_000);
  assert.deepEqual([made, b.posted.length, findJob(root, 'issue:p1', { now: b.clock() }).result.issue], [1, 1, 'FIT-1']);
}));

test('ответ Jira потерялся, и сбой записать не удалось: созданную задачу всё равно ищем', async () => tmp(async (root) => {
  let made = 0;
  let back;
  const b = bench(root, (job, api) => issueJob(job, { ...api, ctx: { ...api.ctx, jira: () => ({
    searchJql: async () => ({ issues: [{ key: 'FIT-9', fields: { summary: 'Кнопка', description: { text: 'https://mm.example/team/pl/p1' } } }] }),
  }) } }, {
    agent: async () => ({ response: '{"type":"task","summary":"Кнопка","description":"Сделать"}' }),
    jira: async () => { made += 1; back = outage(root); throw new Error('socket hang up'); },
  }));
  putJob(root, { key: 'issue:p1', kind: 'issue', lane: 'chat', project: 'front', title: 'Задача', chat }, { now: 1000 });
  await b.go();
  back();
  await b.runner.sweep();
  await b.go();
  assert.deepEqual([made, findJob(root, 'issue:p1', { now: b.clock() }).result?.issue], [1, 'FIT-9']);
}));
