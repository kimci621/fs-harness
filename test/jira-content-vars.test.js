import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdJira } from '../src/commands/jira.js';
import { createJira } from '../src/jira.js';

const ctxWith = (j) => ({ jira: () => j, cfg: { jira: { baseUrl: 'https://j.example' } } });
const FIELD = 'customfield_10275';
const TEXTAREA = { name: 'Контент', schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } };

const dir = mkdtempSync(path.join(tmpdir(), 'fsh-cv-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// Рендер настоящей Jira: {{x}} - моноширинный шрифт без скобок, обратный слеш не спасает, HTML-сущность
// доходит как есть, в {noformat} текст показан буквально. См. FIT-97.
const html = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const VERBATIM = /((?<!\{)\{noformat\}(?!\})[\s\S]*?\{noformat\}|(?<!\{)\{code(?::\w+)?\}(?!\})[\s\S]*?\{code\})/;
const render = (s) => String(s).split(VERBATIM).map((part, i) => (i % 2
  ? `<pre>${html(part.replace(/^\{[^}]+\}|\{\w+\}$/g, ''))}</pre>`
  : html(part).replace(/&amp;(#\w+;)/g, '&$1').replace(/\{\{([^{}\n]+)\}\}/g, '<tt>$1</tt>'))).join('');

// Настоящий клиент поверх поддельной сети.
function fakeWikiJira(stored = {}) {
  let attachments = [
    { id: '1', filename: 'dict.csv', size: 1 },
    { id: '2', filename: 'other.png', size: 1 },
  ];
  const deleted = [];
  const fetchImpl = async (url, { method, body }) => {
    if (method === 'GET') {
      const json = {
        key: 'FD-1', names: { [FIELD]: 'Контент', description: 'Описание' }, fields: { ...stored },
        renderedFields: Object.fromEntries(Object.entries(stored).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, render(v)])),
      };
      return { ok: true, status: 200, json: async () => json };
    }
    Object.assign(stored, JSON.parse(body).fields);
    return method === 'POST' ? { ok: true, status: 201, json: async () => ({ key: 'FD-1' }) } : { ok: true, status: 204 };
  };
  return Object.assign(createJira({ baseUrl: 'https://j.example', email: 'me@e.st', token: 't', fetchImpl }), {
    stored,
    deleted,
    get attachmentsNow() {
      return attachments;
    },
    editMeta: async () => ({ fields: { [FIELD]: TEXTAREA } }),
    createTypes: async () => [{ id: '1', name: 'Task' }],
    createMeta: async () => ({ fields: { [FIELD]: TEXTAREA } }),
    comments: async () => ({ comments: [] }),
    searchJql: async () => ({ issues: [] }),
    attachments: async () => attachments,
    deleteAttachment: async (id) => {
      deleted.push(String(id));
      attachments = attachments.filter((a) => String(a.id) !== String(id));
    },
    addAttachment: async (key, files) => files.map((f, i) => ({ id: `n${i}`, filename: f.name, size: f.data.length })),
  });
}

const write = (name, text) => {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
};
const csv = () => write('dict.csv', 'Группа, Ключ, Значение\ncheckout, note, Спишем {{amount}} с карты {{method}}\n');
const setField = (j, text, opts = {}) => cmdJira(ctxWith(j), ['field', 'FD-1', 'Контент', text], { asObject: true, yes: true, ...opts });

test('jira field: переменные {{x}} не теряются в карточке — поле перезаписывается с экранированием', async () => {
  const j = fakeWikiJira();
  const res = await cmdJira(ctxWith(j), ['field', 'FD-1', 'Контент'], { asObject: true, yes: true, file: csv() });
  assert.match(j.stored[FIELD], /&#123;&#123;amount&#125;&#125;/);
  assert.match(j.stored[FIELD], /&#123;&#123;method&#125;&#125;/);
  // Наружу отдаём текст без экранирования — его читают агенты.
  assert.match(res.written, /Спишем \{\{amount\}\} с карты \{\{method\}\}/);
});

test('jira field --attach: новый dict.csv заменяет старый, чужие вложения не трогаем', async () => {
  const j = fakeWikiJira();
  const res = await cmdJira(ctxWith(j), ['field', 'FD-1', 'Контент'], { asObject: true, yes: true, file: csv(), attach: true });
  assert.deepEqual(j.deleted, ['1']);
  assert.deepEqual(res.replaced.map((a) => a.filename), ['dict.csv']);
  assert.deepEqual(res.attached.map((a) => a.filename), ['dict.csv']);
  assert.ok(j.attachmentsNow.some((a) => a.filename === 'other.png'));
});

test('jira attach: загрузка файла с тем же именем удаляет прошлую копию', async () => {
  const j = fakeWikiJira();
  const res = await cmdJira(ctxWith(j), ['attach', 'FD-1', csv()], { asObject: true, yes: true });
  assert.deepEqual(j.deleted, ['1']);
  assert.equal(res.attached.length, 1);
});

test('jira attach: загрузка не прошла - прошлая копия остаётся в задаче', async () => {
  const file = csv();
  const calls = [['attach', 'FD-1', file], ['field', 'FD-1', 'Контент']];
  for (const args of calls) {
    for (const addAttachment of [async () => { throw new Error('сеть'); }, async () => []]) {
      const j = Object.assign(fakeWikiJira(), { addAttachment });
      await assert.rejects(() => cmdJira(ctxWith(j), args, { asObject: true, yes: true, file, attach: args[0] === 'field' }));
      assert.deepEqual(j.deleted, [], args[0]);
    }
  }
});

test('jira attach: прошлую копию удалить нельзя - ошибка говорит, что файл уже загружен', async () => {
  const j = Object.assign(fakeWikiJira(), { deleteAttachment: async () => { throw new Error('Jira отклонила токен (403).'); } });
  await assert.rejects(
    () => cmdJira(ctxWith(j), ['attach', 'FD-1', csv()], { asObject: true, yes: true }),
    (e) => /уже загружен/.test(e.message) && /второй раз не загружай/.test(e.message) && /403/.test(e.message),
  );
});

test('jira: поле и описание в карточке читаются со скобками, какой бы записью Jira их ни вернула', async () => {
  for (const raw of ['&#123;&#123;amount&#125;&#125;', '&#x7b;&#x7B;amount&#x7d;&#x7D;', '\\{\\{amount\\}\\}', '\\{\\{amount}}', '{{amount}}']) {
    const j = fakeWikiJira({ [FIELD]: `Спишем ${raw}`, description: `Описание ${raw}`, summary: 'x' });
    const field = await cmdJira(ctxWith(j), ['field', 'FD-1', 'Контент'], { asObject: true });
    assert.equal(field.text, 'Спишем {{amount}}', raw);
    const { issue } = await cmdJira(ctxWith(j), ['FD-1'], { asObject: true });
    assert.equal(issue.description, 'Описание {{amount}}', raw);
    assert.equal(issue.content, 'Спишем {{amount}}', raw);
  }
});

test('jira field --append: чужое экранирование одиночных скобок остаётся как было', async () => {
  const j = fakeWikiJira({ [FIELD]: 'Пример: \\{code\\} и &#123;' });
  await setField(j, 'ещё строка', { append: true });
  assert.equal(j.stored[FIELD], 'Пример: \\{code\\} и &#123;\nещё строка');
});

test('jira field --append: переменные экранирует только в дописанном, старый текст не меняет', async () => {
  const old = 'Код {{mono}}, было &#123;&#123;amount&#125;&#125;';
  const j = fakeWikiJira({ [FIELD]: old });
  const res = await setField(j, 'стало {{amount}}', { append: true });
  assert.equal(j.stored[FIELD], `${old}\nстало &#123;&#123;amount&#125;&#125;`);
  assert.equal(res.written, 'Код {{mono}}, было {{amount}}\nстало {{amount}}');
});

test('jira field: переменная со знаками < > & не считается потерянной', async () => {
  const j = fakeWikiJira();
  await setField(j, '{{ a > b && c < d }}');
  assert.match(j.stored[FIELD], /&#123;&#123; a > b && c < d &#125;&#125;/);
});

test('jira field: переменная и в тексте, и в {noformat} - скобки видны в обоих местах', async () => {
  const j = fakeWikiJira();
  await setField(j, 'Спишем {{amount}}\n{noformat}{{amount}}{noformat}');
  assert.equal(j.stored[FIELD], 'Спишем &#123;&#123;amount&#125;&#125;\n{noformat}{{amount}}{noformat}');
});

test('jira field: переменную {{code}} не путает с блоком {code}', async () => {
  const esc = (name) => `&#123;&#123;${name}&#125;&#125;`;
  const cases = [
    ['Код {{code}} для {{name}}, ещё раз {{code}}', `Код ${esc('code')} для ${esc('name')}, ещё раз ${esc('code')}`],
    ['{{noformat}} и {{noformat}}', `${esc('noformat')} и ${esc('noformat')}`],
    ['{{code-a}} и {{code}}', `${esc('code-a')} и ${esc('code')}`],
    ['{{code}}\n{noformat}{{code}}{noformat}', `${esc('code')}\n{noformat}{{code}}{noformat}`],
    ['{{code}} {code:js}{{x}}{code} {{x}}', `${esc('code')} {code:js}{{x}}{code} ${esc('x')}`],
  ];
  for (const [text, stored] of cases) {
    const j = fakeWikiJira();
    await setField(j, text);
    assert.equal(j.stored[FIELD], stored);
  }
});

test('jira create: переменная не показалась - ошибка называет задачу и непоставленный спринт', async () => {
  const j = fakeWikiJira();
  const issue = j.issue;
  Object.assign(j, {
    boards: async () => ({ values: [{ id: 7, type: 'scrum' }] }),
    sprints: async () => ({ values: [{ id: 5, name: 'Спринт 5', state: 'active' }] }),
    issue: async (key) => ({ ...(await issue(key)), renderedFields: { [FIELD]: 'пусто' } }),
  });
  await assert.rejects(
    () => cmdJira(ctxWith(j), ['create', 'FD', 'Task', 'Письмо'], { asObject: true, yes: true, sprint: 'Спринт 5', set: ['Контент={{first_name}}'] }),
    (e) => /Задача FD-1 создана/.test(e.message) && /fsh jira sprint FD-1 5 -y/.test(e.message),
  );
});

test('jira create: переменные из --set видны в карточке, разметка описания не меняется', async () => {
  const j = fakeWikiJira();
  const file = write('desc.md', 'Правим {{cartStore}}');
  const res = await cmdJira(ctxWith(j), ['create', 'FD', 'Task', 'Письмо'], { asObject: true, yes: true, file, set: ['Контент=Привет, {{first_name}}'] });
  assert.equal(res.key, 'FD-1');
  assert.equal(j.stored.description, 'Правим {{cartStore}}');
  assert.equal(j.stored[FIELD], 'Привет, &#123;&#123;first_name&#125;&#125;');
});
