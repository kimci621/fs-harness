import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mineJql, pollJira, stage } from '../src/auto-jira.js';
import { gitProbe } from '../src/commands/resolve-all.js';
import { cmdWatchDaemon } from '../src/commands/watch.js';

const st = (name, key = 'indeterminate') => ({ name, statusCategory: { key } });
const cfg = { jira: { baseUrl: 'https://jira.x/' }, taskFlow: { selfFields: ['Ответственный разработчик'] } };

function bench(root) {
  const b = { issues: {}, comments: {}, said: [], asked: [], rows: [], fail: false };
  const jira = {
    myself: async () => ({ accountId: 'me' }),
    searchJql: async ({ jql, cursor }) => {
      b.jql = jql;
      const all = Object.entries(b.issues).map(([key, fields]) => ({ key, fields: { summary: `Задача ${key}`, ...fields } }));
      return cursor ? { issues: all.slice(1), cursor: null } : { issues: all.slice(0, 1), cursor: all.length > 1 ? 'дальше' : null };
    },
    api: async (p) => { const key = p.split('/')[5]; b.asked.push(key); return { comments: [...(b.comments[key] ?? [])].reverse() }; },
  };
  b.poll = async () => {
    b.said.length = 0;
    b.asked.length = 0;
    return pollJira({ ctx: { jira: () => jira }, cfg, rows: b.rows, stateRoot: root, now: 1000, say: async (_, text) => { if (b.fail) throw new Error('Telegram молчит'); b.said.push(text); } });
  };
  return b;
}

const tmp = async (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'jira-'));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('этап задачи по статусу и запрос с полем ответственного', () => {
  assert.deepEqual([st('В работе'), st('К выполнению', 'new'), st('В ревью'), st('Готово к тестированию'), st('Тестирование'), st('Готово к релизу'), st('На проде', 'done')].map(stage), [1, 1, 2, 3, 3, 4, 5]);
  assert.match(mineJql(['Ответственный разработчик']), /^\(assignee = currentUser\(\) OR "Ответственный разработчик" = currentUser\(\)\)/);
});

test('Jira: возврат, чужой комментарий и код после сдачи; своё, старое и роботы молчат', async () => tmp(async (root) => {
  const b = bench(root);
  const [t1, t2, t3] = [1, 2, 3].map((d) => `2026-12-0${d}T10:00:00.000+0200`);
  const c = (id, accountId, body, accountType = 'atlassian', created = t2) => ({ id: String(id), created, body, author: { accountId, accountType, displayName: `Имя ${accountId}` } });
  b.issues = { 'FIT-1': { status: st('Тестирование'), updated: t1 }, 'FIT-2': { status: st('В работе'), updated: t1 } };
  b.comments = { 'FIT-1': [c(5, 'qa', 'старое', 'atlassian', t1)] };
  b.rows = [{ branch: 'feature/FIT-1', own_sha: 'aaaaaaaa1' }];
  await b.poll();
  assert.deepEqual([b.said, b.asked], [[], []], 'первый раз запоминаем, комментарии не читаем');
  await b.poll();
  assert.deepEqual([b.said, b.asked], [[], []], 'ничего не менялось - комментарии не читаем');

  b.rows = [{ branch: 'feature/FIT-1', own_sha: 'bbbbbbbb2' }];
  await b.poll();
  assert.match(b.said.join(), /«Тестирование», а в ветку ушёл новый код \(bbbbbbbb\)/);
  await b.poll();
  assert.deepEqual(b.said, []);

  b.issues['FIT-1'] = { status: st('В работе'), updated: t2 };
  b.comments['FIT-1'].push(c(6, 'me', 'моё'), c(7, 'qa', 'кнопка <не> жмётся'), c(8, 'bot', 'робот', 'app'));
  b.fail = true;
  await assert.rejects(b.poll(), /Telegram молчит/);
  b.fail = false;
  await b.poll();
  assert.equal(b.said.length, 1);
  assert.match(b.said[0], /https:\/\/jira\.x\/browse\/FIT-1\n\n↩️ Вернули: «Тестирование» → «В работе»\n\n💬 Имя qa: кнопка &lt;не&gt; жмётся$/);
  // Дальше счёт по номеру последнего комментария.
  b.issues['FIT-1'].updated = t3;
  b.comments['FIT-1'].push(c(9, 'qa', 'ещё одно', 'atlassian', t2));
  await b.poll();
  assert.match(b.said.join(), /Имя qa: ещё одно$/);

  // Правки во время ревью обычны.
  b.issues['FIT-2'] = { status: st('В ревью'), updated: t2 };
  b.rows = [{ branch: 'feature/FIT-2', own_sha: '1' }];
  await b.poll();
  b.rows = [{ branch: 'feature/FIT-2', own_sha: '2' }];
  await b.poll();
  assert.deepEqual(b.said, []);
}));

test('последний свой коммит ветки: мерж target его не двигает', async () => tmp(async (root) => {
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
  git(root, 'init', '-q', '--bare', 'o.git');
  git(root, 'clone', '-q', 'o.git', 'w');
  const w = path.join(root, 'w');
  const commit = (m) => { git(w, 'commit', '-q', '--allow-empty', '-m', m); return git(w, 'rev-parse', 'HEAD'); };
  git(w, 'checkout', '-q', '-b', 'dev'); commit('база'); git(w, 'push', '-q', 'origin', 'dev');
  git(w, 'checkout', '-q', '-b', 'feature/FD-1');
  const probe = () => { git(w, 'push', '-q', 'origin', '--all'); return gitProbe(w)({ source_branch: 'feature/FD-1', target_branch: 'dev' }); };
  assert.deepEqual([probe().own_sha, probe().moved_at], [null, null]);
  const own = commit('моё');
  git(w, 'checkout', '-q', 'dev'); commit('чужое'); git(w, 'checkout', '-q', 'feature/FD-1'); git(w, 'merge', '-q', '--no-edit', 'dev');
  assert.equal(probe().own_sha, own);
}));

test('демон: Jira одна на два проекта - один опрос со снимками обоих; без автономного режима не опрашивается', async () => tmp(async (root) => {
  const run = async (autoResolve) => {
    const polls = [];
    await cmdWatchDaemon({ autoResolve }, {
      env: {}, stateRoot: root, cycles: 1, now: () => 1e12, log: () => {}, sleep: async () => {}, runWaitsImpl: async () => {}, sayImpl: async () => {}, gcLocksImpl: () => [],
      loadCfg: (_, { project = 'front' } = {}) => ({ repo: `t/${project}`, activeProject: project, projects: { front: {}, api: {} }, jira: { baseUrl: 'https://jira.x' }, watch: { intervalSeconds: 300 }, workspace: { gcOlderThanDays: 0 } }),
      makeCtx: () => ({}), poll: async () => ({ events: [], notified: 0, rows: [{ iid: 1, threads: [], files: [], branch: 'b', approved: false }] }),
      pollJiraImpl: async ({ cfg: c, rows }) => { polls.push([c.activeProject, rows.length]); return { told: 0 }; },
    });
    return polls;
  };
  assert.deepEqual(await run(true), [['front', 2]]);
  assert.deepEqual(await run(false), []);
}));
