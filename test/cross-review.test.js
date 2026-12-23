import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isSignificant, ownDiffStat, runCrossReview } from '../src/cross-review.js';

const run = (args, cwd) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e.st', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Репозиторий с веткой dev и рабочей веткой: база рана — sha dev на момент старта.
function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fsh-xrev-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  run(['init', '-b', 'dev', dir], tmpdir());
  writeFileSync(path.join(dir, 'base.txt'), 'a\nb\nc\n');
  run(['add', 'base.txt'], dir);
  run(['commit', '-m', 'база'], dir);
  const base = run(['rev-parse', 'HEAD'], dir);
  run(['switch', '-c', 'work'], dir);
  return { dir, base, git: (args, cwd = dir, { allowFail = false } = {}) => {
    try {
      return run(args, cwd);
    } catch (err) {
      if (allowFail) return String(err.stdout ?? '').trim();
      throw err;
    }
  } };
}

const lines = (n) => Array.from({ length: n }, (_, i) => `строка ${i}`).join('\n') + '\n';

test('порог: 29 строк без новых файлов — не значимо, 30 — значимо', () => {
  assert.equal(isSignificant({ changedLines: 29, newFiles: 0, minChangedLines: 30 }), false);
  assert.equal(isSignificant({ changedLines: 30, newFiles: 0, minChangedLines: 30 }), true);
});

test('новый файл делает значимым и на трёх строках', () => {
  assert.equal(isSignificant({ changedLines: 3, newFiles: 1, minChangedLines: 30 }), true);
});

test('ownDiffStat считает свои коммиты: изменённые строки и новые файлы', (t) => {
  const { dir, base, git } = setup(t);
  writeFileSync(path.join(dir, 'base.txt'), 'a\nb\nизменено\n');
  writeFileSync(path.join(dir, 'new.txt'), lines(5));
  git(['add', 'base.txt', 'new.txt'], dir);
  git(['commit', '-m', 'своя правка'], dir);

  const stat = ownDiffStat(git, { base, head: 'work', cwd: dir });
  // base.txt: одна строка добавлена, одна удалена; new.txt: пять добавлено.
  assert.equal(stat.changedLines, 7);
  assert.equal(stat.newFiles, 1);
});

test('merge целевой ветки в счёт не идёт', (t) => {
  const { dir, base, git } = setup(t);
  writeFileSync(path.join(dir, 'mine.txt'), 'моё\n');
  git(['add', 'mine.txt'], dir);
  git(['commit', '-m', 'своя правка'], dir);

  // Чужие коммиты в dev и merge dev в рабочую ветку.
  git(['switch', 'dev'], dir);
  writeFileSync(path.join(dir, 'theirs.txt'), lines(100));
  git(['add', 'theirs.txt'], dir);
  git(['commit', '-m', 'чужая большая правка'], dir);
  git(['switch', 'work'], dir);
  git(['merge', '--no-edit', 'dev'], dir);

  const stat = ownDiffStat(git, { base, head: 'work', cwd: dir });
  assert.equal(stat.changedLines, 1);
  assert.equal(stat.newFiles, 1);
});

test('нет claude в PATH — ok:false со skipped, исключение наружу не летит', async () => {
  const execImpl = async () => {
    const err = new Error('spawn claude ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  const res = await runCrossReview({ cwd: '/tmp', execImpl });
  assert.equal(res.ok, false);
  assert.match(res.skipped, /\S/);
});

test('таймаут — ok:false со skipped', async () => {
  const execImpl = async () => {
    const err = new Error('Command failed');
    err.killed = true;
    err.signal = 'SIGTERM';
    throw err;
  };
  const res = await runCrossReview({ cwd: '/tmp', timeoutMs: 1000, execImpl });
  assert.equal(res.ok, false);
  assert.match(res.skipped, /таймаут/i);
});

test('неверный base — git падает громко, а не отдаёт тихий ноль', (t) => {
  const { dir, git } = setup(t);
  assert.throws(() => ownDiffStat(git, { base: 'нет-такого-sha', head: 'work', cwd: dir }));
});

test('execImpl кинул не-Error — всё равно ok:false со skipped', async () => {
  const str = await runCrossReview({ cwd: '/tmp', execImpl: async () => { throw 'что-то пошло не так'; } });
  assert.deepEqual(str, { ok: false, skipped: 'что-то пошло не так' });
  // Пустой throw читал бы .killed у undefined и ронял бы весь шаг.
  const empty = await runCrossReview({ cwd: '/tmp', execImpl: async () => { throw undefined; } });
  assert.equal(empty.ok, false);
  assert.match(empty.skipped, /\S/);
});

test('границы работы доезжают до скилла отдельно от его аргументов', async () => {
  let args;
  await runCrossReview({ cwd: '/tmp', work: 'правки по тредам', execImpl: async (_f, a) => { args = a; return { stdout: '' }; } });
  assert.match(args[args.indexOf('--append-system-prompt') + 1], /правки по тредам[^]*не правь/);
  assert.equal(args.at(-1), '/my-review');
});

test('причина берётся из stderr с кодом выхода, а не из "Command failed"', async () => {
  const execImpl = async () => {
    const err = new Error('Command failed: claude -p /my-review\n');
    err.code = 2;
    err.stderr = 'Error: skill my-review requires opencode\n';
    throw err;
  };
  const res = await runCrossReview({ cwd: '/tmp', execImpl });
  assert.equal(res.ok, false);
  assert.match(res.skipped, /requires opencode/);
  assert.match(res.skipped, /код выхода 2/);
  assert.doesNotMatch(res.skipped, /Command failed/);
});

test('успешный прогон возвращает ok, закрывает stdin и зовёт claude -p "/my-review" в каталоге', async () => {
  let call = null;
  const execImpl = async (file, args, opts) => {
    call = { file, args, opts };
    return { stdout: 'ревью прошло' };
  };
  const res = await runCrossReview({ cwd: '/tmp/work', timeoutMs: 1234, execImpl });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, undefined);
  assert.equal(call.file, 'claude');
  assert.ok(call.args.includes('-p'));
  assert.ok(call.args.includes('/my-review'));
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'claude-opus-5-6');
  assert.equal(call.args[call.args.indexOf('--effort') + 1], 'high');
  assert.equal(call.args.at(-1), '/my-review', 'скилл — последним, после флагов');
  assert.equal(call.opts.cwd, '/tmp/work');
  assert.equal(call.opts.timeout, 1234);
  assert.equal(call.opts.stdio[0], 'ignore');
  assert.equal(res.output, 'ревью прошло');
});
