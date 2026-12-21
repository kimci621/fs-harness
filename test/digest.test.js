import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildDigest } from '../src/digest.js';
import { cmdMentions } from '../src/commands/mentions.js';
import { loadState, saveState } from '../src/mentions.js';
import { pause } from '../src/pause.js';
import { createMattermost } from '../src/mattermost.js';

const DAY = 24 * 60 * 60 * 1000;
const TO = Date.parse('2026-12-22T10:00:00Z');
const FROM = TO - DAY;

const handled = (entries) => Object.fromEntries(entries.map((e, i) => [`p${i}`, e]));

test('дайджест считает разобранное за окно: отвечено, выкачено, пофикшено, не вышло', () => {
  const state = {
    since: 0,
    handled: handled([
      { at: FROM + 1000, action: 'question' },
      { at: FROM + 2000, action: 'declined' },
      { at: FROM + 3000, action: 'deploy' },
      { at: FROM + 4000, action: 'urgent-fix' },
      { at: FROM + 5000, action: 'urgent-fix' },
      { at: FROM + 6000, action: 'failed' },
      { at: FROM + 7000, action: 'deploy-failed' },
      { at: FROM + 8000, action: 'fyi' },
    ]),
  };
  const text = buildDigest(state, { from: FROM, to: TO });

  assert.match(text, /Ответил: 2/);
  assert.match(text, /Выкатил: 1/);
  assert.match(text, /Поправил: 2/);
  assert.match(text, /Не вышло: 2/);
  assert.match(text, /Прочитал без ответа: 1/);
  assert.match(text, /8 упоминаний/);
});

test('дайджест считает только своё окно: вчерашнее и будущее не попадает', () => {
  const state = {
    since: 0,
    handled: handled([
      { at: FROM - 1000, action: 'question' },
      { at: TO + 1000, action: 'question' },
      { at: FROM + 1000, action: 'question' },
    ]),
  };
  assert.match(buildDigest(state, { from: FROM, to: TO }), /Ответил: 1/);
});

test('упавший срочный фикс идёт в «не вышло», а не в «поправил»', () => {
  const state = { since: 0, handled: handled([{ at: FROM + 1000, action: 'urgent-fix', failed: true }]) };
  const text = buildDigest(state, { from: FROM, to: TO });
  assert.match(text, /Поправил: 0/);
  assert.match(text, /Не вышло: 1/);
});

test('тихие сутки: дайджест всё равно собирается и говорит, что упоминаний не было', () => {
  const text = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO });
  assert.match(text, /ни одного упоминания/);
  assert.doesNotMatch(text, /Ответил/);
});

test('поднятый стоп-файл и мёртвый токен видно в дайджесте', () => {
  const text = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO, paused: true, tokenDead: true });
  assert.match(text, /fsh auto resume/);
  assert.match(text, /fsh mm login/);
});

test('на паузе итог не врёт «тихо»: первой строкой пауза и сколько просьб ждёт', () => {
  const text = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO, paused: true, waiting: 3 });
  const [first] = text.split('\n');
  assert.doesNotMatch(first, /тихо/);
  assert.match(first, /на паузе/);
  assert.match(first, /ждут 3 просьбы/);
});

test('число ждущих просьб склоняется вместе с глаголом', () => {
  const head = (waiting) => buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO, paused: true, waiting }).split('\n')[0];
  assert.match(head(1), /ждёт 1 просьба/);
  assert.match(head(2), /ждут 2 просьбы/);
  assert.match(head(5), /ждут 5 просьб/);
  assert.match(head(11), /ждут 11 просьб/);
  assert.match(head(21), /ждёт 21 просьба/);
  assert.match(head(22), /ждут 22 просьбы/);
});

test('ждущих не посчитали: дайджест не врёт, что просьб не было', () => {
  const [first] = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO, paused: true, waiting: null }).split('\n');
  assert.match(first, /не посчитан/);
  assert.doesNotMatch(first, /не было/);
});

test('на паузе без ждущих просьб итог тоже не «тихо»', () => {
  const [first] = buildDigest({ since: 0, handled: {} }, { from: FROM, to: TO, paused: true }).split('\n');
  assert.match(first, /на паузе/);
  assert.doesNotMatch(first, /тихо/);
});

test('порченые записи handled не роняют дайджест и не попадают в счётчики', () => {
  const state = {
    since: 0,
    handled: {
      p1: null,
      p2: 'question',
      p3: { action: 'question' },
      p4: { at: 'вчера', action: 'question' },
      p5: { at: FROM + 1000, action: 'question' },
    },
  };
  const text = buildDigest(state, { from: FROM, to: TO });
  assert.match(text, /1 упоминание/);
  assert.match(text, /Ответил: 1/);
});

test('дайджест говорит, у скольких фиксов не прогналось кросс-ревью, и почему', () => {
  const state = {
    since: 0,
    handled: handled([
      { at: FROM + 1000, action: 'urgent-fix', fix: { mr: null, crossReviewSkipped: 'таймаут 20 минут' } },
      { at: FROM + 2000, action: 'urgent-fix', fix: { mr: null, crossReviewSkipped: 'нет opencode' } },
      { at: FROM + 3000, action: 'urgent-fix', fix: { mr: null, crossReviewSkipped: null } },
    ]),
  };
  const text = buildDigest(state, { from: FROM, to: TO });
  assert.match(text, /Кросс-ревью не прогнано: 2 \(таймаут 20 минут; нет opencode\)/);
});

test('кросс-ревью прогналось у всех: строки про непрогнанное нет', () => {
  const state = { since: 0, handled: handled([{ at: FROM + 1000, action: 'urgent-fix', fix: { mr: null, crossReviewSkipped: null } }]) };
  assert.doesNotMatch(buildDigest(state, { from: FROM, to: TO }), /Кросс-ревью/);
});

test('запушенные за сутки MR видно номером и ссылкой', () => {
  const state = {
    since: 0,
    handled: handled([
      { at: FROM + 1000, action: 'urgent-fix', fix: { mr: { iid: 42, web_url: 'https://gl/mr/42' }, crossReviewSkipped: null } },
      { at: FROM + 2000, action: 'urgent-fix', fix: { mr: { iid: 43, web_url: 'https://gl/mr/43' }, crossReviewSkipped: null } },
      { at: FROM + 3000, action: 'question' },
    ]),
  };
  const text = buildDigest(state, { from: FROM, to: TO });
  assert.match(text, /Запушено: !42 https:\/\/gl\/mr\/42, !43 https:\/\/gl\/mr\/43/);
});

test('за сутки ничего не пушилось: строки про запушенное нет, а не «Запушено: 0»', () => {
  const state = { since: 0, handled: handled([{ at: FROM + 1000, action: 'question' }]) };
  assert.doesNotMatch(buildDigest(state, { from: FROM, to: TO }), /Запушено/);
});

test('в дайджесте нет тире и эмодзи-украшений', () => {
  const state = { since: 0, handled: handled([{ at: FROM + 1000, action: 'question' }]) };
  const text = buildDigest(state, { from: FROM, to: TO, paused: true, tokenDead: true });
  assert.doesNotMatch(text, /—/);
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
});

// --- отправка из цикла ---

const ME = { id: 'u-me', username: 'amir' };

function mockMM() {
  const mm = {
    me: async () => ME,
    teams: async () => [{ id: 't1' }],
    channelMembers: async () => [{ channel_id: 'c1', mention_count: 0 }],
    allMyChannels: async () => [],
    postsSince: async () => ({ posts: {} }),
    viewChannel: async () => {},
    usersByUsernames: async () => [],
    post: async () => {},
  };
  return mm;
}

const ctxWith = (mm, notify) => ({
  cfg: { mentions: { enabled: true, intervalSeconds: 300, allowed: [] }, projectDir: tmpdir(), projects: {} },
  mm: () => mm,
  jira: () => ({ issue: async () => ({}) }),
  notify,
});

const runCycles = async (root, now, cycles = 1) => {
  const digests = [];
  await cmdMentions(ctxWith(mockMM(), async (t) => { if (t.startsWith('Дайджест')) digests.push(t); }), [], {}, {
    stateRoot: root,
    log: () => {},
    sleepImpl: async () => {},
    cycles,
    now,
  });
  return digests;
};

test('дайджест уходит раз в сутки, а не каждый цикл, и переживает перезапуск', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });

    const first = await runCycles(root, () => TO, 2);
    assert.equal(first.length, 1, 'два цикла подряд дают один дайджест');
    assert.equal(loadState(root).digestAt, TO);

    // Перезапуск процесса: отметка на диске, повторного дайджеста нет.
    assert.deepEqual(await runCycles(root, () => TO + 1000, 2), []);

    // Сутки прошли — уходит следующий.
    assert.equal((await runCycles(root, () => TO + DAY + 1000, 1)).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('первый запуск с чистым состоянием дайджест не шлёт', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    assert.deepEqual(await runCycles(root, () => TO, 2), []);
    assert.equal(loadState(root).digestAt, TO);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('протухший токен: дайджест всё равно уходит и говорит про fsh mm login', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });
    // Текст про протухшую сессию пишет сам mattermost.js: берём ошибку от источника, а не копией.
    const err = await createMattermost({
      baseUrl: 'https://mm.example',
      token: 't',
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }),
    }).me().then(() => { throw new Error('ожидалась ошибка 401'); }, (e) => e);

    let clock = TO;
    const digests = [];
    await cmdMentions(ctxWith(mockMM(), async (t) => { if (t.startsWith('Дайджест')) digests.push(t); }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async () => { clock += DAY + 1000; },
      cycles: 2,
      now: () => clock,
      collect: async () => { throw err; },
    });

    assert.equal(digests.length, 2);
    assert.doesNotMatch(digests[0], /fsh mm login/);
    assert.match(digests[1], /fsh mm login/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('просьбы, ждущие снятия паузы, видно в дайджесте, а не «тихо»', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });
    pause(root, 'отпуск');
    const waitingPost = {
      id: 'p1', channel_id: 'c1', user_id: 'u-other', message: '@amir почини', create_at: 1000, root_id: '',
    };
    const mm = mockMM();
    mm.postsSince = async () => ({ posts: { p1: waitingPost } });
    mm.channelMembers = async () => [{ channel_id: 'c1', mention_count: 1 }];

    let clock = TO;
    const digests = [];
    await cmdMentions(ctxWith(mm, async (t) => { if (t.startsWith('Дайджест')) digests.push(t); }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async () => { clock += DAY + 1000; },
      cycles: 2,
      now: () => clock,
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
    });

    assert.equal(digests.length, 2);
    // Первый дайджест ушёл до разбора поста: ждущих ещё не считали, и врать про них нельзя.
    assert.match(digests[0].split('\n')[0], /на паузе, ждущие просьбы не посчитаны/);
    // Во втором просьба уже ждёт.
    assert.doesNotMatch(digests[1].split('\n')[0], /тихо/);
    assert.match(digests[1], /ждёт 1 просьба/);
    assert.equal(loadState(root).handled.p1, undefined, 'запаузенный пост не помечен разобранным');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('упавший Telegram не съедает сутки: отметка стоит, следующий цикл шлёт снова', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    const was = TO - DAY - 1000;
    saveState(root, { since: 500, handled: {}, digestAt: was });
    const sent = [];
    let down = true;
    await cmdMentions(ctxWith(mockMM(), async (t) => {
      if (down) throw new Error('Telegram недоступен');
      sent.push(t);
    }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async () => { down = false; },
      cycles: 2,
      now: () => TO,
    });

    assert.equal(sent.length, 1, 'после падения дайджест уходит следующим циклом');
    // Окно не уехало: повторная отправка накрыла те же сутки целиком.
    assert.match(sent[0], new RegExp(`${String(new Date(was).getDate()).padStart(2, '0')}\\.`));
    assert.equal(loadState(root).digestAt, TO);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('упавший Telegram: отметка не двигается, окно остаётся прежним', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    const was = TO - DAY - 1000;
    saveState(root, { since: 500, handled: {}, digestAt: was });
    await cmdMentions(ctxWith(mockMM(), async () => { throw new Error('Telegram недоступен'); }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async () => {},
      cycles: 1,
      now: () => TO,
    });
    assert.equal(loadState(root).digestAt, was);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('отметка из будущего (часы перевели назад) не затыкает дайджест', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO + DAY });
    assert.deepEqual(await runCycles(root, () => TO, 1), [], 'сразу дайджест не шлём');
    assert.equal(loadState(root).digestAt, TO, 'отметка подтянута к текущему времени');
    assert.equal((await runCycles(root, () => TO + DAY + 1000, 1)).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('поднятый стоп-файл попадает в отправленный дайджест', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'digest-cmd-'));
  try {
    saveState(root, { since: 500, handled: {}, digestAt: TO - DAY - 1000 });
    pause(root, 'отпуск');
    const [text] = await runCycles(root, () => TO, 1);
    assert.match(text, /fsh auto resume/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- задача 15: порченые записи и многострочные причины ---

test('порченая запись о пуше не даёт строку «!undefined undefined»', () => {
  const state = { handled: handled([
    { at: FROM + 1, action: 'urgent-fix', fix: { mr: {} } },
    { at: FROM + 2, action: 'urgent-fix', fix: { mr: { iid: 7, web_url: 'https://g/!7' } } },
  ]) };
  const text = buildDigest(state, { from: FROM, to: TO });
  assert.doesNotMatch(text, /undefined/);
  assert.match(text, /Запушено: !7 https:\/\/g\/!7$/m);
});

test('запись без единого годного MR не печатает пустую строку «Запушено»', () => {
  const state = { handled: handled([{ at: FROM + 1, action: 'urgent-fix', fix: { mr: { iid: 7 } } }]) };
  assert.doesNotMatch(buildDigest(state, { from: FROM, to: TO }), /Запушено/);
});

test('два фикса в одну MR за сутки: ссылка одна', () => {
  const mr = { iid: 7, web_url: 'https://g/!7' };
  const state = { handled: handled([
    { at: FROM + 1, action: 'urgent-fix', fix: { mr } },
    { at: FROM + 2, action: 'urgent-fix', fix: { mr } },
  ]) };
  assert.match(buildDigest(state, { from: FROM, to: TO }), /Запушено: !7 https:\/\/g\/!7$/m);
});

test('многострочная причина пропуска кросс-ревью схлопывается в одну строку', () => {
  const state = { handled: handled([
    { at: FROM + 1, action: 'urgent-fix', fix: { crossReviewSkipped: 'claude упал:\nstack 1\n  stack 2' } },
  ]) };
  const text = buildDigest(state, { from: FROM, to: TO });
  const line = text.split('\n').find((l) => l.startsWith('Кросс-ревью'));
  assert.equal(line, 'Кросс-ревью не прогнано: 1 (claude упал: stack 1 stack 2).');
});

// --- ревью задачи 15: дедуп и пустые причины ---

test('дайджест: одинаковый iid в разных репозиториях не схлопывается', () => {
  const from = 1_000_000;
  const to = from + 10_000;
  const at = from + 1;
  const text = buildDigest({
    handled: {
      a: { at, action: 'urgent-fix', fix: { mr: { iid: 7, web_url: 'https://g.invalid/front/-/merge_requests/7' } } },
      b: { at, action: 'urgent-fix', fix: { mr: { iid: 7, web_url: 'https://g.invalid/api/-/merge_requests/7' } } },
    },
  }, { from, to });
  assert.match(text, /front\/-\/merge_requests\/7/);
  assert.match(text, /api\/-\/merge_requests\/7/);
});

test('дайджест: причина из пробелов или объекта не даёт пустых скобок', () => {
  const from = 1_000_000;
  const to = from + 10_000;
  const text = buildDigest({
    handled: {
      a: { at: from + 1, action: 'urgent-fix', fix: { crossReviewSkipped: '   ' } },
      b: { at: from + 2, action: 'urgent-fix', fix: { crossReviewSkipped: {} } },
    },
  }, { from, to });
  assert.match(text, /Кросс-ревью не прогнано: 2\./);
  assert.doesNotMatch(text, /\(\)|\(; \)|object Object/);
});
