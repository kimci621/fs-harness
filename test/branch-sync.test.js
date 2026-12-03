import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncMainBranches } from '../src/branch-sync.js';

const git = (args, cwd) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// bare origin с dev и master, локальный клон с обеими ветками (выписан dev) и второй клон «коллеги».
function setup(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fsh-bsync-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const local = path.join(root, 'local');
  const other = path.join(root, 'other');
  git(['init', '--bare', '-b', 'dev', origin], root);
  git(['clone', origin, other], root);
  git(['switch', '-c', 'dev'], other);
  writeFileSync(path.join(other, 'f.txt'), 'база\n');
  writeFileSync(path.join(other, 'g.txt'), 'база\n');
  git(['add', 'f.txt', 'g.txt'], other);
  git(['commit', '-m', 'база'], other);
  git(['push', 'origin', 'dev', 'dev:master'], other);
  git(['clone', origin, local], root);
  git(['branch', 'master', 'origin/master'], local);
  const push = (branch, file, text, n = 1) => {
    git(['switch', branch], other);
    git(['pull', '--quiet', 'origin', branch], other);
    for (let i = 0; i < n; i++) {
      writeFileSync(path.join(other, file), `${text} ${i}\n`);
      git(['commit', '-am', `${text} ${i}`], other);
    }
    git(['push', 'origin', branch], other);
  };
  return { root, origin, local, push };
}

const run = async (dirs) => {
  const lines = [];
  await syncMainBranches(dirs, { log: (m) => lines.push(m) });
  return lines;
};
const sha = (ref, cwd) => git(['rev-parse', ref], cwd);

test('branch-sync: выписанная ветка в main tree догоняет origin fast-forward, файлы обновлены', async (t) => {
  const { local, push } = setup(t);
  push('dev', 'f.txt', 'новое', 2);
  const lines = await run([local]);
  assert.equal(sha('dev', local), sha('origin/dev', local));
  assert.equal(readFileSync(path.join(local, 'f.txt'), 'utf8'), 'новое 1\n');
  assert.deepEqual(lines, [`${local} dev: подтянуто коммитов 2 (дерево ${local})`]);
});

test('branch-sync: ветка в linked worktree двигается merge в её дереве', async (t) => {
  const { root, local, push } = setup(t);
  const wt = path.join(root, 'wt-master');
  git(['worktree', 'add', wt, 'master'], local);
  push('master', 'f.txt', 'релиз');
  const lines = await run([local]);
  assert.equal(sha('master', local), sha('origin/master', local));
  assert.equal(readFileSync(path.join(wt, 'f.txt'), 'utf8'), 'релиз 0\n');
  assert.match(lines.join('\n'), /master: подтянуто коммитов 1 \(дерево .*wt-master\)/);
});

test('branch-sync: невыписанная ветка обновляется без checkout, дерево и HEAD на месте', async (t) => {
  const { local, push } = setup(t);
  git(['switch', '-c', 'feature/x'], local);
  writeFileSync(path.join(local, 'f.txt'), 'моя правка\n');
  push('master', 'f.txt', 'релиз', 3);
  const lines = await run([local]);
  assert.equal(sha('master', local), sha('origin/master', local));
  assert.equal(git(['branch', '--show-current'], local), 'feature/x');
  assert.equal(readFileSync(path.join(local, 'f.txt'), 'utf8'), 'моя правка\n');
  assert.deepEqual(lines, [`${local} master: подтянуто коммитов 3`]);
});

test('branch-sync: разошедшаяся с origin ветка не тронута, причина в логе', async (t) => {
  const { local, push } = setup(t);
  writeFileSync(path.join(local, 'g.txt'), 'локальный коммит\n');
  git(['commit', '-am', 'свой'], local);
  const before = sha('dev', local);
  push('dev', 'f.txt', 'чужое');
  const lines = await run([local]);
  assert.equal(sha('dev', local), before);
  assert.deepEqual(lines, [`${local} dev: пропущена - разошлась с origin (своих коммитов 1, новых на origin 1)`]);
});

test('branch-sync: грязный файл пересекается с входящим - ветка пропущена, правка цела', async (t) => {
  const { local, push } = setup(t);
  writeFileSync(path.join(local, 'f.txt'), 'незакоммиченное\n');
  const before = sha('dev', local);
  push('dev', 'f.txt', 'входящее');
  const lines = await run([local]);
  assert.equal(sha('dev', local), before);
  assert.equal(readFileSync(path.join(local, 'f.txt'), 'utf8'), 'незакоммиченное\n');
  assert.deepEqual(lines, [`${local} dev: пропущена - локальные правки в ${local} пересекаются с входящими`]);
});

test('branch-sync: грязный файл не пересекается с входящим - fast-forward идёт, правка цела', async (t) => {
  const { local, push } = setup(t);
  writeFileSync(path.join(local, 'g.txt'), 'незакоммиченное\n');
  push('dev', 'f.txt', 'входящее');
  await run([local]);
  assert.equal(sha('dev', local), sha('origin/dev', local));
  assert.equal(readFileSync(path.join(local, 'g.txt'), 'utf8'), 'незакоммиченное\n');
});

test('branch-sync: обновлять нечего - лог пустой; ветки только локально или только на origin не трогаются', async (t) => {
  const { local } = setup(t);
  git(['branch', 'main'], local); // main есть только локально
  assert.deepEqual(await run([local]), []);
});

test('branch-sync: сбой одного репозитория не мешает остальным и не бросает', async (t) => {
  const { root, local, push } = setup(t);
  push('dev', 'f.txt', 'новое');
  const broken = path.join(root, 'broken');
  git(['init', '-b', 'dev', broken], root);
  git(['remote', 'add', 'origin', path.join(root, 'нет-такого.git')], broken);
  const missing = path.join(root, 'нет-каталога');
  const lines = await run([missing, broken, local]);
  assert.equal(sha('dev', local), sha('origin/dev', local));
  assert.equal(lines.length, 3);
  assert.match(lines[0], new RegExp(`^${missing}: `));
  assert.match(lines[1], new RegExp(`^${broken}: fetch origin не удался`));
  assert.match(lines[2], /dev: подтянуто коммитов 1/);
});
