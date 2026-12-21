import test from 'node:test';
import assert from 'node:assert/strict';
import { daemonSecretIssues } from '../src/watch.js';
import { autoReadiness } from '../src/commands/doctor.js';

const cfgAuto = {
  mattermost: { baseUrl: 'https://mm.example' },
  jira: { baseUrl: 'https://jira.example' },
  telegram: { chat_id: '1' },
  mentions: { allowed: ['oksana'], fallbackContact: '@emil.latypov', onVacationUntil: '2026-12-27' },
};

const envNamesOf = (issues) => issues.map((i) => i.envName).sort();

test('--auto: токен MM только в keychain — это проблема', () => {
  const issues = daemonSecretIssues(cfgAuto, { FS_HARNESS_TELEGRAM: 't' }, { auto: true });
  assert.deepEqual(envNamesOf(issues), ['FS_HARNESS_JIRA', 'FS_HARNESS_MATTERMOST', 'GITLAB_TOKEN']);
  // В каждой претензии — зачем ключ нужен, значение ключа нигде не всплывает.
  assert.ok(issues.every((i) => i.why && !String(JSON.stringify(i)).includes('t0ken')));
});

test('--auto: ключи в env — претензий нет', () => {
  const env = {
    FS_HARNESS_TELEGRAM: 't0ken', FS_HARNESS_MATTERMOST: 't0ken',
    JIRA_API_TOKEN: 't0ken', GITLAB_TOKEN: 't0ken',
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
  assert.deepEqual(envNamesOf(issues), ['GITLAB_TOKEN']);
});

const base = {
  cfg: cfgAuto,
  env: { FS_HARNESS_TELEGRAM: 't', FS_HARNESS_MATTERMOST: 't', FS_HARNESS_JIRA: 't', GITLAB_TOKEN: 't' },
  paused: false,
  pmsetOut: ' standby             1\n sleep                0\n hibernatemode        3\n',
  now: new Date('2026-12-21T10:00:00Z'),
};
const pick = (checks, name) => checks.find((c) => c.name === name);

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
  const checks = autoReadiness({
    ...base,
    cfg: { ...cfgAuto, mentions: { allowed: [], fallbackContact: '', onVacationUntil: '2026-12-20' } },
  });
  for (const name of ['авто: белый список', 'авто: контакт', 'авто: отпуск']) {
    assert.equal(pick(checks, name).ok, false, name);
    assert.equal(pick(checks, name).critical, false, name);
  }
  assert.match(pick(checks, 'авто: отпуск').detail, /2026-12-20/);
});

test('последний день отпуска ещё не просрочен', () => {
  const checks = autoReadiness({ ...base, cfg: { ...cfgAuto, mentions: { ...cfgAuto.mentions, onVacationUntil: '2026-12-21' } } });
  assert.equal(pick(checks, 'авто: отпуск').ok, true);
});

test('секреты: конфиги проектов проверяются вместе с общим', () => {
  const checks = autoReadiness({
    ...base,
    cfg: { ...cfgAuto, jira: {} },
    env: { FS_HARNESS_TELEGRAM: 't', GITLAB_TOKEN: 't', FS_HARNESS_MATTERMOST: 't' },
    projectCfgs: [{ jira: { baseUrl: 'https://jira.example' } }],
  });
  const c = pick(checks, 'авто: секреты');
  assert.equal(c.ok, false);
  assert.equal(c.critical, true);
  assert.match(c.detail, /FS_HARNESS_JIRA/);
});
