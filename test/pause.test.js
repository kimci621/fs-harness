import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isPaused, pause, resume } from '../src/pause.js';
import { cmdAuto } from '../src/commands/auto.js';
import { findCommand } from '../src/registry.js';

test('pause создаёт файл, isPaused его видит, resume убирает', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-harness-pause-test-'));
  try {
    assert.equal(isPaused(root), false);
    const file = pause(root, 'отпуск');
    assert.equal(file, path.join(root, 'PAUSE'));
    assert.equal(isPaused(root), true);
    assert.equal(resume(root), true);
    assert.equal(isPaused(root), false);
    assert.equal(resume(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fsh auto pause печатает путь файла и ставит паузу, resume снимает', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-harness-pause-test-'));
  try {
    const p = await cmdAuto({}, ['pause'], { stateRoot: root, asObject: true });
    assert.equal(p.paused, true);
    assert.equal(p.file, path.join(root, 'PAUSE'));
    assert.equal(isPaused(root), true);
    const r = await cmdAuto({}, ['resume'], { stateRoot: root, asObject: true });
    assert.equal(r.resumed, true);
    assert.equal(isPaused(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isPaused бросает при ошибке stat не ENOENT, а не возвращает false', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fs-harness-pause-test-'));
  try {
    // root - обычный файл: stat(<файл>/PAUSE) даёт ENOTDIR
    const fake = path.join(dir, 'file');
    writeFileSync(fake, '');
    assert.throws(() => isPaused(fake), { code: 'ENOTDIR' });
    assert.throws(() => resume(fake), { code: 'ENOTDIR' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fsh auto pause/resume работают без repo/host (мимо withProject)', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-harness-pause-test-'));
  try {
    const ctx = { cfg: {}, repo: '' };
    const run = findCommand('auto').run;
    assert.equal((await run(ctx, ['pause'], { stateRoot: root, asObject: true })).paused, true);
    assert.equal(isPaused(root), true);
    assert.equal((await run(ctx, ['resume'], { stateRoot: root, asObject: true })).resumed, true);
    await assert.rejects(async () => run(ctx, ['status'], { asObject: true }), { code: 'config_invalid' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
