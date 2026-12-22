import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { keyFromBranch } from './jira.js';
import { escapeHtml } from './tgbot.js';
import { truncate } from './format.js';

// Мои задачи в Jira: вернули из ревью или теста, написали комментарий, ушли коммиты после сдачи.
const file = (stateRoot) => path.join(stateRoot, 'jira-watch.json');
const KEEP_MS = 90 * 86_400_000;

function read(stateRoot) {
  try {
    return JSON.parse(readFileSync(file(stateRoot), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

function write(stateRoot, all) {
  mkdirSync(stateRoot, { recursive: true });
  const tmp = `${file(stateRoot)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all));
  renameSync(tmp, file(stateRoot));
}

// Где задача на пути к проду: 1 - в работе или раньше, 2 - ревью, 3 - тест, 4 - ждёт релиза, 5 - закрыта.
export function stage(status) {
  if (status.statusCategory?.key === 'done') return 5;
  if (/релиз|release/i.test(status.name)) return 4;
  if (/тест|test|\bqa\b/i.test(status.name)) return 3;
  return /ревью|review/i.test(status.name) ? 2 : 1;
}

// Задача в тесте часто назначена уже не на меня: ищем и по полю ответственного разработчика.
export const mineJql = (selfFields = []) =>
  `(${['assignee', ...selfFields.map((f) => `"${f.replaceAll('"', '\\"')}"`)].map((f) => `${f} = currentUser()`).join(' OR ')}) AND updated >= -14d ORDER BY updated DESC`;

async function myIssues(j, selfFields) {
  const all = [];
  let cursor;
  do {
    const page = await j.searchJql({ jql: mineJql(selfFields), fields: ['summary', 'status', 'updated'], max: 100, cursor });
    all.push(...page.issues);
    cursor = page.cursor;
  } while (cursor);
  return all;
}

// Один опрос. rows - мои MR из снимков: по ним видно коммиты после сдачи.
// Задачу видим впервые - только запоминаем. say упал - состояние задачи не двигаем, скажем в следующий раз.
export async function pollJira({ ctx, cfg, rows = [], stateRoot, say, now = Date.now() }) {
  const j = ctx.jira();
  const base = cfg.jira.baseUrl.replace(/\/+$/, '');
  const all = read(stateRoot);
  const state = (all[base] ??= {});
  const me = (await j.myself()).accountId;
  let told = 0;
  try {
    for (const { key, fields } of await myIssues(j, cfg.taskFlow?.selfFields)) {
      const was = state[key];
      const commit = rows.find((r) => r.own_sha && keyFromBranch(r.branch) === key)?.own_sha ?? null;
      const next = { status: fields.status.name, stage: stage(fields.status), updated: fields.updated, comment: was?.comment ?? null, commit, seen: now };
      const lines = [];
      if (was && was.updated !== fields.updated) {
        const { comments = [] } = (await j.api(`/rest/api/2/issue/${key}/comment?orderBy=-created&maxResults=100`)) ?? {};
        // Комментарии ещё не читали - отсчёт от прошлого изменения задачи, дальше по номеру последнего.
        const fresh = comments.filter((c) => (was.comment == null ? Date.parse(c.created) > Date.parse(was.updated) : Number(c.id) > was.comment));
        next.comment = Math.max(was.comment ?? 0, ...comments.map((c) => Number(c.id)));
        for (const c of fresh.reverse()) {
          if (c.author?.accountId !== me && c.author?.accountType !== 'app') lines.push(`💬 ${c.author?.displayName ?? '?'}: ${truncate(c.body, 600)}`);
        }
      }
      if (was && was.stage > 1 && next.stage < was.stage) lines.unshift(`↩️ Вернули: «${was.status}» → «${next.status}»`);
      // Правки после ревью обычны, а тестировщик о новом коде сам не узнает.
      if (was?.commit && commit && was.status === next.status && next.stage >= 3 && commit !== was.commit) {
        lines.push(`⚠️ Задача в статусе «${next.status}», а в ветку ушёл новый код (${commit.slice(0, 8)}). Тестировщик об этом не знает.`);
      }
      if (lines.length) {
        await say(cfg, `<b>${key}</b> ${escapeHtml(fields.summary)}\n${base}/browse/${key}\n\n${lines.map(escapeHtml).join('\n\n')}`);
        told += 1;
      }
      state[key] = next;
    }
  } finally {
    for (const [key, s] of Object.entries(state)) if (now - s.seen > KEEP_MS) delete state[key];
    write(stateRoot, all);
  }
  return { told };
}
