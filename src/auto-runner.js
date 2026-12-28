import { autoJobs, claimJob, closeJob, failJob, LANES, nextJob, recordStep, releaseJobs, returnJob, subjectOf, unanswered, wakeJob, wakeLimited, WIDTH } from './auto-queue.js';
import { askOwner, currentAsk, listAsks, sendAsk, UNTIL_ANSWER } from './asks.js';
import { cantDo, sayInThread } from './auto-chat.js';
import { escapeHtml } from './tgbot.js';
import { heldLimits, settleLimit } from './limits.js';
import { isPaused } from './pause.js';
import { callsOwner, showToast, toastAsk, toastOwner } from './toast.js';
import { runHasCommit } from './worktrees.js';

export const LIMIT_CODES = new Set(['agent_rate_limited', 'judge_rate_limited']);
const REFILLED = 'Пополнил, продолжай';
export const hhmm = (ms) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// Дела по MR: влит или закрыт - делать нечего. Из них в саму ветку пишут два.
const MR_KINDS = new Set(['mr', 'ci', 'review', 'remind']);
const BRANCH_KINDS = new Set(['mr', 'ci']);
const MR_OVER = { merged: 'MR уже влит', closed: 'MR закрыт' };

// Разбор очереди автономного режима: полосы независимы, внутри полосы разом идёт не больше WIDTH дел.
// handlers: вид дела → async (job, api) → { text?, buttons? }; исключение - сбой дела.
// api.ask - вопрос владельцу: вернёт ответ или отложит дело до ответа.
export function createRunner({ stateRoot, handlers, loadCfg, env, makeCtx, say, log, signal, now = () => Date.now(), retryButtons = () => undefined, hasCommit = runHasCommit, retryMs = 60_000, toast = toastAsk, note = showToast }) {
  const lanes = new Map(LANES.map((lane) => [lane, new Map()])); // полоса → что в ней сейчас идёт
  const live = new Map(); // ключ дела → чем его остановить
  const movedOnce = new Map(); // ключ дела → чужой коммит, из-за которого его уже начинали заново
  // О паузе из-за лимита говорим один раз на срок, а не на каждое дело.
  const toldLimits = new Set();

  // Начатое без хозяина: разбирает дела только этот процесс, значит прежний умер.
  function release() {
    for (const j of releaseJobs(stateRoot, { now: now(), keep: (it) => live.has(it.key) })) {
      log(`дело ${j.key}: процесс ${j.abandoned.pid} умер посреди работы, беру заново`);
    }
  }
  release();

  async function runOne(job) {
    const ac = new AbortController();
    const run = { stop: (reason) => { run.dropped ??= reason; ac.abort(reason); } };
    live.set(job.key, run);
    try {
      await work(job, run, AbortSignal.any([signal, ac.signal]));
    } finally {
      live.delete(job.key);
    }
  }

  async function work(job, run, jobSignal) {
    let cfg;
    try {
      cfg = loadCfg(env, { project: job.project });
    } catch (err) {
      // Проект убрали или конфиг сломан: дело ждёт, остальные идут дальше.
      failJob(stateRoot, job, err, { now: now() });
      return log(`дело ${job.key}: конфиг не читается - ${err.message}`);
    }
    if (cfg.watch?.enabled === false) return void failJob(stateRoot, job, { code: 'project_off', message: 'проект выключен', postpone: true }, { now: now() });
    log(`${cfg.repo}: дело ${job.key}…`);
    const started = now();
    // Вопрос уже показал тост: итог того же захода второй раз не зовёт.
    let called = false;
    const callOwner = (text) => { if (!called && callsOwner(text)) toastOwner(text, note); };
    const ask = (q) => askOwner(
      stateRoot,
      { title: job.title, ...q, key: `${job.key}#${q.key}`, job: job.key },
      (text, buttons) => say(cfg, text, buttons),
      { now: now(), toast: (a) => { called = true; toast(a); } },
    );
    const busy = (iid) => [...lanes.values()].some((running) => running.has(subjectOf({ project: job.project, iid })));
    try {
      const res = (await handlers[job.kind](job, { cfg, ctx: makeCtx(cfg), signal: jobSignal, stateRoot, now, log, ask, busy, retryMs })) ?? {};
      // Кроме владельца об этом никто не знает: пока Telegram не принял, дело не закрываем.
      if (res.must) await say(cfg, res.text, res.buttons).catch((err) => { throw Object.assign(err, { postpone: true }); });
      // Вернулось без ошибки - сделано, даже если демон уже останавливают: повтор написал бы людям второй раз.
      await recordStep(stateRoot, job, { result: res.result ?? null }, { signal, done: true, now, log, retryMs });
      live.delete(job.key);
      log(`${cfg.repo}: дело ${job.key} готово за ${Math.round((now() - started) / 60_000)} мин${res.result ? ` (${Object.entries(res.result).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`);
      callOwner(res.text);
      if (res.text && !res.must) await say(cfg, res.text, res.buttons).catch((err) => log(`${cfg.repo}: итог дела ${job.key} не отправлен - ${err.message}`));
    } catch (err) {
      // Остановка демона - не сбой: дело возьмёт следующий запуск с теми же попытками.
      if (signal.aborted) return void returnJob(stateRoot, job, { now: now() });
      if (run.dropped) {
        const { message, again, tell } = run.dropped;
        if (again) returnJob(stateRoot, job, { now: now() });
        else closeJob(stateRoot, job.key, message, { now: now() });
        log(`${cfg.repo}: дело ${job.key} остановлено - ${message}`);
        if (tell) await say(cfg, `⏹ ${escapeHtml(job.title || job.key)}: ${message}, работу остановил.`).catch((e) => log(`${cfg.repo}: сообщение об остановке не ушло - ${e.message}`));
        return;
      }
      const limited = LIMIT_CODES.has(err.code);
      if (limited) err.postpone = true;
      const failed = failJob(stateRoot, job, err, { now: now() });
      if (!failed) return void log(`${cfg.repo}: дело ${job.key} закрыли или отложили руками, его сбой не важен: ${String(err.message).split('\n')[0]}`);
      const { attempts, next_at, tell } = failed;
      log(`${cfg.repo}: дело ${job.key} ${err.postpone ? 'ждёт' : 'не вышло'} (${err.code ?? 'failed'}: ${String(err.message).split('\n')[0]}), снова ${hhmm(next_at)}`);
      const limitKey = `${err.code}:${hhmm(next_at)}`;
      let text = err.note ?? null;
      if (limited) await askLimits();
      if (limited && !toldLimits.has(limitKey)) {
        toldLimits.add(limitKey);
        text = `⏳ Лимит подписки до ${hhmm(next_at)}: ${escapeHtml(job.title || job.key)} и другие дела подождут, продолжу сам.`;
      } else if (tell) {
        text = `${err.report ?? `❌ ${escapeHtml(job.title || job.key)}: ${escapeHtml(err.message)}`}\n\n🙋 Сбой ${attempts}-й раз подряд. Следующая попытка ${hhmm(next_at)}, продолжу сам, пока не получится.`;
      }
      for (const chat of tell ? unanswered(job) : []) await sayInThread(makeCtx(cfg), chat, cantDo(cfg)).catch((e) => log(`${cfg.repo}: ответ в тред не ушёл - ${e.message}`));
      callOwner(text);
      if (text) await say(cfg, text, tell ? retryButtons(cfg, job) : undefined).catch((e) => log(`${cfg.repo}: сообщение о сбое не ушло - ${e.message}`));
    }
  }

  // Разбудить полосу: занять свободные места. Закончилось дело - на его место берётся следующее.
  function kick(lane) {
    const running = lanes.get(lane);
    try {
      // Стоп-файл поднят - новое дело не берём, начатое доделываем.
      for (let next; running.size < (WIDTH[lane] ?? 1) && !signal.aborted && !isPaused(stateRoot) && (next = nextJob(stateRoot, lane, { now: now(), busy: running }));) {
        const job = claimJob(stateRoot, next, { now: now() });
        if (!job) continue; // закрыли или отложили, пока выбирали
        const subject = subjectOf(job);
        running.set(subject, runOne(job)
          .finally(() => running.delete(subject))
          .then(() => kick(lane), (err) => log(`очередь ${lane}: ${err.message}`)));
      }
    } catch (err) {
      log(`очередь ${lane}: ${err.message}`);
    }
  }

  const drop = (message, more) => Object.assign(new Error(message), { code: 'run_dropped', ...more });

  // Лимит, который сам не вернётся: спрашиваем один раз на лимит и ждём, дела остальных провайдеров идут дальше.
  let asking = false;
  async function askLimits() {
    if (asking) return;
    asking = true;
    try {
      for (const [key, l] of heldLimits(stateRoot)) {
        const without = `Работай без ${key}`;
        const ask = await sendAsk(stateRoot, {
          ...UNTIL_ANSWER, key: `limit:${key}:${l.at}`, title: `Лимит ${key} кончился`, options: [REFILLED, without],
          text: `${l.text}\n\nДо твоего ответа ${key} не запускаю, работа идёт на Claude. «${without}» действует неделю, потом попробую снова.`,
        }, (text, buttons) => say(loadCfg(env, {}), text, buttons), { now: now(), toast });
        if (ask.status !== 'answered') continue;
        // Свой текст - тоже «пробуй»: не пополнил, так лимит вернётся и вопрос придёт заново.
        const refilled = ask.answer !== without;
        // Сначала будим: оборвётся между ними - через минуту повторим.
        if (refilled) wakeLimited(stateRoot, LIMIT_CODES, { now: now() });
        settleLimit(key, refilled, { root: stateRoot, now: now() });
        log(`лимит ${key}: ${ask.answer}`);
      }
    } catch (err) {
      log(`вопрос о лимите не задан - ${err.message}`);
    } finally {
      asking = false;
    }
  }

  // Ответ владельца есть, а дело всё ждёт: бот записал ответ, но до базы дел не достучался.
  function wakeAnswered() {
    const asks = listAsks(stateRoot).filter((a) => a.job).map((a) => currentAsk(stateRoot, a.id, { now: now() })).filter(Boolean);
    const [asked, open] = [new Set(asks.map((a) => a.job)), new Set(asks.filter((a) => a.status === 'open').map((a) => a.job))];
    for (const j of autoJobs(stateRoot, { now: now() })) {
      if (j.status !== 'wait' || j.error?.code !== 'waiting_owner' || j.next_at <= now() || !asked.has(j.key) || open.has(j.key)) continue;
      if (wakeJob(stateRoot, j.key, { now: now() })) log(`дело ${j.key}: ответ уже есть, продолжаю`);
    }
  }

  // Проверка начатого, раз в минуту: дело закрыли руками, MR влит или закрыт, в ветку пришёл чужой коммит.
  async function sweep() {
    release();
    wakeAnswered();
    await askLimits();
    const mrs = new Map();
    const mrOf = (job) => {
      const key = subjectOf(job);
      if (!mrs.has(key)) {
        mrs.set(key, (async () => {
          const cfg = loadCfg(env, { project: job.project });
          return cfg.watch?.enabled === false ? null : { repo: cfg.repo, ...await makeCtx(cfg).g.getMR(cfg.repo, job.iid) };
        })().catch((err) => log(`!${job.iid}: не проверил, жив ли MR - ${err.message}`)));
      }
      return mrs.get(key);
    };
    for (const job of autoJobs(stateRoot, { now: now() })) {
      const run = live.get(job.key);
      if (run && job.status !== 'work') {
        run.stop(drop('дело закрыли или отложили руками', { again: true }));
        continue;
      }
      if (job.status === 'done' || !job.iid || !MR_KINDS.has(job.kind)) continue;
      const mr = await mrOf(job);
      if (!mr) continue;
      const over = MR_OVER[mr.state];
      if (over && live.has(job.key)) live.get(job.key).stop(drop(over, { tell: true }));
      else if (over) {
        if (closeJob(stateRoot, job.key, over, { now: now() })) log(`${mr.repo}: дело ${job.key} закрыто - ${over}`);
      } else if (job.status === 'wait' && job.question && job.question.sha !== mr.sha) {
        // Владелец сам поправил ветку: прежний вопрос устарел.
        if (wakeJob(stateRoot, job.key, { now: now() })) log(`${mr.repo}: дело ${job.key} - в ветке новый коммит, беру заново`);
      } else if (BRANCH_KINDS.has(job.kind) && live.has(job.key) && movedOnce.get(job.key) !== mr.sha
        && hasCommit({ repo: mr.repo, iid: job.iid }, mr.sha) === false) {
        movedOnce.set(job.key, mr.sha);
        live.get(job.key).stop(drop('в ветку пришли новые коммиты, начну заново', { again: true }));
      }
    }
  }

  return {
    kick,
    sweep,
    async idle() {
      for (let left; (left = [...lanes.values()].flatMap((running) => [...running.values()])).length;) await Promise.all(left);
    },
  };
}
