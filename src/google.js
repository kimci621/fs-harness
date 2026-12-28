import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { CliError, netError } from './errors.js';

// Google: вход desktop-клиентом (loopback + PKCE), непрочитанное в Gmail и встречи на сегодня.
// fetch инжектируется ради тестов без сети.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
// modify, а не readonly: без него письма не отметить прочитанными.
export const SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/calendar.events.readonly'];
const UNREAD = 'in:inbox is:unread';
const LIST_LIMIT = 50;
const SIGN_IN_MS = 5 * 60_000;

async function tokenRequest({ clientId, clientSecret, fetchImpl }, params) {
  let res;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }).toString(),
    });
  } catch (err) {
    throw netError('Google', err);
  }
  const body = await res.json();
  if (body.error === 'invalid_grant') throw new CliError('Google отозвал доступ. Войди заново: fsh google login.', 1, 'secret_missing');
  if (!res.ok || !body.access_token) throw new CliError(`Google не выдал токен: ${res.status} ${body.error ?? ''}`.trim(), 1, 'api_failed');
  return body;
}

export function createGoogle({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
  let access = null;

  async function api(url, { method = 'GET', body } = {}) {
    access ??= tokenRequest({ clientId, clientSecret, fetchImpl }, { grant_type: 'refresh_token', refresh_token: refreshToken });
    const { access_token: token } = await access;
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw netError('Google', err);
    }
    if (res.ok) return res.status === 204 ? null : res.json();
    const detail = (await res.json().catch(() => null))?.error?.message ?? '';
    throw new CliError(`Google ${method} ${new URL(url).pathname} → ${res.status}. ${detail}`.trim(), 1, 'api_failed');
  }

  return {
    async unreadMail() {
      const [profile, label, list] = await Promise.all([
        api(`${GMAIL}/profile`),
        api(`${GMAIL}/labels/INBOX`),
        api(`${GMAIL}/threads?${new URLSearchParams({ q: UNREAD, maxResults: String(LIST_LIMIT) })}`),
      ]);
      const items = [];
      const threads = list.threads ?? [];
      // Пачками по 10: квота Gmail считается в секунду.
      for (let i = 0; i < threads.length; i += 10) {
        items.push(...await Promise.all(threads.slice(i, i + 10).map(async ({ id, snippet }) =>
          mailItem({ ...(await api(`${GMAIL}/threads/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`)), snippet }, profile.emailAddress))));
      }
      return { count: label.threadsUnread ?? 0, items: items.sort((a, b) => b.at - a.at) };
    },

    // Только письма не новее before: пришедшее после показа списка человек ещё не видел.
    async markMailRead(before) {
      const q = `${UNREAD} before:${Math.floor(before / 1000) + 1}`;
      const ids = [];
      let pageToken;
      do {
        const page = await api(`${GMAIL}/messages?${new URLSearchParams({ q, maxResults: '500', ...(pageToken ? { pageToken } : {}) })}`);
        ids.push(...(page.messages ?? []).map((m) => m.id));
        pageToken = page.nextPageToken;
      } while (pageToken);
      for (let i = 0; i < ids.length; i += 1000) {
        await api(`${GMAIL}/messages/batchModify`, { method: 'POST', body: { ids: ids.slice(i, i + 1000), removeLabelIds: ['UNREAD'] } });
      }
      return ids.length;
    },

    async todayMeetings(now = Date.now()) {
      const end = new Date(now);
      end.setHours(24, 0, 0, 0);
      const events = [];
      let pageToken;
      do {
        const page = await api(`${CALENDAR}?${new URLSearchParams({
          timeMin: new Date(now).toISOString(), timeMax: end.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250',
          ...(pageToken ? { pageToken } : {}),
        })}`);
        events.push(...(page.items ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken);
      return toMeetings(events, now);
    },
  };
}

// «Иван Петров <ivan@x.ru>» → «Иван Петров»; без имени — адрес.
export function senderName(from) {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(from);
  return m ? m[1].trim() || m[2].trim() : from.trim();
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const plain = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, n) => ENTITIES[n]);

function mailItem(thread, email) {
  const messages = thread.messages ?? [];
  const latest = messages.filter((m) => m.labelIds?.includes('UNREAD')).at(-1) ?? messages.at(-1);
  const header = (name) => latest?.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
  return {
    id: thread.id,
    title: header('subject') || '(без темы)',
    from: senderName(header('from')) || '(без отправителя)',
    text: plain(thread.snippet ?? ''),
    at: Number(messages.at(-1)?.internalDate ?? 0),
    url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}#inbox/${thread.id}`,
  };
}

const NOT_MEETINGS = new Set(['outOfOffice', 'workingLocation', 'focusTime', 'birthday']);
const VIDEO_URL = /https:\/\/(?:[\w-]+\.)*(?:zoom\.us\/j\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join\/|telemost\.yandex\.ru\/j\/)[^\s<>()"]+/;

// Только встречи, которые ещё не начались: без отменённых, отклонённых и событий на весь день.
export function toMeetings(events, now) {
  return events
    .filter((e) => e.status !== 'cancelled' && e.start?.dateTime && Date.parse(e.start.dateTime) > now
      && !NOT_MEETINGS.has(e.eventType) && e.attendees?.find((a) => a.self)?.responseStatus !== 'declined')
    .map((e) => ({
      id: e.id,
      title: e.summary?.trim() || 'Без названия',
      at: Date.parse(e.start.dateTime),
      end: Date.parse(e.end.dateTime),
      // Тот же сайт, что у самого календаря: иначе открытая вкладка не найдётся.
      url: e.htmlLink.replace('https://www.google.com/calendar/', 'https://calendar.google.com/calendar/'),
      call: e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri
        ?? VIDEO_URL.exec(plain(`${e.location ?? ''} ${e.description ?? ''}`))?.[0] ?? null,
    }))
    .sort((a, b) => a.at - b.at);
}

// Вход: открываем страницу Google, ждём код на 127.0.0.1, отдаём refresh token.
export async function googleLogin({ clientId, clientSecret, openUrl, fetchImpl = fetch, timeoutMs = SIGN_IN_MS }) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('base64url');
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}/`;
  let timer;
  try {
    const code = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new CliError('Вход в Google не завершён за 5 минут. Повтори: fsh google login.', 1, 'canceled')), timeoutMs);
      server.on('request', (req, res) => {
        const url = new URL(req.url, redirectUri);
        // Чужой запрос (favicon, сканер портов) ожидание не трогает.
        if (url.pathname !== '/' || url.searchParams.get('state') !== state) return void res.writeHead(404).end();
        const got = url.searchParams.get('code');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          .end(`<!doctype html><meta charset="utf-8"><p>${got ? 'Код получен. Вернись в терминал или Pi.' : 'Вход отменён.'}</p>`);
        got ? resolve(got) : reject(new CliError(`Google не дал доступ: ${url.searchParams.get('error') ?? 'нет кода'}.`, 1, 'canceled'));
      });
    });
    code.catch(() => {}); // отказ раньше await ниже не должен ронять процесс
    await openUrl(`https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
      access_type: 'offline', prompt: 'consent', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })}`);
    const body = await tokenRequest({ clientId, clientSecret, fetchImpl }, {
      grant_type: 'authorization_code', code: await code, code_verifier: verifier, redirect_uri: redirectUri,
    });
    const granted = new Set((body.scope ?? '').split(' '));
    const missing = SCOPES.filter((s) => !granted.has(s));
    if (missing.length) throw new CliError(`Google выдал не все права, нет: ${missing.join(', ')}. Повтори вход и отметь все галочки.`, 1, 'usage');
    if (!body.refresh_token) throw new CliError('Google не вернул refresh token.', 1, 'api_failed');
    return body.refresh_token;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
