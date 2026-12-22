import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isWorkday, untilWork, workdaysBetween } from '../src/workdays.js';
import { ciJob, mrWork, remindJob, remindTurn } from '../src/auto-mr.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';
import { autoJobs, findJob } from '../src/auto-queue.js';

// Дела по моим MR: красный CI и ревьюер, который молчит. 2026-12-14 - понедельник.
const at = (day, hour = 12) => new Date(2026, 11, day, hour).getTime();

test('рабочие дни: выходные и праздники не считаются, пишем только с 10 до 18', () => {
  assert.equal(isWorkday(at(19)), false);
  assert.equal(isWorkday(new Date(2027, 0, 4, 12).getTime()), false);
  assert.equal(workdaysBetween(at(18, 18), at(21, 17)), 0);
  assert.equal(workdaysBetween(at(18, 18), at(21, 18)), 1);
  assert.equal(workdaysBetween(at(17), at(21)), 2);
  assert.equal(untilWork(at(18, 12)), 0);
  assert.equal(untilWork(at(18, 8)), 2 * 3600_000);
  assert.equal(untilWork(at(18, 19)), at(21, 10) - at(18, 19));
  assert.equal(untilWork(at(20, 12)), at(21, 10) - at(20, 12));
});

const row = (over = {}) => ({
  iid: 7, title: 'Кнопка', url: 'https://gl/7', branch: 'feature/FD-7', target: 'dev', threads: [], files: [], behind: 0,
  moved_at: at(14), stale: false, approved: false, pipeline: { id: 5, status: 'success' }, pipeline_stale: false, ...over,
});

test('напоминание: через 2 рабочих дня, раз в 2 дня, не больше трёх; ждут меня или одобрено - молчим', () => {
  const turn = (over, day) => remindTurn(row(over), { remindDays: 2, now: at(day) });
  assert.deepEqual([15, 16, 17, 18, 21, 22, 25].map((d) => turn({}, d)), [0, 1, 1, 2, 2, 3, 3]);
  assert.equal(turn({ approved: true }, 22), 0);
  assert.equal(turn({ approved: null }, 22), 0, 'апрув не посчитался - не напоминаем наугад');
  assert.equal(turn({ threads: [{ id: 't' }] }, 22), 0);
  assert.equal(turn({ files: ['a'] }, 22), 0);
  assert.equal(turn({ stale: true }, 22), 0);
  assert.equal(turn({ pipeline: { id: 5, status: 'failed' } }, 22), 0);
  assert.equal(remindTurn(row(), { remindDays: 0, now: at(22) }), 0);
});

test('красный CI: дело на каждый упавший пайплайн, устаревший и застрявший не берём', () => {
  const kinds = (over) => mrWork(row({ pipeline: { id: 5, status: 'failed' }, ...over }), { remindDays: 2, now: at(14) }).map((j) => [j.kind, j.print]);
  assert.deepEqual(kinds({}), [['ci', '5']]);
  assert.deepEqual(kinds({ pipeline_stale: true }), []);
  assert.deepEqual(kinds({ stale: true }), []);
  assert.deepEqual(kinds({ pipeline: null }), []);
});

test('демон: упавший пайплайн чинится один раз, новый пайплайн - новое дело', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-mr-'));
  try {
    const ran = [];
    const rows = [row({ pipeline: { id: 5, status: 'failed' } })];
    let cycle = 0;
    await cmdWatchDaemon({ autoResolve: true }, {
      env: {}, stateRoot: root, cycles: 3, now: () => at(14) + cycle * 400_000, log: () => {},
      loadCfg: () => ({ repo: 'team/front', activeProject: 'front', projects: { front: {} }, watch: { intervalSeconds: 300 }, workspace: { gcOlderThanDays: 0 }, auto: { remindDays: 2 } }),
      makeCtx: () => ({}), poll: async () => ({ events: [], notified: 0, rows }), runWaitsImpl: async () => {}, sayImpl: async () => {}, gcLocksImpl: () => [],
      sleep: async () => { cycle += 1; await new Promise((r) => { setTimeout(r, 10); }); if (cycle === 2) rows[0] = row({ pipeline: { id: 6, status: 'failed' } }); },
      handlers: { ci: async (job) => { ran.push(job.print); } },
    });
    assert.deepEqual(ran, ['5', '6']);
    assert.deepEqual(autoJobs(root, { now: at(14) }).map((j) => [j.key, j.status]), [['ci:team/front!7', 'done']]);
    assert.equal(findJob(root, 'ci:team/front!7', { now: at(14) }).lane, 'mr');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ci-fix: исход доходит до человека, пропуск молчит', async () => {
  const go = (res) => ciJob({ iid: 7, title: '!7 Кнопка', url: 'https://gl/7' }, { cfg: { projectDir: '/p', agent: 'cc' }, ctx: {}, stateRoot: '/s' }, { run: async () => res });
  assert.match((await go({ skipped: true, hand_to_human: true, reason: 'исчерпан лимит' })).text, /🙋.*!7 Кнопка\nисчерпан лимит/);
  assert.match((await go({ skipped: true, retried: ['test'] })).text, /перезапустил test/);
  assert.equal((await go({ skipped: true, reason: 'устарел' })).text, undefined);
  assert.match((await go({ ok: true, failed_jobs: ['lint'] })).text, /Починил CI \(lint\)/);
});

test('напоминание в тред: зовём тех, кто есть в чате; ночь ждёт утра, одобренный MR не трогаем', async () => {
  const sent = [];
  const mr = { state: 'opened', title: 'Кнопка', source_branch: 'feature/FD-7', web_url: 'https://gl/7', reviewers: [{ username: 'ann' }, { username: 'ghost' }] };
  const go = ({ now = at(16), approved = false, root = { id: 'r' }, turn = 1, over = {} } = {}) => remindJob(
    { iid: 7, print: `${at(14)}:${turn}`, turn },
    { ctx: { repo: 'team/front', g: { getMR: async () => ({ ...mr, ...over }), getApprovals: async () => ({ approved }) }, mm: () => ({ usersByUsernames: async (l) => l.filter((x) => x !== 'ghost').map((username) => ({ username })) }) }, now: () => now },
    { find: async () => ({ root }), mm: async (_, args) => { sent.push(args); return { post_url: 'https://mm/1' }; } },
  );
  await assert.rejects(go({ now: at(16, 22) }), (e) => e.postpone === true && e.retry_after === 12 * 3600);
  assert.deepEqual((await go({ approved: true })).result, { remind: 'not_needed' });
  assert.match((await go({ root: null })).text, /поста о нём в канале ревью я не нашёл/);
  assert.deepEqual(sent, []);
  assert.match((await go()).text, /🔔 Напомнил/);
  assert.deepEqual(sent, [['reply', 'FD-7', '@ann напоминаю про ревью, MR ждёт с 14.12: https://gl/7']]);
  assert.match((await go({ turn: 3, over: { reviewers: [] } })).text, /дальше сам не напоминаю/);
  assert.equal(sent[1][2], 'Напоминаю про ревью, MR ждёт с 14.12: https://gl/7');
});
