import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { CliError } from './errors.js';
import { escapeHtml } from './tgbot.js';
import { truncate } from './format.js';
import { toastAsk } from './toast.js';

// Вопрос владельцу из автономной работы: файл на вопрос, кнопки в Telegram, тост на машине.
// Спрашивает watch или `fsh question`, отвечает `fsh bot`: общего у них только каталог на диске.
const DAY = 86_400_000;
const KEEP_MS = 30 * DAY;
const HOURS = 24;
// Без ответа владельца дальше нельзя: ждём неделю, потом спрашиваем снова.
export const UNTIL_ANSWER = { hours: 7 * 24, repeat: true };
const dir = (stateRoot) => path.join(stateRoot, 'asks');
const file = (stateRoot, id) => path.join(dir(stateRoot), `${id}.json`);
const when = (ms) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function write(stateRoot, ask) {
  mkdirSync(dir(stateRoot), { recursive: true });
  const tmp = `${file(stateRoot, ask.id)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ask, null, 2)}\n`);
  renameSync(tmp, file(stateRoot, ask.id));
  return ask;
}

export function readAsk(stateRoot, id) {
  if (!/^[0-9a-f]{16}$/.test(String(id))) return null;
  try {
    return JSON.parse(readFileSync(file(stateRoot, id), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function listAsks(stateRoot) {
  let names;
  try {
    names = readdirSync(dir(stateRoot));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter((n) => n.endsWith('.json')).map((n) => readAsk(stateRoot, n.slice(0, -5))).filter(Boolean);
}

// Срок вышел - берём вариант по умолчанию, если его назвали. Не назвали - вопрос закрыт без ответа.
function settle(stateRoot, ask, now) {
  if (ask.status !== 'open' || ask.expires_at > now) return ask;
  const answer = ask.default == null ? null : ask.options[ask.default];
  return write(stateRoot, { ...ask, status: answer == null ? 'expired' : 'answered', answer, by: 'timeout', answered_at: now });
}

// key - один и тот же вопрос не задаётся дважды: повторный заход дела найдёт прежний ответ.
// repeat - срок вышел без ответа: задаём заново, а не считаем вопрос закрытым.
export function openAsk(stateRoot, { key = null, title = '', text, options = [], fallback = null, hours = HOURS, repeat = false, job = null }, { now = Date.now() } = {}) {
  if (!text) throw new CliError('Пустой вопрос.', 1, 'usage');
  if (fallback != null && !(fallback in options)) throw new CliError(`Варианта ${fallback + 1} нет: вариантов ${options.length}.`, 1, 'usage');
  const all = listAsks(stateRoot);
  for (const a of all) if (now - a.created_at > KEEP_MS) rmSync(file(stateRoot, a.id), { force: true });
  const had = key && all.find((a) => a.key === key && now - a.created_at <= KEEP_MS);
  const prev = had && settle(stateRoot, had, now);
  if (prev && prev.status !== 'dropped' && !(repeat && prev.status === 'expired')) return { ask: prev, created: false };
  if (prev) rmSync(file(stateRoot, prev.id), { force: true });
  const id = randomBytes(8).toString('hex');
  const ask = { id, key, title, text, options, default: fallback, job, status: 'open', answer: null, created_at: now, expires_at: now + hours * 3600_000 };
  return { ask: write(stateRoot, ask), created: true };
}

export function currentAsk(stateRoot, id, { now = Date.now() } = {}) {
  const ask = readAsk(stateRoot, id);
  return ask && settle(stateRoot, ask, now);
}

// Ответ человека: номер кнопки или свой текст. null - вопроса нет или он уже закрыт.
export function answerAsk(stateRoot, id, { option = null, text = null }, { now = Date.now() } = {}) {
  const ask = currentAsk(stateRoot, id, { now });
  const answer = option == null ? text : ask?.options[option];
  if (ask?.status !== 'open' || !answer) return null;
  return write(stateRoot, { ...ask, status: 'answered', answer, by: 'human', answered_at: now });
}

export const askByMessage = (stateRoot, chatId, messageId) => listAsks(stateRoot)
  .find((a) => a.message_id === messageId && String(a.chat_id) === String(chatId)) ?? null;

// Текст и кнопки для Telegram: варианты целиком в тексте, на кнопке - начало.
export function askMessage(ask) {
  const lines = [`❓ ${ask.title ? `<b>${escapeHtml(ask.title)}</b>\n` : ''}${escapeHtml(truncate(ask.text, 3000))}`];
  if (ask.options.length) lines.push(ask.options.map((o, i) => `${i + 1}. ${escapeHtml(o)}`).join('\n'));
  const how = ask.options.length ? 'Нажми кнопку или ответь на это сообщение своим текстом.' : 'Ответь на это сообщение текстом.';
  lines.push(`${how} ${ask.default == null ? `Жду до ${when(ask.expires_at)}.` : `Не ответишь до ${when(ask.expires_at)} - беру ${ask.default + 1}.`}`);
  return {
    text: lines.join('\n\n'),
    buttons: ask.options.map((o, i) => [{ text: `${i + 1}. ${truncate(o, 40)}`, callback_data: `ask:${ask.id}:${i}` }]),
  };
}

// Вопрос устарел: ответ на него уже ничего не решит.
export function dropAsk(stateRoot, key) {
  for (const a of listAsks(stateRoot)) if (a.key === key && a.status === 'open') write(stateRoot, { ...a, status: 'dropped' });
}

// Задать и запомнить сообщение: по нему бот узнаёт, на какой вопрос ответили текстом.
export async function sendAsk(stateRoot, question, send, { now = Date.now(), toast = toastAsk } = {}) {
  const { ask, created } = openAsk(stateRoot, question, { now });
  if (created) toast(ask);
  // Прошлая отправка могла упасть: вопрос на диске есть, а человек его не видел.
  if (ask.status !== 'open' || (!created && ask.message_id)) return ask;
  const { text, buttons } = askMessage(ask);
  const msg = await send(text, buttons.length ? buttons : undefined);
  return write(stateRoot, { ...(readAsk(stateRoot, ask.id) ?? ask), message_id: msg?.message_id ?? 0, chat_id: msg?.chat?.id ?? null });
}

// Для дел очереди: ответ есть - возвращаем, нет - дело откладывается и проснётся на ответе.
export async function askOwner(stateRoot, question, send, { now = Date.now(), toast } = {}) {
  const ask = await sendAsk(stateRoot, question, send, { now, toast });
  if (ask.status !== 'open') return { answer: ask.answer, by: ask.by };
  throw Object.assign(new CliError(`жду ответа: ${ask.text}`, 1, 'waiting_owner'), {
    postpone: true, retry_after: Math.max(1, Math.ceil((ask.expires_at - now) / 1000)),
  });
}
