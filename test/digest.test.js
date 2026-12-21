import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildDigest } from '../src/digest.js';
import { cmdMentions } from '../src/commands/mentions.js';
import { loadState, saveState } from '../src/mentions.js';
import { pause } from '../src/pause.js';
import { createMattermost } from '../src/mattermost.js';

const DAY = 24 * 60 * 60 * 1000;
const TO = Date.parse('2026-12-22T10:00:00Z');
const FROM = TO - DAY;

const handled = (entries) => Object.fromEntries(entries.map((e, i) => [`p${i}`, e]));

test('дайджест считает разобранное за окно: отвечено, выкачено, пофикшено, не вышло', () => {
  const state = {
    since: 0,
    handled: handled([
      { at: FROM + 1000, action: 'question' },
      { at: FROM + 2000, action: 'declined' },
      { at: FROM + 3000, action: 'deploy' },
      { at: FROM + 4000, action: 'urgent-fix' },
      { at: FROM + 5000, action: 'urgent-fix' },
      { at: FROM + 6000, action: 'failed' },
      { at: FROM + 7000, action: 'deploy-failed' },
      { at: FROM + 8000, action: 'fyi' },
    ]),
  };
  const text = buildDigest(state, { from: FROM, to: TO });

  assert.match(text, /Ответил: 2/);
  assert.match(text, /Выкатил: 1/);
  assert.match(text, /Поправил: 2/);
  assert.match(text, /Не вышло: 2/);
  assert.match(text, /Прочитал без ответа: 1/);
  assert.match(text, /8 упоминаний/);
});

test('дайджест считает только своё окно: вчерашнее и будущее не попадает', () => {
  const state = {
    since: 0,
    handled: handled([
      { at: FROM - 1000, action: 'question' },
      { at: TO + 1000, action: 'question' },
      { at: FROM + 1000, action: 'question' },
    ]),
  };
  assert.match(buildDigest(state, { from: FROM, to: TO }), /Ответил: 1/);
});

test('упавший срочный фикс идёт в «не вышло», а не в «поправил»', () => {
  const state = { since: 0, handled: handled([{ at: FROM + 1000, action: 'urgent-fix', failed: true }]) };
  const text = buildDigest(state, { from: FROM, to: TO });
  assert.match(text, /Поправил: 0/);
  assert.match(text, /Не вышло: 1/);
});

test('тихие сутки: дайджест всё равно собирается и говорит, что упоминаний не было', () => {
  const text = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO });
  assert.match(text, /ни одного упоминания/);
  assert.doesNotMatch(text, /Ответил/);
});

test('поднятый стоп-файл и мёртвый токен видно в дайджесте', () => {
  const text = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO, paused: true, tokenDead: true });
  assert.match(text, /fsh auto resume/);
  assert.match(text, /fsh mm login/);
});

test('в дайджесте нет тире и эмодзи-украшений', () => {
  const state = { since: 0, handled: handled([{ at: FROM + 1000, action: 'question' }]) };
  const text = buildDigest(state, { from: FROM, to: TO, paused: true, tokenDead: true });
  assert.doesNotMatch(text, /—/);
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
});

// --- отправка из цикла ---

const ME = { id: 'u-me', username: 'amir' };

function mockMM() {
  const mm = {
    me: async () => ME,
    teams: async () => [{ id: 't1' }],
    channelMembers: async () => [{ channel_id: 'c1', mention_count: 0 }],
    allMyChannels: async () => [],
    postsSince: async () => ({ posts: {} }),
    viewChannel: async () => {},
    usersByUsernames: async () => [],
    post: async () => {},
  };
  return mm;
}

const ctxWith = (mm, notify) => ({
  cfg: { mentions: { enabled: true, intervalSeconds: 300, allowed: [] }, projectDir: tmpdir(), projects: {} },
  mm: () => mm,
  jira: () => ({ issue: async () => ({}) }),
  notify,
});

const runCycles = async (root, now, cycles = 1) => {
  const digests = [];
  await cmdMentions(ctxWith(mockMM(), async (t) => { if (t.startsWith('Дайджест')) digests.push(t); }), [], {}, {
    stateRoot: root,
    log: () => {},
    sleepImpl: async () => {},
    cycles,
    now,
  });
  return digests;
};

test('дайджест уходит раз в сутки, а не каждый цикл, и переживает перезапуск', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });

    const first = await runCycles(root, () => TO, 2);
    assert.equal(first.length, 1, 'два цикла подряд дают один дайджест');
    assert.equal(loadState(root).digestAt, TO);

    // Перезапуск процесса: отметка на диске, повторного дайджеста нет.
    assert.deepEqual(await runCycles(root, () => TO + 1000, 2), []);

    // Сутки прошли — уходит следующий.
    assert.equal((await runCycles(root, () => TO + DAY + 1000, 1)).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('первый запуск с чистым состоянием дайджест не шлёт', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    assert.deepEqual(await runCycles(root, () => TO, 2), []);
    assert.equal(loadState(root).digestAt, TO);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('протухший токен: дайджест всё равно уходит и говорит про fsh mm login', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });
    // Текст про протухшую сессию пишет сам mattermost.js: берём ошибку от источника, а не копией.
    const err = await createMattermost({
      baseUrl: 'https://mm.example',
      token: 't',
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }),
    }).me().then(() => { throw new Error('ожидалась ошибка 401'); }, (e) => e);

    let clock = TO;
    const digests = [];
    await cmdMentions(ctxWith(mockMM(), async (t) => { if (t.startsWith('Дайджест')) digests.push(t); }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async () => { clock += DAY + 1000; },
      cycles: 2,
      now: () => clock,
      collect: async () => { throw err; },
    });

    assert.equal(digests.length, 2);
    assert.doesNotMatch(digests[0], /fsh mm login/);
    assert.match(digests[1], /fsh mm login/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('поднятый стоп-файл попадает в отправленный дайджест', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });
    pause(root, 'отпуск');
    const [text] = await runCycles(root, () => TO, 1);
    assert.match(text, /fsh auto resume/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
