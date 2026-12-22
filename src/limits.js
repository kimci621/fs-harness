import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STATE_ROOT } from './pause.js';
import { DEFAULTS } from './config.js';
import { CliError } from './errors.js';

// Лимит провайдера: узнать по тексту, посчитать время сброса и помнить его между процессами.
// Без этого каждый следующий ран упирался в тот же лимит и сгорал впустую.
const PLAN_RE = /hit your (?:[\w-]+ )?limit|usage limit reached/i;
// 429 после «файл.js:» - номер строки, а не код ответа.
const LIMIT_RE = /rate[ _-]?limit|too many requests|(?<!\w|\.\w+:)429(?!\w)|(?<!\w)overloaded/i;

export const isPlanLimit = (text) => PLAN_RE.test(String(text ?? ''));
export const isLimitText = (text) => isPlanLimit(text) || LIMIT_RE.test(String(text ?? ''));

// Строка с лимитом из всего вывода: в сообщение человеку нужна она, а не весь поток.
export const limitLine = (text) => (String(text ?? '').split('\n').find(isLimitText) ?? '').replace(/^💬\s*/, '').trim().slice(0, 200);

const DEFAULT_WAIT_MS = 30 * 60_000;
// Месячный лимит за полчаса не вернётся, а срок в тексте не назван.
const MONTHLY_WAIT_MS = 6 * 3600_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Сдвиг пояса в мс на момент ts: Intl знает переходы, своей таблицы не нужно.
function zoneOffset(ts, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(ts).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
}

// «resets 9am (Europe/Moscow)», «resets Dec 25 at 9am (…)» → момент времени.
function resetAt(text, now) {
  const m = /resets\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([\w/+-]+)\))?/i.exec(text);
  if (!m) return null;
  const [, mon, day, h, min, half, zone] = m;
  const timeZone = zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  let offset;
  try {
    offset = zoneOffset(now, timeZone);
  } catch {
    return null; // незнакомый пояс - срока не знаем
  }
  const local = new Date(now + offset);
  const hour = (Number(h) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : local.getUTCMonth();
  if (month < 0) return null;
  const at = (year, d) => Date.UTC(year, month, d, hour, Number(min ?? 0)) - offset;
  if (!mon) {
    const today = at(local.getUTCFullYear(), local.getUTCDate());
    return today > now ? today : at(local.getUTCFullYear(), local.getUTCDate() + 1);
  }
  const thisYear = at(local.getUTCFullYear(), Number(day));
  return thisYear > now ? thisYear : at(local.getUTCFullYear() + 1, Number(day));
}

// До какого момента не ходить к провайдеру.
export function limitUntil(text, now = Date.now()) {
  const s = String(text ?? '');
  const reset = resetAt(s, now);
  if (reset) return reset;
  const after = /retry.?(?:after|in)\s*:?\s*(\d+)\s*(s|m(?!s))/i.exec(s);
  if (after) return now + Number(after[1]) * (after[2].toLowerCase() === 'm' ? 60_000 : 1000);
  return now + (/monthly/i.test(s) ? MONTHLY_WAIT_MS : DEFAULT_WAIT_MS);
}

// Чей лимит кончился. Подписка claude одна на все профили без своего адреса.
export function limitKey(cfg, name) {
  const p = cfg?.agents?.[name] ?? DEFAULTS.agents[name] ?? {};
  return p.env?.ANTHROPIC_BASE_URL ?? p.family ?? 'claude';
}

// Ошибка лимита одного вида у агента и судьи: временная, со сроком повтора.
export function limitError(message, text, code, now = Date.now()) {
  const until = limitUntil(text, now);
  return Object.assign(new CliError(message, 1, code), { transient: true, limit_until: until, retry_after: Math.ceil((until - now) / 1000) });
}

const file = (root) => path.join(root, 'limits.json');

export function readLimits(root = STATE_ROOT) {
  try {
    return JSON.parse(readFileSync(file(root), 'utf8'));
  } catch {
    return {}; // нет файла или битый - лимитов не помним, первый же ран запишет заново
  }
}

export function rememberLimit(key, { until, text }, { root = STATE_ROOT, now = Date.now() } = {}) {
  mkdirSync(root, { recursive: true });
  const all = { ...readLimits(root), [key]: { until, text: String(text ?? '').slice(0, 300), at: now } };
  const tmp = `${file(root)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
  renameSync(tmp, file(root));
}

export function activeLimit(key, { root = STATE_ROOT, now = Date.now() } = {}) {
  const l = readLimits(root)[key];
  return l && l.until > now ? l : null;
}

// Лимит уже известен по прошлому рану - не запускаем: попытка только сгорит. Без root ничего не помним.
export function assertNoLimit(key, code, { root, now = Date.now() } = {}) {
  const l = root ? activeLimit(key, { root, now }) : null;
  if (!l) return;
  throw Object.assign(new CliError(`Лимит провайдера ещё не сброшен: ${l.text}`, 1, code), {
    transient: true, known: true, limit_until: l.until, retry_after: Math.ceil((l.until - now) / 1000),
  });
}
