import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMattermost } from '../src/mattermost.js';
import { collectMentions, loadState, saveState } from '../src/mentions.js';

const ME = { id: 'u-me', username: 'amir' };

const res = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });

// Инстанс Mattermost целиком на моках: отвечает по пути, попутно копит вызовы.
function mockMM(channels) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const p = url.replace('https://mm.example/api/v4', '');
    calls.push(`${opts.method ?? 'GET'} ${p}`);
    if (p === '/users/me/teams') return res([{ id: 't1' }]);
    if (p === '/users/me/teams/t1/channels/members') {
      return res(Object.entries(channels).map(([id, c]) => ({ channel_id: id, mention_count: c.mentions ?? 0 })));
    }
    if (p === '/users/me/channels') return res([]);
    const since = p.match(/^\/channels\/([^/]+)\/posts\?since=\d+$/);
    if (since) {
      const posts = channels[since[1]].posts;
      return res({ order: posts.map((x) => x.id), posts: Object.fromEntries(posts.map((x) => [x.id, x])) });
    }
    if (p === '/channels/members/me/view') return res({ status: 'OK' });
    throw new Error(`мок не знает путь ${p}`);
  };
  return { mm: createMattermost({ baseUrl: 'https://mm.example', token: 't', fetchImpl }), calls };
}

const post = (id, over = {}) => ({
  id,
  channel_id: 'c1',
  user_id: 'u-other',
  message: 'текст',
  create_at: 1000,
  root_id: '',
  ...over,
});

test('берёт посты с @логином и ответы в моих тредах, канал без счётчика не читает', async () => {
  const { mm, calls } = mockMM({
    c1: {
      mentions: 2,
      posts: [
        post('p-mine', { user_id: ME.id, create_at: 900 }),
        post('p-reply', { root_id: 'p-mine', create_at: 1200 }),
        post('p-mention', { message: 'эй @amir глянь', create_at: 1100 }),
        post('p-noise', { message: 'разговор без меня', create_at: 1300 }),
      ],
    },
    c2: { mentions: 0, posts: [] },
  });

  const found = await collectMentions(mm, { me: ME, since: 500 });

  assert.deepEqual(found.map((p) => p.id), ['p-mention', 'p-reply']);
  assert.ok(calls.includes('GET /channels/c1/posts?since=500'));
  assert.ok(!calls.some((c) => c.includes('/channels/c2/posts')));
  // счётчик канала сбрасываем, иначе он всплывает в каждом цикле
  assert.ok(calls.includes('POST /channels/members/me/view'));
});

test('свои посты пропускает', async () => {
  const { mm } = mockMM({
    c1: { mentions: 1, posts: [post('p-self', { user_id: ME.id, message: 'сам себе @amir' })] },
  });
  assert.deepEqual(await collectMentions(mm, { me: ME, since: 0 }), []);
});

test('системные, удалённые и старые посты пропускает', async () => {
  const { mm } = mockMM({
    c1: {
      mentions: 1,
      posts: [
        post('p-sys', { message: '@amir зашёл в канал', type: 'system_join_channel' }),
        post('p-del', { message: '@amir ау', delete_at: 1500 }),
        post('p-old', { message: '@amir давно', create_at: 400 }),
      ],
    },
  });
  assert.deepEqual(await collectMentions(mm, { me: ME, since: 500 }), []);
});

test('пост из handled второй раз не возвращается', async () => {
  const { mm } = mockMM({
    c1: { mentions: 1, posts: [post('p-mention', { message: '@amir глянь' })] },
  });
  const opts = { me: ME, since: 500 };
  assert.deepEqual((await collectMentions(mm, opts)).map((p) => p.id), ['p-mention']);
  const again = await collectMentions(mm, { ...opts, handled: { 'p-mention': 'question' } });
  assert.deepEqual(again, []);
});

test('личные каналы опрашиваются даже с нулевым счётчиком упоминаний', async () => {
  const fetchImpl = async (url, opts = {}) => {
    const p = url.replace('https://mm.example/api/v4', '');
    if (p === '/users/me/teams') return res([{ id: 't1' }]);
    if (p === '/users/me/teams/t1/channels/members') return res([{ channel_id: 'dm1', mention_count: 0 }]);
    if (p === '/users/me/channels') return res([{ id: 'dm1', type: 'D' }, { id: 'c9', type: 'O' }]);
    if (p === '/channels/dm1/posts?since=500') {
      const one = post('p-dm', { channel_id: 'dm1', message: '@amir привет', create_at: 1100 });
      return res({ order: ['p-dm'], posts: { 'p-dm': one } });
    }
    if (p === '/channels/members/me/view') return res({ status: 'OK' });
    throw new Error(`мок не знает путь ${p} (${opts.method ?? 'GET'})`);
  };
  const mm = createMattermost({ baseUrl: 'https://mm.example', token: 't', fetchImpl });
  const found = await collectMentions(mm, { me: ME, since: 500 });
  assert.deepEqual(found.map((p) => p.id), ['p-dm']);
});

test('limit режет самые старые, порядок по create_at', async () => {
  const { mm } = mockMM({
    c1: {
      mentions: 3,
      posts: [
        post('p1', { message: '@amir раз', create_at: 1100 }),
        post('p2', { message: '@amir два', create_at: 1200 }),
        post('p3', { message: '@amir три', create_at: 1300 }),
      ],
    },
  });
  const found = await collectMentions(mm, { me: ME, since: 500, limit: 2 });
  assert.deepEqual(found.map((p) => p.id), ['p2', 'p3']);
});

test('состояние переживает запись и чтение, битый mentions.json равен пустому', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fs-harness-mentions-test-'));
  try {
    assert.deepEqual(loadState(root), { since: 0, handled: {} });
    saveState(root, { since: 777, handled: { p1: 'question' } });
    assert.deepEqual(loadState(root), { since: 777, handled: { p1: 'question' } });
    writeFileSync(path.join(root, 'mentions.json'), '{битый');
    assert.deepEqual(loadState(root), { since: 0, handled: {} });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
