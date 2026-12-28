import { cmdResolveAll } from './commands/resolve-all.js';
import { escapeHtml, formatResolveAllTelegram } from './tgbot.js';
import { SELF } from './actions/threads.js';
import { dropAsk, UNTIL_ANSWER } from './asks.js';
import { sayInThread } from './auto-chat.js';
import { recordStep } from './auto-queue.js';
import { CliError } from './errors.js';
import { truncate } from './format.js';

// Сбой разбора MR одной ошибкой: по коду и сроку очередь решает, когда пробовать снова.
export function resolveFailure(res, iid) {
  const e = (res?.mrs ?? []).find((m) => m.iid === iid);
  if (!e) return null;
  const bad = [e.sync, e.threads].filter((s) => ['failed', 'locked'].includes(s?.status));
  if (!bad.length && !e.error) return null;
  const limited = bad.find((s) => /rate_limited$/.test(s.code ?? ''));
  const first = limited ?? bad.find((s) => s.status === 'failed') ?? bad[0];
  const err = new CliError(first?.error ?? e.error ?? 'разбор не удался', 1, first?.code ?? 'failed');
  err.retry_after = Math.max(0, ...bad.map((s) => s.retry_after ?? 0));
  // MR держит другой процесс - это не наш сбой, просто ждём.
  err.postpone = bad.length > 0 && bad.every((s) => s.status === 'locked');
  err.question = e.sync?.question ?? null;
  err.report = formatResolveAllTelegram(res, iid);
  return err;
}

// Чего не хватило агенту - первым: длинная переписка обрезается, вопрос нет.
const threadText = (t, url) => [
  t.ask, [t.where, url].filter(Boolean).join('\n'), truncate(t.notes.map((n) => `${n.author}: ${n.body}`).join('\n\n'), 1500),
  'Можно ответить своим текстом: передам агенту, он поправит или ответит ревьюеру.',
].filter(Boolean).join('\n\n');

// Вопрос по каждому треду, который агент не решил. Ответы складываем к решениям, без ответа - тред ждёт дальше.
async function askThreads(threads, decisions, ask, url) {
  decisions.asked = [];
  let fresh = false;
  let waiting = null;
  for (const t of threads) {
    const had = decisions.threads[t.mark] ?? [];
    try {
      const { answer } = await ask({
        ...UNTIL_ANSWER, key: `thread:${t.mark}:${had.length}`, text: threadText(t, url),
        options: ['Поправь, как просят', 'Оставь как есть и объясни почему', SELF],
      });
      decisions.threads[t.mark] = [...had, answer];
      fresh = true;
    } catch (err) {
      if (err.code !== 'waiting_owner') throw err;
      decisions.asked.push(t);
      waiting = err;
    }
  }
  return { fresh, waiting };
}

// Итог в тред, где просили разобрать комментарии: что ответил по каждому, вместе с причинами отказа.
const chatText = (answers, left, url) => [
  `Разобрал комментарии в MR: ${url}`, ...answers.map((a) => `- ${truncate(a.replace(/\s+/g, ' '), 300)}`),
  left ? `Осталось тредов: ${left}, отвечу в них отдельно.` : null,
].filter(Boolean).join('\n');

// Конфликт, отставание и треды одного моего MR. Где решает только владелец - спрашиваем сразу и ждём ответа.
export async function resolveMrJob(job, api, resolveAll = cmdResolveAll) {
  const { ctx, signal, stateRoot, ask, now, log, retryMs } = api;
  const save = (patch) => recordStep(stateRoot, job, patch, { signal, now, log, retryMs });
  const decisions = { choices: [...(job.decisions?.choices ?? [])], threads: { ...job.decisions?.threads }, asked: job.decisions?.asked ?? [] };
  if (job.question) {
    const { id, sha, text, options } = job.question;
    const key = `choice:${id}`;
    if ((await ctx.g.getMR(ctx.repo, job.iid)).sha === sha) {
      const { answer } = await ask({ ...UNTIL_ANSWER, key, text, options });
      decisions.choices.push({ question: text, answer });
    } else dropAsk(stateRoot, `${job.key}#${key}`);
    await save({ question: null, decisions });
  }
  // Ответы по тредам забираем до работы: иначе агент начал бы без них.
  if ((await askThreads(decisions.asked, decisions, ask, job.url)).fresh) await save({ decisions });
  // В чате просили разобрать комментарии: каждому просившему один ответ в его тред.
  let answered = job.answered ?? [];
  let chats = (job.chats ?? []).filter((c) => !answered.includes(c.post));
  let chatError = null;
  for (;;) {
    const res = await resolveAll(ctx, {
      only: [job.iid], yes: true, asObject: true, signal, crossReview: true, gates: true, limitsRoot: stateRoot, decisions, quiet: chats.length > 0,
    });
    const entry = (res?.mrs ?? []).find((m) => m.iid === job.iid);
    const owner = entry?.threads?.owner ?? [];
    if (chats.length && entry?.threads?.replied?.length) {
      const text = chatText(entry.threads.answers ?? [], owner.length, job.url);
      for (const chat of [...new Map(chats.map((c) => [c.root, c])).values()]) {
        try {
          await sayInThread(ctx, chat, text);
          const same = chats.filter((c) => c.root === chat.root).map((c) => c.post);
          answered = [...answered, ...same];
          chats = chats.filter((c) => c.root !== chat.root);
          await save({ answered });
        } catch (err) {
          if (signal?.aborted) throw err;
          chatError = err.message;
        }
      }
    }
    const failed = resolveFailure(res, job.iid);
    if (failed?.question) {
      const { text, options, sha } = failed.question;
      const question = { sha, options, id: `${String(sha).slice(0, 8)}-${decisions.choices.length}`, text: `${text}\n\n${job.url}` };
      await save({ question });
      await ask({ ...UNTIL_ANSWER, key: `choice:${question.id}`, text: question.text, options });
    }
    if (failed) throw failed;
    // Тред закрыли или в нём новая реплика: прежний вопрос больше не нужен.
    for (const t of decisions.asked) {
      if (!owner.some((o) => o.mark === t.mark)) dropAsk(stateRoot, `${job.key}#thread:${t.mark}:${decisions.threads[t.mark]?.length ?? 0}`);
    }
    const { fresh, waiting } = await askThreads(owner, decisions, ask, job.url);
    if (fresh || waiting) await save({ decisions });
    if (fresh) continue;
    const report = formatResolveAllTelegram(res, job.iid);
    if (waiting) throw Object.assign(waiting, { note: entry.threads.status === 'done' ? report : null });
    let missed = '';
    if (chats.length) {
      await save({ answered: [...answered, ...chats.map((c) => c.post)] });
      missed = `\n🙋 В чате писали про комментарии к этому MR, а ответа туда я не отправил: ${chatError ? escapeHtml(chatError) : 'отвечать в тредах мне было нечего'}. Посмотри сам.`;
    }
    // Работы не нашлось, и человек её не ждал (дело положила сверка) - молчим.
    return { text: entry || job.asked ? `${report}${missed}` : null, result: { mr: entry ? 'done' : 'idle' } };
  }
}
