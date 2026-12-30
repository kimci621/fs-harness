import { cmdMRS } from './commands/mrs.js';
import { cmdMR } from './commands/mr.js';
import { cmdMRComments } from './commands/mr-comments.js';
import { cmdMRThread } from './commands/mr-thread.js';
import { cmdJobs } from './commands/jobs.js';
import { cmdRun } from './commands/run.js';
import { cmdDeploy } from './commands/deploy.js';
import { conflictAction } from './actions/conflict.js';
import { ciFixAction } from './actions/ci-fix.js';
import { threadsAction } from './actions/threads.js';
import { reviewAction } from './actions/review.js';
import { analyzeAction } from './actions/analyze.js';
import { implementAction } from './actions/implement.js';
import { makeRunFix, urgentFixAction } from './actions/urgent-fix.js';
import { runActionCLI } from './engine.js';
import { cmdCommit } from './commands/commit.js';
import { cmdDoctor } from './commands/doctor.js';
import { cmdAsk } from './commands/ask.js';
import { cmdPrompts } from './commands/prompts.js';
import { cmdJira } from './commands/jira.js';
import { cmdTask } from './commands/task.js';
import { cmdGrowthBook } from './commands/growthbook.js';
import { cmdFlow } from './commands/flow.js';
import { cmdInit, cmdInitEverywhere } from './commands/init.js';
import { cmdWatch, cmdWatchDaemon, cmdWatchInstall } from './commands/watch.js';
import { cmdWait, renderWait } from './waits.js';
import { cmdQuestion } from './commands/question.js';
import { cmdEpic } from './epics.js';
import { cmdQueue } from './commands/queue.js';
import { cmdWorktrees } from './commands/worktrees.js';
import { cmdWorker } from './commands/worker.js';
import { cmdRuns } from './commands/runs.js';
import { cmdRetry } from './commands/retry.js';
import { cmdResume } from './commands/resume.js';
import { cmdPublish } from './commands/publish.js';
import { cmdRevise } from './commands/revise.js';
import { cmdBot } from './commands/bot.js';
import { cmdAuto } from './commands/auto.js';
import { cmdGoogle, cmdInbox } from './commands/inbox.js';
import { cmdMM } from './commands/mm.js';
import { cmdResolveAll } from './commands/resolve-all.js';
import { startTUI } from './tui/index.js';
import { createJira } from './jira.js';
import { createGrowthBook } from './growthbook.js';
import { createDict } from './dict.js';
import { createGoogle } from './google.js';
import { createMattermost } from './mattermost.js';
import { readSecret } from './secrets.js';
import { buildAgentGuide, cmdAgentGuide } from './commands/agent-guide.js';
import { cmdConfig } from './config-cmd.js';
import { CliError } from './errors.js';
import { runSingle } from './locks.js';
import { behindMaster, cmdUp, cmdUpStatus } from './commands/up.js';
import { mark } from './alive.js';
import { readUpLog, upLog } from './uplog.js';
import { prepareQueue } from './auto-queue.js';
import { STATE_ROOT } from './pause.js';
import { getTelegramTarget, postTelegram } from './notify.js';
import { toastOwner } from './toast.js';
import { cmdQaBot } from './commands/qa-bot.js';
import { cmdMentions } from './commands/mentions.js';

// Единый реестр команд — single source of truth для CLI и MCP.
// Добавил запись сюда → команда появляется в dispatch, help, agent-guide и MCP tools/list.
//
// Поля:
//   name        имя команды
//   usage       строка использования (для help/agent-guide)
//   description краткое описание для людей
//   example     пример для help
//   run(ctx, args, opts)  CLI-вызов (ctx: {g, repo, cfg, notify})
//   mcp         описание инструмента для MCP: {description, inputSchema, call(ctx, args)}
//               если mcp нет — инструмент не экспортируется
//   kind        'data' — обычная команда (по умолчанию); 'action' — agent-действие,
//               у него обязателен блок action, а run и mcp синтезирует fromAction()

export function createCtx({ g, cfg, notify }) {
  return {
    g,
    repo: cfg.repo,
    cfg,
    notify,
    // Лениво: команды без Jira не должны требовать токен.
    jira: () => createJira({ ...cfg.jira, token: readSecret('jira') }),
    gb: () => createGrowthBook({ ...cfg.growthbook, token: readSecret('growthbook') }),
    // Лениво: словарь нужен только TUI, у него нет CLI-команд.
    dict: () => createDict({ ...cfg.dict, token: readSecret('dict') }),
    // auto: true - слушатель пишет сам и вне fsh up --auto.
    mm: ({ auto: own = auto() } = {}) => createMattermost({ ...cfg.mattermost, token: readSecret('mattermost'), auto: own }),
    google: () => createGoogle({
      clientId: readSecret('google-client-id'), clientSecret: readSecret('google-client-secret'), refreshToken: readSecret('google'),
    }),
  };
}

// Демоны fsh up --auto пишут события ещё и в журнал. Падение процесса - тоже событие.
const auto = () => process.env.FS_HARNESS_AUTO === '1';
async function daemon(name, fn) {
  const log = auto() ? upLog(name, console.log) : undefined;
  try {
    return await runSingle(name, () => fn(log));
  } catch (err) {
    if (auto()) upLog(name, () => {})(`упал: ${err.message}`);
    throw err;
  }
}

export const COMMANDS = [
  {
    name: 'mrs',
    usage: 'mrs [фильтры]',
    description: 'Открытые MR: название, ветки, пайплайн, комменты, конфликты; фильтры по автору, ревьюеру, ветке, метке, статусу',
    example: 'fsh mrs --author me --pipeline failed',
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdMRS(ctx.g, ctx.repo, opts)),
    mcp: {
      description: 'Список открытых MR: название, ветки, статус пайплайна, комментарии, конфликты. Фильтры необязательны; "me" в author/assignee/reviewer — текущий пользователь. Только чтение.',
      inputSchema: {
        type: 'object',
        properties: {
          author: { type: 'string', description: 'ник автора или me' },
          assignee: { type: 'string', description: 'ник исполнителя или me' },
          reviewer: { type: 'string', description: 'ник ревьюера или me' },
          target: { type: 'string', description: 'целевая ветка' },
          label: { type: 'string', description: 'метка' },
          search: { type: 'string', description: 'поиск по названию и описанию' },
          draft: { type: 'boolean', description: 'true — только черновики, false — только готовые' },
          conflicts: { type: 'boolean', description: 'только конфликтующие' },
          threads: { type: 'boolean', description: 'только с открытыми тредами' },
          pipeline: { type: 'string', description: 'статус пайплайна: failed, success, running, none' },
        },
        additionalProperties: false,
      },
      call: (ctx, a) => withRepoHost(ctx, () => cmdMRS(ctx.g, ctx.repo, { ...a, json: true, asObject: true })),
    },
  },
  {
    name: 'mr',
    usage: 'mr <ветка|номер> | mr reply <mr> <#N|id треда> (--file <путь>|"<текст>") | mr resolve <mr> <#N|id треда>',
    description: 'Один MR в том же формате (часть имени ветки, неточный поиск); reply — ответ в тред ревью, resolve — закрыть тред (номер треда из mr-comments)',
    example: 'fsh mr special-offer\n  fsh mr reply 2547 "#2" --file reply.md -y\n  fsh mr resolve 2547 "#2" -y',
    run: (ctx, args, opts) => withRepoHost(ctx, () => (['reply', 'resolve'].includes(args[0])
      ? cmdMRThread(ctx.g, ctx.repo, args[0], args.slice(1), opts)
      : cmdMR(ctx.g, ctx.repo, args[0], { json: opts.json }))),
    mcp: {
      description: 'Один MR по номеру (!2547, 2547) или части имени ветки (неточный поиск). Только чтение.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'номер MR (!2547) или часть имени source-ветки' } },
        required: ['query'],
      },
      call: (ctx, a) => withRepoHost(ctx, () => cmdMR(ctx.g, ctx.repo, a.query, { json: true, asObject: true })),
    },
  },
  {
    name: 'mr-comments',
    usage: 'mr-comments <mr|ветка>',
    description: 'Комментарии MR (--resolved / --open)',
    example: 'fsh mr-comments fix/main-banner --open',
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdMRComments(ctx.g, ctx.repo, args, { json: opts.json, resolved: opts.resolved, open: opts.open })),
    mcp: {
      description: 'Комментарии MR, сгруппированные по тредам. filter: all — все, resolved — только решённые, open — нерешённые. Только чтение.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'номер MR (!2547) или часть имени ветки' },
          filter: { type: 'string', enum: ['all', 'resolved', 'open'], default: 'all' },
        },
        required: ['query'],
      },
      call: (ctx, a) => withRepoHost(ctx, () => cmdMRComments(ctx.g, ctx.repo, [a.query], {
        json: true, asObject: true,
        resolved: a.filter === 'resolved', open: a.filter === 'open',
      })),
    },
  },
  {
    name: 'jobs',
    usage: 'jobs <mr|ветка>',
    description: 'Джобы последнего MR-пайплайна (устаревший пайплайн пересоздаётся)',
    example: 'fsh jobs fix/main-banner',
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdJobs(ctx.g, ctx.repo, args[0], { json: opts.json })),
    mcp: {
      description: 'Джобы последнего MR-пайплайна: stage, имя, статус, id. Если head-пайплайн отсутствует или устарел (sha ≠ HEAD ветки), создаёт новый MR-пайплайн — то есть меняет состояние GitLab.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'номер MR или часть имени ветки' } },
        required: ['query'],
      },
      call: (ctx, a) => withRepoHost(ctx, () => cmdJobs(ctx.g, ctx.repo, a.query, { json: true, asObject: true })),
    },
  },
  {
    name: 'run',
    usage: 'run <джоба> <mr|ветка>',
    description: 'Запустить manual-джобу (по имени или id)',
    example: 'fsh run build_image fix/main-banner -w',
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdRun(ctx.g, ctx.repo, args, { json: opts.json, watch: opts.watch, dryRun: opts.dryRun })),
    mcp: {
      description: 'Запустить джобу (по имени или id) в последнем MR-пайплайне: manual → play, failed/canceled → retry. watch=true — дождаться завершения. Меняет состояние GitLab.',
      inputSchema: {
        type: 'object',
        properties: {
          job: { type: 'string', description: 'имя джобы (например build_image) или её id' },
          query: { type: 'string', description: 'номер MR или часть имени ветки' },
          watch: { type: 'boolean', default: false, description: 'ждать завершения джобы' },
        },
        required: ['job', 'query'],
      },
      call: (ctx, a) => withRepoHost(ctx, () => cmdRun(ctx.g, ctx.repo, [a.job, a.query], {
        json: true, asObject: true, quiet: true, yes: true, watch: Boolean(a.watch), onTick: ctx.notify,
      })),
    },
  },
  {
    name: 'deploy',
    usage: 'deploy <mr|ветка> [N]',
    description: 'build → ждать → deploy_dev (или deploy_dev2…10) → ждать',
    example: 'fsh deploy feat/premium-banner 3',
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdDeploy(ctx.g, ctx.repo, args, {
      json: opts.json, buildJob: opts.buildJob || ctx.cfg.buildJob, rebuild: opts.rebuild, dryRun: opts.dryRun,
    })),
    mcp: {
      description: 'Деплой ветки MR: запустить build, дождаться success, затем deploy_dev (slot=1) или deploy_dev2..deploy_dev10 (slot=N) и дождаться. rebuild=true — перезапустить даже успешные джобы (перезаписать слот). Ждёт завершения. Меняет состояние GitLab.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'номер MR или часть имени ветки' },
          slot: { type: 'integer', minimum: 1, maximum: 10, default: 1, description: 'номер dev-слота: 1 → deploy_dev, 2..10 → deploy_devN' },
          rebuild: { type: 'boolean', default: false, description: 'перезапустить build и deploy даже при status=success' },
          build_job: { type: 'string', description: 'имя build-джобы (по умолчанию build_image или buildJob из конфига проекта)' },
        },
        required: ['query'],
      },
      call: (ctx, a) => withRepoHost(ctx, () => cmdDeploy(ctx.g, ctx.repo, [a.query, a.slot], {
        json: true, asObject: true, quiet: true, yes: true,
        rebuild: Boolean(a.rebuild), buildJob: a.build_job || ctx.cfg.buildJob, onTick: ctx.notify,
      })),
    },
  },
  fromAction(conflictAction),
  fromAction(ciFixAction),
  fromAction(threadsAction),
  fromAction(reviewAction),
  fromAction(analyzeAction),
  fromAction(implementAction),
  fromAction(urgentFixAction),
  {
    name: 'jira',
    usage: 'jira [mine|<KEY>|show <KEY>|search "<JQL>"|move <KEY> <статус>|sprint <KEY> <спринт|backlog>|comment <KEY> <текст>|--file|field <KEY> "<поле>" [значение] [--append]|parent <KEY> <EPIC>|attach <KEY> [файл...]|attach get <KEY> [имя]|create <ПРОЕКТ> <тип> <summary> [--parent --sprint --assignee --team --set "<поле>=<знач>"]|link <KEY> <тип> <KEY2>|delete <KEY>|board <ПРОЕКТ> [--jql "<условие>"]|history <KEY>]',
    description: 'Задачи Jira: список с фильтрами, одна задача с комментариями, поиск по JQL, смена статуса и спринта, комментарий, чтение и запись (или дописывание) любого поля, родитель-эпик, вложения (список, аплоад, выгрузка), создание с эпиком, спринтом и исполнителем, связь и удаление задачи',
    example: 'fsh jira mine --sprint current --component Frontend',
    run: (ctx, args, opts) => cmdJira(ctx, args, opts),
    mcp: {
      description: 'Прочитать Jira: без аргументов или с mine — открытые задачи на текущем пользователе; с ключом (FD-7647) — задача целиком с описанием и комментариями. Только чтение.',
      inputSchema: {
        type: 'object',
        properties: { key: { type: 'string', description: 'ключ задачи (FD-7647) или mine' } },
      },
      call: (ctx, a) => cmdJira(ctx, [a.key], { json: true, asObject: true }),
    },
  },
  {
    name: 'task',
    usage: 'task start <KEY> | task push [KEY] [--target <ветка>] | task submit [KEY] [--status <имя>] [--keep-draft] | task judge [KEY]',
    description: 'Взять задачу в работу (ветка feature/<KEY> от целевой), запушить её с открытием MR, отправить в ревью команде, показать приёмку судьи',
    example: 'fsh task start FD-7719',
    run: (ctx, args, opts) => cmdTask(ctx, args, opts),
    mcp: {
      // submit намеренно вне MCP: он пишет в общий канал Mattermost, а MCP-вызовы идут
      // с yes:true мимо человека. Отправка в ревью — решение человека (CLI/TUI).
      description: 'start: читает задачу Jira и ставит рабочее дерево на ветку по шаблону проекта (по умолчанию feature/<KEY>), создавая её от целевой ветки. push: пушит текущую ветку в origin и открывает MR в целевую ветку (по умолчанию dev), либо возвращает уже открытый. judge: судья сверяет дифф ветки с текстом задачи и возвращает вердикт (совет, ничего не блокирует). start и push меняют git-репозиторий и GitLab.',
      inputSchema: {
        type: 'object',
        properties: {
          sub: { type: 'string', enum: ['start', 'push', 'judge'] },
          key: { type: 'string', description: 'ключ задачи (FD-7719); для push/judge необязателен, берётся из имени ветки' },
          target: { type: 'string', description: 'целевая ветка MR, по умолчанию dev' },
          dir: { type: 'string', description: 'каталог репозитория' },
        },
        required: ['sub'],
      },
      call: (ctx, a) => cmdTask(ctx, [a.sub, a.key].filter(Boolean), {
        json: true, asObject: true, yes: true, target: a.target, projectDir: a.dir,
      }),
    },
  },
  {
    name: 'growthbook',
    usage: 'growthbook [list|get <id>|create <id> <on|off>|toggle <id> <on|off>|set <id> <значение>|delete <id>|help]',
    description: 'Фича-флаги GrowthBook: список, один флаг, создание, включение/выключение в окружении, дефолтное значение, удаление; help — примеры, ключ, хост и тело create',
    example: 'fsh growthbook toggle new-onboarding on --env production\n  fsh growthbook create new-onboarding off -y\n  fsh growthbook help',
    run: (ctx, args, opts) => cmdGrowthBook(ctx, args, opts),
    mcp: {
      description: 'Фича-флаги GrowthBook. list/get — только чтение; create создаёт boolean-флаг, toggle включает или выключает флаг в окружении, set меняет дефолтное значение (из поля default) во всех окружениях, delete удаляет флаг необратимо (меняет продакшен-поведение приложения).',
      inputSchema: {
        type: 'object',
        properties: {
          sub: { type: 'string', enum: ['list', 'get', 'create', 'toggle', 'set', 'delete'] },
          id: { type: 'string', description: 'идентификатор флага' },
          state: { type: 'string', enum: ['on', 'off'] },
          env: { type: 'string', description: 'окружение, дефолт из конфига' },
          type: { type: 'string', description: 'тип значения: boolean, string, number, json' },
          default: { type: 'string', description: 'дефолтное значение флага' },
        },
      },
      call: (ctx, a) => cmdGrowthBook(ctx, [a.sub ?? 'list', a.id, a.sub === 'set' ? a.default : a.state].filter((x) => x != null), {
        json: true, asObject: true, yes: true, env: a.env, type: a.type, default: a.default,
      }),
    },
  },
  {
    name: 'commit',
    usage: 'commit [--agent]',
    description: 'Сформировать и сделать коммит по паттерну (агент, без push)',
    example: 'fsh commit --agent cco',
    run: (ctx, args, opts) => {
      const agent = opts.agent || ctx.cfg.agent;
      return cmdCommit(args, {
        agent,
        projectDir: opts.projectDir,
        json: opts.json,
        yes: opts.yes,
        dryRun: opts.dryRun,
        cfg: ctx.cfg,
      });
    },
    mcp: {
      description: 'Агент изучает git diff, формирует сообщение коммита по паттерну проекта (.llm-commit-pattern или встроенный) и коммитит все изменения. Push не делает. Меняет локальный git-репозиторий.',
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'каталог репозитория (по умолчанию текущий)' },
          agent: { type: 'string', description: 'профиль агента из конфига (cc, ccq, cco, ccd, opencode, agy)' },
        },
      },
      call: (ctx, a) => {
        const agent = a.agent || ctx.cfg.agent;
        return cmdCommit([], {
          json: true, asObject: true, quiet: true, yes: true,
          agent, projectDir: a.dir, cfg: ctx.cfg,
        });
      },
    },
  },
  {
    name: 'flow',
    usage: 'flow [list|show <имя>]',
    description: 'Сценарии работы: пошаговые протоколы для агента (взять задачу, запушить, заполнить поля Jira)',
    example: 'fsh flow show take-task',
    run: (ctx, args, opts) => cmdFlow(args, opts, ctx),
    mcp: {
      description: 'Сценарии работы: list — список протоколов с описаниями, show <имя> — полный текст протокола (пошаговая инструкция с командами fsh). Только чтение.',
      inputSchema: {
        type: 'object',
        properties: {
          sub: { type: 'string', enum: ['list', 'show'] },
          name: { type: 'string', description: 'имя сценария, например take-task' },
        },
      },
      call: (ctx, a) => cmdFlow([a.sub ?? 'list', a.name].filter(Boolean), { json: true, asObject: true }, ctx),
    },
  },
  {
    name: 'init',
    usage: 'init [everywhere] [--check] [--project-dir <dir>]',
    description: 'Поставить в проект скилл fsh (.claude/skills/fsh) и разрешение на запуск; everywhere — обновить во всех каталогах из init-dirs.json рядом с конфигом fsh; --check сверяет с реестром',
    example: 'fsh init --project-dir ~/Projects/fitstars-frontend',
    run: (ctx, args, opts) => {
      if (args[0] === 'everywhere' && args.length === 1) return cmdInitEverywhere(COMMANDS, opts);
      if (args.length) throw new CliError(`Неизвестные аргументы init: ${args.join(' ')}. Есть только: init everywhere.`, 1, 'usage');
      return cmdInit(COMMANDS, ctx, opts);
    },
  },
  {
    name: 'doctor',
    usage: 'doctor [--daemon] [--auto]',
    description: 'Самодиагностика: glab, конфиг, API, git, агенты; --auto — проверка перед отъездом',
    example: 'fsh doctor',
    run: (ctx, args, opts) => cmdDoctor({
      repo: opts.repo || ctx.cfg.repo,
      host: opts.host || ctx.cfg.host,
      projectDir: opts.projectDir || ctx.cfg.projectDir,
      json: opts.json,
      daemon: opts.daemon,
      auto: opts.auto,
      commands: COMMANDS,
    }),
    mcp: {
      description: 'Самодиагностика: glab, конфиг, доступ к API, git-репозиторий, наличие агентов. Только чтение.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      call: (ctx) => cmdDoctor({ repo: ctx.cfg.repo, host: ctx.cfg.host, projectDir: ctx.cfg.projectDir, json: true, asObject: true, commands: COMMANDS }),
    },
  },
  {
    name: 'mm',
    usage: 'mm [login <логин>|whoami|channels [строка]|post <сценарий|канал|@ник> "<текст>"|review [KEY]|reply <KEY|permalink> "<текст>"|thread <permalink> [--last N] [--since <дата>]|search "<слова>"|react <permalink> <эмодзи>|edit <permalink> "<текст>"|delete <permalink>]',
    description: 'Сообщения в Mattermost от своего имени: вход по паролю, проверка сессии, поиск канала, отправка в канал или в личку (@ник) с permalink поста в ответе (--wait сразу ставит fsh wait на ответ), сценарий «задача уехала в ревью», ответ в тред задачи, чтение треда по ссылке (хвост --last, свежее --since), поиск постов по словам во всех своих каналах, реакция на пост, правка и удаление своего поста',
    example: 'fsh mm review FD-7655 --dry-run',
    run: (ctx, args, opts) => cmdMM(ctx, args, { deep: true, ...opts }),
    // MCP-инструмента намеренно нет: запись в общий чат не должна уходить мимо человека,
    // а вызовы из MCP идут с yes: true.
  },
  {
    name: 'inbox',
    usage: 'inbox [mattermost|jira|gmail|calendar|usage] | inbox read <gmail|jira> [--before <мс>] | inbox dismiss <id> | inbox open <источник|ссылка>',
    description: 'Входящие одним списком: непрочитанное в Mattermost и Gmail, чужие правки и комментарии в моих задачах Jira, встречи на сегодня с напоминаниями, лимиты Claude; read — отметить прочитанным, dismiss — закрыть напоминание, open — открыть в рабочем профиле Chrome',
    example: 'fsh inbox jira calendar --json',
    run: (ctx, args, opts) => cmdInbox(ctx, args, opts),
  },
  {
    name: 'google',
    usage: 'google login',
    description: 'Вход в Google для fsh inbox: почта и календарь; токен ложится в keychain',
    example: 'fsh google login',
    run: (ctx, args, opts) => cmdGoogle(ctx, args, opts),
  },
  {
    name: 'ask',
    usage: 'ask "<вопрос>" [--run <id>]',
    description: 'Мастер по самому fsh: разбирает упавший ран и отвечает на вопросы об инструменте',
    example: 'fsh ask "почему conflict упал на judge_rejected"',
    // Без withProject намеренно: спрашивают как раз тогда, когда repo/host могли и не настроиться.
    run: (ctx, args, opts) => cmdAsk(ctx, args, opts),
  },
  {
    name: 'agent-guide',
    usage: 'agent-guide',
    description: 'Полная инструкция для AI-агентов (что читать первой)',
    example: 'fsh agent-guide',
    run: (ctx) => cmdAgentGuide(COMMANDS, { projectDir: ctx.cfg?.projectDir }),
    mcp: {
      description: 'Полная инструкция по работе с fsh: команды, флаги, JSON-схемы, коды ошибок. Вызови первой, если не знаешь, как работать с инструментами.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      call: (ctx) => ({ ok: true, guide: buildAgentGuide(COMMANDS, { projectDir: ctx.cfg?.projectDir }) }),
    },
  },
  {
    name: 'prompts',
    usage: 'prompts list|show <имя>|check|edit <имя>',
    description: 'Промпты действий: где лежат, что внутри, всё ли цело',
    example: 'fsh prompts show actions/conflict --for !2547',
    run: (ctx, args, opts) => cmdPrompts(ACTIONS, args, opts, ctx),
  },
  {
    name: 'config',
    usage: 'config init|show|get <ключ>|migrate|agent [имя]',
    description: 'Настроить/показать конфиг, одно значение (get repo|host|dir|project|targetBranch|branchPattern), перевести на v2 или выбрать активного агента',
    example: 'fsh config get repo\n  fsh config agent opencode',
    run: (ctx, args, opts) => cmdConfig(args, opts, ctx.cfg),
  },
  {
    name: 'watch',
    usage: 'watch [install] [--daemon]',
    description: 'Мои MR с прошлого опроса: новые треды ко мне, конфликт, отставание через порог — сообщение на MR в Telegram с кнопкой resolve-all; --daemon крутит опрос по всем проектам, install печатает юнит автозапуска',
    example: 'fsh watch --daemon',
    // Демон ходит по всем проектам конфига сам, поэтому withProject ему не нужен.
    run: (ctx, args, opts) => (args[0] === 'install'
      ? cmdWatchInstall(ctx, opts)
      : opts.daemon
        ? daemon('watch', (log) => cmdWatchDaemon(opts, { beat: () => mark('watch'), log }))
        : withProject(ctx, () => cmdWatch(ctx, { json: opts.json }))),
  },
  {
    name: 'wait',
    usage: 'wait add mm <permalink>|jira <KEY>|mr <ссылка|group/proj!iid|!iid> [--until merged|approved|pipeline|comment] [--from ник] [--note текст] [--continue] | list | rm <id>',
    description: 'Жду ответа до конца дня: тред Mattermost, комментарии задачи Jira или событие MR (влит, одобрен, пайплайн закончился, новый комментарий; закрытое MR будит любое). Ответ пришёл — Telegram и пункт снят; день сменился — снят молча. С --continue ждёт до 14 дней, тред bb лежит в разделе «⏳ Ждёт ответа», и ответ сам продолжает его. Проверяет демон watch (fsh up)',
    example: 'fsh wait add mm https://mm.example.com/fitstars/pl/<id> --from j.doe',
    run: async (ctx, args, opts) => {
      const r = await cmdWait(ctx, args, opts);
      if (opts.json) console.log(JSON.stringify(r, null, 2));
      else renderWait(r);
      return r;
    },
  },
  {
    name: 'question',
    usage: 'question "<вопрос>" [--option "<вариант>" …] [--default <номер варианта>] [--hours <часов>]',
    description: 'Спросить владельца в Telegram и дождаться ответа: варианты кнопками или свой текст ответом на сообщение. Срок вышел - берётся вариант --default, без него ошибка no_answer. Ответ печатается в stdout. Кнопки слушает fsh bot (fsh up)',
    example: 'fsh question "Показывать баннер гостям?" --option "Да" --option "Нет" --default 2 --hours 4',
    // Без MCP: вызов висит до ответа человека, часами.
    run: (ctx, args, opts) => cmdQuestion(ctx, args, opts),
  },
  {
    name: 'epic',
    usage: 'epic list | epic add <ветка> <KEY[=KEY бэка]> … | epic remove <ветка>',
    description: 'Ветки эпиков для fsh up --auto: одобренные MR он вливает в такую ветку сам, по порядку задач и после парного бэка, а MR, которые целиком вошли в сборку, закрывает. Главные ветки (dev, master, main, stage, prod) завести нельзя',
    example: 'fsh epic add feature/FD-9535 FD-9554 FD-9555=FD-9600 -P fitstars-frontend',
    // Без MCP: список решает, куда режим вливает без человека, его ведёт человек.
    run: (ctx, args, opts) => cmdEpic(ctx, args, opts),
  },
  {
    name: 'queue',
    usage: 'queue [list|clear]',
    description: 'Очередь заданий watcher: что требует работы (исполнителя пока нет — запускает человек)',
    example: 'fsh queue',
    run: (ctx, args, opts) => cmdQueue(ctx, args, opts),
  },
  {
    name: 'worktrees',
    usage: 'worktrees [list|gc] [--sizes] [--older-than N] [--dry-run]',
    description: 'Временные каталоги worktree: список, возраст, статус и очистка',
    example: 'fsh worktrees list\n  fsh worktrees gc --dry-run',
    run: (ctx, args, opts) => cmdWorktrees(ctx, args, opts),
    mcp: {
      description: 'Список временных каталогов worktree, их статус (run-alive, run-done, orphan, task) и возраст. Только чтение.',
      inputSchema: {
        type: 'object',
        properties: {
          sizes: { type: 'boolean', description: 'Считать ли размер каталогов на диске' },
        },
        additionalProperties: false,
      },
      call: (ctx, a) => cmdWorktrees(ctx, ['list'], { ...a, json: true, asObject: true }),
    },
  },
  {
    name: 'worker',
    usage: 'worker [--once] [--concurrency N]',
    description: 'Обработчик очереди заданий: параллельное выполнение действий',
    example: 'fsh worker --once\n  fsh worker --concurrency 3',
    run: (ctx, args, opts) => cmdWorker(ctx, args, opts),
  },
  {
    name: 'runs',
    usage: 'runs [show <runId>]',
    description: 'Архив ранов действий: состояние, код ошибки, worktree; show — подробности рана',
    example: 'fsh runs show conflict-m1a2b-3c4d',
    run: (ctx, args, opts) => cmdRuns(ctx, args, opts),
    mcp: {
      description: 'Архив запусков действий: id, действие, цель, состояние (running/failed/done), код ошибки. show <runId> — ошибка, worktree, сессия, артефакты, хвост журнала. id упавшего рана нужен для retry/resume/ask. Только чтение.',
      inputSchema: {
        type: 'object',
        properties: {
          sub: { type: 'string', enum: ['list', 'show'], default: 'list' },
          run: { type: 'string', description: 'id рана (для show)' },
        },
        additionalProperties: false,
      },
      call: (ctx, a) => cmdRuns(ctx, [a.sub ?? 'list', a.run].filter(Boolean), { json: true, asObject: true }),
    },
  },
  {
    name: 'retry',
    usage: 'retry <runId>',
    description: 'Повторить упавший ран с нуля: то же действие и цель, новый worktree и сессия',
    example: 'fsh retry conflict-m1a2b-3c4d',
    run: (ctx, args, opts) => cmdRetry(ctx, args, opts),
    mcp: {
      description: 'Повторить действие по упавшему рану с нуля: то же действие и та же цель, новый worktree и новая сессия агента. Меняет код и GitLab. runId берётся из fsh runs.',
      inputSchema: {
        type: 'object',
        properties: { run: { type: 'string', description: 'id упавшего рана' } },
        required: ['run'],
      },
      call: (ctx, a) => cmdRetry(ctx, [a.run], { json: true, asObject: true, quiet: true, yes: true, onTick: ctx.notify }),
    },
  },
  {
    name: 'resume',
    usage: 'resume <runId> [--message <текст>]',
    description: 'Продолжить упавший ран: тот же worktree и сессия агента, затем приёмка и push',
    example: 'fsh resume conflict-m1a2b-3c4d --message "поправил версию пакета"',
    // MCP-инструмента намеренно нет: resume спавнит агента и пушит по устаревшему
    // контексту, а MCP-вызовы идут с yes: true мимо человека.
    run: (ctx, args, opts) => cmdResume(ctx, args, opts),
  },
  {
    name: 'publish',
    usage: 'publish <runId> [--dry-run]',
    description: 'Доопубликовать упавший на push/build ран: работа агента и вердикт судьи уже есть, повторный запуск не нужен',
    example: 'fsh publish implement-muciom5o-8s41 --dry-run',
    // MCP-инструмента намеренно нет: publish пишет в GitLab по решению человека,
    // а MCP-вызовы идут с yes: true мимо него.
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdPublish(ctx, args, opts)),
  },
  {
    name: 'revise',
    usage: 'revise <runId> [--message <текст>]',
    description: 'Доделать ран в той же сессии агента (кнопка Revise из Telegram), потом заново судья',
    example: 'fsh revise conflict-m1a2b-3c4d --message "поправь обработку ошибки"',
    // Без MCP: спавнит агента и пишет по решению человека, как resume/publish.
    run: (ctx, args, opts) => withRepoHost(ctx, () => cmdRevise(ctx, args, opts)),
  },
  {
    name: 'bot',
    usage: 'bot',
    description: 'Telegram-бот (long-polling): /mrs /watch /status /run и кнопки Approve/Revise/Reject. Запускать вручную или из юнита, как watch --daemon',
    example: 'fsh bot',
    // Демон ходит по конфигу сам; MCP-инструмента нет — бот и есть поверхность человека.
    run: (ctx, args, opts) => daemon('bot', (log) => cmdBot(opts, { beat: () => mark('bot'), log })),
  },
  {
    name: 'up',
    usage: 'up [install|status|log [дней]] [--auto] [--dry-run]',
    description: 'Бот, демон watch и qa-bot на переднем плане одной командой; токен Telegram из ~/.tg_fs_harness_bot; раз в час fast-forward главных веток репозиториев из branchSync.repos; на старте fsk sync в репозиториях из skillSync.repos; Ctrl+C гасит всё. install печатает юнит автозапуска для up --auto, status говорит, жив ли каждый процесс и что в очереди, log - события up --auto за сегодня или последние N дней (хранятся 7)',
    example: 'fsh up',
    run: (ctx, args, opts) => {
      if (args[0] === 'install') return cmdWatchInstall(ctx, opts, 'up');
      if (args[0] === 'status') return cmdUpStatus(opts);
      if (args[0] === 'log' && args.length <= 2) {
        const days = Number(args[1] ?? 1);
        if (!Number.isInteger(days) || days < 1) throw new CliError('Использование: fsh up log [сколько последних дней показать].', 1, 'usage');
        return console.log(readUpLog({ days }) || 'Событий нет.');
      }
      // Опечатка в подкоманде не должна поднимать второй комплект демонов.
      if (args.length) throw new CliError(`Неизвестные аргументы up: ${args.join(' ')}. Есть install, status и log.`, 1, 'usage');
      return cmdUp(opts, {
        ...(opts.auto && !opts.dryRun ? { log: upLog('up', console.error) } : {}),
        beat: (extra) => mark('up', extra),
        prepare: () => prepareQueue(STATE_ROOT),
        behind: behindMaster,
        branchRepos: ctx.cfg.branchSync.repos,
        skillRepos: ctx.cfg.skillSync.repos,
        restartBackoffSeconds: ctx.cfg.mentions?.restartBackoffSeconds,
        mentions: ctx.cfg.mentions,
        // Живая проверка белого списка и сессии чата — только для --dry-run перед отъездом.
        probeMentions: async (allowed) => {
          const mm = ctx.mm();
          const me = await mm.me();
          const users = allowed.length ? await mm.usersByUsernames(allowed) : [];
          const known = new Set(users.map((u) => u.username));
          return { me, unknown: allowed.filter((n) => !known.has(n)) };
        },
        notify: async (text) => {
          toastOwner(text);
          const t = getTelegramTarget(ctx.cfg);
          if (t) await postTelegram(t, text);
        },
      });
    },
  },
  {
    name: 'qa-bot',
    usage: 'qa-bot',
    description: 'Бот тестировщика в личке Mattermost: контекст задачи Jira, ответы по коду и флагам (агент только читает), тег при багах, деплой на dev',
    example: 'fsh qa-bot',
    run: (ctx, args, opts) => daemon('qa-bot', (log) => cmdQaBot(opts, { beat: () => mark('qa-bot'), log })),
  },
  {
    name: 'mentions',
    usage: 'mentions [--daemon]',
    description: 'Упоминания владельца в Mattermost: вопрос — ответ агента по задаче, просьба выкатить или срочно починить — только от логинов из mentions.allowed, остальное — реакция; без --daemon один проход',
    example: 'fsh mentions --daemon',
    // Без MCP: слушатель отвечает в чат от имени человека, запускать его решает человек.
    // notify собирается здесь, как у up: ctx.notify приходит только из MCP, а слушателя
    // поднимает CLI — без этой строки алерты про протухший токен не доехали бы ни до кого.
    // runFix — мост до действия urgent-fix: без него каждая срочная правка кончалась бы
    // ошибкой и ответом «не смог». Запись urgent-fix в COMMANDS есть ради resume/retry
    // и кнопок бота, руками её не зовут (нужен пост из чата).
    run: (ctx, args, opts) => daemon('mentions', (log) => cmdMentions(ctx, args, opts, {
      log,
      auto: process.env.FS_HARNESS_AUTO === '1',
      beat: () => mark('mentions'),
      toast: toastOwner,
      notify: async (text) => {
        const t = getTelegramTarget(ctx.cfg);
        if (t) await postTelegram(t, text);
      },
      runFix: makeRunFix(ctx, opts),
    })),
  },
  {
    name: 'auto',
    usage: 'auto <KEY> | status [KEY] | stop <KEY> | pause | resume',
    description: 'Сквозной автомат жизненного цикла задачи: от Jira до MR, CI и тредов',
    example: 'fsh auto FD-7647',
    // Без MCP: запуск и остановка автомата — решение человека.
    // pause/resume без withProject: выключатель должен работать при любом конфиге.
    run: (ctx, args, opts) => (['pause', 'resume'].includes(args[0])
      ? cmdAuto(ctx, args, opts)
      : withProject(ctx, () => cmdAuto(ctx, args, opts))),
  },
  {
    name: 'resolve-all',
    usage: 'resolve-all [mr...] [--dry-run] [--concurrency N] [--manual]',
    description: 'Все мои открытые MR параллельно: обновить от target, решить конфликты, разобрать треды, отписать в тред задачи в Mattermost',
    example: 'fsh resolve-all --dry-run',
    // Без MCP: пакетная пишущая команда, запуск — решение человека, как auto и publish.
    run: (ctx, args, opts) => withProject(ctx, () => cmdResolveAll(ctx, { ...opts, only: args })),
  },
  {
    name: 'tui',
    usage: 'tui',
    description: 'Полноэкранный режим: MR, задачи, раны и запуск действий с клавиши',
    example: 'fsh tui',
    run: (ctx, args, opts) => withProject(ctx, () => startTUI(ctx, opts)),
  },
  {
    name: 'mcp',
    usage: 'mcp',
    description: 'MCP-сервер (stdio): инструменты для AI-клиентов',
    example: 'claude mcp add fs-harness -- fsh mcp',
    run: async () => (await import('./mcp.js')).runMCPServer(),
  },
];

// Одна декларация действия → CLI-команда и MCP-инструмент. Руками их не пишут:
// два ручных вызова расходятся, а движок у них один.
export function fromAction(spec) {
  const a = spec.action;
  const optsFor = (ctx, opts, agent) => ({
    ...opts,
    agent,
    projectDir: opts.projectDir || ctx.cfg.projectDir,
    cfg: ctx.cfg,
  });
  return {
    ...spec,
    run: (ctx, args, opts) => withRepoHost(ctx, () => {
      const agent = opts.agent || ctx.cfg.agent || a.agent.default;
      return runActionCLI(spec, ctx, args, { ...optsFor(ctx, opts, agent), agentExplicit: Boolean(opts.agent) });
    }),
    mcp: {
      description: a.mcpDescription,
      inputSchema: a.inputSchema,
      call: (ctx, args) => withRepoHost(ctx, () => {
        const agent = args.agent || ctx.cfg.agent || a.agent.default;
        return runActionCLI(spec, ctx, [args.query], {
          ...optsFor(ctx, { json: true, asObject: true, quiet: true, yes: true }, agent),
          agentExplicit: Boolean(args.agent),
          onTick: ctx.notify,
        });
      }),
    },
  };
}

// Из ACTIONS TUI строит кнопки, а будущий HTTP — роуты.
export const ACTIONS = COMMANDS.filter((c) => c.kind === 'action');

export function findCommand(name) {
  return COMMANDS.find((c) => c.name === name) || null;
}

// Команды, которым нужны repo и host из конфига, оборачиваются этим гардом:
// без настроенного repo/host — понятная ошибка вместо «projects//merge_requests».
export function withProject(ctx, fn) {
  if (!ctx.repo || !ctx.cfg.host) {
    const known = Object.keys(ctx.cfg.projects ?? {});
    throw new CliError(
      `У проекта${ctx.cfg.activeProject ? ` "${ctx.cfg.activeProject}"` : ''} не заполнены repo или host. ` +
        `Поправь конфиг (fsh config show)${known.length > 1 ? `, выбери другой проект: -P ${known.join(' | ')}` : ''}, или передай -R <repo> --host <host>.`,
      1,
      'config_invalid',
    );
  }
  return fn();
}

// Старое имя оставлено алиасом: им пользуются записи реестра и внешние вызовы.
export const withRepoHost = withProject;

// Инструменты для MCP tools/list.
export function mcpTools(ctx) {
  return COMMANDS.filter((c) => c.mcp).map((c) => ({
    name: c.name,
    description: c.mcp.description,
    inputSchema: c.mcp.inputSchema,
    handler: (args) => c.mcp.call(ctx, args),
  }));
}
