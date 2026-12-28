import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncSkills } from '../src/skill-sync.js';

// Подмена fsk: пишет, где и с чем её позвали, и ведёт себя по имени каталога.
const rig = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'skills-'));
  const bin = path.join(root, 'fsk');
  writeFileSync(bin, `#!/bin/sh
echo "$PWD $*" >> "${root}/calls"
case "$PWD" in
  *offline) echo "skipped: a/b: registry unreachable"; echo "error: 1 skill not synced" >&2; exit 1 ;;
  *slow) exec sleep 30 ;;
  *fresh) echo "+ a/b 1" ;;
esac
`);
  chmodSync(bin, 0o755);
  const repo = (name, toml = true) => {
    const dir = path.join(root, name);
    mkdirSync(dir);
    if (toml) writeFileSync(path.join(dir, 'fsk.toml'), '[skills]\n');
    return dir;
  };
  const logs = [];
  return {
    repo, logs, bin, log: (m) => logs.push(m),
    calls: () => (existsSync(`${root}/calls`) ? readFileSync(`${root}/calls`, 'utf8').trim().split('\n').length : 0),
    args: () => readFileSync(`${root}/calls`, 'utf8'),
  };
};

test('fsk sync идёт в каждом репозитории с --strict: без него недоступный реестр выглядит успехом', async () => {
  const r = rig();
  await syncSkills([r.repo('fresh'), r.repo('same')], { log: r.log, bin: r.bin });
  assert.equal(r.calls(), 2);
  assert.match(r.args(), /fresh sync --strict\n.*same sync --strict/);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0], /fresh: \+ a\/b 1/);
});

test('реестр недоступен - причина в логе, следующий репозиторий не страдает', async () => {
  const r = rig();
  await syncSkills([r.repo('offline'), r.repo('fresh')], { log: r.log, bin: r.bin });
  assert.equal(r.calls(), 2);
  assert.match(r.logs[0], /offline: .*registry unreachable/);
  assert.match(r.logs[1], /fresh/);
});

test('нет fsk.toml или каталога - строка в лог, fsk не зовём', async () => {
  const r = rig();
  await syncSkills([r.repo('plain', false), '/нет/такого', 'rel/path'], { log: r.log, bin: r.bin });
  assert.equal(r.calls(), 0);
  assert.equal(r.logs.length, 3);
});

test('fsk не установлен - одна строка, а не падение', async () => {
  const r = rig();
  await syncSkills([r.repo('fresh'), r.repo('same')], { log: r.log, bin: '/нет/fsk' });
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0], /fsk не найден/);
});

test('Ctrl+C обрывает идущий fsk и не начинает следующий', async () => {
  const r = rig();
  const ac = new AbortController();
  // Обрываем, когда fsk точно запущен: по часам тест зависел бы от нагрузки машины.
  const started = setInterval(() => { if (r.calls()) { clearInterval(started); ac.abort(); } }, 10);
  await syncSkills([r.repo('slow'), r.repo('fresh')], { log: r.log, bin: r.bin, signal: ac.signal });
  assert.equal(r.calls(), 1);
  assert.deepEqual(r.logs, []);
});
