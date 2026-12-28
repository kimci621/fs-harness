import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { recordStep } from './auto-queue.js';
import { sayInThread } from './auto-chat.js';
import { cmdDeploy } from './commands/deploy.js';
import { permalink } from './commands/mm.js';
import { expandHome } from './config.js';
import { CliError } from './errors.js';
import { truncate } from './format.js';
import { renderTemplate } from './prompts.js';
import { resolveMR } from './resolve.js';
import { jsonFrom, runSkill } from './skill-run.js';
import { escapeHtml } from './tgbot.js';
import { dayMonth } from './workdays.js';
import { acquireWorkspace } from './workspace.js';

// Просьба выкатить ветку на стенд: свободный слот, выкладка, снимки страницы в тред.
const SLOTS = 10;
const SHOTS_MS = 30 * 60_000;
export const MAIN = /^(dev|master|main)$/i;
// Повтор не поможет: ветки нет, сборка красная. Об этом сразу пишем в тред.
const FINAL = new Set(['usage', 'job_not_found', 'build_failed', 'deploy_failed']);

// Выкатывать нечего: такой ветки среди открытых MR нет или их несколько.
export const NO_MR = new Set(['mr_not_found', 'mr_ambiguous']);

// Что сейчас на стендах. Стенды не заведены в GitLab как environments, поэтому смотрим последние джобы.
// ponytail: 2000 джоб - это около пяти дней работы команды; кто выкатил раньше, того слот считаем свободным.
export async function readSlots(g, repo, { pages = 20, step = 5 } = {}) {
  const slots = new Map();
  for (let page = 1; page <= pages && slots.size < SLOTS; page += step) {
    const got = await Promise.all(Array.from({ length: step }, (_, i) => g.api(repo, `/jobs?scope[]=success&scope[]=running&per_page=100&page=${page + i}`)));
    for (const job of got.flat()) {
      const m = /^deploy_dev(\d*)$/.exec(job.name);
      const n = m && Number(m[1] || 1);
      if (n && !slots.has(n)) slots.set(n, { ref: job.ref, user: job.user?.username ?? '', at: Date.parse(job.finished_at ?? job.created_at) });
    }
    if (got.some((p) => p.length < 100)) break;
  }
  return slots;
}

const iidOf = (ref) => Number(/^refs\/merge-requests\/(\d+)\//.exec(ref)?.[1]) || null;
const isOf = (slot, mr) => iidOf(slot.ref) === mr.iid || slot.ref === mr.source_branch;

// Чей открытый MR стоит на слоте; null - слот можно брать.
async function owner(g, repo, slot) {
  if (!slot || MAIN.test(slot.ref)) return null;
  const iid = iidOf(slot.ref);
  const mr = iid ? await g.getMR(repo, iid) : (await g.listOpenMRs(repo, { source_branch: slot.ref }))?.[0];
  return mr?.state === 'opened' ? { iid: mr.iid, branch: mr.source_branch, user: slot.user, at: slot.at } : null;
}

// named - слот назвали в просьбе. Иначе: где эта ветка уже стоит, потом пустой, потом самый давний из свободных.
export async function pickSlot(g, repo, mr, named = null) {
  const slots = await readSlots(g, repo);
  if (named) return { slot: named, was: slots.has(named) && !isOf(slots.get(named), mr) ? await owner(g, repo, slots.get(named)) : null };
  const all = Array.from({ length: SLOTS }, (_, i) => i + 1).sort((a, b) => (slots.get(a)?.at ?? 0) - (slots.get(b)?.at ?? 0));
  const mine = all.findLast((n) => slots.has(n) && isOf(slots.get(n), mr));
  if (mine) return { slot: mine, was: null };
  const busy = [];
  for (const n of all) {
    const who = await owner(g, repo, slots.get(n));
    if (!who) return { slot: n, was: null };
    busy.push({ slot: n, ...who });
  }
  return { slot: null, busy };
}

const about = (o) => `\`${o.branch}\` (!${o.iid}, ${o.user}, ${dayMonth(o.at)})`;
export const standUrl = (cfg, slot) => String(cfg.stand?.url ?? '').replace('{n}', slot > 1 ? slot : '');

// Снимки страницы, где видно изменение: страницу находит сессия, снимает скрипт проекта.
export async function shootStand({ cfg, ctx, mr, url, dir, signal }, { skill = runSkill, acquire = acquireWorkspace, fetchImpl = fetch } = {}) {
  // Стенды видны не из каждой сети: без ответа сессию не зовём.
  await fetchImpl(url, { signal: AbortSignal.timeout(20_000) }).catch((err) => {
    throw new CliError(`${url} отсюда не открывается (${err.cause?.code ?? err.message}), нужен VPN?`, 1, 'stand_unreachable');
  });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const { workspace } = cfg;
  // Отдельная копия: скрипт проекта отмечает снятую вёрстку, и отметка не должна лечь на ветку владельца.
  const ws = await acquire({
    mode: 'ephemeral-worktree', action: 'shots', project: expandHome(cfg.projectDir), ref: mr.source_branch, refs: [mr.source_branch, mr.target_branch], key: String(mr.iid),
    rules: true, deps: workspace?.deps, ...(workspace?.root ? { root: expandHome(workspace.root) } : {}),
  });
  try {
    const { text: prompt } = renderTemplate('stand-shots', { mr: mr.web_url, target: mr.target_branch, url, shots: cfg.stand.shots, dir });
    const res = jsonFrom(await skill({ prompt, cwd: ws.dir, timeoutMs: SHOTS_MS, signal }));
    return { ...res, files: readdirSync(dir).filter((f) => f.endsWith('.png')).sort().map((f) => path.join(dir, f)) };
  } finally {
    ws.cleanup(false);
  }
}

export async function deployJob(job, { cfg, ctx, signal, stateRoot, log, retryMs }, { deploy = cmdDeploy, shoot = shootStand } = {}) {
  const { g, repo } = ctx;
  const at = { ...job.at };
  const save = (patch) => recordStep(stateRoot, job, { at: Object.assign(at, patch) }, { signal, log, retryMs });
  const label = job.backend ? 'бэкенд' : 'фронт';
  let mr;
  try {
    // После выкладки MR могли влить, а поиск видит только открытые.
    mr = at.mr ?? await resolveMR(g, repo, job.query);
    if (!at.slot) {
      const { slot, was, busy } = await pickSlot(g, repo, mr, job.slot);
      if (!slot) {
        await sayInThread(ctx, job.chat, `Все стенды заняты открытыми MR. Скажи, какой можно занять:\n${busy.map((b) => `- dev${b.slot}: ${about(b)}`).join('\n')}`);
        return { result: { deploy: 'busy' } };
      }
      await save({ slot, was });
    }
    if (!at.done) {
      const res = await deploy(g, repo, [String(mr.iid), at.slot], { asObject: true, quiet: true, buildJob: cfg.buildJob || undefined });
      // Стенд выкачен: сбой чата ниже повторит только ответ.
      const { iid, title, web_url, source_branch, target_branch } = mr;
      await save({ done: true, url: standUrl(cfg, at.slot) || res.deploy?.web_url || '', mr: { iid, title, web_url, source_branch, target_branch } });
    }
    if (!at.told) {
      await sayInThread(ctx, job.chat, [
        `Выкатил ${label}: \`${mr.source_branch}\` → dev${at.slot}, MR !${mr.iid}`,
        at.was ? `До этого там была ${about(at.was)}.` : '',
        at.url,
      ].filter(Boolean).join('\n'));
      await save({ told: true });
    }
  } catch (err) {
    // Просьбу поняли не так или назвали не то: автору эта ошибка ничего не скажет.
    if (NO_MR.has(err.code)) {
      const url = await permalink(ctx, job.chat.post, job.chat.channel) ?? job.chat.post;
      return { must: true, text: `🙋 В чате просят выкатить, а что именно, я не понял. Искал \`${escapeHtml(job.query)}\`: ${escapeHtml(err.message)}\n\n${escapeHtml(truncate(job.chat.text, 600))}\n${url}`, result: { deploy: 'human' } };
    }
    if (!FINAL.has(err.code)) throw err;
    await sayInThread(ctx, job.chat, `Деплой ${label} \`${job.query}\` упал: ${err.message}`);
    return { result: { deploy: 'failed' } };
  }

  const done = { deploy: 'done', slot: at.slot, mr: mr.web_url };
  if (!cfg.stand?.url || !cfg.stand.shots) return { result: done };
  const title = `Стенд dev${at.slot}, !${mr.iid} ${escapeHtml(mr.title)}`;
  const dir = path.join(stateRoot, 'auto-shots', job.key.replace(/\W+/g, '-'));
  // Стенд уже выкачен, об этом сказано: из-за снимков выкладку не повторяем, владелец узнаёт причину.
  try {
    const shots = await shoot({ cfg, ctx, mr, url: standUrl(cfg, at.slot), dir, signal });
    if (shots.files.length) {
      const ids = await Promise.all(shots.files.slice(0, 10).map((f) => ctx.mm().upload(job.chat.channel, path.basename(f), readFileSync(f))));
      await ctx.mm().post(job.chat.channel, `Снимки ${shots.page}`, { rootId: job.chat.root, fileIds: ids });
    }
    return { ...(shots.problem ? { text: `👀 ${title}\n${escapeHtml(shots.problem)}\n${mr.web_url}` } : {}), result: { ...done, shots: shots.files.length } };
  } catch (err) {
    if (signal.aborted) throw err;
    return { text: `📷 ${title}\nВыкатил, а снимки не вышли: ${escapeHtml(err.message)}`, result: done };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
