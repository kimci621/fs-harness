import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { handleMention } from '../src/mentions.js';
import { pause } from '../src/pause.js';
import { sanitizeIntent } from '../src/mentions.js';

const OWN = 'u-own';
const STRANGER = 'u-vasya';

const post = (userId, message = 'поправь, пожалуйста', extra = {}) => ({
  id: 'p1', user_id: userId, channel_id: 'c1', message, ...extra,
});

// День внутри отпуска: после его конца отказа про отпуск нет.
const onVacation = { now: () => new Date(2026, 11, 26, 12).getTime() };

const tmpRoot = () => mkdtempSync(path.join(tmpdir(), 'fsh-mentions-'));

// Один общий каркас зависимостей: тест меняет только то, что проверяет.
function makeDeps(over = {}) {
  const posts = [];
  const reactions = [];
  const deploys = [];
  const fixes = [];
  const prompts = [];
  const deps = {
    cfg: {
      jira: { baseUrl: 'https://jira.example' },
      mentions: { onVacationUntil: '2026-12-27', fallbackContact: '@emil.latypov' },
    },
    mm: {
      post: async (channelId, message, { rootId = '' } = {}) => {
        posts.push({ channelId, message, rootId });
        return { id: `posted-${posts.length}` };
      },
      react: async (userId, postId, emoji) => { reactions.push({ userId, postId, emoji }); },
    },
    me: { id: 'me-1', username: 'amir' },
    allowed: new Set([OWN]),
    projectDir: tmpRoot(),
    stateRoot: tmpRoot(),
    enqueueFix: async (arg) => { fixes.push(arg); },
    jira: () => ({ issue: async () => ({ fields: { status: { name: 'В ревью', statusCategory: { key: 'indeterminate' } } } }) }),
    deploy: async (arg) => { deploys.push(arg); return { project: 'frontend', mr: 4242, deploy: { web_url: 'https://gl/pipe/1' } }; },
    agent: async ({ prompt }) => { prompts.push(prompt); return { response: 'Смотри условие показа в Paywall.vue.', sessionId: null }; },
    readSecret: () => '',
    ...over,
  };
  return { deps, posts, reactions, deploys, fixes, prompts };
}

const lastText = (posts) => posts.at(-1)?.message ?? '';

test('urgent-fix от чужого автора: отказ, enqueueFix не зван', async () => {
  const { deps, posts, fixes } = makeDeps(onVacation);
  const res = await handleMention(post(STRANGER), sanitizeIntent({ kind: 'urgent-fix' }), deps);
  assert.equal(fixes.length, 0);
  assert.equal(res.replied, true);
  assert.match(lastText(posts), /отпуск/i);
  assert.match(lastText(posts), /27\.12/);
  assert.match(lastText(posts), /@emil\.latypov/);
});

test('urgent-fix от своего: встаёт в очередь, в тред уходит «взял»', async () => {
  const { deps, posts, fixes } = makeDeps();
  const p = post(OWN, 'упал профиль на проде, FD-8096');
  const res = await handleMention(p, sanitizeIntent({ kind: 'urgent-fix', taskKey: 'FD-8096', urgency: 'high' }), deps);
  assert.equal(res.action, 'urgent-fix');
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].post.id, 'p1');
  assert.equal(fixes[0].intent.taskKey, 'FD-8096');
  assert.equal(posts.at(-1).rootId, 'p1');
  assert.match(lastText(posts), /взял/i);
});

test('deploy от своего: runQaDeploy зван со слотом из intent', async () => {
  const { deps, posts, deploys } = makeDeps();
  const res = await handleMention(
    post(OWN, 'выкати FD-8096 на dev3'),
    sanitizeIntent({ kind: 'deploy', taskKey: 'FD-8096', branch: 'feature/FD-8096-paywall', slot: 3 }),
    deps,
  );
  assert.equal(res.action, 'deploy');
  assert.equal(deploys.length, 1);
  assert.equal(deploys[0].slot, 3);
  assert.equal(deploys[0].query, 'feature/FD-8096-paywall');
  assert.equal(deploys[0].backend, false);
  assert.match(lastText(posts), /dev3/);
  assert.match(lastText(posts), /https:\/\/gl\/pipe\/1/);
});

test('deploy от чужого: отказ, деплой не запускается', async () => {
  const { deps, posts, deploys } = makeDeps(onVacation);
  await handleMention(post(STRANGER, 'выкати на dev2'), sanitizeIntent({ kind: 'deploy', branch: 'feature/x', slot: 2 }), deps);
  assert.equal(deploys.length, 0);
  assert.match(lastText(posts), /отпуск/i);
});

test('deploy: ветка вроде HEAD или origin/master до команды не доходит', async () => {
  for (const branch of ['HEAD', 'origin/master', 'refs/heads/master', '.']) {
    const { deps, deploys, posts } = makeDeps();
    const res = await handleMention(post(OWN, 'выкати'), sanitizeIntent({ kind: 'deploy', branch, slot: 1 }), deps);
    assert.equal(deploys.length, 0, branch);
    assert.equal(res.action, 'deploy-unclear', branch);
    assert.match(lastText(posts), /что катить/i, branch);
  }
});

test('question отвечает всем, включая чужих', async () => {
  const { deps, posts, prompts } = makeDeps();
  const res = await handleMention(post(STRANGER, 'почему не видно кнопку?'), sanitizeIntent({ kind: 'question' }), deps);
  assert.equal(res.action, 'question');
  assert.equal(res.replied, true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /почему не видно кнопку\?/);
  assert.equal(posts.at(-1).rootId, 'p1');
  assert.match(lastText(posts), /Paywall\.vue/);
});

test('question в треде отвечает в корень треда', async () => {
  const { deps, posts } = makeDeps();
  await handleMention(post(STRANGER, 'а что с этим?', { root_id: 'root-9' }), sanitizeIntent({ kind: 'question' }), deps);
  assert.equal(posts.at(-1).rootId, 'root-9');
});

test('fyi ставит реакцию eyes и ничего не пишет', async () => {
  const { deps, posts, reactions } = makeDeps();
  const res = await handleMention(post(STRANGER, 'релиз в 18:00'), sanitizeIntent({ kind: 'fyi' }), deps);
  assert.deepEqual(res, { action: 'fyi', replied: false });
  assert.equal(posts.length, 0);
  assert.deepEqual(reactions, [{ userId: 'me-1', postId: 'p1', emoji: 'eyes' }]);
});

test('пауза: пишущее намерение не исполняется и ответа нет', async () => {
  const { deps, posts, fixes, deploys } = makeDeps();
  pause(deps.stateRoot, 'отпуск');
  const fix = await handleMention(post(OWN, 'срочно поправь'), sanitizeIntent({ kind: 'urgent-fix' }), deps);
  const dep = await handleMention(post(OWN, 'выкати'), sanitizeIntent({ kind: 'deploy', branch: 'feature/x' }), deps);
  assert.equal(fixes.length, 0);
  assert.equal(deploys.length, 0);
  assert.equal(posts.length, 0);
  assert.equal(fix.action, 'paused');
  assert.equal(dep.action, 'paused');
});

test('пауза: вопрос только на чтение паузой не блокируется', async () => {
  const { deps, prompts } = makeDeps();
  pause(deps.stateRoot, 'отпуск');
  const res = await handleMention(post(STRANGER, 'как проверить?'), sanitizeIntent({ kind: 'question' }), deps);
  assert.equal(res.action, 'question');
  assert.equal(prompts.length, 1);
});

test('сбой проверки стоп-файла валит обработчик, а не открывает выключатель', async () => {
  const notADir = path.join(tmpRoot(), 'file');
  writeFileSync(notADir, 'x');
  const { deps, fixes } = makeDeps({ stateRoot: notADir });
  await assert.rejects(
    () => handleMention(post(OWN, 'срочно'), sanitizeIntent({ kind: 'urgent-fix' }), deps),
    (err) => err.code === 'ENOTDIR',
  );
  assert.equal(fixes.length, 0);
});

const todo = () => ({ issue: async () => ({ fields: { status: { name: 'К выполнению', statusCategory: { key: 'new' } } } }) });

test('задача ещё не в работе: деплой не запускается, в тред уходит отказ', async () => {
  const { deps, posts, deploys, prompts } = makeDeps({ ...onVacation, jira: todo });
  const res = await handleMention(post(OWN, 'выкати FD-8096 на dev1'), sanitizeIntent({ kind: 'deploy', taskKey: 'FD-8096', slot: 1 }), deps);
  assert.equal(res.action, 'task-not-started');
  assert.equal(deploys.length, 0);
  assert.equal(prompts.length, 0);
  assert.match(lastText(posts), /FD-8096 ещё не в работе/);
  assert.match(lastText(posts), /не возьмусь/);
});

test('задача «В работе»: ветка есть, просьбу выкатить выполняем', async () => {
  const { deps, deploys } = makeDeps({
    jira: () => ({ issue: async () => ({ fields: { status: { name: 'В работе', statusCategory: { key: 'indeterminate' } } } }) }),
  });
  const res = await handleMention(
    post(OWN, 'выкати FD-8096 на dev3'),
    sanitizeIntent({ kind: 'deploy', taskKey: 'FD-8096', slot: 3 }),
    deps,
  );
  assert.equal(res.action, 'deploy');
  assert.equal(deploys.length, 1);
  assert.equal(deploys[0].query, 'FD-8096');
});

test('вопрос контуром задачи не ограничен: отвечаем и по незапущенной задаче', async () => {
  const { deps, prompts, posts } = makeDeps({ jira: todo });
  const res = await handleMention(post(STRANGER, 'как это проверить, FD-8096?'), sanitizeIntent({ kind: 'question', taskKey: 'FD-8096' }), deps);
  assert.equal(res.action, 'question');
  assert.equal(prompts.length, 1);
  assert.match(lastText(posts), /Paywall\.vue/);
});

test('срочный фикс контуром задачи не ограничен: статус не спрашивается', async () => {
  let asked = 0;
  const { deps, fixes } = makeDeps({
    jira: () => ({ issue: async () => { asked += 1; return { fields: { status: { name: 'К выполнению', statusCategory: { key: 'new' } } } }; } }),
  });
  await handleMention(post(OWN, 'прод лежит, FD-8096'), sanitizeIntent({ kind: 'urgent-fix', taskKey: 'FD-8096' }), deps);
  assert.equal(asked, 0);
  assert.equal(fixes.length, 1);
});

test('найденный агентом баг доходит до чата отдельным блоком', async () => {
  const response = '[BUG_DETECTED]\nСуть бага: кнопка скрыта\n[/BUG_DETECTED]\nПодробный разбор.';
  const { deps, posts } = makeDeps({ agent: async () => ({ response, sessionId: null }) });
  await handleMention(post(STRANGER, 'почему не видно кнопку?'), sanitizeIntent({ kind: 'question' }), deps);
  assert.match(lastText(posts), /баг/i);
  assert.match(lastText(posts), /кнопка скрыта/);
  assert.match(lastText(posts), /Подробный разбор\./);
  assert.match(lastText(posts), /@emil\.latypov/);
});

test('о найденном баге узнаёт владелец, обычный ответ его не зовёт', async () => {
  const response = '[BUG_DETECTED]\nСуть бага: кнопка скрыта\n[/BUG_DETECTED]\nПодробный разбор.';
  const { deps, posts } = makeDeps({ agent: async () => ({ response, sessionId: null }) });
  const res = await handleMention(post(STRANGER, 'почему не видно кнопку?'), sanitizeIntent({ kind: 'question' }), deps);
  assert.match(res.bug, /кнопка скрыта/);
  assert.equal(posts.length, 1);
  const plain = await handleMention(post(STRANGER, 'где это в коде?'), sanitizeIntent({ kind: 'question' }), makeDeps().deps);
  assert.equal(plain.bug, undefined);
});

test('ответ из одного блока [BUG_DETECTED] не превращается в пустое сообщение', async () => {
  const response = '[BUG_DETECTED]\nСуть бага: падает на пустом профиле\n[/BUG_DETECTED]';
  const { deps, posts } = makeDeps({ agent: async () => ({ response, sessionId: null }) });
  await handleMention(post(STRANGER, 'это баг?'), sanitizeIntent({ kind: 'question' }), deps);
  assert.match(lastText(posts), /падает на пустом профиле/);
  assert.ok(lastText(posts).trim().length > 50);
});

test('длинный ответ режется на несколько постов, все в тот же тред', async () => {
  const response = `${'строка ответа агента. '.repeat(1500)}хвост`;
  assert.ok(response.length > 15000);
  const { deps, posts } = makeDeps({ agent: async () => ({ response, sessionId: null }) });
  await handleMention(post(STRANGER, 'расскажи подробно'), sanitizeIntent({ kind: 'question' }), deps);
  assert.ok(posts.length > 1, `постов: ${posts.length}`);
  assert.ok(posts.every((p) => p.message.length <= 15000));
  assert.ok(posts.every((p) => p.rootId === 'p1'));
  assert.match(lastText(posts), /хвост$/);
});

test('кривая onVacationUntil валит отказ, а не уходит в чат без срока', async () => {
  const { deps, posts } = makeDeps({
    cfg: { jira: {}, mentions: { onVacationUntil: '27 декабря', fallbackContact: '@emil.latypov' } },
  });
  await assert.rejects(
    () => handleMention(post(STRANGER, 'поправь'), sanitizeIntent({ kind: 'urgent-fix' }), deps),
    /onVacationUntil/,
  );
  assert.equal(posts.length, 0);
});

test('упавший деплой отвечает в тред ошибкой, а не молчит', async () => {
  const { deps, posts } = makeDeps({ deploy: async () => { throw new Error('пайплайн не стартовал'); } });
  const res = await handleMention(post(OWN, 'выкати'), sanitizeIntent({ kind: 'deploy', branch: 'feature/x', slot: 2 }), deps);
  assert.equal(res.action, 'deploy-failed');
  assert.match(lastText(posts), /пайплайн не стартовал/);
});
