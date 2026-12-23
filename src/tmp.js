import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { pidAlive, readMetas, RUNS_DIR } from './agent/journal.js';

// Временные файлы сессий. Путь у них короткий, прямо в /tmp: длинный не влезает в предел macOS для сокетов (104 знака), и браузер не стартует.
const BASE = '/tmp';
const wipe = (file) => rmSync(file, { recursive: true, force: true, maxRetries: 3 });

export const TMP_RULE = 'Временные файлы (логи, скрипты, скриншоты) пиши только в папку из переменной $TMPDIR, не в /tmp: её fsh удалит сам.';

// Папка сессии, у которой нет рана. В имени номер нашего процесса: по нему уборка узнаёт брошенные.
export const sessionTmp = () => mkdtempSync(path.join(BASE, `fsh-${process.pid}-`));

// Папка рана лежит в его журнале, агент видит её по короткой ссылке. Ссылка живёт, пока ран работает.
const linkOf = (run) => path.join(BASE, `fsh-${run.id}`);
export function runTmp(run) {
  const link = linkOf(run);
  mkdirSync(path.join(run.dir, 'tmp'), { recursive: true });
  if (!existsSync(link)) {
    rmSync(link, { force: true }); // ссылка на удалённую папку
    symlinkSync(path.join(run.dir, 'tmp'), link);
  }
  return link;
}

export const unlinkRunTmp = (run) => rmSync(linkOf(run), { force: true });

// Вместе с папкой гасим то, что агент в ней забыл: dev-сервер, браузер. Узнаём по TMPDIR рана в окружении процесса.
export function dropRunTmp(run) {
  if (!existsSync(path.join(run.dir, 'tmp'))) return;
  const mark = `TMPDIR=${linkOf(run)}`;
  for (const line of execFileSync('ps', ['-Ewwxo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')) {
    if (!line.split(' ').includes(mark)) continue;
    try { process.kill(Number.parseInt(line, 10), 'SIGTERM'); } catch { /* уже закончился */ }
  }
  wipe(path.join(run.dir, 'tmp'));
  unlinkRunTmp(run);
}

// Уборка: папки ранов, которым они больше не нужны, ссылки в никуда и папки умерших процессов.
export function sweepTmp({ runsRoot = RUNS_DIR, base = BASE, say = () => {} } = {}) {
  const drop = (file, fn) => {
    try { fn(); } catch (err) { say(`Временная папка ${file} не удалилась: ${err.message}`); }
  };
  for (const { id, dir, meta } of readMetas(runsRoot)) {
    if (['running', 'pending_approval'].includes(meta.state) || existsSync(meta.worktree ?? '')) continue;
    drop(dir, () => dropRunTmp({ id, dir }));
  }
  for (const name of readdirSync(base)) {
    const file = path.join(base, name);
    const pid = /^fsh-(\d+)-/.exec(name)?.[1];
    if (name.startsWith('fsh-') && (pid ? !pidAlive(Number(pid)) : !existsSync(file))) drop(file, () => wipe(file));
  }
}
