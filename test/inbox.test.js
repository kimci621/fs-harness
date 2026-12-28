import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGoogle, googleLogin, SCOPES, toMeetings } from '../src/google.js';
import { writeFileSync } from 'node:fs';
import { dismiss, feedJql, jiraUnread, loadSource, markRead, mattermostUnread, parseUsage, readState, reminders, writeState } from '../src/inbox.js';
import { cmdInbox, openInChrome } from '../src/commands/inbox.js';

const root = () => mkdtempSync(path.join(tmpdir(), 'fsh-inbox-'));
const NOW = Date.parse('2026-12-28T10:00:00Z');
const at = (iso) => Date.parse(iso);
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

test('календарь: только будущие встречи, без отменённых, отклонённых и событий на весь день', () => {
  const ev = (id, start, extra = {}) => ({ id, summary: id, htmlLink: `https://c/${id}`, start: { dateTime: start }, end: { dateTime: start }, ...extra });
  const list = toMeetings([
    ev('позже', '2026-12-28T12:00:00Z', { location: 'https://zoom.us/j/123' }),
    ev('скоро', '2026-12-28T10:30:00Z'),
    ev('идёт', '2026-12-28T09:59:00Z'),
    ev('отменена', '2026-12-28T11:00:00Z', { status: 'cancelled' }),
    ev('отклонил', '2026-12-28T11:00:00Z', { attendees: [{ self: true, responseStatus: 'declined' }] }),
    { ...ev('весь день', ''), start: { date: '2026-12-28' }, end: { date: '2026-12-29' } },
  ], NOW);
  assert.deepEqual(list.map((m) => m.id), ['скоро', 'позже']);
  assert.equal(list[1].call, 'https://zoom.us/j/123');
});

test('напоминания за 15, 10, 5 и 1 минуту; перенос встречи даёт новые ключи', () => {
  const m = { id: 'a', at: at('2026-12-28T11:00:00Z') };
  const r = reminders([m]);
  assert.deepEqual(r.map((x) => [x.minutes, new Date(x.at).toISOString().slice(11, 16)]), [[15, '10:45'], [10, '10:50'], [5, '10:55'], [1, '10:59']]);
  assert.notEqual(reminders([{ ...m, at: m.at + 60_000 }])[0].id, r[0].id);
});

test('usage: проценты и время сброса, в том числе дата с годом', () => {
  const l = parseUsage('Current session: 14% used · 52m of 5h · resets Dec 28 at 2:40pm (Europe/Moscow)\nCurrent week (all models): 20% used · day 3 of 7 · resets Jan 2, 2027 at 9am (Europe/Moscow)', NOW);
  assert.deepEqual(l.map((x) => [x.title, x.used, new Date(x.resets).toISOString()]), [
    ['5 часов', 14, '2026-12-28T11:40:00.000Z'], ['Неделя', 20, '2027-01-02T06:00:00.000Z'],
  ]);
  assert.throws(() => parseUsage('Please log in'), /без лимитов/);
});

function jiraStub() {
  const other = { accountId: 'other', displayName: 'Оля' };
  const me = { accountId: 'me', displayName: 'Я' };
  return {
    myself: async () => ({ accountId: 'me' }),
    searchJql: async () => ({ issues: [
      { key: 'FIT-1', fields: { summary: 'Новое', updated: '2026-12-28T09:00:00Z' } },
      { key: 'FIT-2', fields: { summary: 'Старое', updated: '2026-12-01T09:00:00Z' } },
    ], cursor: null }),
    api: async (p) => {
      assert.match(p, /FIT-1/, 'старую задачу не читаем');
      return { comments: [{ id: '1', author: other, created: '2026-12-28T08:00:00Z', body: 'Посмотри' }, { id: '2', author: me, created: '2026-12-28T08:30:00Z', body: 'Моё' }] };
    },
    changelog: async () => [
      { id: '3', author: other, created: '2026-12-28T09:00:00Z', items: [{ field: 'status', fromString: 'Ревью', toString: 'В работе' }] },
      { id: '4', author: other, created: '2026-12-28T09:00:00Z', items: [{ field: 'Rank', fromString: '', toString: 'x' }] },
      { id: '5', author: other, created: '2026-12-20T09:00:00Z', items: [{ field: 'status', fromString: 'a', toString: 'b' }] },
    ],
  };
}

test('jira: чужие комментарии и правки после отметки, свои и служебные мимо', async () => {
  const r = await jiraUnread(jiraStub(), { baseUrl: 'https://j/', readAt: at('2026-12-28T00:00:00Z') });
  assert.equal(r.count, 2);
  assert.deepEqual(r.items.map((i) => i.text), ['Статус: Ревью → В работе', 'Посмотри']);
  assert.equal(r.items[1].url, 'https://j/browse/FIT-1?focusedCommentId=1');
});

test('jira read: отметка по времени показанного списка, следующий опрос его не возвращает', async () => {
  const dir = root();
  const ctx = { jira: jiraStub, cfg: { jira: { baseUrl: 'https://j' } } };
  assert.equal((await loadSource('jira', { ctx, root: dir, now: NOW })).count, 2);
  assert.equal(await markRead('jira', { ctx, root: dir }), 2);
  assert.equal(readState(dir, 'jira').readAt, NOW);
  assert.equal((await loadSource('jira', { ctx, root: dir, now: NOW + 1000 })).count, 0);
});

test('jira: опрос, начатый до отметки, не возвращает прочитанное', async () => {
  const dir = root();
  writeState(dir, 'jira', { at: NOW, readAt: at('2026-12-28T00:00:00Z'), count: 0, items: [] });
  const j = jiraStub();
  const ctx = { cfg: { jira: { baseUrl: 'https://j' } }, jira: () => ({ ...j, changelog: async () => {
    writeState(dir, 'jira', { at: NOW, readAt: NOW, count: 0, items: [] });
    return j.changelog();
  } }) };
  assert.equal((await loadSource('jira', { ctx, root: dir, now: NOW + 1 })).count, 0);
  assert.equal(readState(dir, 'jira').readAt, NOW);
});

test('сбой источника: ошибка видна, последние данные на месте', async () => {
  const dir = root();
  writeState(dir, 'gmail', { at: 5, count: 3, items: [] });
  const r = await loadSource('gmail', { ctx: { google: () => { throw Object.assign(new Error('нет ключа'), { code: 'secret_missing' }); } }, root: dir });
  assert.deepEqual([r.ok, r.error.code, r.count, r.at], [false, 'secret_missing', 3, 5]);
});

test('mattermost: лички один раз на все команды, заглушённый канал не точка, треды в счёте', async () => {
  const chan = (id, total) => ({ id, total_msg_count_root: total });
  const mem = (id, mentions, read, mark = 'all') => ({ channel_id: id, mention_count_root: mentions, msg_count_root: read, notify_props: { mark_unread: mark } });
  const asked = [];
  const mm = (muted) => ({
    teams: async () => [{ id: 't1' }, { id: 't2' }],
    myChannels: async () => [chan('dm', 5), chan('news', 9)],
    api: async (p) => {
      asked.push(p);
      if (p.startsWith('/config')) return { CollapsedThreads: 'always_on' };
      if (p.includes('preferences')) return [];
      if (p.includes('members')) return [mem('dm', 2, 5), mem('news', 0, 1, muted ? 'mention' : 'all')];
      return { total_unread_mentions: p.includes('/t1/') ? 1 : 0, total_unread_threads: 0 };
    },
  });
  assert.deepEqual(await mattermostUnread(mm(true)), { count: 3, other: false, items: [] });
  assert.equal((await mattermostUnread(mm(false))).other, true);
  assert.ok(asked.some((p) => p.includes('/t2/threads') && p.includes('excludeDirect=true')));
});

test('gmail read: снимается только UNREAD и только у писем не новее показанного списка', async () => {
  const calls = [];
  const fetchImpl = async (url, o) => {
    calls.push([url, o]);
    if (url.includes('/token')) return json({ access_token: 't' });
    if (url.includes('batchModify')) return { ok: true, status: 204 };
    return json(url.includes('pageToken=p2') ? { messages: [{ id: 'm2' }] } : { messages: [{ id: 'm1' }], nextPageToken: 'p2' });
  };
  const dir = root();
  writeState(dir, 'gmail', { at: NOW, count: 2, items: [{}] });
  assert.equal(await markRead('gmail', { ctx: { google: () => createGoogle({ fetchImpl }) }, root: dir }), 2);
  assert.equal(new URL(calls[1][0]).searchParams.get('q'), `in:inbox is:unread before:${NOW / 1000 + 1}`);
  assert.deepEqual(JSON.parse(calls.at(-1)[1].body), { ids: ['m1', 'm2'], removeLabelIds: ['UNREAD'] });
  assert.equal(readState(dir, 'gmail').count, 0);
});

test('google login: чужой state не принимается, урезанные права - ошибка', async () => {
  const run = (scope) => googleLogin({
    clientId: 'c', clientSecret: 's',
    openUrl: async (u) => {
      const q = new URL(u).searchParams;
      assert.equal((await fetch(`${q.get('redirect_uri')}?state=чужой&code=x`)).status, 404);
      await fetch(`${q.get('redirect_uri')}?state=${q.get('state')}&code=ok`);
    },
    fetchImpl: async (_, o) => {
      assert.equal(new URLSearchParams(o.body).get('code'), 'ok');
      return json({ access_token: 'a', refresh_token: 'r', scope });
    },
  });
  assert.equal(await run(SCOPES.join(' ')), 'r');
  await assert.rejects(run(SCOPES[1]), /не все права/);
});

test('open: ссылка источника из конфига, рабочий профиль, не https - отказ', async () => {
  const cfg = { inbox: { chromeProfile: 'Profile 2', links: { gmail: 'https://mail.google.com/' } } };
  const ran = [];
  const run = (bin, args, cb) => { ran.push([bin, ...args]); cb(null); };
  await cmdInbox({ cfg }, ['open', 'gmail'], { asObject: true }, { open: (c, u) => openInChrome(c, u, { run }) });
  assert.deepEqual(ran[0].slice(-2), ['--profile-directory=Profile 2', 'https://mail.google.com/']);
  assert.throws(() => openInChrome(cfg, 'file:///etc/passwd', { run }), /https/);
  await assert.rejects(cmdInbox({ cfg }, ['open', 'jira'], { asObject: true }), /inbox.links/);
});

test('inbox read: календарь прочитанным не отмечается', async () => {
  await assert.rejects(cmdInbox({ cfg: {} }, ['read', 'calendar'], { yes: true }), /gmail и jira/);
});

test('read --before: то, что пришло после показанного списка, остаётся', async () => {
  const dir = root();
  const items = [{ id: 'новое', at: NOW + 20_000 }, { id: 'видел', at: NOW - 1000 }];
  for (const n of ['jira', 'gmail']) writeState(dir, n, { at: NOW + 30_000, count: 2, items });
  const asked = [];
  const ctx = { google: () => ({ markMailRead: async (b) => { asked.push(b); return 1; } }) };
  for (const n of ['jira', 'gmail']) {
    await cmdInbox({ ...ctx, cfg: {} }, ['read', n], { asObject: true, before: NOW }, { root: dir });
    assert.deepEqual(readState(dir, n).items.map((i) => i.id), ['новое']);
  }
  assert.equal(readState(dir, 'jira').readAt, NOW);
  assert.deepEqual(asked, [NOW]);
  await assert.rejects(cmdInbox({ cfg: {} }, ['read', 'jira'], { asObject: true, before: NaN }, { root: dir }), /миллисекундах/);
});

test('календарь без связи: начавшиеся встречи из прошлых данных уходят', async () => {
  const dir = root();
  writeState(dir, 'calendar', { at: 1, count: 2, items: [{ id: 'шла', at: NOW - 1 }, { id: 'будет', at: NOW + 1 }] });
  const r = await loadSource('calendar', { ctx: { google: () => { throw new Error('нет связи'); } }, root: dir, now: NOW });
  assert.deepEqual([r.ok, r.count, r.items.map((m) => m.id)], [false, 1, ['будет']]);
});

test('закрытое напоминание помнит fsh, а не клиент', async () => {
  const dir = root();
  const m = { id: 'a', at: NOW + 600_000 };
  dismiss(dir, `a@${m.at}#10`, NOW);
  const r = await loadSource('calendar', { ctx: { google: () => ({ todayMeetings: async () => [m] }) }, root: dir, now: NOW });
  assert.deepEqual(r.reminders.filter((x) => x.dismissed).map((x) => x.minutes), [10]);
});

test('usage: незнакомый формат сброса - срок неизвестен, а не выдуман', () => {
  for (const t of ['in 3h 20m', '14:40', 'soon']) assert.equal(parseUsage(`Current session: 1% used · resets ${t}`, NOW)[0].resets, null);
});

test('jira: любое поле, кроме служебных; снятая с меня задача и глубина от отметки в запросе', async () => {
  const j = { ...jiraStub(), changelog: async () => [{ id: '9', author: { accountId: 'x' }, created: '2026-12-28T09:00:00Z', items: [
    { field: 'Story Points', fromString: '1', toString: '3' }, { field: 'description', fromString: 'a', toString: 'b' }, { field: 'Rank', fromString: '', toString: 'x' },
  ] }] };
  const r = await jiraUnread(j, { baseUrl: 'https://j', readAt: at('2026-12-28T08:45:00Z'), now: NOW });
  assert.equal(r.items[0].text, 'Story Points: 1 → 3; Изменено описание');
  const jql = feedJql(['Dev'], NOW - 20 * 86_400_000, NOW);
  assert.match(jql, /assignee was currentUser\(\).*"Dev" = currentUser\(\).*updated >= -21d/);
});

test('битый файл одного источника остальных не прячет', async () => {
  const dir = root();
  writeState(dir, 'jira', {});
  writeFileSync(path.join(dir, 'inbox', 'jira.json'), '{битый');
  const ctx = { cfg: { jira: { baseUrl: 'https://j' } }, jira: jiraStub, google: () => ({ todayMeetings: async () => [] }) };
  const r = await cmdInbox(ctx, ['jira', 'calendar'], { asObject: true }, { root: dir });
  assert.equal(r.sources.jira.error.code, 'state_broken');
  assert.equal(r.sources.calendar.ok, true);
});
