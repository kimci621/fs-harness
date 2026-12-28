// Скиллы проектов из реестра FitStars: `fsk sync` в каждом репозитории списка.
// fsk необязателен: нет программы или реестр недоступен - строка в лог, наружу ничего не выходит.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expandHome } from './config.js';

const TIMEOUT_MS = 120_000;

const lines = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

// --strict: без него fsk при недоступном реестре пропускает скиллы и выходит с кодом 0.
const fskSync = (bin, cwd, signal) => new Promise((resolve) => {
  execFile(bin, ['sync', '--strict'], { cwd, encoding: 'utf8', timeout: TIMEOUT_MS, signal }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
});

export async function syncSkills(dirs, { log, signal, bin = 'fsk' }) {
  for (const dir of dirs) {
    if (signal?.aborted) return;
    const root = expandHome(dir);
    if (!path.isAbsolute(root) || !existsSync(path.join(root, 'fsk.toml'))) {
      log(`${dir}: пропущен - нет fsk.toml или путь не абсолютный`);
      continue;
    }
    const { err, stdout, stderr } = await fskSync(bin, root, signal);
    if (signal?.aborted) return;
    if (err?.code === 'ENOENT') {
      log('fsk не найден в PATH - скиллы не обновлены');
      return;
    }
    if (err) {
      const why = err.killed ? `таймаут ${TIMEOUT_MS / 1000} с` : lines(stdout).find((l) => l.startsWith('skipped')) ?? lines(stderr)[0] ?? err.message;
      log(`${dir}: fsk sync не удался - ${why}`);
      continue;
    }
    const changed = lines(stdout);
    if (changed.length) log(`${dir}: ${changed.join('; ')}`);
  }
}
