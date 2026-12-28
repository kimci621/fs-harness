import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expandHome } from './config.js';
import { CliError } from './errors.js';
import { escapeHtml } from './tgbot.js';
import { truncate } from './format.js';
import { putJob, recordStep, unanswered } from './auto-queue.js';
import { isMain } from './epics.js';
import { activeLimit } from './limits.js';
import { renderTemplate } from './prompts.js';
import { quoteFromChat } from './actions/urgent-fix.js';
import { reviewAction } from './actions/review.js';
import { runActionCLI } from './engine.js';
import { cmdJira, issueUrl } from './commands/jira.js';
import { permalink } from './commands/mm.js';
import { runQaAgent, splitMessage } from './commands/qa-bot.js';
import { jsonFrom, runSkill } from './skill-run.js';

// Просьбы из чата, которые делаются дольше одного цикла слушателя: он кладёт дело, разбирает его watch.
// job.chat = { channel, root, post, text }: куда ответить и о чём просили.
export const chatRef = (post) => ({ channel: post.channel_id, root: post.root_id || post.id, post: post.id, text: post.message ?? '' });

export async function sayInThread(ctx, chat, text) {
  for (const chunk of splitMessage(text)) await ctx.mm().post(chat.channel, chunk, { rootId: chat.root });
}

// Ответ каждому, кто просил, по одному разу: повтор после сбоя идёт только к тем, кому ещё не ушло.
export async function answerChats(job, { ctx, stateRoot, signal, now, log, retryMs }, text) {
  for (const chat of [...new Map(unanswered(job).map((c) => [c.root, c])).values()]) {
    await sayInThread(ctx, chat, text);
    job.answered = [...(job.answered ?? []), ...unanswered(job).filter((c) => c.root === chat.root).map((c) => c.post)];
    await recordStep(stateRoot, job, { answered: job.answered }, { signal, now, log, retryMs });
  }
}

// Просьба живого человека не пропадает молча: он знает, что ждать нечего, и к кому идти.
export const cantDo = (cfg) => `Не смог разобраться с этим сам${cfg.mentions?.fallbackContact ? `, напиши ${cfg.mentions.fallbackContact}` : ''}.`;

const link = async (ctx, chat) => await permalink(ctx, chat.post, chat.channel) ?? chat.post;

// Панель внешних ревьюеров плюс проверка каждой находки: на большом MR это до часа.
const REVIEW_MS = 90 * 60_000;
const POSTER = '~/.claude/skills/my-mr-review/post_findings.py';
const WORDS = { BLOCKER: ['блокер', 'блокера', 'блокеров'], WARNING: ['замечание', 'замечания', 'замечаний'], NIT: ['мелочь', 'мелочи', 'мелочей'] };
const plural = (n, [one, few, many]) => (n % 100 >= 11 && n % 100 <= 14 ? many : n % 10 === 1 ? one : n % 10 >= 2 && n % 10 <= 4 ? few : many);
const levelOf = (f) => ({ blocker: 'BLOCKER', critical: 'BLOCKER', high: 'BLOCKER', nit: 'NIT', minor: 'NIT' })[String(f.severity ?? '').toLowerCase()] ?? 'WARNING';

export function countFindings(findings) {
  const n = (level) => findings.filter((f) => levelOf(f) === level).length;
  return Object.keys(WORDS).filter(n).map((k) => `${n(k)} ${plural(n(k), WORDS[k])}`).join(', ') || 'замечаний нет';
}

// Находки для владельца: по строке на каждую, чтобы решить с телефона.
export function findingsList(findings, max = 15) {
  const rows = findings.slice(0, max).map((f) => `${levelOf(f)} ${f.file}:${f.line}\n${truncate(String(f.body ?? '').trim().split('\n')[0], 160)}`);
  if (findings.length > max) rows.push(`и ещё ${findings.length - max}`);
  return rows.join('\n\n');
}

// Ревью без публикации: находки и резюме остаются файлами в папке прогона.
async function prepareReview(job, { cfg, ctx, signal, stateRoot, projectDir, dir }, { skill, run }) {
  mkdirSync(dir, { recursive: true });
  const [findings, summary] = [path.join(dir, 'findings.json'), path.join(dir, 'summary.md')];
  // Недописанное прошлой попыткой не должно сойти за готовое ревью.
  for (const f of [findings, summary]) rmSync(f, { force: true });
  // Скилл собирает промпт из mr_review.py проекта. Где его нет, ревьюит действие review самого fsh.
  if (existsSync(path.join(projectDir, 'mr_review.py'))) {
    await skill({
      prompt: [
        `/my-mr-review !${job.iid} --no-post`, '',
        ...(activeLimit('opencode', { root: stateRoot }) ? ['Ревьюер только claude: у opencode кончился лимит, его не запускай.'] : []),
        `Папка прогона: ${dir}. Положи туда findings.json (список, пустой - если находок нет) и summary.md.`,
        'Человека рядом нет: вопросов не задавай, подтверждений не жди, ничего никуда не публикуй. Дождись всех ревьюеров.',
      ].join('\n'),
      cwd: projectDir, timeoutMs: REVIEW_MS, signal,
    });
    return;
  }
  const { judge } = await run(reviewAction, ctx, [String(job.iid)], { cfg, projectDir, agent: cfg.agent, yes: true, asObject: true, signal, limitsRoot: stateRoot });
  if (!Array.isArray(judge?.findings)) throw new CliError(`Ревью !${job.iid}: судья не вернул список находок.`, 1, 'review_empty');
  writeFileSync(findings, JSON.stringify(judge.findings.map((f) => ({ ...f, sources: ['fsh review'] })), null, 2));
  writeFileSync(summary, `${judge.summary ?? ''}\n`);
}

function readReview(dir) {
  const [file, summary] = [path.join(dir, 'findings.json'), path.join(dir, 'summary.md')];
  if (!existsSync(file) || !existsSync(summary)) throw new CliError(`Ревью не оставило findings.json и summary.md в ${dir}.`, 1, 'review_empty');
  const findings = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(findings)) throw new CliError(`${file}: ждал список находок.`, 1, 'review_empty');
  return { file, summary, findings };
}

const SEND = 'Отправить';

// Чужой MR по просьбе из чата: посмотреть, спросить владельца, оставить треды, ответить автору.
// Замечания уходят коллеге от имени владельца, поэтому без его «да» не публикуется ничего. Апрув - тоже за ним.
export async function reviewJob(job, api, { skill = runSkill, exec = promisify(execFile), run = runActionCLI } = {}) {
  const { cfg, ctx, signal, stateRoot, ask, log, retryMs } = api;
  const mr = await ctx.g.getMR(ctx.repo, job.iid);
  const title = `!${job.iid} ${escapeHtml(mr.title)}`;
  if (mr.author?.username === (await ctx.g.me())?.username) {
    return { text: `🙋 В чате просят посмотреть твой же MR ${title}. Ответь сам: ${await link(ctx, job.chat)}`, own: mr };
  }
  if (mr.state !== 'opened') {
    await answerChats(job, api, `MR уже ${mr.state === 'merged' ? 'влит' : 'закрыт'}, смотреть нечего.\n${mr.web_url}`);
    return {};
  }
  const projectDir = expandHome(cfg.projectDir);
  // Шаги помнятся вместе с rev: просьба «глянь ещё раз» поднимает его, и всё идёт заново.
  const dir = path.join(stateRoot, 'auto-review', `${ctx.repo.replace(/\W+/g, '-')}-${job.iid}-r${job.rev}`);
  if (job.reviewed !== job.rev) {
    await prepareReview(job, { cfg, ctx, signal, stateRoot, projectDir, dir }, { skill, run });
    readReview(dir);
    await recordStep(stateRoot, job, { reviewed: job.rev }, { signal, log, retryMs });
  }
  const { file, summary, findings } = readReview(dir);
  const count = countFindings(findings);
  const { answer } = await ask({
    key: `post-r${job.rev}`, title: `Ревью !${job.iid} ${mr.title}`, options: [SEND, 'Не отправлять'],
    text: [`${count}. ${mr.web_url}`, findingsList(findings), 'Отправить в MR и ответить автору в тред?'].filter(Boolean).join('\n\n'),
  });
  if (answer !== SEND) return { text: `👀 Ревью ${title} не отправил. Находки лежат в ${escapeHtml(dir)}`, result: { review: mr.web_url, sent: false } };
  if (job.posted !== job.rev) {
    const models = [...new Set(findings.flatMap((f) => f.sources ?? []))].join(', ');
    // Начатую публикацию не прерываем: часть тредов уже в MR, и повтор написал бы их второй раз.
    signal?.throwIfAborted();
    await exec('python3', [
      expandHome(POSTER), '--mr', String(job.iid), '--repo', projectDir, '--findings', file, '--summary', summary, ...(models ? ['--models', models] : []),
    ], { cwd: projectDir, timeout: 5 * 60_000 });
    // Треды уже в MR: если упадёт ответ в чат, повтор не должен написать общий комментарий второй раз.
    await recordStep(stateRoot, job, { posted: job.rev }, { signal, log, retryMs });
  }
  await answerChats(job, api, `${findings.length ? `Посмотрел, написал в MR: ${count}.` : 'Посмотрел, замечаний нет.'}\n${mr.web_url}`);
  return { text: `👀 Ревью ${title} отправил: ${count}. Апрув за тобой: ${mr.web_url}`, result: { review: mr.web_url, sent: true } };
}

// «Оставила комментарии в MR» про мой MR: чинить и отвечать будет дело этого MR, итог придёт в тот же тред.
export async function reviewOrFix(job, api, deps) {
  const res = await reviewJob(job, api, deps);
  const { cfg, ctx, stateRoot, now } = api;
  // MR из главной ветки ведёт человек: в главные ветки режим не пишет.
  if (res.own?.state !== 'opened' || isMain(res.own.source_branch ?? '', cfg.targetBranch)) return res;
  putJob(stateRoot, {
    key: `mr:${ctx.repo}!${job.iid}`, kind: 'mr', lane: 'mr', project: job.project, repo: ctx.repo, iid: job.iid,
    title: `!${job.iid} ${res.own.title}`, url: res.own.web_url, asked: true,
    chat: job.chat, chats: unanswered(job),
  }, { now: now() });
  return { result: { review: 'own' } };
}

// Без владельца за машиной ответ обязан назвать, откуда он взят. Блок служебный, в чат не уходит.
export const SOURCES_RULE = [
  'ИСТОЧНИКИ. Последним блоком ответа добавь служебную часть, в чат она не попадёт:',
  '[SOURCES]',
  'уверенность: высокая | низкая',
  '- <утверждение из ответа> - <где это видно: путь и строка, ключ задачи, номер MR или коммит>',
  '[/SOURCES]',
  'Каждому факту в ответе нужна своя строка. Высокая уверенность - только если всё, о чём спросили, ты увидел в коде или задаче сам.',
  'Чего не увидел, того в ответе не пиши, а уверенность ставь низкую.',
].join('\n');

export function splitSources(response) {
  const text = String(response ?? '');
  const block = /\[SOURCES\]([\s\S]*?)\[\/SOURCES\]/i.exec(text)?.[1] ?? '';
  const sources = block.split('\n').map((l) => l.trim()).filter((l) => /^[-*]\s+\S/.test(l));
  return { text: text.replace(/\[SOURCES\][\s\S]*?(\[\/SOURCES\]|$)/i, '').trim(), sources, sure: sources.length > 0 && /уверенность:\s*высокая\s*$/im.test(block) };
}

// Ответ, в котором агент не уверен: решает владелец. Его собственный текст уходит вместо черновика.
export async function draftJob(job, { ctx, ask }) {
  const url = await link(ctx, job.chat);
  const { answer } = await ask({
    key: 'send', title: 'Ответ в чат без надёжных источников', options: [SEND, 'Не отправлять'],
    text: [
      `Спросили: ${truncate(job.chat.text, 600)}`, `Черновик:\n${truncate(job.draft, 2000)}`,
      job.sources.length ? `Источники:\n${truncate(job.sources.join('\n'), 600)}` : 'Источников агент не назвал.', url,
      'Свой текст в ответ на это сообщение уйдёт в тред вместо черновика.',
    ].join('\n\n'),
  });
  if (!answer || answer === 'Не отправлять') return { text: `💬 Не ответил, тред ждёт тебя: ${url}`, result: { sent: false } };
  await sayInThread(ctx, job.chat, answer === SEND ? job.draft : answer);
  return { result: { sent: true } };
}

// Задача в Jira на владельца по треду из чата. kind - bug, когда и так ясно, что это поломка; related - ссылка на задачу, о которой писали.
export async function issueFromChat(job, { cfg, ctx }, { kind = null, related = '' } = {}, { agent = runQaAgent, jira = cmdJira } = {}) {
  const from = await link(ctx, job.chat);
  // Прошлый заход упал: Jira могла завести задачу, а ответ потерялся. Узнаём свою по ссылке на сообщение.
  if (job.attempts || job.run?.again) {
    const { issues } = await ctx.jira().searchJql({
      jql: `project = "${cfg.jira.projectKey}" AND reporter = currentUser() AND created >= -30d ORDER BY created DESC`, fields: ['summary', 'description'], max: 100,
    });
    const had = issues.find((i) => JSON.stringify(i.fields.description ?? '').includes(from));
    if (had) return { key: had.key, url: issueUrl(ctx, had.key), summary: had.fields.summary };
  }
  const { order = [], posts = {} } = await ctx.mm().thread(job.chat.root);
  const thread = order.map((id) => posts[id]).filter((p) => p?.message).sort((a, b) => a.create_at - b.create_at).slice(-30);
  const { text: prompt } = renderTemplate('issue-from-chat', {
    request: quoteFromChat(job.chat.text), thread: quoteFromChat(thread.map((p) => `- ${p.message}`).join('\n')),
  });
  const { response } = await agent({ prompt, cwd: expandHome(cfg.projectDir) });
  const draft = jsonFrom(response);
  if (!draft.summary || !draft.description) throw new CliError('Агент не написал название и описание задачи.', 1, 'agent_failed');
  const { bug, task, component, set } = cfg.auto.issue;
  const type = (kind ?? draft.type) === 'bug' ? bug : task;
  const tmp = mkdtempSync(path.join(tmpdir(), 'fsh-issue-'));
  try {
    const file = path.join(tmp, 'description.md');
    writeFileSync(file, `${draft.description}\n\nОткуда: ${from}\n${related ? `Связано с: ${related}\n` : ''}`);
    const res = await jira(ctx, ['create', cfg.jira.projectKey, type, draft.summary], {
      file, assignee: 'me', set: type === bug ? [] : set, ...(component ? { component } : {}), yes: true, asObject: true,
    });
    return { key: res.key, url: res.url, summary: draft.summary };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Просьба сделать что-то новое: задача в Jira и ссылка в тред. Делать её начнёт общий отбор задач.
export async function issueJob(job, { cfg, ctx, signal, stateRoot, log, retryMs }, deps = {}) {
  const url = await link(ctx, job.chat);
  let { issue } = job;
  if (!issue) {
    issue = await issueFromChat(job, { cfg, ctx }, {}, deps);
    // Задача уже есть: повтор после сбоя чата не должен завести вторую.
    await recordStep(stateRoot, job, { issue }, { signal, log, retryMs });
  }
  await sayInThread(ctx, job.chat, `Завёл задачу: ${issue.summary}\n${issue.url}`);
  return { text: `📝 Завёл задачу по просьбе из чата: ${escapeHtml(issue.summary)}\n${issue.url}\n${url}`, result: { issue: issue.key } };
}
