import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';

// Путь конфига не меняется вслед за именем пакета: рабочий файл уже лежит в gl-helper,
// и переезд молча осиротил бы его. Новый путь читается первым, если владелец его завёл.
export const CONFIG_PATHS = [
  path.join(homedir(), '.config', 'fs-harness', 'config.json'),
  path.join(homedir(), '.config', 'gl-helper', 'config.json'),
];
export const CONFIG_PATH = CONFIG_PATHS[1];

export const configPath = () => CONFIG_PATHS.find(existsSync) ?? CONFIG_PATH;

const PROJECT_DEFAULT = { repo: '', host: '', dir: '', agent: 'cc', buildJob: '', targetBranch: '', branchPattern: 'feature/{key}', checks: [], jira: { baseUrl: '', email: '', projectKey: '', componentField: 'Компонент', team: '' }, growthbook: { baseUrl: '', project: '', env: 'production' }, dict: { baseUrl: '' }, backend: null, stand: { url: '', shots: '' } };

export const DEFAULTS = {
  version: 2,
  activeProject: '',
  // Пустые значения — намеренно: инструмент не привязан к конкретному GitLab.
  // Заполняются через fsh config init, конфиг или env (GL_HELPER_REPO / GL_HELPER_HOST).
  projects: {},
  agentArgs: {
    claude: ['--dangerously-skip-permissions'],
  },
  // Агент — это программа плюс провайдер в env. Claude Code один и тот же, меняются
  // baseUrl, модели и ключ; keyFile читается в момент запуска, в конфиге ключей нет.
  agents: {
    cc: { bin: 'claude', args: ['--dangerously-skip-permissions'] },
    claude: { bin: 'claude', args: ['--dangerously-skip-permissions'] }, // прежнее имя cc
    ccq: {
      bin: 'claude',
      args: ['--dangerously-skip-permissions'],
      keyFile: '~/.alibaba_key',
      env: {
        ANTHROPIC_BASE_URL: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic',
        ANTHROPIC_MODEL: 'qwen3.8-max',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3.6-flash',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'qwen3.8-max',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen3.8-max',
        CLAUDE_CODE_SUBAGENT_MODEL: 'qwen3.7-max',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '983616',
      },
    },
    cco: {
      bin: 'claude',
      args: ['--dangerously-skip-permissions'],
      keyFile: '~/.openrouter_key',
      env: {
        ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
        ANTHROPIC_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'z-ai/glm-5.3-flash',
        CLAUDE_CODE_SUBAGENT_MODEL: 'z-ai/glm-5.3-flash',
      },
    },
    ccd: {
      bin: 'claude',
      args: ['--dangerously-skip-permissions'],
      keyFile: '~/.deepseek_key',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: 'deepseek-v4-pro',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro',
        CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash',
      },
    },
    // Планировщик задач: claude на opus с максимальным reasoning effort.
    opus: { bin: 'claude', args: ['--dangerously-skip-permissions', '--model', 'opus', '--effort', 'xhigh'], fallback: 'opencode' },
    // Профили уровней сложности (tiers ниже). fallback — профиль, на который ран уходит
    // при рейт-лимите: кончился лимит claude — задачу доделывает opencode.
    'opus-high': { bin: 'claude', args: ['--dangerously-skip-permissions', '--model', 'claude-opus-5-6', '--effort', 'high'], fallback: 'opencode' },
    // Рабочая лошадь автономного режима: opus 5.6 со средним reasoning effort.
    'opus-medium': { bin: 'claude', args: ['--dangerously-skip-permissions', '--model', 'claude-opus-5-6', '--effort', 'medium'], fallback: 'opencode' },
    'sonnet-xhigh': { bin: 'claude', args: ['--dangerously-skip-permissions', '--model', 'sonnet', '--effort', 'xhigh'], fallback: 'opencode' },
    'sonnet-low': { bin: 'claude', args: ['--dangerously-skip-permissions', '--model', 'sonnet', '--effort', 'low'], fallback: 'opencode' },
    'agy-high': { bin: 'agy', family: 'agy', args: ['--dangerously-skip-permissions', '--model', 'gemini-3.8-flash-high'] },
    'agy-low': { bin: 'agy', family: 'agy', args: ['--dangerously-skip-permissions', '--model', 'gemini-3.8-flash-low'] },
    // opencode — опционален: нет в PATH, мастер молча берёт cc. Фолбэк claude и исполнитель implement.
    opencode: { bin: 'opencode', family: 'opencode', args: ['run', '--auto', '-m', 'opencode-go/deepseek-v4.1-flash#max'] },
    // agy (Antigravity CLI) — запасной вариант, только по явному --agent.
    agy: { bin: 'agy', family: 'agy', args: ['--dangerously-skip-permissions'] },
    // gemini flash high через agy.
    gemini: { bin: 'agy', family: 'agy', args: ['--dangerously-skip-permissions', '--model', 'gemini-3.8-flash-high'] },
  },
  // Мастер по самому fsh (fsh ask, клавиша A в TUI). Профиль из agents.
  chat: { agent: 'opencode' },
  workspace: {
    root: '~/.local/state/fs-harness/worktrees',
    deps: { strategy: 'clone' },
    gcOlderThanDays: 7,
    keepFailedWorktree: true,
    cleanup: [],
  },
  // Журнал ранов: ретеншн по числу и возрасту
  journal: { maxRuns: 50, maxAgeDays: 30 },
  // Воркеры очереди: параллельное выполнение заданий из очереди
  workers: { enabled: false, concurrency: 2 },
  // Watcher: опрос по команде и фоновый демон (fsh watch --daemon). Все поля можно
  // переопределить на проект. 300 с, а не 60: один опрос большого репозитория занимает под
  // минуту, и на 60 демон опрашивал бы непрерывно. behindThreshold — с какого отставания
  // от target слать событие (срабатывает на переходе через порог).
  watch: { enabled: true, intervalSeconds: 300, behindThreshold: 10 },
  // fsh up раз в час подтягивает главные ветки (dev, master, main) этих репозиториев только
  // fast-forward. Пустой список — синхронизация выключена.
  branchSync: {
    repos: [
      '~/Projects/fitstars-frontend',
      '~/Projects/fitstars_health',
      '~/Projects/fitstars-api4',
      '~/Projects/fitstars-backend',
      '~/Projects/fs-admin-mcp',
    ],
  },
  // fsh up на старте зовёт в этих репозиториях fsk sync (скиллы из fsk.toml). Пустой список - выключено.
  skillSync: { repos: ['~/Projects/fitstars-frontend', '~/Projects/fitstars-nuxt'] },
  // Починка CI: сколько раз ci-fix возьмётся за один и тот же MR, прежде чем отдать его человеку.
  ci: { maxRetries: 2 },
  // Кросс-ревью (скилл my-review) перед пушем: порог, ниже которого правка его не ждёт.
  // Новый файл запускает его при любом размере — это решает сам src/cross-review.js.
  review: { minChangedLines: 30 },
  // Автоматизация сквозного цикла задачи (fsh auto / watch daemon --auto-execute).
  // enabled по умолчанию строго false: без явного включения ни одна задача не выполняется автоматически.
  automation: { enabled: false, autoStart: false, maxCostPerTask: 2.0, maxRetries: 3, maxSteps: 30 },
  // Слушатель упоминаний владельца в Mattermost (fsh mentions, fsh up --auto).
  // enabled — выключатель слушателя: false, и `fsh mentions` руками не стартует; `fsh up --auto`
  // поднимает его на время своих процессов через FS_HARNESS_AUTO.
  // allowed — логины MM, по чьей просьбе бот правит код и катит стенды; пустой список: не может
  // никто, режим остаётся только отвечающим. onVacationUntil и fallbackContact уходят в текст
  // отказа, maxFixesPerDay — потолок срочных фиксов в сутки.
  mentions: {
    enabled: false,
    intervalSeconds: 300,
    allowed: [
      'oksana', 'kirill.dmitriev', 'amkopyt', 'evgeniyzherelevich', 'emil.latypov',
      'anatoliy_konev', 'nata_lio', 'valeriya.lisitskaya', 'viktor.grishchenko',
    ],
    maxFixesPerDay: 10,
    // Срочный фикс идёт в origin без человека, поэтому агент у него свой и сильнее общего.
    fixAgent: 'opus-high',
    onVacationUntil: '2026-12-27',
    fallbackContact: '@emil.latypov',
    restartBackoffSeconds: [30, 60, 120, 300],
  },
  // Дела автономного режима (fsh up --auto). remindDays - через сколько рабочих дней тишины напомнить
  // ревьюеру, 0 - не напоминать. issue - чем заполнить задачу, которую завели по просьбе
  // из чата: тип для поломки и для остального, компонент; set - обязательные поля типа task, «Поле=значение».
  // tasks - какие из моих новых задач брать самому, условие JQL вроде `status = "К выполнению"`; пусто - не брать.
  // tasksPerDay - сколько таких задач начинать за сутки на все проекты.
  auto: { remindDays: 2, tasks: '', tasksPerDay: 2, issue: { bug: 'Bug', task: 'Task', component: '', set: [] } },
  // Флоу задачи в Jira для task start/submit. startStatus — куда start переводит задачу (пусто — не трогает);
  // requiredFields — поля, без которых submit не отправит в ревью; selfFields — поля-пользователи,
  // которые submit заполняет мной, если пусты; mrBlocks — заголовки, обязательные в описании MR.
  taskFlow: { startStatus: '', requiredFields: [], selfFields: [], mrBlocks: [] },
  // Пустой chat_id / bot_token — уведомления просто не шлются: интеграция необязательная.
  // approvals — гейт pre-push ждёт кнопку в Telegram, а не пушит сам.
  // allowed_user_ids пуст — бот не стартует: пустой список это «никто», не «все».
  telegram: { chat_id: '', bot_token: '', allowed_user_ids: [], approvals: false },
  // Сообщения в рабочие чаты от имени человека. channels — канал на сценарий: ключ сценария
  // (review) → id канала. reviewFormat — вид сообщения сценария review: title (заголовок и
  // ссылки списком) или links (две строки task и mr). Пусто — команда mm просто не настроена.
  mattermost: { baseUrl: '', channels: {}, reviewFormat: 'title' },
  // Судья сменный, и профиль выбирается на каждую роль отдельно: роли различаются
  // по цене на порядки. Список у роли — фолбэк: первый ответивший выигрывает.
  judge: {
    enabled: true,
    maxRevise: 1, // сколько раз судья может вернуть работу агенту на доделку
    profiles: {
      'opus-cli': { provider: 'cli', bin: 'claude', model: 'claude-opus-5-6', effort: 'xhigh' },
      'haiku-cli': { provider: 'cli', bin: 'claude', model: 'haiku', effort: 'medium' },
    },
    roles: {
      acceptance: ['opus-cli'],
      'task-acceptance': ['opus-cli'],
      'task-review': ['opus-cli'],
      'mr-review': ['opus-cli'],
      'ci-acceptance': ['opus-cli'],
      'model-pick': ['haiku-cli', 'opus-cli'],
    },
  },
  // Классификатор выбора из списка (src/classify.js). Роль без профиля — шаг выключен,
  // действие работает как раньше. minP — порог вероятности выбранного варианта.
  // stateLimit в символах; API режет вход около 32k токенов, это ~40000 символов кириллицы.
  // Выбор агента по сложности задачи Jira (src/tier.js). Работает, когда агент не задан
  // флагом --agent; классификатор не уверен — остаётся прежний выбор (agent из конфига).
  // plan — планировщик и читающие действия (analyze), exec — исполнитель.
  tiers: {
    enabled: true,
    uncertain: 'medium',
    map: {
      easy: { plan: 'sonnet-low', exec: 'sonnet-low' },
      medium: { plan: 'sonnet-xhigh', exec: 'sonnet-xhigh' },
      hard: { plan: 'opus', exec: 'opus-high' },
    },
  },
  classify: {
    minP: 0.8,
    timeoutMs: 3000,
    stateLimit: 8000,
    profiles: {
      jev: { baseUrl: 'https://openrouter.ai/api/alpha/decisions', model: '~typesafe/jev-latest', secret: 'openrouter' },
    },
    roles: { 'ci-failure': 'jev', 'thread-triage': 'jev', 'task-tier': 'jev' },
  },
};

// v1 → v2 в памяти. На диск ничего не пишется, пока владелец не скажет config migrate:
// старый конфиг обязан работать бесконечно.
export function migrateConfig(user) {
  if (user?.version === 2) return user;
  const { repo = '', host = '', projectDir = '', agent, jira, growthbook, dict, buildJob, targetBranch, checks, ...rest } = user ?? {};
  // Пустой v1 (конфига нет вовсе) не превращаем в проект-пустышку.
  if (!repo && !projectDir) return { version: 2, activeProject: '', projects: {}, ...rest };
  const name = path.basename(projectDir || '') || repo.split('/')[1] || repo;
  return {
    version: 2,
    activeProject: name,
    projects: {
      [name]: {
        repo,
        host,
        dir: projectDir,
        ...(agent ? { agent } : {}),
        ...(buildJob ? { buildJob } : {}),
        ...(targetBranch ? { targetBranch } : {}),
        ...(checks ? { checks } : {}),
        ...(jira ? { jira } : {}),
        ...(growthbook ? { growthbook } : {}),
        ...(dict ? { dict } : {}),
      },
    },
    ...rest,
  };
}

export function readRawConfig(file = configPath()) {
  const target = file || configPath();
  if (!target || !existsSync(target)) return null;
  try {
    return JSON.parse(readFileSync(target, 'utf8'));
  } catch (err) {
    throw new CliError(`Конфиг ${target} повреждён (${err.message}). Поправь или удали файл.`, 1, 'config_invalid');
  }
}

// Выбор активного проекта: -P > FS_HARNESS_PROJECT > проект каталога cwd > activeProject > единственный.
export function pickProject(cfgV2, { project, env = process.env, cwd } = {}) {
  const names = Object.keys(cfgV2.projects ?? {});
  const wanted = project || env.FS_HARNESS_PROJECT || projectByDir(cfgV2, cwd) || cfgV2.activeProject || (names.length === 1 ? names[0] : '');
  if (!wanted) return { name: '', project: { ...PROJECT_DEFAULT } };
  const found = cfgV2.projects?.[wanted];
  if (!found) {
    throw new CliError(
      `Проекта "${wanted}" нет в конфиге. Есть: ${names.join(', ') || '—'}.`,
      1,
      'config_invalid',
    );
  }
  return { name: wanted, project: { ...PROJECT_DEFAULT, ...found, jira: { ...PROJECT_DEFAULT.jira, ...(found.jira || {}) } } };
}

// Проект, в чьём репозитории лежит cwd. Корень берётся через --git-common-dir,
// поэтому worktree (вложенный или соседний) узнаётся как свой основной репозиторий.
export function projectByDir(cfgV2, cwd) {
  if (!cwd) return '';
  let root;
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    root = realpathSync(path.dirname(common));
  } catch {
    return '';
  }
  const same = (dir) => {
    try {
      return realpathSync(expandHome(dir)) === root;
    } catch {
      return false;
    }
  };
  return Object.entries(cfgV2.projects ?? {}).find(([, p]) => p.dir && same(p.dir))?.[0] ?? '';
}

// Проект конфига по пути репозитория в GitLab; repo: null - активный.
export function projectByRepo(cfg, repo) {
  if (!repo) return cfg.activeProject ?? '';
  return Object.entries(cfg.projects ?? {}).find(([, p]) => (p.repo || originOf(p.dir)?.repo) === repo)?.[0] ?? '';
}

// Резолв проекта и его связанного бэкенда.
export function resolveProject(cfgV2, name) {
  const opts = typeof name === 'object' && name !== null ? name : { project: name };
  const { name: resolvedName, project } = pickProject(cfgV2, opts);
  if (!resolvedName || !project.backend) {
    return { name: resolvedName, project, backend: null };
  }
  const backendName = project.backend;
  const backendProj = cfgV2.projects?.[backendName];
  if (!backendProj) {
    throw new CliError(
      `Поле projects.${resolvedName}.backend указывает на несуществующий проект "${backendName}".`,
      1,
      'config_invalid',
    );
  }
  if (backendProj.backend) {
    throw new CliError(
      `Цикл бэкенда: проект "${backendName}" сам имеет backend. Бэкенд не может иметь свой backend.`,
      1,
      'config_invalid',
    );
  }
  return {
    name: resolvedName,
    project,
    backend: {
      name: backendName,
      dir: expandHome(backendProj.dir || ''),
      repo: backendProj.repo || originOf(backendProj.dir)?.repo || '',
    },
  };
}

// Плоские поля (repo, host, projectDir, jira) — алиасы активного проекта:
// команды про мультипроектность не знают и знать не должны.
export function loadConfig(env = process.env, { project, file, cwd } = {}) {
  const targetFile = file || configPath();
  const raw = readRawConfig(targetFile);
  const v2 = migrateConfig(raw ?? {});
  const { name, project: p, backend } = resolveProject(v2, { project, env, cwd });
  const origin = p.repo && p.host ? null : originOf(p.dir);

  const cfg = {
    version: 2,
    configPath: targetFile,
    activeProject: name,
    projects: v2.projects ?? {},
    project: p,
    backend,
    repo: env.GL_HELPER_REPO || p.repo || origin?.repo || '',
    host: env.GL_HELPER_HOST || p.host || origin?.host || '',
    projectDir: p.dir,
    agent: p.agent,
    // Команды проверки проекта: их коды выхода уходят судье вместо слов агента.
    checks: p.checks ?? PROJECT_DEFAULT.checks,
    buildJob: p.buildJob,
    targetBranch: p.targetBranch,
    branchPattern: p.branchPattern || PROJECT_DEFAULT.branchPattern,
    jira: p.jira,
    growthbook: { ...PROJECT_DEFAULT.growthbook, ...(p.growthbook || {}) },
    dict: { ...PROJECT_DEFAULT.dict, ...(p.dict || {}) },
    // Адрес стенда ({n} - номер, у первого пусто) и команда снимков: пусто - после выкладки не снимаем.
    stand: { ...PROJECT_DEFAULT.stand, ...(p.stand || {}) },
    agentArgs: { ...DEFAULTS.agentArgs, ...(v2.agentArgs || {}) },
    agents: { ...DEFAULTS.agents, ...(v2.agents || {}) },
    workspace: {
      ...DEFAULTS.workspace,
      ...(v2.workspace || {}),
      deps: { ...DEFAULTS.workspace.deps, ...(v2.workspace?.deps || {}), ...(p.deps || {}) },
    },
    watch: { ...DEFAULTS.watch, ...(v2.watch || {}), ...(p.watch || {}) },
    branchSync: { ...DEFAULTS.branchSync, ...(v2.branchSync || {}) },
    skillSync: { ...DEFAULTS.skillSync, ...(v2.skillSync || {}) },
    ci: { ...DEFAULTS.ci, ...(v2.ci || {}), ...(p.ci || {}) },
    review: { ...DEFAULTS.review, ...(v2.review || {}), ...(p.review || {}) },
    automation: { ...DEFAULTS.automation, ...(v2.automation || {}), ...(p.automation || {}) },
    mentions: { ...DEFAULTS.mentions, ...(v2.mentions || {}), ...(p.mentions || {}) },
    auto: {
      ...DEFAULTS.auto,
      ...(v2.auto || {}),
      ...(p.auto || {}),
      issue: { ...DEFAULTS.auto.issue, ...(v2.auto?.issue || {}), ...(p.auto?.issue || {}) },
    },
    taskFlow: { ...DEFAULTS.taskFlow, ...(v2.taskFlow || {}), ...(p.taskFlow || {}) },
    telegram: { ...DEFAULTS.telegram, ...(v2.telegram || {}), ...(p.telegram || {}) },
    mattermost: {
      ...DEFAULTS.mattermost,
      ...(v2.mattermost || {}),
      ...(p.mattermost || {}),
      // Каналы сливаем, а не перекрываем: у проекта свой review поверх общих сценариев.
      channels: { ...(v2.mattermost?.channels || {}), ...(p.mattermost?.channels || {}) },
    },
    // Рабочий профиль Chrome и ссылки для fsh inbox open.
    inbox: v2.inbox,
    judge: {
      ...DEFAULTS.judge,
      ...(v2.judge || {}),
      profiles: { ...DEFAULTS.judge.profiles, ...(v2.judge?.profiles || {}) },
      roles: { ...DEFAULTS.judge.roles, ...(v2.judge?.roles || {}) },
    },
    tiers: {
      ...DEFAULTS.tiers,
      ...(v2.tiers || {}),
      map: { ...DEFAULTS.tiers.map, ...(v2.tiers?.map || {}) },
    },
    classify: {
      ...DEFAULTS.classify,
      ...(v2.classify || {}),
      profiles: { ...DEFAULTS.classify.profiles, ...(v2.classify?.profiles || {}) },
      roles: { ...DEFAULTS.classify.roles, ...(v2.classify?.roles || {}) },
    },
  };
  return cfg;
}

// Хост и путь репо из remote: ssh (git@host:g/r.git, ssh://git@host:22/g/r) и https.
export function parseRemote(url) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { host: m[1], repo: m[2] } : null;
}

// Незаданные repo/host берутся из origin проекта: адрес GitLab живёт только в git remote.
function originOf(dir) {
  if (!dir) return null;
  try {
    const url = execFileSync('git', ['-C', expandHome(dir), 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseRemote(url);
  } catch {
    return null;
  }
}

export function expandHome(p) {
  return p.startsWith('~') ? path.join(homedir(), p.slice(1)) : p;
}

export function writeDefaultConfig(file = CONFIG_PATH) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...DEFAULTS, projects: { '<имя-проекта>': PROJECT_DEFAULT } }, null, 2) + '\n');
  return file;
}

export function configInit() {
  const file = configPath();
  if (existsSync(file)) {
    throw new CliError(`Конфиг уже есть: ${file}. Отредактируй его или удали перед повторным init.`, 1, 'config_invalid');
  }
  return writeDefaultConfig(file);
}

export function writeMigrated(file = configPath()) {
  const target = file || configPath();
  const raw = readRawConfig(target);
  if (!raw) throw new CliError(`Конфига нет: ${target}. Сначала fsh config init.`, 1, 'config_invalid');
  if (raw.version === 2) return { file: target, already: true };
  copyFileSync(target, `${target}.v1.bak`);
  writeFileSync(target, JSON.stringify(migrateConfig(raw), null, 2) + '\n');
  return { file: target, backup: `${target}.v1.bak` };
}

// Запись выбранного агента в рабочий конфиг (поддерживает v1 и v2).
export function setConfigAgent(name, { file = configPath(), project } = {}) {
  const target = file || configPath();
  const raw = readRawConfig(target);
  if (!raw) throw new CliError(`Конфига нет: ${target}. Сначала fsh config init.`, 1, 'config_invalid');
  if (raw.version === 2) {
    const projName = project || raw.activeProject || Object.keys(raw.projects ?? {})[0];
    if (projName && raw.projects?.[projName]) {
      raw.projects[projName].agent = name;
    }
    raw.agent = name;
  } else {
    raw.agent = name;
  }
  writeFileSync(target, JSON.stringify(raw, null, 2) + '\n');
  return { file: target, agent: name };
}

