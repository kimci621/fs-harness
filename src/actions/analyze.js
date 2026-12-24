import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config.js';
import { humanize } from '../format.js';
import { CliError } from '../errors.js';
import { fieldText } from '../jira.js';

export function readBackendRefs(runDir, { say } = {}) {
  if (!runDir) return [];
  const file = path.join(runDir, 'backend_refs.json');
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(raw)) {
      return raw.filter((x) => typeof x === 'string').slice(0, 20);
    }
    say?.('⚠ backend_refs.json не является массивом, игнорирую');
    return [];
  } catch (err) {
    say?.(`⚠ backend_refs.json повреждён (${err.message}), игнорирую`);
    return [];
  }
}

export function formatComments(comments) {
  if (!comments?.length) return 'Комментариев нет.';
  return comments
    .map((c) => `**${c.author?.displayName ?? '?'}** · ${humanize(c.created)}\n${String(c.body ?? '').trim()}`)
    .join('\n\n');
}

export const analyzeAction = {
  name: 'analyze',
  kind: 'action',
  usage: 'analyze <KEY>',
  description: 'Разобрать задачу Jira: что делать, где в коде, что сломается',
  example: 'fsh analyze FD-7647',
  action: {
    title: 'Разбор задачи',
    target: 'issue',
    writes: false,
    isolation: 'checkout',
    prompt: 'actions/analyze',
    // Разбор задачи — работа планировщика: по сложности берём агента слота plan.
    agent: { default: 'cc', pickByJudge: false, tierSlot: 'plan' },
    judge: { gate: 'none', role: 'acceptance' },
    mcpDescription: 'Разобрать задачу Jira силами AI-агента: о чём она, где в коде править, что сломается, какие вопросы к постановщику. Только читает — ни код, ни Jira не меняет.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'ключ задачи Jira, например FD-7647' },
        agent: { type: 'string', description: 'какой агент разбирает (имя профиля из конфига: cc, ccq, cco, ccd, opencode, agy)' },
      },
      required: ['query'],
    },

    async precheck({ ctx, opts, target: issue }) {
      const projectDir = expandHome(opts.projectDir);
      if (!projectDir || !existsSync(path.join(projectDir, '.git'))) {
        throw new CliError('Каталог проекта не настроен или не является git-репозиторием. Выполни fsh config init или передай --project-dir.', 1, 'config_invalid');
      }
      const { comments = [] } = (await ctx.jira().comments(issue.key)) ?? {};
      return {
        projectDir,
        comments,
        url: `${(ctx.cfg?.jira?.baseUrl || '').replace(/\/+$/, '')}/browse/${issue.key}`,
        workspace: { project: projectDir },
        meta: { issue: issue.key, status: issue.fields?.status?.name ?? null, project_dir: projectDir },
      };
    },

    dryRun({ opts, target: issue, pre }) {
      return {
        ok: true,
        dry_run: true,
        issue: issue.key,
        summary: issue.fields?.summary ?? '',
        comments: pre.comments.length,
        agent: opts.agent,
        project_dir: pre.projectDir,
        steps: [
          `агент ${opts.agent} читает задачу и код в ${pre.projectDir}`,
          'чекаут только на чтение: изменил — dirty_checkout',
          'судьи нет: разбор ничего не меняет и ничего не публикует',
        ],
      };
    },

    renderPlan(plan, log) {
      log(`🔍 План разбора (dry-run), ${plan.issue}: ${plan.summary}`);
      log(`   комментариев в задаче: ${plan.comments}`);
      log(`   агент: ${plan.agent} · чекаут ${plan.project_dir} (только чтение)`);
      plan.steps.forEach((s, i) => log(`   ${i + 1}. ${s}`));
    },

    context({ target: issue, pre, opts, run, say }) {
      say(`📋 ${issue.key}: ${issue.fields?.summary ?? ''}`);
      say(`   Статус: ${issue.fields?.status?.name ?? '—'} · комментариев: ${pre.comments.length}`);
      say(`   Агент: ${opts.agent} · чекаут ${pre.projectDir} (только чтение)`);
      return {
        issue_key: issue.key,
        issue_summary: issue.fields?.summary ?? '',
        issue_status: issue.fields?.status?.name ?? '—',
        issue_description: fieldText(issue.fields?.description).trim() || 'Описания нет.',
        issue_comments: formatComments(pre.comments),
        issue_url: pre.url,
        project_dir: pre.projectDir,
        backend_dir: opts.cfg?.backend?.dir ?? '',
        backend_repo: opts.cfg?.backend?.repo ?? '',
        run_dir: run?.dir ?? '',
      };
    },

    goal: ({ target: issue }) => `Разобрать задачу ${issue.key} «${issue.fields?.summary ?? ''}» по коду проекта. Читающее действие: ничего не править.`,

    verify: ({ pre, agentText, run, say }) => ({
      issue_comments: pre.comments.length,
      agent_chars: agentText.length,
      backend_refs: readBackendRefs(run?.dir, { say }),
    }),

    result({ target: issue, run, agentText, say }) {
      say(`✅ Разбор ${issue.key} готов.`);
      return { ok: true, run: run.id, issue: issue.key, analysis: agentText };
    },
  },
};
