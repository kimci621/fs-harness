import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunner } from '../src/auto-runner.js';
import { deployJob, pickSlot, shootStand, standUrl } from '../src/auto-deploy.js';
import { findJob, patchJob, putJob } from '../src/auto-queue.js';
import { forgetBeads } from '../src/beads.js';
import { CliError } from '../src/errors.js';
import { handleMention } from '../src/mentions.js';
import { createMattermost } from '../src/mattermost.js';

const MR = { iid: 7, title: 'Кнопка', state: 'opened', source_branch: 'feature/FIT-7', target_branch: 'dev', web_url: 'https://gl/7' };
const AT = (day) => new Date(2026, 11, day, 12).toISOString();
const slotJob = (n, ref, day, username = 'ann') => ({ name: n > 1 ? `deploy_dev${n}` : 'deploy_dev', ref, finished_at: AT(day), user: { username } });
const head = (iid) => `refs/merge-requests/${iid}/head`;

// GitLab в памяти: jobs - последние выкладки, свежие первыми; mrs - что лежит за номерами.
const gitlab = (jobs, mrs = {}) => ({
  api: async (repo, p) => (/[?&]page=1$/.test(p) ? jobs : []),
  getMR: async (repo, iid) => ({ iid, source_branch: `b${iid}`, state: 'opened', ...(iid === MR.iid ? MR : {}), ...mrs[iid] }),
  listOpenMRs: async (repo, { source_branch: b } = {}) => [MR, ...Object.values(mrs)].filter((m) => !b || m.source_branch === b),
});
const allBusy = (skip = []) => Array.from({ length: 10 }, (_, i) => i + 1).filter((n) => !skip.includes(n)).map((n) => slotJob(n, head(100 + n), 20));

test('слот: своя ветка остаётся на месте, иначе берём свободный, занятые открытыми MR не трогаем', async () => {
  const pick = (jobs, mrs, named) => pickSlot(gitlab(jobs, mrs), 'r', MR, named);
  assert.equal((await pick([slotJob(4, head(7), 21), ...allBusy([4])])).slot, 4, 'MR уже стоит на dev4');
  assert.equal((await pick([slotJob(4, 'feature/FIT-7', 21), ...allBusy([4])])).slot, 4, 'выкатывали с ветки, а не из MR');
  assert.equal((await pick([slotJob(3, head(103), 19), ...allBusy([3])], { 103: { state: 'merged' } })).slot, 3, 'MR на dev3 влит');
  assert.equal((await pick(allBusy([6]))).slot, 6, 'на dev6 давно никто не катал');
  assert.equal((await pick([slotJob(5, 'dev', 21), ...allBusy([5])])).slot, 5, 'общая ветка - ничья');
  assert.equal((await pick([slotJob(9, 'feature/x', 21), ...allBusy([9])])).slot, 9, 'у ветки нет открытого MR');

  const full = await pick(allBusy());
  assert.equal(full.slot, null);
  assert.equal(full.busy.length, 10);

  const named = await pick(allBusy(), {}, 2);
  assert.deepEqual([named.slot, named.was.iid, named.was.user], [2, 102, 'ann'], 'названный слот берём, но говорим, кто там был');
  assert.equal((await pick([slotJob(2, head(7), 21)], {}, 2)).was, null, 'там и так эта ветка');
});

test('на слоте смотрим последнюю выкладку, а не любую', async () => {
  const { slot } = await pickSlot(gitlab([slotJob(1, head(500), 21), slotJob(1, head(501), 10), ...allBusy([1])], { 501: { state: 'merged' } }), 'r', MR);
  assert.equal(slot, null, 'старый влитый MR не делает слот свободным');
});

async function world(fn, over = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-deploy-'));
  const w = {
    root, log: [], g: gitlab(allBusy([3])), deploy: () => ({ mr: 7, deploy: { web_url: 'https://gl/job' } }),
    shoot: ({ dir }) => { const f = path.join(root, 'light-375.png'); writeFileSync(f, 'png'); w.shotsDir = dir; return { page: 'https://dev3.x/pay', problem: '', files: [f] }; },
    cfg: { projectDir: '/нет', stand: { url: 'https://dev{n}.x', shots: 'node s.mjs' } }, ...over,
  };
  const mm = {
    post: async (channel, text, opts) => { if (w.down) throw new Error('чат лежит'); w.log.push(`чат:${text}`); w.posted = opts; },
    upload: async (channel, name) => { w.log.push(`файл:${name}`); return `id-${name}`; },
  };
  putJob(root, { key: 'deploy:p', kind: 'deploy', lane: 'stand', query: 'feature/FIT-7', slot: null, backend: false, chat: { channel: 'c', root: 'r', post: 'p', text: 'выкати' }, ...w.job }, { now: 1 });
  w.read = () => findJob(root, 'deploy:p', { now: 1 });
  w.step = () => deployJob(w.read(), { cfg: w.cfg, ctx: { g: w.g, repo: 'team/front', mm: () => mm }, signal: new AbortController().signal, stateRoot: root, retryMs: 5 }, {
    deploy: async (g, repo, args) => { w.log.push(`выкладка:${args.join('→')}`); return w.deploy(); },
    shoot: async (o) => { w.log.push('съёмка'); return w.shoot(o); },
  });
  try { await fn(w); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('выкладка: ответ в тред сразу, снимки следом', () => world(async (w) => {
  const res = await w.step();
  assert.deepEqual(w.log, [
    'выкладка:7→3', 'чат:Выкатил фронт: `feature/FIT-7` → dev3, MR !7\nhttps://dev3.x',
    'съёмка', 'файл:light-375.png', 'чат:Снимки https://dev3.x/pay',
  ]);
  assert.deepEqual(w.posted, { rootId: 'r', fileIds: ['id-light-375.png'] });
  assert.deepEqual(res, { result: { deploy: 'done', slot: 3, mr: 'https://gl/7', shots: 1 } });
}));

test('названный занятый слот: выкатили и сказали, чья ветка там была', () => world(async (w) => {
  await w.step();
  assert.match(w.log[1], /→ dev2, MR !7\nДо этого там была `b102` \(!102, ann, 20\.12\)\.\nhttps:\/\/dev2\.x$/);
}, { job: { slot: 2 } }));

test('все стенды заняты: ничего не выкатываем, показываем кто где', () => world(async (w) => {
  assert.deepEqual(await w.step(), { result: { deploy: 'busy' } });
  assert.equal(w.log.length, 1);
  assert.match(w.log[0], /^чат:Все стенды заняты открытыми MR\. Скажи, какой можно занять:\n- dev\d+: `b\d+` \(!\d+, ann, 20\.12\)\n/);
}, { g: gitlab(allBusy()) }));

test('красная сборка: ответ в тред без повтора; сеть: повтор на тот же слот', () => world(async (w) => {
  w.deploy = () => { throw new CliError('Сборка упала', 1, 'build_failed'); };
  assert.deepEqual(await w.step(), { result: { deploy: 'failed' } });
  assert.equal(w.log.at(-1), 'чат:Деплой фронт `feature/FIT-7` упал: Сборка упала');

  w.log.length = 0;
  patchJob(w.root, 'deploy:p', { at: null });
  w.deploy = () => { throw new CliError('502', 1, 'api_failed'); };
  await assert.rejects(w.step(), { code: 'api_failed' });
  assert.deepEqual(w.log, ['выкладка:7→3'], 'в тред про сеть не пишем');
  w.g = gitlab(allBusy([5]));
  w.deploy = () => ({});
  await w.step();
  assert.equal(w.log[1], 'выкладка:7→3', 'слот выбран один раз');
}));

test('ветка не нашлась: в тред ничего, решает владелец', () => world(async (w) => {
  const { text, result } = await w.step();
  assert.deepEqual(w.log, []);
  assert.deepEqual(result, { deploy: 'human' });
  assert.match(text, /^🙋 .*`dev`/);
  assert.match(text, /&lt;b&gt;/, 'текст просьбы экранирован');
}, { job: { query: 'dev', chat: { channel: 'c', root: 'r', post: 'p', text: 'влил <b> в дев' } } }));

test('подошло несколько MR: в тред ничего, решает владелец', () => world(async (w) => {
  w.g = { ...w.g, listOpenMRs: async () => [{ iid: 7, source_branch: 'feature/FIT-7' }, { iid: 8, source_branch: 'feature/FIT-7-fix' }] };
  const { text, result } = await w.step();
  assert.deepEqual([w.log, result], [[], { deploy: 'human' }]);
  assert.match(text, /!7.*!8/);
}));

test('Telegram не принял просьбу к владельцу: дело не закрыто, дойдёт со следующей попытки', () => world(async (w) => {
  const said = [];
  let [down, clock] = [true, 1];
  const runner = createRunner({
    stateRoot: w.root, env: {}, log: () => {}, signal: new AbortController().signal, now: () => clock, retryMs: 5, toast: () => {}, note: () => {},
    loadCfg: () => ({ repo: 'team/front', projectDir: w.root }), makeCtx: () => ({ g: w.g, repo: 'team/front', mm: () => ({}) }),
    say: async (_, text) => { if (down) throw new Error('лежит'); said.push(text); }, handlers: { deploy: deployJob },
  });
  const pass = async () => { await runner.sweep(); runner.kick('stand'); await runner.idle(); };
  await pass();
  assert.equal(w.read().status, 'wait');
  down = false;
  clock += 3_600_000;
  await pass();
  await pass();
  assert.equal(said.length, 1);
  assert.match(said[0], /^🙋/);
}, { job: { query: 'dev' } }));

test('чат упал после выкладки: повтор только отвечает, второй раз не катит', () => world(async (w) => {
  w.down = true;
  await assert.rejects(w.step(), /чат лежит/);
  w.down = false;
  await w.step();
  assert.deepEqual(w.log.filter((l) => /^(выкладка|чат:Выкатил)/.test(l)), [
    'выкладка:7→3', 'чат:Выкатил фронт: `feature/FIT-7` → dev3, MR !7\nhttps://gl/job',
  ]);
}, { cfg: { projectDir: '/нет' } }));

test('MR влили, пока чат лежал: ответ о выкладке всё равно доходит', () => world(async (w) => {
  w.down = true;
  await assert.rejects(w.step(), /чат лежит/);
  w.down = false;
  w.g = { ...w.g, listOpenMRs: async () => [], getMR: async () => { throw new CliError('MR не найден', 1, 'mr_not_found'); } };
  await w.step();
  assert.deepEqual(w.log.filter((l) => /^(выкладка|чат:)/.test(l)), ['выкладка:7→3', 'чат:Выкатил фронт: `feature/FIT-7` → dev3, MR !7\nhttps://gl/job']);
}, { cfg: { projectDir: '/нет' } }));

test('снимки не вышли или агент заметил поломку: знает владелец, в тред лишнего не пишем', () => world(async (w) => {
  w.shoot = () => { throw new Error('стенд не открывается'); };
  const res = await w.step();
  assert.match(res.text, /Выкатил, а снимки не вышли: стенд не открывается/);
  assert.equal(res.result.deploy, 'done');
  assert.equal(w.log.filter((l) => l.startsWith('чат:')).length, 1);

  // Дело подняли снова: выкладку и ответ не повторяем.
  w.log.length = 0;
  w.shoot = () => ({ page: '', problem: 'Кнопка <b> уехала', files: [] });
  const again = await w.step();
  assert.deepEqual(w.log, ['съёмка']);
  assert.match(again.text, /Кнопка &lt;b&gt; уехала/);
}));

test('адрес стенда не задан - снимков нет', () => world(async (w) => {
  await w.step();
  assert.deepEqual(w.log, ['выкладка:7→3', 'чат:Выкатил фронт: `feature/FIT-7` → dev3, MR !7\nhttps://gl/job']);
}, { cfg: { projectDir: '/нет', stand: { url: '', shots: '' } } }));

test('адрес: у первого стенда нет номера', () => {
  assert.equal(standUrl({ stand: { url: 'https://dev{n}.x' } }, 1), 'https://dev.x');
  assert.equal(standUrl({ stand: { url: 'https://dev{n}.x' } }, 10), 'https://dev10.x');
});

test('съёмка идёт в отдельной копии ветки, копия убирается и при сбое; закрытый стенд сессию не зовёт', async () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'shots-')), 'out');
  const log = [];
  const cfg = { projectDir: '/проект', stand: { url: 'https://dev{n}.x', shots: 'node s.mjs' } };
  const deps = {
    fetchImpl: async () => ({}),
    acquire: async (o) => { log.push(`${o.mode}:${o.ref}`); return { dir: '/копия', cleanup: () => log.push('убрал') }; },
    skill: async ({ prompt, cwd }) => {
      log.push(cwd);
      assert.match(prompt, /node s\.mjs <адрес страницы на стенде> --out/);
      writeFileSync(path.join(dir, 'b.png'), '');
      writeFileSync(path.join(dir, 'a.png'), '');
      writeFileSync(path.join(dir, 'notes.txt'), '');
      return '{"page":"https://dev3.x/pay","problem":""}';
    },
  };
  const ask = { cfg, ctx: {}, mr: MR, url: 'https://dev3.x', dir, signal: new AbortController().signal };
  const res = await shootStand(ask, deps);
  assert.deepEqual(res.files.map((f) => path.basename(f)), ['a.png', 'b.png']);
  assert.deepEqual(log, ['ephemeral-worktree:feature/FIT-7', '/копия', 'убрал']);

  await assert.rejects(shootStand(ask, { ...deps, skill: async () => { throw new Error('упал'); } }), /упал/);
  assert.equal(log.at(-1), 'убрал');

  log.length = 0;
  await assert.rejects(shootStand(ask, { ...deps, fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); } }), /dev3\.x отсюда не открывается \(ENOTFOUND\)/);
  assert.deepEqual(log, []);
  rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('чат: просьба выкатить уходит в очередь, единица слотом считается только из текста', async () => {
  const run = async (message, intent, cfg = {}) => {
    const jobs = [];
    const reacts = [];
    const post = { id: 'p', channel_id: 'c', root_id: '', user_id: 'u', message };
    await handleMention(post, { kind: 'deploy', taskKey: null, branch: 'feature/FIT-7', slot: 1, backend: false, urgency: 'low', ...intent }, {
      cfg: { activeProject: 'front', backend: { name: 'api' }, jira: { projectKey: 'FIT' }, ...cfg },
      mm: { react: async (me, id, name) => reacts.push(name), post: async () => {} }, me: { id: 'me' },
      allowed: new Set(['u']), putWork: (job) => jobs.push(job), deploy: async () => assert.fail('в автономном режиме катит очередь'),
    });
    return { job: jobs[0], reacts };
  };
  const { job, reacts } = await run('@amir выкати feature/FIT-7');
  assert.deepEqual([job.key, job.kind, job.lane, job.project, job.slot, job.query], ['deploy:p', 'deploy', 'stand', 'front', null, 'feature/FIT-7']);
  assert.deepEqual(reacts, ['eyes']);
  assert.equal((await run('выкати на dev1')).job.slot, 1);
  assert.equal((await run('выкати на первый стенд, дев 1')).job.slot, 1);
  assert.equal((await run('выкати на dev10', { slot: 10 })).job.slot, 10);
  assert.equal((await run('выкати FIT-1571 куда-нибудь')).job.slot, null);
  assert.equal((await run('бэк выкати', { backend: true })).job.project, 'api');
  await assert.rejects(run('бэк выкати', { backend: true }, { backend: null }), { code: 'config_invalid' }, 'фронт вместо бэкенда не катим');
});

test('Mattermost: файл уходит формой, его id - в пост', async () => {
  const calls = [];
  const mm = createMattermost({
    baseUrl: 'https://mm', token: 'token',
    fetchImpl: async (url, init) => { calls.push({ url: String(url), ...init }); return new Response(JSON.stringify({ file_infos: [{ id: 'f1' }], id: 'post' }), { status: 201, headers: { 'content-type': 'application/json' } }); },
  });
  const id = await mm.upload('c', 'a.png', Buffer.from('png'));
  await mm.post('c', 'Снимки', { rootId: 'r', fileIds: [id] });
  assert.ok(calls[0].body instanceof FormData);
  assert.equal(calls[0].body.get('channel_id'), 'c');
  assert.equal(calls[0].body.get('files').name, 'a.png');
  assert.equal(calls[0].headers['content-type'], undefined, 'границу формы ставит fetch');
  assert.deepEqual(JSON.parse(calls[1].body), { channel_id: 'c', message: 'Снимки', root_id: 'r', file_ids: ['f1'] });
});

test('база моргнула сразу после выкладки: второй раз не катим', () => world(async (w) => {
  const store = path.join(w.root, 'beads', '.beads');
  w.deploy = () => {
    renameSync(store, `${store}-off`);
    forgetBeads();
    setTimeout(() => { renameSync(`${store}-off`, store); forgetBeads(); }, 30);
    return { mr: 7 };
  };
  await w.step();
  assert.equal(w.log.filter((l) => l.startsWith('выкладка')).length, 1);
  assert.equal(w.read().at.told, true);
}, { cfg: { projectDir: '/нет' } }));
