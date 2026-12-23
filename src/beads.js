import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { CliError } from './errors.js';

// Дела автономного режима лежат в локальной базе beads: смотреть и править их можно обычным `bd`.
// Здесь только вызовы программы, что значит запись - знает auto-queue.js.
export const beadsDir = (stateRoot) => path.join(stateRoot, 'beads');
export const beadId = (key) => `fsh-${createHash('sha1').update(key).digest('hex').slice(0, 10)}`;
const BD_MIN = [1, 4];
const BD_HINT = 'поставь: brew install beads';

// Чтение базы стоит 0,3 с, а круг демона спрашивает её десятки раз. Свои правки попадают в копию сразу,
// чужие видны через эти две секунды; запись всё равно сверяет версию с самой базой.
const FRESH_MS = 2000;
const cache = new Map();
export const forgetBeads = () => cache.clear();

// Пишет bd строго по одному: при четырёх писателях под нагрузкой ожидание своей очереди перевалило за 20 с.
// ponytail: вызовы синхронные, на зависшей базе процесс режима стоит до минуты на вызов. Мало - переводить на execFile.
const LIMITS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000 };
// Чужие BEADS_*/BD_* увели бы в другую базу, а без DO_NOT_TRACK программа шлёт статистику наружу.
const bdEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BEADS|BD)_/.test(k))), DO_NOT_TRACK: '1' });
const optsFor = (dir) => ({ ...LIMITS, cwd: dir, env: bdEnv() });
const ACTOR = ['--actor', 'fsh'];

function failure(args, err) {
  if (err.code === 'ENOENT') return new CliError(`Нет программы bd (beads), а дела автономного режима лежат в ней - ${BD_HINT}.`, 1, 'bd_missing');
  // С --json часть ошибок bd пишет в stdout.
  const why = [err.stderr, err.stdout].map((s) => String(s ?? '').trim()).filter(Boolean).join(' ') || err.message;
  return Object.assign(new CliError(`beads: bd ${args[0]} не выполнен - ${why.slice(0, 300)}`, 1, 'beads_failed'), { exit: err.status ?? err.code, why });
}

function bd(dir, args) {
  try {
    return execFileSync('bd', [...ACTOR, ...args], { ...optsFor(dir), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    throw failure(args, err);
  }
}

// Подходит ли программа: null - да, иначе что с ней не так.
export function bdProblem(version) {
  const v = /bd version (\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!v) return `не найден bd (beads), ${BD_HINT}`;
  const [major, minor] = [Number(v[1]), Number(v[2])];
  if (major > BD_MIN[0] || (major === BD_MIN[0] && minor >= BD_MIN[1])) return null;
  return `bd ${v[1]}.${v[2]}.${v[3]} старый, нужен ${BD_MIN.join('.')} и новее, ${BD_HINT}`;
}

export function bdVersion() {
  try {
    return execFileSync('bd', ['version'], { ...LIMITS, env: bdEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw failure(['version'], err);
  }
}

// База собирается рядом и встаёт на место переименованием: недоделанную никто не увидит, из двух создателей победит один.
export function ensureBeads(stateRoot) {
  const dir = beadsDir(stateRoot);
  if (existsSync(dir)) return dir;
  mkdirSync(stateRoot, { recursive: true });
  const draft = mkdtempSync(`${dir}.new-`);
  try {
    bd(draft, ['init', '--prefix', 'fsh', '--non-interactive', '--skip-agents', '--skip-hooks', '--stealth']);
    renameSync(draft, dir);
  } catch (err) {
    if (!['ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  } finally {
    rmSync(draft, { recursive: true, force: true });
  }
  return dir;
}

function copyOf(stateRoot) {
  const dir = beadsDir(stateRoot);
  const had = cache.get(dir);
  if (had && Date.now() - had.at < FRESH_MS) return had.beads;
  if (!existsSync(dir)) return new Map();
  const beads = new Map(JSON.parse(bd(dir, ['list', '--json', '--all', '--limit', '0'])).map((b) => [b.id, b]));
  cache.set(dir, { at: Date.now(), beads });
  return beads;
}
const remember = (stateRoot, bead) => (cache.get(beadsDir(stateRoot))?.beads.set(bead.id, bead), bead);

export const listBeads = (stateRoot) => [...copyOf(stateRoot).values()];

// Прямо из базы и с номером версии: с ним потом сверяется запись.
export function showBead(stateRoot, id) {
  if (!existsSync(beadsDir(stateRoot))) return null;
  try {
    const bead = JSON.parse(bd(beadsDir(stateRoot), ['show', id, '--json']))[0];
    return bead ? remember(stateRoot, bead) : null;
  } catch (err) {
    if (/no issues? found/i.test(err.why ?? '')) return null;
    throw err;
  }
}

// null - запись с таким id уже есть.
export function createBead(stateRoot, id, { title, description, labels, metadata }) {
  try {
    const out = bd(ensureBeads(stateRoot), ['create', `--title=${title}`, '--id', id, '--labels', labels.join(','), '-d', description, '--metadata', JSON.stringify(metadata), '--json']);
    return remember(stateRoot, JSON.parse(out));
  } catch (err) {
    if (/already exists/i.test(err.why ?? '')) return null;
    throw err;
  }
}

// null - пока думали, запись изменили: читать заново.
export function updateBead(stateRoot, id, { revision, title, description, labels, metadata, state }) {
  const status = state ? ['--status', state.status, '--defer', state.until ? new Date(state.until).toISOString() : ''] : [];
  try {
    const out = bd(beadsDir(stateRoot), [
      'update', id, `--if-revision=${revision}`, ...status, `--title=${title}`, '-d', description, '--set-labels', labels.join(','), '--metadata', JSON.stringify(metadata), '--json',
    ]);
    return remember(stateRoot, JSON.parse(out)[0]);
  } catch (err) {
    if (err.exit === 13) return null;
    throw err;
  }
}

export function importBeads(stateRoot, file) {
  bd(beadsDir(stateRoot), ['import', file]);
  forgetBeads();
}

// Закрытое давно удаляем и сжимаем базу. Занимает до четверти минуты, поэтому не держим процесс.
export async function gcBeads(stateRoot, { olderThanDays = 30 } = {}) {
  const args = ['gc', '--older-than', String(olderThanDays), '--force'];
  try {
    await promisify(execFile)('bd', [...ACTOR, ...args], { ...optsFor(beadsDir(stateRoot)), timeout: 300_000 });
  } catch (err) {
    throw failure(args, err);
  }
  forgetBeads();
}
