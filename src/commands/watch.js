import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pollOnce, daemonSecretIssues, workPrint, DEFAULT_BEHIND_THRESHOLD } from '../watch.js';
import { getTelegramTarget } from '../notify.js';
import { sendButtons, sendMessage, formatWatchEvent, fixButtons, issueFixButton, stripHtml, formatResolveAllTelegram, escapeHtml } from '../tgbot.js';
import { cmdResolveAll } from './resolve-all.js';
import { gitProbe } from './resolve-all.js';
import { loadConfig, expandHome } from '../config.js';
import { gcScratchPaths, gcWorktrees, runHasCommit } from '../worktrees.js';
import { hasFolder, readMetas } from '../agent/journal.js';
import { sweepDeadRuns } from '../dead-runs.js';
import { sweepTmp } from '../tmp.js';
import { gcLocks } from '../locks.js';
import { createGlab } from '../glab.js';
import { createCtx } from '../registry.js';
import { listAuto, advanceTask } from '../auto.js';
import { CliError } from '../errors.js';
import { runWaits } from '../waits.js';
import { LANES, pruneJobs, putJob } from '../auto-queue.js';
import { createRunner } from '../auto-runner.js';
import { resolveMrJob } from '../auto-jobs.js';
import { draftJob, issueJob, reviewOrFix } from '../auto-chat.js';
import { ciJob, mrWork, remindOrAsk } from '../auto-mr.js';
import { epicJob, epicWork, isMain, readEpics } from '../epics.js';
import { pollJira } from '../auto-jira.js';
import { fixJob, pickTasks, taskJob } from '../auto-task.js';
import { deployJob } from '../auto-deploy.js';

const BOT_STATE_ROOT = path.join(homedir(), '.local', 'state', 'fs-harness');

// Временный сбой autoResolve демон повторяет сам: не больше двух раз на событие, пауза от 5 минут.
const MAX_AUTO_RETRIES = 2;
const RETRY_DELAY_MS = 5 * 60_000;

// Через сколько повторить разбор MR; null — сбой не временный или работы нет.
// Временный: упал процесс агента, рейт-лимит, MR занят другим процессом.
export function retryDelayMs(res, iid) {
  const e = (res?.mrs ?? []).find((m) => m.iid === iid);
  const bad = e?.sync ? [e.sync, e.threads].filter((s) => ['failed', 'locked'].includes(s?.status)) : [];
  if (!bad.length || !bad.every((s) => s.status === 'locked' || s.transient)) return null;
  return Math.max(RETRY_DELAY_MS, ...bad.map((s) => (s.retry_after ?? 0) * 1000));
}

const behindThresholdOf = (cfg) => Number(cfg?.watch?.behindThreshold) || DEFAULT_BEHIND_THRESHOLD;

// fsh watch — один опрос моих MR: новые треды ко мне, появившийся конфликт, отставание через порог.
// Только уведомляет: одно сообщение на MR с кнопкой resolve-all для fsh bot. Очередь и воркер не трогает.
export async function cmdWatch(ctx, { json, asObject, file, probe, autoResolve, stateRoot = BOT_STATE_ROOT, fetchImpl = fetch } = {}) {
  const projectDir = expandHome(ctx.cfg?.projectDir || '');
  const gitOk = Boolean(projectDir) && existsSync(path.join(projectDir, '.git'));
  const usedProbe = probe ?? (gitOk ? gitProbe(projectDir) : null);
  const { first, events, errors, snapshot } = await pollOnce({
    ctx,
    probe: usedProbe,
    behindThreshold: behindThresholdOf(ctx.cfg),
    // Застрявшие MR считаются только в автономном режиме: человек за машиной решает сам.
    staleDays: autoResolve === true ? Number(ctx.cfg?.watch?.staleDays ?? 14) : 0,
    ...(file ? { file } : {}),
  });

  const target = getTelegramTarget(ctx.cfg);
  // Кнопку жмёт fsh bot, а он без allowlist не стартует: без списка кнопка была бы мёртвой.
  // С autoResolve разбор запускает демон сам — кнопка лишняя.
  const auto = autoResolve === true || Boolean(ctx.cfg?.watch?.autoResolve);
  const withButton = !auto && (ctx.cfg?.telegram?.allowed_user_ids ?? []).length > 0;
  let notified = 0;
  for (const e of target ? events : []) {
    const text = formatWatchEvent(e, ctx.repo) + (auto ? '\n\n🤖 Разбираю сам, итог пришлю.' : '');
    try {
      if (withButton) {
        const nonce = issueFixButton(stateRoot, { project: ctx.cfg?.activeProject ?? '', repo: ctx.repo, iid: e.iid });
        await sendButtons(target.token, target.chatId, text, fixButtons(e.iid, nonce), { fetchImpl });
      } else {
        await sendMessage(target.token, target.chatId, text, { fetchImpl });
      }
      notified++;
    } catch (err) {
      console.error(`⚠ Уведомление по !${e.iid} не ушло: ${err.message}`);
    }
  }

  const result = { ok: true, first, mrs: snapshot.mrs.length, events, errors, git: Boolean(usedProbe), notified };
  if (asObject) return { ...result, rows: snapshot.mrs };
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  if (!usedProbe) console.log('⚠ Каталог проекта не настроен (projectDir) — конфликт и отставание не считаются.');
  for (const er of errors) console.log(`⚠ !${er.iid}: не посчитать состояние — ${er.error}`);
  if (first) {
    console.log(`Первый снимок ${ctx.repo}: ${snapshot.mrs.length} моих открытых MR. Сравнивать пока не с чем.`);
    return result;
  }
  console.log(`${ctx.repo}: MR с событиями ${events.length}.`);
  for (const e of events) console.log(`\n${stripHtml(formatWatchEvent(e))}`);
  if (notified) console.log(`\nОтправлено в Telegram: ${notified}.`);
  return result;
}

const stamp = (d = new Date()) => d.toISOString().slice(11, 19);

// fsh watch --daemon — тот же опрос по кругу и по всем проектам конфига.
// Конфиг перечитывается каждым циклом: выключатель проекта должен работать на ходу.
export async function cmdWatchDaemon(opts = {}, deps = {}) {
  const {
    env = process.env,
    loadCfg = loadConfig,
    makeCtx = defaultCtx,
    poll = cmdWatch,
    sleep = sleepFor,
    now = () => Date.now(),
    cycles = Infinity,
    log = console.log,
    beat = () => {},
  } = deps;

  const names = Object.keys(loadCfg(env, {}).projects ?? {});
  if (!names.length) throw new CliError('В конфиге нет проектов — демону нечего опрашивать. См. fsh config show.', 1, 'config_invalid');

  const issues = startupIssues(names, { env, loadCfg });
  if (issues.length) {
    throw new CliError(
      'Демон не стартует: на залоченном экране keychain ключей не отдаёт, и он молча встанет ночью.\n' +
        issues.map((i) => `  export ${i.envName}=… — ${i.why}`).join('\n') +
        '\nПроверить целиком: fsh doctor --daemon. Готовый юнит с env: fsh watch install.',
      1,
      'secret_missing',
    );
  }

  const forceResolve = opts.autoResolve === true;
  let stopped = false;
  let wake = null;
  // Сигнал будит демон посреди сна: иначе остановка ждала бы целый интервал.
  const stop = () => { stopped = true; ac.abort(); wake?.(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const last = new Map();
  // autoResolve: разборы идут по одному в очереди, повтор того же MR в очередь не встаёт.
  let chain = Promise.resolve();
  // MR в очереди → номер повтора; новое событие сбрасывает его в 0.
  const queued = new Map();
  const ac = new AbortController();
  const resolveAll = deps.resolveAllImpl || cmdResolveAll;
  const stateRoot = deps.stateRoot ?? BOT_STATE_ROOT;
  const say = deps.sayImpl || (async (cfg, text, buttons) => {
    const t = getTelegramTarget(cfg);
    if (!t) return;
    if (buttons) return sendButtons(t.token, t.chatId, text, buttons);
    return sendMessage(t.token, t.chatId, text);
  });
  const schedule = deps.schedule || ((fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  });
  // Отложенные повторы: MR → отмена таймера.
  // ponytail: живут в памяти, перезапуск демона их теряет; станет важно — хранить в state-файле.
  const retries = new Map();
  const autoResolve = (cfg, e, attempt = 0) => {
    const key = `${cfg.repo}!${e.iid}`;
    // Разбор уже в очереди: новое событие делает его разбором события, счёт повторов с нуля.
    if (queued.has(key)) {
      if (attempt === 0) queued.set(key, 0);
      return;
    }
    // Новое событие важнее отложенного повтора: разбор идёт сейчас.
    retries.get(key)?.();
    retries.delete(key);
    queued.set(key, attempt);
    chain = chain.then(async () => {
      if (stopped) return;
      log(`${stamp()} ${cfg.repo}: resolve-all !${e.iid}…`);
      const cmd = `<code>fsh resolve-all ${e.iid}${cfg.activeProject ? ` -P ${cfg.activeProject}` : ''}</code>`;
      // Событие уже в снимке: дальше разбор сам не начнётся, и это надо сказать прямо.
      const giveUp = (text) => {
        let buttons;
        // Кнопку жмёт fsh bot, а он без allowlist не стартует: без списка кнопка была бы мёртвой.
        if ((cfg.telegram?.allowed_user_ids ?? []).length) {
          try {
            buttons = fixButtons(e.iid, issueFixButton(stateRoot, { project: cfg.activeProject ?? '', repo: cfg.repo, iid: e.iid }), '🔁 Повторить');
          } catch (err) {
            log(`${stamp()} ${cfg.repo}: кнопка «Повторить» не выдана — ${err.message}`);
          }
        }
        const how = buttons ? `Повторить: кнопка ниже или ${cmd}` : `Доделать руками: ${cmd}`;
        return say(cfg, `${text}\n\n🙋 Сам больше не возьмусь: снова возьму только на новой реплике или новом конфликте.\n${how}`, buttons);
      };
      try {
        // Кросс-ревью здесь нет: watch.autoResolve включает человек за машиной, двадцать минут
        // my-review на каждый разбор ему не нужны. Без владельца (fsh up --auto) работает очередь ниже.
        const res = await resolveAll(makeCtx(cfg), { only: [e.iid], yes: true, asObject: true, signal: ac.signal, crossReview: false });
        const text = formatResolveAllTelegram(res, e.iid);
        if (!text.startsWith('❌')) return await say(cfg, text);
        const n = queued.get(key);
        const delay = n < MAX_AUTO_RETRIES && !stopped ? retryDelayMs(res, e.iid) : null;
        if (delay == null) return await giveUp(text);
        // Telegram моргнул — повтор всё равно нужен: он про MR, а не про сообщение.
        await say(cfg, `${text}\n\n🔁 Сбой временный: повторю сам через ${Math.round(delay / 60_000)} мин (повтор ${n + 1} из ${MAX_AUTO_RETRIES}).`)
          .catch((err) => log(`${stamp()} ${cfg.repo}: сообщение о повторе не ушло — ${err.message}`));
        retries.set(key, schedule(() => {
          retries.delete(key);
          // Пока ждали, человек мог выключить автоматику или убрать проект: конфиг читаем заново.
          let fresh;
          try {
            fresh = loadCfg(env, { project: cfg.activeProject });
          } catch (err) {
            return log(`${stamp()} ${cfg.repo}: повтор !${e.iid} отменён — конфиг не читается: ${err.message}`);
          }
          if (fresh.watch?.enabled === false || !fresh.watch?.autoResolve) return log(`${stamp()} ${cfg.repo}: повтор !${e.iid} отменён — autoResolve выключен`);
          autoResolve(fresh, e, n + 1);
        }, delay));
      } catch (err) {
        log(`${stamp()} ${cfg.repo}: resolve-all !${e.iid} упал — ${err.message}`);
        await giveUp(`❌ resolve-all !${e.iid} упал: ${escapeHtml(err.message)}`).catch(() => {});
      } finally {
        queued.delete(key);
      }
    });
  };
  // Автономный режим: владельца нет, поэтому дела лежат на диске и повторяются, пока не выйдут.
  const runner = forceResolve ? createRunner({
    stateRoot, loadCfg, env, makeCtx, say, now, signal: ac.signal,
    log: (m) => log(`${stamp()} ${m}`),
    hasCommit: (mr, sha) => runHasCommit(mr, sha, { runsRoot: opts.runsDir ? expandHome(opts.runsDir) : undefined }),
    handlers: { mr: (job, api) => resolveMrJob(job, api, resolveAll), review: reviewOrFix, issue: issueJob, draft: draftJob, ci: ciJob, remind: remindOrAsk, epic: epicJob, task: taskJob, fix: fixJob, deploy: deployJob, ...deps.handlers },
    retryButtons: (cfg, job) => (job.kind === 'mr' && (cfg.telegram?.allowed_user_ids ?? []).length
      ? fixButtons(job.iid, issueFixButton(stateRoot, { project: cfg.activeProject ?? '', repo: cfg.repo, iid: job.iid }), '🔁 Повторить')
      : undefined),
  }) : null;
  const mrJob = (cfg, mr, more) => ({
    key: `mr:${cfg.repo}!${mr.iid}`, kind: 'mr', lane: 'mr', project: cfg.activeProject, repo: cfg.repo,
    iid: mr.iid, title: `!${mr.iid} ${mr.title ?? ''}`.trim(), url: mr.url ?? '', ...more,
  });
  // События - сразу. Потом сверка: работа, что осталась в снимке без дела, тоже встаёт в очередь.
  const queueMrs = (cfg, polled) => {
    // MR из главной ветки (master → dev) ведёт человек: в главные ветки режим не пишет.
    const [events, rows] = [polled.events, polled.rows ?? []].map((list) => list.filter((m) => !isMain(m.branch ?? '', cfg.targetBranch)));
    const print = (iid) => {
      const row = rows.find((r) => r.iid === iid);
      return row ? workPrint(row, { behindThreshold: behindThresholdOf(cfg) }) : null;
    };
    for (const e of events) putJob(stateRoot, mrJob(cfg, e, { print: print(e.iid), asked: true }), { now: now() });
    for (const row of rows) if (print(row.iid)) putJob(stateRoot, mrJob(cfg, row, { print: print(row.iid) }), { now: now(), fresh: false });
    for (const row of rows) {
      for (const work of mrWork(row, { remindDays: Number(cfg.auto?.remindDays) || 0, now: now() })) {
        putJob(stateRoot, mrJob(cfg, row, { ...work, key: `${work.kind}:${cfg.repo}!${row.iid}` }), { now: now(), fresh: false });
      }
    }
    for (const epic of readEpics(stateRoot).filter((e) => e.project === cfg.activeProject)) {
      putJob(stateRoot, { ...epicWork(epic, rows, { now: now() }), key: `epic:${cfg.repo}:${epic.branch}`, project: cfg.activeProject, repo: cfg.repo }, { now: now(), fresh: false });
    }
  };
  // Jira у проектов часто общая: опрашиваем раз на адрес, со снимками MR всех проектов.
  const mrRows = new Map();
  const lastJira = new Map();
  const watchJira = async () => {
    for (const name of Object.keys(loadCfg(env, {}).projects ?? {})) {
      const cfg = loadCfg(env, { project: name });
      const base = cfg.jira?.baseUrl;
      if (stopped || !base || cfg.watch?.enabled === false || now() - (lastJira.get(base) ?? -Infinity) < 300_000) continue;
      lastJira.set(base, now());
      try {
        const { told } = await (deps.pollJiraImpl || pollJira)({ ctx: makeCtx(cfg), cfg, rows: [...mrRows.values()].flat(), stateRoot, say, now: now() });
        if (told) log(`${stamp()} jira: новостей по задачам ${told}`);
      } catch (err) {
        log(`${stamp()} jira: опрос упал - ${err.message}`);
      }
    }
  };
  // Новые задачи владельца: раз в 10 минут, у проектов, где задан фильтр auto.tasks.
  let lastPick = -Infinity;
  const pickNew = async () => {
    if (stopped || now() - lastPick < 600_000) return;
    lastPick = now();
    for (const name of Object.keys(loadCfg(env, {}).projects ?? {})) {
      const cfg = loadCfg(env, { project: name });
      if (!cfg.auto?.tasks || cfg.watch?.enabled === false) continue;
      try {
        const keys = await (deps.pickTasksImpl || pickTasks)({ ctx: makeCtx(cfg), cfg, stateRoot, now: now() });
        if (keys.length) {
          log(`${stamp()} ${cfg.repo}: беру задачи ${keys.join(', ')}`);
          await say(cfg, `🛠 Беру в работу: ${keys.map((k) => `${escapeHtml(cfg.jira.baseUrl.replace(/\/+$/, ''))}/browse/${k}`).join('\n')}`);
        }
      } catch (err) {
        log(`${stamp()} ${cfg.repo}: новые задачи не взяты - ${err.message}`);
      }
    }
  };
  // Нужна ли папка упавшего рана, зависит от его MR.
  const mrState = async (repo, iid) => {
    const cfg = Object.keys(loadCfg(env, {}).projects ?? {}).map((name) => loadCfg(env, { project: name })).find((c) => c.repo === repo);
    if (!cfg) throw new Error(`${repo} нет в конфиге`);
    return (await makeCtx(cfg).g.getMR(repo, iid)).state;
  };
  let lastGc = 0;
  let lastDead = -Infinity;
  let lastWaits = -Infinity;
  let lastSweep = now();
  let lastPrune = -Infinity;
  const runsRoot = opts.runsDir ? expandHome(opts.runsDir) : undefined;
  const asked = new Set(); // раны, ради чьих папок уборку уже звали раньше срока
  let storeDown = false; // о сломанной базе говорим один раз
  let cycle = 0;
  log(`${stamp()} watcher: проекты ${names.join(', ')}`);
  try {
    while (!stopped && cycle < cycles) {
      cycle++;
      beat();

      const rootCfg = loadCfg(env, {});
      // Умершие раны ищем раз в минуту. Папки брошенных и протухших убираем сразу, кто бы их ни отметил.
      const everyMinute = now() - lastDead >= 60_000;
      if (everyMinute) {
        lastDead = now();
        try {
          for (const { id, meta } of sweepDeadRuns({ root: runsRoot })) log(`${stamp()} ран ${id} брошен: процесс ${meta.pid} умер посреди работы`);
          for (const { id, meta } of readMetas(runsRoot)) {
            if (!['abandoned', 'expired'].includes(meta.state) || asked.has(id) || !hasFolder(meta)) continue;
            asked.add(id);
            lastGc = -Infinity;
          }
        } catch (err) {
          log(`${stamp()} проверка умерших ранов упала - ${err.message}`);
        }
      }

      // Авто-gc worktree: не чаще раза в час
      const gcDays = rootCfg.workspace?.gcOlderThanDays ?? 7;
      if (gcDays > 0 && now() - lastGc >= 3600_000) {
        lastGc = now();
        const gc = deps.gcWorktreesImpl || gcWorktrees;
        try {
          const projectDirs = Object.values(rootCfg.projects ?? {})
            .map((p) => (p.dir ? expandHome(p.dir) : null))
            .filter(Boolean);
          const cleaned = await gc({
            root: rootCfg.workspace?.root ? expandHome(rootCfg.workspace.root) : undefined,
            runsRoot,
            projectDirs,
            olderThanDays: gcDays,
            dryRun: false,
            now: now(),
            mrState,
            say: (msg) => log(`${stamp()} ${msg}`),
          });
          if (cleaned?.length) {
            log(`${stamp()} gc: удалено ${cleaned.length} устаревших worktree`);
          }
        } catch (err) {
          log(`${stamp()} gc worktrees не удался: ${err.message}`);
        }
        try {
          const scratch = gcScratchPaths({
            rules: rootCfg.workspace?.cleanup ?? [],
            now: now(),
            dryRun: false,
            say: (msg) => log(`${stamp()} ${msg}`),
          });
          if (scratch.length) log(`${stamp()} gc: убрано ${scratch.length} временных каталогов и файлов`);
        } catch (err) {
          log(`${stamp()} gc временных каталогов не удался: ${err.message}`);
        }
        try {
          const freed = (deps.gcLocksImpl || gcLocks)({ root: deps.locksRoot });
          if (freed.length) log(`${stamp()} gc: удалено ${freed.length} локов мёртвых процессов`);
        } catch (err) {
          log(`${stamp()} gc locks не удался: ${err.message}`);
        }
      }
      if (everyMinute) {
        try {
          sweepTmp({ runsRoot, base: deps.tmpBase, say: (m) => log(`${stamp()} ${m}`) });
        } catch (err) {
          log(`${stamp()} gc временных файлов не удался: ${err.message}`);
        }
      }

      let waitSec = 60;
      for (const name of Object.keys(loadCfg(env, {}).projects ?? {})) {
        if (stopped) break;
        const cfg = loadCfg(env, { project: name });
        const intervalSec = Math.max(10, Number(cfg.watch?.intervalSeconds) || 300);
        if (cfg.watch?.enabled === false) continue;
        // Ни разу не опрошенный проект опрашивается сразу: ждать интервал после старта незачем.
        const prev = last.get(name);
        if (prev !== undefined && prev + intervalSec * 1000 > now()) {
          waitSec = Math.min(waitSec, (prev + intervalSec * 1000 - now()) / 1000);
          continue;
        }
        last.set(name, now());
        waitSec = Math.min(waitSec, intervalSec);
        try {
          const r = await poll(makeCtx(cfg), { asObject: true, autoResolve: forceResolve });
          log(`${stamp()} ${cfg.repo}: MR с событиями ${r.events.length}, отправлено ${r.notified}`);
          if (runner) {
            mrRows.set(name, r.rows ?? []);
            queueMrs(cfg, r);
          }
          else if (cfg.watch?.autoResolve) for (const e of r.events) autoResolve(cfg, e);
        } catch (err) {
          // Опрос одного проекта упал — это не повод ронять демон: сеть моргает, токены протухают.
          log(`${stamp()} ${cfg.repo || name}: опрос упал — ${err.message}`);
        }

        // Если включена автоматика и передан флаг --auto-execute — двигаем активные задачи
        if (cfg.automation?.enabled && opts.autoExecute) {
          const autoRoot = opts.autoRoot;
          const advance = deps.advanceTaskImpl || advanceTask;
          const activeTasks = listAuto(autoRoot).filter((t) =>
            ['start', 'implement', 'review', 'ci', 'threads', 'conflict'].includes(t.step),
          );
          for (const t of activeTasks) {
            if (stopped) break;
            try {
              log(`${stamp()} ${cfg.repo}: авто-шаг для ${t.key} (шаг ${t.step})…`);
              const adv = await advance(t.key, {
                cfg,
                ctx: makeCtx(cfg),
                root: autoRoot,
                runsDir: opts.runsDir,
                costsRoot: opts.costsRoot,
                makeProvider: deps.makeProvider,
                spawnAgentImpl: deps.spawnAgentImpl,
                fetchImpl: deps.fetchImpl,
                now,
              });
              if (adv.state?.step !== t.step) {
                log(`${stamp()} ${cfg.repo}: задача ${t.key} перешла ${t.step} → ${adv.state?.step}`);
              }
            } catch (aErr) {
              log(`${stamp()} ${cfg.repo}: ошибка автомата ${t.key} — ${aErr.message}`);
            }
          }

          if (cfg.jira?.baseUrl && cfg.automation?.autoStart) {
            try {
              const projectCtx = makeCtx(cfg);
              const knownKeys = new Set(listAuto(autoRoot).map((t) => t.key));
              const res = await projectCtx.jira().searchJql({ jql: 'assignee = currentUser() AND status = "В работе"' });
              for (const iss of res.issues || []) {
                if (!knownKeys.has(iss.key)) {
                  log(`${stamp()} ${cfg.repo}: новая задача ${iss.key} «В работе», запускаю автомат…`);
                  await advance(iss.key, {
                    cfg,
                    ctx: projectCtx,
                    root: autoRoot,
                    runsDir: opts.runsDir,
                    costsRoot: opts.costsRoot,
                    makeProvider: deps.makeProvider,
                    spawnAgentImpl: deps.spawnAgentImpl,
                    fetchImpl: deps.fetchImpl,
                    now,
                  });
                }
              }
            } catch {
              // Игнорируем сбои поиска Jira
            }
          }
        }
      }
      if (runner) {
        await watchJira();
        await pickNew();
      }
      // Срочное, ответ владельца и повтор по сроку не ждут следующего опроса GitLab.
      if (runner) {
        if (now() - lastSweep >= 60_000) {
          lastSweep = now();
          try {
            await runner.sweep();
            storeDown = false;
          } catch (err) {
            log(`${stamp()} проверка начатого упала - ${err.message}`);
            if (!storeDown) await say(rootCfg, `❌ База дел не отвечает, автономный режим стоит: ${escapeHtml(err.message)}`).catch(() => {});
            storeDown = true;
          }
        }
        // Суточная уборка базы. Не вышла - режим работает дальше, пробуем через час.
        if (now() - lastPrune >= 3600_000) {
          lastPrune = now();
          try {
            await pruneJobs(stateRoot, { now: now() });
          } catch (err) {
            log(`${stamp()} уборка базы дел не удалась: ${err.message}`);
          }
        }
        LANES.forEach((lane) => runner.kick(lane));
        waitSec = Math.min(waitSec, 10);
      }
      // Ожидания ответов (fsh wait) — тем же процессом, раз в 5 минут.
      if (!stopped && now() - lastWaits >= 300_000) {
        lastWaits = now();
        try {
          await (deps.runWaitsImpl || runWaits)({ loadCfg, env, makeCtx, now: now(), log: (m) => log(`${stamp()} ${m}`) });
        } catch (err) {
          log(`${stamp()} wait: проверка упала — ${err.message}`);
        }
      }
      if (stopped) break;
      const cancelSleep = {};
      await Promise.race([sleep(Math.max(1, waitSec) * 1000, cancelSleep), new Promise((r) => { wake = r; })]);
      cancelSleep.cancel?.();
      wake = null;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  await chain;
  await runner?.idle();
  for (const cancel of retries.values()) cancel();
  retries.clear();
  log(`${stamp()} watcher остановлен.`);
  return { ok: true, cycles: cycle, projects: names };
}

// Секреты проверяются по всем проектам сразу: падать на третьем часу из-за второго проекта — глупо.
function startupIssues(names, { env, loadCfg }) {
  const byEnvName = new Map();
  for (const name of names) {
    for (const issue of daemonSecretIssues(loadCfg(env, { project: name }), env)) {
      if (!byEnvName.has(issue.envName)) byEnvName.set(issue.envName, issue);
    }
  }
  return [...byEnvName.values()];
}

const defaultCtx = (cfg) => createCtx({ g: createGlab(undefined, { host: cfg.host }), cfg });

// Таймер сна — единственное, что держит демон живым между опросами: с unref() цикл событий
// пустеет и node молча выходит с кодом 13 сразу после первого круга.
export const sleepFor = (ms, cancelHolder = {}) =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    cancelHolder.cancel = () => clearTimeout(t);
  });

// fsh watch install — печатаем юнит, а не ставим: ~/Library/LaunchAgents это глобальный
// конфиг, и трогать его сами мы не должны (CLAUDE.md).
const UNITS = {
  watch: { args: ['watch', '--daemon'], about: 'fsh watch — фоновый опрос MR', log: 'watch/daemon' },
  // Ключей в юните нет: up читает их из keychain при входе в систему и раздаёт детям сам.
  up: { args: ['up', '--auto'], about: 'fsh up --auto — автономный режим', log: 'up', first: ['# сначала останови fsh up, запущенный руками'] },
};

export function serviceText(cfg = {}, { unit = 'watch', platform = process.platform, node = process.execPath, script = process.argv[1], home = homedir(), path: envPath = process.env.PATH } = {}) {
  const { args, about, log, first = [] } = UNITS[unit];
  const label = `com.fitstars.fs-harness.${unit}`;
  const logFile = path.join(home, '.local', 'state', 'fs-harness', log);
  // В юнит попадают только секреты: chat_id и остальное демон и так читает из конфига.
  const secrets = unit === 'watch' ? [...new Set(daemonSecretIssues(cfg, {}).map((i) => i.envName))] : [];
  // PATH обязателен: launchd даёт /usr/bin:/bin:/usr/sbin:/sbin, а glab лежит в homebrew —
  // без него демон на каждом опросе получает spawn glab ENOENT.
  const vars = [['PATH', envPath ?? ''], ...secrets.map((n) => [n, '<значение>'])];
  const xml = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  if (platform === 'darwin') {
    const envBlock = `  <key>EnvironmentVariables</key>\n  <dict>\n${vars.map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}\n  </dict>\n`;
    return {
      file: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`),
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${script}</string>
${args.map((a) => `    <string>${a}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
${envBlock}  <key>StandardOutPath</key><string>${logFile}.log</string>
  <key>StandardErrorPath</key><string>${logFile}.err.log</string>
</dict>
</plist>`,
      hint: [...first, `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${label}.plist`, `launchctl bootout gui/$(id -u)/${label}   # снять`],
    };
  }

  return {
    file: path.join(home, '.config', 'systemd', 'user', `fsh-${unit}.service`),
    text: `[Unit]
Description=${about}

[Service]
ExecStart=${node} ${script} ${args.join(' ')}
Restart=always
RestartSec=30
${vars.map(([k, v]) => `Environment=${k}=${v}`).join('\n')}

[Install]
WantedBy=default.target`,
    hint: [...first, 'systemctl --user daemon-reload', `systemctl --user enable --now fsh-${unit}.service`, `systemctl --user disable --now fsh-${unit}.service   # снять`],
  };
}

export function cmdWatchInstall(ctx, { json } = {}, name = 'watch') {
  const unit = serviceText(ctx.cfg, { unit: name });
  const result = { ok: true, file: unit.file, text: unit.text, hint: unit.hint };
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  // Сам юнит — в stdout, пояснения — в stderr: тогда `fsh watch install > <файл>` кладёт
  // ровно файл, а человек всё равно видит, что с ним делать.
  console.error(`Сохрани в ${unit.file}:\n`);
  console.log(unit.text);
  console.error(`\nПотом:\n${unit.hint.map((h) => `  ${h}`).join('\n')}`);
  if (unit.text.includes('значение')) console.error('\nЗначения <значение> подставь сам: демон читает секреты только из env.');
  return result;
}
