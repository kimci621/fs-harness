import { execFile } from 'node:child_process';
import { CliError } from './errors.js';
import { truncate } from './format.js';

// Вкладки Chrome через osascript: найти уже открытый сайт и показать его вместо новой вкладки.
const LIST = `function run() {
  const chrome = Application('Google Chrome');
  if (!chrome.running()) return '[]';
  return JSON.stringify(chrome.windows().filter((w) => w.mode() === 'normal').map((w) => ({
    id: String(w.id()), tabs: w.tabs().map((t) => ({ id: String(t.id()), url: t.url() || '', title: t.title() || '' })),
  })));
}`;
const SHOW = `function run([windowId, tabId, url]) {
  const chrome = Application('Google Chrome');
  const w = chrome.windows().find((one) => String(one.id()) === windowId);
  const index = w ? w.tabs().findIndex((t) => String(t.id()) === tabId) : -1;
  if (index < 0) throw new Error('вкладка уже закрыта, нажми ещё раз');
  if (url) w.tabs[index].url = url;
  w.activeTabIndex = index + 1;
  if (w.minimized()) w.minimized = false;
  w.index = 1;
  chrome.activate();
}`;

const script = (run, code, args = []) => new Promise((resolve, reject) => run('osascript', ['-l', 'JavaScript', '-e', code, ...args], { timeout: 15_000 },
  (err, stdout) => (err
    ? reject(new CliError(`Chrome не отдал вкладки: ${truncate(err.message, 300)}. Проверь доступ: Системные настройки → Конфиденциальность → Автоматизация.`, 1, 'api_failed'))
    : resolve(stdout))));

const place = (url) => {
  const u = new URL(url);
  return u.origin + u.pathname.replace(/\/$/, '') + u.hash;
};
const under = (url, base) => url === base || (url.startsWith(base) && /[/#?]/.test(url[base.length]));

// Какую вкладку показать. page - это страница сайта целиком: фильтры и вложенный раздел её не меняют.
// navigate - сайт открыт, но на другом месте.
export function pickTab(windows, url, { sites, email, page }) {
  const { host } = new URL(url);
  if (!sites.includes(host)) return null;
  const tabs = windows
    // Чужая почта в окне - это другой профиль Chrome.
    // ponytail: профиля в API нет; личное окно с календарём, но без Gmail, от рабочего не отличить.
    .filter((w) => !w.tabs.some((t) => t.url.startsWith('https://mail.google.com/') && /@/.test(t.title) && !t.title.includes(email)))
    .flatMap((w) => w.tabs.filter((t) => URL.canParse(t.url) && new URL(t.url).host === host).map((t) => ({ window: w.id, tab: t.id, url: t.url })));
  const same = tabs.find((t) => t.url === url) ?? (page ? tabs.find((t) => under(place(t.url), place(url))) : undefined);
  const found = same ?? tabs[0];
  return found ? { window: found.window, tab: found.tab, navigate: !same } : null;
}

// true - показали открытую вкладку, false - такого сайта среди вкладок нет.
export async function showOpenTab(cfg, url, { page, run = execFile }) {
  const { links, email } = cfg.inbox ?? {};
  if (!links || !email) throw new CliError('В конфиге нужны inbox.links и inbox.email: по ним узнаётся рабочая вкладка.', 1, 'config_invalid');
  const sites = Object.values(links).map((l) => new URL(l).host);
  if (!sites.includes(new URL(url).host)) return false;
  const found = pickTab(JSON.parse(await script(run, LIST)), url, { sites, email, page });
  if (!found) return false;
  await script(run, SHOW, [found.window, found.tab, found.navigate ? url : '']);
  return true;
}
