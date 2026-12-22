import { existsSync, readFileSync } from 'node:fs';
import { EXEC_AGENT, implementAction } from './actions/implement.js';
import { readRun } from './agent/journal.js';
import { sayInThread } from './auto-chat.js';
import { stage } from './auto-jira.js';
import { autoJobs, patchJob, putJob } from './auto-queue.js';
import { cmdJira, issueUrl } from './commands/jira.js';
import { branchFor, cmdTask, moveOnStart, notReady } from './commands/task.js';
import { expandHome } from './config.js';
import { runActionCLI } from './engine.js';
import { epicOf } from './epics.js';
import { CliError } from './errors.js';
import { truncate } from './format.js';
import { fieldByName, fieldIdByName, fieldText } from './jira.js';
import { renderTemplate } from './prompts.js';
import { jsonFrom, runSkill } from './skill-run.js';
import { escapeHtml } from './tgbot.js';
import { dayMonth, untilWork } from './workdays.js';

// Новая задача от Jira до ревью: приём → код и проверки владельца → зелёный CI → сдача.
const MIN = 60_000;
const INTAKE_MS = 60 * MIN;
const INTAKE_ROUNDS = 3;
// Вопрос без варианта по умолчанию ждёт владельца, а не сутки: он может быть в отпуске.
const ANSWER_HOURS = 14 * 24;
const CI_WAIT_MS = 24 * 60 * MIN;
// Приёмка сказала «нет»: повтор с нуля сжёг бы ещё час работы с тем же исходом.
const REFUSED = new Set(['judge_rejected', 'gates_red']);
// Продолжать нечего: ран убрали или он упал так, что проще начать заново.
const NO_RESUME = new Set(['run_not_found', 'run_not_resumable', 'resume_not_applicable']);

const wait = (why, ms) => Object.assign(new CliError(why, 1, 'waiting'), { postpone: true, retry_after: Math.ceil(ms / 1000) });
const day = (ms) => `${dayMonth(ms)}.${new Date(ms).getFullYear()}`;

// Взять новые задачи владельца по фильтру auto.tasks, не больше auto.tasksPerDay в сутки на все проекты.
export async function pickTasks({ ctx, cfg, stateRoot, now = Date.now() }) {
  const { tasks, tasksPerDay } = cfg.auto;
  const today = day(now);
  let left = tasks ? tasksPerDay - autoJobs(stateRoot, { now }).filter((j) => j.kind === 'task' && j.day === today).length : 0;
  if (left <= 0) return [];
  const { issues } = await ctx.jira().searchJql({
    jql: `project = "${cfg.jira.projectKey}" AND assignee = currentUser() AND statusCategory = "To Do" AND issuetype != Epic AND (${tasks}) ORDER BY Rank ASC`,
    fields: ['summary'], max: 100,
  });
  const picked = [];
  for (const { key, fields } of issues) {
    if (left <= 0) break;
    const job = { key: `task:${key}`, kind: 'task', lane: 'long', project: cfg.activeProject, issue: key, title: `${key} ${fields.summary}`, print: 'jira', day: today };
    if (!putJob(stateRoot, job, { now, fresh: false })) continue; // уже делали или делаем
    picked.push(key);
    left -= 1;
  }
  return picked;
}

// Приём скиллом владельца. Возвращает { passport } или { stop: почему задачу не берём }.
async function intake({ key, projectDir, at, save, ask, signal }, skill) {
  while (true) {
    const answers = [];
    for (const [i, q] of (at.questions ?? []).entries()) {
      const { answer } = await ask({
        key: `intake-${at.started_at}-${at.round}-${i}`, text: q.text, options: q.options ?? [], fallback: q.default ?? null,
        ...(q.default == null ? { hours: ANSWER_HOURS } : {}),
      });
      if (!answer) return { stop: `не дождался ответа на вопрос «${q.text}»` };
      answers.push(`- ${q.text}\n  Ответ: ${answer}`);
    }
    if ((at.round ?? 0) >= INTAKE_ROUNDS) return { stop: `за ${INTAKE_ROUNDS} захода вопросы не кончились, разбери задачу сам` };
    const { text: prompt } = renderTemplate('task-intake', { key, answers: answers.join('\n') });
    const res = jsonFrom(await skill({ prompt, cwd: projectDir, timeoutMs: INTAKE_MS, signal }));
    if (!res.ready && !res.questions?.length) return { stop: res.why || 'приём не закрыт, причину скилл не назвал' };
    if (res.ready) {
      if (!existsSync(res.passport ?? '')) throw new CliError(`Приём ${key} закрыт, а паспорта нет: ${res.passport}`, 1, 'intake_empty');
      if (!/^status:\s*dev\b/m.test(readFileSync(res.passport, 'utf8'))) throw new CliError(`Приём ${key} закрыт на словах, а в паспорте статус другой: ${res.passport}`, 1, 'intake_empty');
      return { passport: res.passport };
    }
    save({ round: (at.round ?? 0) + 1, questions: res.questions });
  }
}

// Код в отдельном worktree. Прерванный ран (лимит, остановка демона) продолжаем с того же места.
async function build({ key, cfg, ctx, projectDir, target, at, save, signal, stateRoot }, { run, agentOf }) {
  const opts = { cfg, projectDir, yes: true, json: true, asObject: true, noApprovals: true, gates: true, signal, limitsRoot: stateRoot };
  if (at.run) {
    try {
      return await run(implementAction, ctx, [], { ...opts, resumeOf: at.run, agent: agentOf(at.run) });
    } catch (err) {
      if (!NO_RESUME.has(err.code)) throw err;
      save({ run: null });
    }
  }
  return run(implementAction, ctx, [key], { ...opts, target, passport: at.passport, agent: EXEC_AGENT });
}

export async function taskJob(job, { cfg, ctx, signal, stateRoot, ask, now }, { skill = runSkill, run = runActionCLI, task = cmdTask, jira = cmdJira, agentOf = (id) => readRun(id).meta.agent } = {}) {
  const key = job.issue;
  const { g, repo } = ctx;
  const j = ctx.jira();
  const url = issueUrl(ctx, key);
  const projectDir = expandHome(cfg.projectDir);
  // Сделанное помнится, пока дело не закрыто: повторная просьба из чата не начинает задачу заново.
  const at = job.at && !job.at.over ? { ...job.at } : { started_at: now() };
  const save = (patch) => patchJob(stateRoot, job.key, { at: Object.assign(at, patch) });
  const issue = await j.issue(key);
  const title = `${key} ${issue.fields.summary}`;
  const stop = (why) => {
    save({ over: true });
    return { text: `🙋 ${escapeHtml(title)}\nСам не доведу: ${escapeHtml(truncate(why, 1500))}\n${url}`, result: { task: 'human' } };
  };

  const branch = branchFor(key, cfg.branchPattern);
  if (!at.mr) {
    const [open] = (await g.listOpenMRs(repo, { source_branch: branch })) ?? [];
    // Ран дошёл до MR, а записать это не успели.
    if (open && at.coding) save({ mr: open.iid, pushed_at: now() });
    else if (open) return stop(`по ней уже есть MR ${open.web_url}`);
    else {
      const like = await g.api(repo, `/repository/branches?per_page=100&search=${encodeURIComponent(branch)}`);
      if (like?.some((b) => b.name === branch)) return stop(`ветка ${branch} уже есть в origin, а MR из неё нет. Кто-то её делает`);
    }
  }

  if (!at.mr && !at.passport) {
    if (issue.fields.assignee?.accountId !== (await j.myself()).accountId) return stop('она назначена не на тебя. Назначь на себя и попроси ещё раз');
    if (stage(issue.fields.status) > 1) return stop(`она уже в статусе «${issue.fields.status.name}»`);
    const res = await intake({ key, projectDir, at, save, ask, signal }, skill);
    if (res.stop) return stop(res.stop);
    save({ passport: res.passport });
  }

  if (!at.mr) {
    if (!at.coding) {
      await moveOnStart(ctx, key, issue.fields.status.name);
      save({ coding: true });
    }
    const target = epicOf(stateRoot, cfg.activeProject, key)?.branch ?? cfg.targetBranch;
    try {
      const res = await build({ key, cfg, ctx, projectDir, target, at, save, signal, stateRoot }, { run, agentOf });
      save({ mr: res.mr.iid, fields: res.fields ?? {}, pushed_at: now() });
    } catch (err) {
      if (err.run) save({ run: err.run });
      if (REFUSED.has(err.code)) return stop(err.message);
      throw err;
    }
  }

  // Заполненное человеком не трогаем.
  for (const [name, value] of Object.entries(at.fields ?? {})) {
    if (fieldIdByName(issue, name) && !fieldText(fieldByName(issue, name))) await jira(ctx, ['field', key, name, value], { yes: true, asObject: true });
  }

  // Красный CI, конфликт и треды бота чинят обычные дела этого MR, здесь только ждём.
  const mr = await g.getMR(repo, at.mr);
  if (mr.state !== 'opened') return stop(`MR уже ${mr.state === 'merged' ? 'влит' : 'закрыт'}: ${mr.web_url}`);
  const why = notReady(mr);
  if (why) {
    if (now() - at.pushed_at > CI_WAIT_MS) return stop(`код готов, но MR сутки не доходит до зелёного (${why}): ${mr.web_url}`);
    throw wait(why, 5 * MIN);
  }
  const off = untilWork(now());
  if (off) throw wait('сдам в рабочее время', off);
  try {
    await task(ctx, ['submit', key], { yes: true, asObject: true, projectDir });
  } catch (err) {
    // Правило владельца: сдача упала - показать ошибку и остановиться, руками цепочку не собирать.
    return stop(`код готов, а сдача не прошла: ${err.message}\n${mr.web_url}`);
  }
  save({ over: true });
  if (job.chat) await sayInThread(ctx, job.chat, `Сделал, MR в ревью: ${mr.web_url}`);
  return { text: `✅ ${escapeHtml(title)}\nСделал и отправил в ревью: ${mr.web_url}`, result: { task: 'submitted', mr: mr.web_url } };
}
