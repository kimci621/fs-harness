import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';
import { STATE_ROOT, isPaused } from './pause.js';
import { ISSUE_KEY } from './jira.js';
import { renderTemplate } from './prompts.js';
import { readSecret } from './secrets.js';
import { projectByRepo } from './config.js';
import { SOURCES_RULE, chatRef, splitSources } from './auto-chat.js';
import {
  buildQaPrompt, fetchJiraTask, findTaskBranch, formatBugAlert, getBranchDiffStat,
  parseQaResponse, runQaAgent, runQaDeploy, splitMessage,
} from './commands/qa-bot.js';

const stateFile = (root) => path.join(root, 'mentions.json');

const EMPTY = () => ({ since: 0, handled: {} });

// Состояние слушателя: докуда дочитано и на какие посты уже отвечали.
// Нет файла или он битый — пустое состояние, но записью это не должно достигаться:
// обнулённый since означает повторные ответы на старые посты, поэтому saveState атомарен.
export function loadState(root = STATE_ROOT) {
  let raw;
  try {
    raw = readFileSync(stateFile(root), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return EMPTY();
    throw err;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return EMPTY();
  }
  const since = Number.isFinite(data?.since) ? data.since : 0;
  const handled = data?.handled && typeof data.handled === 'object' ? data.handled : {};
  const state = { since, handled };
  // Отметка о последнем дайджесте появляется только после первой отправки.
  if (Number.isFinite(data?.digestAt)) state.digestAt = data.digestAt;
  return state;
}

// Пишем во временный файл рядом и переименовываем: rename в пределах каталога атомарен,
// обрыв на середине оставляет прежний mentions.json, а не обрезанный JSON.
export function saveState(root = STATE_ROOT, state) {
  mkdirSync(root, { recursive: true });
  const file = stateFile(root);
  const tmp = `${file}.tmp`;
  const data = { since: state.since ?? 0, handled: state.handled ?? {} };
  if (Number.isFinite(state.digestAt)) data.digestAt = state.digestAt;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

// @логин целиком: «@amir» не должен ловиться в «@amirov» и «@amir.petrov».
const mentionRe = (username) => new RegExp(`@${username.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}(?![a-z0-9._-])`, 'i');

// Ответы, которые ждут меня в треде: всё, что написали после моей последней реплики.
// Тред мой - берём каждый ответ. Чужой - только подряд от того, кто ответил мне первым:
// дальше люди говорят между собой.
export function repliesToMe(posts, { me, since = 0, handled = {} }) {
  const live = posts.filter((p) => !p.type && !p.delete_at).sort((a, b) => a.create_at - b.create_at);
  const mine = live.findLastIndex((p) => p.user_id === me.id);
  const tail = live.slice(mine + 1);
  const ownRoot = live.some((p) => !p.root_id && p.user_id === me.id);
  const other = tail.findIndex((p) => p.user_id !== tail[0].user_id);
  const talk = mine < 0 ? 0 : other < 0 ? tail.length : other;
  const re = mentionRe(me.username);
  return tail.filter((p, i) => p.root_id && p.create_at > since && !handled[p.id] && (ownRoot || i < talk || re.test(p.message ?? '')));
}

// Ответы без @логина в старых тредах: корня в окне нет, поэтому идём по списку своих тредов.
// seen (корень → время последнего ответа) держит вызывающий: разобранный тред второй раз не читаем.
async function threadReplies(mm, teams, { me, since, handled, seen }) {
  const found = [];
  for (const team of teams) {
    for (const t of (await mm.myThreads(team.id, since)).threads ?? []) {
      if (t.last_reply_at <= since || seen.get(t.id) === t.last_reply_at) continue;
      const hits = repliesToMe(Object.values((await mm.thread(t.id)).posts), { me, since, handled });
      if (hits.length) found.push(...hits);
      else seen.set(t.id, t.last_reply_at);
    }
  }
  return found;
}

// Новые упоминания владельца: прямые @логин, ответы в его тредах и всё, что пришло в личку.
// Опрашиваются каналы с непрочитанными упоминаниями плюс все личные: в личке счётчик не нужен.
// Счётчик здесь не гасится: канал виден циклу, только пока mention_count > 0, и обнулить его
// можно лишь когда окно этого канала разобрано целиком. Решает это слушатель, поэтому вместе
// с постами возвращается counted — каналы, попавшие в опрос по счётчику.
// seenThreads задан - берём ещё и ответы в старых тредах (автономный режим).
export async function collectMentions(mm, { me, since = 0, handled = {}, limit = 50, seenThreads = null } = {}) {
  const byMentionCount = new Set();
  const teams = await mm.teams();
  for (const team of teams) {
    for (const m of await mm.channelMembers(team.id)) {
      if (Number(m.mention_count) > 0) byMentionCount.add(m.channel_id);
    }
  }
  const dms = new Set();
  for (const ch of await mm.allMyChannels()) {
    if (ch.type === 'D') dms.add(ch.id);
  }

  const window = [];
  for (const id of new Set([...byMentionCount, ...dms])) {
    const data = await mm.postsSince(id, since);
    window.push(...Object.values(data.posts));
  }

  // Корни своих тредов берём из того же окна; ответы в старых тредах добирает threadReplies.
  const myRoots = new Set(window.filter((p) => p.user_id === me.id).map((p) => p.id));
  const re = mentionRe(me.username);
  const direct = window
    .filter((p) => p.user_id !== me.id && !p.type && !p.delete_at && p.create_at > since && !handled[p.id])
    .filter((p) => re.test(p.message ?? '') || dms.has(p.channel_id) || (p.root_id && myRoots.has(p.root_id)));
  const old = seenThreads ? await threadReplies(mm, teams, { me, since, handled, seen: seenThreads }) : [];
  const found = [...new Map([...old, ...direct].map((p) => [p.id, p])).values()].sort((a, b) => a.create_at - b.create_at);
  return { posts: found.slice(-limit), counted: [...byMentionCount] };
}

const KINDS = ['question', 'review', 'task', 'deploy', 'urgent-fix', 'fyi'];
const URGENCIES = ['low', 'high'];
// Ветка идёт в git и glab аргументом: лидирующий дефис там становится флагом,
// а «..» — диапазоном ревизий, поэтому и то и другое отбрасывается вместе с посторонними символами.
const BRANCH_RE = /^[\w./-]{1,100}$/;
const okBranch = (b) => BRANCH_RE.test(b) && !b.startsWith('-') && !b.includes('..');

const FYI = () => ({ kind: 'fyi', taskKey: null, branch: null, slot: 1, backend: false, urgency: 'low' });

// MR берутся из самого текста, а не из ответа классификатора: номер модель может выдумать.
// repo: null - короткая запись «!123», это MR проекта слушателя.
export function mrRefs(text) {
  const refs = [...String(text ?? '').matchAll(/https?:\/\/[^/\s]+\/([\w./-]+?)\/-\/merge_requests\/(\d+)|(?:^|\s)!(\d{1,6})\b/g)]
    .map((m) => ({ repo: m[1] ?? null, iid: Number(m[2] ?? m[3]) }));
  return [...new Map(refs.map((r) => [`${r.repo}!${r.iid}`, r])).values()];
}

// Единственное место, где значения из чата становятся доверенными: всё, что не прошло
// проверку, схлопывается в безопасный дефолт, поля сверх схемы не проходят вовсе.
export function sanitizeIntent(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const key = typeof r.taskKey === 'string' ? r.taskKey.trim().toUpperCase() : '';
  const branch = typeof r.branch === 'string' ? r.branch : '';
  // Слот не угадываем: «выкати на dev12» с молчаливой заменой на 1 затрёт чужой стенд,
  // поэтому заданный, но негодный слот — отказ целиком, и только отсутствие слота даёт 1.
  const slotGiven = r.slot !== undefined && r.slot !== null;
  const slotOk = Number.isInteger(r.slot) && r.slot >= 1 && r.slot <= 10;
  if (slotGiven && !slotOk) return FYI();
  return {
    kind: KINDS.includes(r.kind) ? r.kind : 'fyi',
    taskKey: ISSUE_KEY.test(key) ? key : null,
    branch: okBranch(branch) ? branch : null,
    slot: slotOk ? r.slot : 1,
    backend: r.backend === true,
    urgency: URGENCIES.includes(r.urgency) ? r.urgency : 'low',
  };
}

// Классификатор: дешёвый read-only агент читает пост и возвращает запись схемы.
// Осечка самого агента (упал, ответил текстом, вернул мусор) — это fyi: предохранитель
// схемы, после которого ни одна ветка действий не запускается. Сломанная конфигурация
// (битый шаблон, не переданный runAgent) под предохранитель не попадает: такое надо
// чинить, а не тихо отвечать fyi неделю подряд. onFail узнаёт об осечке: без него просьба терялась молча.
export async function classifyMention(text, { runAgent, cwd, onFail } = {}) {
  if (typeof runAgent !== 'function') throw new TypeError('classifyMention: не передан runAgent');
  const { text: prompt } = renderTemplate('classify-mention', { text: String(text ?? '') });
  try {
    const { response } = await runAgent({ prompt, cwd });
    const body = String(response ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    return sanitizeIntent(JSON.parse(body));
  } catch (err) {
    onFail?.(err);
    return FYI();
  }
}

// Ветка пришла из чата: sanitizeIntent отсеял опасные символы, но «HEAD», «origin/master»,
// «refs/heads/x» и одиночная «.» формально проходят, а деплоить их нечего.
const deployable = (b) => Boolean(b)
  && !/^(HEAD|FETCH_HEAD|ORIG_HEAD)$/.test(b)
  && !b.startsWith('refs/')
  && !b.startsWith('origin/')
  && !/^\.+$/.test(b);

// Задача ещё не запущена: категория new — это «К выполнению» и бэклог, кода по ней нет.
// «В работе» сюда не входит: по ней уже есть ветка, и просьбу выкатить её надо выполнять.
const notStarted = (status) => status?.statusCategory?.key === 'new';

// «2026-12-27» → «27.12»: дата уходит в текст человеку, а не в сравнение.
// Формат не угадываем: отказ без срока — это молчаливая порча текста в чат на всю неделю.
const untilText = (raw) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw ?? ''));
  if (!m) throw new Error(`mentions.onVacationUntil: ожидалась дата YYYY-MM-DD, получено ${JSON.stringify(raw)}`);
  return `${m[3]}.${m[2]}`;
};

const refusal = (cfg) => {
  const until = untilText(cfg?.mentions?.onVacationUntil);
  const contact = cfg?.mentions?.fallbackContact || '';
  return [
    `Я в отпуске до ${until}, правки и деплой по просьбе не делаю.`,
    contact ? `Срочное: ${contact}.` : '',
  ].filter(Boolean).join(' ');
};

// Что бот делает с распознанным намерением. Исполняется только ветка по intent.kind:
// текст поста сюда попадает как данные (вопрос агенту), командой он не становится.
export async function handleMention(post, intent, deps) {
  const {
    cfg, mm, me, allowed = new Set(), projectDir, enqueueFix,
    // Очередь автономного режима. Её нет - человек за машиной, и такие просьбы остаются ему.
    putWork = null,
    stateRoot = STATE_ROOT,
    jira,
    agent = runQaAgent,
    deploy = runQaDeploy,
    readSecret: readSecretImpl = readSecret,
  } = deps;

  const rootId = post.root_id || post.id;
  const reply = async (text) => {
    for (const chunk of splitMessage(text)) await mm.post(post.channel_id, chunk, { rootId });
  };

  const forQueue = intent.kind === 'review' || intent.kind === 'task';
  if (intent.kind === 'fyi' || (forQueue && !putWork)) {
    await mm.react(me.id, post.id, 'eyes');
    return { action: 'fyi', replied: false };
  }

  const writing = ['deploy', 'urgent-fix', 'task'].includes(intent.kind);
  // Стоп-файл проверяется до всего остального и его ошибку мы не глушим:
  // выключатель, который открывается при сбое stat, не выключатель.
  if (writing && isPaused(stateRoot)) return { action: 'paused', replied: false };

  if (writing && !allowed.has(post.user_id)) {
    await reply(refusal(cfg));
    return { action: 'declined', replied: true };
  }

  // Ответ придёт в этот же тред, когда дело сделают; пока - реакция «увидел».
  if (intent.kind === 'review') {
    const own = mrRefs(post.message);
    // «Глянь ещё раз» пишут ответом: ссылка тогда в начале треда.
    const refs = own.length || !post.root_id ? own : mrRefs((await mm.getPost(post.root_id))?.message);
    const jobs = refs.map((r) => ({ ...r, project: projectByRepo(cfg, r.repo) }));
    if (!jobs.length) {
      await reply('Не понял, какой MR смотреть: кинь ссылку.');
      return { action: 'review-unclear', replied: true };
    }
    const alien = jobs.filter((j) => !j.project);
    if (alien.length) await reply(`${alien.map((j) => `${j.repo}!${j.iid}`).join(', ')}: этого репозитория у меня нет, без меня не посмотрю. Вернусь и гляну.`);
    for (const { project, iid } of jobs.filter((j) => j.project)) {
      putWork({ key: `review:${project}!${iid}`, kind: 'review', lane: 'long', project, iid, title: `Ревью !${iid}`, chat: chatRef(post) });
    }
    await mm.react(me.id, post.id, 'eyes');
    return { action: 'review', replied: alien.length > 0 };
  }

  if (intent.kind === 'task') {
    putWork(intent.taskKey
      ? { key: `task:${intent.taskKey}`, kind: 'task', lane: 'long', issue: intent.taskKey, title: intent.taskKey, chat: chatRef(post) }
      : { key: `issue:${post.id}`, kind: 'issue', lane: 'chat', title: 'Задача по просьбе из чата', chat: chatRef(post) });
    await mm.react(me.id, post.id, 'eyes');
    return { action: 'task', replied: false };
  }

  // Контур задач ограничивает только пишущие действия: вопрос — это чтение, на него отвечаем
  // всегда. Срочный фикс тоже не ограничен: он про поломку в уже выкаченном коде.
  if (writing && intent.kind !== 'urgent-fix' && intent.taskKey) {
    if (typeof jira !== 'function') throw new TypeError('handleMention: не передан deps.jira');
    const issue = await jira().issue(intent.taskKey);
    if (notStarted(issue?.fields?.status)) {
      await reply(`${intent.taskKey} ещё не в работе — без меня за неё не возьмусь. Вернусь и сделаю.`);
      return { action: 'task-not-started', replied: true };
    }
  }

  if (intent.kind === 'urgent-fix') {
    await enqueueFix({ post, intent });
    await reply('Взял. Напишу сюда, как будет готово.');
    return { action: 'urgent-fix', replied: true };
  }

  if (intent.kind === 'deploy') {
    const query = deployable(intent.branch) ? intent.branch : intent.taskKey;
    if (!query) {
      await reply('Не понял, что катить: назови ветку или задачу.');
      return { action: 'deploy-unclear', replied: true };
    }
    // Выкладка идёт до получаса: без владельца её ведёт очередь, а слушатель читает чат дальше.
    if (putWork) {
      const project = intent.backend ? cfg.backend?.name : cfg.activeProject;
      if (!project) throw new CliError('У активного проекта не задан бэкенд (projects.<имя>.backend в конфиге).', 1, 'config_invalid');
      // Классификатор ставит слот 1, когда его не назвали: верим единице, только если она есть в тексте.
      const named = intent.slot > 1 || /(dev|дев|стенд|слот)[а-яё]*[\s№#-]*1(?!\d)/i.test(post.message ?? '');
      putWork({
        key: `deploy:${post.id}`, kind: 'deploy', lane: 'stand', project, query, slot: named ? intent.slot : null, backend: intent.backend === true,
        title: `Выкладка ${query}`, chat: chatRef(post),
      });
      await mm.react(me.id, post.id, 'eyes');
      return { action: 'deploy', replied: false };
    }
    const label = intent.backend ? 'бэкенд' : 'фронт';
    try {
      const res = await deploy({ query, slot: intent.slot, backend: intent.backend });
      const link = res.deploy?.web_url || res.pipeline?.web_url || '';
      await reply(`Выкатил ${label}: \`${query}\` → dev${intent.slot}, MR \`!${res.mr}\`${link ? `\n${link}` : ''}`);
      return { action: 'deploy', replied: true };
    } catch (err) {
      await reply(`Деплой ${label} \`${query}\` упал: ${err.message}`);
      return { action: 'deploy-failed', replied: true };
    }
  }

  // question: контекст задачи и ответ агента только на чтение. Отвечаем всем.
  const task = intent.taskKey
    ? await fetchJiraTask({ cfg, jira }, intent.taskKey, { readSecretImpl })
    : { summary: '', description: '', technicalDetails: '' };
  const branch = intent.taskKey ? findTaskBranch(projectDir, intent.taskKey) : null;
  const prompt = buildQaPrompt({
    taskKey: intent.taskKey ?? '',
    taskSummary: task.summary,
    taskDescription: task.description,
    technicalDetails: task.technicalDetails,
    branch: branch ?? '',
    diffStat: getBranchDiffStat(projectDir, branch) ?? '',
    question: post.message ?? '',
  });
  const raw = await agent({ prompt: putWork ? `${prompt}\n\n${SOURCES_RULE}` : prompt, cwd: projectDir });
  const { text: response, sources, sure } = putWork ? splitSources(raw.response) : { text: raw.response, sure: true };
  // Найденный баг уходит в чат отдельным блоком, как у QA-бота: иначе разбор теряется,
  // а ответ из одного блока [BUG_DETECTED] превратился бы в пустое сообщение.
  const { hasBug, bugDetails, cleanResponse } = parseQaResponse(response);
  const answer = hasBug
    ? formatBugAlert({
      taskKey: intent.taskKey ?? '',
      bugDetails,
      cleanResponse,
      // В отпуске подключать некого, кроме запасного контакта; «@» ставит сам formatBugAlert.
      developer: (cfg?.mentions?.fallbackContact || '').replace(/^@/, ''),
    })
    : cleanResponse;
  if (!sure) {
    putWork({ key: `draft:${post.id}`, kind: 'draft', lane: 'chat', title: 'Ответ в чат', draft: answer, sources, chat: chatRef(post) });
    await mm.react(me.id, post.id, 'eyes');
    return { action: 'question-draft', replied: false };
  }
  await reply(answer);
  return { action: 'question', replied: true };
}
