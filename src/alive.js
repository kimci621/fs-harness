import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { autoJobs, TELL_AT } from './auto-queue.js';
import { hhmm } from './auto-runner.js';
import { beadsDir } from './beads.js';
import { isPidAlive } from './locks.js';
import { STATE_ROOT, isPaused } from './pause.js';

// Отметки процессов `fsh up`: каждый ставит свою на каждом круге, `fsh up status` смотрит на возраст.
const markFile = (name, root) => path.join(root, 'alive', `${name}.json`);

export function mark(name, extra = {}, { root = STATE_ROOT, now = Date.now(), pid = process.pid } = {}) {
  const file = markFile(name, root);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ pid, at: now, ...extra }));
  renameSync(`${file}.tmp`, file);
}

function readMark(name, root) {
  try {
    return JSON.parse(readFileSync(markFile(name, root), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Сколько минут круг может идти: слушатели чата внутри круга ждут ответа агента.
const SILENT_MIN = { bot: 5, watch: 20, mentions: 60, 'qa-bot': 60 };
const ago = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)} с` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} мин` : `${Math.round(ms / 3_600_000)} ч`);

export function upStatus({ root = STATE_ROOT, now = Date.now(), alive = isPidAlive, paused = isPaused } = {}) {
  const up = readMark('up', root);
  if (!up || !alive(up.pid)) return { ok: false, lines: [`❌ fsh up не запущен${up ? `, последний старт ${hhmm(up.at)}` : ''}.`] };
  const lines = [];
  let ok = true;
  for (const name of up.processes) {
    const m = readMark(name, root);
    // Отметка от прошлого запуска не в счёт: процесс этого ещё ни разу не дошёл до конца круга.
    const fresh = m && m.at >= up.at;
    const silent = now - (fresh ? m.at : up.at);
    const good = silent <= SILENT_MIN[name] * 60_000;
    ok &&= good;
    const what = fresh ? `работал ${ago(silent)} назад` : good ? 'запускается' : `молчит с самого старта, ${ago(silent)}`;
    lines.push(`${good ? '✅' : '❌'} ${name}: ${what}`);
  }
  let all = [];
  let broken = null;
  try {
    if (up.auto) all = autoJobs(root, { now });
  } catch (err) {
    ok = false;
    broken = err.message;
  }
  const running = all.filter((j) => j.status === 'work');
  const jobs = all.filter((j) => j.status === 'wait');
  const stuck = jobs.filter((j) => j.attempts >= TELL_AT);
  if (broken) lines.push(`❌ База дел не отвечает: ${broken}`);
  else if (up.auto) {
    const asks = jobs.filter((j) => j.error?.code === 'waiting_owner').length;
    const parts = [stuck.length && `не выходит ${stuck.length}`, asks && `твоего ответа ${asks}`].filter(Boolean);
    if (all.length) lines.push(`Все дела: bd -C ${beadsDir(root)} list`);
    for (const j of running) lines.push(`🔧 ${j.title || j.key}: в работе${j.run ? ` ${ago(now - j.run.at)}` : ''}`);
    for (const j of jobs.filter((it) => it.abandoned)) lines.push(`💀 ${j.title || j.key}: брошено, процесс умер, возьму заново`);
    lines.push(`Очередь: ${jobs.length ? `ждут ${jobs.length}${parts.length ? `, из них ${parts.join(', ')}` : ''}` : 'пусто'}`);
  }
  if (paused(root)) lines.push('⏸ Поднят PAUSE: новые дела не берутся. Снять: fsh auto resume');
  return { ok, lines: [`${ok ? '✅' : '❌'} fsh up${up.auto ? ' --auto' : ''} с ${hhmm(up.at)}, pid ${up.pid}`, ...lines], stuck: stuck.map((j) => ({ key: j.key, error: j.error?.message ?? null })) };
}
