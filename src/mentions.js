import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STATE_ROOT } from './pause.js';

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
  return { since, handled };
}

// Пишем во временный файл рядом и переименовываем: rename в пределах каталога атомарен,
// обрыв на середине оставляет прежний mentions.json, а не обрезанный JSON.
export function saveState(root = STATE_ROOT, state) {
  mkdirSync(root, { recursive: true });
  const file = stateFile(root);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ since: state.since ?? 0, handled: state.handled ?? {} }, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

// @логин целиком: «@amir» не должен ловиться в «@amirov» и «@amir.petrov».
const mentionRe = (username) => new RegExp(`@${username.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}(?![a-z0-9._-])`, 'i');

// Новые упоминания владельца: прямые @логин, ответы в его тредах и всё, что пришло в личку.
// Опрашиваются каналы с непрочитанными упоминаниями плюс все личные: в личке счётчик не нужен.
export async function collectMentions(mm, { me, since = 0, handled = {}, limit = 50 } = {}) {
  const byMentionCount = new Set();
  for (const team of await mm.teams()) {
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
    // Гасим счётчик только там, где он был: иначе бот обнуляет непрочитанное во всех личках.
    if (byMentionCount.has(id)) await mm.viewChannel(id);
  }

  // ponytail: корни своих тредов берём только из того же окна — ответ в старом треде,
  // чей корень за границей since, не находится. Апгрейд: дочитывать корень через mm.getPost.
  const myRoots = new Set(window.filter((p) => p.user_id === me.id).map((p) => p.id));
  const re = mentionRe(me.username);
  const found = window
    .filter((p) => p.user_id !== me.id && !p.type && !p.delete_at && p.create_at > since && !handled[p.id])
    .filter((p) => re.test(p.message ?? '') || dms.has(p.channel_id) || (p.root_id && myRoots.has(p.root_id)))
    .sort((a, b) => a.create_at - b.create_at);
  return found.slice(-limit);
}
