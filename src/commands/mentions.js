import { CliError } from '../errors.js';
import { STATE_ROOT, isPaused } from '../pause.js';
import { expandHome } from '../config.js';
import { classifyMention, collectMentions, handleMention, loadState, saveState } from '../mentions.js';
import { runQaAgent, runQaDeploy, splitMessage } from './qa-bot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Токен сессии протух: слушатель не падает (иначе up погасил бы и разбор MR), а ждёт и пробует
// снова. Обновить токен без человека нельзя — об этом уходит строка в Telegram.
const TOKEN_PAUSE_MS = 15 * 60 * 1000;
const tokenDied = (err) => /отклонил токен \((401|403)\)/.test(err?.message ?? '');

// Сутки считаем по местному дню, а не по UTC: граница суток должна совпадать с рабочим днём.
const dayKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

// Слушатель упоминаний владельца: один проход без --daemon, иначе цикл раз в intervalSeconds.
export async function cmdMentions(ctx, args = [], opts = {}, deps = {}) {
  const cfg = ctx.cfg;
  const mentionsCfg = cfg.mentions ?? {};
  const {
    mm = ctx.mm(),
    log = console.log,
    notify = ctx.notify ?? (async () => {}),
    sleepImpl = sleep,
    stateRoot = STATE_ROOT,
    collect = collectMentions,
    classify = classifyMention,
    handle = handleMention,
    isPausedImpl = isPaused,
    agent = runQaAgent,
    deploy = runQaDeploy,
    runFix,
    now = () => Date.now(),
    cycles = opts.daemon ? Infinity : 1,
    intervalMs = (Number(mentionsCfg.intervalSeconds) || 300) * 1000,
    // Предохранитель: за один цикл разбирается не больше десяти постов, сколько бы их ни пришло.
    // Каждый пост — это вызов агента, и без потолка чужой флуд крутил бы его без конца.
    limit = 10,
  } = deps;

  const projectDir = opts.projectDir || expandHome(cfg.projectDir || process.cwd());
  const me = await mm.me();

  // Белый список задан логинами, а посты приходят с user_id: разрешаем логины один раз на старте.
  // Логина нет в Mattermost — это опечатка в конфиге, а не повод молча сузить список.
  const names = mentionsCfg.allowed ?? [];
  const users = names.length ? await mm.usersByUsernames(names) : [];
  const idByName = new Map(users.map((u) => [u.username, u.id]));
  const unknown = names.filter((n) => !idByName.has(n));
  if (unknown.length) {
    throw new CliError(`В Mattermost нет пользователей из mentions.allowed: ${unknown.join(', ')}.`, 1, 'config_invalid');
  }
  const allowed = new Set(names.map((n) => idByName.get(n)));

  const state = loadState(stateRoot);
  // Первый запуск не разгребает старую переписку: только то, что пришло после старта.
  if (!state.since) state.since = now();
  const save = () => saveState(stateRoot, state);
  const mark = (post, action) => {
    state.handled[post.id] = { at: now(), action };
    if (post.create_at > state.since) state.since = post.create_at;
    save();
  };

  const maxFixes = Number(mentionsCfg.maxFixesPerDay) || 0;
  const fixesToday = () => Object.values(state.handled)
    .filter((h) => h?.action === 'urgent-fix' && dayKey(h.at ?? 0) === dayKey(now())).length;

  // Суточный лимит живёт здесь, а не в самом действии: состоянием чата владеет слушатель.
  // Запись в handled идёт до запуска агента — обрыв на середине фикса не должен давать
  // лишнюю попытку сверх лимита.
  const enqueueFix = async ({ post, intent }) => {
    if (fixesToday() >= maxFixes) {
      throw new CliError(`Лимит срочных фиксов на сегодня исчерпан (${maxFixes}).`, 1, 'limit_reached');
    }
    if (typeof runFix !== 'function') throw new CliError('Срочный фикс не подключён: нет deps.runFix.', 1, 'config_invalid');
    mark(post, 'urgent-fix');
    await runFix({ post, intent, cfg, projectDir });
  };

  const reply = async (post, text) => {
    for (const chunk of splitMessage(text)) {
      await mm.post(post.channel_id, chunk, { rootId: post.root_id || post.id });
    }
  };

  log(`👀 Слушатель упоминаний @${me.username}: раз в ${Math.round(intervalMs / 1000)}с, каталог ${projectDir}`);
  log(`✍️ Правки и деплой по просьбе: ${names.length ? names.join(', ') : 'никому (mentions.allowed пуст)'}`);

  let stopped = false;
  const stop = () => { stopped = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let cycle = 0;
  let handledCount = 0;
  try {
    while (!stopped && cycle < cycles) {
      cycle++;
      // Ответ самим стоп-файлом не нужен: пишущие ветки проверяют его сами (handleMention).
      // Зовём его здесь ради ошибки stat — сбой выключателя должен ронять цикл, а не проходить
      // незамеченным внутри разбора одного поста.
      isPausedImpl(stateRoot);

      let posts;
      try {
        posts = await collect(mm, { me, since: state.since, handled: state.handled, limit });
      } catch (err) {
        if (!tokenDied(err)) throw err;
        log(`Mattermost: ${err.message}`);
        await notify(`fsh mentions: чат отвалился — нужен \`fsh mm login\`. ${err.message}`);
        await sleepImpl(TOKEN_PAUSE_MS);
        continue;
      }

      for (const post of posts) {
        if (stopped) break;
        try {
          const intent = await classify(post.message ?? '', { runAgent: agent, cwd: projectDir });
          const res = await handle(post, intent, {
            cfg, mm, me, allowed, projectDir, enqueueFix, stateRoot, jira: ctx.jira, agent, deploy,
          });
          mark(post, res.action);
        } catch (err) {
          if (err?.code === 'limit_reached') {
            await reply(post, 'Сегодня уже взял максимум срочных правок. Беру в очередь, но руками быстрее.');
            await notify(`fsh mentions: ${err.message} Пост ${post.id} поставлен в очередь.`);
            mark(post, 'limit');
          } else {
            log(`Пост ${post.id}: ${err.message}`);
            mark(post, 'failed');
          }
        }
        handledCount++;
      }

      if (!stopped && cycle < cycles) await sleepImpl(intervalMs);
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }

  return { ok: true, handled: handledCount, cycles: cycle };
}
