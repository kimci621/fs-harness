import { readdirSync } from 'node:fs';
import path from 'node:path';
import { listAsks } from './asks.js';
import { autoJobs } from './auto-queue.js';
import { LIMIT_CODES, hhmm } from './auto-runner.js';
import { readSnapshot } from './watch.js';

const MAX = 10;
const list = (items) => [...items.slice(0, MAX), ...(items.length > MAX ? [`и ещё ${items.length - MAX}`] : [])].join(', ');
const oneLine = (s, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const name = (j) => (j.iid ? `!${j.iid}` : oneLine(j.title || j.key, 60));

// Что дело сделало: вид → [счётчик дайджеста, строка, чем её наполнить].
function outcome(job) {
  const r = job.result ?? {};
  if (r.deploy) return r.deploy === 'done' ? { count: 'deployed', line: 'Стенды', item: `dev${r.slot} ${r.mr}` } : { count: 'failed', line: 'Не выкатил', item: job.query };
  if (r.fix === 'pushed') return { count: 'fixed', line: 'Запушил срочное', item: r.mr };
  if (r.task === 'submitted') return { count: job.kind === 'fix' ? 'fixed' : null, line: 'Сдал в ревью', item: `${job.issue ?? ''} ${r.mr}`.trim() };
  if (r.sent === true && r.review) return { line: 'Проверил чужие MR', item: r.review };
  if (r.mr === 'done') return { line: 'Разобрал свои MR', item: name(job) };
  if (r.ci === 'fixed') return { line: 'Починил CI', item: name(job) };
  if (r.remind === 'sent') return { line: 'Напомнил про ревью', item: name(job) };
  if (r.issue) return { line: 'Завёл задачи', item: r.issue };
  const human = [r.task, r.fix, r.ci].includes('human') || r.sent === false || r.remind === 'no_thread';
  return human ? { count: ['task', 'fix'].includes(job.kind) ? 'failed' : null, line: 'Осталось тебе', item: name(job) } : null;
}

const ORDER = ['Сдал в ревью', 'Запушил срочное', 'Стенды', 'Разобрал свои MR', 'Проверил чужие MR', 'Починил CI', 'Напомнил про ревью', 'Завёл задачи', 'Не выкатил', 'Осталось тебе'];

function staleMrs(stateRoot) {
  const dir = path.join(stateRoot, 'watch');
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return files.flatMap((f) => Object.entries(readSnapshot(path.join(dir, f))?.mrs ?? {}).filter(([, mr]) => mr.stale).map(([iid]) => `!${iid}`));
}

// Работа очереди за окно дайджеста: что сделано, что ждёт человека, что не выходит.
export function autoWork(stateRoot, { from, to }) {
  const counts = { deployed: 0, fixed: 0, failed: 0 };
  const lines = new Map();
  const jobs = autoJobs(stateRoot, { now: to });
  for (const job of jobs.filter((j) => j.done_at > from && j.done_at <= to)) {
    const o = outcome(job);
    if (!o) continue;
    if (o.count) counts[o.count]++;
    lines.set(o.line, [...(lines.get(o.line) ?? []), o.item]);
  }
  const out = ORDER.filter((l) => lines.has(l)).map((l) => `${l}: ${list(lines.get(l))}`);

  const asks = listAsks(stateRoot).filter((a) => a.status === 'open' && a.expires_at > to);
  if (asks.length) out.push(`Ждут твоего ответа: ${list(asks.map((a) => oneLine(a.title || a.text, 60)))}`);

  // Дело с вопросом уже посчитано строкой выше.
  const waiting = jobs.filter((j) => j.status === 'wait' && j.error?.code !== 'waiting_owner');
  const limited = waiting.filter((j) => LIMIT_CODES.has(j.error?.code) && j.next_at > to);
  if (limited.length) out.push(`Ждут сброса лимита подписки: ${limited.length}, до ${hhmm(Math.max(...limited.map((j) => j.next_at)))}`);
  const failing = waiting.filter((j) => j.attempts > 0);
  for (const j of failing.slice(0, MAX)) out.push(`Не выходит (${j.attempts}): ${name(j)} - ${oneLine(j.error?.message)}. Снова ${hhmm(j.next_at)}`);
  if (failing.length > MAX) out.push(`Не выходит ещё у ${failing.length - MAX} дел: fsh up status`);
  const running = jobs.filter((j) => j.status === 'work');
  if (running.length) out.push(`Сейчас в работе: ${list(running.map(name))}`);
  const rest = waiting.length - limited.length - failing.filter((j) => !limited.includes(j)).length;
  if (rest > 0) out.push(`В очереди ещё: ${rest}`);

  const stale = staleMrs(stateRoot);
  if (stale.length) out.push(`Давно без движения, не догоняю: ${list(stale)}`);
  return { counts, lines: out };
}
