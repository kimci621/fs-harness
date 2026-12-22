import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { cmdMRS } from './commands/mrs.js';
import { openThreads, awaitingReply } from './actions/threads.js';
import { mapLimit } from './pipeline.js';
import { envNames } from './secrets.js';

const STATE_ROOT = path.join(homedir(), '.local', 'state', 'fs-harness', 'watch');
// Снимок старого формата (до трёх событий) сравнивать не с чем: считаем его отсутствующим.
export const SNAPSHOT_VERSION = 2;
export const DEFAULT_BEHIND_THRESHOLD = 10;

export const stateFile = (repo, root = STATE_ROOT) => path.join(root, `${repo.replace(/\//g, '%2F')}.json`);

export function readSnapshot(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null; // битый снимок равен отсутствию: следующий опрос перезапишет
  }
}

export function writeSnapshot(file, snap) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(snap, null, 2));
}

const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';

// Когда MR последний раз двигался: реплика человека, свой коммит или создание.
const movedAt = (mr, discussions, commitAt) => [
  mr.created_at, commitAt, ...discussions.flatMap((d) => (d.notes ?? []).filter((n) => !n.system).map((n) => n.created_at)),
].map((d) => Date.parse(d ?? '')).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0) || null;

// Снимок моих открытых MR без черновиков: треды, ждущие моего ответа, файлы конфликта, отставание.
// probe(mr) → {files, behind, moved_at} считает git локально; нет probe — эти поля null.
// staleDays — после скольких дней тишины MR считается застрявшим (только автономный режим);
// с ним же в снимок идут апрув и пайплайн: по ним автономный режим чинит CI и напоминает ревьюерам.
export async function snapshot(ctx, { probe = null, prev = null, staleDays = 0, now = Date.now() } = {}) {
  const { mrs } = await cmdMRS(ctx.g, ctx.repo, { asObject: true, author: 'me' });
  const me = (await ctx.g.me())?.username;
  const mine = mrs.filter((m) => !m.draft);
  const rows = await mapLimit(mine, 4, async (mr) => {
    const discussions = (await ctx.g.getDiscussions(ctx.repo, mr.iid)) ?? [];
    const threads = awaitingReply(openThreads(discussions), me).map((t) => {
      const last = t.notes.at(-1) ?? {};
      return { id: t.id, last: last.created_at ?? null, author: last.author ?? '?', text: firstLine(last.body) };
    });
    const git = probe ? probe(mr) : {};
    const moved = movedAt(mr, discussions, git.moved_at);
    return {
      iid: mr.iid, title: mr.title, url: mr.web_url, branch: mr.source_branch, target: mr.target_branch,
      threads, files: git.files ?? null, behind: git.behind ?? null,
      moved_at: moved, stale: Boolean(staleDays && moved && now - moved > staleDays * 86_400_000),
      ...(staleDays ? { own_sha: git.own_sha ?? null, approved: mr.approved, pipeline: mr.pipeline, pipeline_stale: mr.pipeline_stale } : {}),
    };
  });
  // Не посчитался MR — держим прошлое состояние, иначе следующий опрос выдал бы его старое за новое.
  const was = new Map((prev?.v === SNAPSHOT_VERSION ? prev.mrs : []).map((m) => [m.iid, m]));
  const errors = [];
  const out = rows.flatMap((r, i) => {
    if (!r.error) return [r];
    errors.push({ iid: mine[i].iid, error: r.error.message ?? String(r.error) });
    return was.has(mine[i].iid) ? [was.get(mine[i].iid)] : [];
  });
  return { v: SNAPSHOT_VERSION, at: new Date().toISOString(), repo: ctx.repo, mrs: out, errors };
}

// Три события на MR: новые треды ждут меня, появился конфликт, отставание перешло порог.
// Первого снимка нет — событий нет: иначе первый опрос вывалил бы в канал всё разом.
export function diffSnapshots(prev, next, { behindThreshold = DEFAULT_BEHIND_THRESHOLD } = {}) {
  if (prev?.v !== SNAPSHOT_VERSION) return [];
  const was = new Map(prev.mrs.map((m) => [m.iid, m]));
  const events = [];
  for (const mr of next.mrs) {
    const old = was.get(mr.iid);
    // Новый тред или новая реплика в старом: последняя заметка сменилась.
    const seen = new Map((old?.threads ?? []).map((t) => [t.id, t.last]));
    const threads = mr.threads.filter((t) => !seen.has(t.id) || seen.get(t.id) !== t.last);
    const conflict = mr.files?.length && !old?.files?.length ? mr.files : null;
    // Застрявший MR от target не догоняем; ожил — отставание снова новость.
    const over = (m) => m?.behind >= behindThreshold && !m.stale;
    const behind = over(mr) && !over(old) ? mr.behind : null;
    if (threads.length || conflict || behind != null) {
      const { iid, title, url, branch, target } = mr;
      events.push({ iid, title, url, branch, target, threads, conflict, behind });
    }
  }
  return events;
}

// Отпечаток работы по MR или null, если её нет. По нему сверка узнаёт уже сделанное.
export function workPrint(mr, { behindThreshold = DEFAULT_BEHIND_THRESHOLD } = {}) {
  const conflict = mr.files?.length > 0;
  const behind = !mr.stale && mr.behind >= behindThreshold;
  if (!mr.threads.length && !conflict && !behind) return null;
  return JSON.stringify([mr.threads.map((t) => [t.id, t.last]), conflict ? mr.files : [], behind]);
}

// Один опрос: снимок → дифф. Уведомляет вызывающий, ничего не запускает.
export async function pollOnce({ ctx, probe = null, file = stateFile(ctx.repo), behindThreshold, staleDays } = {}) {
  const prev = readSnapshot(file);
  const next = await snapshot(ctx, { probe, prev, staleDays });
  const events = diffSnapshots(prev, next, { behindThreshold });
  const { errors, ...toSave } = next;
  writeSnapshot(file, toSave);
  return { first: prev?.v !== SNAPSHOT_VERSION, events, errors, snapshot: toSave };
}

// Демон работает и ночью, а на залоченном экране `security` ключей не отдаёт: секреты обязаны
// читаться из env, иначе он будет молча падать до утра.
// daemonSecretsNeeded — что при этом конфиге нужно из env, без оглядки на то, что там уже лежит.
export function daemonSecretsNeeded(cfg = {}, { auto = false } = {}) {
  const needed = [];
  const tg = cfg.telegram ?? {};
  // Токен в конфиге keychain не трогает — тогда и требовать его из env незачем.
  if (tg.chat_id && !tg.bot_token) {
    needed.push({ name: 'telegram', why: tg.approvals ? 'бот и уведомления' : 'уведомления watcher', vars: envNames('telegram') });
  }
  // В автономном режиме демон работает на залоченном экране: keychain там не отдаёт ничего,
  // поэтому рабочие токены обязаны лежать в env. Сам `fsh up --auto` их туда и кладёт,
  // прочитав при старте, — но если слушатель поднимают отдельной командой, класть некому.
  // glab здесь нет: его токен лежит в обычном файле конфига, экран ему не помеха.
  if (auto) {
    if (cfg.mattermost?.baseUrl) needed.push({ name: 'mattermost', why: 'чтение упоминаний и ответы', vars: envNames('mattermost') });
    if (cfg.jira?.baseUrl) needed.push({ name: 'jira', why: 'статусы задач', vars: envNames('jira') });
  }
  return needed;
}

export function daemonSecretIssues(cfg = {}, env = process.env, { auto = false } = {}) {
  const tg = cfg.telegram ?? {};
  // chat_id из env считается наравне с конфигом: так было до разделения функций.
  const cfgWithEnvChat = tg.chat_id || !env.TELEGRAM_CHAT_ID ? cfg : { ...cfg, telegram: { ...tg, chat_id: env.TELEGRAM_CHAT_ID } };
  return daemonSecretsNeeded(cfgWithEnvChat, { auto })
    .filter(({ vars }) => !vars.some((n) => env[n]))
    .map(({ name, why, vars }) => ({ name, why, envName: vars[0] }));
}
