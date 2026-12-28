import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bdProblem, bdVersion, beadId, beadsDir, createBead, ensureBeads, gcBeads, importBeads, listBeads, showBead, updateBead } from './beads.js';
import { CliError } from './errors.js';
import { truncate } from './format.js';
import { listLocks, LOCKS_ROOT } from './locks.js';
import { listJobs } from './queue.js';

// Дела автономного режима: запись beads на дело, одна база на все процессы `fsh up --auto`.
// Кладут опрос MR, слушатель чата и опрос Jira, разбирает только watch --daemon --auto-resolve.

// Полосы независимы: долгая задача не держит ни срочный фикс, ни ответ в чате, ни разбор MR.
export const LANES = ['urgent', 'chat', 'stand', 'mr', 'long'];
// Сколько дел полосы идёт разом, у остальных - одно. Решение владельца (2026-12-23): каждый MR отдельно, до пяти.
export const WIDTH = { mr: 5 };
// Разбор и починка CI одного MR пишут в одну ветку: вместе их не берём.
export const subjectOf = (job) => (job.iid ? `${job.project}!${job.iid}` : job.key);

// Дело живёт месяц: сделанное остаётся в базе отметкой, чтобы то же самое не взяли второй раз.
const TTL_MS = 30 * 86_400_000;
const MIN = 60_000;
// Пауза перед следующей попыткой: последняя повторяется, пока дело не закроется.
export const PAUSES_MS = [5 * MIN, 30 * MIN, 120 * MIN, 360 * MIN, 1440 * MIN];
// На каком сбое подряд зовём человека. Раньше - шум: большинство сбоев проходит само.
export const TELL_AT = 3;
// Отложено или придержано руками без срока: сами не возьмём.
const NEVER = 8.64e15;

const when = (ms) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const expires = (now) => new Date(now + TTL_MS).toISOString();
const waitsOwner = (job) => job.error?.code === 'waiting_owner';

// Состояние дела → статус записи.
function stateOf(job, now) {
  if (job.status === 'done') return { status: 'closed' };
  if (job.status === 'work') return { status: 'in_progress' };
  if (job.next_at <= now) return { status: 'open' };
  return waitsOwner(job) ? { status: 'blocked' } : { status: 'deferred', until: job.next_at };
}

// Статус записи → состояние дела. Статус главнее сохранённого: человек правит его обычным bd.
function jobOf(bead, now) {
  const job = bead.metadata?.job;
  if (!job) return null; // запись завели руками, это не дело режима
  if (bead.status === 'closed') return { ...job, status: 'done', run: null };
  if (bead.status === 'in_progress') return { ...job, status: 'work', run: job.status === 'work' ? job.run : null };
  const wait = { ...job, status: 'wait', run: null };
  if (bead.status === 'open') return { ...wait, next_at: Math.min(job.next_at, now) };
  if (bead.status === 'blocked') return { ...wait, next_at: waitsOwner(job) ? job.next_at : NEVER };
  // beads хранит срок до секунды: разошёлся сильнее - его поменял человек.
  const until = Date.parse(bead.defer_until ?? '') || NEVER;
  // Вопрос владельцу лежит как blocked. Отложено - значит, это сделал человек, и ответ на вопрос дело не будит.
  const error = waitsOwner(job) ? null : job.error;
  return { ...wait, error, next_at: Math.abs(until - job.next_at) < 1000 ? job.next_at : until };
}

const labelsOf = (job) => [job.kind, job.project, job.abandoned && 'abandoned'].filter(Boolean);
const titleOf = (job) => String(job.title || job.key).replace(/\s+/g, ' ').slice(0, 200);
function describe(job) {
  return [
    job.url,
    job.closed && `Закрыто: ${job.closed}`,
    job.run && `В работе с ${when(job.run.at)}, процесс ${job.run.pid}`,
    job.abandoned && `Брошено ${when(job.abandoned.at)}: процесс ${job.abandoned.pid} умер посреди работы, возьму заново`,
    job.status === 'wait' && job.error && `${waitsOwner(job) ? 'Ждёт' : `Не вышло, попыток ${job.attempts}`}: ${job.error.message}`,
    `Дело ${job.key}`,
  ].filter(Boolean).join('\n');
}
const fieldsOf = (job) => ({ title: titleOf(job), description: describe(job), labels: labelsOf(job), metadata: { job } });

// Правка дела: читаем из базы, считаем новое состояние, пишем, если за это время его никто не тронул.
// change вернул null - менять нечего.
function edit(stateRoot, key, change, { now = Date.now(), keepState = false } = {}) {
  const id = beadId(key);
  for (let i = 0; i < 20; i++) {
    const bead = showBead(stateRoot, id);
    const job = bead && jobOf(bead, now);
    const next = job && change(job);
    if (!next) return null;
    if (updateBead(stateRoot, id, { revision: bead.revision, ...fieldsOf(next), state: keepState ? null : stateOf(next, now) })) return next;
  }
  throw new CliError(`beads: дело ${key} всё время меняет кто-то ещё, правка не записана.`, 1, 'beads_failed');
}

// Кто просил из чата и ещё без ответа: просьб об одном и том же бывает несколько, ответ нужен в каждый тред.
export const unanswered = (job) => (job.chats ?? [job.chat]).filter((c) => c && !job.answered?.includes(c.post));
const withChats = (cur, job) => (job.chat || job.chats
  ? { chats: [...new Map([...unanswered(cur), ...unanswered(job)].map((c) => [c.post, c])).values()] } : {});

// Ставит дело. fresh - событие (новая реплика, новый конфликт): счёт попыток с нуля, берём сразу.
// Без fresh - сверка со снимком: ждущее и начатое не трогаем, сделанное с тем же отпечатком - тоже.
export function putJob(stateRoot, job, { now = Date.now(), fresh = true } = {}) {
  const expired = (had) => Date.parse(had.expires_at) <= now;
  const settled = (had) => !fresh && !expired(had) && (had.status !== 'done' || had.print === job.print);
  const start = { ...job, status: 'wait', attempts: 0, next_at: now, closed: null, abandoned: null, expires_at: expires(now) };
  const first = { ...start, ...withChats({}, job), rev: 1, created_at: new Date(now).toISOString() };

  const had = findJob(stateRoot, job.key, { now });
  if (had && settled(had)) return false;
  if (!had && createBead(stateRoot, beadId(job.key), fieldsOf(first))) return true;
  return Boolean(edit(stateRoot, job.key, (cur) => {
    if (settled(cur)) return null;
    if (expired(cur)) return first;
    // Начатое остаётся начатым: разбор нового события пойдёт следом за текущим.
    return { ...cur, ...start, ...withChats(cur, job), rev: cur.rev + 1, ...(cur.status === 'work' ? { status: 'work' } : {}) };
  }, { now }));
}

export const autoJobs = (stateRoot, { now = Date.now() } = {}) => listBeads(stateRoot)
  .map((bead) => jobOf(bead, now))
  .filter((j) => j && Date.parse(j.expires_at) > now)
  .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
export const findJob = (stateRoot, key, { now } = {}) => autoJobs(stateRoot, { now }).find((j) => j.key === key) ?? null;

export const patchJob = (stateRoot, key, patch, { now } = {}) => edit(stateRoot, key, (cur) => ({ ...cur, ...patch }), {
  now, keepState: !['status', 'next_at', 'error'].some((k) => k in patch),
});

// Владелец ответил: дело, которое ждёт ответа, берём сразу. Отложенное руками не будим.
export const wakeJob = (stateRoot, key, { now = Date.now() } = {}) => edit(stateRoot, key, (cur) => (
  cur.status === 'wait' && waitsOwner(cur) ? { ...cur, next_at: now } : null), { now });

// Провайдер снова доступен: ждавшие лимита берём сразу. Срок в базе другой - дело отложил человек, его не трогаем.
export function wakeLimited(stateRoot, codes, { now = Date.now() } = {}) {
  for (const bead of listBeads(stateRoot)) {
    const job = jobOf(bead, now);
    if (job?.status !== 'wait' || !codes.has(job.error?.code) || job.next_at <= now || job.next_at !== bead.metadata.job.next_at) continue;
    edit(stateRoot, job.key, (cur) => (cur.status === 'wait' && cur.next_at === job.next_at ? { ...cur, next_at: now } : null), { now });
  }
}

// Следующее дело полосы: самое давнее из тех, чьё время пришло. busy - то, что уже в работе.
export function nextJob(stateRoot, lane, { now = Date.now(), busy = new Map() } = {}) {
  return autoJobs(stateRoot, { now })
    .filter((j) => j.lane === lane && j.status === 'wait' && j.next_at <= now && !busy.has(subjectOf(j)))
    .sort((a, b) => a.next_at - b.next_at || String(a.key).localeCompare(String(b.key)))[0] ?? null;
}

// Шаг, который уже случился снаружи: тред в MR, задача в Jira, сообщение в чат. Сначала он ложится файлом рядом с базой,
// потом в базу: она может не ответить, а режим - остановиться раньше, и без отметки дело написало бы людям второй раз.
const stepFile = (stateRoot, key) => path.join(stateRoot, 'auto-steps', `${beadId(key)}.json`);

function saveStep(stateRoot, key, now) {
  const file = stepFile(stateRoot, key);
  if (!existsSync(file)) return;
  const { rev, patch, done } = JSON.parse(readFileSync(file, 'utf8'));
  if (done) finishJob(stateRoot, { key, rev }, { ...patch, now });
  else patchJob(stateRoot, key, patch, { now });
  rmSync(file);
}

// Записать шаг и дождаться базы. done - дело сделано целиком. Остановили раньше - шаг запишет claimJob.
export async function recordStep(stateRoot, job, patch, { signal, done = false, now = Date.now, log = () => {}, retryMs = 60_000 } = {}) {
  const file = stepFile(stateRoot, job.key);
  for (;;) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify({ key: job.key, rev: job.rev, patch, done }));
      renameSync(`${file}.tmp`, file);
      return saveStep(stateRoot, job.key, now());
    } catch (err) {
      log(`дело ${job.key}: шаг сделан, но в базу не записан, повторю - ${err.message}`);
      await sleep(retryMs, null, { signal });
    }
  }
}

// Взять в работу. null - дело успели закрыть или отложить, либо оно уже сделано, а записать это раньше не вышло.
// run.again - прошлый раз оборвался неизвестно где.
export function claimJob(stateRoot, job, { now = Date.now() } = {}) {
  saveStep(stateRoot, job.key, now);
  return edit(stateRoot, job.key, (cur) => (cur.status === 'wait' && cur.next_at <= now
    ? { ...cur, status: 'work', run: { pid: process.pid, at: now, ...(cur.abandoned ? { again: true } : {}) }, abandoned: null, error: null } : null), { now });
}

// Вернуть начатое: возьмут снова сразу, попытка не в счёт. abandoned - работу никто не заканчивал, процесс умер.
export const returnJob = (stateRoot, job, { now = Date.now(), abandoned = false } = {}) => edit(stateRoot, job.key, (cur) => (
  cur.status === 'work' && cur.run ? { ...cur, status: 'wait', next_at: now, run: null, abandoned: abandoned ? { at: now, pid: cur.run.pid } : null } : null), { now });

// Начатые дела, которые никто не делает: keep говорит, какие живы. Взятые человеком руками не трогаем.
export const releaseJobs = (stateRoot, { now = Date.now(), keep = () => false } = {}) => autoJobs(stateRoot, { now })
  .filter((j) => j.status === 'work' && j.run && !keep(j))
  .map((j) => returnJob(stateRoot, j, { now, abandoned: true }))
  .filter(Boolean);

// Дело больше не нужно: MR влит, срок вышел.
export const closeJob = (stateRoot, key, why, { now = Date.now() } = {}) => edit(stateRoot, key, (cur) => (
  cur.status === 'done' ? null : { ...cur, status: 'done', run: null, error: null, closed: why }), { now });

// Пока дело делали, по нему пришло новое событие: не закрываем, берём ещё раз. Закрытое руками так и остаётся.
export function finishJob(stateRoot, job, { now = Date.now(), ...extra } = {}) {
  edit(stateRoot, job.key, (cur) => {
    if (cur.status === 'done') return null;
    if (cur.rev !== job.rev) return { ...cur, status: 'wait', run: null, next_at: now };
    return { ...cur, status: 'done', run: null, done_at: now, error: null, ...extra };
  }, { now });
}

// Сбой: дело остаётся в очереди. postpone - ждём снаружи (лимит, занятый MR, ответ человека), попытка не в счёт.
// null - дело успели закрыть или отложить руками, сбой уже не важен.
export function failJob(stateRoot, job, err, { now = Date.now() } = {}) {
  const wait = (err.retry_after ?? 0) * 1000;
  const attempts = err.postpone ? job.attempts : job.attempts + 1;
  const pause = err.postpone ? wait || PAUSES_MS[0] : Math.max(wait, PAUSES_MS[Math.min(attempts, PAUSES_MS.length) - 1]);
  const next_at = now + pause;
  let res = { attempts, next_at, tell: !err.postpone && attempts === TELL_AT };
  const saved = edit(stateRoot, job.key, (cur) => {
    if (cur.status !== job.status) return null;
    // Новое событие пришло во время работы: его разбор идёт сразу, счёт попыток уже с нуля.
    if (cur.rev !== job.rev) {
      res = { attempts: 0, next_at: cur.next_at, tell: false };
      return { ...cur, status: 'wait', run: null };
    }
    return { ...cur, status: 'wait', run: null, attempts, next_at, error: { code: err.code ?? 'failed', message: truncate(String(err.message ?? err), 2000), at: now } };
  }, { now });
  return saved && res;
}

// Раз в сутки: просроченное ждущее закрываем, закрытое больше месяца назад удаляем.
export async function pruneJobs(stateRoot, { now = Date.now() } = {}) {
  const dir = beadsDir(stateRoot);
  const mark = path.join(dir, '.fsh-pruned');
  if (!existsSync(dir) || now - (statSync(mark, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 86_400_000) return false;
  for (const job of listBeads(stateRoot).map((b) => jobOf(b, now)).filter((j) => j?.status === 'wait' && Date.parse(j.expires_at) <= now)) {
    closeJob(stateRoot, job.key, 'срок вышел', { now });
  }
  await gcBeads(stateRoot);
  writeFileSync(mark, '');
  utimesSync(mark, now / 1000, now / 1000);
  return true;
}

// Перед стартом режима: база на месте, дела прежней файловой очереди перенесены. Сами файлы остаются рядом.
export function prepareQueue(stateRoot, { now = Date.now(), locksRoot = LOCKS_ROOT } = {}) {
  const old = path.join(stateRoot, 'auto-queue');
  const pending = existsSync(old);
  const holder = pending && listLocks({ root: locksRoot }).find((l) => l.key === 'daemon-watch' && l.alive);
  if (holder) throw new CliError(`Прежний fsh watch ещё работает (pid ${holder.pid}) и держит очередь дел. Останови его и запусти снова.`, 1, 'already_running');
  const problem = bdProblem(bdVersion());
  if (problem) throw new CliError(`Дела автономного режима лежат в beads: ${problem}.`, 1, 'bd_missing');
  ensureBeads(stateRoot);
  if (!pending) return { moved: 0 };
  const known = new Set(listBeads(stateRoot).map((b) => b.id));
  const jobs = listJobs({ root: old, now }).filter((j) => !known.has(beadId(j.key)));
  if (jobs.length) {
    const file = path.join(old, 'import.jsonl');
    writeFileSync(file, jobs.map((job) => {
      const { status, until } = stateOf(job, now);
      return `${JSON.stringify({
        id: beadId(job.key), ...fieldsOf(job), status, issue_type: 'task', priority: 2, created_at: job.created_at,
        ...(until ? { defer_until: new Date(until).toISOString() } : {}),
        ...(status === 'closed' ? { closed_at: new Date(job.done_at ?? now).toISOString() } : {}),
      })}\n`;
    }).join(''));
    importBeads(stateRoot, file);
  }
  renameSync(old, existsSync(`${old}.old`) ? `${old}.old-${now}` : `${old}.old`);
  return { moved: jobs.length };
}
