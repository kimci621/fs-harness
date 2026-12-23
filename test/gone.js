import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

// Номер убитого процесса система освобождает не мгновенно, поэтому ждём, а не смотрим один раз.
export async function gone(pidFile, ms = 2000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) {
    try { process.kill(Number(readFileSync(pidFile, 'utf8')), 0); } catch { return true; }
  }
  return false;
}
