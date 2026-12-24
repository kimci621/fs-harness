import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdMM } from '../src/commands/mm.js';

const file = path.join(mkdtempSync(path.join(tmpdir(), 'mm-wait-')), 'waits.json');
process.env.FS_HARNESS_WAITS_FILE = file;
after(() => rmSync(path.dirname(file), { recursive: true, force: true }));
const waits = () => JSON.parse(readFileSync(file, 'utf8'));

const ctx = {
  cfg: { mattermost: { baseUrl: 'https://mm.test/' } },
  mm: () => ({
    teams: async () => [{ id: 't1', name: 'fitstars' }],
    usersByUsernames: async ([u]) => [{ id: `id-${u}` }],
    me: async () => ({ id: 'me' }),
    directChannel: async () => ({ id: 'dm1', team_id: '' }),
    channel: async () => ({ id: 'dm1', team_id: '' }),
    post: async () => ({ id: 'p0123456789abcdefghijklmno' }),
  }),
};

test('mm post @ник --wait: ожидание ответа от адресата ставится той же командой', async () => {
  const r = await cmdMM(ctx, ['post', '@daria', 'ок по месту блока?'], { asObject: true, yes: true, wait: true, note: 'FD-1' });
  assert.ok(r.post_url, 'пост отправлен');
  assert.equal(r.wait.from, 'daria');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'mm');
  assert.equal(saved[0].note, 'FD-1');
});

test('mm post без --wait ожидание не ставит', async () => {
  const r = await cmdMM(ctx, ['post', '@daria', 'привет'], { asObject: true, yes: true });
  assert.equal(r.wait, undefined);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1);
});

test('mm post --wait: сообщение ушло, а ожидание не встало - ошибка говорит не отправлять повторно', async () => {
  const thread = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID; // --continue без треда bb невозможен
  try {
    await assert.rejects(
      () => cmdMM(ctx, ['post', '@daria', 'вопрос'], { asObject: true, yes: true, wait: true, continue: true }),
      (e) => /уже отправлено/.test(e.message) && /p0123456789abcdefghijklmno/.test(e.message) && /fsh wait add mm/.test(e.message),
    );
  } finally {
    if (thread) process.env.BB_THREAD_ID = thread;
  }
});

test('mm --wait: ссылку на пост собрать не удалось - ожидание встаёт по id поста', async () => {
  const blind = { ...ctx, mm: () => ({ ...ctx.mm(), teams: async () => { throw new Error('команды не отдались'); } }) };
  const r = await cmdMM(blind, ['post', '@daria', 'вопрос'], { asObject: true, yes: true, wait: true });
  assert.equal(r.post_url, null);
  assert.equal(r.wait.target, 'p0123456789abcdefghijklmno');
  assert.equal(waits().at(-1).id, r.wait.id);
});

test('mm --wait: Mattermost не вернул id поста - ошибка, а не молчание', async () => {
  const lost = { ...ctx, mm: () => ({ ...ctx.mm(), post: async () => ({}) }) };
  const before = waits().length;
  await assert.rejects(() => cmdMM(lost, ['post', '@daria', 'вопрос'], { asObject: true, yes: true, wait: true }), /уже отправлено/);
  assert.equal(waits().length, before);
});

test('mm reply --wait: ждёт ответа в треде, --dry-run ничего не ставит', async () => {
  const root = 'r0123456789abcdefghijklmno';
  const inThread = { ...ctx, mm: () => ({ ...ctx.mm(), getPost: async () => ({ id: root, root_id: '', channel_id: 'dm1' }) }) };
  const r = await cmdMM(inThread, ['reply', root, 'готово?'], { asObject: true, yes: true, wait: true, from: 'daria' });
  assert.equal(r.wait.from, 'daria');
  const before = waits().length;
  const plan = await cmdMM(inThread, ['reply', root, 'готово?'], { asObject: true, dryRun: true, wait: true });
  assert.equal(plan.wait, undefined);
  assert.equal(waits().length, before);
});
