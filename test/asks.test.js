import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { answerAsk, askOwner, listAsks } from '../src/asks.js';
import { findJob, patchJob, putJob } from '../src/auto-queue.js';
import { beadId, forgetBeads } from '../src/beads.js';
import { createRunner } from '../src/auto-runner.js';
import { cmdBot } from '../src/commands/bot.js';
import { cmdQuestion } from '../src/commands/question.js';

// Вопрос владельцу: кнопка или свой текст, срок с вариантом по умолчанию, дело ждёт и просыпается.
const tmp = async (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'asks-'));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const HOUR = 3600_000;
const telegram = { chat_id: '555', bot_token: 'tok', allowed_user_ids: [10] };

// Бот на заглушке Telegram: один апдейт и выход.
async function press(root, update, now) {
  const sent = [];
  await cmdBot({}, {
    env: {}, loadCfg: () => ({ projects: {}, telegram }), makeCtx: () => ({}), stateRoot: root, runsDir: path.join(root, 'runs'),
    sleep: async () => {}, log: () => {}, cycles: 2, now: () => now,
    fetchImpl: async (url, init) => {
      const method = url.split('/').pop();
      const body = JSON.parse(init.body);
      if (method !== 'getUpdates') sent.push([method, body.text ?? '']);
      const result = method === 'getUpdates' && body.offset != null ? [update].splice(0, sent.some(([m]) => m === 'done') ? 0 : 1) : [];
      if (result.length) sent.push(['done', '']);
      return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
    },
  });
  return sent.filter(([m]) => m === 'answerCallbackQuery' || m === 'sendMessage');
}
const click = (data, from = 10) => ({ update_id: 5, callback_query: { id: 'cb', data, from: { id: from }, message: { message_id: 77, chat: { id: 555 } } } });
const typed = (text, to = 77, from = 10) => ({ update_id: 5, message: { text, from: { id: from }, chat: { id: 555 }, reply_to_message: { message_id: to } } });

function setup(root) {
  const said = [];
  const done = [];
  let clock = 1000;
  const runner = createRunner({
    stateRoot: root, env: {}, loadCfg: () => ({ repo: 'r', projects: {}, telegram }), makeCtx: () => ({}), log: () => {},
    signal: new AbortController().signal, now: () => clock,
    say: async (_, text, buttons) => { said.push({ text, buttons }); return { message_id: 77, chat: { id: 555 } }; },
    handlers: { task: async (job, { ask }) => { done.push(await ask({ key: 'color', text: 'Какой цвет?', options: ['Красный', 'Синий'], fallback: 1, hours: 4 })); return {}; } },
  });
  const run = async (at, { sweep = false } = {}) => { clock = at; if (sweep) await runner.sweep(); runner.kick('long'); await runner.idle(); };
  putJob(root, { key: 'task:FIT-1', kind: 'task', lane: 'long', project: 'p', title: 'FIT-1 Баннер' }, { now: 1000 });
  return { said, done, run };
}

test('дело спросило и ждёт; кнопка будит его, вопрос не повторяется', async () => tmp(async (root) => {
  const { said, done, run } = setup(root);
  await run(1000);
  await run(2000);
  assert.equal(said.length, 1);
  assert.match(said[0].text, /FIT-1 Баннер[\s\S]*Какой цвет\?[\s\S]*1\. Красный\n2\. Синий[\s\S]*беру 2\./);
  const data = said[0].buttons[0][0].callback_data;
  assert.ok(Buffer.byteLength(data) <= 64);
  assert.deepEqual([findJob(root, 'task:FIT-1', { now: 2000 }).next_at, done.length], [1000 + 4 * HOUR, 0]);

  // Чужой палец ничего не решает.
  await press(root, click(data, 666), 3000);
  assert.equal(listAsks(root)[0].status, 'open');
  assert.deepEqual(await press(root, click(data), 3000), [['answerCallbackQuery', 'Принято'], ['sendMessage', '👌 Красный']]);
  await run(3000);
  assert.deepEqual(done, [{ answer: 'Красный', by: 'human' }]);
  assert.equal(findJob(root, 'task:FIT-1', { now: 3000 }).status, 'done');
  assert.deepEqual(await press(root, click(data), 4000), [['answerCallbackQuery', 'Уже решено']]);
}));

test('бот упал между ответом и побудкой дела: повтор той же кнопки его будит', async () => tmp(async (root) => {
  const { said, done, run } = setup(root);
  await run(1000);
  answerAsk(root, listAsks(root)[0].id, { option: 0 }, { now: 2000 });
  assert.deepEqual(await press(root, click(said[0].buttons[0][0].callback_data), 3000), [['answerCallbackQuery', 'Уже решено']]);
  await run(3000);
  assert.deepEqual(done, [{ answer: 'Красный', by: 'human' }]);
}));

test('ответ своим текстом на сообщение с вопросом', async () => tmp(async (root) => {
  const { done, run } = setup(root);
  await run(1000);
  assert.deepEqual(await press(root, typed('зелёный', 12), 2000), []);
  await press(root, typed('зелёный'), 2000);
  await run(2000);
  assert.deepEqual(done, [{ answer: 'зелёный', by: 'human' }]);
}));

test('не ответили в срок: берётся вариант по умолчанию, без него - пусто', async () => tmp(async (root) => {
  const { done, run } = setup(root);
  await run(1000);
  await run(1000 + 4 * HOUR);
  assert.deepEqual(done, [{ answer: 'Синий', by: 'timeout' }]);
  const ask = (now) => askOwner(root, { key: 'open', text: 'Что писать?', hours: 1 }, async () => ({ message_id: 1 }), { now });
  await assert.rejects(ask(0), { code: 'waiting_owner', postpone: true, retry_after: 3600 });
  assert.deepEqual(await ask(HOUR), { answer: null, by: 'timeout' });
}));

test('Telegram упал на вопросе: следующий заход спрашивает снова', async () => tmp(async (root) => {
  const q = { key: 'k', text: 'Да?', options: ['да'] };
  await assert.rejects(askOwner(root, q, async () => { throw new Error('сеть'); }, { now: 0 }), /сеть/);
  let sent = 0;
  const send = async () => { sent++; return { message_id: 3 }; };
  await assert.rejects(askOwner(root, q, send, { now: 1 }), { code: 'waiting_owner' });
  await assert.rejects(askOwner(root, q, send, { now: 2 }), { code: 'waiting_owner' });
  assert.equal(sent, 1);
}));

test('fsh question: печатает ответ; срок без варианта - ошибка no_answer', async () => tmp(async (root) => {
  const ctx = { cfg: { telegram } };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 9, chat: { id: 555 } } }) });
  const deps = (sleep, now = () => 0) => ({ stateRoot: root, fetchImpl, now, sleep });
  const answer = async () => { answerAsk(root, listAsks(root).find((a) => a.status === 'open').id, { option: 1 }, { now: 0 }); };
  const r = await cmdQuestion(ctx, ['Гостям', 'тоже?'], { option: ['Да', 'Нет'], default: '1', asObject: true }, deps(answer));
  assert.deepEqual(r, { ok: true, answer: 'Нет', by: 'human' });
  let clock = 0;
  await assert.rejects(cmdQuestion(ctx, ['Как?'], { hours: 1, asObject: true }, deps(async () => { clock += HOUR; }, () => clock)), { code: 'no_answer' });
  await assert.rejects(cmdQuestion(ctx, ['Как?'], { option: ['Да'], default: '2' }, deps()), { code: 'usage' });
}));

test('база дел не ответила в момент ответа: ответ принят, дело будит проверка раз в минуту', async () => tmp(async (root) => {
  const { said, done, run } = setup(root);
  await run(1000);
  const store = path.join(root, 'beads', '.beads');
  renameSync(store, `${store}-off`);
  forgetBeads();
  assert.deepEqual(await press(root, click(said[0].buttons[0][0].callback_data), 2000), [['answerCallbackQuery', 'Принято'], ['sendMessage', '👌 Красный']]);
  renameSync(`${store}-off`, store);
  await run(3000);
  assert.deepEqual(done, [], 'срок вопроса ещё не вышел');
  await run(60_000, { sweep: true });
  assert.deepEqual(done, [{ answer: 'Красный', by: 'human' }]);
}));

test('на первый вопрос ответили, второй ещё открыт: проверка раз в минуту дело не дёргает', async () => tmp(async (root) => {
  let clock = 1000;
  let starts = 0;
  const said = [];
  const runner = createRunner({
    stateRoot: root, env: {}, loadCfg: () => ({ repo: 'r', projects: {}, telegram }), makeCtx: () => ({}), log: () => {}, signal: new AbortController().signal, now: () => clock,
    say: async (_, text, buttons) => { said.push(buttons); return { message_id: 70 + said.length, chat: { id: 555 } }; },
    handlers: { task: async (job, { ask }) => { starts += 1; for (const key of ['a', 'b']) await ask({ key, text: `${key}?`, options: ['да', 'нет'] }); } },
  });
  const go = async (at) => { clock = at; await runner.sweep(); runner.kick('long'); await runner.idle(); };
  putJob(root, { key: 'task:FIT-1', kind: 'task', lane: 'long', project: 'p', title: 'FIT-1' }, { now: 1000 });
  await go(1000);
  await press(root, click(said[0][0][0].callback_data), 2000);
  await go(3000);
  assert.deepEqual([starts, said.length], [2, 2]);
  await go(60_000);
  await go(120_000);
  assert.equal(starts, 2);
}));

// Отложить руками: `bd update --status deferred --defer <срок>`, метаданные дела при этом не меняются.
const defer = (root, until) => {
  execFileSync('bd', ['-C', path.join(root, 'beads'), 'update', beadId('task:FIT-1'), '--status', 'deferred', '--defer', new Date(until).toISOString(), '--json'], { env: { ...process.env, DO_NOT_TRACK: '1' } });
  forgetBeads();
};

for (const when of ['пока дело делают', 'пока вопрос ещё открыт']) {
  test(`владелец отложил дело руками, ${when}: ответ на вопрос отсрочку не отменяет`, async () => tmp(async (root) => {
    let clock = 1000;
    const far = Date.UTC(2100, 0, 1);
    const begun = [];
    const runner = createRunner({
      stateRoot: root, env: {}, loadCfg: () => ({ repo: 'r', projects: {}, telegram }), makeCtx: () => ({}), log: () => {}, signal: new AbortController().signal, now: () => clock,
      say: async () => ({ message_id: 77, chat: { id: 555 } }),
      handlers: { task: async (job, { ask, signal }) => {
        await ask({ key: 'a', text: 'Берём?', options: ['да', 'нет'] });
        begun.push(1);
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('стоп')), { once: true }));
      } },
    });
    putJob(root, { key: 'task:FIT-1', kind: 'task', lane: 'long', project: 'p', title: 'FIT-1' }, { now: 1000 });
    runner.kick('long');
    await runner.idle();
    if (when === 'пока вопрос ещё открыт') defer(root, far);
    answerAsk(root, listAsks(root)[0].id, { option: 0 }, { now: clock });
    clock = 60_000;
    if (when === 'пока дело делают') {
      await runner.sweep();
      runner.kick('long');
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(begun.length, 1);
      defer(root, far);
    }
    clock = 120_000;
    await runner.sweep();
    runner.kick('long');
    await new Promise((r) => setTimeout(r, 5));
    const got = [begun.length, findJob(root, 'task:FIT-1', { now: clock }).next_at];
    patchJob(root, 'task:FIT-1', { status: 'done' }, { now: clock }); // при провале теста дело ещё идёт: останавливаем
    await runner.sweep();
    await runner.idle();
    assert.deepEqual(got, [when === 'пока дело делают' ? 1 : 0, far]);
  }));
}
