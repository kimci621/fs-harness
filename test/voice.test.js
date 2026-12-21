import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadTemplate, renderTemplate } from '../src/prompts.js';
import { buildQaPrompt } from '../src/commands/qa-bot.js';

// Любая строка, по которой узнаётся именно voice.md, а не абстрактное «пиши понятно».
const MARK = /Первая строка — результат/;

test('voice.md: короткий, без плейсхолдеров, со ссылками и первой строкой-результатом', () => {
  const { body, meta } = loadTemplate('voice');
  assert.ok(body.length > 200, 'правила речи пустые');
  assert.doesNotMatch(body, /\{\{/, 'в voice.md не должно быть переменных шаблона');
  assert.deepEqual(meta.vars ?? [], []);
  assert.ok(body.split('\n').length <= 25, 'voice.md длиннее 25 строк — это инструкция модели, а не эссе');
  assert.match(body, MARK);
});

test('{{voice}} в шаблоне заменяется содержимым voice.md без передачи переменной', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsh-voice-'));
  try {
    mkdirSync(path.join(dir, '.fs-harness', 'prompts'), { recursive: true });
    writeFileSync(path.join(dir, '.fs-harness', 'prompts', 'v.md'), '---\nvars: [voice]\n---\nответь человеку\n\n{{voice}}');
    const { text } = renderTemplate('v', {}, { projectDir: dir });
    assert.match(text, MARK);
    // Явно переданная манера не затирается: проектный оверрайд остаётся возможным.
    assert.match(renderTemplate('v', { voice: 'своя манера' }, { projectDir: dir }).text, /своя манера/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('промпт срочной правки просит манеру речи, классификатор — нет', () => {
  const fix = renderTemplate('actions/urgent-fix', {
    repo: 'org/app', post_text: '```text\nсломалось\n```', post_url: '', task_key: '', branch: 'fix/x',
    target_branch: 'dev', mr_url: '', project_dir: '/p', worktree: '/w', checks: '  npm test',
  });
  assert.match(fix.text, MARK);
  // Классификатор возвращает JSON по жёсткой схеме — манера речи ему только мешает.
  assert.doesNotMatch(renderTemplate('classify-mention', { text: 'привет' }).text, MARK);
});

test('ответ на вопрос в чат пишется манерой владельца', () => {
  const prompt = buildQaPrompt({ taskKey: 'FD-8096', question: 'почему не видно кнопку?' });
  assert.match(prompt, MARK);
  assert.match(prompt, /\[BUG_DETECTED\]/); // блок бага никуда не делся
});
