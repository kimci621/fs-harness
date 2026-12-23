import { failJob, finishJob, LANES, nextJob, subjectOf, WIDTH } from './auto-queue.js';
import { askOwner } from './asks.js';
import { cantDo, sayInThread } from './auto-chat.js';
import { escapeHtml } from './tgbot.js';
import { isPaused } from './pause.js';

export const LIMIT_CODES = new Set(['agent_rate_limited', 'judge_rate_limited']);
export const hhmm = (ms) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// Разбор очереди автономного режима: полосы независимы, внутри полосы разом идёт не больше WIDTH дел.
// handlers: вид дела → async (job, api) → { text?, buttons? }; исключение - сбой дела.
// api.ask - вопрос владельцу: вернёт ответ или отложит дело до ответа.
export function createRunner({ stateRoot, handlers, loadCfg, env, makeCtx, say, log, signal, now = () => Date.now(), retryButtons = () => undefined }) {
  const lanes = new Map(LANES.map((lane) => [lane, new Map()])); // полоса → что в ней сейчас идёт
  // О паузе из-за лимита говорим один раз на срок, а не на каждое дело.
  const toldLimits = new Set();

  async function runOne(job) {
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
    const ask = (q) => askOwner(
      stateRoot,
      { title: job.title, ...q, key: `${job.key}#${q.key}`, job: job.key },
      (text, buttons) => say(cfg, text, buttons),
      { now: now() },
    );
    const busy = (iid) => [...lanes.values()].some((running) => running.has(subjectOf({ project: job.project, iid })));
    try {
      const res = (await handlers[job.kind](job, { cfg, ctx: makeCtx(cfg), signal, stateRoot, now, log, ask, busy })) ?? {};
      // Вернулось без ошибки - сделано, даже если демон уже останавливают: повтор написал бы людям второй раз.
      finishJob(stateRoot, job, { now: now(), result: res.result ?? null });
      if (res.text) await say(cfg, res.text, res.buttons).catch((err) => log(`${cfg.repo}: итог дела ${job.key} не отправлен - ${err.message}`));
    } catch (err) {
      // Остановка демона - не сбой: дело возьмёт следующий запуск с теми же попытками.
      if (signal.aborted) return;
      const limited = LIMIT_CODES.has(err.code);
      if (limited) err.postpone = true;
      const { attempts, next_at, tell } = failJob(stateRoot, job, err, { now: now() });
      log(`${cfg.repo}: дело ${job.key} ${err.postpone ? 'ждёт' : 'не вышло'} (${err.code ?? 'failed'}: ${String(err.message).split('\n')[0]}), снова ${hhmm(next_at)}`);
      const limitKey = `${err.code}:${hhmm(next_at)}`;
      let text = null;
      if (limited && !toldLimits.has(limitKey)) {
        toldLimits.add(limitKey);
        text = `⏳ Лимит подписки до ${hhmm(next_at)}: ${escapeHtml(job.title || job.key)} и другие дела подождут, продолжу сам.`;
      } else if (tell) {
        text = `${err.report ?? `❌ ${escapeHtml(job.title || job.key)}: ${escapeHtml(err.message)}`}\n\n🙋 Сбой ${attempts}-й раз подряд. Следующая попытка ${hhmm(next_at)}, продолжу сам, пока не получится.`;
      }
      if (tell && job.chat) await sayInThread(makeCtx(cfg), job.chat, cantDo(cfg)).catch((e) => log(`${cfg.repo}: ответ в тред не ушёл - ${e.message}`));
      if (text) await say(cfg, text, tell ? retryButtons(cfg, job) : undefined).catch((e) => log(`${cfg.repo}: сообщение о сбое не ушло - ${e.message}`));
    }
  }

  // Разбудить полосу: занять свободные места. Закончилось дело - на его место берётся следующее.
  function kick(lane) {
    const running = lanes.get(lane);
    try {
      // Стоп-файл поднят - новое дело не берём, начатое доделываем.
      for (let job; running.size < (WIDTH[lane] ?? 1) && !signal.aborted && !isPaused(stateRoot) && (job = nextJob(stateRoot, lane, { now: now(), busy: running }));) {
        const subject = subjectOf(job);
        running.set(subject, runOne(job)
          .finally(() => running.delete(subject))
          .then(() => kick(lane), (err) => log(`очередь ${lane}: ${err.message}`)));
      }
    } catch (err) {
      log(`очередь ${lane}: ${err.message}`);
    }
  }

  return {
    kick,
    async idle() {
      for (let left; (left = [...lanes.values()].flatMap((running) => [...running.values()])).length;) await Promise.all(left);
    },
  };
}
