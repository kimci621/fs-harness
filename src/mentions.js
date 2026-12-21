import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STATE_ROOT } from './pause.js';

const stateFile = (root) => path.join(root, 'mentions.json');

const EMPTY = () => ({ since: 0, handled: {} });

// Состояние слушателя: докуда дочитано и на какие посты уже отвечали.
// Битый или отсутствующий файл = пустое состояние: единственная потеря — заново прочитанное окно.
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

export function saveState(root = STATE_ROOT, state) {
  mkdirSync(root, { recursive: true });
  const file = stateFile(root);
  writeFileSync(file, `${JSON.stringify({ since: state.since ?? 0, handled: state.handled ?? {} }, null, 2)}\n`);
  return file;
}

// @логин целиком: «@amir» не должен ловиться в «@amirov» и «@amir.petrov».
const mentionRe = (username) => new RegExp(`@${username.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}(?![a-z0-9._-])`, 'i');

// Новые упоминания владельца: прямые @логин и ответы в тредах, корень которых — его пост.
// Опрашиваются каналы с непрочитанными упоминаниями плюс все личные: в личке счётчик не нужен.
export async function collectMentions(mm, { me, since = 0, handled = {}, limit = 50 } = {}) {
  const ids = new Set();
  for (const team of await mm.teams()) {
    for (const m of await mm.channelMembers(team.id)) {
      if (Number(m.mention_count) > 0) ids.add(m.channel_id);
    }
  }
  for (const ch of await mm.allMyChannels()) {
    if (ch.type === 'D') ids.add(ch.id);
  }

  const window = [];
  for (const id of ids) {
    const data = await mm.postsSince(id, since);
    window.push(...Object.values(data?.posts ?? {}));
    await mm.viewChannel(id);
  }

  // Корни своих тредов берутся из того же окна — иначе пришлось бы тянуть тред каждого поста.
  const myRoots = new Set(window.filter((p) => p.user_id === me.id).map((p) => p.id));
  const re = mentionRe(me.username);
  const found = window
    .filter((p) => p.user_id !== me.id && !p.type && !p.delete_at && p.create_at > since && !handled[p.id])
    .filter((p) => re.test(p.message ?? '') || (p.root_id && myRoots.has(p.root_id)))
    .sort((a, b) => a.create_at - b.create_at);
  return found.slice(-limit);
}
