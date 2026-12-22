import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyMention, collectMentions, loadState, repliesToMe, saveState } from '../src/mentions.js';
import { cmdMentions } from '../src/commands/mentions.js';
import { runQaAgent } from '../src/commands/qa-bot.js';
import { limitError } from '../src/limits.js';
import { makeWait, runWaits, writeWaits } from '../src/waits.js';

// Чат в автономном режиме: ответы в старых тредах, осечка классификатора, лимит, архивный диалог bb.
const ME = { id: 'me', username: 'amir' };
const post = (id, user, at, over = {}) => ({ id, channel_id: 'c1', user_id: user, message: 'текст', create_at: at, root_id: 'root', ...over });
const ids = (posts) => posts.map((p) => p.id);

const tmp = async (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-chat-'));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

// Чат без новых упоминаний: всё, что нашлось, пришло из старых тредов.
function chat(threads = {}, direct = []) {
  const calls = { read: [], posted: [], reacted: [], viewed: [] };
  return {
    calls,
    me: async () => ME,
    teams: async () => [{ id: 't1', name: 'team' }],
    channel: async () => ({ team_id: 't1' }),
    channelMembers: async () => (direct.length ? [{ channel_id: 'c1', mention_count: 1 }] : []),
    allMyChannels: async () => [],
    postsSince: async () => ({ posts: Object.fromEntries(direct.map((p) => [p.id, p])) }),
    myThreads: async () => ({ threads: Object.entries(threads).map(([id, t]) => ({ id, last_reply_at: Math.max(...t.map((p) => p.create_at)) })) }),
    thread: async (id) => { calls.read.push(id); return { posts: Object.fromEntries(threads[id].map((p) => [p.id, p])) }; },
    usersByUsernames: async () => [],
    post: async (channel, text, o) => { calls.posted.push([text, o.rootId]); },
    react: async (_, id) => { calls.reacted.push(id); },
    viewChannel: async (id) => { calls.viewed.push(id); },
  };
}

test('старый тред: ответ на мою реплику берётся без @логина, чужой разговор - нет', () => {
  const root = post('root', 'ann', 1, { root_id: '' });
  const mine = post('m1', 'me', 10);
  const since = 100;
  // Ответили мне подряд двумя сообщениями, потом в разговор пришёл третий.
  const talk = [root, mine, post('a1', 'ann', 200), post('a2', 'ann', 210), post('b1', 'bob', 220)];
  assert.deepEqual(ids(repliesToMe(talk, { me: ME, since })), ['a1', 'a2']);
  // Третий позвал меня явно - его тоже берём.
  assert.deepEqual(ids(repliesToMe([...talk, post('b2', 'bob', 230, { message: '@amir глянь' })], { me: ME, since })), ['a1', 'a2', 'b2']);
  // Я уже ответил сам: ждать больше некому.
  assert.deepEqual(repliesToMe([...talk, post('m2', 'me', 240)], { me: ME, since }), []);
  // Тред мой: любой ответ - мне.
  const own = [post('root', 'me', 1, { root_id: '' }), post('a1', 'ann', 200), post('b1', 'bob', 220)];
  assert.deepEqual(ids(repliesToMe(own, { me: ME, since })), ['a1', 'b1']);
  // Я в треде не писал.
  assert.deepEqual(repliesToMe([root, post('a1', 'ann', 200)], { me: ME, since }), []);
  assert.deepEqual(repliesToMe(talk, { me: ME, since, handled: { a1: {}, a2: {} } }), []);
});

test('старые треды читаются только в автономном режиме, пустой тред второй раз не читается', async () => {
  const mm = chat({
    mine: [post('mine', 'me', 1, { root_id: '' }), post('a1', 'ann', 200, { root_id: 'mine' })],
    alien: [post('alien', 'ann', 1, { root_id: '' }), post('b1', 'bob', 200, { root_id: 'alien' })],
  });
  assert.deepEqual((await collectMentions(mm, { me: ME, since: 100 })).posts, []);
  assert.deepEqual(mm.calls.read, []);
  const seenThreads = new Map();
  assert.deepEqual(ids((await collectMentions(mm, { me: ME, since: 100, seenThreads })).posts), ['a1']);
  assert.deepEqual(ids((await collectMentions(mm, { me: ME, since: 100, seenThreads })).posts), ['a1']);
  assert.deepEqual(mm.calls.read, ['mine', 'alien', 'mine']);
});

const ctxOf = (mm) => ({ cfg: { mentions: { enabled: true, allowed: [] }, mattermost: { baseUrl: 'https://mm.example' }, projectDir: tmpdir() }, mm: () => mm, jira: () => ({}) });
const listen = (root, mm, deps) => {
  saveState(root, { since: 100, handled: {} });
  const told = [];
  return cmdMentions(ctxOf(mm), [], {}, { auto: true, stateRoot: root, log: () => {}, now: () => 5000, notify: async (t) => { told.push(t); }, ...deps }).then((res) => ({ res, told }));
};
const direct = [post('p1', 'ann', 200, { root_id: '', message: '@amir выкати' }), post('p2', 'ann', 300, { root_id: '', message: '@amir и это' })];

test('классификатор не справился: владелец получает ссылку на сообщение', async () => tmp(async (root) => {
  const mm = chat({}, direct.slice(0, 1));
  const { told } = await listen(root, mm, { agent: async () => ({ response: 'не JSON' }) });
  assert.equal(told.length, 1);
  assert.match(told[0], /посмотри сам: https:\/\/mm\.example\/team\/pl\/p1/);
  assert.equal(loadState(root).handled.p1.action, 'fyi');
}));

test('классификатор не справился: реакции «увидел» нет', async () => tmp(async (root) => {
  const mm = chat({}, direct.slice(0, 1));
  await listen(root, mm, { agent: async () => ({ response: 'не JSON' }) });
  assert.deepEqual(mm.calls.reacted, []);
}));

test('лимит подписки: посты не помечены, разбираются после сброса, сообщение одно', async () => tmp(async (root) => {
  const mm = chat({}, direct);
  let clock = 5000;
  let limited = true;
  const { told } = await listen(root, mm, {
    now: () => clock,
    cycles: 3,
    // Второй круг ещё под лимитом, третий - после сброса.
    sleepImpl: async () => { clock += 60_000; if (clock > 100_000) limited = false; },
    classify: async (text, { onFail }) => {
      if (limited) onFail(Object.assign(limitError('limit', 'limit', 'agent_rate_limited', clock), { limit_until: 100_000 }));
      return { kind: 'fyi' };
    },
  });
  assert.equal(told.length, 1);
  assert.match(told[0], /Лимит подписки/);
  assert.deepEqual(mm.calls.reacted, ['p1', 'p2']);
  assert.deepEqual(mm.calls.viewed, ['c1']);
}));

test('claude вышел с кодом 1 и причиной в JSON: лимит узнаётся со сроком', async () => {
  const fail = (over) => async () => { throw Object.assign(new Error('Command failed: claude -p ...'), over); };
  await assert.rejects(
    runQaAgent({ prompt: 'x', cwd: '/', execImpl: fail({ stdout: JSON.stringify({ is_error: true, result: "You've hit your limit · resets 9am (Europe/Moscow)" }) }) }),
    (e) => e.code === 'agent_rate_limited' && e.limit_until > Date.now(),
  );
  await assert.rejects(runQaAgent({ prompt: 'x', cwd: '/', execImpl: fail({ stdout: '', killed: true }) }), /не ответил за 300 с/);
  let missed = null;
  assert.equal((await classifyMention('x', { runAgent: fail({}), onFail: (e) => { missed = e; } })).kind, 'fyi');
  assert.match(missed.message, /Command failed/);
});

test('ответ пришёл в архивный диалог bb: диалог возвращается из архива и продолжается', async () => tmp(async (root) => {
  const file = path.join(root, 'waits.json');
  writeWaits([{ ...makeWait('jira', 'FD-9', { now: 1000 }), thread: { id: 'thr_x', cli: 'bb' }, until: '2999-01-01' }], file);
  const jira = { myself: async () => ({ accountId: 'me' }), comments: async () => ({ comments: [{ created: new Date(5000).toISOString(), author: { accountId: 'x', displayName: 'Аня' }, body: 'да' }] }) };
  const calls = [];
  let archived = true;
  await runWaits({
    loadCfg: () => ({}), env: {}, makeCtx: () => ({ jira: () => jira }), file, now: 9000,
    bbImpl: (cli, args) => {
      calls.push(args[1]);
      if (args[1] === 'unarchive') archived = false;
      else if (archived) throw Object.assign(new Error('Command failed'), { stderr: 'Error: HTTP 409: Thread is archived' });
    },
  });
  assert.deepEqual(calls, ['tell', 'unarchive', 'tell']);
}));
