import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitMRPipeline } from '../src/pipeline.js';
import { ciFixAction } from '../src/actions/ci-fix.js';

const fake = (heads) => {
  const calls = { created: 0, read: 0 };
  return {
    calls,
    getMR: async () => ({ iid: 1, sha: 'new', head_pipeline: heads[Math.min(calls.read++, heads.length - 1)] }),
    createMRPipeline: async () => { calls.created++; return { id: 99 }; },
  };
};

test('waitMRPipeline: ждёт пайплайн нового коммита, старый не берёт и свой не создаёт', async () => {
  const g = fake([null, { id: 1, sha: 'old' }, { id: 2, sha: 'new' }]);
  assert.equal((await waitMRPipeline(g, 'r/r', 1, 'new', { intervalMs: 1 })).id, 2);
  assert.deepEqual(g.calls, { created: 0, read: 3 });
});

test('waitMRPipeline: не появился за срок - ошибка, а не свой пайплайн', async () => {
  const g = fake([{ id: 1, sha: 'old' }]);
  await assert.rejects(waitMRPipeline(g, 'r/r', 1, 'new', { intervalMs: 1, timeoutMs: 10 }), { code: 'pipeline_timeout' });
  assert.equal(g.calls.created, 0);
});

test('ci-fix: отмена рана прерывает ожидание пайплайна', async () => {
  const ac = new AbortController();
  const ws = { dir: '/', git: (a) => (a[0] === 'ls-remote' ? 'new\trefs/heads/b' : '') };
  setTimeout(() => ac.abort(), 50);
  const late = new Promise((r) => { setTimeout(r, 2000, 'ждёт дальше').unref(); });
  const work = ciFixAction.action.publish({
    ctx: { g: fake([{ id: 1, sha: 'old' }]), repo: 'r/r' }, opts: { intervalMs: 10 }, target: { iid: 1, source_branch: 'b' }, ws,
    pre: { attempts: {}, failed: [] }, facts: { head_sha: 'new' }, say: () => {}, signal: ac.signal,
  }).catch((e) => e.code);
  assert.equal(await Promise.race([work, late]), 'canceled');
});
