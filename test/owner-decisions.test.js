import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { answerAsk, askOwner, listAsks } from '../src/asks.js';
import { findJob, putJob, wakeJob } from '../src/auto-queue.js';
import { createRunner } from '../src/auto-runner.js';
import { resolveMrJob } from '../src/auto-jobs.js';
import { remindOrAsk } from '../src/auto-mr.js';
import { reviewOrFix } from '../src/auto-chat.js';
import { activeLimit, noteLimit, rememberLimit } from '../src/limits.js';
import { opencodeOff } from '../src/cross-review.js';
import { cmdResolveAll } from '../src/commands/resolve-all.js';
import { cmdMM, findTaskPost } from '../src/commands/mm.js';
import { conflictAction } from '../src/actions/conflict.js';
import { openThreads, parseReplies, SELF, threadMark, threadsAction } from '../src/actions/threads.js';
import { Verdict } from '../src/judge/schema.js';
import { showToast } from '../src/toast.js';
import { sendApprovalRequest } from '../src/tgbot.js';

// Где агенту нужен владелец: вопрос сразу, тост и Telegram, до ответа не повторяем.
const DAY = 86_400_000;
const tmp = (fn) => async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owner-'));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
};
const KEY = 'mr:team/front!7';
const job = { key: KEY, kind: 'mr', lane: 'mr', project: 'front', repo: 'team/front', iid: 7, title: '!7 Кнопка', url: 'https://gl/7', asked: true };
const mrRes = (over) => ({ ok: true, mrs: [{ iid: 7, sync: { status: 'not_needed' }, threads: { status: 'not_needed' }, mm: { status: 'not_needed' }, ...over }] });

function bench(root, handlers, { g = {}, mm } = {}) {
  const b = { said: [], toasts: [], clock: new Date(2026, 11, 16, 12).getTime(), sha: 'aaaaaaaa1' };
  const ctx = { repo: 'team/front', cfg: { mattermost: { baseUrl: 'https://mm' } }, mm: () => mm, g: { getMR: async () => ({ state: 'opened', sha: b.sha }), ...g } };
  const runner = createRunner({
    stateRoot: root, env: {}, log: () => {}, signal: new AbortController().signal, now: () => b.clock, retryMs: 5,
    loadCfg: () => ({ repo: 'team/front', projectDir: root }), makeCtx: () => ctx,
    say: async (_, text, buttons) => { b.said.push({ text, buttons }); return { message_id: b.said.length, chat: { id: 1 } }; },
    toast: (a) => b.toasts.push(a.text), note: (...a) => b.toasts.push(a.join(' ')), handlers,
  });
  b.go = async (ms = 0) => {
    b.clock += ms;
    await runner.sweep();
    for (const lane of ['mr', 'chat', 'long']) runner.kick(lane);
    await runner.idle();
  };
  b.open = () => listAsks(root).filter((a) => a.status === 'open');
  // Как бот: записать ответ и разбудить дело.
  b.answer = (option, ask = b.open()[0]) => {
    answerAsk(root, ask.id, typeof option === 'number' ? { option } : { text: option }, { now: b.clock });
    if (ask.job) wakeJob(root, ask.job, { now: b.clock });
  };
  b.job = (key = KEY) => findJob(root, key, { now: b.clock });
  return b;
}

test('тост: текст уходит аргументом, а не кодом скрипта; не Mac - молчим', () => {
  const calls = [];
  const run = (...a) => calls.push(a);
  showToast('Заголовок', 'он сказал "да"\nи ушёл', { run, platform: 'darwin' });
  showToast('x', 'y', { run, platform: 'linux' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'osascript');
  assert.deepEqual(calls[0][1].slice(2), ['Заголовок', 'он сказал "да" и ушёл']);
  assert.doesNotMatch(calls[0][1][1], /сказал/);
});

test('аппрув тоже показывает тост', async () => {
  const toasts = [];
  await sendApprovalRequest({
    cfg: { telegram: { chat_id: '1', bot_token: 't' } }, run: 'r', meta: { action: 'conflict', mr: 7 }, nonce: 'n', runsRoot: '/нет', toast: (...a) => toasts.push(a[1]),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) }),
  });
  assert.match(toasts[0], /conflict !7/);
});

test('вопрос без ответа через неделю задаётся снова, тост на каждый новый вопрос - один', tmp(async (root) => {
  const toasts = [];
  let sent = 0;
  const ask = (now) => askOwner(root, { key: 'k', text: 'Да?', options: ['да', 'нет'], hours: 168, repeat: true },
    async () => { sent += 1; if (sent === 1) throw new Error('сеть'); return { message_id: sent }; }, { now, toast: (a) => toasts.push(a.id) });
  await assert.rejects(ask(0), /сеть/);
  await assert.rejects(ask(1), { code: 'waiting_owner' });
  await assert.rejects(ask(2), { code: 'waiting_owner' });
  assert.deepEqual([sent, toasts.length], [2, 1]);
  await assert.rejects(ask(7 * DAY + 1), { code: 'waiting_owner' });
  assert.deepEqual([sent, toasts.length], [3, 2]);
}));

const GO = 'OpenCode Go monthly usage limit reached. Switch to a free model.';

test('лимит opencode: спрашиваем один раз, до ответа держим, «Пополнил» сразу будит дела', tmp(async (root) => {
  let runs = 0;
  const b = bench(root, { mr: async () => {
    runs += 1;
    if (runs > 1) return {};
    const err = Object.assign(new Error(GO), { code: 'agent_rate_limited', limit_until: b.clock + 6 * 3600_000 });
    noteLimit('opencode', err, GO, { root, now: b.clock });
    throw err;
  } });
  putJob(root, job, { now: b.clock });
  await b.go();
  assert.equal(b.open().length, 1);
  assert.deepEqual([b.toasts.length, b.said.filter((s) => s.buttons).length], [1, 1]);
  await b.go(6 * 3600_000 + 1);
  await b.go(DAY);
  assert.equal(runs, 1, 'раньше брали снова через 6 часов');
  assert.ok(activeLimit('opencode', { root, now: b.clock }));
  assert.equal(b.open().length, 1);
  b.answer(0);
  await b.go(1000);
  assert.equal(activeLimit('opencode', { root, now: b.clock }), null);
  assert.equal(runs, 2);
}));

test('лимит opencode: «Работай без» действует неделю, соседний ран вопрос не повторяет', tmp(async (root) => {
  const b = bench(root, {});
  rememberLimit('opencode', { until: b.clock, text: GO }, { root, now: b.clock });
  await b.go();
  rememberLimit('opencode', { until: b.clock + 5, text: GO }, { root, now: b.clock + 5 });
  await b.go(1000);
  assert.equal(listAsks(root).length, 1);
  b.answer(1);
  await b.go(1000);
  rememberLimit('opencode', { until: b.clock, text: GO }, { root, now: b.clock });
  await b.go(1000);
  assert.equal(listAsks(root).length, 1);
  assert.ok(activeLimit('opencode', { root, now: b.clock + 6 * DAY }));
  assert.equal(activeLimit('opencode', { root, now: b.clock + 8 * DAY }), null);
}));

test('кросс-ревью: на лимите opencode не зовём, а новый лимит записываем', tmp(async (root) => {
  let calls = 0;
  const execImpl = async () => { calls += 1; throw Object.assign(new Error('код 1'), { stderr: `\u001b[91m${GO}`, code: 1 }); };
  assert.match(await opencodeOff({ limitsRoot: root, execImpl }), /недоступен/);
  assert.match(await opencodeOff({ limitsRoot: root, execImpl }), /на лимите/);
  assert.equal(calls, 1);
}));

const QUESTION = { text: 'Показывать ошибку промокода?', options: ['Нет, как в dev', 'Да, как в ветке'] };
const disputed = { sync: { status: 'failed', code: 'judge_rejected', error: 'спор', question: QUESTION }, threads: { status: 'blocked' } };

test('спор веток: вопрос после первой попытки, без ответа не повторяем, решение уходит в следующий ран', tmp(async (root) => {
  const calls = [];
  const b = bench(root, { mr: (j, api) => resolveMrJob(j, api, async (_, o) => { calls.push(o.decisions.choices); return calls.length === 1 ? mrRes(disputed) : mrRes({ sync: { status: 'done' } }); }) });
  putJob(root, job, { now: b.clock });
  await b.go();
  assert.match(b.said[0].text, /Показывать ошибку промокода\?[\s\S]*https:\/\/gl\/7/);
  await b.go(DAY);
  await b.go(DAY);
  assert.equal(calls.length, 1);
  assert.equal(b.job().attempts, 0);
  b.answer(1);
  await b.go(6 * DAY);
  assert.equal(calls.length, 2);
  assert.match(calls[1][0].question, /промокода/);
  assert.equal(calls[1][0].answer, 'Да, как в ветке');
  assert.equal(b.job().status, 'done');
  putJob(root, { ...job, print: 'новое' }, { now: b.clock });
  await b.go(1000);
  assert.equal(calls[2].length, 1, 'решение помнится, пока MR открыт');
}));

test('спор веток: владелец сам поправил ветку - вопрос снят, разбор заново', tmp(async (root) => {
  let runs = 0;
  const b = bench(root, { mr: (j, api) => resolveMrJob(j, api, async (_, o) => { runs += 1; assert.deepEqual(o.decisions.choices, []); return runs === 1 ? mrRes(disputed) : mrRes(); }) });
  putJob(root, job, { now: b.clock });
  await b.go();
  b.sha = 'bbbbbbbb2';
  await b.go(60_000);
  assert.deepEqual([runs, b.open().length, b.job().status], [2, 0, 'done']);
}));

test('отказ судьи без вопроса идёт прежним путём: повтор по паузам', tmp(async (root) => {
  const b = bench(root, { mr: (j, api) => resolveMrJob(j, api, async () => mrRes({ ...disputed, sync: { ...disputed.sync, question: undefined } })) });
  putJob(root, job, { now: b.clock });
  await b.go();
  assert.deepEqual([b.job().attempts, listAsks(root).length], [1, 0]);
}));

test('решение владельца видят и агент, и судья; схема вердикта принимает и старый ответ', () => {
  const opts = { decisions: { choices: [{ question: 'Показывать?', answer: 'Нет' }] } };
  const target = { iid: 7, title: 'MR', source_branch: 'a', target_branch: 'dev' };
  const pre = { conflictFiles: ['x'], sync: false };
  assert.match(conflictAction.action.goal({ target, pre, opts }), /уже решил[\s\S]*Показывать\? Решение: Нет/);
  assert.match(conflictAction.action.context({ ctx: {}, opts, target, pre, ws: { dir: '/', deps: {} }, run: {}, say: () => {} }).choices, /Решение: Нет/);
  const v = { decision: 'reject', confidence: 1, summary: 's', findings: [], checks: [], next: { action: 'none', hint: '' } };
  assert.ok(Verdict.safeParse(v).success);
  assert.ok(Verdict.safeParse({ ...v, question: null }).success);
  assert.ok(Verdict.safeParse({ ...v, question: QUESTION }).success);
  assert.ok(!Verdict.safeParse({ ...v, question: { text: 'x', options: ['один'] } }).success);
});

const ownerThread = { mark: 't1:1', where: 'a.vue:3', notes: [{ author: 'rev', body: 'Точно так?' }], ask: null };

test('треды: по каждому спорному свой вопрос, отвеченный уходит в работу, второй ждёт', tmp(async (root) => {
  const seen = [];
  const b = bench(root, { mr: (j, api) => resolveMrJob(j, api, async (_, o) => {
    seen.push(Object.keys(o.decisions.threads));
    const owner = [ownerThread, { ...ownerThread, mark: 't2:1' }].filter((t) => !o.decisions.threads[t.mark]);
    return mrRes({ threads: { status: 'done', replied: ['x'], owner } });
  }) });
  putJob(root, job, { now: b.clock });
  await b.go();
  assert.equal(b.open().length, 2);
  assert.equal(b.toasts.length, 2);
  b.answer('Сделай иначе', b.open().find((a) => a.key.includes('t1')));
  await b.go(1000);
  assert.deepEqual(seen.at(-1), ['t1:1']);
  assert.equal(b.job().status, 'wait');
}));

const note = (over) => ({ resolvable: true, resolved: false, system: false, author: { username: 'rev' }, body: 'почему так?', ...over });

test('треды: решение владельца снимает вопрос, «Отвечу сам» убирает тред, новая реплика спрашивает снова', async () => {
  const run = async (notes, decisions) => {
    const discussions = [{ id: 't1', notes }];
    const mark = threadMark(openThreads([{ id: 't1', notes: [note()] }])[0]);
    return threadsAction.action.precheck({
      ctx: { repo: 'r', g: { getDiscussions: async () => discussions } }, target: { iid: 7, source_branch: 'main', target_branch: 'main' }, say: () => {},
      opts: { projectDir: repo, decisions: { threads: decisions ? { [mark]: decisions } : {} }, classify: async () => ({ t1: { choice: 'question_to_human' } }) },
    });
  };
  const { execFileSync } = await import('node:child_process');
  const root = mkdtempSync(path.join(tmpdir(), 'owner-git-'));
  const repo = path.join(root, 'p');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd: root, stdio: 'pipe' });
  git('init', '--bare', '-b', 'main', 'o.git'); git('clone', 'o.git', 'p');
  git('-C', 'p', 'commit', '--allow-empty', '-m', 'x'); git('-C', 'p', 'push', 'origin', 'HEAD:main');
  try {
    const first = await run([note()]);
    assert.deepEqual([first.skip, first.result.owner.map((t) => t.mark)], [true, ['t1:1']]);
    const told = await run([note()], ['Поправь']);
    assert.deepEqual([told.threads[0].owner, told.owner], [['Поправь'], []]);
    const self = await run([note()], [SELF]);
    assert.deepEqual([self.skip, self.result.owner], [true, []]);
    const again = await run([note(), note({ body: 'а теперь?' })], [SELF]);
    assert.deepEqual(again.result.owner.map((t) => t.mark), ['t1:2']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('треды: вопрос агента владельцу ревьюеру не уходит и тред не закрывает', async () => {
  const calls = [];
  const replies = parseReplies('[{"id":"a","reply":"так задумано"},{"id":"b","ask":"Какой срок показать?"}]', ['a', 'b']);
  const g = { replyDiscussion: async (_r, _i, id) => calls.push(`reply ${id}`), resolveDiscussion: async (_r, _i, id) => calls.push(`resolve ${id}`) };
  const threads = ['a', 'b'].map((id) => ({ id, file: null, line: null, notes: [{ author: 'rev', body: '?' }] }));
  const facts = { commits_ahead: 0, replies };
  const published = await threadsAction.action.publish({ ctx: { g, repo: 'r' }, target: { iid: 7 }, ws: {}, facts, say: () => {} });
  assert.deepEqual(calls, ['reply a', 'resolve a']);
  const res = threadsAction.action.result({ target: { iid: 7 }, run: { id: 'r' }, pre: { threads, owner: [] }, facts, published, say: () => {} });
  assert.deepEqual([res.answers, res.owner.map((t) => [t.mark, t.ask])], [['так задумано'], [['b:1', 'Какой срок показать?']]]);
});

test('«оставила комментарии» по моему MR: чинит дело этого MR, ответ один и в тот же тред', tmp(async (root) => {
  const posts = [];
  const mm = { teams: async () => [{ id: 't', name: 'team' }], channel: async () => ({ team_id: 't' }), getPost: async (id) => ({ id, channel_id: 'c', root_id: '' }), post: async (c, text, o) => { posts.push([c, text, o.rootId]); return { id: 'n' }; } };
  const me = { username: 'me' };
  const root26 = 'r'.repeat(26);
  let owner = [ownerThread];
  const g = {
    me: async () => me, getMR: async () => ({ iid: 7, title: 'Кнопка', state: 'opened', web_url: 'https://gl/7', author: me, sha: 's' }),
    listOpenMRs: async () => [{ iid: 7, source_branch: 'feature/FD-7', target_branch: 'dev' }], listMRPipelines: async () => [], getApprovals: async () => ({}),
    getDiscussions: async () => [{ id: 'd', notes: [note()] }],
  };
  const runAction = async () => ({ ok: true, run: 'r', replied: ['d'], resolved: ['d'], answers: ['Не меняю: так в макете'], owner });
  const b = bench(root, {
    review: reviewOrFix,
    mr: (j, api) => resolveMrJob(j, api, (ctx, o) => cmdResolveAll(ctx, o, { probe: () => ({ conflicts: 0, behind: 0 }), runAction, locksRoot: path.join(root, 'locks') })),
  }, { g, mm });
  const chat = { channel: 'c', root: root26, post: 'p1', text: 'оставила комментарии' };
  putJob(root, { key: 'review:front!7', kind: 'review', lane: 'long', project: 'front', iid: 7, title: 'Ревью !7', chat }, { now: b.clock });
  await b.go();
  assert.equal(b.job('review:front!7').status, 'done');
  assert.equal(b.said.length, 0, 'раньше просил ответить самому');
  await b.go(1000);
  assert.deepEqual(posts, [['c', 'Разобрал комментарии в MR, треды закрыл: https://gl/7\n- Не меняю: так в макете', root26]]);
  owner = [];
  b.answer(2);
  await b.go(1000);
  assert.equal(b.job().status, 'done');
  assert.equal(b.job().answered, 'p1');
  // Следующая работа по MR старую просьбу не вспоминает.
  posts.length = 0;
  putJob(root, { ...job, print: 'n' }, { now: b.clock });
  await b.go(1000);
  assert.notEqual(posts[0]?.[2], root26);
}));

test('«оставила комментарии», а открытых тредов нет: говорим владельцу, а не молчим', tmp(async (root) => {
  const b = bench(root, { mr: (j, api) => resolveMrJob(j, api, async () => ({ ok: true, mrs: [] })) });
  putJob(root, { ...job, chat: { channel: 'c', root: 'r', post: 'p', text: '' } }, { now: b.clock });
  await b.go();
  assert.match(b.said[0].text, /открытых тредов не нашёл/);
}));

const review = 'a'.repeat(26);
const post = (id, message, over = {}) => ({ id, message, root_id: '', user_id: 'me', channel_id: review, create_at: 1, ...over });
const chatMM = (old) => ({
  me: async () => ({ id: 'me' }), channelPosts: async () => ({ order: [], posts: {} }), teams: async () => [{ id: 't', name: 'team' }],
  searchPosts: async () => ({ order: old.map((p) => p.id), posts: Object.fromEntries(old.map((p) => [p.id, p])) }), channel: async () => ({ team_id: 't' }),
});
const mmCtx = (old) => ({ cfg: { mattermost: { baseUrl: 'https://mm', channels: { review } } }, mm: () => chatMM(old) });

test('пост о сдаче старше 200 последних находится поиском; пост про другой MR той же задачи не подходит', async () => {
  const old = [
    post('other', 'FD-8770: x\n• MR: https://gl/-/merge_requests/3507', { create_at: 5 }), post('mine', 'FD-8770: x\n• MR: https://gl/-/merge_requests/35'),
    post('alien', 'FD-8770 https://gl/-/merge_requests/35', { user_id: 'u', create_at: 9 }), post('dm', 'FD-8770 https://gl/-/merge_requests/35', { channel_id: 'b', create_at: 9 }),
    post('gone', 'FD-8770 https://gl/-/merge_requests/35', { delete_at: 3, create_at: 9 }),
  ];
  assert.equal((await findTaskPost(mmCtx(old), 'FD-8770', { deep: true, iid: 35 })).root.id, 'mine');
  assert.equal((await findTaskPost(mmCtx(old), 'FD-8770', { deep: true })).root.id, 'other');
  assert.equal((await findTaskPost(mmCtx(old), 'FD-8770', { deep: true, iid: 3520 })).root, null);
  assert.equal((await cmdMM(mmCtx(old), ['reply', 'FD-8770', 'текст'], { asObject: true, dryRun: true, deep: true, iid: 35 })).root_id, 'mine');
});

const remindJob = { key: 'remind:team/front!7', kind: 'remind', lane: 'chat', project: 'front', iid: 7, title: '!7 Кнопка', url: 'https://gl/7', print: `${new Date(2026, 11, 14).getTime()}:1`, turn: 1 };
const remindBench = (root, closed) => bench(root, { remind: (j, api) => remindOrAsk(j, api, { find: async () => ({ root: null }) }) }, { g: {
  getMR: async () => ({ state: 'opened', title: 'Кнопка', source_branch: 'feature/FD-7', web_url: 'https://gl/7' }), getApprovals: async () => ({ approved: false }),
  updateMR: async (...a) => closed.push(a),
} });

test('поста о сдаче нет: MR закрывает только кнопка', tmp(async (root) => {
  const closed = [];
  const b = remindBench(root, closed);
  putJob(root, remindJob, { now: b.clock });
  await b.go();
  assert.equal(b.said[0].buttons[0][0].text, '1. Закрыть MR');
  assert.deepEqual(closed, []);
  b.answer(0);
  await b.go(1000);
  assert.deepEqual(closed, [['team/front', 7, { state_event: 'close' }]]);
}));

test('поста о сдаче нет, владелец оставил MR: больше не напоминаем и не спрашиваем', tmp(async (root) => {
  const closed = [];
  const b = remindBench(root, closed);
  putJob(root, remindJob, { now: b.clock });
  await b.go();
  b.answer(1);
  await b.go(1000);
  putJob(root, { ...remindJob, print: 'следующий', turn: 2 }, { now: b.clock, fresh: false });
  await b.go(1000);
  assert.deepEqual([closed.length, listAsks(root).length, b.job(remindJob.key).status], [0, 1, 'done']);
}));
