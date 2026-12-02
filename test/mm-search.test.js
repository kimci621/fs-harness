import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmdMM } from '../src/commands/mm.js';

const post = (id, at, root = '') => ({ id, root_id: root, user_id: 'u1', message: `m-${id}`, create_at: Date.parse(at) });
const calls = [];
const ctx = {
  cfg: { mattermost: { baseUrl: 'https://mm.test/' } },
  mm: () => ({
    teams: async () => [{ id: 't1', name: 'fitstars' }, { id: 't2', name: 'other' }],
    searchPosts: async (teamId, terms) => {
      calls.push([teamId, terms]);
      return teamId === 't1'
        ? { order: ['a', 'b'], posts: { a: post('a', '2026-11-25T08:00Z'), b: post('b', '2026-12-01T10:00Z', 'a') } }
        : { order: ['b'], posts: { b: post('b', '2026-12-01T10:00Z', 'a') } };
    },
    usersByIds: async () => [{ id: 'u1', username: 'ann' }],
  }),
};

test('mm search: все команды, без дублей, новые первыми, ссылка на пост и тред', async () => {
  const r = await cmdMM(ctx, ['search', 'FD-9236'], { asObject: true });
  assert.deepEqual(calls.map(([, t]) => t), ['"FD-9236"', '"FD-9236"']);
  assert.deepEqual(r.messages.map((m) => m.id), ['b', 'a']);
  assert.equal(r.messages[0].url, 'https://mm.test/fitstars/pl/b');
  assert.equal(r.messages[0].thread_url, 'https://mm.test/fitstars/pl/a');
  assert.equal(r.messages[0].user, 'ann');
  await assert.rejects(() => cmdMM(ctx, ['search'], { asObject: true }), (e) => e.code === 'usage');
});
