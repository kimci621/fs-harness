import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hasFolder, pidAlive, readMetas, RUNS_DIR } from './agent/journal.js';

// Временные файлы сессий. Путь у них короткий, прямо в /tmp: длинный не влезает в предел macOS для сокетов (104 знака), и браузер не стартует.
const BASE = '/tmp';
const wipe = (file) => rmSync(file, { recursive: true, force: true, maxRetries: 3 });

export const TMP_RULE = 'Временные файлы (логи, скрипты, скриншоты) пиши только в папку из переменной $TMPDIR, не в /tmp: её fsh удалит сам.';

// Папка сессии, у которой нет рана. В имени номер нашего процесса: по нему уборка узнаёт брошенные.
export const sessionTmp = () => mkdtempSync(path.join(BASE, `fsh-pid${process.pid}-`));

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

// Гасим то, что агент рана забыл или не успел закончить: dev-сервер, браузер, его самого, если fsh убили.
// Узнаём по TMPDIR рана в окружении процесса. Возвращает номера.
const kill = (pid, how) => { try { process.kill(pid, how); } catch { /* уже закончился */ } };
function termLeft(run) {
  if (!existsSync(path.join(run.dir, 'tmp'))) return [];
  const mark = `TMPDIR=${linkOf(run)}`;
  const pids = execFileSync('ps', ['-Ewwxo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')
    .filter((line) => line.split(' ').includes(mark)).map((line) => Number.parseInt(line, 10));
  for (const pid of pids) kill(pid, 'SIGTERM');
  return pids;
}

// То же с ожиданием: пока процесс жив, он может писать в папку рана. Не закончился за пять секунд - убиваем.
export async function stopLeft(run, { waitMs = 5000 } = {}) {
  const pids = termLeft(run);
  for (let ms = 0; ms < waitMs && pids.some(pidAlive); ms += 100) await sleep(100);
  for (const pid of pids.filter(pidAlive)) kill(pid, 'SIGKILL');
}

export function dropRunTmp(run) {
  if (!existsSync(path.join(run.dir, 'tmp'))) return;
  termLeft(run);
  wipe(path.join(run.dir, 'tmp'));
  unlinkRunTmp(run);
}

const linksInto = (file, dir) => lstatSync(file).isSymbolicLink() && readlinkSync(file).startsWith(path.join(dir, path.sep));

// Уборка: папки ранов, которым они больше не нужны, ссылки на удалённые раны и папки умерших процессов.
// В /tmp лежит и чужое с похожими именами: своё узнаём по точному имени и по тому, куда ведёт ссылка.
export function sweepTmp({ runsRoot = RUNS_DIR, base = BASE, say = () => {} } = {}) {
  const drop = (file, fn) => {
    try { fn(); } catch (err) { say(`Временная папка ${file} не удалилась: ${err.message}`); }
  };
  for (const { id, dir, meta } of readMetas(runsRoot)) {
    if (['running', 'pending_approval'].includes(meta.state) || hasFolder(meta)) continue;
    drop(dir, () => dropRunTmp({ id, dir }));
  }
  for (const name of readdirSync(base)) {
    const file = path.join(base, name);
    const pid = /^fsh-pid(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1];
    drop(file, () => {
      if (pid ? !pidAlive(Number(pid)) : name.startsWith('fsh-') && !existsSync(file) && linksInto(file, runsRoot)) wipe(file);
    });
  }
}
