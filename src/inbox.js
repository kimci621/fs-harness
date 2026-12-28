import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliError } from './errors.js';
import { limitUntil } from './limits.js';
import { truncate } from './format.js';

// Входящие в одном месте: Mattermost, Jira, Gmail, встречи и лимиты Claude.
// Всё состояние лежит в <state>/inbox/<источник>.json, клиенты (плагин Pi) своего не держат.
export const SOURCES = ['mattermost', 'jira', 'gmail', 'calendar', 'usage'];
export const REMIND_MIN = [15, 10, 5, 1];
const DAY = 86_400_000;

const file = (root, name) => path.join(root, 'inbox', `${name}.json`);

export function readState(root, name) {
  try {
    return JSON.parse(readFileSync(file(root, name), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

export function writeState(root, name, value) {
  mkdirSync(path.join(root, 'inbox'), { recursive: true });
  const tmp = `${file(root, name)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file(root, name));
}

// Счёт как у бейджа Mattermost: лички и упоминания числом, остальное непрочитанное - точкой (other).
export async function mattermostUnread(mm) {
  const [config, prefs, teams] = await Promise.all([
    mm.api('/config/client?format=old'), mm.api('/users/me/preferences/display_settings'), mm.teams(),
  ]);
  const mode = config.CollapsedThreads;
  const pref = prefs.find((p) => p.name === 'collapsed_reply_threads')?.value;
  const crt = mode === 'always_on' || (mode === 'default_on' && pref !== 'off') || (mode === 'default_off' && pref === 'on');
  const seen = new Set();
  let count = 0;
  let other = false;
  for (const [i, team] of teams.entries()) {
    const [channels, members, threads] = await Promise.all([
      mm.myChannels(team.id),
      mm.api(`/users/me/teams/${team.id}/channels/members`),
      // Треды личек приходят в каждой команде: берём их один раз.
      crt ? mm.api(`/users/me/teams/${team.id}/threads?unread=true&per_page=1&excludeDirect=${i > 0}`) : null,
    ]);
    const mine = new Map(members.map((m) => [m.channel_id, m]));
    for (const c of channels) {
      const m = mine.get(c.id);
      if (!m || seen.has(c.id)) continue;
      seen.add(c.id);
      count += crt ? m.mention_count_root : m.mention_count;
      if (m.notify_props?.mark_unread !== 'mention') {
        other ||= crt ? c.total_msg_count_root > m.msg_count_root : c.total_msg_count > m.msg_count;
      }
    }
    count += threads?.total_unread_mentions ?? 0;
    other ||= (threads?.total_unread_threads ?? 0) > 0;
  }
  return { count, other, items: [] };
}

const FIELDS = {
  status: 'Статус', assignee: 'Исполнитель', priority: 'Приоритет', duedate: 'Срок', Sprint: 'Спринт', summary: 'Название',
  labels: 'Метки', 'Fix Version': 'Релиз', Attachment: 'Вложение', Link: 'Связь',
};
// Служебное: порядок на доске и учёт времени.
const NOISE = new Set(['Rank', 'timeestimate', 'timeoriginalestimate', 'timespent', 'WorklogId']);
const LONG = { description: 'Изменено описание' };

const change = (i) => LONG[i.field] ?? truncate(`${FIELDS[i.field] ?? i.field}: ${i.fromString || 'пусто'} → ${i.toString || 'пусто'}`, 200);

// was - чтобы увидеть и то, что задачу с меня сняли. Глубина - от отметки, а не фиксированная.
export const feedJql = (selfFields = [], readAt, now) => {
  const mine = ['assignee = currentUser()', 'assignee was currentUser()', ...selfFields.map((f) => `"${f.replaceAll('"', '\\"')}" = currentUser()`)];
  return `(${mine.join(' OR ')}) AND updated >= -${Math.ceil((now - readAt) / DAY) + 1}d ORDER BY updated DESC`;
};

// Колокольчик Jira по API-токену пуст, поэтому лента своя: что другие сделали в моих задачах после readAt.
export async function jiraUnread(jira, { baseUrl, selfFields, readAt, now = Date.now() }) {
  const base = baseUrl.replace(/\/+$/, '');
  const me = (await jira.myself()).accountId;
  const issues = [];
  let cursor;
  do {
    const page = await jira.searchJql({ jql: feedJql(selfFields, readAt, now), fields: ['summary', 'updated'], max: 100, cursor });
    issues.push(...page.issues);
    cursor = page.cursor;
  } while (cursor);
  const items = [];
  for (const { key, fields } of issues.filter((i) => Date.parse(i.fields.updated) > readAt)) {
    const [{ comments = [] }, history] = await Promise.all([
      jira.api(`/rest/api/2/issue/${key}/comment?orderBy=-created&maxResults=100`), jira.changelog(key),
    ]);
    const add = (id, author, at, text, url = `${base}/browse/${key}`) => {
      if (author?.accountId !== me && Date.parse(at) > readAt) {
        items.push({ id: `${key}:${id}`, title: `${key} ${fields.summary}`, from: author?.displayName ?? 'Jira', text, at: Date.parse(at), url });
      }
    };
    for (const c of comments) add(`c${c.id}`, c.author, c.created, truncate(c.body, 200), `${base}/browse/${key}?focusedCommentId=${c.id}`);
    for (const h of history) {
      const changes = h.items.filter((i) => !NOISE.has(i.field)).map(change);
      if (changes.length) add(`h${h.id}`, h.author, h.created, changes.join('; '));
    }
  }
  items.sort((a, b) => b.at - a.at);
  return { count: items.length, items };
}

// Напоминания считаем здесь, клиент только показывает их в срок.
export const reminders = (meetings, dismissed = {}) => meetings.flatMap((m) => REMIND_MIN.map((minutes) => {
  const id = `${m.id}@${m.at}#${minutes}`;
  return { id, minutes, at: m.at - minutes * 60_000, meeting: m.id, dismissed: id in dismissed };
}));

// Закрытое напоминание больше не показывать; храним сутки, дольше они не живут.
export function dismiss(root, id, now = Date.now()) {
  const kept = Object.entries(readState(root, 'dismissed')).filter(([, at]) => now - at < DAY);
  writeState(root, 'dismissed', { ...Object.fromEntries(kept), [id]: now });
}

// «Current session: 14% used · 52m of 5h · resets Dec 28 at 2:40pm (Europe/Moscow)»
export function parseUsage(text, now = Date.now()) {
  const limits = [...text.matchAll(/^Current (session|week)(?: \(([^)]+)\))?: (\d+)% used(.*)$/gm)].map(([, kind, model, used, tail]) => ({
    id: model ? `${kind}:${model}` : kind,
    title: kind === 'session' ? '5 часов' : model === 'all models' ? 'Неделя' : `Неделя, ${model}`,
    used: Number(used),
    // Год limitUntil не разбирает, а ближайшую дату без него находит верно. Незнакомый формат - срок неизвестен.
    resets: /resets .*\d(?::\d{2})?\s*(?:am|pm)\b/i.test(tail) ? limitUntil(tail.replace(/,\s*\d{4}/, ''), now) : null,
  }));
  if (!limits.length) throw new CliError(`claude /usage ответил без лимитов: ${truncate(text.trim(), 200) || 'пусто'}`, 1, 'api_failed');
  return limits;
}

// Штатная команда claude: лимит не тратит. Хуки и MCP выключены, сессия не сохраняется.
const runUsage = () => new Promise((resolve, reject) => {
  const child = execFile('claude', ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'],
    { cwd: tmpdir(), timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new CliError(`claude /usage не ответил: ${truncate(err.message, 200)}`, 1, 'api_failed'));
      try {
        resolve(String(JSON.parse(stdout).result));
      } catch (parseErr) {
        reject(new CliError(`claude /usage ответил не JSON: ${parseErr.message}`, 1, 'api_failed'));
      }
    });
  child.stdin.end();
});

const LOAD = {
  mattermost: ({ ctx }) => mattermostUnread(ctx.mm()),
  jira: async ({ ctx, root, now }) => {
    // Первый запуск: показываем последние сутки, а не две недели истории.
    const { readAt = now - DAY } = readState(root, 'jira');
    return { readAt, ...await jiraUnread(ctx.jira(), { baseUrl: ctx.cfg.jira.baseUrl, selfFields: ctx.cfg.taskFlow?.selfFields, readAt, now }) };
  },
  gmail: ({ ctx }) => ctx.google().unreadMail(),
  calendar: async ({ ctx, root, now }) => {
    const items = await ctx.google().todayMeetings(now);
    return { count: items.length, items, reminders: reminders(items, readState(root, 'dismissed')) };
  },
  usage: async ({ now, usage = runUsage }) => ({ limits: parseUsage(await usage(), now) }),
};

// Сбой одного источника остальных не прячет: у него ok:false и последние данные с их временем.
export async function loadSource(name, deps) {
  const { root, now = Date.now() } = deps;
  try {
    const data = await LOAD[name]({ ...deps, now });
    // Пока грузили, другой процесс мог отметить прочитанным: его отметка новее.
    if (name === 'jira' && (readState(root, name).readAt ?? 0) > data.readAt) return { ok: true, ...readState(root, name) };
    const state = { at: now, ...data };
    writeState(root, name, state);
    return { ok: true, ...state };
  } catch (err) {
    const last = readState(root, name);
    // Начавшиеся встречи убираем и без связи: список обещает только будущие.
    if (name === 'calendar' && last.items) {
      last.items = last.items.filter((m) => m.at > now);
      last.count = last.items.length;
    }
    return { ok: false, error: { code: err.code ?? 'error', message: err.message }, ...last };
  }
}

// Прочитано то, что человек видел: before - время показанного ему списка, без него - последнего сохранённого.
export async function markRead(name, { ctx, root, before }) {
  const seenAt = before ?? readState(root, name).at;
  if (!seenAt) throw new CliError(`Сначала получи список: fsh inbox ${name}.`, 1, 'usage');
  const mailed = name === 'gmail' ? await ctx.google().markMailRead(seenAt) : null;
  const state = readState(root, name);
  const all = state.items ?? [];
  const items = all.filter((i) => i.at > seenAt);
  writeState(root, name, { ...state, count: items.length, items, ...(name === 'jira' ? { readAt: Math.max(seenAt, state.readAt ?? 0) } : {}) });
  return mailed ?? all.length - items.length;
}
