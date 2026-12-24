import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { gcScratchPaths, cleanupTaskWorktrees } from '../src/worktrees.js';

let root;
let project;

const git = (args, cwd) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fsh-cleanup-'));
  const origin = path.join(root, 'origin.git');
  project = path.join(root, 'project');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', '-q', origin, project], root);
  writeFileSync(path.join(project, 'f.txt'), 'hello\n');
  git(['add', 'f.txt'], project);
  git(['commit', '-qm', 'init'], project);
  git(['push', '-q', 'origin', 'main'], project);
});

after(() => rmSync(root, { recursive: true, force: true }));

test('gcScratchPaths: старые ворктри и файлы убирает, грязные и свежие оставляет', () => {
  const now = Date.now();
  const old = new Date(now - 3 * 86400000);
  const scratch = path.join(root, 'scratch-old');
  mkdirSync(scratch, { recursive: true });
  // старый чистый ворктри (коммит уже в origin/main) — удалить
  const wtOld = path.join(scratch, 'wt-old');
  git(['worktree', 'add', '-b', 'feature/SCRATCH-1', wtOld, 'main'], project);
  utimesSync(wtOld, old, old);
  // старый грязный ворктри — оставить
  const wtDirty = path.join(scratch, 'wt-dirty');
  git(['worktree', 'add', '-b', 'feature/SCRATCH-2', wtDirty, 'main'], project);
  writeFileSync(path.join(wtDirty, 'f.txt'), 'грязь\n');
  utimesSync(wtDirty, old, old);
  // свежий чистый ворктри — оставить
  const wtFresh = path.join(scratch, 'wt-fresh');
  git(['worktree', 'add', '-b', 'feature/SCRATCH-3', wtFresh, 'main'], project);
  // старый файл — удалить
  const oldFile = path.join(scratch, 'old.log');
  writeFileSync(oldFile, 'x');
  utimesSync(oldFile, old, old);

  const planned = gcScratchPaths({ rules: [{ path: scratch, days: 1 }], now, dryRun: true, busy: new Set(), here: root });
  assert.deepEqual(planned.map((w) => path.basename(w.path)).sort(), ['old.log', 'wt-old']);

  const done = gcScratchPaths({ rules: [{ path: scratch, days: 1 }], now, dryRun: false, busy: new Set(), here: root });
  assert.deepEqual(done.map((w) => path.basename(w.path)).sort(), ['old.log', 'wt-old']);
  assert.equal(existsSync(wtOld), false, 'старый чистый ворктри удалён');
  assert.equal(existsSync(oldFile), false, 'старый файл удалён');
  assert.equal(existsSync(wtDirty), true, 'грязный ворктри остался');
  assert.equal(existsSync(wtFresh), true, 'свежий ворктри остался');
});

test('cleanupTaskWorktrees: убирает чистый ворктри ветки задачи после ревью', () => {
  const branch = 'feature/FIT-777';
  const wt = path.join(root, 'task-wt');
  git(['worktree', 'add', '-b', branch, wt, 'main'], project);
  const removed = cleanupTaskWorktrees({ projectDir: project, branch });
  assert.equal(removed.length, 1);
  assert.equal(path.basename(removed[0]), 'task-wt');
  assert.equal(existsSync(wt), false, 'task-ворктри удалён');
});

// Старая папка в каталоге, который чистится по правилу {path, days}.
const threeDaysAgo = () => new Date(Date.now() - 3 * 86400000);
const age = (p) => utimesSync(p, threeDaysAgo(), threeDaysAgo());
const ageAll = (dir) => { for (const p of [...readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)), dir]) age(p); };
const commitIn = (dir) => { writeFileSync(path.join(dir, 'f.txt'), 'моё\n'); git(['commit', '-qam', 'не запушено'], dir); };

test('gcScratchPaths: обычный клон с незапушенным остаётся, лежит он сам или внутри папки', () => {
  const scratch = path.join(root, 'scratch-clones');
  const own = path.join(scratch, 'clone');
  const nested = path.join(scratch, 'thread', 'repo');
  const pushed = path.join(scratch, 'pushed');
  mkdirSync(path.dirname(nested), { recursive: true });
  for (const dir of [own, nested, pushed]) git(['clone', '-q', path.join(root, 'origin.git'), dir], root);
  for (const dir of [own, nested]) commitIn(dir);
  for (const dir of [own, path.dirname(nested), pushed]) ageAll(dir);

  const said = [];
  const done = gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: new Set(), here: root, say: (m) => said.push(m) });
  assert.deepEqual(done.map((w) => path.basename(w.path)), ['pushed']);
  assert.equal(existsSync(own) && existsSync(nested), true, 'незапушенное цело');
  assert.equal(said.filter((m) => /незапушенная работа/.test(m)).length, 2);
});

test('папку, в которой работает процесс, не трогает ни одна уборка, даже если путь идёт через ссылку', async () => {
  const real = path.join(root, 'scratch-busy');
  mkdirSync(path.join(real, 'busy', 'deep'), { recursive: true });
  const link = path.join(root, 'scratch-link');
  symlinkSync(real, link);
  const wt = path.join(root, 'busy-wt');
  git(['worktree', 'add', '-b', 'feature/FIT-778', wt, 'main'], project);
  mkdirSync(path.join(wt, 'deep'));
  const sleepers = [path.join(real, 'busy', 'deep'), path.join(wt, 'deep')].map((cwd) => spawn('sleep', ['60'], { cwd, stdio: 'ignore' }));
  try {
    await Promise.all(sleepers.map((c) => once(c, 'spawn')));
    ageAll(path.join(real, 'busy'));
    assert.deepEqual(gcScratchPaths({ rules: [{ path: link, days: 1 }], here: root }), []);
    assert.deepEqual(cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-778' }), []);
    assert.equal(existsSync(path.join(real, 'busy', 'deep')) && existsSync(wt), true);
  } finally {
    for (const c of sleepers) { c.kill('SIGKILL'); await once(c, 'exit'); }
  }
});

test('gcScratchPaths: остаток оборванного удаления добирает', () => {
  const scratch = path.join(root, 'scratch-gone');
  const wt = path.join(scratch, '.gone-abc-wt');
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(project, '.git', 'worktrees', 'no-such')}\n`);
  age(wt);
  gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: new Set(), here: root });
  assert.equal(existsSync(wt), false);
});

test('cleanupTaskWorktrees: зовут из самой папки задачи - git забывает её, папку с незапушенным не трогает', () => {
  const clean = path.join(root, 'task-self');
  git(['worktree', 'add', '-b', 'feature/FIT-779', clean, 'main'], project);
  assert.equal(cleanupTaskWorktrees({ projectDir: clean, branch: 'feature/FIT-779' }).length, 1);
  assert.doesNotMatch(git(['worktree', 'list'], project), /task-self/);
  assert.notEqual(git(['branch', '--list', 'feature/FIT-779'], project), '', 'ветка человека цела');

  const dirty = path.join(root, 'task-dirty');
  git(['worktree', 'add', '-b', 'feature/FIT-780', dirty, 'main'], project);
  commitIn(dirty);
  assert.deepEqual(cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-780' }), []);
  assert.equal(existsSync(dirty), true);

  const locked = path.join(root, 'task-locked');
  git(['worktree', 'add', '--lock', '-b', 'feature/FIT-781', locked, 'main'], project);
  assert.deepEqual(cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-781' }), []);
  assert.equal(existsSync(locked), true, 'запертую git worktree lock не трогаем');
});

test('gcScratchPaths: незапушенная соседняя ветка и stash клона держат папку, сегодняшние правки тоже', () => {
  const scratch = path.join(root, 'scratch-refs');
  mkdirSync(scratch);
  const [side, stash, today] = ['side', 'stash', 'today'].map((name) => {
    const dir = path.join(scratch, name);
    git(['clone', '-q', path.join(root, 'origin.git'), dir], root);
    return dir;
  });
  git(['switch', '-qc', 'other'], side);
  commitIn(side);
  git(['switch', '-q', 'main'], side);
  writeFileSync(path.join(stash, 'f.txt'), 'отложил\n');
  git(['stash', '-q'], stash);
  for (const dir of [side, stash, today]) age(dir);
  writeFileSync(path.join(today, 'new.log'), 'x');
  rmSync(path.join(today, 'new.log'));

  assert.deepEqual(gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: new Set(), here: root }), []);
});

test('gcScratchPaths: правило без полного пути или без дней не выполняется, домашнюю папку целиком не чистим', () => {
  const scratch = path.join(root, 'scratch-rules');
  mkdirSync(scratch);
  const file = path.join(scratch, 'old.log');
  writeFileSync(file, 'x');
  age(file);
  const said = [];
  const rules = [{ path: scratch }, { path: scratch, days: null }, { path: path.relative(process.cwd(), scratch), days: 1 }, { days: 1 }, { path: '~', days: 9999 }, { path: '/', days: 9999 }];
  assert.deepEqual(gcScratchPaths({ rules, busy: new Set(), here: root, dryRun: true, say: (m) => said.push(m) }), []);
  assert.equal(said.length, rules.length, 'о каждом непонятом правиле сказано');
});

test('уборки видят незапушенное в копии, вложенной в игнорируемый каталог, и не трогают запертую', () => {
  const scratch = path.join(root, 'scratch-nested');
  mkdirSync(scratch);
  const task = path.join(root, 'task-nested');
  const thread = path.join(scratch, 'thread');
  for (const [i, dir] of [task, thread].entries()) {
    git(['worktree', 'add', '-b', `feature/FIT-79${i}`, dir, 'main'], project);
    writeFileSync(path.join(project, '.git', 'info', 'exclude'), '.claude/\n');
    const inner = path.join(dir, '.claude', 'worktrees', 'inner');
    git(['worktree', 'add', '-b', `agent/${i}`, inner, 'main'], project);
    writeFileSync(path.join(inner, 'f.txt'), 'правка агента\n');
  }
  const locked = path.join(scratch, 'locked');
  git(['worktree', 'add', '--lock', '-b', 'agent/locked', locked, 'main'], project);
  ageAll(thread);
  age(locked);

  assert.deepEqual(cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-790' }), []);
  assert.deepEqual(gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: [], here: root }), []);
  for (const dir of [task, thread]) assert.equal(existsSync(path.join(dir, '.claude', 'worktrees', 'inner', 'f.txt')), true);
});

test('gcScratchPaths: чистую вложенную копию убирает вместе с записью о ней, без слов про ветку', () => {
  const scratch = path.join(root, 'scratch-prune');
  const inner = path.join(scratch, 'thread', 'copy');
  mkdirSync(path.dirname(inner), { recursive: true });
  git(['worktree', 'add', '-b', 'agent/prune', inner, 'main'], project);
  ageAll(path.dirname(inner));
  const said = [];
  assert.equal(gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: [], here: root, say: (m) => said.push(m) }).length, 1);
  assert.doesNotMatch(git(['worktree', 'list'], project), /scratch-prune/);
  assert.deepEqual(said, []);
});

test('gcScratchPaths: клон, на котором держится копия снаружи, остаётся', () => {
  const scratch = path.join(root, 'scratch-owner');
  const clone = path.join(scratch, 'clone');
  const outside = path.join(root, 'outside-copy');
  mkdirSync(scratch);
  git(['clone', '-q', path.join(root, 'origin.git'), clone], root);
  git(['worktree', 'add', '--detach', outside, 'main'], clone);
  age(clone);
  assert.deepEqual(gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: [], here: root }), []);
  assert.equal(git(['status', '--porcelain'], outside), '');
});

test('gcScratchPaths: правило на сам репозиторий не выполняется, правило на файл не мешает остальным', () => {
  const repo = path.join(root, 'rule-repo');
  git(['clone', '-q', path.join(root, 'origin.git'), repo], root);
  for (const name of ['.git', 'f.txt']) age(path.join(repo, name));
  const file = path.join(root, 'rule-file.log');
  writeFileSync(file, 'x');
  const scratch = path.join(root, 'scratch-after');
  mkdirSync(scratch);
  const old = path.join(scratch, 'old.log');
  writeFileSync(old, 'x');
  age(old);
  const said = [];
  const done = gcScratchPaths({ rules: [repo, file, scratch].map((p) => ({ path: p, days: 1 })), busy: [], here: root, say: (m) => said.push(m) });
  assert.deepEqual(done.map((w) => w.path), [old]);
  assert.equal(git(['status', '--porcelain'], repo), '', 'репозиторий цел');
  assert.equal(said.length, 2);
});

test('gcScratchPaths: внутри репозитория чистит только то, что git игнорирует', () => {
  const repo = path.join(root, 'rule-inside');
  git(['clone', '-q', path.join(root, 'origin.git'), repo], root);
  const [src, forced, ignored] = ['src/app', 'tmp/forced', '.claude/worktrees/old'].map((dir) => {
    mkdirSync(path.join(repo, dir), { recursive: true });
    writeFileSync(path.join(repo, dir, 'a.js'), 'база\n');
    return path.join(repo, dir);
  });
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '.claude/\ntmp/\n');
  git(['add', 'src'], repo);
  git(['add', '-f', 'tmp'], repo);
  git(['commit', '-qm', 'код'], repo);
  for (const dir of [src, forced]) writeFileSync(path.join(dir, 'a.js'), 'правка\n');
  for (const dir of [src, forced, ignored, path.join(repo, '.git', 'objects')]) {
    age(path.join(dir, dir.endsWith('objects') ? '' : 'a.js'));
    age(dir);
  }
  const said = [];
  const rules = ['src', 'tmp', '.git', '.claude/worktrees'].map((dir) => ({ path: path.join(repo, dir), days: 1 }));
  assert.deepEqual(gcScratchPaths({ rules, busy: [], here: root, say: (m) => said.push(m) }).map((w) => w.path), [ignored]);
  assert.equal(said.length, 3);
  assert.match(git(['status', '--porcelain'], repo), /src\/app\/a\.js[\s\S]*tmp\/forced\/a\.js/);
});

test('gcScratchPaths: папка без git, где недавно меняли файл поглубже, остаётся', () => {
  const scratch = path.join(root, 'scratch-deep');
  const notes = path.join(scratch, 'thread', 'docs');
  mkdirSync(notes, { recursive: true });
  const file = path.join(notes, 'notes.md');
  writeFileSync(file, 'сегодня');
  for (const dir of [notes, path.dirname(notes)]) age(dir);
  const run = () => gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: [], here: root, dryRun: true }).length;
  assert.equal(run(), 0);
  age(file);
  assert.equal(run(), 1);
});

test('gcScratchPaths: каталог, из которого git игнорирует не всё, не чистит', () => {
  const repo = path.join(root, 'rule-partly');
  git(['clone', '-q', path.join(root, 'origin.git'), repo], root);
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'out/*\n!out/keep/\n');
  mkdirSync(path.join(repo, 'out', 'keep'), { recursive: true });
  const file = path.join(repo, 'out', 'keep', 'new.js');
  writeFileSync(file, 'не закоммичено');
  ageAll(path.join(repo, 'out'));
  const said = [];
  assert.deepEqual(gcScratchPaths({ rules: [{ path: path.join(repo, 'out'), days: 1 }], busy: [], here: root, say: (m) => said.push(m) }), []);
  assert.equal(existsSync(file), true);
  assert.match(said.join(), /часть репозитория/);
});

test('gcScratchPaths: показ плана не делает папку свежей, удаление после него срабатывает', () => {
  const scratch = path.join(root, 'scratch-plan');
  const thread = path.join(scratch, 'thread');
  mkdirSync(thread, { recursive: true });
  git(['clone', '-q', path.join(root, 'origin.git'), path.join(thread, 'repo')], root);
  ageAll(thread);
  const run = (dryRun) => gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: [], here: root, dryRun }).length;
  assert.equal(run(true), 1);
  assert.equal(run(false), 1);
  assert.equal(existsSync(thread), false);
});

test('уборка видит новые файлы, даже если git настроен их не показывать', () => {
  const scratch = path.join(root, 'scratch-hidden');
  const clone = path.join(scratch, 'clone');
  mkdirSync(scratch);
  git(['clone', '-q', path.join(root, 'origin.git'), clone], root);
  git(['config', 'status.showUntrackedFiles', 'no'], clone);
  writeFileSync(path.join(clone, 'new.js'), 'новое\n');
  age(clone);
  assert.deepEqual(gcScratchPaths({ rules: [{ path: scratch, days: 1 }], busy: [], here: root }), []);
});

test('занятую папку узнаёт с кириллицей в пути при любой локали и при другом регистре букв в правиле', async () => {
  const scratch = path.join(root, 'Scratch-Case');
  const busy = path.join(scratch, 'задача');
  mkdirSync(busy, { recursive: true });
  const lower = path.join(root, 'scratch-case');
  const sleeper = spawn('sleep', ['60'], { cwd: busy, stdio: 'ignore' });
  const { LC_ALL } = process.env;
  try {
    await once(sleeper, 'spawn');
    age(busy);
    process.env.LC_ALL = 'C';
    for (const dir of [scratch, ...(existsSync(lower) ? [lower] : [])]) {
      assert.deepEqual(gcScratchPaths({ rules: [{ path: dir, days: 1 }], here: root, dryRun: true }), [], dir);
    }
  } finally {
    if (LC_ALL === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = LC_ALL;
    sleeper.kill('SIGKILL');
    await once(sleeper, 'exit');
  }
});

test('gcScratchPaths: незапушенная ветка клона держит его и при другом регистре букв в правиле', () => {
  const scratch = path.join(root, 'Scratch-Refs-Case');
  const clone = path.join(scratch, 'clone');
  mkdirSync(scratch);
  git(['clone', '-q', path.join(root, 'origin.git'), clone], root);
  git(['switch', '-qc', 'other'], clone);
  commitIn(clone);
  git(['switch', '-q', 'main'], clone);
  age(clone);
  const lower = path.join(root, 'scratch-refs-case');
  for (const dir of [scratch, ...(existsSync(lower) ? [lower] : [])]) {
    assert.deepEqual(gcScratchPaths({ rules: [{ path: dir, days: 1 }], busy: [], here: root, dryRun: true }), [], dir);
  }
});

test('домашнюю папку узнаёт в любом написании', () => {
  const said = [];
  const link = path.join(root, 'home-link');
  symlinkSync(homedir(), link);
  const shout = homedir().toUpperCase();
  const rules = [link, ...(existsSync(shout) ? [shout] : [])].map((p) => ({ path: p, days: 9999 }));
  assert.deepEqual(gcScratchPaths({ rules, busy: [], here: root, dryRun: true, say: (m) => said.push(m) }), []);
  assert.equal(said.length, rules.length);
});

test('lsof не ответил - ни одна уборка ничего не удаляет и говорит об этом ошибкой', () => {
  const scratch = path.join(root, 'scratch-lsof');
  mkdirSync(scratch);
  const old = path.join(scratch, 'old.log');
  writeFileSync(old, 'x');
  age(old);
  const wt = path.join(root, 'task-lsof');
  git(['worktree', 'add', '-b', 'feature/FIT-785', wt, 'main'], project);
  const bin = path.join(root, 'bin-lsof');
  mkdirSync(bin);
  const { PATH } = process.env;
  try {
    for (const body of ['exit 1', 'exit 0']) {
      writeFileSync(path.join(bin, 'lsof'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      process.env.PATH = `${bin}:${PATH}`;
      assert.throws(() => gcScratchPaths({ rules: [{ path: scratch, days: 1 }], here: root }));
      assert.throws(() => cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-785' }));
    }
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(existsSync(old) && existsSync(wt), true);
});

test('cleanupTaskWorktrees: папку треда bb и основной чекаут на ветке задачи не трогает', () => {
  const thread = path.join(root, 'environment-git-worktree-1');
  git(['worktree', 'add', '-b', 'feature/FIT-786', thread, 'main'], project);
  assert.deepEqual(cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-786' }), []);
  git(['switch', '-qc', 'feature/FIT-787'], project);
  try {
    assert.deepEqual(cleanupTaskWorktrees({ projectDir: project, branch: 'feature/FIT-787' }), []);
  } finally {
    git(['switch', '-q', 'main'], project);
  }
  assert.equal(existsSync(thread) && existsSync(path.join(project, 'f.txt')), true);
});
