import { execFile } from 'node:child_process';
import { showOpenTab } from '../chrome.js';
import { googleLogin } from '../google.js';
import { dismiss, loadSource, markRead, SOURCES } from '../inbox.js';
import { STATE_ROOT } from '../pause.js';
import { readSecret, writeSecret } from '../secrets.js';
import { finish } from '../output.js';
import { confirm } from '../ui.js';
import { CliError } from '../errors.js';

const USAGE = 'fsh inbox [источник…] | fsh inbox read <gmail|jira> [--before <мс>] -y | fsh inbox dismiss <id напоминания> | fsh inbox open <источник|ссылка>';

// Ссылка уходит в Chrome рабочим профилем: в чужом профиле Jira и почта попросят вход.
export function openInChrome(cfg, url, { run = execFile } = {}) {
  if (!/^https:\/\//.test(url)) throw new CliError(`Открываю только https-ссылки, а это: ${url}`, 1, 'usage');
  const profile = cfg.inbox?.chromeProfile;
  if (!profile) throw new CliError('В конфиге нет inbox.chromeProfile: каталог профиля Chrome, например "Profile 2".', 1, 'config_invalid');
  return new Promise((resolve, reject) => run('open', ['-na', 'Google Chrome', '--args', `--profile-directory=${profile}`, url],
    (err) => (err ? reject(new CliError(`Chrome не открылся: ${err.message}`, 1, 'api_failed')) : resolve())));
}

// Открытый сайт показываем в его вкладке, новую заводим, только когда его нет.
const openSite = async (cfg, url, page) => { if (!await showOpenTab(cfg, url, { page })) await openInChrome(cfg, url); };

export async function cmdInbox(ctx, args, opts = {}, { root = STATE_ROOT, open = openSite } = {}) {
  const [sub, ...rest] = args;
  let result;
  if (sub === 'open') {
    const url = SOURCES.includes(rest[0]) ? ctx.cfg.inbox?.links?.[rest[0]] : rest[0];
    if (!url) throw new CliError(`Не знаю, что открыть. ${USAGE}. Ссылки источников лежат в inbox.links.`, 1, 'usage');
    await open(ctx.cfg, url, SOURCES.includes(rest[0]));
    result = { ok: true, opened: url };
  } else if (sub === 'read') {
    if (!['gmail', 'jira'].includes(rest[0])) throw new CliError(`Прочитанным отмечаются gmail и jira. ${USAGE}`, 1, 'usage');
    if (!opts.yes && !opts.asObject && !confirm(`Отметить прочитанным всё в ${rest[0]}? [y/N] `)) throw new CliError('Отменено.', 0, 'canceled');
    if (opts.before != null && !(Number.isSafeInteger(opts.before) && opts.before > 0)) throw new CliError('--before ждёт время в миллисекундах.', 1, 'usage');
    result = { ok: true, source: rest[0], marked: await markRead(rest[0], { ctx, root, before: opts.before }) };
  } else if (sub === 'dismiss') {
    if (!rest[0]) throw new CliError(`Нужен id напоминания. ${USAGE}`, 1, 'usage');
    dismiss(root, rest[0]);
    result = { ok: true, dismissed: rest[0] };
  } else {
    const unknown = args.filter((a) => !SOURCES.includes(a));
    if (unknown.length) throw new CliError(`Нет такого источника: ${unknown.join(', ')}. Есть: ${SOURCES.join(', ')}.`, 1, 'usage');
    const names = args.length ? args : SOURCES;
    // Битый файл состояния одного источника остальных не прячет.
    const loaded = await Promise.all(names.map((n) => loadSource(n, { ctx, root }).catch((err) => (
      { ok: false, error: { code: 'state_broken', message: `состояние ${n} не читается: ${err.message}` } }))));
    result = { ok: true, sources: Object.fromEntries(names.map((n, i) => [n, loaded[i]])) };
  }
  if (opts.asObject) return result;
  if (opts.json) finish(true, result);
  else render(result);
  return result;
}

export async function cmdGoogle(ctx, args, opts = {}, { open = openInChrome, login = googleLogin, write = writeSecret } = {}) {
  if (args[0] !== 'login') throw new CliError('Использование: fsh google login', 1, 'usage');
  const token = await login({
    clientId: readSecret('google-client-id'), clientSecret: readSecret('google-client-secret'),
    openUrl: (url) => open(ctx.cfg, url),
  });
  write('google', token);
  const result = { ok: true, signed_in: true };
  if (opts.json) finish(true, result);
  else console.log('✅ Google подключён: почта и календарь.');
  return result;
}

const time = (ms) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function render(r) {
  if (r.opened) return console.log(`Открыто: ${r.opened}`);
  if (r.dismissed) return console.log('Напоминание закрыто.');
  if (r.source) return console.log(`Отмечено прочитанным в ${r.source}: ${r.marked}`);
  for (const [name, s] of Object.entries(r.sources)) {
    if (!s.ok) console.log(`❌ ${name}: ${s.error.message}`);
    else if (s.limits) console.log(`${name}: ${s.limits.map((l) => `${l.title} ${l.used}%`).join(' · ')}`);
    else console.log(`${name}: ${s.count}${s.other ? ' (есть и другое непрочитанное)' : ''}`);
    for (const i of s.items ?? []) console.log(`  ${time(i.at)}  ${i.title}${i.from ? ` - ${i.from}: ${i.text}` : ''}`);
  }
}
