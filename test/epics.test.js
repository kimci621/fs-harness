import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdEpic, epicJob, epicOf, epicWork, isMain, readEpics } from '../src/epics.js';
import { createGlab } from '../src/glab.js';

const tmp = async (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'epics-'));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const cfg = { activeProject: 'front', targetBranch: 'dev', backend: { name: 'api', repo: 'team/api' }, projects: { api: {} } };
const add = (root, args, over = {}) => cmdEpic({ cfg, repo: 'team/front', g: { api: async () => ({}) }, ...over }, ['add', ...args], { asObject: true }, { stateRoot: root });

test('fsh epic: порядок и пары, главные ветки не заводятся, несуществующая ветка - ошибка сразу', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2', 'FD-3=FD-9']);
  await add(root, ['feature/FD-5', 'FD-6']);
  assert.deepEqual(readEpics(root)[0], { project: 'front', branch: 'feature/FD-1', tasks: ['FD-2', 'FD-3'], pairs: { 'FD-3': 'FD-9' } });
  assert.equal(epicOf(root, 'front', 'FD-3').branch, 'feature/FD-1');
  assert.equal(epicOf(root, 'api', 'FD-3'), null);
  await add(root, ['feature/FD-1', 'FD-2']);
  assert.equal(readEpics(root).length, 2, 'повторный add заменяет, а не двоит');
  for (const b of ['dev', 'master', 'main', 'stage', 'prod', 'production', 'rel/12', 'staging-2']) {
    assert.equal(isMain(b, 'dev'), true, b);
    await assert.rejects(add(root, [b, 'FD-2']), { code: 'usage' });
  }
  assert.equal(isMain('feature/FD-1', 'dev'), false);
  await assert.rejects(add(root, ['feature/FD-7', 'опечатка']), { code: 'usage' });
  await assert.rejects(add(root, ['feature/FD-7']), { code: 'usage' });
  await assert.rejects(add(root, ['feature/нет', 'FD-2'], { g: { api: async () => { throw new Error('404'); } } }), /404/);
  await assert.rejects(add(root, ['feature/FD-7', 'FD-2=FD-3'], { cfg: { ...cfg, backend: null } }), { code: 'config_invalid' });
  await cmdEpic({ cfg }, ['remove', 'feature/FD-5'], { asObject: true }, { stateRoot: root });
  assert.deepEqual(readEpics(root).map((e) => e.branch), ['feature/FD-1']);
}));

test('дело эпика: раз в час и сразу при новом апруве', () => {
  const print = (now, approved) => epicWork({ branch: 'e' }, [{ iid: 1, target: 'e', approved }, { iid: 2, target: 'dev', approved: true }], { now }).print;
  assert.equal(print(0, false), print(3599_999, false));
  assert.notEqual(print(0, false), print(3600_000, false));
  assert.notEqual(print(0, false), print(0, true));
});

const mr = (iid, key, over = {}) => ({
  iid, title: `MR ${iid}`, source_branch: `feature/${key}`, target_branch: 'feature/FD-1', state: 'opened', draft: false, sha: `s${iid}`, web_url: `https://gl/${iid}`,
  detailed_merge_status: 'mergeable', blocking_discussions_resolved: true, head_pipeline: { status: 'success', sha: `s${iid}` }, ...over,
});

// GitLab в памяти: открытые MR, влитые ветки, апрувы и кто чей предок.
function gitlab({ open = [], merged = [], approved = [], inside = {}, back = [] }) {
  const log = [];
  return {
    log,
    listOpenMRs: async (repo, q) => {
      if (repo === 'team/api') return back.filter((b) => b === q.source_branch).map(() => ({}));
      return q.state === 'merged' ? merged.map((source_branch) => ({ source_branch })) : structuredClone(open);
    },
    getApprovals: async (_, iid) => ({ approved: true, approved_by: approved.includes(iid) ? [{}] : [] }),
    getMR: async (_, iid) => open.find((m) => m.iid === iid),
    mergeMR: async (_, iid, sha) => { if (sha === 'bad') throw new Error('SHA не та'); log.push(`merge ${iid} ${sha}`); },
    updateMR: async (_, iid, f) => { log.push(`${f.state_event} ${iid}`); },
    createNote: async (_, iid) => { log.push(`note ${iid}`); },
    api: async (_, p) => { const [sha, branch] = new URL(p, 'https://x').searchParams.getAll('refs[]'); return { id: inside[branch]?.includes(sha) ? sha : 'base' }; },
  };
}

test('эпик: вливаем одобренное по порядку, после парного бэка и только с зелёным пайплайном', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2', 'FD-3', 'FD-4=FD-9']);
  const run = async (state, result) => {
    const g = gitlab(state);
    const res = await epicJob({ project: 'front', branch: 'feature/FD-1', result }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root });
    return { log: g.log, ...res };
  };
  // Порядок задач важнее номера MR; без апрува не вливаем и следующего за ним не пускаем.
  const all = [mr(10, 'FD-3'), mr(11, 'FD-2'), mr(12, 'FD-4')];
  let r = await run({ open: all, approved: [10, 11, 12] });
  assert.deepEqual(r.log, ['merge 11 s11', 'merge 10 s10']);
  assert.match(r.text, /Влил !11[\s\S]*Влил !10[\s\S]*!12 MR 12: бэк FD-9 ещё не влит/);
  assert.deepEqual((await run({ open: all, approved: [10, 11, 12], back: ['feature/FD-9'] })).log, ['merge 11 s11', 'merge 10 s10', 'merge 12 s12']);
  r = await run({ open: all.slice(0, 2), approved: [10] });
  assert.deepEqual(r.log, []);
  assert.match(r.text, /!10 MR 10: сначала FD-2/);
  assert.equal((await run({ open: all.slice(0, 2), approved: [10] }, r.result)).text, null, 'про то же ожидание молчим');
  // Не готов: пайплайн, чужая голова пайплайна, конфликт, треды, черновик.
  for (const over of [
    { head_pipeline: { status: 'failed', sha: 's11' } }, { head_pipeline: { status: 'success', sha: 'old' } }, { head_pipeline: null },
    { detailed_merge_status: 'conflict' }, { blocking_discussions_resolved: false }, { draft: true },
  ]) assert.deepEqual((await run({ open: [mr(11, 'FD-2', over)], approved: [11] })).log, [], JSON.stringify(over));
  // Сбой на одном не прячет сделанное по другому; сбой без дела - сбой всего дела.
  r = await run({ open: [mr(11, 'FD-2'), mr(10, 'FD-3', { sha: 'bad', head_pipeline: { status: 'success', sha: 'bad' } })], approved: [10, 11] });
  assert.match(r.text, /Влил !11[\s\S]*❌ !10 MR 10: SHA не та/);
  await assert.rejects(run({ open: [mr(11, 'FD-2', { sha: 'bad', head_pipeline: { status: 'success', sha: 'bad' } })], approved: [11] }), /SHA не та/);
}));

test('эпик: закрываем только MR, который целиком в сборке и ещё не в целевой ветке', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2']);
  const own = mr(1, 'FD-1', { target_branch: 'dev' });
  const open = [own, mr(20, 'FD-20', { target_branch: 'dev' }), mr(21, 'FD-21', { target_branch: 'dev' }), mr(22, 'FD-22', { target_branch: 'dev' }), mr(23, 'FD-23', { target_branch: 'other' })];
  const inside = { 'feature/FD-1': ['s20', 's22', 's23'], dev: ['s22'] };
  const run = async (state) => { const g = gitlab(state); return { res: await epicJob({ project: 'front', branch: 'feature/FD-1' }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root }), log: g.log }; };
  const { log, res } = await run({ open, inside });
  assert.deepEqual(log, ['close 20', 'note 20']);
  assert.match(res.text, /Закрыл !20.*целиком вошёл в сборку !1/);
  assert.deepEqual((await run({ open: open.slice(1), inside })).log, [], 'у сборки нет своего MR - закрывать рано');
  assert.deepEqual(await epicJob({ project: 'front', branch: 'снятый' }, { cfg, ctx: {}, stateRoot: root }), {});
}));

test('мерж в GitLab: голова в теле, без повтора, не влит - ошибка', async () => {
  const calls = [];
  const g = (state) => createGlab(async (_, args, { input }) => { calls.push([args.at(-1) === '-' ? input : null, args.includes('PUT')]); return JSON.stringify({ state }); });
  await g('merged').mergeMR('a/b', 7, 'abc');
  assert.deepEqual(calls, [['{"sha":"abc"}', true]]);
  await assert.rejects(g('opened').mergeMR('a/b', 7, 'abc'), /не влил !7/);
  let n = 0;
  await assert.rejects(createGlab(async () => { n += 1; throw new Error('обрыв'); }, { sleepMs: 0 }).mergeMR('a/b', 7, 'abc'));
  assert.equal(n, 1);
});

test('эпик: MR вне списка задач вливается последним, после всех записанных', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2']);
  const run = async (approved) => {
    const g = gitlab({ open: [mr(11, 'FD-2'), mr(12, 'FD-99')], approved });
    const res = await epicJob({ project: 'front', branch: 'feature/FD-1' }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root });
    return { log: g.log, text: res.text };
  };
  const early = await run([12]);
  assert.deepEqual(early.log, []);
  assert.match(early.text, /!12 MR 12: сначала FD-2/);
  assert.deepEqual((await run([11, 12])).log, ['merge 11 s11', 'merge 12 s12']);
}));

test('эпик: перед закрытием смотрим текущий коммит MR, а не тот, что был в списке', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2']);
  const g = gitlab({ open: [mr(1, 'FD-1', { target_branch: 'dev' }), mr(20, 'FD-20', { target_branch: 'dev' })], inside: { 'feature/FD-1': ['s20'] } });
  g.getMR = async (_, iid) => mr(iid, 'FD-20', { target_branch: 'dev', sha: 'свежий' });
  await epicJob({ project: 'front', branch: 'feature/FD-1' }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root });
  assert.deepEqual(g.log, []);
}));

test('эпик: MR сборки закрыли или перенацелили посреди прохода - дочерние не закрываем', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2']);
  const own = mr(1, 'FD-1', { target_branch: 'dev' });
  const child = mr(20, 'FD-20', { target_branch: 'dev' });
  for (const now of [{ state: 'closed' }, { target_branch: 'other' }]) {
    const g = gitlab({ open: [own, child], inside: { 'feature/FD-1': ['s20'] } });
    g.getMR = async (_, iid) => (iid === 1 ? { ...own, ...now } : child);
    await epicJob({ project: 'front', branch: 'feature/FD-1' }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root });
    assert.deepEqual(g.log, [], JSON.stringify(now));
  }
}));

test('эпик: MR, который сейчас правит соседнее дело, не вливаем и не закрываем', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2', 'FD-3']);
  const own = mr(1, 'FD-1', { target_branch: 'dev' });
  const inside = { 'feature/FD-1': ['s5'] };
  const run = async (busy) => {
    const g = gitlab({ open: [own, mr(2, 'FD-2'), mr(5, 'FD-5', { target_branch: 'dev' })], approved: [2], inside });
    const res = await epicJob({ project: 'front', branch: 'feature/FD-1' }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root, busy: (iid) => busy.includes(iid) });
    return { log: g.log, text: res.text };
  };
  assert.deepEqual((await run([])).log, ['merge 2 s2', 'close 5', 'note 5']);
  const { log, text } = await run([2, 5]);
  assert.deepEqual(log, []);
  assert.match(text, /!2 MR 2: сейчас правлю его сам/);
}));

test('эпик: пока соседнее дело правит саму ветку сборки, в неё не вливаем и ничего не закрываем', async () => tmp(async (root) => {
  await add(root, ['feature/FD-1', 'FD-2']);
  const g = gitlab({
    open: [mr(1, 'FD-1', { target_branch: 'dev' }), mr(2, 'FD-2'), mr(5, 'FD-5', { target_branch: 'dev' })],
    approved: [2], inside: { 'feature/FD-1': ['s5'] },
  });
  const res = await epicJob({ project: 'front', branch: 'feature/FD-1' }, { cfg, ctx: { g, repo: 'team/front' }, stateRoot: root, busy: (iid) => iid === 1 });
  assert.deepEqual(g.log, []);
  assert.match(res.text, /!2 MR 2: сейчас правлю ветку сборки \(!1\)/);
}));
