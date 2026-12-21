import { mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const STATE_ROOT = path.join(homedir(), '.local', 'state', 'fs-harness');

const pauseFile = (root) => path.join(root, 'PAUSE');

// Решает только наличие файла: без кеша, процесс мог стартовать до паузы.
// Любая ошибка кроме ENOENT пробрасывается: выключатель не должен открываться при сбое.
export function isPaused(root = STATE_ROOT) {
  try {
    statSync(pauseFile(root));
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

// Содержимое файла - текст для человека, код его не разбирает.
export function pause(root = STATE_ROOT, note = '') {
  mkdirSync(root, { recursive: true });
  const file = pauseFile(root);
  writeFileSync(file, `${new Date().toISOString()}${note ? ` ${note}` : ''}\n`);
  return file;
}

export function resume(root = STATE_ROOT) {
  try {
    unlinkSync(pauseFile(root));
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}
