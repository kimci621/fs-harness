import test from 'node:test';
import assert from 'node:assert/strict';
import { sendButtons, sendMessage } from '../src/tgbot.js';
import { askMessage } from '../src/asks.js';

// Telegram отвечает отказом на текст длиннее 4096: дело с таким сообщением не закрылось бы никогда.
test('длинное сообщение уходит укороченным, а не отказом Telegram', async () => {
  const sent = [];
  const fetchImpl = async (_, { body }) => { sent.push(JSON.parse(body)); return { ok: true, json: async () => ({ ok: true, result: {} }) }; };
  await sendMessage('t', '1', 'я'.repeat(9000), { fetchImpl });
  await sendButtons('t', '1', 'я'.repeat(9000), [], { fetchImpl });
  assert.deepEqual(sent.map((b) => b.text.length), [4096, 4096]);
});

test('длинный вопрос не вытесняет варианты ответа', () => {
  const { text } = askMessage({ id: 'x', title: 'Ревью', text: 'я'.repeat(9000), options: ['Отправить', 'Не отправлять'], default: null, expires_at: 0 });
  assert.ok(text.length < 4096);
  assert.match(text, /1\. Отправить\n2\. Не отправлять/);
});
