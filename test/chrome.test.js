import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickTab, showOpenTab } from '../src/chrome.js';
import { toMeetings } from '../src/google.js';

const EMAIL = 'me@work.ru';
const links = { jira: 'https://j.net/boards/946?filter=&groupBy=assignee', gmail: 'https://mail.google.com/mail/u/0/#inbox', mattermost: 'https://mm.ru/team/threads' };
const sites = ['j.net', 'mail.google.com', 'mm.ru'];
const win = (id, ...urls) => ({ id, tabs: urls.map((u, i) => (typeof u === 'string' ? { id: `${id}${i}`, url: u, title: '' } : { id: `${id}${i}`, ...u })) });
const pick = (windows, url, page = false) => pickTab(windows, url, { sites, email: EMAIL, page });

test('страница сайта уже открыта: показываем без перезагрузки, фильтры и раздел не важны', () => {
  assert.deepEqual(pick([win('a', 'https://x.ru/', 'https://j.net/boards/946?filter=my')], links.jira, true), { window: 'a', tab: 'a1', navigate: false });
  assert.equal(pick([win('a', 'https://mm.ru/team/threads/abc')], links.mattermost, true).navigate, false);
  assert.equal(pick([win('a', 'https://mail.google.com/mail/u/0/#inbox')], links.gmail, true).navigate, false);
});

test('сайт открыт на другом месте: та же вкладка переходит по ссылке', () => {
  assert.deepEqual(pick([win('a', 'https://j.net/browse/FIT-1')], 'https://j.net/browse/FIT-2'), { window: 'a', tab: 'a0', navigate: true });
  assert.equal(pick([win('a', 'https://j.net/boards/9467')], links.jira, true).navigate, true);
  assert.equal(pick([win('a', 'https://j.net/browse/FIT-1')], 'https://j.net/browse/FIT-1?focusedCommentId=5').navigate, true);
});

test('точное совпадение важнее первой вкладки сайта', () => {
  assert.equal(pick([win('a', 'https://j.net/boards/946'), win('b', 'https://j.net/browse/FIT-2')], 'https://j.net/browse/FIT-2').tab, 'b0');
});

test('окно с чужой почтой - другой профиль, его не трогаем', () => {
  const mine = win('a', { url: links.gmail, title: `Входящие - ${EMAIL}` });
  const other = win('b', { url: links.gmail, title: 'Входящие - home@gmail.com' }, 'https://j.net/boards/946');
  assert.equal(pick([other], links.gmail, true), null);
  assert.equal(pick([other], links.jira, true), null);
  assert.equal(pick([other, mine], links.gmail, true).window, 'a');
});

test('сайта нет среди вкладок или он не из списка (звонок) - открываем как раньше', async () => {
  assert.equal(pick([win('a', 'https://x.ru/')], links.jira, true), null);
  const cfg = { inbox: { links, email: EMAIL } };
  const run = () => assert.fail('для звонка Chrome не опрашиваем');
  assert.equal(await showOpenTab(cfg, 'https://us06web.zoom.us/j/1', { run }), false);
});

test('showOpenTab: адрес передаётся только при переходе, отказ macOS виден', async () => {
  const cfg = { inbox: { links, email: EMAIL } };
  const calls = [];
  const run = (bin, args, o, cb) => { calls.push(args.slice(4)); cb(null, JSON.stringify([win('a', 'https://j.net/boards/946')])); };
  assert.equal(await showOpenTab(cfg, links.jira, { page: true, run }), true);
  assert.equal(await showOpenTab(cfg, 'https://j.net/browse/FIT-2', { run }), true);
  assert.deepEqual(calls, [[], ['a', 'a0', ''], [], ['a', 'a0', 'https://j.net/browse/FIT-2']]);
  await assert.rejects(showOpenTab(cfg, links.jira, { run: (b, a, o, cb) => cb(new Error('Not authorized')) }), /Not authorized.*Автоматизация/);
});

test('ссылка встречи ведёт на тот же сайт, что и календарь', () => {
  const t = '2026-12-28T12:00:00Z';
  const [m] = toMeetings([{ id: 'a', htmlLink: 'https://www.google.com/calendar/event?eid=x', start: { dateTime: t }, end: { dateTime: t } }], 0);
  assert.equal(m.url, 'https://calendar.google.com/calendar/event?eid=x');
});
