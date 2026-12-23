import { execFileSync } from 'node:child_process';
import { appendEvent, patchRunMeta, pidAlive, readMetas, RUNS_DIR } from './agent/journal.js';
import { ciFixAction } from './actions/ci-fix.js';

// Ран умер, если его процесса нет или под тем же номером работает другой, запущенный позже рана.
// По молчанию не судим: длинная сессия молчит десятки минут.
function isDead({ state, pid, started_at }) {
  if (state !== 'running' || !pid) return false;
  if (!pidAlive(pid)) return true;
  try {
    const born = Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim());
    return born > Date.parse(started_at) + 1000; // ps считает целыми секундами
  } catch {
    return false; // процесс закончился прямо сейчас, решим в следующий раз
  }
}

// Умершие раны помечаем брошенными: папку уберёт gc, а дело автономный режим возьмёт заново.
export function sweepDeadRuns({ root = RUNS_DIR } = {}) {
  return readMetas(root).filter(({ meta }) => isDead(meta)).map((run) => {
    const { action, pid, pre } = run.meta;
    const error = { code: 'abandoned', message: `процесс ${pid} умер посреди работы`, at: new Date().toISOString() };
    patchRunMeta(run, { state: 'abandoned', pid: null, error });
    appendEvent(run, { t: 'error', ...error });
    if (action === 'ci-fix') ciFixAction.action.interrupted({ pre }); // попытка не состоялась, повтор не должен о неё споткнуться
    return run;
  });
}
