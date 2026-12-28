import { CliError, netError } from './errors.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt, unit) => unit * 2 ** (attempt - 1); // 1с, 2с, 4с

// Mattermost REST: вход по логину и паролю, кто я, отправка сообщения.
// Форма та же, что у jira.js и growthbook.js — один api() с ретраями, поверх методы.
// fetchImpl инжектируется ради тестов без сети.
//
// Токен сессионный, а не бота: на self-hosted инстансе Personal Access Tokens выключены,
// и это единственный способ писать в чат от имени человека, а не от имени приложения.
export function createMattermost({ baseUrl, token = '', fetchImpl = fetch, sleepMs = 1000, auto = false } = {}) {
  if (!baseUrl) {
    throw new CliError('Mattermost не настроен: нужен mattermost.baseUrl в конфиге.', 1, 'config_invalid');
  }
  const root = baseUrl.replace(/\/+$/, '');

  // withRes — отдать сам ответ, а не тело: токен сессии приходит заголовком Token, а не в JSON.
  async function api(path, { method = 'GET', body, auth = true, withRes = false, allow404 = false, retries = 3 } = {}) {
    if (auth && !token) {
      throw new CliError('Нет токена Mattermost. Получи его: fsh mm login.', 1, 'secret_missing');
    }
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
      let res;
      try {
        res = await fetchImpl(`${root}/api/v4${path}`, {
          method,
          headers: {
            accept: 'application/json',
            ...(auth ? { authorization: `Bearer ${token}` } : {}),
            ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
        });
      } catch (err) {
        lastErr = err;
        const net = netError('Mattermost', err);
        if (!net.retry || attempt === retries) throw net;
        await sleep(backoff(attempt, sleepMs));
        continue;
      }
      if (res.ok) return withRes ? res : res.status === 204 ? null : res.json();
      if (allow404 && res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        throw new CliError(
          `Mattermost отклонил токен (${res.status}). Сессия протухает при разлогине — получи новый: fsh mm login.`,
          1,
          'api_failed',
        );
      }
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(backoff(attempt, sleepMs));
        continue;
      }
      throw new CliError(`Mattermost ${method} ${path} → ${res.status}.${await errorText(res)}`, 1, 'api_failed');
    }
    throw new CliError(`Mattermost ${method} ${path} не удался: ${lastErr?.message ?? 'нет ответа'}`, 1, 'api_failed');
  }

  return {
    api,

    me: () => api('/users/me'),

    channel: (id) => api(`/channels/${id}`),

    teams: () => api('/users/me/teams'),

    // Каналы, в которых я состою: искать по всем каналам инстанса прав нет, да и незачем.
    myChannels: (teamId) => api(`/users/me/teams/${teamId}/channels`),

    // Имя канала из URL (frontend-merge-requests), а не отображаемое. Нет такого — null.
    channelByName: (team, name) => api(`/teams/name/${team}/channels/name/${name}`, { allow404: true }),

    // Токен сессии отдаётся заголовком Token, тело — это профиль вошедшего.
    async login({ loginId, password, mfa }) {
      const res = await api('/users/login', {
        method: 'POST',
        auth: false,
        withRes: true,
        retries: 1, // пароль не повторяем: на второй попытке инстанс считает это перебором
        body: { login_id: loginId, password, ...(mfa ? { token: mfa } : {}) },
      });
      const fresh = res.headers?.get?.('token') ?? '';
      if (!fresh) {
        throw new CliError('Mattermost принял вход, но не отдал токен сессии (заголовок Token пуст).', 1, 'api_failed');
      }
      return { token: fresh, user: await res.json() };
    },

    // Последние посты канала, новые первыми: order — порядок id, posts — сами посты по id.
    channelPosts: (id, { perPage = 200 } = {}) => api(`/channels/${id}/posts?per_page=${perPage}`),

    // Один пост: канал и корень треда для ответа по permalink. Нет или не виден — null.
    getPost: (postId) => api(`/posts/${postId}`, { allow404: true }),

    // Весь тред по id любого его поста: order — id, posts — сами посты по id.
    thread: (postId) => api(`/posts/${postId}/thread`),

    // Треды, на которые я подписан (писал в них или меня звали), с ответами после since (мс).
    // ponytail: первые сто, новые первыми. Больше ста живых тредов за одно окно - листать по before.
    myThreads: (teamId, since) =>
      api(`/users/me/teams/${teamId}/threads?since=${since}&per_page=100&extended=false`),

    // Поиск постов по словам в одной команде: Mattermost ищет только в каналах, где ты состоишь.
    searchPosts: (teamId, terms) =>
      api(`/teams/${teamId}/posts/search`, { method: 'POST', body: { terms, is_or_search: false, per_page: 100 } }),

    // Профили пачкой: в постах только user_id, имя нужно для чтения треда человеком.
    usersByIds: (ids) => api('/users/ids', { method: 'POST', body: ids }),

    // rootId — ответ в тред; без него сообщение уходит в канал отдельным постом.
    // fileIds - файлы, загруженные через upload в этот же канал.
    // auto - пишет автономный режим: по метке слушатель отличает его пост от ответа владельца.
    post: (channelId, message, { rootId = '', fileIds = [] } = {}) =>
      api('/posts', { method: 'POST', body: { channel_id: channelId, message, ...(rootId ? { root_id: rootId } : {}), ...(fileIds.length ? { file_ids: fileIds } : {}), ...(auto ? { props: { fsh_auto: true } } : {}) } }),

    // Загрузить файл в канал, вернуть его id для post.
    async upload(channelId, name, bytes) {
      const form = new FormData();
      form.append('channel_id', channelId);
      form.append('files', new Blob([bytes]), name);
      const res = await api('/files', { method: 'POST', body: form });
      return res.file_infos[0].id;
    },

    // Реакция на пост от своего имени; повторная та же реакция бэк не дублирует.
    react: (userId, postId, emojiName) =>
      api('/reactions', { method: 'POST', body: { user_id: userId, post_id: postId, emoji_name: emojiName } }),

    patchPost: (postId, message) => api(`/posts/${postId}/patch`, { method: 'PUT', body: { message } }),

    deletePost: (postId) => api(`/posts/${postId}`, { method: 'DELETE' }),

    // Все каналы вместе с личками: у бота без команды других и нет.
    allMyChannels: () => api('/users/me/channels'),

    // Посты, созданные или изменённые после since (мс): order — id, posts — посты по id.
    postsSince: (channelId, since) => api(`/channels/${channelId}/posts?since=${since}`),

    // Членства в каналах одной команды: нужен mention_count — сколько упоминаний не прочитано.
    channelMembers: (teamId) => api(`/users/me/teams/${teamId}/channels/members`),

    // Отметить канал прочитанным: обнуляет mention_count, иначе канал всплывает в каждом цикле.
    viewChannel: (channelId) => api('/channels/members/me/view', { method: 'POST', body: { channel_id: channelId } }),

    usersByUsernames: (names) => api('/users/usernames', { method: 'POST', body: names }),

    // Личка двух пользователей: создаётся при первом вызове, дальше та же.
    directChannel: (userA, userB) => api('/channels/direct', { method: 'POST', body: [userA, userB] }),
  };
}

// Имя проекта из ссылки на MR: сегмент пути перед /-/merge_requests/<iid>.
export function mrProject(mrUrl) {
  const m = String(mrUrl ?? '').match(/\/([^/]+)\/-\/merge_requests\/\d+/);
  return m ? m[1] : '';
}

// Сообщение о том, что задача уехала в ревью.
// links — строка задачи и строка MR с именем проекта (бэкенд);
// title (по умолчанию) — заголовок задачи как в GitLab, затем • MR и • Jira (фронтенд).
export function reviewMessage({ iid, mrUrl, key, issueUrl, title, format = 'title' }) {
  if (format !== 'title' && format !== 'links') {
    throw new CliError(`Неизвестный формат сообщения "${format}": нужен title или links.`, 1, 'config_invalid');
  }
  const lines = [];
  if (format === 'links') {
    if (key && issueUrl) lines.push(`task: ${issueUrl}`);
    if (iid && mrUrl) {
      const project = mrProject(mrUrl);
      lines.push(project ? `mr ${project}: ${mrUrl}` : `mr: ${mrUrl}`);
    }
  } else {
    const cleanTitle = String(title ?? '').replace(/^\s*(draft|wip):\s*/i, '').trim();
    if (cleanTitle) lines.push(cleanTitle);
    if (iid && mrUrl) lines.push(`• MR: ${mrUrl}`);
    if (key && issueUrl) lines.push(`• Jira ${key} ${issueUrl}`);
  }
  if (!lines.length) throw new CliError('Нечего отправлять: нет ни MR, ни задачи.', 1, 'usage');
  return lines.join('\n');
}

async function errorText(res) {
  try {
    const { message = '', id = '' } = await res.json();
    return message ? ` ${message}${id ? ` (${id})` : ''}` : '';
  } catch {
    return '';
  }
}
