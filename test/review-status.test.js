import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmdJira, isReviewStatus } from '../src/commands/jira.js';
import { buildSkill } from '../src/commands/init.js';
import { COMMANDS } from '../src/registry.js';

test('jira move: в ревью отказывает и отправляет в task submit', async () => {
  const ctx = {
    cfg: { jira: { baseUrl: 'https://j.example' } },
    jira: () => ({
      transitions: async () => ({ transitions: [{ id: '21', name: 'В ревью', to: { name: 'Ревью' } }] }),
      transition: async () => { throw new Error('статус не должен меняться'); },
    }),
  };
  for (const opts of [{ asObject: true, yes: true }, { asObject: true, dryRun: true }]) {
    await assert.rejects(
      () => cmdJira(ctx, ['move', 'FD-1', 'В ревью'], opts),
      (e) => e.code === 'use_task_submit' && /fsh task submit FD-1/.test(e.message) && /--project-dir/.test(e.message),
    );
  }
});

test('init: скилл переводит в ревью через task submit, а не jira move', () => {
  const skill = buildSkill(COMMANDS);
  assert.match(skill, /\| «переведи в ревью».*`fsh task submit FD-1234`/);
  assert.doesNotMatch(skill, /«в ревью» \| `fsh jira move/);
  assert.match(skill, /В ревью задачу переводит только `fsh task submit`/);
});

test('jira move: отказ касается только статуса «в ревью», а не всего, где есть это слово', () => {
  for (const name of ['Ревью', 'В ревью', 'Code review', 'In Review']) assert.equal(isReviewStatus(name), true, name);
  for (const name of ['Ревью пройдено', 'Reviewed', 'Preview', 'В работе', undefined]) assert.equal(isReviewStatus(name), false, name);
});
