import http from 'node:http';
import { createGlab } from './glab.js';
import { loadConfig } from './config.js';
import { CliError } from './errors.js';
import { createCtx, findCommand, COMMANDS } from './registry.js';
import { formatErrorJSON } from './output.js';
import { AGENT_HELP } from './commands/agent-guide.js';

const FLAGS_USAGE = `Флаги:
  -R, --repo <repo>       Репозиторий (дефолт из конфига / GL_HELPER_REPO)
  -P, --project <имя>     Проект из конфига (дефолт FS_HARNESS_PROJECT, затем проект текущего каталога, затем activeProject)
  --host <hostname>       GitLab-хост (дефолт из конфига)
  --json                  Вывод в JSON (mrs, mr, jobs, run, deploy) — удобно агентам
  --agent <профиль>       Агент для действий и commit: cc (по умолчанию), ccq, cco, ccd, opencode, agy
                          Профили живут в конфиге, agents.<имя>. Можно и --agent=cc
  --project-dir <dir>     Каталог проекта для действий (worktree) и commit
  -B, --build-job <имя>   Имя build-джобы (deploy, conflict; дефолт build_image)
  -w, --watch             В run: ждать завершения джобы
  -y, --yes               В действиях и commit: не спрашивать подтверждение
  --keep-worktree         В действиях: не удалять временный worktree
  --rebuild               В deploy: перезапустить build и deploy, даже если они уже success
  --dry-run               План без запусков (run, deploy, действия, commit)
  --daemon                В watch: фоновый цикл по всем проектам; в doctor: проверки демона
  --auto-execute          В watch: разрешить демону автоматическое выполнение задач
  --auto                  В up: автономный режим на время отпуска (см. README); в doctor: проверка перед отъездом
  --auto-resolve          В watch --daemon: сам запускать resolve-all по событиям, даже если выключено в конфиге
  --no-judge              В действиях: пушить без приёмки судьёй
  --judge <профиль>       В действиях: разовая подмена профиля судьи
  --judge-only <runId>    В действиях: прогнать судью по сохранённому рану
  --message <текст>       В resume и revise: что человек понял / что доделать (уходит агенту)
  --for <mr|ветка>        В prompts show: отрендерить промпт на реальных данных MR
  --attach                В jira field: положить тот же --file ещё и вложением
  --out <каталог>         В jira attach get: куда сохранить (дефолт — текущий каталог)
  --post                  В task push: отписать в Mattermost; в review: отправить треды в GitLab
  --channel <сценарий|id> В mm review и task push --post: разовая подмена канала
  --run <runId>           В ask: разбирать этот ран, а не последний упавший
  --author me|<ник>       В mrs: чьи MR
  --reviewer me|<ник>     В mrs: где ты (или кто-то) ревьюер
  --target <ветка>        В mrs: только MR в эту целевую ветку; в task push: куда открыть MR
  --label <метка>         В mrs: только с этой меткой
  --search <текст>        В mrs: поиск по названию и описанию
  --draft / --no-draft    В mrs: только черновики / только готовые; в task push: открыть MR черновиком
  --keep-draft            В task submit: не снимать черновик с MR (без флага снимается только с готового MR)
  --conflicts             В mrs: только конфликтующие
  --threads               В mrs: только с открытыми тредами
  --pipeline <статус>     В mrs: по статусу пайплайна (failed, success, running, none)
  --sync                  В conflict: синхронизировать ветку с target при отставании
  --assignee me|<кто>     В mrs — исполнитель MR; в jira — чьи задачи (дефолт me); в jira create — исполнитель
  --sprint current|<имя>  В jira: только задачи спринта; в jira create — спринт новой задачи (имя или id)
  --parent <EPIC>         В jira create: родитель (эпик) новой задачи
  --append                В jira field: дописать к текущему значению с новой строки (текстовые поля)
  --component <значение>  В jira: фильтр по checkbox-полю «Компонент»
  --team <команда>        В jira create: команда задачи (поле Team); дефолт — jira.team из конфига
  --set "<поле>=<знач>"   В jira create: любое поле по имени, флаг можно повторять
  --status <имя>          В jira: только задачи в этом статусе (дефолт — все незакрытые);
                          в task submit: статус Jira для перевода в ревью (дефолт «Ревью»)
  --jql "<запрос>"        В jira: свой JQL вместо собранного из флагов
  --file <путь|->         В jira field/create/comment, mr reply, mm edit: текст из файла или stdin
  --env <окружение>       В growthbook: окружение флага (дефолт growthbook.env)
  --type <тип>            В growthbook create: тип значения (boolean, string, number, json)
  --default <значение>    В growthbook create: дефолтное значение флага; в question: номер варианта, если не ответят
  --option "<вариант>"    В question: вариант ответа кнопкой, флаг можно повторять
  --hours <N>             В question: сколько часов ждать ответа (дефолт 24)
  --check                 В init: сверить скилл в проекте с реестром, ничего не писать
  --resolved / --open     В mr-comments: только решённые / нерешённые треды
  --sizes                 В worktrees: считать размер каталогов на диске
  --older-than <дни>      В worktrees gc: порог возраста для очистки
  --once                  В worker: выполнить текущие задания и выйти
  --concurrency <N>       В worker и resolve-all: число параллельных слотов (дефолт workers.concurrency, 2)
  --continue              В wait add: ответ продолжит текущий тред bb (BB_THREAD_ID), ждать до 14 дней
  --until <событие>       В wait add mr: merged (дефолт), approved, pipeline, comment
  --last <N>              В mm thread: только последние N сообщений
  --since <ISO-время>     В mm thread: только сообщения с этого момента
  --before <мс>           В inbox read: время показанного списка, всё новее останется непрочитанным
  --manual                В resolve-all: ждать кнопку Approve в Telegram перед пушем (дефолт — полный цикл без кнопки)

Режим агента (env):
  GL_HELPER_JSON=1        JSON-вывод и структурированные ошибки для агентов
  GL_HELPER_YES=1         Не спрашивать подтверждение (как -y)
  CLAUDECODE=1            Ставит Claude Code: подтверждения как с -y, кроме необратимых (jira delete, mm delete, growthbook delete и set, growthbook create/toggle в production, resolve-all, init, worktrees gc, queue clear)
  FS_HARNESS_PROJECT      Активный проект (как -P)
  FS_HARNESS_WAITS_FILE   Файл fsh wait вместо ~/.local/state/fs-harness/waits.json (тот же нужен fsh up)`;

// USAGE генерируется из реестра — новую команду сюда добавлять не нужно.
function buildUsage(cfg) {
  const width = Math.max(...COMMANDS.map((c) => c.usage.length)) + 2;
  const commands = COMMANDS.map((c) => `  ${c.usage.padEnd(width)} ${c.description}`).join('\n');
  const examples = COMMANDS.map((c) => `  ${c.example}`).join('\n');
  const agentInfo = cfg?.agent ? ` · дефолтный агент: ${cfg.agent}` : '';
  return `fsh — обёртка над glab для работы с MR и пайплайнами${agentInfo}.

Использование: fsh <команда> [аргументы] [флаги]

Команды:
${commands}
  help [--all]            Эта справка; под Claude Code — короткая для агента, --all — полная

${FLAGS_USAGE}

Примеры:
${examples}
  fsh -R other/repo mrs --json
`;
}

// fetch в node прокси из env сам не берёт, а песочница Claude Code выпускает в сеть только через него.
// NODE_USE_ENV_PROXY=1 ставим и в env: так дочерние node-процессы получат тот же прокси.
export function useEnvProxy(env = process.env) {
  if (!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)) return false;
  // На старом node функции нет: тогда netError подскажет NODE_USE_ENV_PROXY=1.
  if (typeof http.setGlobalProxyFromEnv !== 'function') return false;
  http.setGlobalProxyFromEnv(env);
  env.NODE_USE_ENV_PROXY = '1';
  return true;
}

export async function main(argv) {
  useEnvProxy();
  let opts;
  let rest;
  try {
    ({ opts, rest } = parseArgs(argv));
    // Режим агента через env: JSON-вывод и авто-подтверждение без флагов.
    if (process.env.GL_HELPER_JSON === '1') opts.json = true;
    if (process.env.GL_HELPER_YES === '1') opts.yes = true;
  } catch (err) {
    const cliErr = err instanceof CliError ? err : new CliError(String(err?.message || err));
    console.error(`\n❌ ${cliErr.message}`);
    return cliErr.exitCode ?? 1;
  }

  let cfg = null;
  try {
    cfg = loadConfig(process.env, { project: opts.project, cwd: opts.projectDir || process.cwd() });
  } catch {
    // конфиг недоступен — покажем справку без падения
  }

  // Под Claude Code — короткая справка для агента, --all — полная.
  const helpText = () => (!opts.all && process.env.CLAUDECODE
    ? AGENT_HELP
    : buildUsage(cfg));
  if (opts.help || rest[0] === 'help') {
    console.log(helpText());
    return 0;
  }
  // Голый fsh в живом терминале — это TUI; в пайпе и в CI — справка.
  if (!rest.length) {
    if (!process.stdout.isTTY || opts.json) {
      console.log(helpText());
      return 0;
    }
    rest = ['tui'];
  }

  const [cmd, ...args] = rest;
  const entry = findCommand(cmd);
  if (!entry) {
    console.error(`Неизвестная команда "${cmd}".\n`);
    console.error(buildUsage(cfg));
    return 1;
  }

  try {
    cfg ??= loadConfig(process.env, { project: opts.project, cwd: opts.projectDir || process.cwd() });
    const ctx = createCtx({
      g: createGlab(undefined, { host: opts.host || cfg.host }),
      cfg,
    });
    const result = await entry.run(ctx, args, opts);
    // doctor возвращает exit code; остальные команды — объект результата или ничего.
    return typeof result === 'number' ? result : 0;
  } catch (err) {
    const cliErr = err instanceof CliError ? err : new CliError(String(err?.message || err));
    const tty = process.stdin.isTTY && !process.env.CLAUDECODE;
    if (opts.json) {
      console.log(formatErrorJSON(cliErr));
    } else {
      console.error(`\n❌ ${cancelLine(cliErr, argv, { tty })}`);
      // Упавший ран не бросаем на полпути: печатаем, что с ним делать дальше.
      if (cliErr.run) {
        console.error(`   ран: ${cliErr.run}${cliErr.runDir ? ` · ${cliErr.runDir}` : ''}`);
        if (cliErr.code !== 'canceled') console.error(`   повторить:   fsh retry ${cliErr.run}`);
        console.error(`   продолжить:  fsh resume ${cliErr.run}`);
        console.error(`   разобраться: fsh ask "почему упало" --run ${cliErr.run}`);
      } else if (!['usage', 'canceled'].includes(cliErr.code) && cmd !== 'ask') {
        // Про мастера вспоминают только если о нём напомнить — и ровно там, где упало.
        console.error('   разобраться: fsh ask "почему упало"');
      }
    }
    return exitCodeFor(cliErr, { tty });
  }
}

// Без терминала отмену никто не выбирал сам: для вызывающего это отказ, а не успех.
export function exitCodeFor(err, { tty }) {
  return err.code === 'canceled' && !tty ? 1 : err.exitCode ?? 1;
}

const shellArg = (a) => (/^[\p{L}\p{N}_@%+=:,./-]+$/u.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

// Отказ confirm() без терминала: агенты читают хвост вывода, поэтому команда повтора — в той же строке.
export function cancelLine(err, argv, { tty }) {
  if (tty || err.code !== 'canceled' || err.message !== 'Отменено.') return err.message;
  return `Отменено. Повтори с -y: fsh ${argv.map(shellArg).join(' ')} -y`;
}

function parseArgs(argv) {
  const opts = {
    json: false, repo: null, host: null, project: null, agent: null, projectDir: null, buildJob: null,
    watch: false, daemon: false, autoExecute: false, yes: false, keepWorktree: false, rebuild: false, dryRun: false,
    resolved: false, open: false, help: false, auto: false, autoResolve: false,
    noJudge: false, judgeProfile: null, judgeOnly: null, message: null, for: null, file: null, env: null, check: false,
    attach: false, out: null, run: null, post: false, channel: null,
    type: null, default: null,
    assignee: null, sprint: null, component: null, team: null, status: null, jql: null,
    author: null, reviewer: null, target: null, label: null, search: null,
    draft: null, from: null, note: null, until: null, conflicts: false, sync: false, threads: false, pipeline: null,
  };
  const rest = [];
  // --flag=value разбираем в --flag value до разбора: дальше все ветки работают как раньше.
  const av = argv.flatMap((a) => {
    const eq = /^--[a-z][a-z-]*=/.test(a) ? a.indexOf('=') : -1;
    return eq < 0 ? [a] : [a.slice(0, eq), a.slice(eq + 1)];
  });
  for (let i = 0; i < av.length; i++) {
    const a = av[i];
    if (a === '-R' || a === '--repo') opts.repo = av[++i];
    else if (a === '-P' || a === '--project') opts.project = av[++i];
    else if (a === '--host') opts.host = av[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--agent') opts.agent = av[++i];
    else if (a === '--project-dir') opts.projectDir = av[++i];
    else if (a === '-B' || a === '--build-job') opts.buildJob = av[++i];
    else if (a === '-w' || a === '--watch') opts.watch = true;
    else if (a === '-y' || a === '--yes') opts.yes = true;
    else if (a === '--keep-worktree') opts.keepWorktree = true;
    else if (a === '--rebuild') opts.rebuild = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--daemon') opts.daemon = true;
    else if (a === '--auto-execute') opts.autoExecute = true;
    else if (a === '--auto') opts.auto = true;
    else if (a === '--auto-resolve') opts.autoResolve = true;
    else if (a === '--no-judge') opts.noJudge = true;
    else if (a === '--judge') opts.judgeProfile = av[++i];
    else if (a === '--judge-only') opts.judgeOnly = av[++i];
    else if (a === '--message') opts.message = av[++i];
    else if (a === '--for') opts.for = av[++i];
    else if (a === '--from') opts.from = av[++i];
    else if (a === '--note') opts.note = av[++i];
    else if (a === '--continue') opts.continue = true;
    else if (a === '--wait') opts.wait = true;
    else if (a === '--until') opts.until = av[++i];
    else if (a === '--file') opts.file = av[++i];
    else if (a === '--attach') opts.attach = true;
    else if (a === '--append') opts.append = true;
    else if (a === '--parent') opts.parent = av[++i];
    else if (a === '--post') opts.post = true;
    else if (a === '--channel') opts.channel = av[++i];
    else if (a === '--out') opts.out = av[++i];
    else if (a === '--run') opts.run = av[++i];
    else if (a === '--env') opts.env = av[++i];
    else if (a === '--type') opts.type = av[++i];
    else if (a === '--default') opts.default = av[++i];
    else if (a === '--option') (opts.option ??= []).push(av[++i]);
    else if (a === '--hours') opts.hours = Number(av[++i]);
    else if (a === '--check') opts.check = true;
    else if (a === '--assignee') opts.assignee = av[++i];
    else if (a === '--sprint') opts.sprint = av[++i];
    else if (a === '--component') opts.component = av[++i];
    else if (a === '--set') (opts.set ??= []).push(av[++i]);
    else if (a === '--team') opts.team = av[++i];
    else if (a === '--status') opts.status = av[++i];
    else if (a === '--jql') opts.jql = av[++i];
    else if (a === '--author') opts.author = av[++i];
    else if (a === '--reviewer') opts.reviewer = av[++i];
    else if (a === '--target') opts.target = av[++i];
    else if (a === '--label') opts.label = av[++i];
    else if (a === '--search') opts.search = av[++i];
    else if (a === '--draft') opts.draft = true;
    else if (a === '--no-draft') opts.draft = false;
    else if (a === '--keep-draft') opts.keepDraft = true;
    else if (a === '--conflicts') opts.conflicts = true;
    else if (a === '--sync') opts.sync = true;
    else if (a === '--threads') opts.threads = true;
    else if (a === '--pipeline') opts.pipeline = av[++i];
    else if (a === '--resolved' || a === '-resolved') opts.resolved = true;
    else if (a === '--open' || a === '-open') opts.open = true;
    else if (a === '--sizes') opts.sizes = true;
    else if (a === '--older-than') opts['older-than'] = av[++i];
    else if (a === '--once') opts.once = true;
    else if (a === '--concurrency') opts.concurrency = Number(av[++i]);
    else if (a === '--manual') opts.manual = true;
    else if (a === '--last') opts.last = Number(av[++i]);
    else if (a === '--since') opts.since = av[++i];
    else if (a === '--before') opts.before = Number(av[++i]);
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) throw new CliError(`Неизвестный флаг "${a}". См. fsh help.`);
    else rest.push(a);
  }
  return { opts, rest };
}
