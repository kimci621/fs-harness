import { cmdResolveAll } from './commands/resolve-all.js';
import { formatResolveAllTelegram } from './tgbot.js';
import { SELF } from './actions/threads.js';
import { dropAsk, UNTIL_ANSWER } from './asks.js';
import { recordStep } from './auto-queue.js';
import { CliError } from './errors.js';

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
  err.question = bad.find((s) => s.question)?.question ?? null;
  err.report = formatResolveAllTelegram(res, iid);
  return err;
}

const threadText = (t, url) => [
  t.notes.map((n) => `${n.author}: ${n.body}`).join('\n\n'), t.ask && `Агенту не хватает: ${t.ask}`, [t.where, url].filter(Boolean).join('\n'),
  'Можно ответить своим текстом: передам агенту, он поправит или ответит ревьюеру.',
].filter(Boolean).join('\n\n');

// Вопрос по каждому треду, который агент не решил. Ответы складываем к решениям, без ответа - дело ждёт.
async function askThreads(threads, decisions, ask, url) {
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
      waiting = err;
    }
  }
  return { fresh, waiting };
}

// Конфликт, отставание и треды одного моего MR. Где решает только владелец - спрашиваем сразу и ждём ответа.
export async function resolveMrJob(job, api, resolveAll = cmdResolveAll) {
  const { ctx, signal, stateRoot, ask, now, log, retryMs } = api;
  const save = (patch) => recordStep(stateRoot, job, patch, { signal, now, log, retryMs });
  const decisions = { choices: [...(job.decisions?.choices ?? [])], threads: { ...job.decisions?.threads } };
  if (job.question) {
    const { id, sha, text, options } = job.question;
    const key = `choice:${id}`;
    if ((await ctx.g.getMR(ctx.repo, job.iid)).sha === sha) {
      const { answer } = await ask({ ...UNTIL_ANSWER, key, text, options });
      decisions.choices.push({ question: text, answer });
    } else dropAsk(stateRoot, `${job.key}#${key}`);
    await save({ question: null, decisions });
  }
  // В чате просили разобрать комментарии: итог уходит туда же, один раз.
  const chat = job.chat && job.answered !== job.chat.post ? job.chat : null;
  let told = Boolean(chat) && job.told === chat.post;
  let mmError = null;
  for (;;) {
    const res = await resolveAll(ctx, {
      only: [job.iid], yes: true, asObject: true, signal, crossReview: true, gates: true, limitsRoot: stateRoot, decisions,
      ...(chat ? { replyTo: { post: chat.root, url: job.url } } : {}),
    });
    const entry = (res?.mrs ?? []).find((m) => m.iid === job.iid);
    if (chat && entry?.mm?.status === 'sent' && !told) {
      told = true;
      await save({ told: chat.post });
    }
    if (entry?.mm?.status === 'failed') mmError = entry.mm.error;
    const failed = resolveFailure(res, job.iid);
    if (failed?.question) {
      const { sha } = await ctx.g.getMR(ctx.repo, job.iid);
      const question = { ...failed.question, sha, id: `${String(sha).slice(0, 8)}-${decisions.choices.length}`, text: `${failed.question.text}\n\n${job.url}` };
      await save({ question });
      await ask({ ...UNTIL_ANSWER, key: `choice:${question.id}`, text: question.text, options: question.options });
    }
    if (failed) throw failed;
    const report = formatResolveAllTelegram(res, job.iid);
    const { fresh, waiting } = await askThreads(entry?.threads?.owner ?? [], decisions, ask, job.url);
    if (fresh) {
      await save({ decisions });
      continue;
    }
    if (waiting) throw Object.assign(waiting, { note: ['done'].includes(entry.threads.status) ? report : null });
    if (chat) await save({ answered: chat.post });
    // Работы не нашлось, и человек её не ждал (дело положила сверка) - молчим.
    const missed = chat && !told ? `\n🙋 В чате писали про комментарии к этому MR, а ответа туда я не отправил: ${mmError ?? 'открытых тредов не нашёл'}. Посмотри сам.` : '';
    return { text: entry || job.asked ? `${report}${missed}` : null, result: { mr: entry ? 'done' : 'idle' } };
  }
}
