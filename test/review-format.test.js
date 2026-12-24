import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewMessage } from '../src/mattermost.js';
import { postReview } from '../src/commands/mm.js';

test('reviewMessage: формат links - строка задачи и строка MR с именем проекта', () => {
  const mrUrl = 'https://gl.example/acme/api/-/merge_requests/4099';
  const issueUrl = 'https://jira.example.com/browse/FD-1';
  assert.equal(reviewMessage({ format: 'links', iid: 4099, mrUrl, key: 'FD-1', issueUrl }), `task: ${issueUrl}\nmr api: ${mrUrl}`);
  assert.equal(reviewMessage({ format: 'links', iid: 4099, mrUrl }), `mr api: ${mrUrl}`);
  assert.equal(reviewMessage({ format: 'links', iid: 7, mrUrl: 'https://gl/mr/7' }), 'mr: https://gl/mr/7');
  assert.throws(() => reviewMessage({ format: 'links' }), /Нечего отправлять/);
  assert.throws(() => reviewMessage({ format: 'other' }), /Неизвестный формат/);
});

test('postReview: вид сообщения берёт из mattermost.reviewFormat, без него title', async () => {
  const sent = [];
  const mattermost = { baseUrl: 'https://mm.example/', channels: { review: 'a'.repeat(26) } };
  const ctx = (over) => ({
    cfg: { mattermost: { ...mattermost, ...over }, jira: { baseUrl: 'https://jira.example.com' } },
    repo: 'acme/api',
    mm: () => ({ post: async (channel, message) => { sent.push(message); return { id: 'p1' }; } }),
    g: { getMR: async () => ({ title: 'FD-1: Заголовок' }) },
  });
  const mrUrl = 'https://gl/acme/api/-/merge_requests/10';
  for (const over of [{}, { reviewFormat: 'title' }, { reviewFormat: 'links' }]) await postReview(ctx(over), { iid: 10, mrUrl, key: 'FD-1' }, { asObject: true, yes: true });
  const title = `FD-1: Заголовок\n• MR: ${mrUrl}\n• Jira FD-1 https://jira.example.com/browse/FD-1`;
  assert.deepEqual(sent, [title, title, `task: https://jira.example.com/browse/FD-1\nmr api: ${mrUrl}`]);
});
