import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config.js';
import { waitMRPipeline, findJob, startJob } from '../pipeline.js';
import { waitJob } from '../ui.js';
import { jobJSON } from '../output.js';
import { ACCEPTANCE_PATHSPECS } from '../judge/payload.js';
import { checksFact, runChecksInTurn } from '../checks.js';
import { makeGit, WORKTREE_ROOT, GIT_MAX_BUFFER } from '../workspace.js';
import { CliError } from '../errors.js';
import { crossReviewStep, diffStat } from '../cross-review.js';
import { ownerReport, pushInTurn, tellOwner } from '../gates.js';

// Что показать судье: дифф решения, а не мержа. base..HEAD на мерж-коммите — это все
// коммиты target (живой случай: 188 коммитов, 13 тысяч строк), решение в них тонет и
// обрезается. merge-tree по тем же двум родителям даёт дерево механического слияния с
// маркерами, и разница с HEAD — ровно то, что сделал агент, и ничего больше.
export function resolutionScope(git, dir, base, conflictFiles) {
  const merge = git(['rev-list', '--merges', '-1', `${base}..HEAD`], dir, { allowFail: true }).split('\n')[0];
  const parents = merge ? git(['rev-list', '--parents', '-n', '1', merge], dir, { allowFail: true }).split(/\s+/).slice(1) : [];
  if (parents.length === 2) {
    const tree = git(['merge-tree', '--write-tree', '--no-messages', parents[0], parents[1]], dir, { allowFail: true }).split('\n')[0];
    if (/^[0-9a-f]{40,}$/.test(tree)) {
      return {
        title: 'Дифф решения (механическое слияние тех же двух родителей → HEAD)',
        diff: git(['diff', tree, 'HEAD'], dir),
        files: git(['diff', '--name-only', tree, 'HEAD'], dir).split('\n').filter(Boolean),
      };
    }
  }
  // Мерж-коммита нет (агент ребейзнул) — показываем что есть.
  return {
    title: 'Дифф base..HEAD',
    diff: git(['diff', `${base}..HEAD`, '--', ...pathspecs(conflictFiles)], dir),
    files: git(['diff', '--name-only', `${base}..HEAD`], dir).split('\n').filter(Boolean),
  };
}

// Заметки агента из диффа режем, но только пока конфликт не в них самих: иначе судить не на чем.
const pathspecs = (conflictFiles) =>
  conflictFiles.some((f) => f.startsWith('.claude/')) ? ['.'] : ACCEPTANCE_PATHSPECS;

// Первая строка вывода merge-tree — OID результирующего дерева, а не имя файла.
// Не отбросить её — хэш уедет в промпт и агент пойдёт искать несуществующий файл.
export function parseMergeTree(stdout) {
  return String(stdout)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(1);
}

// Конфликт считаем сами, а не по полю GitLab: при has_conflicts: "unchecked" оно врёт
// «конфликтов нет». merge-tree отвечает точно и заодно даёт список файлов для промпта.
export function conflictingFiles(projectDir, target, source) {
  try {
    execFileSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', target, source], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_MAX_BUFFER,
    });
    return []; // exit 0 — merge чистый
  } catch (err) {
    if (err.status === 1) return parseMergeTree(err.stdout); // exit 1 — конфликт, это ответ, а не ошибка
    throw new CliError(`git merge-tree не удался: ${String(err.stderr || err.message).trim()}`, 1, 'git_failed');
  }
}

// Сколько коммитов target нет в source. Ветки должны быть уже подтянуты fetch'ем.
export const behindCount = (git, source, target) => Number(git(['rev-list', '--count', `origin/${source}..origin/${target}`]));

// Чистый merge: HEAD — мерж-коммит source+target, и его дерево совпадает с автомержем git.
// Тогда судить нечего: правок сверх мержа нет. Иначе отдаём дифф «лишнего» против автомержа.
export function mergePurity(git, dir, source, targetRef) {
  // Тот target, который влит в HEAD: сама ссылка могла уехать вперёд, пока шёл ран.
  // Предков бывает два (нижний MR стопки влили в target): влитый - тот, которого не было в source.
  const bases = git(['merge-base', '--all', 'HEAD', targetRef], dir).split('\n');
  const target = bases.find((b) => git(['rev-list', '--count', `${source}..${b}`], dir) !== '0') ?? bases[0];
  const [p1, p2] = git(['rev-list', '--parents', '-n', '1', 'HEAD'], dir).split(' ').slice(1);
  const auto = git(['merge-tree', '--write-tree', target, source], dir, { allowFail: true }).split('\n')[0];
  const head = git(['rev-parse', 'HEAD^{tree}'], dir);
  const parentsOk = p1 === git(['rev-parse', source], dir) && p2 === git(['rev-parse', target], dir);
  if (parentsOk && auto === head) return { pure: true, extra: '' };
  return { pure: false, extra: auto ? git(['diff', auto, head], dir, { allowFail: true }) : '' };
}

const redChecks = (facts) => (Array.isArray(facts.checks) ? facts.checks.filter((ch) => ch.exit_code !== 0) : []);

// Границы работы рана: остальное в живой ветке ревью не чинит.
const WORK = 'решение конфликтов с целевой веткой MR и починка того, что сломалось от этого мержа';

// Что владелец уже решил по спорам этих веток: уходит и агенту, и судье.
export const choicesText = (choices = []) => choices.map((c) => `- ${c.question} Решение: ${c.answer}`).join('\n');

export const conflictAction = {
  name: 'conflict',
  kind: 'action',
  usage: 'conflict <mr|ветка>',
  description: 'Решить конфликт силами AI-агента и запустить build',
  example: 'fsh conflict !2547 --agent cco',
  action: {
    title: 'Решить конфликт с target',
    target: 'mr',
    writes: true,
    isolation: 'ephemeral-worktree',
    prompt: 'actions/conflict',
    agent: { default: 'cc', pickByJudge: false },
    // Конфликта нет — мержит сам fsh: на это уходили две трети ранов агента.
    mechanical: {
      run({ pre, ws, target: mr, say }) {
        if (!pre.sync) return null;
        say(`🔀 Конфликтов нет: мержу ${mr.target_branch} сам, без агента.`);
        ws.git(['merge', '--no-ff', '-m', `Merge branch '${mr.target_branch}' into ${mr.source_branch}`, `origin/${mr.target_branch}`], ws.dir);
        return `Агент не запускался: fsh сам слил ${mr.target_branch} в ${mr.source_branch}.`;
      },
      // Проверки покраснели на свежем target — это уже работа для агента.
      left({ prompt, facts, target: mr }) {
        const red = redChecks(facts);
        if (!red.length) return null;
        return [
          prompt,
          '',
          `Merge ${mr.target_branch} уже сделан и закоммичен, повторять его не нужно. После него упали проверки, почини причину и закоммить:`,
          ...red.map((ch) => `\n### ${ch.cmd} (код ${ch.exit_code})\n${ch.tail}`),
        ].join('\n');
      },
    },
    judge: {
      gate: 'pre-push',
      role: 'acceptance',
      // Чистая синхронизация с зелёными проверками — механический факт, LLM тут только гадает.
      // Мерж самого fsh в проекте без проверок судить тоже не о чем: своих правок в нём нет.
      skip: ({ facts, mechanical, opts }) => {
        if (!facts.pure_merge) return null;
        if (Array.isArray(facts.checks)) return redChecks(facts).length ? null : 'чистый merge target: дерево совпадает с автомержем git, проверки зелёные';
        return mechanical && !opts.cfg?.checks?.length ? 'чистый merge target силами fsh, проверок у проекта нет' : null;
      },
    },
    mcpDescription: 'Решить конфликт MR силами AI-агента (headless) во временном git worktree проекта, отдать результат судье и при approve запушить в ветку MR и запустить build. Ждёт завершения. Меняет код и GitLab; ветка target не трогается, force-push запрещён.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'номер MR или часть имени ветки' },
        agent: { type: 'string', description: 'какой агент решает конфликт (имя профиля из конфига: cc, ccq, cco, ccd, opencode, agy)' },
      },
      required: ['query'],
    },

    async precheck({ ctx, opts, target: mr, say }) {
      const projectDir = expandHome(opts.projectDir);
      if (!projectDir) {
        throw new CliError('Каталог проекта не настроен (projectDir пуст). Выполни fsh config init или передай --project-dir <путь к локальному репо>.', 1, 'config_invalid');
      }
      if (!existsSync(path.join(projectDir, '.git'))) {
        throw new CliError(`Каталог проекта ${projectDir} не является git-репозиторием. Укажи --project-dir.`, 1, 'config_invalid');
      }
      const git = makeGit(projectDir);
      git(['fetch', 'origin', `${mr.source_branch}:refs/remotes/origin/${mr.source_branch}`, `${mr.target_branch}:refs/remotes/origin/${mr.target_branch}`]);
      const conflictFiles = conflictingFiles(projectDir, `origin/${mr.target_branch}`, `origin/${mr.source_branch}`);
      // Режим sync (resolve-all): ветку без конфликтов, но отставшую от target, тоже мержим.
      const behind = opts.sync && conflictFiles.length === 0 ? behindCount(git, mr.source_branch, mr.target_branch) : 0;
      const sync = behind > 0;

      const skip = conflictFiles.length === 0 && !sync;
      if (skip) say(`✅ В MR !${mr.iid} конфликтов нет${opts.sync ? ', ветка не отстаёт' : ''} (${mr.source_branch} → ${mr.target_branch}).`);

      return {
        projectDir,
        conflictFiles,
        sync,
        behind,
        // refs пустой: ветки уже подтянуты выше, второй fetch не нужен.
        workspace: { project: projectDir, ref: mr.source_branch, baseRef: mr.target_branch, key: String(mr.iid), refs: [] },
        skip,
        reason: opts.sync ? 'конфликтов нет, ветка не отстаёт' : 'конфликтов нет',
        result: { ok: true, mr: mr.iid, has_conflicts: false, conflict_files: [], skipped: true },
        meta: {
          repo: ctx.repo,
          mr: mr.iid,
          source_branch: mr.source_branch,
          target_branch: mr.target_branch,
          project_dir: projectDir,
          conflict_files: conflictFiles,
        },
      };
    },

    dryRun({ opts, target: mr, pre }) {
      return {
        ok: true,
        dry_run: true,
        mr: mr.iid,
        source_branch: mr.source_branch,
        target_branch: mr.target_branch,
        has_conflicts: pre.conflictFiles.length > 0,
        conflict_files: pre.conflictFiles,
        sync: Boolean(pre.sync),
        behind: pre.behind ?? 0,
        agent: opts.agent,
        project_dir: pre.projectDir,
        worktree_root: path.join(WORKTREE_ROOT, path.basename(pre.projectDir)),
        steps: [
          `worktree add --detach ${path.join(WORKTREE_ROOT, path.basename(pre.projectDir), `conflict-${mr.iid}-<ts>`)} origin/${mr.source_branch}`,
          pre.sync
            ? `git merge origin/${mr.target_branch} без агента (конфликтов нет, отстаёт на ${pre.behind}); красные проверки чинит агент ${opts.agent}`
            : `агент ${opts.agent}: git merge origin/${mr.target_branch}, решить конфликты, линт/тесты, коммит по правилам проекта`,
          opts.noJudge
            ? 'судья отключён (--no-judge)'
            : `судья (роль acceptance, профиль ${opts.judgeProfile ?? (opts.cfg?.judge?.roles?.acceptance ?? []).join(' → ')}): approve или push не произойдёт`,
          `push origin HEAD:${mr.source_branch}`,
          'запуск build-джобы в актуальном MR-пайплайне + ожидание',
          'удаление временного worktree',
        ],
      };
    },

    context({ ctx, opts, target: mr, pre, ws, run, say }) {
      say(`🌿 MR !${mr.iid}: ${mr.source_branch} → ${mr.target_branch}`);
      say(pre.sync
        ? `   Конфликтов нет, ветка отстаёт от ${mr.target_branch} на ${pre.behind} коммитов: синхронизация`
        : `   Конфликт в ${pre.conflictFiles.length} файлах: ${pre.conflictFiles.join(', ')}`);
      say(`   Агент: ${opts.agent} · worktree: ${ws.dir}${ws.deps.available ? '' : ' · без node_modules'}`);
      say(`   Ран: ${run.id}`);
      return {
        repo: ctx.repo,
        mr_iid: mr.iid,
        mr_title: mr.title,
        mr_url: mr.web_url,
        source_branch: mr.source_branch,
        target_branch: mr.target_branch,
        conflict_files: pre.conflictFiles.map((f) => `  ${f}`).join('\n'),
        conflict_count: pre.conflictFiles.length,
        sync: Boolean(pre.sync),
        behind: pre.behind ?? 0,
        worktree: ws.dir,
        deps_available: ws.deps.available,
        choices: choicesText(opts.decisions?.choices),
      };
    },

    goal: ({ target: mr, pre, opts }) => (pre.sync
      ? `Обновить ветку ${mr.source_branch} MR !${mr.iid} «${mr.title}» от ${mr.target_branch}: конфликтов нет, ветка отстаёт на ${pre.behind} коммитов. ` +
        'Нужен обычный merge target в ветку без посторонних правок.'
      : `Решить конфликт слияния в MR !${mr.iid} «${mr.title}»: ветка ${mr.source_branch} сливается с ${mr.target_branch}. ` +
      `Конфликтующие файлы (${pre.conflictFiles.length}): ${pre.conflictFiles.join(', ')}. ` +
      'Функциональность обеих сторон должна остаться рабочей, приоритет веток равный.')
      + (opts?.decisions?.choices?.length ? `\nВладелец уже решил, где ветки спорят:\n${choicesText(opts.decisions.choices)}\nПоведение и тесты, приведённые к этому решению, - часть задачи.` : ''),

    // Механические факты после агента. Ни одного «по словам агента».
    async verify({ ws, pre, run, opts, say, signal }) {
      const { git, dir, base } = ws;
      // Незавершённый мерж — не результат: коммита нет, а конфликтники висят в индексе.
      // Без этой проверки ран «успешно» пушит несуществующее решение (живой случай из e2e-теста).
      const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], dir, { allowFail: true });
      const unmerged = git(['status', '--porcelain'], dir).split('\n').filter((l) => /^(UU|AA|DD|AU|UA|DU|UD)/.test(l));
      if (mergeHead || unmerged.length) {
        throw new CliError(`Мерж не завершён: ${unmerged.length ? `нерешённые файлы: ${unmerged.map((l) => l.slice(3)).join(', ')}` : 'есть MERGE_HEAD, коммита нет'}. Проверь: git -C ${dir} status.`, 1, 'agent_failed');
      }
      if (Number(git(['rev-list', '--count', `${base}..HEAD`], dir)) === 0) {
        throw new CliError(`Агент не создал коммитов в worktree (${dir}). Проверь вручную: git -C ${dir} status.`, 1, 'agent_failed');
      }
      let scope = resolutionScope(git, dir, base, pre.conflictFiles);
      // Кросс-ревью — шаг автономного режима (watch --auto-resolve из fsh up --auto), а не
      // поведение fsh conflict по умолчанию. Один раз на ран: доделка после судьи его не повторяет.
      // Порог считаем по диффу решения, а не по журналу своих коммитов: решение конфликта лежит
      // внутри мерж-коммита, и ownDiffStat его не видит. Чистая синхронизация даёт пустой дифф
      // решения — её порог не пропускает, и это правильно: своего кода в ней нет.
      if (opts.crossReview && !pre.crossReview) {
        pre.crossReview = await crossReviewStep({
          ws, cfg: opts.cfg, say, runImpl: opts.runCrossReview, statOf: () => diffStat(scope.diff), signal: opts.signal, run, work: WORK, limitsRoot: opts.limitsRoot,
        });
        // Скилл мог дописать коммит — дифф решения и список файлов снимаем заново.
        scope = resolutionScope(git, dir, base, pre.conflictFiles);
      }
      // Коммиты считаем после кросс-ревью: его правки должны попасть к судье.
      const commitsAhead = Number(git(['rev-list', '--count', `${base}..HEAD`], dir));
      const purity = pre.sync ? mergePurity(git, dir, base, `origin/${pre.workspace.baseRef}`) : null;
      return {
        commits_ahead: commitsAhead,
        deps_available: ws.deps.available,
        head_sha: git(['rev-parse', 'HEAD'], dir),
        changed_files: scope.files,
        conflict_files: pre.conflictFiles,
        cross_review: pre.crossReview ?? null,
        ...(pre.sync ? { sync: 'синхронизация без конфликтов: ветка просто обновлена от target, пустой дифф решения — норма', pure_merge: purity.pure } : {}),
        // Без файлов git grep прошёл бы по всему дереву и нашёл бы чужие ======= в доках.
        leftover_markers: !pre.conflictFiles.length ? [] : git(['grep', '-l', '-E', '^(<{7}|={7}|>{7})', 'HEAD', '--', ...pre.conflictFiles], dir, { allowFail: true })
          .split('\n')
          .filter(Boolean)
          .map((l) => l.replace(/^HEAD:/, '')),
        diff: purity && !purity.pure ? purity.extra : scope.diff,
        diff_title: purity && !purity.pure ? 'правки сверх автомержа git' : scope.title,
        checks: checksFact(opts.cfg?.checks ?? [], ws.deps.available) ?? await runChecksInTurn(opts.cfg.checks, dir, { say, signal }),
      };
    },

    // Простой мерж target своего кода не несёт, ревьюить нечего, даже если на красные проверки звали агента.
    gates: ({ target: mr, facts, mechanical, run }) => (mechanical || facts.pure_merge ? null : {
      branch: mr.source_branch,
      about: `MR: ${mr.web_url}, цель ${mr.target_branch}.`,
      work: WORK,
      report: ownerReport(run),
    }),

    // Единственное место, где происходит push. Зовётся только после approve.
    async publish({ ctx, opts, target: mr, ws, facts, report, note = report, say, signal }) {
      const { g, repo } = ctx;
      say(`⬆ Пушу в ${mr.source_branch}…`);
      await pushInTurn(ws, mr.source_branch, { signal });
      const remoteSha = ws.git(['ls-remote', 'origin', `refs/heads/${mr.source_branch}`]).split(/\s+/)[0] || '';
      if (remoteSha !== facts.head_sha) {
        throw new CliError(`Push прошёл, но origin на ${remoteSha.slice(0, 8)} вместо ${facts.head_sha.slice(0, 8)}. Кто-то запушил параллельно.`, 1, 'not_pushed');
      }
      say(`✅ Запушено в ${mr.source_branch} (${facts.head_sha.slice(0, 8)}).`);
      // До сборки: упадёт она - следующая попытка работы не найдёт, и находки пропали бы.
      if (note) await tellOwner(`MR !${mr.iid} ${mr.title}: ветку обновил. Итог ревью:\n${mr.web_url}\n\n${note}`, { opts, say });

      // Пайплайн build жмёт fsh, не агент.
      say('⏳ Жду, пока GitLab создаст пайплайн…');
      const pipeline = await waitMRPipeline(g, repo, mr.iid, facts.head_sha, {
        signal, ...(opts.intervalMs ? { intervalMs: opts.intervalMs } : {}),
      });
      const jobs = await g.getJobs(repo, pipeline.id);
      // resolve-all и watch флаг не передают: имя джобы тогда из конфига проекта.
      const buildJob = opts.buildJob || opts.cfg?.buildJob || 'build_image';
      const build = findJob(jobs, buildJob);
      if (!build) {
        throw new CliError(`Build-джоба "${buildJob}" не найдена в пайплайне #${pipeline.id}.\nДоступные: ${jobs.map((j) => j.name).join(', ')}`, 1, 'job_not_found');
      }
      say(`▶ Запускаю build: ${build.name} (#${build.id}) в пайплайне #${pipeline.id}`);
      const started = await startJob(g, repo, build);
      if (started) say(`   ${build.status} → ${started.status} (#${started.id})`);
      const final = await waitJob({
        g, repo, pipelineId: pipeline.id, jobId: (started ?? build).id,
        label: build.name, quiet: opts.quiet, onTick: opts.onTick,
        // Свежий push создаёт новый пайплайн: build-джоба сначала created, до неё ещё
        // не дошла стадия. waitJob сыграет её, когда она станет manual, а не будет ждать впустую.
        onManual: (job) => startJob(g, repo, job),
        signal,
        ...(opts.intervalMs ? { intervalMs: opts.intervalMs } : {}),
      });
      if (final.status !== 'success') {
        throw new CliError(`Build завершился: ${final.status}.\nДетали: ${final.web_url}`, 1, 'build_failed');
      }
      return {
        pipeline: { id: pipeline.id, status: pipeline.status, web_url: pipeline.web_url },
        build: jobJSON(final, 'success'),
      };
    },

    renderPlan(plan, log) {
      log(`🔍 План конфликта (dry-run), MR !${plan.mr} ${plan.source_branch} → ${plan.target_branch}`);
      log(`   конфликт: ${plan.conflict_files.length ? `⚠ да, файлов ${plan.conflict_files.length}` : plan.sync ? `нет, ветка отстаёт на ${plan.behind}: синхронизация` : '✅ нет (ничего делать не нужно)'}`);
      plan.conflict_files.forEach((f) => log(`     ${f}`));
      log(`   worktree: ${plan.worktree_root}/conflict-${plan.mr}-<ts>`);
      log(`   агент: ${plan.agent} (headless)`);
      plan.steps.forEach((s, i) => log(`   ${i + 1}. ${s}`));
    },

    result({ target: mr, run, pre, facts, verdict, published, say }) {
      say(pre.sync ? `✅ Ветка MR !${mr.iid} обновлена от ${mr.target_branch}, build успешен.` : `✅ Конфликт решён, MR !${mr.iid} обновлён, build успешен.`);
      return {
        ok: true,
        run: run.id,
        mr: mr.iid,
        head_sha: facts.head_sha,
        commits_ahead: facts.commits_ahead,
        conflict_files: pre.conflictFiles,
        cross_review: facts.cross_review,
        sync: Boolean(pre.sync),
        judge: verdict
          ? { decision: verdict.decision, confidence: verdict.confidence, summary: verdict.summary, profile: verdict.meta.profile, cost: verdict.meta.cost }
          : { skipped: true },
        ...published,
      };
    },
  },
};
