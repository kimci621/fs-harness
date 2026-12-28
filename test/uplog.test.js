import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readUpLog, upLog } from '../src/uplog.js';

const tmp = (fn) => () => {
  const root = mkdtempSync(path.join(tmpdir(), 'uplog-'));
  try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
};
const at = (day, h, m = 0) => new Date(2026, 11, day, h, m).getTime();

test('журнал: событие - одна строка, пустые опросы и токен не пишутся, в терминале всё как было', tmp((root) => {
  const shown = [];
  const log = upLog('watch', (m) => shown.push(m), { root, now: () => at(28, 9, 5), onExit: () => {} });
  log('06:05:01 org/front: MR с событиями 0, отправлено 0');
  log('06:05:02 org/front: MR с событиями 2, отправлено 0');
  log('06:05:03 org/front: дело mr:1…');
  log('сбой https://api.telegram.org/bot123456789:AAAAAAAAAABBBBBBBBBBCCCCCCCCCCDDDDD/x\nхвост ошибки');
  assert.equal(shown.length, 4);
  assert.equal(readUpLog({ root, now: at(28, 10) }), '09:05 watch org/front: дело mr:1…\n09:05 watch сбой https://api.telegram.org/bot***/x');
}));

test('журнал: повторы за час считаются, начало дела видно каждый раз', tmp((root) => {
  let clock = at(28, 9);
  let exit;
  const log = upLog('watch', () => {}, { root, now: () => clock, onExit: (fn) => { exit = fn; } });
  for (let i = 0; i < 5; i++) { log('front: опрос упал'); log('api: опрос упал'); log('front: дело a…'); }
  clock = at(28, 10, 1);
  log('front: опрос упал');
  log('front: опрос упал');
  exit();
  assert.deepEqual(readUpLog({ root, now: clock }).split('\n'), [
    '09:00 watch front: опрос упал', '09:00 watch api: опрос упал', ...Array(5).fill('09:00 watch front: дело a…'),
    '10:01 watch front: опрос упал ×4', '10:01 watch api: опрос упал ×4', '10:01 watch front: опрос упал', '10:01 watch front: опрос упал ×1',
  ]);
}));

test('журнал: хранятся 7 дней, чужие файлы целы, полночь открывает новый файл', tmp((root) => {
  mkdirSync(path.join(root, 'logs'));
  for (const f of ['up-2026-12-21.log', 'up-2026-12-22.log', 'заметки.txt']) writeFileSync(path.join(root, 'logs', f), '10:00 watch старое\n');
  let clock = at(28, 23, 59);
  const log = upLog('up', () => {}, { root, now: () => clock, onExit: () => {} });
  log('раз');
  assert.deepEqual(readdirSync(path.join(root, 'logs')).sort(), ['up-2026-12-22.log', 'up-2026-12-28.log', 'заметки.txt']);
  clock = at(29, 0, 1);
  log('два');
  assert.deepEqual(readdirSync(path.join(root, 'logs')).sort(), ['up-2026-12-28.log', 'up-2026-12-29.log', 'заметки.txt']);
  assert.equal(readUpLog({ root, now: clock }), '00:01 up два');
  assert.equal(readUpLog({ root, now: clock, days: 7 }), '== 2026-12-28\n23:59 up раз\n== 2026-12-29\n00:01 up два');
}));
