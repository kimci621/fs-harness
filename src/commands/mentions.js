import { CliError } from '../errors.js';
import { STATE_ROOT, isPaused } from '../pause.js';
import { expandHome } from '../config.js';
import { answeredIn, classifyMention, collectMentions, handleMention, loadState, saveState } from '../mentions.js';
import { autoWork } from '../auto-digest.js';
import { buildDigest } from '../digest.js';
import { runQaAgent, runQaDeploy, splitMessage } from './qa-bot.js';
import { permalink } from './mm.js';
import { hhmm } from '../auto-runner.js';
import { putJob } from '../auto-queue.js';
import { chatRef } from '../auto-chat.js';
import { truncate } from '../format.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Раз в сутки: без этой строки в Telegram онемевший бот неотличим от тихой недели.
const DIGEST_MS = 24 * 60 * 60 * 1000;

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
// Интервал опроса, как его видит демон. Одно место на всех: dry-run печатает это же число,
// иначе отчёт перед отъездом врал бы про null и 0.
export const intervalSecondsOf = (mentionsCfg = {}) => Number(mentionsCfg.intervalSeconds) || 300;

export async function cmdMentions(ctx, args = [], opts = {}, deps = {}) {
  const cfg = ctx.cfg;
  const mentionsCfg = cfg.mentions ?? {};
  const {
    env = process.env,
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
    // Поднят из fsh up --auto: владельца рядом нет, поэтому читаем и старые треды, а лимит пережидаем.
    auto = false,
    cycles = opts.daemon ? Infinity : 1,
    intervalMs = intervalSecondsOf(mentionsCfg) * 1000,
    // Предохранитель: за один цикл разбирается не больше десяти постов, сколько бы их ни пришло.
    // Каждый пост — это вызов агента, и без потолка чужой флуд крутил бы его без конца.
    limit = 10,
    // Отметка «жив» для fsh up status: после каждого удачного чтения чата.
    beat = () => {},
    // Тост владельцу, когда без него не обойтись; настоящий передаёт registry.
    toast = () => {},
  } = deps;

  // Выключатель слушателя. fsh up --auto поднимает его на время своих процессов (FS_HARNESS_AUTO),
  // поэтому автономный режим от этого флага не зависит.
  if (!mentionsCfg.enabled && env.FS_HARNESS_AUTO !== '1') {
    throw new CliError('Слушатель выключен: mentions.enabled в конфиге false. Включи его или подними режим целиком - `fsh up --auto`.', 1, 'config_invalid');
  }

  // Клиент создаём после выключателя: ctx.mm() лезет в keychain, и на машине без ключа
  // человек получил бы «нет ключа mattermost» вместо подсказки про mentions.enabled.
  const mm = deps.mm ?? ctx.mm({ auto: true });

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
  // Первый запуск отсчитывает сутки от себя: дайджест за пустое окно не нужен. Отметку пишем
  // сразу — иначе каждый перезапуск сдвигал бы окно и дайджест не ушёл бы никогда.
  if (!state.digestAt) {
    state.digestAt = now();
    save();
  }
  // Водораздел: since двигается только до последнего подряд разобранного поста. Пропустили один
  // (пауза) — всё, что пришло позже него, в since не попадает и вернётся следующим циклом.
  // Живёт ровно один цикл: иначе после resume окно так и росло бы от застрявшего since.
  let barrier = false;
  const mark = (post, action) => {
    const prev = state.handled[post.id];
    // Начатый срочный фикс не разжалуем: ветка и worktree могли быть созданы, слот суток занят,
    // даже если дальше фикс упал. Время берём прежнее — лимит считается по дню постановки.
    const final = prev?.action === 'urgent-fix' ? 'urgent-fix' : action;
    const entry = { at: prev?.at ?? now(), action: final };
    // Итог фикса дописан вторым шагом, а mark зовётся ещё раз после него: не затираем.
    if (prev?.fix) entry.fix = prev.fix;
    // Слот суток за упавшим фиксом остаётся, но в дайджесте он честно идёт в «не вышло».
    if (final !== action && action === 'failed') entry.failed = true;
    state.handled[post.id] = entry;
    // Пост разобран — из ждущих паузы он уходит, иначе дайджест считал бы его вечно.
    toldAboutPause.delete(post.id);
    if (!barrier && post.create_at > state.since) state.since = post.create_at;
    save();
  };

  const maxFixes = Number(mentionsCfg.maxFixesPerDay) || 0;
  const fixesToday = () => Object.values(state.handled)
    .filter((h) => h?.action === 'urgent-fix' && dayKey(h.at ?? 0) === dayKey(now())).length;

  // Долгие просьбы: дело на диск, разбирает его watch, слушатель идёт дальше.
  const putWork = auto ? (job) => putJob(stateRoot, { project: cfg.activeProject, asked: true, ...job }, { now: now() }) : null;

  // Суточный лимит живёт здесь, а не в самом действии: состоянием чата владеет слушатель.
  // Запись в handled идёт до запуска агента — обрыв на середине фикса не должен давать
  // лишнюю попытку сверх лимита.
  const enqueueFix = async ({ post, intent }) => {
    if (fixesToday() >= maxFixes) {
      throw new CliError(`Лимит срочных фиксов на сегодня исчерпан (${maxFixes}).`, 1, 'limit_reached');
    }
    // Без владельца рядом срочное идёт обычным путём задачи: Jira, проверки, сдача. Слушатель не ждёт.
    if (putWork) {
      mark(post, 'urgent-fix');
      putWork({ key: `fix:${post.id}`, kind: 'fix', lane: 'urgent', about: intent.taskKey, backend: intent.backend === true, title: 'Срочная правка по сообщению в чате', chat: chatRef(post) });
      return;
    }
    if (typeof runFix !== 'function') throw new CliError('Срочный фикс не подключён: нет deps.runFix.', 1, 'config_invalid');
    mark(post, 'urgent-fix');
    const res = await runFix({ post, intent, cfg, projectDir });
    // Второй шаг: что получилось. Порядок с mark не меняем — обрыв не должен давать
    // лишнюю попытку сверх суточного лимита. Отсюда дайджест берёт MR и пропуск кросс-ревью.
    state.handled[post.id].fix = { mr: res?.mr ?? null, crossReviewSkipped: res?.cross_review?.skipped ?? null };
    save();
  };

  const contact = mentionsCfg.fallbackContact || '';
  const reply = async (post, text) => {
    for (const chunk of splitMessage(text)) {
      await mm.post(post.channel_id, chunk, { rootId: post.root_id || post.id });
    }
  };

  // Ответ и алерт по поводу сбоя — последнее усилие: если лёг и чат, и Telegram, слушатель
  // всё равно обязан дожить до пометки поста, а не упасть на уведомлении об ошибке.
  // Возвращает, ушло ли сообщение: дайджесту это нужно, чтобы не потерять сутки на сбое Telegram.
  const safeNotify = async (text) => {
    try {
      await notify(text);
      return true;
    } catch (err) {
      log(`Telegram: алерт не ушёл — ${err.message}`);
      return false;
    }
  };
  const callOwner = (text) => {
    toast(text);
    return safeNotify(text);
  };
  // Просьба ушла владельцу. Не дошла - пост не списываем, следующий круг дошлёт без разбора и второго тоста.
  const owed = new Map();
  const handOver = async (post, action, what, why = '') => {
    // Длиннее 4096 знаков Telegram не примет никогда; ссылку не режем.
    const text = owed.get(post.id)?.text ?? `🙋 ${what} ${await linkOf(post)}\n${truncate(why, 3500)}`.trim();
    if (!owed.has(post.id)) toast(text);
    owed.set(post.id, { action, text });
    if (!await safeNotify(text)) return false;
    owed.delete(post.id);
    mark(post, action);
    return true;
  };
  const linkOf = async (post) => await permalink(ctx, post.id, post.channel_id).catch(() => null) ?? post.id;
  const tellAbout = async (post, text, alert) => {
    try {
      await reply(post, text);
    } catch (err) {
      log(`Пост ${post.id}: ответ не ушёл — ${err.message}`);
    }
    await callOwner(alert);
  };

  // Старые треды, где ответов мне не нашлось: до нового ответа их не перечитываем.
  const seenThreads = auto ? new Map() : null;
  // До этого времени лимит подписки: посты не разбираем и не помечаем, они дождутся сброса.
  let limitedUntil = 0;

  // Токен сессии мёртв: ждём и пробуем снова — обновить его без человека нельзя.
  // Флаг живёт в памяти процесса намеренно: после перезапуска первый же опрос поднимет его снова.
  let tokenDead = false;
  const tokenPause = async (err) => {
    const text = `fsh mentions: чат отвалился — нужен \`fsh mm login\`. ${err.message}`;
    if (!tokenDead) toast(text);
    tokenDead = true;
    log(`Mattermost: ${err.message}`);
    await safeNotify(text);
    await sleepImpl(TOKEN_PAUSE_MS);
  };

  // ponytail: отметка «про паузу этому посту уже сказал» живёт в памяти процесса — mentions.json
  // хранит только since и handled, а помечать запаузенный пост обработанным нельзя. После
  // перезапуска человек получит эту строку ещё раз. Апгрейд: третье поле в состоянии.
  const toldAboutPause = new Set();
  // До первого опроса чата ждущих посчитать не из чего: после перезапуска при поднятой паузе
  // множество пусто, хотя просьбы ждут. Дайджест в этом случае говорит «не посчитаны».
  let scanned = false;

  // Дайджест уходит до опроса чата: мёртвый токен не должен отменять единственную строку,
  // по которой владелец вообще узнаёт, что бот ещё жив.
  const maybeDigest = async (paused) => {
    const to = now();
    // Отметка из будущего (часы перевели назад) иначе заткнула бы дайджест до этого момента.
    if (state.digestAt > to) {
      state.digestAt = to;
      save();
      return;
    }
    if (to - state.digestAt < DIGEST_MS) return;
    const waiting = scanned ? toldAboutPause.size : null;
    let work = null;
    try {
      if (auto) work = autoWork(stateRoot, { from: state.digestAt, to });
    } catch (err) {
      // Чат из-за базы дел не бросаем: дайджест за то же окно уйдёт, когда она ответит.
      return void log(`⚠ Дайджест отложен: ${err.message}`);
    }
    // Предел Telegram - 4096 знаков: длиннее он не примет, и дайджест не ушёл бы никогда.
    const text = truncate(buildDigest(state, { from: state.digestAt, to, paused, tokenDead, waiting, work }), 4000);
    // Отметку двигаем только если сообщение ушло: иначе эти сутки не попадут ни в один дайджест,
    // окно уедет вместе с отметкой. Упал Telegram — следующий цикл повторит то же окно.
    if (!await safeNotify(text)) return;
    state.digestAt = to;
    save();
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
      barrier = false;
      // Ответ самим стоп-файлом не нужен: пишущие ветки проверяют его сами (handleMention).
      // Зовём его здесь ради ошибки stat — сбой выключателя должен ронять цикл, а не проходить
      // незамеченным внутри разбора одного поста. Заодно пауза попадает строкой в дайджест.
      await maybeDigest(isPausedImpl(stateRoot));
      if (limitedUntil > now()) {
        beat();
        if (cycle < cycles) await sleepImpl(intervalMs);
        continue;
      }

      let posts;
      let counted = [];
      let talks;
      // Каналы, чьё окно разобрано не до конца: их счётчик упоминаний гасить нельзя, иначе
      // канал пропадёт из опроса вместе с неразобранным хвостом.
      const unfinished = new Set();
      try {
        // Потолок цикла держим сами, по вызовам агента: collectMentions отдаёт самые свежие, а since
        // двигается только по разобранным. Остаток не теряется — его доберёт следующий цикл.
        const found = await collect(mm, { me, since: state.since, handled: state.handled, limit: Number.MAX_SAFE_INTEGER, seenThreads });
        tokenDead = false;
        beat();
        posts = found.posts;
        ({ counted, talks } = found);
      } catch (err) {
        if (!tokenDied(err)) throw err;
        await tokenPause(err);
        continue;
      }

      let taken = 0;
      // Треды, которые в этом цикле не прочитались: второй раз не ждём.
      const broken = new Map();
      for (const post of posts) {
        if (stopped || limitedUntil > now() || tokenDead) {
          unfinished.add(post.channel_id);
          continue;
        }
        // Пост остаётся неразобранным и вернётся следующим кругом.
        const leave = () => {
          barrier = true;
          unfinished.add(post.channel_id);
        };
        // Ждущие Telegram агента не зовут: в потолок не идут и новых не задерживают.
        if (taken >= limit && !owed.has(post.id)) {
          leave();
          continue;
        }
        let thread;
        const rootId = post.root_id || post.id;
        try {
          if (broken.has(rootId)) throw broken.get(rootId);
          if (post.root_id || talks?.has(post.id)) thread = { posts: Object.values((await mm.thread(rootId)).posts), post, me };
        } catch (err) {
          broken.set(rootId, err);
          // Закрыт или удалён один тред, а не умер токен (401): ждать нечего.
          if (/\(403\)|→ 404/.test(err.message)) {
            if (!await handOver(post, 'to-owner', 'Не смог прочитать тред, посмотри сам:', err.message)) leave();
            continue;
          }
          // Чат не ответил - это не сбой разбора: автору об этом не пишем.
          leave();
          if (tokenDied(err)) await tokenPause(err);
          else log(`Пост ${post.id}: тред не прочитан, повторю следующим кругом - ${err.message}`);
          continue;
        }
        // Пока пост ждал очереди, владелец мог ответить сам.
        if (thread && answeredIn(thread.posts, post, me)) {
          mark(post, 'answered');
          continue;
        }
        try {
          const debt = owed.get(post.id);
          if (debt) {
            if (!await handOver(post, debt.action)) leave();
            continue;
          }
          taken++;
          let miss = null;
          const intent = await classify(post.message ?? '', { runAgent: agent, cwd: projectDir, thread, onFail: (err) => { miss = err; } });
          if (auto && miss) {
            if (miss.code === 'agent_rate_limited') throw miss;
            // Просьба могла быть любой: молча списать её в «к сведению» нельзя.
            // Не разобрали - не «увидел»: реакцию не ставим.
            if (!await handOver(post, 'fyi', 'Не разобрал сообщение в чате, посмотри сам:', miss.message)) leave();
            else handledCount++;
            continue;
          }
          const res = await handle(post, intent, {
            cfg, mm, me, allowed, projectDir, enqueueFix, putWork, stateRoot, now, log, jira: ctx.jira, agent, deploy,
          });
          // Пришло при поднятом стоп-файле — значит не обработано: пометить его нельзя,
          // иначе после resume просьба так и останется без ответа. Автору говорим один раз.
          if (res.action === 'paused') {
            leave();
            if (!toldAboutPause.has(post.id)) {
              toldAboutPause.add(post.id);
              await tellAbout(post, 'Сейчас на паузе. Вернусь к этому, как только снимут.', `fsh mentions: пост ${post.id} пришёл при поднятом PAUSE.`);
            }
            continue;
          }
          if (!res.owner) {
            mark(post, res.action);
            // Ответ уже в чате: пост списан, повтор написал бы его второй раз.
            if (res.bug) await callOwner(`🙋 Нашёл баг, отвечая в чате: ${await linkOf(post)}\n${truncate(res.bug, 3500)}`);
          }
          else if (!await handOver(post, 'to-owner', 'Просьба из чата, решать тебе:', res.owner)) {
            leave();
            continue;
          }
        } catch (err) {
          if (auto && err?.code === 'agent_rate_limited') {
            limitedUntil = err.limit_until;
            unfinished.add(post.channel_id);
            log(`Пост ${post.id}: ${err.message}`);
            await safeNotify(`⏳ Лимит подписки до ${hhmm(limitedUntil)}: сообщения в чате разберу после сброса.`);
            continue;
          }
          if (err?.code === 'limit_reached') {
            await tellAbout(
              post,
              'Сегодня уже взял максимум срочных правок. Беру в очередь, но руками быстрее.',
              `fsh mentions: ${err.message} Пост ${post.id} поставлен в очередь.`,
            );
            mark(post, 'limit');
          } else {
            // Упоминание живого человека не исчезает молча: ответ в тред, алерт владельцу, лог.
            log(`Пост ${post.id}: ${err.message}`);
            await tellAbout(
              post,
              `Не смог разобраться с этим сам${contact ? `, напиши ${contact}` : ''}.`,
              `fsh mentions: пост ${post.id} не обработан — ${err.message}`,
            );
            mark(post, 'failed');
          }
        }
        handledCount++;
      }
      if (tokenDead) continue;
      // Окно разобрано: с этого момента ждущие паузы просьбы посчитаны и их можно показывать.
      scanned = true;

      // Счётчик упоминаний гасим сами и только там, где разобрали всё окно канала.
      // Под той же защитой, что и опрос: протухший токен — это пауза, а не смерть демона.
      try {
        for (const id of counted) {
          if (!unfinished.has(id)) await mm.viewChannel(id);
        }
      } catch (err) {
        if (!tokenDied(err)) throw err;
        await tokenPause(err);
        continue;
      }

      if (!stopped && cycle < cycles) await sleepImpl(intervalMs);
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }

  return { ok: true, handled: handledCount, cycles: cycle };
}
