import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitMRPipeline } from '../src/pipeline.js';
import { waitJob } from '../src/ui.js';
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

test('ci-fix: отмена рана прерывает ожидание перезапущенной джобы', async () => {
  const ac = new AbortController();
  let polls = 0;
  const g = {
    ...fake([{ id: 2, sha: 'new' }]),
    getJobs: async () => {
      if (++polls === 2) ac.abort();
      return [{ id: 5, name: 'lint', status: polls < 10 ? 'running' : 'success' }];
    },
  };
  await assert.rejects(ciFixAction.action.publish({
    ctx: { g, repo: 'r/r' }, opts: { intervalMs: 5, quiet: true }, target: { iid: 1, source_branch: 'b' },
    ws: { dir: '/', git: (a) => (a[0] === 'ls-remote' ? 'new\trefs/heads/b' : '') },
    pre: { attempts: {}, failed: [{ name: 'lint' }] }, facts: { head_sha: 'new' }, say: () => {}, signal: ac.signal,
  }), { code: 'canceled' });
});

test('waitJob: после отмены спиннер не остаётся крутиться', async (t) => {
  const ac = new AbortController();
  const write = t.mock.method(process.stderr, 'write', () => true);
  const g = { getJobs: async () => [{ id: 5, name: 'lint', stage: 'test', status: 'running' }] };
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(waitJob({ g, repo: 'r/r', pipelineId: 2, jobId: 5, label: 'lint', signal: ac.signal }), { code: 'canceled' });
  const drawn = write.mock.callCount();
  await new Promise((r) => { setTimeout(r, 200); });
  assert.equal(write.mock.callCount(), drawn);
});
