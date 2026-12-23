import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixJob, pickTasks, taskJob } from '../src/auto-task.js';
import { createRunner } from '../src/auto-runner.js';
import { cmdMentions } from '../src/commands/mentions.js';
import { saveState } from '../src/mentions.js';
import { autoJobs, findJob, finishJob, patchJob, putJob } from '../src/auto-queue.js';
import { answerAsk, askOwner, listAsks } from '../src/asks.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';
import { CliError } from '../src/errors.js';

// Новая задача: приём с вопросами владельцу → код → зелёный CI → сдача. 2026-12-22 - вторник.
const NOON = new Date(2026, 11, 22, 12).getTime();
const cfg = {
  activeProject: 'front', repo: 'team/front', projectDir: '/нет', targetBranch: 'dev', branchPattern: 'feature/{key}',
  jira: { baseUrl: 'https://j', projectKey: 'FIT' }, taskFlow: { startStatus: 'В работе' }, auto: { tasks: 'status = "К выполнению"', tasksPerDay: 2, issue: { bug: 'Bug', task: 'Task', component: '', set: [] } },
};
const READY = { iid: 9, state: 'opened', web_url: 'https://gl/9', head_pipeline: { status: 'success' }, merge_status: 'can_be_merged' };

// Мир вокруг задачи в памяти: что пришло от скилла и GitLab, задаёт тест, что сделано - видно в log.
async function world(fn, over = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-task-'));
  const passport = path.join(root, 'FIT-1.md');
  writeFileSync(passport, '---\nstatus: dev\n---\n');
  // Скилл отдаёт паспорт той задачи, которую принимал.
  const taken = (res, prompt) => {
    const file = path.join(root, `${/FIT-\d+/.exec(prompt)[0]}.md`);
    if (res.passport !== passport || file === passport) return res;
    writeFileSync(file, readFileSync(passport));
    return { ...res, passport: file };
  };
  const w = {
    root, passport, log: [], now: NOON, intakes: [{ ready: true, passport }], open: [], branches: [], mr: { ...READY }, prompts: [],
    issue: {
      key: 'FIT-1', names: { c1: 'Контент', c2: 'QA' },
      fields: { summary: 'Кнопка', status: { name: 'К выполнению', statusCategory: { key: 'new' } }, assignee: { accountId: 'me' }, c1: null, c2: 'от автора' },
    },
    build: () => ({ run: 'r1', mr: { iid: 9 }, fields: { Контент: 'нет', QA: 'моё' } }),
    submit: () => ({}),
    ...over,
  };
  const ctx = {
    cfg, repo: 'team/front',
    g: {
      listOpenMRs: async () => w.open, getMR: async () => w.mr, me: async () => ({ username: 'amir' }),
      api: async () => w.branches.map((name) => ({ name })),
    },
    jira: () => ({
      issue: async (key) => (key === 'FIT-1' ? w.issue : { ...w.issue, key, fields: { ...w.issue.fields, status: { name: 'Бэклог', statusCategory: { key: 'new' } } } }), myself: async () => ({ accountId: 'me' }),
      transitions: async () => ({ transitions: [{ id: 5, name: 'В работу', to: { name: 'В работе' } }] }),
      transition: async (key, id) => { w.log.push(`jira:${id}`); },
    }),
    mm: () => ({ thread: async () => ({ order: ['p'], posts: { p: { message: 'оплата не жмётся', create_at: 1 } } }), post: async (channel, text) => {
      if (w.chatDown) { w.chatDown = false; throw new Error('чат: 502'); }
      w.log.push(`чат:${text}`);
    } }),
  };
  w.put = (more = {}) => putJob(root, { key: 'task:FIT-1', kind: 'task', lane: 'long', issue: 'FIT-1', title: 'FIT-1', ...more }, { now: w.now });
  w.job = () => findJob(root, 'task:FIT-1', { now: w.now });
  w.step = (handler = taskJob) => handler(w.job(), {
    cfg, ctx, stateRoot: root, now: () => w.now, signal: new AbortController().signal,
    ask: (q) => askOwner(root, { ...q, key: `task#${q.key}` }, async () => ({ message_id: 1, chat: { id: 1 } }), { now: w.now }),
  }, {
    skill: async ({ prompt }) => { w.log.push('приём'); w.prompts.push(prompt); return JSON.stringify(taken(w.intakes.shift(), prompt)); },
    run: async (action, c, args, opts) => { w.action = action.name; w.log.push(opts.resumeOf ? `дальше:${opts.resumeOf}:${opts.agent}` : `код:${args[0]}→${opts.target}`); w.opts = opts; return w.build(opts); },
    agent: async () => ({ response: '{"type":"task","summary":"Не жмётся оплата","description":"Чинить"}' }),
    jira: async (c, args, o) => {
      w.log.push(args.join(' '));
      if (args[0] === 'create') w.description = readFileSync(o.file, 'utf8');
      return { key: 'FIT-9', url: 'https://j/browse/FIT-9' };
    },
    task: async (c, args) => { w.log.push(args.join(' ')); return w.submit(); },
    agentOf: () => 'opencode',
  });
  try {
    await fn(w);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('задача целиком: приём, статус, код, пустые поля, сдача и ответ в чат', () => world(async (w) => {
  w.put({ chat: { channel: 'c', root: 'r', post: 'p', text: 'сделай' } });
  const res = await w.step();
  assert.deepEqual(w.log, ['приём', 'jira:5', 'код:FIT-1→dev', 'field FIT-1 Контент нет', 'submit FIT-1', 'чат:Сделал, MR в ревью: https://gl/9']);
  assert.equal(w.opts.gates, true, 'проверки владельца включены');
  assert.equal(w.opts.passport, w.passport);
  assert.match(res.text, /отправил в ревью: https:\/\/gl\/9/);
  assert.equal(res.result.task, 'submitted');
}));

test('чат не ответил после сдачи: повтор только досылает ответ, что бы ни стало с MR и задачей', () => world(async (w) => {
  w.put({ chat: { channel: 'c', root: 'r', post: 'p', text: 'сделай' } });
  w.chatDown = true;
  await assert.rejects(w.step(), /502/);
  // Пока чат молчал, задачу забрал тестировщик, а MR влили.
  w.issue.fields.assignee = { accountId: 'qa' };
  w.mr = { ...READY, state: 'merged' };
  const res = await w.step();
  assert.equal(res.result.task, 'submitted');
  assert.match(res.text, /отправил в ревью: https:\/\/gl\/9/);
  assert.deepEqual(w.log.slice(-2), ['submit FIT-1', 'чат:Сделал, MR в ревью: https://gl/9']);
  // Попросили ещё раз уже после этого - это новая работа.
  finishJob(w.root, w.job(), { now: w.now });
  w.issue.fields.assignee = { accountId: 'me' };
  w.intakes.push({ ready: true, passport: w.passport });
  w.mr = { ...READY };
  w.put();
  await w.step();
  assert.equal(w.log.filter((l) => l === 'приём').length, 2);
}));

test('чат не ответил после отказа: код второй раз не пишем, причина та же', () => world(async (w) => {
  w.put({ chat: { channel: 'c', root: 'r', post: 'p', text: 'сделай' } });
  w.build = () => { throw new CliError('судья не пропустил', 1, 'judge_rejected'); };
  w.chatDown = true;
  await assert.rejects(w.step(), /502/);
  const res = await w.step();
  assert.match(res.text, /судья не пропустил/);
  assert.equal(res.result.task, 'human');
  assert.deepEqual(w.log, ['приём', 'jira:5', 'код:FIT-1→dev', 'чат:Не смог разобраться с этим сам.']);
}));

test('приём с вопросом: ждём владельца, ответ уходит во второй заход', () => world(async (w) => {
  w.intakes.unshift({ ready: false, questions: [{ text: 'Где кнопка?', options: ['Слева', 'Справа'], default: null }] });
  w.put();
  await assert.rejects(w.step(), (e) => e.code === 'waiting_owner' && e.postpone && e.retry_after > 13 * 86_400);
  assert.deepEqual(w.log, ['приём'], 'кода до ответа нет');
  answerAsk(w.root, listAsks(w.root)[0].id, { option: 1 }, { now: w.now });
  await w.step();
  assert.match(w.prompts[1], /Где кнопка\?\s+Ответ: Справа/);
  assert.ok(w.log.includes('submit FIT-1'));
}));

test('приём не вышел: задачу не начинаем и говорим почему', async () => {
  const refuse = (over) => world(async (w) => {
    w.put();
    const res = await w.step();
    assert.equal(res.result.task, 'human');
    assert.ok(!w.log.some((l) => /^код|^jira/.test(l)), w.log.join());
    refuse.text = res.text;
  }, over);
  await refuse({ intakes: [{ ready: false, why: 'нет макета', questions: [] }] });
  assert.match(refuse.text, /нет макета/);
  await refuse({ branches: ['feature/FIT-1'] });
  assert.match(refuse.text, /уже есть в origin/);
  await refuse({ open: [{ iid: 3, web_url: 'https://gl/3' }] });
  assert.match(refuse.text, /https:\/\/gl\/3/);
});

test('вопросы не кончаются - после третьего захода отдаём задачу владельцу', () => world(async (w) => {
  w.intakes = Array.from({ length: 5 }, (_, i) => ({ ready: false, questions: [{ text: `Вопрос ${i}?`, options: ['да', 'нет'], default: null }] }));
  w.put();
  for (let i = 0; i < 3; i++) {
    await assert.rejects(w.step(), { code: 'waiting_owner' });
    answerAsk(w.root, listAsks(w.root).find((a) => a.text.includes(`Вопрос ${i}?`)).id, { option: 0 }, { now: w.now });
  }
  assert.match((await w.step()).text, /вопросы не кончились/);
  assert.deepEqual(w.log, ['приём', 'приём', 'приём']);
}));

test('чужая задача и задача дальше «В работе» не берётся, похожая ветка не мешает', async () => {
  await world(async (w) => {
    w.issue.fields.assignee = { accountId: 'другой' };
    w.put();
    assert.match((await w.step()).text, /не на тебя/);
  });
  await world(async (w) => {
    w.issue.fields.status = { name: 'В ревью', statusCategory: { key: 'indeterminate' } };
    w.put();
    assert.match((await w.step()).text, /В ревью/);
  });
  await world(async (w) => {
    w.branches = ['feature/FIT-12'];
    w.put();
    assert.equal((await w.step()).result.task, 'submitted');
  });
});

test('приём закрыт только на словах - это сбой, а не разрешение писать код', () => world(async (w) => {
  writeFileSync(w.passport, '---\nstatus: intake\n---\n');
  w.put();
  await assert.rejects(w.step(), { code: 'intake_empty' });
  assert.deepEqual(w.log, ['приём']);
}));

test('лимит посреди работы: ран продолжается, приём и статус не повторяются', () => world(async (w) => {
  const done = w.build;
  w.build = () => { throw Object.assign(new CliError('лимит', 1, 'agent_rate_limited'), { run: 'r7' }); };
  w.put();
  await assert.rejects(w.step(), { code: 'agent_rate_limited' });
  w.build = done;
  await w.step();
  assert.deepEqual(w.log.slice(0, 5), ['приём', 'jira:5', 'код:FIT-1→dev', 'дальше:r7:opencode', 'field FIT-1 Контент нет']);
}));

test('ран для продолжения убрали - начинаем код заново; судья отказал - зовём человека', async () => {
  await world(async (w) => {
    const done = w.build;
    w.build = () => { throw Object.assign(new CliError('лимит', 1, 'agent_rate_limited'), { run: 'r7' }); };
    w.put();
    await assert.rejects(w.step());
    w.build = (opts) => { if (opts.resumeOf) throw new CliError('нет', 1, 'run_not_resumable'); return done(); };
    await w.step();
    assert.deepEqual(w.log.filter((l) => /^код|^дальше/.test(l)), ['код:FIT-1→dev', 'дальше:r7:opencode', 'код:FIT-1→dev']);
  });
  await world(async (w) => {
    w.build = () => { throw Object.assign(new CliError('не то', 1, 'judge_rejected'), { run: 'r7' }); };
    w.put();
    const res = await w.step();
    assert.match(res.text, /не то/);
    assert.equal(res.result.task, 'human');
  });
});

test('ждём зелёный CI и рабочее время; за сутки не позеленел - зовём человека', () => world(async (w) => {
  w.mr = { ...READY, head_pipeline: { status: 'running' } };
  w.put();
  await assert.rejects(w.step(), (e) => e.postpone && e.retry_after === 300 && /running/.test(e.message));
  // Повторная просьба из чата не начинает задачу заново.
  w.put({ asked: true });
  w.open = [{ iid: 9, web_url: 'https://gl/9' }];
  w.mr = { ...READY };
  w.now = new Date(2026, 11, 22, 22).getTime();
  await assert.rejects(w.step(), (e) => e.postpone && e.retry_after === 12 * 3600);
  assert.equal(w.log.filter((l) => /^код|^приём/.test(l)).length, 2);
  w.now = new Date(2026, 11, 24, 12).getTime();
  w.mr = { ...READY, head_pipeline: { status: 'failed' } };
  assert.match((await w.step()).text, /сутки/);
  assert.ok(!w.log.includes('submit FIT-1'));
}));

test('сдача упала - показываем ошибку и останавливаемся', () => world(async (w) => {
  w.submit = () => { throw new CliError('заполни поля: QA', 1, 'jira_fields_missing'); };
  w.put();
  const res = await w.step();
  assert.match(res.text, /заполни поля: QA/);
  assert.equal(res.result.task, 'human');
}));

const CHAT = { channel: 'c', root: 'r', post: 'p', text: '@amir срочно почини оплату' };
const putFix = (w, more = {}) => {
  putJob(w.root, { key: 'fix:p', kind: 'fix', lane: 'urgent', title: 'Срочная правка', about: null, chat: CHAT, ...more }, { now: w.now });
  w.job = () => findJob(w.root, 'fix:p', { now: w.now });
};

test('срочная поломка: сначала баг в Jira, потом обычный путь задачи; повтор второй баг не заводит', () => world(async (w) => {
  putFix(w);
  w.mr = { ...READY, head_pipeline: { status: 'running' } };
  await assert.rejects(w.step(fixJob), { code: 'waiting' });
  assert.deepEqual(w.log, ['create FIT Bug Не жмётся оплата', 'чат:Чиню здесь: https://j/browse/FIT-9', 'приём', 'jira:5', 'код:FIT-9→dev', 'field FIT-9 Контент нет']);
  assert.match(w.prompts[0], /срочная поломка/);
  w.mr = { ...READY };
  const res = await w.step(fixJob);
  assert.deepEqual(w.log.slice(6), ['field FIT-9 Контент нет', 'submit FIT-9', 'чат:Сделал, MR в ревью: https://gl/9']);
  assert.equal(res.result.task, 'submitted');
}));

test('срочная поломка по известной задаче: моя новая - по ней, ушедшая дальше - новый баг со ссылкой', async () => {
  await world(async (w) => {
    putFix(w, { about: 'FIT-1' });
    await w.step(fixJob);
    assert.equal(w.log[0], 'чат:Чиню здесь: https://j/browse/FIT-1');
    assert.ok(w.log.includes('submit FIT-1'));
  });
  await world(async (w) => {
    w.issue.fields.status = { name: 'На проде', statusCategory: { key: 'done' } };
    putFix(w, { about: 'FIT-1' });
    await w.step(fixJob);
    assert.equal(w.log[0], 'create FIT Bug Не жмётся оплата');
    assert.ok(w.log.includes('submit FIT-9'));
    assert.match(w.description, /Связано с: https:\/\/j\/browse\/FIT-1/);
  });
});

test('срочная поломка в моём открытом MR: чиним его ветку с проверками, лимит переживаем', () => world(async (w) => {
  w.open = [{ iid: 7, author: { username: 'amir' } }];
  putFix(w, { about: 'FIT-1' });
  w.build = () => { throw Object.assign(new CliError('лимит', 1, 'agent_rate_limited'), { run: 'r7' }); };
  await assert.rejects(w.step(fixJob), { code: 'agent_rate_limited' });
  assert.equal(w.action, 'urgent-fix');
  assert.equal(w.opts.gates, true);
  assert.deepEqual([w.opts.post.id, w.opts.post.channel_id, w.opts.intent.taskKey], ['p', 'c', 'FIT-1']);
  w.build = () => ({ mr: { iid: 7, web_url: 'https://gl/7' } });
  const res = await w.step(fixJob);
  assert.equal(w.opts.resumeOf, 'r7');
  assert.match(res.text, /https:\/\/gl\/7/);
  assert.ok(!w.log.some((l) => /^create|^приём/.test(l)));

  w.build = () => { throw new CliError('не то', 1, 'judge_rejected'); };
  assert.equal((await w.step(fixJob)).result.fix, 'human');
  assert.equal(w.log.at(-1), 'чат:Не смог разобраться с этим сам.');
}));

test('срочная правка моего MR отклонена, а чат не ответил: код второй раз не пишем', () => world(async (w) => {
  w.open = [{ iid: 7, author: { username: 'amir' } }];
  putFix(w, { about: 'FIT-1' });
  w.build = () => { throw new CliError('не то', 1, 'judge_rejected'); };
  w.chatDown = true;
  await assert.rejects(w.step(fixJob), /502/);
  const res = await w.step(fixJob);
  assert.match(res.text, /не то/);
  assert.equal(w.log.filter((l) => l.startsWith('код')).length, 1);
  assert.equal(w.log.at(-1), 'чат:Не смог разобраться с этим сам.');
}));

test('срочная поломка бэкенда: код не трогаем, говорим автору и владельцу', () => world(async (w) => {
  putFix(w, { backend: true });
  const res = await w.step(fixJob);
  assert.deepEqual(w.log, ['чат:Не смог разобраться с этим сам.']);
  assert.match(res.text, /бэкенд/);
}));

test('слушатель в автономном режиме кладёт срочную правку в очередь и держит суточный лимит', () => world(async (w) => {
  saveState(w.root, { since: 100, handled: {} });
  const said = [];
  const posts = ['p1', 'p2'].map((id, i) => ({ id, channel_id: 'c1', user_id: 'u1', root_id: '', message: '@amir сломалось', create_at: 200 + i }));
  const mm = {
    me: async () => ({ id: 'me', username: 'amir' }), usersByUsernames: async () => [{ id: 'u1', username: 'ann' }],
    post: async (c, text) => { said.push(text); }, react: async () => {}, viewChannel: async () => {}, teams: async () => [{ id: 't', name: 'team' }], channel: async () => ({ team_id: 't' }),
  };
  const ctx = { cfg: { ...cfg, projectDir: w.root, mattermost: { baseUrl: 'https://mm' }, mentions: { enabled: true, allowed: ['ann'], maxFixesPerDay: 1 } }, mm: () => mm, jira: () => ({}) };
  await cmdMentions(ctx, [], {}, {
    auto: true, stateRoot: w.root, log: () => {}, now: () => NOON, notify: async () => {},
    collect: async () => ({ posts, counted: [] }), classify: async () => ({ kind: 'urgent-fix', taskKey: 'FIT-1', slot: 1, backend: false }),
    runFix: async () => assert.fail('слушатель не должен чинить сам'),
  });
  assert.deepEqual(autoJobs(w.root, { now: NOON }).map((j) => [j.key, j.kind, j.lane, j.about, j.chat.post]), [['fix:p1', 'fix', 'urgent', 'FIT-1', 'p1']]);
  assert.match(said[0], /Взял/);
  assert.match(said[1], /максимум срочных правок/);
}));

test('дело из чата не выходит третий раз подряд: автор просьбы узнаёт об этом один раз', () => world(async (w) => {
  putFix(w);
  let clock = NOON;
  const said = [];
  const runner = createRunner({
    stateRoot: w.root, env: {}, loadCfg: () => ({ ...cfg, mentions: { fallbackContact: '@bob' } }), signal: new AbortController().signal, log: () => {}, now: () => clock,
    makeCtx: () => ({ mm: () => ({ post: async (c, text) => { said.push(text); } }) }), say: async () => {},
    handlers: { fix: async () => { throw new Error('упало'); } },
  });
  for (let i = 0; i < 5; i++) {
    runner.kick('urgent');
    await runner.idle();
    clock += 25 * 3600_000;
  }
  assert.deepEqual(said, ['Не смог разобраться с этим сам, напиши @bob.']);
}));

test('отбор: по фильтру, не больше лимита в сутки, сделанное второй раз не берём', () => world(async (w) => {
  const seen = [];
  const pick = (now, auto = cfg.auto) => pickTasks({
    stateRoot: w.root, now, cfg: { ...cfg, auto },
    ctx: { jira: () => ({ searchJql: async ({ jql }) => { seen.push(jql); return { issues: ['FIT-1', 'FIT-2', 'FIT-3'].map((key) => ({ key, fields: { summary: 's' } })) }; } }) },
  });
  assert.deepEqual(await pick(NOON, { tasks: '', tasksPerDay: 2 }), []);
  assert.deepEqual(await pick(NOON, { tasks: 'x', tasksPerDay: 0 }), []);
  assert.equal(seen.length, 0, 'выключено - в Jira не ходим');
  assert.deepEqual(await pick(NOON), ['FIT-1', 'FIT-2']);
  assert.match(seen[0], /project = "FIT" AND assignee = currentUser\(\).*\(status = "К выполнению"\)/);
  finishJob(w.root, findJob(w.root, 'task:FIT-1', { now: NOON }), { now: NOON });
  assert.deepEqual(await pick(NOON + 3600_000), []);
  assert.deepEqual(await pick(NOON + 86_400_000), ['FIT-3']);
}));

test('демон отбирает задачи только в автономном режиме и только где задан фильтр', () => world(async (w) => {
  const picked = [];
  const run = (opts) => cmdWatchDaemon(opts, {
    env: {}, stateRoot: w.root, cycles: 2, now: () => NOON, log: () => {}, sayImpl: async () => {},
    loadCfg: (env, { project } = {}) => ({
      ...cfg, activeProject: project ?? '', projects: { front: {}, api: {} }, watch: { intervalSeconds: 300 }, workspace: { gcOlderThanDays: 0 },
      auto: { ...cfg.auto, tasks: project === 'front' ? cfg.auto.tasks : '' },
    }),
    makeCtx: () => ({}), poll: async () => ({ events: [], notified: 0, rows: [] }), runWaitsImpl: async () => {}, gcLocksImpl: () => [],
    pollJiraImpl: async () => ({ told: 0 }), sleep: async () => {},
    pickTasksImpl: async ({ cfg: c }) => { picked.push(c.activeProject); return []; },
  });
  await run({});
  assert.deepEqual(picked, []);
  await run({ autoResolve: true });
  assert.deepEqual(picked, ['front']);
  assert.equal(autoJobs(w.root, { now: NOON }).length, 0);
}));

test('зелёный пайплайн прошлого коммита сдачу не открывает', () => world(async (w) => {
  w.put();
  w.mr = { ...READY, sha: 'новый', head_pipeline: { status: 'success', sha: 'старый' } };
  await assert.rejects(w.step(), (e) => e.code === 'waiting' && e.postpone);
  assert.ok(!w.log.includes('submit FIT-1'));
  w.mr = { ...READY, sha: 'новый', head_pipeline: { status: 'success', sha: 'новый' } };
  await w.step();
  assert.ok(w.log.includes('submit FIT-1'));
}));

test('задачу отдали другому, пока ждали CI: в ней ничего не меняем и не сдаём', () => world(async (w) => {
  w.put();
  patchJob(w.root, 'task:FIT-1', { at: { started_at: NOON, passport: w.passport, coding: true, mr: 9, fields: { Контент: 'нет' }, pushed_at: NOON } });
  w.issue.fields.assignee = { accountId: 'other' };
  const res = await w.step();
  assert.equal(res.result.task, 'human');
  assert.match(res.text, /назначена не на тебя/);
  assert.deepEqual(w.log, []);
}));

test('вместо паспорта задачи назвали другой файл: в работу он не уходит', () => world(async (w) => {
  const other = path.join(w.root, 'notes.md');
  writeFileSync(other, '---\nstatus: dev\n---\n');
  w.intakes = [{ ready: true, passport: other }];
  w.put();
  await assert.rejects(w.step(), { code: 'intake_empty' });
  assert.deepEqual(w.log, ['приём']);
}));

test('приём назвал паспорт соседней задачи: код по чужому описанию не пишем', () => world(async (w) => {
  const other = path.join(w.root, 'FIT-2.md');
  writeFileSync(other, '---\nstatus: dev\n---\n');
  w.intakes = [{ ready: true, passport: other }];
  w.put();
  await assert.rejects(w.step(), { code: 'intake_empty' });
  assert.deepEqual(w.log, ['приём']);
}));

test('задачу отдали другому во время приёма или кода: статус, поля и сдачу не трогаем', async () => {
  const away = (w) => { w.issue = { ...w.issue, fields: { ...w.issue.fields, assignee: { accountId: 'other' } } }; };
  await world(async (w) => {
    w.put();
    const shift = w.intakes.shift.bind(w.intakes);
    w.intakes.shift = () => { away(w); return shift(); };
    const res = await w.step();
    assert.match(res.text, /назначена не на тебя/);
    assert.deepEqual(w.log, ['приём']);
  });
  await world(async (w) => {
    w.put();
    w.build = () => { away(w); return { run: 'r1', mr: { iid: 9 }, fields: { Контент: 'нет' } }; };
    const res = await w.step();
    assert.match(res.text, /назначена не на тебя/);
    assert.deepEqual(w.log, ['приём', 'jira:5', 'код:FIT-1→dev']);
  });
});

test('поле заполнили, пока писался код: своим значением не затираем', () => world(async (w) => {
  w.put();
  w.build = () => {
    w.issue = { ...w.issue, fields: { ...w.issue.fields, c1: 'от человека' } };
    return { run: 'r1', mr: { iid: 9 }, fields: { Контент: 'нет' } };
  };
  await w.step();
  assert.ok(!w.log.some((l) => l.startsWith('field')), w.log.join());
}));
