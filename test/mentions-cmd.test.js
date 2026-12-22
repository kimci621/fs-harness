import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMattermost } from '../src/mattermost.js';
import { cmdMentions } from '../src/commands/mentions.js';
import { loadState, saveState } from '../src/mentions.js';
import { pause, resume } from '../src/pause.js';
import { DEFAULTS, loadConfig } from '../src/config.js';

const ME = { id: 'u-me', username: 'amir' };

// Текст про протухшую сессию пишет сам mattermost.js: берём ошибку от источника, а не копией.
// Перепишут формулировку — тест упадёт вместе с распознаванием 401 в слушателе.
const tokenError = () => createMattermost({
  baseUrl: 'https://mm.example',
  token: 't',
  fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }),
}).me().then(() => { throw new Error('ожидалась ошибка 401'); }, (e) => e);

// Чистый state означал бы «читаем только то, что пришло после старта», и посты тестов
// оказались бы в прошлом: кладём since заведомо раньше них.
const tmp = (handled = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'mentions-cmd-'));
  saveState(root, { since: 500, handled });
  return root;
};

const post = (over = {}) => ({
  id: 'p1',
  channel_id: 'c1',
  user_id: 'u-other',
  message: 'эй @amir глянь',
  create_at: 1000,
  root_id: '',
  ...over,
});

// Mattermost целиком на заглушке: цикл ходит только этими методами.
function mockMM(posts, users = []) {
  const calls = { posted: [], reacted: [], viewed: [] };
  const mm = {
    me: async () => ME,
    teams: async () => [{ id: 't1' }],
    channelMembers: async () => [{ channel_id: 'c1', mention_count: 1 }],
    allMyChannels: async () => [{ id: 'c1', type: 'O' }],
    postsSince: async () => ({ posts: Object.fromEntries(posts.map((p) => [p.id, p])) }),
    viewChannel: async (id) => { calls.viewed.push(id); },
    usersByUsernames: async (names) => users.filter((u) => names.includes(u.username)),
    post: async (channelId, message, o = {}) => { calls.posted.push({ channelId, message, rootId: o.rootId }); },
    react: async (userId, postId, emoji) => { calls.reacted.push([postId, emoji]); },
  };
  return { mm, calls };
}

const mentionsCfg = (over = {}) => ({
  enabled: true,
  intervalSeconds: 300,
  allowed: [],
  maxFixesPerDay: 3,
  onVacationUntil: '2026-12-27',
  fallbackContact: '@emil.latypov',
  restartBackoffSeconds: [30, 60, 120, 300],
  ...over,
});

const ctxWith = (mm, over = {}) => ({
  cfg: { mentions: mentionsCfg(over.mentions), projectDir: over.projectDir || tmpdir(), projects: {} },
  mm: () => mm,
  jira: () => ({ issue: async () => ({ fields: { status: { statusCategory: { key: 'indeterminate' } } } }) }),
  notify: over.notify || (async () => {}),
});

test('один цикл: собрал, классифицировал, ответил и записал в handled', async () => {
  const root = tmp();
  try {
    const { mm, calls } = mockMM([post()]);
    const res = await cmdMentions(ctxWith(mm), [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'question', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      agent: async () => ({ response: 'Коротко: всё работает.' }),
      now: () => 5000,
    });

    assert.deepEqual([res.ok, res.cycles, res.handled], [true, 1, 1]);
    assert.deepEqual(calls.posted, [{ channelId: 'c1', message: 'Коротко: всё работает.', rootId: 'p1' }]);
    const state = loadState(root);
    assert.equal(state.since, 1000);
    assert.equal(state.handled.p1.action, 'question');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('второй цикл по тому же посту: ответ ровно один', async () => {
  const root = tmp();
  try {
    const { mm, calls } = mockMM([post()]);
    const deps = {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'question', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      agent: async () => ({ response: 'ответ' }),
      now: () => 5000,
    };
    await cmdMentions(ctxWith(mm), [], {}, deps);
    const second = await cmdMentions(ctxWith(mm), [], {}, deps);

    assert.equal(second.handled, 0);
    assert.equal(calls.posted.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('пустой allowed: деплой не делает никто, в тред уходит отказ', async () => {
  const root = tmp();
  try {
    const { mm, calls } = mockMM([post({ message: '@amir выкати FD-1 на dev2' })]);
    let deploys = 0;
    await cmdMentions(ctxWith(mm), [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'deploy', taskKey: 'FD-1', branch: null, slot: 2, backend: false, urgency: 'low' }),
      deploy: async () => { deploys++; return { mr: 1 }; },
      now: () => 5000,
    });

    assert.equal(deploys, 0);
    assert.equal(calls.posted.length, 1);
    assert.match(calls.posted[0].message, /отпуске до 27\.12/);
    assert.match(calls.posted[0].message, /@emil\.latypov/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('логин из allowed, которого нет в Mattermost: ошибка конфигурации, цикл не стартует', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post()], [{ username: 'oksana', id: 'u-oks' }]);
    await assert.rejects(
      () => cmdMentions(ctxWith(mm, { mentions: { allowed: ['oksana', 'ghost'] } }), [], {}, { stateRoot: root, log: () => {} }),
      /ghost/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('лимит фиксов за сутки: агент не стартует, в тред честный ответ, в Telegram алерт', async () => {
  const root = tmp();
  try {
    const NOW = Date.parse('2026-12-22T10:00:00Z');
    saveState(root, { since: 500, handled: { 'p-old': { at: NOW - 3600_000, action: 'urgent-fix' } } });
    const { mm, calls } = mockMM([post({ message: '@amir сломалась оплата, почини' })], [{ username: 'oksana', id: 'u-other' }]);
    const alerts = [];
    let fixes = 0;
    await cmdMentions(ctxWith(mm, { mentions: { allowed: ['oksana'], maxFixesPerDay: 1 }, notify: async (t) => { alerts.push(t); } }), [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
      runFix: async () => { fixes++; },
      now: () => NOW,
    });

    assert.equal(fixes, 0);
    assert.equal(calls.posted.length, 1);
    assert.match(calls.posted[0].message, /руками быстрее/);
    assert.equal(alerts.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('под лимитом: фикс стартует и считается в состоянии', async () => {
  const root = tmp();
  try {
    const NOW = Date.parse('2026-12-22T10:00:00Z');
    const { mm, calls } = mockMM([post({ message: '@amir сломалась оплата, почини' })], [{ username: 'oksana', id: 'u-other' }]);
    let fixes = 0;
    await cmdMentions(ctxWith(mm, { mentions: { allowed: ['oksana'], maxFixesPerDay: 1 } }), [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
      runFix: async () => { fixes++; },
      now: () => NOW,
    });

    assert.equal(fixes, 1);
    assert.match(calls.posted[0].message, /Взял/);
    assert.equal(loadState(root).handled.p1.action, 'urgent-fix');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('итог фикса ложится в состояние: MR и причина пропуска кросс-ревью', async () => {
  const root = tmp();
  try {
    const NOW = Date.parse('2026-12-22T10:00:00Z');
    const { mm } = mockMM([post({ message: '@amir сломалась оплата, почини' })], [{ username: 'oksana', id: 'u-other' }]);
    await cmdMentions(ctxWith(mm, { mentions: { allowed: ['oksana'], maxFixesPerDay: 1 } }), [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
      runFix: async () => ({
        ok: true,
        mr: { iid: 42, title: 'срочная правка', web_url: 'https://gl/mr/42' },
        cross_review: { ran: false, skipped: 'таймаут 20 минут' },
      }),
      now: () => NOW,
    });

    const entry = loadState(root).handled.p1;
    assert.equal(entry.action, 'urgent-fix');
    assert.deepEqual(entry.fix, { mr: { iid: 42, title: 'срочная правка', web_url: 'https://gl/mr/42' }, crossReviewSkipped: 'таймаут 20 минут' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('сбой стоп-файла не глушится: цикл падает, посты не разбираются', async () => {
  const root = tmp();
  try {
    const { mm, calls } = mockMM([post()]);
    await assert.rejects(
      () => cmdMentions(ctxWith(mm), [], {}, {
        stateRoot: root,
        log: () => {},
        isPausedImpl: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
        classify: async () => ({ kind: 'question', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      }),
      /EACCES/,
    );
    assert.equal(calls.posted.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('протухший токен: слушатель не падает, алерт в Telegram и пауза', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post()]);
    const err401 = await tokenError();
    mm.teams = async () => { throw err401; };
    const alerts = [];
    const slept = [];
    const res = await cmdMentions(ctxWith(mm, { notify: async (t) => { alerts.push(t); } }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async (ms) => { slept.push(ms); },
      now: () => 5000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.handled, 0);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /fsh mm login/);
    assert.deepEqual(slept, [15 * 60 * 1000]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('не больше limit постов за цикл: агента не дёргают бесконечно', async () => {
  const root = tmp();
  try {
    const posts = Array.from({ length: 5 }, (_, i) => post({ id: `p${i}`, create_at: 1000 + i }));
    const { mm, calls } = mockMM(posts);
    const res = await cmdMentions(ctxWith(mm), [], {}, {
      stateRoot: root,
      log: () => {},
      limit: 2,
      classify: async () => ({ kind: 'fyi', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      now: () => 5000,
    });

    assert.equal(res.handled, 2);
    assert.equal(calls.reacted.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('дефолты конфига совпадают со спекой', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'config.json');
    writeFileSync(file, JSON.stringify({ version: 2, projects: {} }));
    const cfg = loadConfig({}, { file });
    assert.deepEqual(cfg.mentions, {
      enabled: false,
      intervalSeconds: 300,
      allowed: [
        'oksana', 'kirill.dmitriev', 'amkopyt', 'evgeniyzherelevich', 'emil.latypov',
        'anatoliy_konev', 'nata_lio', 'valeriya.lisitskaya', 'viktor.grishchenko',
      ],
      maxFixesPerDay: 10,
      fixAgent: 'opus-high',
      onVacationUntil: '2026-12-27',
      fallbackContact: '@emil.latypov',
      restartBackoffSeconds: [30, 60, 120, 300],
    });
    assert.deepEqual(cfg.mentions, DEFAULTS.mentions);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('раздел mentions переопределяется на проект', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'config.json');
    writeFileSync(file, JSON.stringify({
      version: 2,
      activeProject: 'app',
      mentions: { intervalSeconds: 60 },
      projects: { app: { repo: 'g/app', host: 'h', dir: '~/app', mentions: { maxFixesPerDay: 1 } } },
    }));
    const cfg = loadConfig({}, { file });
    assert.deepEqual([cfg.mentions.intervalSeconds, cfg.mentions.maxFixesPerDay, cfg.mentions.enabled], [60, 1, false]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('постов больше потолка: остаток не теряется, второй цикл добирает его', async () => {
  const root = tmp();
  try {
    const posts = Array.from({ length: 15 }, (_, i) => post({ id: `p${i}`, create_at: 1000 + i }));
    const { mm, calls } = mockMM(posts);
    const deps = {
      stateRoot: root,
      log: () => {},
      limit: 10,
      classify: async () => ({ kind: 'fyi', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      now: () => 5000,
    };
    const first = await cmdMentions(ctxWith(mm), [], {}, deps);
    const second = await cmdMentions(ctxWith(mm), [], {}, deps);

    assert.deepEqual([first.handled, second.handled], [10, 5]);
    assert.deepEqual(calls.reacted.map(([id]) => id), posts.map((p) => p.id));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('стоп-файл: просьба не помечается обработанной и выполняется после resume', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post({ message: '@amir выкати FD-1 на dev2' })], [{ username: 'oksana', id: 'u-other' }]);
    let deploys = 0;
    const deps = {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'deploy', taskKey: null, branch: 'feature/FD-1', slot: 2, backend: false, urgency: 'low' }),
      deploy: async () => { deploys++; return { mr: 7, deploy: { web_url: 'https://dev2' } }; },
      now: () => 5000,
    };
    const ctx = ctxWith(mm, { mentions: { allowed: ['oksana'] } });

    pause(root);
    const paused = await cmdMentions(ctx, [], {}, deps);
    assert.deepEqual([paused.handled, deploys], [0, 0]);
    assert.equal(loadState(root).handled.p1, undefined);

    resume(root);
    const after = await cmdMentions(ctx, [], {}, deps);
    assert.deepEqual([after.handled, deploys], [1, 1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('пост не обработан: ответ в тред с контактом и алерт в Telegram', async () => {
  const root = tmp();
  try {
    const { mm, calls } = mockMM([post({ message: '@amir сломалась оплата, почини' })], [{ username: 'oksana', id: 'u-other' }]);
    const alerts = [];
    await cmdMentions(ctxWith(mm, { mentions: { allowed: ['oksana'] }, notify: async (t) => { alerts.push(t); } }), [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
      now: () => 5000,
    });

    // runFix не передан: срочный фикс не подключён — человеку всё равно отвечаем.
    assert.equal(calls.posted.length, 1);
    assert.match(calls.posted[0].message, /@emil\.latypov/);
    assert.equal(calls.posted[0].rootId, 'p1');
    assert.equal(alerts.length, 1);
    assert.equal(loadState(root).handled.p1.action, 'failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('упавший срочный фикс не возвращает слот суток', async () => {
  const root = tmp();
  try {
    const NOW = Date.parse('2026-12-22T10:00:00Z');
    const { mm, calls } = mockMM([post({ message: '@amir почини' })], [{ username: 'oksana', id: 'u-other' }]);
    const ctx = ctxWith(mm, { mentions: { allowed: ['oksana'], maxFixesPerDay: 1 } });
    const deps = {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
      runFix: async () => { throw new Error('ветка создана, агент упал'); },
      now: () => NOW,
    };
    await cmdMentions(ctx, [], {}, deps);
    assert.equal(loadState(root).handled.p1.action, 'urgent-fix');

    const { mm: mm2, calls: calls2 } = mockMM([post({ id: 'p2', create_at: 2000, message: '@amir ещё почини' })], [{ username: 'oksana', id: 'u-other' }]);
    await cmdMentions(ctxWith(mm2, { mentions: { allowed: ['oksana'], maxFixesPerDay: 1 } }), [], {}, deps);
    assert.match(calls2.posted.at(-1).message, /руками быстрее/);
    assert.equal(calls.posted.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('счётчик канала гасится, только когда окно разобрано целиком', async () => {
  const root = tmp();
  try {
    const posts = [post({ id: 'p1', create_at: 1000 }), post({ id: 'p2', create_at: 1100 })];
    const deps = {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'fyi', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      now: () => 5000,
    };

    const cut = mockMM(posts);
    await cmdMentions(ctxWith(cut.mm), [], {}, { ...deps, limit: 1 });
    // хвост окна не разобран: гасить счётчик нельзя, иначе канал выпадет из опроса вместе с ним
    assert.deepEqual(cut.calls.viewed, []);

    const whole = mockMM(posts);
    await cmdMentions(ctxWith(whole.mm), [], {}, { ...deps, stateRoot: tmp(), limit: 10 });
    assert.deepEqual(whole.calls.viewed, ['c1']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('пост, пропущенный по паузе, не хоронит since: после resume разбираются оба', async () => {
  const root = tmp();
  try {
    const { mm, calls } = mockMM(
      [
        post({ id: 'p1', create_at: 1000, message: '@amir выкати FD-1 на dev2' }),
        post({ id: 'p2', create_at: 1100, message: '@amir а как это работает?' }),
      ],
      [{ username: 'oksana', id: 'u-other' }],
    );
    let deploys = 0;
    const deps = {
      stateRoot: root,
      log: () => {},
      classify: async (text) => (text.includes('выкати')
        ? { kind: 'deploy', taskKey: null, branch: 'feature/FD-1', slot: 2, backend: false, urgency: 'low' }
        : { kind: 'question', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      agent: async () => ({ response: 'работает так' }),
      deploy: async () => { deploys++; return { mr: 7, deploy: { web_url: 'https://dev2' } }; },
      now: () => 5000,
    };
    const ctx = ctxWith(mm, { mentions: { allowed: ['oksana'] } });

    pause(root);
    await cmdMentions(ctx, [], {}, { ...deps, cycles: 2, sleepImpl: async () => {} });

    // вопрос разобран, просьба на деплой — нет, и since не ушёл за неё
    assert.equal(deploys, 0);
    const state = loadState(root);
    assert.equal(state.since, 500);
    assert.equal(state.handled.p1, undefined);
    assert.equal(state.handled.p2.action, 'question');
    // про паузу говорим один раз на пост, а не каждый цикл
    assert.equal(calls.posted.filter((c) => /на паузе/.test(c.message)).length, 1);

    resume(root);
    await cmdMentions(ctx, [], {}, deps);
    assert.equal(deploys, 1);
    // since дошёл до разобранной просьбы; более свежий вопрос второй раз не отвечается — он в handled
    assert.equal(loadState(root).since, 1000);
    assert.equal(calls.posted.filter((c) => c.message === 'работает так').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('упавший ответ и упавший Telegram не роняют слушатель', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post({ message: '@amir почини' })], [{ username: 'oksana', id: 'u-other' }]);
    mm.post = async () => { throw new Error('Mattermost 500'); };
    const ctx = ctxWith(mm, {
      mentions: { allowed: ['oksana'] },
      notify: async () => { throw new Error('Telegram недоступен'); },
    });

    const res = await cmdMentions(ctx, [], {}, {
      stateRoot: root,
      log: () => {},
      classify: async () => ({ kind: 'urgent-fix', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'high' }),
      runFix: async () => { throw new Error('агент упал'); },
      now: () => 5000,
    });

    assert.deepEqual([res.ok, res.handled], [true, 1]);
    assert.equal(loadState(root).handled.p1.action, 'urgent-fix');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('водораздел живёт один цикл: после resume since догоняет разобранную просьбу', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post({ message: '@amir выкати FD-1 на dev2' })], [{ username: 'oksana', id: 'u-other' }]);
    let deploys = 0;
    pause(root);
    await cmdMentions(ctxWith(mm, { mentions: { allowed: ['oksana'] } }), [], {}, {
      stateRoot: root,
      log: () => {},
      cycles: 3,
      // пауза снимается между циклами, процесс при этом не перезапускается
      sleepImpl: async () => { resume(root); },
      classify: async () => ({ kind: 'deploy', taskKey: null, branch: 'feature/FD-1', slot: 2, backend: false, urgency: 'low' }),
      deploy: async () => { deploys++; return { mr: 7, deploy: { web_url: 'https://dev2' } }; },
      now: () => 5000,
    });

    assert.equal(deploys, 1);
    assert.equal(loadState(root).since, 1000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('токен протух на гашении счётчика: пауза и алерт, а не смерть слушателя', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post()]);
    const err401 = await tokenError();
    mm.viewChannel = async () => { throw err401; };
    const alerts = [];
    const slept = [];
    const res = await cmdMentions(ctxWith(mm, { notify: async (t) => { alerts.push(t); } }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async (ms) => { slept.push(ms); },
      classify: async () => ({ kind: 'fyi', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' }),
      now: () => 5000,
    });

    assert.equal(res.ok, true);
    assert.match(alerts[0], /fsh mm login/);
    assert.deepEqual(slept, [15 * 60 * 1000]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('упавший Telegram на протухшем токене не роняет цикл', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([post()]);
    const err401 = await tokenError();
    mm.teams = async () => { throw err401; };
    const res = await cmdMentions(ctxWith(mm, { notify: async () => { throw new Error('Telegram недоступен'); } }), [], {}, {
      stateRoot: root,
      log: () => {},
      sleepImpl: async () => {},
      now: () => 5000,
    });

    assert.deepEqual([res.ok, res.handled], [true, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- задача 15: mentions.enabled ---

test('mentions.enabled: false — слушатель не стартует и в чат не ходит', async () => {
  const { mm, calls } = mockMM([]);
  const ctx = ctxWith(mm, { mentions: { enabled: false } });
  await assert.rejects(
    () => cmdMentions(ctx, [], {}, { stateRoot: tmp(), log: () => {}, env: {} }),
    (err) => err.code === 'config_invalid' && /mentions\.enabled/.test(err.message),
  );
  assert.equal(calls.viewed.length, 0);
});

test('mentions.enabled: false, но процесс поднят из up --auto — слушатель работает', async () => {
  const root = tmp();
  try {
    const { mm } = mockMM([]);
    const ctx = ctxWith(mm, { mentions: { enabled: false } });
    const res = await cmdMentions(ctx, [], {}, { stateRoot: root, log: () => {}, env: { FS_HARNESS_AUTO: '1' } });
    assert.equal(res.handled, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mentions.enabled: false — выключатель срабатывает раньше похода в keychain', async () => {
  const ctx = {
    cfg: { mentions: { enabled: false }, projectDir: '/tmp' },
    mm: () => { throw new Error('Нет ключа mattermost'); },
  };
  await assert.rejects(
    () => cmdMentions(ctx, [], {}, { stateRoot: tmp(), log: () => {}, env: {} }),
    (err) => err.code === 'config_invalid' && /mentions\.enabled/.test(err.message),
  );
});
