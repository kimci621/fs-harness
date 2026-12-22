import { cmdResolveAll } from './commands/resolve-all.js';
import { formatResolveAllTelegram } from './tgbot.js';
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
  err.report = formatResolveAllTelegram(res, iid);
  return err;
}

// Конфликт, отставание и треды одного моего MR.
export async function resolveMrJob(job, { ctx, signal, stateRoot }, resolveAll = cmdResolveAll) {
  const res = await resolveAll(ctx, { only: [job.iid], yes: true, asObject: true, signal, crossReview: true, gates: true, limitsRoot: stateRoot });
  const failed = resolveFailure(res, job.iid);
  if (failed) throw failed;
  const worked = (res?.mrs ?? []).some((m) => m.iid === job.iid);
  // Работы не нашлось, и человек её не ждал (дело положила сверка) - молчим.
  return { text: worked || job.asked ? formatResolveAllTelegram(res, job.iid) : null, result: { mr: worked ? 'done' : 'idle' } };
}
