import test from 'node:test';
import assert from 'node:assert/strict';
import { daemonSecretIssues } from '../src/watch.js';
import { autoReadiness, mattermostCheck } from '../src/commands/doctor.js';

const cfgAuto = {
  mattermost: { baseUrl: 'https://mm.example' },
  jira: { baseUrl: 'https://jira.example' },
  telegram: { chat_id: '1' },
  mentions: { allowed: ['oksana'], fallbackContact: '@emil.latypov', onVacationUntil: '2026-12-27' },
};

const envNamesOf = (issues) => issues.map((i) => i.envName).sort();

test('--auto: токен MM только в keychain — это проблема', () => {
  const issues = daemonSecretIssues(cfgAuto, { FS_HARNESS_TELEGRAM: 't' }, { auto: true });
  assert.deepEqual(envNamesOf(issues), ['FS_HARNESS_JIRA', 'FS_HARNESS_MATTERMOST']);
  // В каждой претензии — зачем ключ нужен, значение ключа нигде не всплывает.
  assert.ok(issues.every((i) => i.why && !String(JSON.stringify(i)).includes('t0ken')));
});

test('--auto: ключи в env — претензий нет', () => {
  const env = {
    FS_HARNESS_TELEGRAM: 't0ken', FS_HARNESS_MATTERMOST: 't0ken',
    JIRA_API_TOKEN: 't0ken',
  };
  assert.deepEqual(daemonSecretIssues(cfgAuto, env, { auto: true }), []);
});

test('без --auto проверка прежняя (только telegram)', () => {
  assert.deepEqual(envNamesOf(daemonSecretIssues(cfgAuto, {})), ['FS_HARNESS_TELEGRAM']);
  // Третий аргумент по умолчанию пуст: старые вызовы ведут себя как раньше.
  assert.deepEqual(daemonSecretIssues(cfgAuto, {}, {}), daemonSecretIssues(cfgAuto, {}));
});

test('--auto: Mattermost и Jira не настроены — из env их никто не требует', () => {
  const issues = daemonSecretIssues({ telegram: { bot_token: 'x' } }, {}, { auto: true });
  assert.deepEqual(envNamesOf(issues), []);
});

test('--auto: GITLAB_TOKEN не требуется — токен glab лежит в файле конфига, не в keychain', () => {
  const issues = daemonSecretIssues(cfgAuto, { FS_HARNESS_TELEGRAM: 't', FS_HARNESS_MATTERMOST: 't', FS_HARNESS_JIRA: 't' }, { auto: true });
  assert.deepEqual(issues, []);
});

const base = {
  cfg: cfgAuto,
  env: { FS_HARNESS_TELEGRAM: 't', FS_HARNESS_MATTERMOST: 't', FS_HARNESS_JIRA: 't' },
  paused: false,
  pmsetOut: ' standby             1\n sleep                0\n hibernatemode        3\n',
  now: new Date('2026-12-21T10:00:00Z'),
};
const pick = (checks, name) => checks.find((c) => c.name === name);
// Дата считается местной, поэтому ожидания в тестах тоже местные и привязаны к base.now.
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shiftDays = (d, n) => new Date(d.getTime() + n * 24 * 3600 * 1000);

test('готовность к отъезду: всё настроено — ни одной претензии', () => {
  const checks = autoReadiness(base);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  assert.ok(checks.every((c) => !JSON.stringify(c).includes('t0ken')));
});

test('сон машины: ненулевой sleep — предупреждение, не критика', () => {
  const c = pick(autoReadiness({ ...base, pmsetOut: ' sleep                10\n' }), 'авто: сон');
  assert.equal(c.ok, false);
  assert.equal(c.critical, false);
  assert.match(c.detail, /10/);
});

test('сон машины: нет pmset — пункт «не проверено», а не падение', () => {
  const c = pick(autoReadiness({ ...base, pmsetOut: null }), 'авто: сон');
  assert.equal(c.ok, false);
  assert.equal(c.critical, false);
  assert.match(c.detail, /не проверено/);
});

test('поднятый стоп-файл — критическая претензия', () => {
  const c = pick(autoReadiness({ ...base, paused: true }), 'авто: пауза');
  assert.equal(c.ok, false);
  assert.equal(c.critical, true);
  assert.match(c.detail, /fsh auto resume/);
});

test('пустой белый список, нет контакта, просроченный отпуск — три предупреждения', () => {
  const yesterday = localDay(shiftDays(base.now, -1));
  const checks = autoReadiness({
    ...base,
    cfg: { ...cfgAuto, mentions: { allowed: [], fallbackContact: '', onVacationUntil: yesterday } },
  });
  for (const name of ['авто: белый список', 'авто: контакт', 'авто: отпуск']) {
    assert.equal(pick(checks, name).ok, false, name);
    assert.equal(pick(checks, name).critical, false, name);
  }
  assert.match(pick(checks, 'авто: отпуск').detail, new RegExp(yesterday));
});

test('последний день отпуска ещё не просрочен', () => {
  const today = localDay(base.now);
  const checks = autoReadiness({ ...base, cfg: { ...cfgAuto, mentions: { ...cfgAuto.mentions, onVacationUntil: today } } });
  assert.equal(pick(checks, 'авто: отпуск').ok, true, `onVacationUntil=${today}`);
});

test('секреты: конфиги проектов проверяются вместе с общим', () => {
  const checks = autoReadiness({
    ...base,
    cfg: { ...cfgAuto, jira: {} },
    env: { FS_HARNESS_TELEGRAM: 't', FS_HARNESS_MATTERMOST: 't' },
    projectCfgs: [{ jira: { baseUrl: 'https://jira.example' } }],
    // Ключа нет нигде: иначе проверка читала бы keychain настоящей машины и зависела от неё.
    readSecretImpl: () => null,
  });
  const c = pick(checks, 'авто: секреты');
  assert.equal(c.ok, false);
  assert.equal(c.critical, true);
  assert.match(c.detail, /jira/);
});

// --- раунд 2: находки ревьюера ---

test('сон: caffeinate уже держит сеанс — пункт зелёный', () => {
  const out = ' sleep                1 (sleep prevented by powerd, Google Chrome, caffeinate)\n';
  const c = pick(autoReadiness({ ...base, pmsetOut: out }), 'авто: сон');
  assert.equal(c.ok, true);
  assert.match(c.detail, /caffeinate/);
});

test('сон: держат только Chrome и powerd — предупреждение называет держателей', () => {
  const out = ' sleep                1 (sleep prevented by powerd, Google Chrome)\n';
  const c = pick(autoReadiness({ ...base, pmsetOut: out }), 'авто: сон');
  assert.equal(c.ok, false);
  assert.equal(c.critical, false);
  assert.match(c.detail, /Google Chrome/);
  assert.match(c.detail, /caffeinate -s/);
});

test('секреты: зелёный пункт перечисляет только то, что проверялось', () => {
  const checks = autoReadiness({
    ...base,
    cfg: { mattermost: { baseUrl: 'https://mm.example' }, telegram: { chat_id: '1' }, mentions: cfgAuto.mentions },
    env: { FS_HARNESS_TELEGRAM: 't', FS_HARNESS_MATTERMOST: 't' },
  });
  const c = pick(checks, 'авто: секреты');
  assert.equal(c.ok, true);
  assert.doesNotMatch(c.detail, /Jira/);
  assert.match(c.detail, /Mattermost/);
});

test('секреты: без mattermost.baseUrl пункт критически падает', () => {
  const c = pick(autoReadiness({ ...base, cfg: { ...cfgAuto, mattermost: {} } }), 'авто: секреты');
  assert.equal(c.ok, false);
  assert.equal(c.critical, true);
  assert.match(c.detail, /mattermost\.baseUrl/);
});

test('отпуск: дата не в формате YYYY-MM-DD — провал, а не «ещё не прошла»', () => {
  const checks = autoReadiness({ ...base, cfg: { ...cfgAuto, mentions: { ...cfgAuto.mentions, onVacationUntil: '27.12.2026' } } });
  const c = pick(checks, 'авто: отпуск');
  assert.equal(c.ok, false);
  assert.match(c.detail, /YYYY-MM-DD/);
});

test('отпуск: сегодня считается по местной дате, а не по UTC', () => {
  // 21 декабря 22:00 UTC — в Москве уже 22-е. Отпуск «до 21-го» просрочен, «до 22-го» нет.
  const now = new Date('2026-12-21T22:00:00Z');
  const vacation = (until) => pick(autoReadiness({ ...base, now, cfg: { ...cfgAuto, mentions: { ...cfgAuto.mentions, onVacationUntil: until } } }), 'авто: отпуск');
  assert.equal(vacation(localDay(now)).ok, true, `сегодня по месту: ${localDay(now)}`);
  assert.equal(vacation(localDay(shiftDays(now, -1))).ok, false, `вчера по месту: ${localDay(shiftDays(now, -1))}`);
});

test('пауза: нечитаемый стоп-файл не роняет отчёт, а становится пунктом с ошибкой', () => {
  const checks = autoReadiness({ ...base, pauseError: new Error('EACCES: permission denied') });
  const c = pick(checks, 'авто: пауза');
  assert.equal(c.ok, false);
  assert.equal(c.critical, true);
  assert.match(c.detail, /EACCES/);
  // Остальные пункты на месте: отчёт не оборвался.
  assert.equal(checks.length, autoReadiness(base).length);
});

test('--auto: протухший токен Mattermost — критическая претензия, без --auto прежняя', () => {
  const cfg = { mattermost: { baseUrl: 'https://mm.example', channels: { review: 'c1' } } };
  const dead = { cfg, token: 't', error: new Error('401') };
  assert.equal(mattermostCheck({ ...dead, auto: true }).critical, true);
  assert.equal(mattermostCheck({ ...dead, auto: true }).ok, false);
  assert.equal(mattermostCheck({ ...dead }).critical, false);
  assert.equal(mattermostCheck({ cfg, token: null, auto: true }).critical, true);
  assert.equal(mattermostCheck({ cfg, token: 't', me: { username: 'amir' }, auto: true }).ok, true);
});

test('отпуск: несуществующая дата — такой же провал, как мусор', () => {
  const vacation = (until) => pick(autoReadiness({ ...base, cfg: { ...cfgAuto, mentions: { ...cfgAuto.mentions, onVacationUntil: until } } }), 'авто: отпуск');
  for (const bad of ['2026-13-45', '2026-02-30', '2026-00-10']) {
    assert.equal(vacation(bad).ok, false, bad);
    assert.match(vacation(bad).detail, /YYYY-MM-DD/, bad);
  }
  // 2028 високосный: 29 февраля существует и провалом быть не должно.
  assert.equal(vacation('2028-02-29').ok, true);
});

// --- ключ в keychain больше не провал: up --auto раздаёт его детям ---

test('--auto: ключ не в env, но читается из keychain — не провал', () => {
  const checks = autoReadiness({ ...base, env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => 'есть' });
  const secrets = checks.find((c) => c.name === 'авто: секреты');
  assert.equal(secrets.ok, true);
  assert.match(secrets.detail, /из keychain, fsh up --auto раздаст их детям/);
  // Значение ключа в отчёт не попадает.
  assert.doesNotMatch(secrets.detail, /есть/);
});

test('--auto: ключа нет нигде — критичный провал с именем ключа, не значением', () => {
  const checks = autoReadiness({ ...base, env: { FS_HARNESS_TELEGRAM: 't' }, readSecretImpl: () => null });
  const secrets = checks.find((c) => c.name === 'авто: секреты');
  assert.equal(secrets.ok, false);
  assert.equal(secrets.critical, true);
  assert.match(secrets.detail, /ключей нет нигде: .*mattermost/);
  assert.match(secrets.detail, /jira/);
});

test('--auto: проект без проверок, новые задачи и скиллы владельца видно до отъезда', () => {
  const p = (activeProject, more = {}) => ({ ...cfgAuto, activeProject, checks: ['npm test'], ...more });
  const bad = autoReadiness({ ...base, projectCfgs: [p('front'), p('api', { checks: [] }), p('old', { checks: [], watch: { enabled: false } })], missingSkills: ['task-intake'] });
  assert.deepEqual([pick(bad, 'авто: проверки').ok, pick(bad, 'авто: проверки').critical], [false, false]);
  assert.match(pick(bad, 'авто: проверки').detail, /пуст у api —/);
  assert.match(pick(bad, 'авто: новые задачи').detail, /сам не беру/);
  assert.match(pick(bad, 'авто: скиллы').detail, /task-intake/);

  const good = autoReadiness({ ...base, projectCfgs: [p('front', { auto: { tasks: 'status = X' } })], missingSkills: [] });
  assert.deepEqual(good.filter((c) => !c.ok), []);
  assert.match(pick(good, 'авто: новые задачи').detail, /беру сам в front/);
});

test('дела лежат в beads: нет bd или он старый - критическая претензия с командой установки', () => {
  const bd = (bdOut) => pick(autoReadiness({ ...base, bdOut }), 'авто: beads');
  assert.equal(bd('bd version 1.4.0 (Homebrew)').ok, true);
  assert.equal(bd('bd version 2.0.1').ok, true);
  for (const out of [null, 'bd version 1.3.9 (abc)', 'bd version 0.60.0']) {
    const c = bd(out);
    assert.deepEqual([c.ok, c.critical], [false, true], String(out));
    assert.match(c.detail, /brew install beads/);
  }
  assert.match(bd('bd version 1.3.9 (abc)').detail, /1\.3\.9/);
});
