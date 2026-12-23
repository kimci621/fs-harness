import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { autoWork } from '../src/auto-digest.js';
import { claimJob, failJob, findJob, finishJob, putJob } from '../src/auto-queue.js';
import { openAsk } from '../src/asks.js';
import { forgetBeads } from '../src/beads.js';
import { cmdMentions } from '../src/commands/mentions.js';
import { buildDigest } from '../src/digest.js';
import { saveState } from '../src/mentions.js';
import { SNAPSHOT_VERSION, writeSnapshot } from '../src/watch.js';

const HOUR = 3600_000;
const TO = new Date(2026, 11, 22, 10).getTime();
const FROM = TO - 24 * HOUR;

async function rig(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-digest-'));
  let n = 0;
  const put = (job) => { const key = `k${++n}`; putJob(root, { key, kind: 'mr', lane: 'mr', ...job }, { now: FROM }); return findJob(root, key, { now: FROM }); };
  const done = (job, result, at = TO - HOUR) => finishJob(root, put(job), { now: at, result });
  const fail = (job, err, at = TO - 60_000) => failJob(root, put(job), err, { now: at });
  try { await fn({ root, put, done, fail, work: () => autoWork(root, { from: FROM, to: TO }) }); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('дайджест режима: что сделано, чем кончилось и что осталось человеку', () => rig(({ done, work }) => {
  done({ kind: 'task', issue: 'FIT-1' }, { task: 'submitted', mr: 'https://gl/1' });
  done({ kind: 'fix' }, { fix: 'pushed', mr: 'https://gl/2' });
  done({ kind: 'fix', issue: 'FIT-9' }, { task: 'submitted', mr: 'https://gl/9' });
  done({ kind: 'deploy', query: 'feature/FIT-7' }, { deploy: 'done', slot: 3, mr: 'https://gl/7' });
  done({ kind: 'deploy', query: 'feature/FIT-8' }, { deploy: 'failed' });
  done({ iid: 11 }, { mr: 'done' });
  done({ iid: 12 }, { mr: 'idle' });
  done({ kind: 'review', iid: 50 }, { review: 'https://gl/50', sent: true });
  done({ kind: 'ci', iid: 13 }, { ci: 'fixed' });
  done({ kind: 'remind', iid: 14 }, { remind: 'sent' });
  done({ kind: 'issue' }, { issue: 'FIT-20' });
  done({ kind: 'task', title: 'FIT-3 Оплата' }, { task: 'human' });
  done({ iid: 99 }, { mr: 'done' }, FROM - HOUR);

  const w = work();
  assert.deepEqual(w.counts, { deployed: 1, fixed: 2, failed: 2 });
  assert.deepEqual(w.lines, [
    'Сдал в ревью: FIT-1 https://gl/1, FIT-9 https://gl/9',
    'Запушил срочное: https://gl/2',
    'Стенды: dev3 https://gl/7',
    'Разобрал свои MR: !11',
    'Проверил чужие MR: https://gl/50',
    'Починил CI: !13',
    'Напомнил про ревью: !14',
    'Завёл задачи: FIT-20',
    'Не выкатил: feature/FIT-8',
    'Осталось тебе: FIT-3 Оплата',
  ]);
}));

test('дайджест режима: начатое видно отдельно от очереди', () => rig(({ root, put, work }) => {
  claimJob(root, put({ iid: 31 }), { now: TO - HOUR });
  put({ iid: 32 });
  assert.deepEqual(work().lines, ['Сейчас в работе: !31', 'В очереди ещё: 1']);
}));

test('дайджест режима: сбои, лимит, вопросы, очередь и застрявшие MR', () => rig(({ root, put, fail, work }) => {
  fail({ iid: 21 }, new Error('тест красный\nдлинный лог'));
  fail({ iid: 22 }, Object.assign(new Error('лимит'), { code: 'agent_rate_limited', postpone: true, retry_after: 7200 }));
  fail({ iid: 23 }, Object.assign(new Error('жду ответа'), { code: 'waiting_owner', postpone: true, retry_after: 7200 }));
  put({ iid: 24 });
  openAsk(root, { key: 'q', title: 'FIT-5 Баннер', text: 'Показывать?' }, { now: TO - HOUR });
  mkdirSync(path.join(root, 'watch'), { recursive: true });
  writeSnapshot(path.join(root, 'watch', 'team%2Ffront.json'), { v: SNAPSHOT_VERSION, at: 'x', repo: 'team/front', mrs: { 31: { stale: true }, 32: { stale: false } } });

  assert.deepEqual(work().lines, [
    'Ждут твоего ответа: FIT-5 Баннер',
    'Ждут сброса лимита подписки: 1, до 22.12, 11:59',
    'Не выходит (1): !21 - тест красный длинный лог. Снова 22.12, 10:04',
    'В очереди ещё: 1',
    'Давно без движения, не догоняю: !31',
  ]);
}));

test('просьбы из чата считаются взятыми, а не сделанными: итог даёт очередь', () => {
  const state = { since: 0, handled: { a: { at: TO - 1, action: 'deploy' }, b: { at: TO - 1, action: 'urgent-fix' }, c: { at: TO - 1, action: 'question' } } };
  const text = buildDigest(state, { from: FROM, to: TO, work: { counts: { deployed: 0, fixed: 1, failed: 0 }, lines: ['Запушил срочное: https://gl/2'] } });
  assert.match(text, /Ответил: 1\nВыкатил: 0\nПоправил: 1\nНе вышло: 0\nВзял в работу из чата: 2\nЗапушил срочное: https:\/\/gl\/2$/);
  assert.match(buildDigest({ handled: {} }, { from: FROM, to: TO, work: { counts: { fixed: 1 }, lines: ['x'] } }), /тихо, ни одного упоминания\.\nОтветил: 0/);
});

test('слушатель: в автономном режиме дайджест берёт очередь и влезает в сообщение Telegram', () => rig(async ({ root, done }) => {
  for (let i = 0; i < 80; i++) done({ kind: 'task', issue: `FIT-${i}` }, { task: 'submitted', mr: `https://gl/${'x'.repeat(500)}` });
  saveState(root, { since: 500, handled: {}, digestAt: FROM });
  const sent = [];
  const mm = {
    me: async () => ({ id: 'me', username: 'amir' }), teams: async () => [{ id: 't' }], channelMembers: async () => [], allMyChannels: async () => [],
    postsSince: async () => ({ posts: {} }), viewChannel: async () => {}, usersByUsernames: async () => [], post: async () => {},
  };
  const ctx = { cfg: { mentions: { enabled: true, allowed: [] }, projectDir: tmpdir(), projects: {} }, mm: () => mm, jira: () => ({}), notify: async (t) => { sent.push(t); } };
  await cmdMentions(ctx, [], {}, { stateRoot: root, log: () => {}, sleepImpl: async () => {}, cycles: 1, now: () => TO, auto: true, collect: async () => ({ posts: [], counted: [] }) });
  assert.match(sent[0], /Сдал в ревью: FIT-/);
  assert.ok(sent[0].length <= 4096, String(sent[0].length));
}));

test('слушатель: база дел не отвечает в час дайджеста - чат читается, дайджест уходит позже', () => rig(async ({ root, put }) => {
  put({ iid: 1 });
  saveState(root, { since: 500, handled: {}, digestAt: FROM });
  const store = path.join(root, 'beads', '.beads');
  renameSync(store, `${store}-off`);
  forgetBeads();
  const sent = [];
  let read = 0;
  const mm = { me: async () => ({ id: 'me', username: 'amir' }), viewChannel: async () => {}, usersByUsernames: async () => [] };
  const ctx = { cfg: { mentions: { enabled: true, allowed: [] }, projectDir: tmpdir(), projects: {} }, mm: () => mm, jira: () => ({}), notify: async (t) => { sent.push(t); } };
  await cmdMentions(ctx, [], {}, {
    stateRoot: root, log: () => {}, cycles: 2, now: () => TO, auto: true,
    sleepImpl: async () => { if (read === 1) renameSync(`${store}-off`, store); },
    collect: async () => { read += 1; return { posts: [], counted: [] }; },
  });
  assert.deepEqual([read, sent.length], [2, 1]);
}));
