import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ciFixAction } from './actions/ci-fix.js';
import { cmdMM, findTaskPost } from './commands/mm.js';
import { expandHome } from './config.js';
import { CliError } from './errors.js';
import { UNTIL_ANSWER } from './asks.js';
import { keyFromBranch } from './jira.js';
import { runActionCLI } from './engine.js';
import { escapeHtml } from './tgbot.js';
import { dayMonth, untilWork, workdaysBetween } from './workdays.js';

// Дела по моим MR кроме конфликта и тредов: красный CI и молчащий ревьюер.
// Сделанное узнаётся по отпечатку: тот же пайплайн или тот же срок второй раз не берётся.
const MAX_REMINDS = 3;

// Который раз напоминать прямо сейчас; 0 - рано или незачем.
export function remindTurn(row, { remindDays = 0, now = Date.now() } = {}) {
  const waits = remindDays > 0 && row.moved_at && !row.stale && row.approved === false
    && !row.threads.length && !row.files?.length && row.pipeline?.status !== 'failed';
  return waits ? Math.min(MAX_REMINDS, Math.floor(workdaysBetween(row.moved_at, now) / remindDays)) : 0;
}

export function mrWork(row, { remindDays, now } = {}) {
  const jobs = [];
  if (row.pipeline?.status === 'failed' && !row.pipeline_stale && !row.stale) jobs.push({ kind: 'ci', lane: 'mr', print: String(row.pipeline.id) });
  const turn = remindTurn(row, { remindDays, now });
  if (turn) jobs.push({ kind: 'remind', lane: 'chat', print: `${row.moved_at}:${turn}`, turn });
  return jobs;
}

export async function ciJob(job, { cfg, ctx, signal, stateRoot }, { run = runActionCLI } = {}) {
  const res = await run(ciFixAction, ctx, [String(job.iid)], {
    cfg, projectDir: expandHome(cfg.projectDir), agent: cfg.agent, yes: true, json: true, asObject: true,
    noApprovals: true, gates: true, signal, limitsRoot: stateRoot,
  });
  const title = escapeHtml(job.title);
  if (res.hand_to_human) return { text: `🙋 CI красный, сам не починил: ${title}\n${escapeHtml(res.reason)}`, result: { ci: 'human' }, toast: true };
  if (res.retried) return { text: `🔁 CI упал не из-за кода, перезапустил ${res.retried.map(escapeHtml).join(', ')}: ${title}\n${job.url}`, result: { ci: 'retried' } };
  if (res.skipped) return { result: { ci: 'skipped' } };
  return { text: `🔧 Починил CI (${res.failed_jobs.map(escapeHtml).join(', ')}): ${title}\n${job.url}`, result: { ci: 'fixed' } };
}

// Реплика ревьюеру в тред сдачи. Состояние MR читаем заново: пока дело ждало утра, его могли посмотреть.
export async function remindJob(job, { ctx, now }, { find = findTaskPost, mm = cmdMM } = {}) {
  const wait = untilWork(now());
  if (wait) throw Object.assign(new CliError('жду рабочего времени', 1, 'off_hours'), { postpone: true, retry_after: Math.ceil(wait / 1000) });
  const [mr, approvals] = [await ctx.g.getMR(ctx.repo, job.iid), await ctx.g.getApprovals(ctx.repo, job.iid)];
  if (mr.state !== 'opened' || mr.draft || approvals?.approved) return { result: { remind: 'not_needed' } };
  const title = `!${job.iid} ${escapeHtml(mr.title)}`;
  const since = dayMonth(Number(String(job.print).split(':')[0]));
  const key = keyFromBranch(mr.source_branch);
  const root = key ? (await find(ctx, key, { iid: job.iid, deep: true })).root : null;
  if (!root) return { text: `🙋 ${title} ждёт ревью с ${since}, а своего поста о нём в канале ревью я не нашёл. Напомни сам: ${mr.web_url}`, result: { remind: 'no_thread' } };
  // Логины GitLab и Mattermost совпадают не у всех: зовём только тех, кто в чате есть.
  const logins = (mr.reviewers ?? []).map((r) => r.username);
  const known = logins.length ? ((await ctx.mm().usersByUsernames(logins)) ?? []).map((u) => `@${u.username}`) : [];
  const text = `${known.length ? `${known.join(' ')} н` : 'Н'}апоминаю про ревью, MR ждёт с ${since}: ${mr.web_url}`;
  const sent = await mm(ctx, ['reply', key, text], { yes: true, asObject: true, iid: job.iid, deep: true });
  const last = job.turn >= MAX_REMINDS ? ' Это третий раз, дальше сам не напоминаю.' : '';
  return { text: `🔔 Напомнил про ревью ${title}: ${sent.post_url ?? mr.web_url}.${last}`, result: { remind: 'sent' } };
}

const CLOSE = 'Закрыть MR';

// Что владелец велел не трогать. Свой файл, а не поле дела: дело живёт месяц, а «больше не напоминать» - навсегда.
const mutedFile = (root) => path.join(root, 'remind-muted.json');
const muted = (root) => (existsSync(mutedFile(root)) ? JSON.parse(readFileSync(mutedFile(root), 'utf8')) : []);

// Поста о сдаче нет: скорее всего, его удалили вместе с задачей. Закрывает MR только кнопка владельца.
export async function remindOrAsk(job, api, deps) {
  const { ctx, ask, stateRoot } = api;
  const id = `${ctx.repo}!${job.iid}`;
  if (muted(stateRoot).includes(id)) return { result: { remind: 'muted' } };
  const res = await remindJob(job, api, deps);
  if (res.result.remind !== 'no_thread') return res;
  const { answer } = await ask({
    // Срок напоминания в ключе: MR открыли снова - прежнее «закрыть» не действует.
    ...UNTIL_ANSWER, key: `no-post:${job.print}`, options: [CLOSE, 'Оставить и больше не напоминать'],
    text: `MR ждёт ревью, а твоего поста о нём в канале ревью нет. Если его удалили, MR можно закрыть.\n${job.url}`,
  });
  if (answer === CLOSE) {
    await ctx.g.updateMR(ctx.repo, job.iid, { state_event: 'close' });
    return { text: `🗑 Закрыл ${escapeHtml(job.title)}: ${job.url}`, result: { remind: 'closed' } };
  }
  writeFileSync(`${mutedFile(stateRoot)}.tmp`, JSON.stringify([...muted(stateRoot), id]));
  renameSync(`${mutedFile(stateRoot)}.tmp`, mutedFile(stateRoot));
  return { result: { remind: 'muted' } };
}
