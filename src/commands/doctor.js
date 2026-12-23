import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createGlab } from '../glab.js';
import { createJira } from '../jira.js';
import { createGrowthBook } from '../growthbook.js';
import { createMattermost } from '../mattermost.js';
import { loadConfig, CONFIG_PATH, expandHome } from '../config.js';
import { readSecret, addCommand } from '../secrets.js';
import { daemonSecretIssues, daemonSecretsNeeded } from '../watch.js';
import { isPaused } from '../pause.js';
import { bdProblem, bdVersion } from '../beads.js';
import { cmdInit } from './init.js';

// fsh doctor — самодиагностика окружения: программы, конфиг, API, git, судья.
// Критично то, без чего fsh не работает вообще. Опциональное пишет, что из-за него недоступно.
// asObject — вернуть {ok, checks} без печати (MCP-режим).
export async function cmdDoctor({ repo, host, projectDir, json, asObject, commands, daemon, auto } = {}) {
  const checks = [];
  const add = (name, ok, detail, critical = false) => checks.push({ name, ok: Boolean(ok), critical, detail: detail ?? (ok ? 'ok' : '') });

  add('node', /^v(2[0-9]|[3-9]\d)\./.test(process.version), process.version, true);

  const gitVersion = tryExec('git', ['--version']);
  add('git', Boolean(gitVersion), gitVersion || 'не найден в PATH', true);
  // merge-tree --write-tree появился в git 2.38; на нём держится поиск конфликтов.
  add('git merge-tree', hasMergeTree(gitVersion), hasMergeTree(gitVersion) ? '--write-tree доступен' : 'нужен git >= 2.38: без --write-tree conflict не найдёт файлы', true);

  const glabVersion = tryExec('glab', ['--version']);
  add('glab', Boolean(glabVersion), glabVersion?.split('\n')[0] || 'не найден в PATH. Установка: brew install glab', true);

  add('claude', Boolean(tryExec('which', ['claude'])), tryExec('which', ['claude']) || 'не найден в PATH: без него не работают ни агент, ни судья', true);
  // opencode опционален: без него мастер (fsh ask, клавиша A) берёт профиль cc.
  const opencode = tryExec('which', ['opencode']);
  add('opencode', Boolean(opencode), opencode || 'не найден — мастер fsh будет работать на профиле cc');

  let cfg = null;
  try {
    cfg = loadConfig();
    add('config', true, CONFIG_PATH);
  } catch (err) {
    add('config', false, err.message, true);
  }

  const targetRepo = repo || cfg?.repo;
  const targetHost = host || cfg?.host;
  if (glabVersion && targetHost) {
    // Именно --hostname: без него glab валится из-за любого другого незалогиненного инстанса.
    const auth = tryExec('glab', ['auth', 'status', '--hostname', targetHost]) !== null;
    add('glab auth', auth, auth ? `${targetHost}: авторизован` : `${targetHost}: нет токена — glab auth login --hostname ${targetHost}`, true);
  }
  if (targetRepo && targetHost) {
    try {
      const g = createGlab(undefined, { host: targetHost, sleepMs: 100 });
      const project = await g.api(targetRepo, '', { retries: 1 });
      add('api', true, `${targetHost} · проект "${targetRepo}" #${project?.id ?? '?'} доступен`, true);
    } catch (err) {
      add('api', false, `${targetHost} · "${targetRepo}": ${err.message}`, true);
    }
  } else {
    add('api', false, 'нет repo/host в конфиге — запусти fsh config init', true);
  }

  const dir = expandHome(projectDir || cfg?.projectDir || '~');
  add('projectDir', existsSync(path.join(dir, '.git')), `${dir}${existsSync(path.join(dir, '.git')) ? '' : ' — нет .git (conflict не заработает)'}`);

  if (cfg?.backend) {
    const bDir = expandHome(cfg.backend.dir || '');
    const bGit = existsSync(path.join(bDir, '.git'));
    add('бэкенд', bGit, `${cfg.backend.name} → ${bDir}${bGit ? '' : ' — нет .git или каталог не существует'}`);
  }

  // Профили агентов: смотрим только те, которым нужен ключ на диске — остальные идут по подписке.
  for (const [name, a] of Object.entries(cfg?.agents ?? {})) {
    if (!a?.keyFile) continue;
    const file = expandHome(a.keyFile);
    add(`агент ${name}`, existsSync(file), existsSync(file) ? file : `нет ключа в ${file} — профиль недоступен`);
  }

  // Скилл в проекте проверяем, только если он уже поставлен: молчаливое требование
  // ставить его в каждый проект — не наше дело.
  if (commands && existsSync(path.join(dir, '.claude', 'skills', 'fsh', 'SKILL.md'))) {
    const { state } = cmdInit(commands, { cfg }, { projectDir: dir, check: true, asObject: true });
    add('скилл fsh', state === 'current', state === 'current' ? `${dir}/.claude/skills/fsh` : 'устарел (реестр изменился) — обнови: fsh init');
  }

  // Jira опциональна: пока не настроена, молчим — про неё спросит только analyze.
  if (cfg?.jira?.baseUrl) {
    const token = readSecret('jira', { required: false });
    if (!token) {
      add('jira', false, `токена нет. Заведи: ${addCommand('jira')}`);
    } else {
      try {
        const me = await createJira({ ...cfg.jira, token }).myself();
        add('jira', true, `${cfg.jira.baseUrl} · ${me?.displayName ?? me?.accountId ?? 'ok'}`);
      } catch (err) {
        add('jira', false, `${cfg.jira.baseUrl}: ${err.message}`);
      }
    }
  }

  // GrowthBook тоже опционален: не настроен — молчим, про него спросит только growthbook.
  if (cfg?.growthbook?.baseUrl) {
    const token = readSecret('growthbook', { required: false });
    if (!token) {
      add('growthbook', false, 'ключа нет. Положи secret_… в ~/.growthbook_apikey');
    } else {
      try {
        const { total } = await createGrowthBook({ ...cfg.growthbook, token }).features({ limit: 1 });
        add('growthbook', true, `${cfg.growthbook.baseUrl} · флагов ${total}`);
      } catch (err) {
        add('growthbook', false, `${cfg.growthbook.baseUrl}: ${err.message}`);
      }
    }
  }

  // Telegram проверяется по наличию токена и chat_id.
  const tg = cfg?.telegram;
  const hasToken = tg?.bot_token || readSecret('telegram', { required: false });
  const hasChatId = tg?.chat_id || process.env.TELEGRAM_CHAT_ID;
  if (hasToken || hasChatId || tg?.approvals || (tg?.allowed_user_ids ?? []).length) {
    const ok = Boolean(hasToken && hasChatId);
    let msg = 'настроен (токен и chat_id заданы)';
    if (!hasToken) msg = `есть chat_id, но нет токена бота. Заведи: ${addCommand('telegram')}`;
    else if (!hasChatId) msg = 'есть токен, но не задан chat_id в конфиге (telegram.chat_id)';
    add('telegram', ok, msg);
  }

  // Кнопки аппрува бесполезны без allowlist: ран встанет в pending_approval, а нажать никто не сможет.
  if (tg?.approvals || (tg?.allowed_user_ids ?? []).length) {
    const allowed = (tg?.allowed_user_ids ?? []).filter((x) => x !== null && x !== undefined && x !== '');
    add('telegram bot', allowed.length > 0,
      allowed.length
        ? `allowlist: ${allowed.join(', ')} · approvals: ${tg?.approvals ? 'вкл' : 'выкл'}`
        : 'telegram.allowed_user_ids пуст — fsh bot не стартует, кнопки нажать нечем. Узнай id у @userinfobot',
      Boolean(tg?.approvals));
  }

  // Mattermost опционален: не настроен — молчим. Токен сессионный и протухает при разлогине,
  // поэтому дёргаем /users/me, а не ограничиваемся его наличием.
  if (cfg?.mattermost?.baseUrl) {
    const token = readSecret('mattermost', { required: false });
    let me = null;
    let error = null;
    if (token) {
      try {
        me = await createMattermost({ ...cfg.mattermost, token, sleepMs: 100 }).me();
      } catch (err) {
        error = err;
      }
    }
    checks.push(mattermostCheck({ cfg, token, me, error, auto }));
  }

  // Судью проверяем только по профилям, реально назначенным ролям: про остальные молчим.
  for (const name of [...new Set(Object.values(cfg?.judge?.roles ?? {}).flat())]) {
    const p = cfg?.judge?.profiles?.[name];
    if (!p) {
      add(`судья ${name}`, false, 'роль ссылается на профиль, которого нет в judge.profiles', true);
      continue;
    }
    if (p.secret) {
      const has = readSecret(p.secret, { required: false });
      add(`ключ ${p.secret}`, Boolean(has), has ? `есть, профиль ${name}` : `нет. Заведи: ${addCommand(p.secret)}`);
    } else if (p.provider === 'openai') {
      const up = await reachable(p.baseUrl);
      add(`судья ${name}`, up, up ? p.baseUrl : `${p.baseUrl} не отвечает — роли с этим профилем уедут на следующий в списке`);
    }
  }

  // --daemon: отдельный блок про фоновый режим. Ключ из keychain на залоченном экране
  // не достать, поэтому демону нужны те же секреты в env.
  if (daemon && cfg) {
    const names = Object.keys(cfg.projects ?? {});
    const watched = names.filter((name) => loadConfig(process.env, { project: name }).watch?.enabled !== false);
    add('демон: проекты', watched.length > 0, watched.length ? `опрашиваются: ${watched.join(', ')}` : 'ни одного проекта с watch.enabled — демону нечего делать', true);

    const issues = [];
    for (const name of names) {
      for (const i of daemonSecretIssues(loadConfig(process.env, { project: name }), process.env)) {
        if (!issues.some((x) => x.envName === i.envName)) issues.push(i);
      }
    }
    add('демон: секреты', issues.length === 0, issues.length ? `нет в env: ${issues.map((i) => `${i.envName} (${i.why})`).join(', ')}` : 'всё нужное читается из env', true);
  }

  // --auto: проверка перед отъездом. Всё, из-за чего автономный режим молча встанет,
  // пока хозяина нет: секреты мимо keychain, сон машины, поднятая пауза, настройки упоминаний.
  if (auto && cfg) {
    const projectCfgs = Object.keys(cfg.projects ?? {}).map((name) => loadConfig(process.env, { project: name }));
    for (const c of autoReadiness({
      cfg,
      projectCfgs,
      env: process.env,
      ...readPause(),
      pmsetOut: tryExec('pmset', ['-g']),
      bdOut: readBdVersion(),
      missingSkills: ['my-mr-review', 'task-intake'].filter((n) => !existsSync(path.join(homedir(), '.claude', 'skills', n, 'SKILL.md'))),
    })) checks.push(c);
  }

  const ok = checks.every((c) => !c.critical || c.ok);
  if (asObject) return { ok, checks };

  if (json) {
    console.log(JSON.stringify({ ok, checks }, null, 2));
    return ok ? 0 : 1;
  }

  const width = Math.max(...checks.map((c) => c.name.length));
  for (const c of checks) {
    console.log(`${c.ok ? '✅' : c.critical ? '❌' : '⚠️ '} ${c.name.padEnd(width)}  ${c.detail}`);
  }
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.log(`\n${failed.filter((c) => c.critical).length} критических, ${failed.filter((c) => !c.critical).length} предупреждений.`);
  } else {
    console.log('\nВсё в порядке, fsh готов к работе.');
  }
  return ok ? 0 : 1;
}

// Проверка Mattermost отдельной функцией: живой ответ /users/me приходит аргументом,
// поэтому её легко проверить тестом. В --auto она критична: без чата слушатель упоминаний,
// ради которого режим и существует, не работает вовсе.
export function mattermostCheck({ cfg = {}, token = null, me = null, error = null, auto = false } = {}) {
  const critical = Boolean(auto);
  const baseUrl = cfg.mattermost?.baseUrl ?? '';
  const channels = Object.keys(cfg.mattermost?.channels ?? {});
  if (!token) return { name: 'mattermost', ok: false, critical, detail: 'токена нет — получи: fsh mm login <логин>' };
  if (error) return { name: 'mattermost', ok: false, critical, detail: `${baseUrl}: ${error.message}` };
  return { name: 'mattermost', ok: true, critical, detail: `${baseUrl} · ${me?.username ?? 'ok'} · сценарии: ${channels.join(', ') || '—'}` };
}

// Готовность к автономной неделе. Чистая функция: всё, что надо спросить у системы
// (pmset, стоп-файл, env), приходит аргументами — так это проверяемо тестом.
export function autoReadiness({ cfg = {}, projectCfgs = [], env = process.env, paused = false, pauseError = null, pmsetOut = null, now = new Date(), readSecretImpl = readSecret, missingSkills = null, bdOut }) {
  const checks = [];
  const add = (name, ok, detail, critical = false) => checks.push({ name, ok, critical, detail });
  const cfgs = [cfg, ...projectCfgs];

  // Секреты: что нужно демонам и достанется ли им это. Экран при `fsh up --auto` разблокирован,
  // keychain отдаёт — значит ключ, который читается сейчас, уедет детям в env и проблемой не
  // является. Беда только там, где ключа нет вообще. Плюс сам Mattermost: без baseUrl
  // слушателю упоминаний не с чем работать, и режим бессмыслен.
  const issues = [];
  const needed = [];
  for (const c of cfgs) {
    for (const n of daemonSecretsNeeded(c, { auto: true })) if (!needed.includes(n.name)) needed.push(n.name);
    for (const i of daemonSecretIssues(c, env, { auto: true })) {
      if (!issues.some((x) => x.envName === i.envName)) issues.push(i);
    }
  }
  // Ключа нет ни в env, ни в keychain, ни в файле — вот это провал: раздать детям нечего.
  const missing = issues.filter((i) => !readSecretImpl(i.name, { env, required: false }));
  const problems = [];
  if (!cfgs.some((c) => c.mattermost?.baseUrl)) problems.push('mattermost.baseUrl не задан — слушатель упоминаний не стартует');
  if (missing.length) problems.push(`ключей нет нигде: ${missing.map((i) => `${i.name} (${i.why})`).join(', ')}. Заведи их — иначе демонам нечего раздать`);
  add('авто: секреты', problems.length === 0,
    problems.length
      ? problems.join('; ')
      : `${needed.map((n) => SECRET_LABELS[n] ?? n).join(', ')} — ${issues.length ? 'из keychain, fsh up --auto раздаст их детям' : 'уже в env'}`,
    true);

  // pmset есть только на macOS и может быть недоступен: это «не проверено», а не провал.
  // В скобках он пишет, кто сейчас держит сон: caffeinate держит его до конца, Chrome — пока открыт.
  const sleepLine = /^\s*sleep\s+(\d+)(?:[^\n(]*\(sleep prevented by ([^)]*)\))?/m.exec(pmsetOut ?? '');
  const holders = (sleepLine?.[2] ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  if (!sleepLine) add('авто: сон', false, 'не проверено: pmset ничего не сказал про sleep (не macOS?)');
  else if (sleepLine[1] === '0') add('авто: сон', true, 'машина не засыпает (pmset sleep 0)');
  else if (holders.includes('caffeinate')) add('авто: сон', true, `сон держит caffeinate (pmset sleep ${sleepLine[1]})`);
  else {
    add('авто: сон', false, `уснёт через ${sleepLine[1]} мин простоя — бот встанет. ${holders.length ? `Сейчас сон держат: ${holders.join(', ')} — это ненадолго. ` : ''}Держи сеанс: caffeinate -s`);
  }

  if (pauseError) add('авто: пауза', false, `стоп-файл не прочитался: ${pauseError.message}. Пишущие действия будут падать на том же месте`, true);
  else {
    add('авто: пауза', !paused, paused
      ? 'поднят стоп-файл PAUSE — автономный режим не сделает ничего. Снять: fsh auto resume'
      : 'стоп-файла нет', true);
  }

  const m = cfg.mentions ?? {};
  const allowed = (m.allowed ?? []).filter(Boolean);
  add('авто: белый список', allowed.length > 0, allowed.length
    ? `mentions.allowed: ${allowed.length} логинов`
    : 'mentions.allowed пуст — просьбы править код бот отклонит всем');

  add('авто: контакт', Boolean(m.fallbackContact), m.fallbackContact
    ? `mentions.fallbackContact: ${m.fallbackContact}`
    : 'mentions.fallbackContact не задан — в отказе некого звать вместо себя');

  // Без проверок правка агента уходит в MR по одному слову судьи. Не запрещаем, но говорим.
  const unchecked = projectCfgs.filter((c) => c.watch?.enabled !== false && !c.checks?.length).map((c) => c.activeProject);
  if (projectCfgs.length) {
    add('авто: проверки', !unchecked.length, unchecked.length
      ? `projects.<имя>.checks пуст у ${unchecked.join(', ')} — правки там уйдут в MR без тестов и линта`
      : 'у каждого проекта есть свои проверки');
  }
  const picking = projectCfgs.filter((c) => c.auto?.tasks).map((c) => c.activeProject);
  if (projectCfgs.length) add('авто: новые задачи', true, picking.length ? `беру сам в ${picking.join(', ')}, фильтр auto.tasks` : 'сам не беру: фильтр auto.tasks не задан');
  if (missingSkills) {
    add('авто: скиллы', !missingSkills.length, missingSkills.length
      ? `нет в ~/.claude/skills: ${missingSkills.join(', ')} — без них не будет ревью чужих MR и приёма задач`
      : 'my-mr-review и task-intake на месте');
  }

  if (bdOut !== undefined) add('авто: beads', !bdProblem(bdOut), bdProblem(bdOut) ?? bdOut, true);

  // Дата сравнивается с местной, а не с UTC: в MSK последний день отпуска иначе живёт лишние три часа.
  const today = localDay(now);
  if (!m.onVacationUntil) add('авто: отпуск', false, 'mentions.onVacationUntil не задан — в отказе не будет даты возвращения');
  else if (!isRealDay(m.onVacationUntil)) add('авто: отпуск', false, `mentions.onVacationUntil: "${m.onVacationUntil}" — нужен существующий день в формате YYYY-MM-DD, иначе дата сравнивается как попало`);
  else if (m.onVacationUntil < today) add('авто: отпуск', false, `mentions.onVacationUntil: ${m.onVacationUntil} уже прошёл — отказы будут врать про даты`);
  else add('авто: отпуск', true, `mentions.onVacationUntil: ${m.onVacationUntil}`);

  return checks;
}

const SECRET_LABELS = { telegram: 'Telegram', mattermost: 'Mattermost', jira: 'Jira', gitlab: 'GitLab' };

// Форма и существование разом: 2026-02-30 round-trip не переживёт.
const isRealDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s)
  && new Date(Date.UTC(...s.split('-').map(Number).map((n, i) => (i === 1 ? n - 1 : n)))).toISOString().slice(0, 10) === s;

const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Контракт isPaused — кидать всё, кроме ENOENT. Доктор от этого замолчать не должен.
function readPause() {
  try {
    return { paused: isPaused() };
  } catch (err) {
    return { pauseError: err };
  }
}

function readBdVersion() {
  try {
    return bdVersion();
  } catch {
    return null;
  }
}

function tryExec(bin, args) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

export function hasMergeTree(versionLine) {
  const m = /git version (\d+)\.(\d+)/.exec(versionLine ?? '');
  return Boolean(m) && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
}

// Локальный бэкенд опционален: молчит — это предупреждение, а не провал.
async function reachable(baseUrl) {
  try {
    const url = new URL('models', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}
