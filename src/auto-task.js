import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { EXEC_AGENT, implementAction } from './actions/implement.js';
import { EXEC_AGENT as FIX_AGENT, isBackend, urgentFixAction } from './actions/urgent-fix.js';
import { readRun } from './agent/journal.js';
import { cantDo, issueFromChat, sayInThread } from './auto-chat.js';
import { stage } from './auto-jira.js';
import { autoJobs, putJob, recordStep } from './auto-queue.js';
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
const REFUSED = new Set(['judge_rejected', 'gates_red', 'rules_committed', 'issue_taken']);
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
async function intake({ key, urgent, projectDir, at, save, ask, signal }, skill) {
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
    const { text: prompt } = renderTemplate('task-intake', { key, answers: answers.join('\n'), urgent: urgent ? 'да' : '' });
    const res = jsonFrom(await skill({ prompt, cwd: projectDir, timeoutMs: INTAKE_MS, signal }));
    if (!res.ready && !res.questions?.length) return { stop: res.why || 'приём не закрыт, причину скилл не назвал' };
    if (res.ready) {
      // Путь назвала модель: чужой файл в промпт исполнителя не пускаем.
      if (path.basename(res.passport ?? '') !== `${key}.md` || !existsSync(res.passport)) throw new CliError(`Приём ${key} закрыт, а паспорта нет: ${res.passport}`, 1, 'intake_empty');
      if (!/^status:\s*dev\b/m.test(readFileSync(res.passport, 'utf8'))) throw new CliError(`Приём ${key} закрыт на словах, а в паспорте статус другой: ${res.passport}`, 1, 'intake_empty');
      return { passport: res.passport };
    }
    await save({ round: (at.round ?? 0) + 1, questions: res.questions });
  }
}

// Действие в отдельном worktree. Прерванный ран (лимит, остановка демона) продолжаем с того же места.
async function build(action, args, more, { cfg, ctx, projectDir, at, save, signal, stateRoot }, { run, agentOf }) {
  const opts = { cfg, projectDir, yes: true, json: true, asObject: true, noApprovals: true, gates: true, signal, limitsRoot: stateRoot };
  try {
    if (at.run) {
      try {
        return await run(action, ctx, [], { ...opts, resumeOf: at.run, agent: agentOf(at.run) });
      } catch (err) {
        if (!NO_RESUME.has(err.code)) throw err;
        await save({ run: null });
      }
    }
    return await run(action, ctx, args, { ...opts, ...more });
  } catch (err) {
    if (err.run) await save({ run: err.run });
    throw err;
  }
}

const agentOfRun = (id) => readRun(id).meta.agent;

export async function taskJob(job, { cfg, ctx, signal, stateRoot, ask, now, log, retryMs }, { skill = runSkill, run = runActionCLI, task = cmdTask, jira = cmdJira, agentOf = agentOfRun } = {}) {
  const key = job.issue;
  const { g, repo } = ctx;
  const j = ctx.jira();
  const url = issueUrl(ctx, key);
  const projectDir = expandHome(cfg.projectDir);
  // Сделанное помнится, пока дело не закрыто: повторная просьба из чата не начинает задачу заново.
  // over - чем кончилось по этой просьбе (rev). Следующая просьба после итога - новая работа.
  const at = job.at && (!job.at.over || job.at.over.rev === job.rev) ? { ...job.at } : { started_at: now() };
  const save = (patch) => recordStep(stateRoot, job, { at: Object.assign(at, patch) }, { signal, log, retryMs });
  const me = (await j.myself()).accountId;
  let issue;
  // Приём и код идут часами: за это время задачу могли отдать другому, а её поля заполнить.
  const mine = async () => {
    issue = await j.issue(key);
    return issue.fields.assignee?.accountId === me;
  };
  const isMine = await mine();
  const title = `${key} ${issue.fields.summary}`;
  // Итог помним до ответа в чат: чат не ответил - повтор только досылает его.
  const finish = async ({ why, mr }) => {
    await save({ over: { rev: job.rev, why, mr } });
    if (job.chat) await sayInThread(ctx, job.chat, mr ? `Сделал, MR в ревью: ${mr}` : cantDo(cfg));
    if (mr) return { text: `✅ ${escapeHtml(title)}\nСделал и отправил в ревью: ${mr}`, result: { task: 'submitted', mr } };
    return { text: `🙋 ${escapeHtml(title)}\nСам не доведу: ${escapeHtml(truncate(why, 1500))}\n${url}`, result: { task: 'human' } };
  };
  const stop = (why) => finish({ why });
  if (at.over) return finish(at.over);

  const taken = 'она назначена не на тебя. Назначь на себя и попроси ещё раз';
  if (!isMine) return stop(taken);

  const branch = branchFor(key, cfg.branchPattern);
  if (!at.mr) {
    const [open] = (await g.listOpenMRs(repo, { source_branch: branch })) ?? [];
    // Ран дошёл до MR, а записать это не успели.
    if (open && at.coding) await save({ mr: open.iid, pushed_at: now() });
    else if (open) return stop(`по ней уже есть MR ${open.web_url}`);
    else {
      const like = await g.api(repo, `/repository/branches?per_page=100&search=${encodeURIComponent(branch)}`);
      if (like?.some((b) => b.name === branch)) return stop(`ветка ${branch} уже есть в origin, а MR из неё нет. Кто-то её делает`);
    }
  }

  if (!at.mr && !at.passport) {
    if (stage(issue.fields.status) > 1) return stop(`она уже в статусе «${issue.fields.status.name}»`);
    const res = await intake({ key, urgent: job.kind === 'fix', projectDir, at, save, ask, signal }, skill);
    if (res.stop) return stop(res.stop);
    await save({ passport: res.passport });
    if (!(await mine())) return stop(taken);
  }

  if (!at.mr) {
    if (!at.coding) {
      await moveOnStart(ctx, key, issue.fields.status.name);
      await save({ coding: true });
    }
    const target = epicOf(stateRoot, cfg.activeProject, key)?.branch ?? cfg.targetBranch;
    try {
      const res = await build(implementAction, [key], { target, passport: at.passport, agent: EXEC_AGENT }, { cfg, ctx, projectDir, at, save, signal, stateRoot }, { run, agentOf });
      await save({ mr: res.mr.iid, fields: res.fields ?? {}, pushed_at: now() });
      if (!(await mine())) return stop(`MR !${res.mr.iid} открыт, но задача уже не твоя: ${taken}`);
    } catch (err) {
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
  // После правки GitLab ещё показывает пайплайн прошлого коммита.
  const why = notReady(mr) ?? (mr.head_pipeline.sha === mr.sha ? null : 'пайплайн прошлого коммита');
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
  return finish({ mr: mr.web_url });
}

// Срочная поломка из чата. Мой открытый MR по этой задаче чиним на месте, остальное идёт путём новой задачи:
// моя, ещё не начатая - по ней, иначе заводим баг.
export async function fixJob(job, api, deps = {}) {
  const { cfg, ctx, signal, stateRoot, log, retryMs } = api;
  const { run = runActionCLI, agentOf = agentOfRun } = deps;
  const projectDir = expandHome(cfg.projectDir);
  if (job.issue) return taskJob(job, api, deps);
  if (isBackend(cfg, projectDir, job)) {
    await sayInThread(ctx, job.chat, cantDo(cfg));
    return { text: `🙋 В чате просят срочно починить бэкенд, сам его не трогаю: ${escapeHtml(truncate(job.chat.text, 600))}`, result: { fix: 'human' } };
  }

  let issue = null;
  if (job.about) {
    const me = (await ctx.g.me())?.username;
    const mrs = (await ctx.g.listOpenMRs(ctx.repo, { source_branch: branchFor(job.about, cfg.branchPattern) })) ?? [];
    if (job.at?.run || mrs.some((m) => m.author?.username === me)) {
      const at = { ...job.at };
      const save = (patch) => recordStep(stateRoot, job, { at: Object.assign(at, patch) }, { signal, log, retryMs });
      const post = { id: job.chat.post, channel_id: job.chat.channel, root_id: job.chat.root, message: job.chat.text };
      const refuse = async (why) => {
        await save({ over: { rev: job.rev, why } });
        await sayInThread(ctx, job.chat, cantDo(cfg));
        return { text: `🙋 Срочную правку по ${job.about} сам не доведу: ${escapeHtml(truncate(why, 1500))}`, result: { fix: 'human' } };
      };
      if (at.over?.rev === job.rev) return refuse(at.over.why);
      let mr;
      try {
        ({ mr } = await build(urgentFixAction, [], {
          post, intent: { taskKey: job.about, backend: false }, agent: cfg.mentions?.fixAgent || FIX_AGENT, stateRoot,
        }, { cfg, ctx, projectDir, at, save, signal, stateRoot }, { run, agentOf }));
      } catch (err) {
        if (!REFUSED.has(err.code)) throw err;
        return refuse(err.message);
      }
      return { text: `✅ Починил по сообщению в чате: ${mr.web_url}`, result: { fix: 'pushed', mr: mr.web_url } };
    }
    const j = ctx.jira();
    const { fields } = await j.issue(job.about);
    if (stage(fields.status) <= 1 && fields.assignee?.accountId === (await j.myself()).accountId) issue = { key: job.about };
  }
  if (!issue) issue = await issueFromChat(job, api, { kind: 'bug', related: job.about ? issueUrl(ctx, job.about) : '' }, { agent: deps.agent, jira: deps.jira });
  // Задача уже есть: повтор после сбоя чата не должен завести вторую.
  await recordStep(stateRoot, job, { issue: issue.key }, { signal, log, retryMs });
  await sayInThread(ctx, job.chat, `Чиню здесь: ${issueUrl(ctx, issue.key)}`);
  return taskJob({ ...job, issue: issue.key }, api, deps);
}
