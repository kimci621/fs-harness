import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isLimitText, limitUntil, rememberLimit, activeLimit, limitKey, limitError } from '../src/limits.js';
import { createEventStream } from '../src/agent/events.js';
import { spawnSession } from '../src/engine.js';
import { createCliProvider } from '../src/judge/providers/cli.js';
import { judge } from '../src/judge/index.js';
import { resolveAgent } from '../src/agents.js';

const WEEKLY = "You've hit your weekly limit · resets 9am (Europe/Moscow)";
const GO = 'OpenCode Go monthly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.';
// 22.12.2026 12:00 по Москве
const NOW = Date.parse('2026-12-22T09:00:00Z');

test('isLimitText: реальные тексты лимитов из журнала', () => {
  for (const t of [WEEKLY, GO, "You've hit your session limit · resets 3:30pm (Europe/Moscow)", 'API Error: 429 Too Many Requests', 'rate_limit_error', 'Overloaded']) {
    assert.equal(isLimitText(t), true, t);
  }
});

test('isLimitText: обычный текст и числа с 429 внутри лимитом не считаются', () => {
  for (const t of ['', null, 'Тест упал: ожидалось 4290', 'commit 1f429ab', 'поправил limit в пагинации', 'src/limits.js:12']) {
    assert.equal(isLimitText(t), false, String(t));
  }
});

test('limitUntil: время сброса в названном поясе, прошедшее сегодня уходит на завтра', () => {
  assert.equal(new Date(limitUntil(WEEKLY, NOW)).toISOString(), '2026-12-23T06:00:00.000Z');
  assert.equal(new Date(limitUntil('hit your session limit · resets 3:30pm (Europe/Moscow)', NOW)).toISOString(), '2026-12-22T12:30:00.000Z');
});

test('limitUntil: дата сброса с месяцем', () => {
  assert.equal(new Date(limitUntil("You've hit your weekly limit · resets Dec 25 at 9am (Europe/Moscow)", NOW)).toISOString(), '2026-12-25T06:00:00.000Z');
  assert.equal(new Date(limitUntil("You've hit your weekly limit · resets Jan 2, 9am (Europe/Moscow)", NOW)).toISOString(), '2027-01-02T06:00:00.000Z');
});

test('limitUntil: retry after в секундах и минутах, без срока - полчаса', () => {
  assert.equal(limitUntil('429, retry after 90s', NOW), NOW + 90_000);
  assert.equal(limitUntil('rate limit, retry in 5 min', NOW), NOW + 300_000);
  assert.equal(limitUntil('429', NOW), NOW + 1800_000);
});

test('limitUntil: месячный лимит без срока - проверяем раз в 6 часов', () => {
  assert.equal(limitUntil(GO, NOW), NOW + 6 * 3600_000);
});

test('состояние лимита: помнит до сброса, у разных провайдеров - отдельно', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fsh-limits-'));
  rememberLimit('claude', { until: NOW + 1000, text: WEEKLY }, { root });
  assert.equal(activeLimit('claude', { root, now: NOW }).text, WEEKLY);
  assert.equal(activeLimit('opencode', { root, now: NOW }), null);
  assert.equal(activeLimit('claude', { root, now: NOW + 1001 }), null);
});

test('limitKey: подписка claude одна на все профили, свой ключ и адрес - отдельный провайдер', () => {
  const cfg = {};
  assert.equal(limitKey(cfg, 'opus-medium'), 'claude');
  assert.equal(limitKey(cfg, 'cc'), 'claude');
  assert.equal(limitKey(cfg, 'opencode'), 'opencode');
  assert.notEqual(limitKey(cfg, 'ccq'), 'claude');
});

// Поток claude, упёршегося в лимит: сообщение, итог с is_error и код 1.
const limitedClaude = () => {
  const events = createEventStream();
  const say = (o) => events.push({ t: 'log', stream: 'stdout', text: JSON.stringify(o) });
  say({ type: 'assistant', message: { content: [{ type: 'text', text: WEEKLY }] } });
  say({ type: 'result', subtype: 'success', is_error: true, result: WEEKLY });
  return { events, result: Promise.resolve({ ok: false, code: 1 }), abort: () => {} };
};
const session = (spawnAgentImpl, extra = {}) => ({ opts: { cfg: {}, agent: 'cc', spawnAgentImpl, ...extra }, ws: { dir: '/tmp' } });

test('агент: лимит подписки claude узнан по итогу потока и записан на диск', async () => {
  const limitsRoot = mkdtempSync(path.join(tmpdir(), 'fsh-limits-'));
  const err = await spawnSession(session(limitedClaude, { limitsRoot }), 'x').catch((e) => e);
  assert.equal(err.code, 'agent_rate_limited');
  assert.equal(err.transient, true);
  assert.match(err.message, /weekly limit/);
  assert.equal(activeLimit('claude', { root: limitsRoot }).until, err.limit_until);
});

test('агент: лимит с кодом выхода 0 - тоже лимит, а не ответ', async () => {
  const spawn = () => ({ ...limitedClaude(), result: Promise.resolve({ ok: true, code: 0 }) });
  await assert.rejects(() => spawnSession(session(spawn), 'x'), (e) => e.code === 'agent_rate_limited');
});

test('агент: месячный лимит opencode узнан', async () => {
  const spawn = () => {
    const events = createEventStream();
    events.push({ t: 'log', stream: 'stdout', text: JSON.stringify({ type: 'error', error: { message: GO } }) });
    return { events, result: Promise.resolve({ ok: true, code: 0 }), abort: () => {} };
  };
  await assert.rejects(() => spawnSession(session(spawn, { agent: 'opencode' }), 'x'), (e) => e.code === 'agent_rate_limited' && e.retry_after === 6 * 3600);
});

test('агент упал, а говорил про rate limit в коде: это сбой, а не лимит подписки', async () => {
  const died = (text, result = null) => () => {
    const events = createEventStream();
    const say = (o) => events.push({ t: 'log', stream: 'stdout', text: JSON.stringify(o) });
    say({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    if (result) say({ type: 'result', subtype: 'success', is_error: false, result });
    return { events, result: Promise.resolve({ ok: false, code: 1 }), abort: () => {} };
  };
  const code = (spawn) => spawnSession(session(spawn), 'x').then(() => 'ok', (e) => e.code);
  assert.equal(await code(died('Правлю rate limit на бэке, ответ 429 Too Many Requests')), 'agent_failed');
  assert.equal(await code(died('Готово', 'Добавил обработку rate limit')), 'agent_failed');
  assert.equal(await code(died(WEEKLY)), 'agent_rate_limited', 'поток оборвался на словах о лимите подписки');
  assert.equal(isLimitText('TypeError at src/api.js:429:12'), false);
});

test('агент: ответ про лимиты при успехе лимитом не считается', async () => {
  const spawn = () => {
    const events = createEventStream();
    events.push({ t: 'log', stream: 'stdout', text: JSON.stringify({ type: 'result', result: 'Починил обработку rate limit' }) });
    return { events, result: Promise.resolve({ ok: true, code: 0 }), abort: () => {} };
  };
  assert.equal(await spawnSession(session(spawn), 'x'), 'Починил обработку rate limit');
});

test('судья cli: текст лимита не теряется, код judge_rate_limited', async () => {
  const bin = path.join(mkdtempSync(path.join(tmpdir(), 'fsh-judge-')), 'claude');
  writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify({ type: 'result', is_error: true, result: WEEKLY }).replace(/'/g, `'"'"'`)}'\nexit 1\n`, { mode: 0o755 });
  const err = await createCliProvider({ bin }).complete({ user: 'x' }).catch((e) => e);
  assert.equal(err.code, 'judge_rate_limited');
  assert.match(err.message, /weekly limit/);
});

test('судья: известный лимит профиля не тратит запуск, наверх уходит ближайший срок', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fsh-limits-'));
  const now = Date.now();
  rememberLimit('claude', { until: now + 60_000, text: WEEKLY }, { root });
  const cfg = { judge: { roles: { acceptance: ['a', 'b'] }, profiles: { a: { provider: 'cli' }, b: { provider: 'openai', baseUrl: 'http://b' } } } };
  const asked = [];
  const makeProvider = async (p) => { asked.push(p.provider); return { complete: async () => { throw limitError('b', 'retry after 900s', 'judge_rate_limited'); } }; };
  const err = await judge({ role: 'acceptance', payload: 'x', cfg, limitsRoot: root, makeProvider }).catch((e) => e);
  assert.deepEqual(asked, ['openai']);
  assert.equal(err.limit_until, now + 60_000);
  assert.ok(activeLimit('http://b', { root }));
});

test('opus-medium при лимите уходит на запасной профиль', () => {
  assert.equal(resolveAgent({}, 'opus-medium').fallback, 'opencode');
});
