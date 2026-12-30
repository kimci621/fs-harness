// fsh up — боты и демон watch на переднем плане одной командой, токен Telegram из файла.
// Ctrl+C гасит всех; упал один — гасим остальных, чтобы не остаться с половиной.
// Рядом таймер синхронизации главных веток: не дочерний процесс, его сбой ничего не гасит.
import path from 'node:path';
import { homedir } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CliError } from '../errors.js';
import { readSecret, envNames } from '../secrets.js';
import { syncMainBranches } from '../branch-sync.js';
import { syncSkills } from '../skill-sync.js';
import { STATE_ROOT, isPaused } from '../pause.js';
import { intervalSecondsOf } from './mentions.js';
import { upStatus } from '../alive.js';

export const TOKEN_FILE = path.join(homedir(), '.tg_fs_harness_bot');
export const BRANCH_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const RESTART_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];
const STABLE_RUN_MS = 10 * 60 * 1000;
const ALERT_ATTEMPT = 5;

// Пауза перед перезапуском: растёт и упирается в последнюю ступень.
export const makeRestartDelay = (delays) => (attempt) => delays[Math.min(attempt, delays.length - 1)];
export const restartDelayMs = makeRestartDelay(RESTART_DELAYS_MS);

// Ступени из конфига (mentions.restartBackoffSeconds). Константа — дефолт ровно для случая,
// когда конфига нет; список есть, но порченый — это ошибка конфигурации, а не повод молча взять свой.
const delaysFromSeconds = (seconds) => {
  if (seconds === undefined) return RESTART_DELAYS_MS;
  if (!Array.isArray(seconds) || !seconds.length || seconds.some((s) => !Number.isFinite(s) || s <= 0)) {
    throw new CliError('mentions.restartBackoffSeconds в конфиге должен быть непустым списком положительных чисел (секунды).', 1, 'config_invalid');
  }
  return seconds.map((s) => s * 1000);
};

// --dry-run: владелец перед отъездом смотрит, что соберётся. Список процессов берётся тот же,
// что и у настоящего запуска, иначе проверка врала бы. Без probeMentions возвращает результат
// сразу, с ним — промис: живая проверка чата нужна только настоящему запуску, не тесту.
function dryRunReport({ opts, commandList, mentions, delays, stateRoot, isPausedImpl, log, probeMentions }) {
  const val = (v) => (v === undefined || v === '' ? 'не задано' : v);
  log(`fsh up${opts.auto ? ' --auto' : ''} --dry-run: ничего не запускаю, показываю, что включится.`);
  log(`Процессы: ${commandList.map((args) => args.join(' ')).join(', ')}`);
  // Белый список, лимиты, отпуск и лестница перезапуска — всё это про автономный режим.
  // Без --auto слушатель не поднимается, а упавший ребёнок гасит остальных: печатать это было бы враньём.
  if (!opts.auto) return { ok: true, dryRun: true };

  const allowed = mentions.allowed ?? [];
  log(allowed.length
    ? `Белый список (mentions.allowed, ${allowed.length}): ${allowed.join(', ')}`
    : 'Белый список (mentions.allowed) пуст: правок кода и деплоя не попросит никто, бот только отвечает.');
  log(`Лимиты: срочных фиксов в сутки ${val(mentions.maxFixesPerDay)}, опрос чата раз в ${intervalSecondsOf(mentions)} с, перезапуск упавшего через ${delays.map((ms) => ms / 1000).join(', ')} с`);
  log(`Отпуск до ${val(mentions.onVacationUntil)}, на подхвате ${val(mentions.fallbackContact)}`);
  log(`Стоп-файл ${path.join(stateRoot, 'PAUSE')}: ${isPausedImpl(stateRoot) ? 'поднят, пишущие действия не стартуют' : 'не поднят, пишущие действия разрешены'}`);
  if (!probeMentions) return { ok: true, dryRun: true };

  // Две вещи, на которых режим умирает молча: опечатка в белом списке и мёртвая сессия чата.
  // Печатать их недостаточно — тут мы их и проверяем, разово и перед отъездом.
  return probeMentions(allowed).then(({ me, unknown }) => {
    if (unknown.length) {
      log(`❌ В Mattermost нет логинов из mentions.allowed: ${unknown.join(', ')}. Слушатель упадёт на старте.`);
      return { ok: false, dryRun: true };
    }
    log(`Сессия Mattermost: ${me.username}, белый список резолвится весь.`);
    return { ok: true, dryRun: true };
  }, (err) => {
    log(`❌ Mattermost не отвечает на этом токене: ${err.message}. Нужен \`fsh mm login\`.`);
    return { ok: false, dryRun: true };
  });
}

// Рабочие токены детям. `up --auto` запускает человек с разблокированного экрана, keychain в этот
// момент отдаёт всё; дальше экран гаснет, и для демонов остаётся только то, что уже в env.
// glab сюда не входит: его токен лежит в файле конфига, а не в keychain.
function autoSecrets(readSecretImpl, env, log) {
  const out = {};
  for (const name of ['mattermost', 'jira']) {
    const value = readSecretImpl(name, { env, required: false });
    const [envName] = envNames(name);
    if (value) out[envName] = value;
    else log(`⚠️  fsh up --auto: нет ключа ${name} — демоны останутся без ${envName}.`);
  }
  return out;
}

// Папка, из которой запущен fsh, и на сколько коммитов она отстала от origin/master. Не git-копия - 0.
export const SELF_DIR = fileURLToPath(new URL('../..', import.meta.url));
export function behindMaster(dir = SELF_DIR) {
  if (!existsSync(path.join(dir, '.git'))) return 0;
  return Number(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD..origin/master'], { encoding: 'utf8' }));
}

// Код выхода 1, если режим не запущен или процесс замолчал: команду можно звать из скрипта.
export function cmdUpStatus({ json } = {}, deps = {}) {
  const res = upStatus(deps);
  console.log(json ? JSON.stringify(res, null, 2) : res.lines.join('\n'));
  return res.ok ? 0 : 1;
}

export function cmdUp(opts = {}, deps = {}) {
  const {
    env = process.env,
    tokenFile = TOKEN_FILE,
    readSecretImpl = readSecret,
    spawn = nodeSpawn,
    argv = [process.execPath, process.argv[1]],
    onSignal = (sig, fn) => process.on(sig, fn),
    log = console.error,
    branchRepos = [],
    syncImpl = syncMainBranches,
    skillRepos = [],
    syncSkillsImpl = syncSkills,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    now = () => Date.now(),
    notify = async () => {},
    restartBackoffSeconds,
    mentions = {},
    stateRoot = STATE_ROOT,
    isPausedImpl = isPaused,
    probeMentions,
    // Отметка для fsh up status: кого запустили и когда.
    beat = () => {},
    // База дел автономного режима: детям она нужна уже готовой.
    prepare = () => ({ moved: 0 }),
    // Отставание своего кода от master: автономный режим на старом коде повторяет уже починенные ошибки.
    behind = () => 0,
  } = deps;

  const stale = opts.auto ? behind() : 0;
  if (stale) {
    throw new CliError(`Код fsh отстал от master на ${stale} коммитов, --auto на нём не запускаю.\n   Обнови: git -C ${SELF_DIR} merge --ff-only origin/master && npm --prefix ${SELF_DIR} ci`, 1, 'fsh_outdated');
  }

  const delays = delaysFromSeconds(restartBackoffSeconds);
  const restartDelay = makeRestartDelay(delays);

  if (!Array.isArray(branchRepos) || branchRepos.some((d) => typeof d !== 'string')) {
    throw new CliError('branchSync.repos в конфиге должен быть списком путей к репозиториям.', 1, 'config_invalid');
  }

  if (!Array.isArray(skillRepos) || skillRepos.some((d) => typeof d !== 'string')) {
    throw new CliError('skillSync.repos в конфиге должен быть списком путей к репозиториям.', 1, 'config_invalid');
  }

  let token = env.FS_HARNESS_TELEGRAM;
  if (!token) {
    if (!existsSync(tokenFile)) {
      throw new CliError(`Нет токена бота: положи его в ${tokenFile} или экспортируй FS_HARNESS_TELEGRAM.`, 1, 'secret_missing');
    }
    token = readFileSync(tokenFile, 'utf8').trim();
  }

  // FS_HARNESS_AUTO поднимает слушатель упоминаний поверх mentions.enabled: false — ровно на время
  // этих процессов, конфиг на диске не меняется.
  const childEnv = { ...env, FS_HARNESS_TELEGRAM: token, ...(opts.auto ? { FS_HARNESS_AUTO: '1', ...autoSecrets(readSecretImpl, env, log) } : {}) };

  // QA-бот живёт в Mattermost и сам читает свой токен; здесь только решаем, поднимать ли его.
  const commandList = opts.auto
    ? [['bot'], ['watch', '--daemon', '--auto-resolve'], ['mentions', '--daemon']]
    : [['bot'], ['watch', '--daemon']];
  if (readSecretImpl('mattermost-qa', { env, required: false })) {
    commandList.push(['qa-bot']);
  } else {
    log('⚠️  fsh up: QA-бот пропущен — нет токена бота Mattermost (~/.mm_qa_growth_bot_key или FS_HARNESS_MATTERMOST_QA).');
  }

  // --dry-run: владелец перед отъездом смотрит, что соберётся. Список процессов берётся тот же,
  // что и у настоящего запуска, иначе проверка врала бы.
  if (opts.dryRun) return dryRunReport({ opts, commandList, mentions, delays, stateRoot, isPausedImpl, log, probeMentions });

  if (opts.auto) {
    const { moved } = prepare();
    if (moved) log(`fsh up: дела прежней очереди перенесены в beads: ${moved}.`);
  }

  const [node, script] = argv;
  const start = (args) => spawn(node, [script, ...args], { env: childEnv, stdio: 'inherit' });
  const children = commandList.map((args) => ({
    name: args.join(' '),
    args,
    proc: start(args),
    attempt: 0,
    startedAt: now(),
    timer: null,
  }));
  beat({ auto: Boolean(opts.auto), processes: commandList.map(([name]) => name) });
  log(`fsh up: ${children.map((c) => `${c.name} (pid ${c.proc.pid})`).join(', ')}. Ctrl+C — остановить.`);

  let stopping = false;
  let syncTimer = null;
  const syncLoop = async () => {
    try {
      await syncImpl(branchRepos, { log: (m) => log(`fsh up: ветки: ${m}`), isStopped: () => stopping });
    } catch (err) {
      log(`fsh up: ветки: синхронизация упала - ${err.message}`);
    }
    if (!stopping) syncTimer = setTimer(syncLoop, BRANCH_SYNC_INTERVAL_MS);
  };
  const skillsAbort = new AbortController();
  // Скиллы - один раз на старте и после веток: свежий fsk.toml приходит вместе с ними.
  const startSync = async () => {
    if (branchRepos.length) await syncLoop();
    if (stopping || !skillRepos.length) return;
    try {
      await syncSkillsImpl(skillRepos, { log: (m) => log(`fsh up: скиллы: ${m}`), signal: skillsAbort.signal });
    } catch (err) {
      log(`fsh up: скиллы: синхронизация упала - ${err.message}`);
    }
  };
  startSync();

  const stopAll = (sig = 'SIGTERM') => {
    stopping = true;
    clearTimer(syncTimer);
    skillsAbort.abort();
    // Процесс, ждущий перезапуска, сам уже не выйдет: закрываем его учёт здесь.
    for (const c of children) {
      if (c.timer) clearTimer(c.timer);
      c.onStop?.();
      c.onStop = null;
    }
    for (const { proc } of children) if (proc.exitCode === null && proc.signalCode === null) proc.kill(sig);
  };
  onSignal('SIGINT', () => stopAll('SIGINT'));
  onSignal('SIGTERM', () => stopAll('SIGTERM'));

  return new Promise((resolve, reject) => {
    let left = children.length;
    let failed = false;
    const done = () => {
      if (--left === 0) {
        if (failed) reject(new CliError('fsh up: процесс упал, остановлены все.', 1, 'child_failed'));
        else resolve({ ok: true });
      }
    };
    const watchExit = (c) => {
      c.proc.on('exit', (code, signal) => {
        const { name } = c;
        if (!stopping && opts.auto) {
          if (now() - c.startedAt >= STABLE_RUN_MS) c.attempt = 0;
          const delay = restartDelay(c.attempt);
          c.attempt++;
          const what = signal ?? `код ${code}`;
          log(`fsh up: ${name} завершился (${what}) — перезапуск через ${delay / 1000} с (попытка ${c.attempt}).`);
          if (c.attempt === ALERT_ATTEMPT) {
            const msg = `fsh up: ${name} упал ${c.attempt} раз подряд, поднимаю дальше, но что-то не так.`;
            log(msg);
            notify(msg).catch((err) => log(`fsh up: Telegram не ушёл - ${err.message}`));
          }
          c.onStop = done;
          c.timer = setTimer(() => {
            c.onStop = null;
            if (stopping) return;
            c.startedAt = now();
            c.proc = start(c.args);
            watchExit(c);
          }, delay);
          return;
        }
        if (!stopping) {
          failed = true;
          log(`fsh up: ${name} завершился (${signal ?? `код ${code}`}) — гашу остальных.`);
          stopAll();
        }
        done();
      });
    };
    children.forEach(watchExit);
  });
}
