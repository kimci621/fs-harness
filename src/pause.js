import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const STATE_ROOT = path.join(homedir(), '.local', 'state', 'fs-harness');

const pauseFile = (root) => path.join(root, 'PAUSE');

// Решает только наличие файла: без кеша, процесс мог стартовать до паузы.
export function isPaused(root = STATE_ROOT) {
  return existsSync(pauseFile(root));
}

// Содержимое файла - текст для человека, код его не разбирает.
export function pause(root = STATE_ROOT, note = '') {
  mkdirSync(root, { recursive: true });
  const file = pauseFile(root);
  writeFileSync(file, `${new Date().toISOString()}${note ? ` ${note}` : ''}\n`);
  return file;
}

export function resume(root = STATE_ROOT) {
  if (!isPaused(root)) return false;
  rmSync(pauseFile(root));
  return true;
}
