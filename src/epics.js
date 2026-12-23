import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';
import { ISSUE_KEY, keyFromBranch } from './jira.js';
import { STATE_ROOT } from './pause.js';
import { branchFor, isProtected } from './commands/task.js';
import { finish } from './output.js';
import { escapeHtml } from './tgbot.js';

// Ветки эпиков, которые завёл человек: только в них автономный режим вливает сам.
// Запись: {project, branch, tasks: порядок сборки, pairs: {ключ фронта: ключ бэка}}.
const file = (stateRoot) => path.join(stateRoot, 'epics.json');

export function readEpics(stateRoot = STATE_ROOT) {
  let raw;
  try {
    raw = readFileSync(file(stateRoot), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return JSON.parse(raw);
}

function writeEpics(stateRoot, list) {
  mkdirSync(stateRoot, { recursive: true });
  const tmp = `${file(stateRoot)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2));
  renameSync(tmp, file(stateRoot));
}

// Главные ветки и стенды: в них режим не вливает никогда, что бы ни лежало в epics.json.
export const isMain = (branch, targetBranch = '') => isProtected(branch, targetBranch) || /^(stage|staging|prod|production)([-/]|$)/i.test(branch);

// Эпик, в который собирается задача; null - задача сама по себе.
export const epicOf = (stateRoot, project, key) => readEpics(stateRoot).find((e) => e.project === project && e.tasks.includes(key)) ?? null;

const USAGE = 'Использование: fsh epic add <ветка> <KEY[=KEY бэка]> … | fsh epic list | fsh epic remove <ветка>. Порядок задач - порядок сборки.';

export async function cmdEpic(ctx, [sub = 'list', branch, ...tasks], opts = {}, { stateRoot = STATE_ROOT } = {}) {
  const list = readEpics(stateRoot);
  const project = ctx.cfg.activeProject;
  const mine = (e) => e.project === project && e.branch === branch;
  let result;
  if (sub === 'list') result = { ok: true, epics: list };
  else if (sub === 'add' && branch && tasks.length) {
    if (isMain(branch, ctx.cfg.targetBranch)) throw new CliError(`"${branch}" - главная ветка, эпиком она быть не может.`, 1, 'usage');
    const parsed = tasks.map((t) => t.split('='));
    if (parsed.some((p) => p.length > 2 || p.some((k) => !ISSUE_KEY.test(k)))) throw new CliError(USAGE, 1, 'usage');
    if (parsed.some((p) => p[1]) && !ctx.cfg.backend) throw new CliError(`У проекта ${project} не задан бэкенд, пары фронт-бэк проверять негде (projects.${project}.backend).`, 1, 'config_invalid');
    await ctx.g.api(ctx.repo, `/repository/branches/${encodeURIComponent(branch)}`); // опечатка в ветке видна сразу
    const epic = { project, branch, tasks: parsed.map(([k]) => k), pairs: Object.fromEntries(parsed.filter((p) => p[1])) };
    writeEpics(stateRoot, [...list.filter((e) => !mine(e)), epic]);
    result = { ok: true, added: epic };
  } else if (sub === 'remove' && branch) {
    if (!list.some(mine)) throw new CliError(`Эпика ${branch} в проекте ${project} нет. Список: fsh epic list.`, 1, 'not_found');
    writeEpics(stateRoot, list.filter((e) => !mine(e)));
    result = { ok: true, removed: branch };
  } else throw new CliError(USAGE, 1, 'usage');

  if (opts.asObject) return result;
  if (opts.json) finish(true, result);
  else render(result);
  return result;
}

const line = (e) => `${e.project}  ${e.branch}: ${e.tasks.map((k) => (e.pairs[k] ? `${k} (бэк ${e.pairs[k]})` : k)).join(' → ')}`;

function render(r) {
  if (r.added) console.log(`Эпик записан: ${line(r.added)}\nОдобренные MR в эту ветку fsh up --auto будет вливать сам.`);
  else if (r.removed) console.log(`Эпик ${r.removed} убран: вливать в него сам больше не буду.`);
  else console.log(r.epics.length ? r.epics.map(line).join('\n') : 'Эпиков нет. Завести: fsh epic add <ветка> <KEY> …');
}

// Дело на эпик: раз в час и сразу, как у него появился одобренный MR.
export function epicWork(epic, rows, { now }) {
  const ready = rows.filter((r) => r.target === epic.branch && r.approved).map((r) => r.iid);
  return { kind: 'epic', lane: 'mr', branch: epic.branch, title: `Эпик ${epic.branch}`, print: `${Math.floor(now / 3600_000)}:${ready.join(',')}` };
}

const pipelineGreen = (mr) => ['success', 'manual'].includes(mr.head_pipeline?.status) && mr.head_pipeline.sha === mr.sha;

// Влить одобренное в ветку эпика по порядку сборки и закрыть MR, которые целиком в неё вошли.
// busy - MR, который прямо сейчас правит соседнее дело: его ветка вот-вот сменится.
export async function epicJob(job, { cfg, ctx, stateRoot, busy = () => false }) {
  const epic = readEpics(stateRoot).find((e) => e.project === job.project && e.branch === job.branch);
  if (!epic || isMain(epic.branch, cfg.targetBranch)) return {};
  const { g, repo } = ctx;
  const open = (await g.listOpenMRs(repo, { scope: 'created_by_me' })) ?? [];
  const lines = [];
  const waiting = [];
  const errors = [];
  // Сбой на одном MR не отменяет сделанное по остальным: о влитом человек узнаёт в любом случае.
  const each = async (mr, fn) => {
    try {
      await fn();
    } catch (err) {
      errors.push(err);
      lines.push(`❌ !${mr.iid} ${mr.title}: ${err.message}`);
    }
  };

  const own = open.find((m) => m.source_branch === epic.branch);
  const into = open.filter((m) => m.target_branch === epic.branch && !m.draft);
  if (into.length) {
    const merged = new Set(((await g.listOpenMRs(repo, { state: 'merged', target_branch: epic.branch })) ?? []).map((m) => keyFromBranch(m.source_branch)));
    const place = (m) => { const i = epic.tasks.indexOf(keyFromBranch(m.source_branch)); return i < 0 ? epic.tasks.length : i; };
    into.sort((a, b) => place(a) - place(b) || a.iid - b.iid);
    for (const row of into) {
      await each(row, async () => {
        const approvals = await g.getApprovals(repo, row.iid);
        if (!approvals?.approved || !approvals.approved_by?.length) return;
        const key = keyFromBranch(row.source_branch);
        const mr = await g.getMR(repo, row.iid);
        const name = `!${row.iid} ${mr.title}`;
        const before = epic.tasks.slice(0, place(row)).filter((k) => !merged.has(k));
        const back = epic.pairs[key];
        if (busy(row.iid)) waiting.push(`${name}: сейчас правлю его сам`);
        else if (own && busy(own.iid)) waiting.push(`${name}: сейчас правлю ветку сборки (!${own.iid})`);
        else if (before.length) waiting.push(`${name}: сначала ${before.join(', ')}`);
        else if (back && !(await backMerged(cfg, g, back))) waiting.push(`${name}: бэк ${back} ещё не влит`);
        else if (mr.state !== 'opened' || mr.detailed_merge_status !== 'mergeable' || mr.blocking_discussions_resolved === false || !pipelineGreen(mr)) {
          waiting.push(`${name}: ${mr.detailed_merge_status}, пайплайн ${mr.head_pipeline?.status ?? 'не запускался'}`);
        } else {
          // sha - защита: запушат новый коммит после проверки, GitLab мерж отклонит.
          await g.mergeMR(repo, row.iid, mr.sha);
          merged.add(key);
          lines.push(`🔀 Влил ${name}\n${mr.web_url}`);
        }
      });
    }
  }

  // Код уедет в главную ветку вместе со сборкой: отдельный MR туда же больше не нужен.
  for (const m of own ? open : []) {
    if (m.iid === own.iid || m.target_branch !== own.target_branch) continue;
    await each(m, async () => {
      // Список снят до мержей: за это время в MR мог уйти новый коммит, а MR сборки - закрыться.
      const [{ sha, state }, epicMR] = await Promise.all([g.getMR(repo, m.iid), g.getMR(repo, own.iid)]);
      if (busy(m.iid) || busy(own.iid) || epicMR.state !== 'opened' || epicMR.target_branch !== m.target_branch) return;
      if (state !== 'opened' || !(await contains(g, repo, epic.branch, sha)) || await contains(g, repo, m.target_branch, sha)) return;
      await g.updateMR(repo, m.iid, { state_event: 'close' });
      lines.push(`📦 Закрыл !${m.iid} ${m.title}: целиком вошёл в сборку !${own.iid}\n${m.web_url}`);
      await g.createNote(repo, m.iid, `Изменения целиком вошли в сборную ветку \`${epic.branch}\` (!${own.iid}), дальше едут через неё. Этот MR закрываю.`);
    });
  }
  if (errors.length && errors.length === lines.length) throw errors[0];

  // Про ожидание говорим один раз, пока его причина не сменится.
  const wait = waiting.join('\n');
  if (wait && wait !== job.result?.waiting) lines.push(`⏳ Одобрено, но пока не вливаю:\n${wait}`);
  return { text: lines.length ? `Эпик ${escapeHtml(epic.branch)}\n\n${lines.map(escapeHtml).join('\n\n')}` : null, result: { waiting: wait } };
}

async function contains(g, repo, branch, sha) {
  const q = new URLSearchParams([['refs[]', sha], ['refs[]', branch]]);
  return (await g.api(repo, `/repository/merge_base?${q}`))?.id === sha;
}

async function backMerged(cfg, g, key) {
  const { name, repo } = cfg.backend;
  const done = await g.listOpenMRs(repo, { state: 'merged', source_branch: branchFor(key, cfg.projects?.[name]?.branchPattern) });
  return Boolean(done?.length);
}
