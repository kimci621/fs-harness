import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crossReviewStep, reviewIfOpencode } from '../src/cross-review.js';

// Решение владельца (2026-12-23): opencode недоступен - кросс-ревью пропускаем, остаются проверки проекта.
const LIMIT = '\u001b[0m\n> plan · deepseek-v4.1-flash\n\u001b[91m\u001b[1mError: \u001b[0mOpenCode Go monthly usage limit reached. Switch to a free model.\n';
const fail = (over) => Object.assign(new Error('Command failed: opencode run'), over);
const review = async (opencode, opts = {}) => {
  const calls = [];
  const res = await reviewIfOpencode({
    cwd: '/work', ...opts,
    execImpl: async (bin, args, o) => { calls.push({ bin, args, o }); if (bin === 'opencode') return opencode(); return { stdout: 'ревью прошло' }; },
  });
  return { res, calls, bins: calls.map((c) => c.bin) };
};

test('лимит opencode исчерпан: скилл не запускаем, причина одной чистой строкой', async () => {
  const { res, bins } = await review(async () => { throw fail({ code: 1, stderr: LIMIT }); });
  assert.deepEqual(bins, ['opencode']);
  assert.deepEqual(res, { ok: false, skipped: 'opencode недоступен: Error: OpenCode Go monthly usage limit reached. Switch to a free model. (код выхода 1)' });
});

test('opencode не установлен, молчит или демон остановили - тоже пропуск, и видно почему', async () => {
  const why = async (over) => (await review(async () => { throw fail(over); })).res.skipped;
  assert.equal(await why({ code: 'ENOENT' }), 'opencode недоступен: нет opencode в PATH');
  assert.equal(await why({ killed: true, signal: 'SIGTERM' }), 'opencode недоступен: таймаут');
  assert.equal(await why({ name: 'AbortError' }), 'opencode недоступен: остановка демона');
});

test('opencode отвечает: кросс-ревью идёт как раньше', async () => {
  const ac = new AbortController();
  const { res, calls, bins } = await review(async () => ({ stdout: 'OK\n' }), { signal: ac.signal });
  assert.deepEqual(res, { ok: true, output: 'ревью прошло' });
  assert.deepEqual(bins, ['opencode', 'claude']);
  assert.equal(calls[1].o.cwd, '/work');
  assert.ok(calls.every((c) => c.o.signal === ac.signal), 'остановка демона гасит и пробу, и ревью');
  assert.notEqual(calls[0].o.cwd, '/work', 'проба не оставляет следов в рабочей копии');
  assert.ok(calls[0].o.timeout <= 60_000);
});

test('шаг рана сам спрашивает opencode: при отказе claude не запускается, пуш не блокируется', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsh-oc-'));
  const PATH = process.env.PATH;
  const bin = (name, body) => { writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(dir, name), 0o755); };
  bin('opencode', 'echo "Error: monthly usage limit reached" >&2; exit 1');
  bin('claude', `touch ${path.join(dir, 'claude-ran')}`);
  process.env.PATH = `${dir}:${PATH}`;
  try {
    const said = [];
    const res = await crossReviewStep({ ws: { dir, git: () => '' }, cfg: {}, say: (t) => said.push(t), statOf: () => ({ changedLines: 500, newFiles: 1 }) });
    assert.deepEqual(res, { ran: false, skipped: 'opencode недоступен: Error: monthly usage limit reached (код выхода 1)' });
    assert.equal(existsSync(path.join(dir, 'claude-ran')), false);
    assert.match(said.at(-1), /Кросс-ревью не прогнано: opencode недоступен/);
  } finally {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});
