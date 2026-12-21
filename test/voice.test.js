import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadTemplate, renderTemplate, voiceText } from '../src/prompts.js';
import { buildQaPrompt } from '../src/commands/qa-bot.js';

// Любая строка, по которой узнаётся именно voice.md, а не абстрактное «пиши понятно».
const MARK = /Первая строка: результат/;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Шаблон, который просит манеру, в одноразовом проектном каталоге.
function projectWith(voice) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsh-voice-'));
  mkdirSync(path.join(dir, '.fs-harness', 'prompts'), { recursive: true });
  writeFileSync(path.join(dir, '.fs-harness', 'prompts', 'v.md'), '---\nvars: [voice]\n---\nответь человеку\n\n{{voice}}');
  if (voice !== undefined) writeFileSync(path.join(dir, '.fs-harness', 'prompts', 'voice.md'), voice);
  return dir;
}

test('voice.md: короткий, без плейсхолдеров, со ссылками и первой строкой-результатом', () => {
  const { body, meta } = loadTemplate('voice');
  assert.ok(body.length > 200, 'правила речи пустые');
  assert.doesNotMatch(body, /\{\{/, 'в voice.md не должно быть переменных шаблона');
  assert.deepEqual(meta.vars ?? [], []);
  assert.ok(body.split('\n').length <= 25, 'voice.md длиннее 25 строк — это инструкция модели, а не эссе');
  assert.match(body, MARK);
});

test('voice.md: правило про тире есть, и сам файл его не нарушает', () => {
  const lines = loadTemplate('voice').body.split('\n');
  const rule = lines.filter((l) => l.includes('Тире'));
  assert.equal(rule.length, 1, 'правило про тире должно быть ровно одно');
  // Везде, кроме самого правила, длинного тире быть не должно — примеры тона модель копирует.
  assert.deepEqual(lines.filter((l) => l.includes('—') && !l.includes('Тире')), []);
});

test('voice.md: запреты из правил владельца на месте', () => {
  const body = loadTemplate('voice').body;
  assert.match(body, /markdown-ссылкой/); // пути простым текстом
  assert.match(body, /Таблиц не строишь/);
  assert.match(body, /общих заключений/);
});

test('{{voice}} в шаблоне заменяется содержимым voice.md без передачи переменной', () => {
  const dir = projectWith();
  try {
    assert.match(renderTemplate('v', {}, { projectDir: dir }).text, MARK);
    // Явно переданная манера не затирается: проектный оверрайд остаётся возможным.
    assert.match(renderTemplate('v', { voice: 'своя манера' }, { projectDir: dir }).text, /своя манера/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('пустая манера — ошибка, а не тихая подстановка пустоты', () => {
  for (const empty of ['', '\n  \n', '---\nid: voice\n---\n']) {
    const dir = projectWith(empty);
    try {
      assert.throws(() => renderTemplate('v', {}, { projectDir: dir }), (e) => e.code === 'prompt_missing' && /Правила речи пусты/.test(e.message));
      assert.throws(() => voiceText({ projectDir: dir }), (e) => e.code === 'prompt_missing');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('нет voice.md — падает prompt_missing, а не отвечает без манеры', () => {
  // Встроенный voice.md в самом репозитории не трогаем: тесты идут параллельно, подмена
  // файла сломала бы соседние. Поэтому копия src в temp, без voice.md, и отдельный процесс.
  const dir = mkdtempSync(path.join(tmpdir(), 'fsh-voice-gone-'));
  try {
    cpSync(path.join(REPO, 'src'), path.join(dir, 'src'), { recursive: true });
    rmSync(path.join(dir, 'src', 'prompts', 'voice.md'));
    symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
    const url = pathToFileURL(path.join(dir, 'src', 'prompts.js')).href;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
      const { voiceText } = await import(${JSON.stringify(url)});
      try { voiceText(); console.log('не упало'); } catch (e) { console.log(e.code); }
    // HOME подменён: с настоящим подпроцесс нашёл бы личный оверрайд
    // ~/.config/fs-harness/prompts/voice.md, и на машине владельца тест краснел бы.
    `], { encoding: 'utf8', env: { ...process.env, HOME: dir } }).trim();
    assert.equal(out, 'prompt_missing');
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
  assert.match(prompt, /\[BUG_DETECTED\] идёт до текста/); // противоречия с «первая строка» нет
  assert.match(prompt, /\[BUG_DETECTED\]/); // блок бага никуда не делся
});
