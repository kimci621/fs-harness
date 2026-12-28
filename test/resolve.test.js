import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveMR, similarity } from '../src/resolve.js';
import { CliError } from '../src/errors.js';

const MRS = [
  { iid: 2547, title: 'A', source_branch: 'feature/FD-7230', target_branch: 'dev' },
  { iid: 2546, title: 'B', source_branch: 'fix/main-banner-flicker', target_branch: 'dev' },
  { iid: 2545, title: 'C', source_branch: 'feature/special-offer-exercise-marathon-redirect', target_branch: 'dev' },
];

function fakeG(list = MRS) {
  return {
    listOpenMRs: async () => list,
    getMR: async (_repo, iid) => list.find((m) => m.iid === Number(iid)) || null,
  };
}

test('resolveMR: по номеру !2547', async () => {
  const mr = await resolveMR(fakeG(), 'r/repo', '!2547');
  assert.equal(mr.iid, 2547);
});

test('resolveMR: по части имени ветки (неточное)', async () => {
  const mr = await resolveMR(fakeG(), 'r/repo', 'banner-fl');
  assert.equal(mr.iid, 2546);
});

const PAY = { iid: 12, source_branch: 'feature/FIT-12-pay' };

test('resolveMR: FIT-1 не находит FIT-12, ветка только в подсказке', async () => {
  await assert.rejects(() => resolveMR(fakeG([PAY]), 'r/repo', 'FIT-1'),
    (e) => e.code === 'mr_not_found' && /feature\/FIT-12-pay/.test(e.message));
});

test('resolveMR: FIT-1 рядом с FIT-12 находит свою ветку', async () => {
  const own = { iid: 1, source_branch: 'feature/FIT-1-login' };
  assert.equal((await resolveMR(fakeG([PAY, own]), 'r/repo', 'fit-1')).iid, 1);
});

test('resolveMR: число в начале запроса тоже целое', async () => {
  await assert.rejects(() => resolveMR(fakeG([PAY]), 'r/repo', '2-pay'), (e) => e.code === 'mr_not_found');
  assert.equal((await resolveMR(fakeG([PAY]), 'r/repo', '12-pay')).iid, 12);
});

test('resolveMR: запрос с буквой на конце находит ветку с цифрой дальше', async () => {
  assert.equal((await resolveMR(fakeG([{ iid: 5, source_branch: 'fix/banner2' }]), 'r/repo', 'banner')).iid, 5);
});

test('resolveMR: не найдена → ошибка с ближайшими', async () => {
  await assert.rejects(() => resolveMR(fakeG(), 'r/repo', 'premium'),
    (e) => e instanceof CliError && /не найдена/.test(e.message) && /main-banner/.test(e.message));
});

test('resolveMR: несколько совпадений → ошибка со списком', async () => {
  await assert.rejects(() => resolveMR(fakeG(), 'r/repo', 'feature'),
    (e) => e instanceof CliError && /нескольким MR/.test(e.message) && /2547/.test(e.message));
});

test('similarity: точное > префикс > подстрока', () => {
  assert.equal(similarity('fix/banner', 'fix/banner'), 1);
  assert.ok(similarity('fix/banner-x', 'fix/banner') > similarity('x-fix/banner', 'fix/banner'));
  assert.ok(similarity('xfixbannery', 'fix/banner') > 0.3);
});
