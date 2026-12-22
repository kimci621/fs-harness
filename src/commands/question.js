import { STATE_ROOT } from '../pause.js';
import { CliError } from '../errors.js';
import { getTelegramTarget } from '../notify.js';
import { currentAsk, sendAsk } from '../asks.js';
import { sendButtons, sendMessage } from '../tgbot.js';
import { finish } from '../output.js';

// fsh question - агент без человека рядом спрашивает владельца в Telegram и ждёт ответа.
export async function cmdQuestion(ctx, args, opts = {}, deps = {}) {
  const { stateRoot = STATE_ROOT, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), fetchImpl } = deps;
  const text = args.join(' ').trim();
  const options = opts.option ?? [];
  const usage = 'Использование: fsh question "<вопрос>" [--option "<вариант>" …] [--default <номер варианта>] [--hours <часов ждать>].';
  if (!text) throw new CliError(usage, 1, 'usage');
  const fallback = opts.default == null ? null : Number(opts.default) - 1;
  const hours = opts.hours ?? 24;
  if (!(hours > 0) || (fallback != null && !Number.isInteger(fallback))) throw new CliError(usage, 1, 'usage');
  const target = getTelegramTarget(ctx.cfg);
  if (!target) throw new CliError('Telegram не настроен: спросить некого (telegram.chat_id и telegram.bot_token).', 1, 'config_invalid');

  const send = (body, buttons) => (buttons
    ? sendButtons(target.token, target.chatId, body, buttons, { fetchImpl })
    : sendMessage(target.token, target.chatId, body, { fetchImpl }));
  let ask = await sendAsk(stateRoot, { title: opts.for ?? '', text, options, fallback, hours }, send, { now: now() });
  if (!opts.json && !opts.asObject) console.error(`Вопрос ушёл в Telegram, жду ответа до ${new Date(ask.expires_at).toLocaleString('ru-RU')}.`);
  while (ask.status === 'open') {
    await sleep(3000);
    ask = currentAsk(stateRoot, ask.id, { now: now() });
    if (!ask) throw new CliError('Вопрос удалили с диска, ответа не будет.', 1, 'not_found');
  }
  if (ask.status === 'expired') throw new CliError(`Ответа нет: ${text}`, 1, 'no_answer');
  const result = { ok: true, answer: ask.answer, by: ask.by };
  if (opts.json) finish(true, result);
  else if (!opts.asObject) console.log(ask.answer);
  return result;
}
