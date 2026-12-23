import path from 'node:path';
import { enqueue, listJobs, removeJob, updateJob } from './queue.js';

// Дела автономного режима: файл на дело, общий каталог на все процессы `fsh up --auto`.
// Кладут опрос MR, слушатель чата и опрос Jira, разбирает только watch --daemon --auto-resolve.
export const autoQueueRoot = (stateRoot) => path.join(stateRoot, 'auto-queue');

// Полосы независимы: долгая задача не держит ни срочный фикс, ни ответ в чате, ни разбор MR.
export const LANES = ['urgent', 'chat', 'stand', 'mr', 'long'];
// Сколько дел полосы идёт разом, у остальных - одно. Решение владельца (2026-12-23): каждый MR отдельно, до пяти.
export const WIDTH = { mr: 5 };
// Разбор и починка CI одного MR пишут в одну ветку: вместе их не берём.
export const subjectOf = (job) => (job.iid ? `${job.project}!${job.iid}` : job.key);

// Дело живёт месяц: сделанное остаётся на диске отметкой, чтобы то же самое не взяли второй раз.
const TTL_SECONDS = 30 * 86_400;
const MIN = 60_000;
// Пауза перед следующей попыткой: последняя повторяется, пока дело не закроется.
export const PAUSES_MS = [5 * MIN, 30 * MIN, 120 * MIN, 360 * MIN, 1440 * MIN];
// На каком сбое подряд зовём человека. Раньше - шум: большинство сбоев проходит само.
export const TELL_AT = 3;

const at = (now) => ({ now, ttlSeconds: TTL_SECONDS });

// Ставит дело. fresh - событие (новая реплика, новый конфликт): счёт попыток с нуля, берём сразу.
// Без fresh - сверка со снимком: ждущее дело не трогаем, сделанное с тем же отпечатком - тоже.
export function putJob(stateRoot, job, { now = Date.now(), fresh = true } = {}) {
  const root = autoQueueRoot(stateRoot);
  const start = { ...job, status: 'wait', attempts: 0, next_at: now };
  const { added, key, job: had } = enqueue({ ...start, rev: 1 }, { root, ...at(now) });
  if (added) return true;
  if (!fresh && (had.status === 'wait' || had.print === job.print)) return false;
  // ponytail: чтение и запись файла не под замком. Два процесса кладут одно дело в одну миллисекунду -
  // потеряется одна правка rev, само дело останется. Мешает - положить рядом lock из locks.js.
  updateJob(root, key, { ...start, rev: had.rev + 1, expires_at: new Date(now + TTL_SECONDS * 1000).toISOString() });
  return true;
}

export const autoJobs = (stateRoot, { now = Date.now() } = {}) => listJobs({ root: autoQueueRoot(stateRoot), now });
export const findJob = (stateRoot, key, { now } = {}) => autoJobs(stateRoot, { now }).find((j) => j.key === key) ?? null;
export const patchJob = (stateRoot, key, patch) => updateJob(autoQueueRoot(stateRoot), key, patch);
export const dropJob = (stateRoot, key) => removeJob(autoQueueRoot(stateRoot), key);

// Следующее дело полосы: самое давнее из тех, чьё время пришло. busy - то, что уже в работе.
export function nextJob(stateRoot, lane, { now = Date.now(), busy = new Map() } = {}) {
  return autoJobs(stateRoot, { now })
    .filter((j) => j.lane === lane && j.status === 'wait' && j.next_at <= now && !busy.has(subjectOf(j)))
    .sort((a, b) => a.next_at - b.next_at || String(a.key).localeCompare(String(b.key)))[0] ?? null;
}

// Пока дело делали, по нему пришло новое событие: не закрываем, берём ещё раз.
export function finishJob(stateRoot, job, { now = Date.now(), ...extra } = {}) {
  const cur = findJob(stateRoot, job.key, { now });
  if (!cur) return;
  if (cur.rev !== job.rev) return void patchJob(stateRoot, job.key, { next_at: now });
  patchJob(stateRoot, job.key, { status: 'done', done_at: now, error: null, ...extra });
}

// Сбой: дело остаётся в очереди. postpone - ждём снаружи (лимит, занятый MR, ответ человека), попытка не в счёт.
export function failJob(stateRoot, job, err, { now = Date.now() } = {}) {
  const wait = (err.retry_after ?? 0) * 1000;
  const attempts = err.postpone ? job.attempts : job.attempts + 1;
  const pause = err.postpone ? wait || PAUSES_MS[0] : Math.max(wait, PAUSES_MS[Math.min(attempts, PAUSES_MS.length) - 1]);
  const cur = findJob(stateRoot, job.key, { now });
  // Новое событие пришло во время работы: его разбор идёт сразу, счёт попыток уже с нуля.
  if (cur && cur.rev !== job.rev) return { attempts: 0, next_at: cur.next_at, tell: false };
  const next_at = now + pause;
  patchJob(stateRoot, job.key, { attempts, next_at, error: { code: err.code ?? 'failed', message: String(err.message ?? err), at: now } });
  return { attempts, next_at, tell: !err.postpone && attempts === TELL_AT };
}
