import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { CliError } from '../errors.js';
import { saveLocalWork } from '../left-work.js';
import { dropFolder } from '../workspace.js';

export const RUNS_DIR = path.join(homedir(), '.local', 'state', 'fs-harness', 'runs');
export const MAX_ARCHIVES = 50;

// Меты всех ранов. Каталог без meta.json или с недописанной - ещё не ран.
export function readMetas(root = RUNS_DIR) {
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((id) => {
    const dir = path.join(root, id);
    try {
      return [{ id, dir, meta: JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) ?? {} }];
    } catch {
      return [];
    }
  });
}

// Осталась ли у рана своя папка. У checkout это сам проект, его за папку рана не считаем.
export const hasFolder = (meta) => Boolean(meta.worktree) && meta.isolation !== 'checkout' && existsSync(meta.worktree);

// Удаляет старые архивы ранов сверх лимита keep (все архивы максимум 50 шт)
// или старше olderThanDays.
// pending_approval не трогаем, пока не протухнет (сутки): свежий ран ждёт кнопку,
// а просроченный гасится sweepExpiredApprovals и попадает в ротацию.
export function pruneRuns({
  root = RUNS_DIR,
  keep = MAX_ARCHIVES,
  olderThanDays = null,
  now = Date.now(),
} = {}) {
  if (!existsSync(root)) return [];
  const entries = readdirSync(root)
    .map((id) => {
      const dir = path.join(root, id);
      try {
        const stat = statSync(dir);
        if (!stat.isDirectory()) return null;
        let createdAt = stat.birthtimeMs;
        let state = null;
        let pid = null;
        let folder = false;
        try {
          const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
          if (meta.created_at) createdAt = new Date(meta.created_at).getTime();
          state = meta.state ?? null;
          pid = meta.pid ?? null;
          folder = hasFolder(meta);
        } catch {}
        const left = readdirSync(dir).some((name) => /^left\..*bundle$/.test(name));
        return { id, dir, createdAt, state, pid, folder, left };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.createdAt - a.createdAt);

  // Живой ран пишет в свой каталог до конца: параллельные раны за это время успевают выбрать весь лимит.
  // Пока цела папка рана, журнал тоже нужен: без него незапушенную работу из неё некуда сохранить.
  const candidates = entries.filter((e) => e.state !== 'pending_approval' && !e.folder && !(e.state === 'running' && pidAlive(e.pid)));
  const toDelete = new Set();

  // 1. Прун по возрасту: старше maxAgeDays удаляется даже внутри keep
  if (olderThanDays !== null && olderThanDays !== undefined && olderThanDays > 0) {
    const cutoff = now - olderThanDays * 24 * 3600 * 1000;
    for (const e of candidates) {
      if (e.createdAt < cutoff) toDelete.add(e);
    }
  }

  // 2. Прун по количеству (keep)
  // Незапушенную работу убранной папки (left*.bundle) число ранов не вытесняет: неделю она ждёт человека.
  const remaining = candidates.filter((e) => !toDelete.has(e) && !(now - e.createdAt < 7 * 86_400_000 && e.left));
  if (typeof keep === 'number' && keep >= 0) {
    for (const e of remaining.slice(keep)) {
      toDelete.add(e);
    }
  }

  const deleted = [];
  for (const item of toDelete) {
    try {
      rmSync(item.dir, { recursive: true, force: true });
      deleted.push(item.id);
    } catch {}
  }
  return deleted;
}

const APPROVAL_TTL_MS = 24 * 3600 * 1000;

// Просроченный аппрув гасим сами: сутки без кнопки — state expired, worktree убирает onExpired(run, пути к незапушенному).
// Незапушенное не сохранилось - папка остаётся, её заберёт gc.
export function sweepExpiredApprovals({ root = RUNS_DIR, now = Date.now(), ttlMs = APPROVAL_TTL_MS, onExpired } = {}) {
  if (!existsSync(root)) return [];
  const expired = [];
  for (const id of readdirSync(root)) {
    const dir = path.join(root, id);
    let meta;
    try {
      meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    } catch {
      continue;
    }
    if (meta.state !== 'pending_approval') continue;
    if (!meta.approval?.issued_at) continue;
    const issued = new Date(meta.approval.issued_at).getTime();
    // nonce погашен - кнопку уже нажали. Публикации даём ещё один срок, папку из-под неё не убираем.
    if (!Number.isFinite(issued) || now - issued < (meta.approval.nonce === null ? 2 : 1) * ttlMs) continue;
    const run = { id, dir };
    let left = [];
    let kept = false;
    try {
      if (hasFolder(meta)) {
        left = saveLocalWork(run, meta.worktree, meta.branch);
        dropFolder(meta.worktree);
      }
    } catch {
      kept = true;
    }
    // Статус ставим после папки: по нему её берётся убирать gc, вдвоём они бы мешали друг другу.
    patchRunMeta(run, { state: 'expired' });
    expired.push(id);
    try {
      if (!kept) onExpired?.(run, left);
    } catch { /* уборка не должна ронять обход */ }
  }
  return expired;
}

// Каталог рана. meta.json не для красоты: без него --judge-only не на чем работать.
export function createRun(action, { root = RUNS_DIR, keep = MAX_ARCHIVES, olderThanDays = null, now = Date.now() } = {}) {
  root = root || RUNS_DIR; // явный undefined из опций не должен обнулять дефолт
  pruneRuns({ root, keep: keep - 1, olderThanDays, now });
  const id = `${action}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = path.join(root, id);
  mkdirSync(dir, { recursive: true });
  return { id, dir };
}

export function saveArtifact(run, name, content) {
  const body = typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n';
  writeFileSync(path.join(run.dir, name), body);
}

// Дописать поля в meta.json, не переписывая ран целиком. На этом держится состояние
// рана (running/failed/done) и хвост resume/retry: без него упавший ран неотличим от живого.
export function patchRunMeta(run, patch) {
  const dir = run?.dir ?? (run?.id ? path.join(run.root ?? RUNS_DIR, run.id) : null);
  if (!dir) return;
  const file = path.join(dir, 'meta.json');
  let meta = {};
  try {
    meta = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // нет или битый meta — пишем только патч, ран всё равно нечитаем
  }
  writeFileSync(file, JSON.stringify({ ...meta, ...patch }, null, 2) + '\n');
}

export function setRunState(run, state) {
  patchRunMeta(run, { state });
}

// Живой ли процесс рана. pid может переиспользоваться, поэтому вместе с ним смотрим
// свежесть events.jsonl: молчащий ран без новых событий считаем завершённым.
// ponytail: окно 5 минут; если понадобится точнее — сверять start time процесса.
export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function runIsActive(meta, dir, { now = Date.now(), staleMs = 300_000 } = {}) {
  if (!meta?.pid || !pidAlive(meta.pid)) return false;
  try {
    return now - statSync(path.join(dir, 'events.jsonl')).mtimeMs < staleMs;
  } catch {
    return false;
  }
}

// Поток событий на диск: по строке JSON на событие. На этом держатся и вкладка
// «Раны» после перезапуска, и будущий replay — дельты судьи в файл не пишем, их
// сотни в секунду и они уже склеены в verdict.json.
export function appendEvent(run, event) {
  if (!run?.dir || event?.t === 'delta') return;
  appendFileSync(path.join(run.dir, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
}

// Ран жив, хотя событий нет: обновить время журнала.
export function touchRun(run) {
  const now = new Date();
  try { utimesSync(path.join(run.dir, 'events.jsonl'), now, now); } catch { /* событий ещё не было */ }
}

export function readEvents(run) {
  const file = path.join(run.dir, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null; // оборванная строка недописанного рана — не повод падать
      }
    })
    .filter(Boolean);
}

// Список ранов, свежие первыми. Для вкладки «Раны»: читается meta.json, не весь ран.
export function listRuns({ root = RUNS_DIR, limit = MAX_ARCHIVES } = {}) {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((id) => {
      const dir = path.join(root, id);
      try {
        const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
        const result = existsSync(path.join(dir, 'result.json')) ? JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8')) : null;
        const verdict = existsSync(path.join(dir, 'verdict.json')) ? JSON.parse(readFileSync(path.join(dir, 'verdict.json'), 'utf8')) : null;
        return {
          id,
          dir,
          action: meta.action,
          mr: meta.mr ?? null,
          issue: meta.issue ?? null,
          created_at: meta.created_at ?? statSync(dir).birthtime.toISOString(),
          // Явное состояние из meta, а не догадка по файлам: нужно, чтобы отличить
          // живой ран от упавшего и показать код ошибки.
          state: meta.state ?? (result ? 'done' : 'прерван'),
          decision: verdict?.decision ?? null,
          cost: verdict?.meta?.cost ?? 0,
          error_code: meta.error?.code ?? null,
          error_message: meta.error?.message ?? null,
          worktree: meta.worktree ?? null,
          pid: meta.pid ?? null,
          resumable: Boolean(meta.session_id || meta.pre),
        };
      } catch {
        return null; // каталог без meta.json — ещё не ран
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .slice(0, limit);
}

export function readRun(id, { root = RUNS_DIR } = {}) {
  const dir = path.join(root, id);
  if (!existsSync(path.join(dir, 'meta.json'))) {
    throw new CliError(`Ран "${id}" не найден: нет ${path.join(dir, 'meta.json')}.`, 1, 'run_not_found');
  }
  const read = (name) => {
    const p = path.join(dir, name);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  };
  return { id, dir, meta: JSON.parse(read('meta.json')), read };
}
