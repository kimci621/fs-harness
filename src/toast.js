import { execFile } from 'node:child_process';
import { truncate } from './format.js';

// Тост macOS через osascript: владельцу за машиной видно, что ждут его решения. Кнопок у тоста нет, отвечают в Telegram.
const SCRIPT = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';

// Тост - дополнение к Telegram: не показался - строка в лог, работа идёт дальше.
export function showToast(title, text, { run = execFile, platform = process.platform, log = console.error } = {}) {
  if (platform !== 'darwin') return;
  run('osascript', ['-e', SCRIPT, truncate(title, 80), truncate(String(text).replace(/\s+/g, ' '), 180)], { timeout: 15_000 }, (err) => {
    if (err) log(`тост не показан: ${err.message}`);
  });
}

// Владельца зовут, но кнопок нет: подробности в Telegram. Разметка и значок нужны только там.
const PLAIN = { '&lt;': '<', '&gt;': '>', '&amp;': '&' };
export const toastOwner = (text, show = showToast) => show('fsh: нужен ты', String(text)
  .replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp);/g, (e) => PLAIN[e]).replace(/🙋/gu, '').trim());

// Этим знаком в сообщениях отмечено то, что без владельца не сдвинется.
export const callsOwner = (text) => String(text ?? '').includes('🙋');

export const toastAsk = (ask) => showToast('fsh ждёт твоего решения', `${ask.title ? `${ask.title}: ` : ''}${ask.text} Ответь в Telegram.`);
