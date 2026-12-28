import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { truncate } from './format.js';
import { STATE_ROOT } from './pause.js';

// Журнал fsh up --auto: файл на день, строка на событие. Читают его и люди, и агенты, поэтому только суть.
const KEEP_DAYS = 7;
const HOUR = 3600_000;
const FILE_RE = /^up-(\d{4}-\d{2}-\d{2})\.log$/;
const dir = (root) => path.join(root, 'logs');
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const timeOf = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
// Самый старый день, который ещё храним: сегодня и шесть дней до него.
const oldest = (now, days) => { const d = new Date(now); d.setDate(d.getDate() - days + 1); return dayOf(d.getTime()); };

// Пустой опрос - не событие.
const NOISE = /MR с событиями \d+, отправлено 0$/;
// Токен бота попадает в текст сетевых ошибок вместе с адресом.
const SECRET = /\d{6,}:[\w-]{30,}|glpat-[\w-]+|(?<=Bearer )\S+/g;
// Начало и итог дела нужны каждый раз: по ним видно, сколько раз за него брались.
const STEP = /(^| )дело \S+(…$| (готово|ждёт|не вышло|остановлено) )/;

const files = (root) => {
  try {
    return readdirSync(dir(root)).filter((f) => FILE_RE.test(f)).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
};

export function pruneUpLogs(root, now) {
  for (const f of files(root)) if (FILE_RE.exec(f)[1] < oldest(now, KEEP_DAYS)) rmSync(path.join(dir(root), f), { force: true });
}

// Лог процесса: печатает как раньше и оставляет в файле короткую строку.
// Повтор той же строки в течение часа не пишем, а считаем: через час или при выходе уходит одна строка «… ×12».
export function upLog(name, print, { root = STATE_ROOT, now = Date.now, onExit = (fn) => process.on('exit', fn) } = {}) {
  const seen = new Map(); // строка → когда записана и сколько повторов с тех пор
  let day = null;
  let broken = false;
  const write = (at, text) => {
    try {
      if (day !== dayOf(at)) {
        mkdirSync(dir(root), { recursive: true });
        pruneUpLogs(root, at);
        day = dayOf(at);
      }
      appendFileSync(path.join(dir(root), `up-${day}.log`), `${timeOf(at)} ${name} ${text}\n`);
      broken = false;
    } catch (err) {
      // Полный диск не должен останавливать работу.
      if (!broken) print(`журнал не пишется: ${err.message}`);
      broken = true;
    }
  };
  // Замолчавшая строка уходит из памяти вместе со счётом своих повторов.
  const flush = (at, all) => {
    for (const [text, s] of seen) {
      if (!all && at - s.at < HOUR) continue;
      seen.delete(text);
      if (s.times) write(at, `${text} ×${s.times}`);
    }
  };
  onExit(() => flush(now(), true));
  return (message) => {
    print(message);
    const text = truncate(String(message).trim().split('\n')[0].replace(/^\d{2}:\d{2}:\d{2} /, '').replace(SECRET, '***'), 220);
    if (!text || NOISE.test(text)) return;
    const at = now();
    flush(at, false);
    const s = seen.get(text);
    if (s && !STEP.test(text)) {
      s.times += 1;
      return;
    }
    seen.set(text, { at, times: 0 });
    write(at, text);
  };
}

export function readUpLog({ root = STATE_ROOT, days = 1, now = Date.now() } = {}) {
  const list = files(root).filter((f) => FILE_RE.exec(f)[1] >= oldest(now, days));
  return list.map((f) => `${days > 1 ? `== ${FILE_RE.exec(f)[1]}\n` : ''}${readFileSync(path.join(dir(root), f), 'utf8').trimEnd()}`).join('\n');
}
