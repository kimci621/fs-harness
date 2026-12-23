import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { threadsAction } from '../src/actions/threads.js';
import { conflictAction } from '../src/actions/conflict.js';
import { urgentFixAction } from '../src/actions/urgent-fix.js';
import { mmText } from '../src/commands/resolve-all.js';
import { makeGit } from '../src/workspace.js';
import { CliError } from '../src/errors.js';

const threads = threadsAction.action;
const conflict = conflictAction.action;

// Настоящий git: порог кросс-ревью считается по журналу своих коммитов, а не по заглушке.
function repoWithCommit() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cross-review-act-'));
  const git = (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.st', ...args], { cwd: dir, encoding: 'utf8' });
  git(['init', '-b', 'main']);
  writeFileSync(path.join(dir, 'app.txt'), 'база\n');
  git(['add', 'app.txt']);
  git(['commit', '-m', 'база']);
  const base = git(['rev-parse', 'HEAD']).trim();
  writeFileSync(path.join(dir, 'app.txt'), 'правка\n'.repeat(40));
  git(['commit', '-am', 'работа агента']);
  return { dir, base, git };
}

const wsOf = ({ dir, base }) => ({ dir, base, git: makeGit(dir), deps: { available: true } });
const cfgOf = () => ({ checks: [], review: { minChangedLines: 30 } });

// replies.json агента рядом с раном: без него threads падает ещё до кросс-ревью.
function runDirWith(ids) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cross-review-run-'));
  writeFileSync(path.join(dir, 'replies.json'), JSON.stringify(ids.map((id) => ({ id, reply: 'поправил' }))));
  return { dir };
}

const threadsCtx = (repo, opts) => ({
  ws: wsOf(repo),
  pre: { threads: [{ id: 'aaa1', file: 'app.txt', line: 1, notes: [{ author: 'rev', body: 'поправь' }] }] },
  run: runDirWith(['aaa1']),
  opts: { cfg: cfgOf(), ...opts },
  say: () => {},
});

const conflictCtx = (repo, opts) => ({
  ws: wsOf(repo),
  pre: { conflictFiles: ['app.txt'], sync: false, workspace: { baseRef: 'main' } },
  opts: { cfg: cfgOf(), ...opts },
  say: () => {},
});

test('threads: в автономном режиме кросс-ревью гоняется, его правки уезжают в коммит и в факты', async () => {
  const repo = repoWithCommit();
  try {
    let cwd = null;
    const facts = await threads.verify(threadsCtx(repo, {
      crossReview: true,
      runCrossReview: async (o) => {
        cwd = o.cwd;
        writeFileSync(path.join(repo.dir, 'app.txt'), 'правка ревьюера\n');
        return { ok: true, output: 'нашёл и поправил' };
      },
    }));
    assert.equal(cwd, repo.dir);
    assert.deepEqual(facts.cross_review, { ran: true, skipped: null });
    assert.equal(facts.commits_ahead, 2, 'правки скилла закоммичены отдельным коммитом');
    assert.match(facts.diff, /правка ревьюера/, 'находка ревьюера дошла до судьи');
    assert.ok(facts.changed_files.includes('app.txt'));
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('threads: ручной запуск кросс-ревью не гоняет вовсе', async () => {
  const repo = repoWithCommit();
  try {
    let called = false;
    const facts = await threads.verify(threadsCtx(repo, {
      runCrossReview: async () => { called = true; return { ok: true }; },
    }));
    assert.equal(called, false, 'fsh threads руками не должен ждать my-review');
    assert.equal(facts.cross_review, null);
    assert.equal(facts.commits_ahead, 1);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('threads: кросс-ревью упало — ран живёт, причина в фактах', async () => {
  const repo = repoWithCommit();
  try {
    const facts = await threads.verify(threadsCtx(repo, {
      crossReview: true,
      runCrossReview: async () => ({ ok: false, skipped: 'таймаут' }),
    }));
    assert.deepEqual(facts.cross_review, { ran: false, skipped: 'таймаут' });
    assert.equal(facts.commits_ahead, 1, 'работа агента на месте, пуш не отменён');
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('threads: доделка после судьи кросс-ревью не перезапускает', async () => {
  const repo = repoWithCommit();
  try {
    let calls = 0;
    const x = threadsCtx(repo, { crossReview: true, runCrossReview: async () => { calls += 1; return { ok: true, output: '' }; } });
    await threads.verify(x);
    await threads.verify(x);
    assert.equal(calls, 1);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('threads: правок кода нет — кросс-ревью не зовётся, порог не пройден', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cross-review-act-'));
  try {
    const git = (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.st', ...args], { cwd: dir, encoding: 'utf8' });
    git(['init', '-b', 'main']);
    writeFileSync(path.join(dir, 'app.txt'), 'база\n');
    git(['add', 'app.txt']);
    git(['commit', '-m', 'база']);
    const base = git(['rev-parse', 'HEAD']).trim();
    let called = false;
    const facts = await threads.verify(threadsCtx({ dir, base }, {
      crossReview: true,
      runCrossReview: async () => { called = true; return { ok: true }; },
    }));
    assert.equal(called, false, 'тред, который требовал только ответа, кросс-ревью не ждёт');
    assert.deepEqual(facts.cross_review, { ran: false, skipped: null });
    assert.equal(facts.commits_ahead, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conflict: в автономном режиме кросс-ревью гоняется и коммитит свои правки', async () => {
  const repo = repoWithCommit();
  try {
    let cwd = null;
    const facts = await conflict.verify(conflictCtx(repo, {
      crossReview: true,
      runCrossReview: async (o) => {
        cwd = o.cwd;
        writeFileSync(path.join(repo.dir, 'app.txt'), 'правка ревьюера\n');
        return { ok: true, output: '' };
      },
    }));
    assert.equal(cwd, repo.dir);
    assert.deepEqual(facts.cross_review, { ran: true, skipped: null });
    assert.equal(facts.commits_ahead, 2);
    assert.match(facts.diff, /правка ревьюера/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('conflict: ручной fsh conflict кросс-ревью не гоняет', async () => {
  const repo = repoWithCommit();
  try {
    let called = false;
    const facts = await conflict.verify(conflictCtx(repo, { runCrossReview: async () => { called = true; return { ok: true }; } }));
    assert.equal(called, false);
    assert.equal(facts.cross_review, null);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('conflict: кросс-ревью упало — факты честные, ран идёт дальше', async () => {
  const repo = repoWithCommit();
  try {
    const facts = await conflict.verify(conflictCtx(repo, {
      crossReview: true,
      runCrossReview: async () => ({ ok: false, skipped: 'нет claude в PATH' }),
    }));
    assert.deepEqual(facts.cross_review, { ran: false, skipped: 'нет claude в PATH' });
    assert.equal(facts.commits_ahead, 1);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('mmText: непрогнанное кросс-ревью называется в реплике', () => {
  assert.match(
    mmText({ status: 'done', replied: ['a'], commits_ahead: 1, head_sha: 'abcdef1234', cross_review: { ran: false, skipped: 'таймаут' } }),
    /кросс-ревью не прогнано: таймаут/i,
  );
  const ok = mmText({ status: 'done', replied: ['a'], commits_ahead: 1, head_sha: 'abcdef1234', cross_review: { ran: true, skipped: null } });
  assert.doesNotMatch(ok, /кросс-ревью/i);
  assert.doesNotMatch(mmText({ status: 'done', replied: ['a'], commits_ahead: 0 }), /кросс-ревью/i);
});

// --- откуда берётся признак автономного режима -------------------------------------------

const { cmdWatchDaemon } = await import('../src/commands/watch.js');

const watchCfg = (autoResolve) => () => ({
  projects: { front: {} }, activeProject: '', repo: 'org/front',
  watch: { enabled: true, intervalSeconds: 10, autoResolve }, judge: { roles: {}, profiles: {} }, telegram: {},
});

const daemonOpts = async (opts, cfgAutoResolve) => {
  let seen = null;
  await cmdWatchDaemon(opts, {
    env: {}, loadCfg: watchCfg(cfgAutoResolve), makeCtx: (cfg) => ({ cfg, repo: cfg.repo }),
    poll: async () => ({ events: [{ iid: 7 }], notified: 1 }),
    resolveAllImpl: async (ctx, o) => { seen = o; return { ok: true, mrs: [] }; },
    sayImpl: async () => {}, runWaitsImpl: async () => {},
    schedule: () => () => {},
    sleep: async () => { await new Promise((r) => setImmediate(r)); },
    now: () => 0, cycles: 1, log: () => {},
  });
  await new Promise((r) => setTimeout(r, 20));
  return seen;
};

test('watch --auto-resolve (из fsh up --auto): resolve-all получает crossReview', async () => {
  const seen = await daemonOpts({ autoResolve: true }, false);
  assert.equal(seen.crossReview, true);
});

test('watch.autoResolve из конфига: человек за машиной двадцать минут my-review не ждёт', async () => {
  const seen = await daemonOpts({}, true);
  assert.ok(!seen.crossReview, 'crossReview включает только флаг --auto-resolve');
});

test('resolve-all: crossReview доезжает до опций действия, ручной запуск — нет', async () => {
  const { cmdResolveAll } = await import('../src/commands/resolve-all.js');
  const openNote = { resolvable: true, resolved: false, system: false, body: 'поправь', author: { username: 'rev' } };
  const ctx = () => ({
    repo: 'r/repo',
    cfg: { workers: { concurrency: 1 } },
    g: {
      me: async () => ({ username: 'me' }),
      listOpenMRs: async () => [{ iid: 3, source_branch: 'feature/FD-3', target_branch: 'dev', user_notes_count: 1 }],
      listMRPipelines: async () => [],
      getApprovals: async () => ({}),
      getDiscussions: async () => [{ id: 'd3', notes: [openNote] }],
    },
  });
  const locks = mkdtempSync(path.join(tmpdir(), 'cross-review-locks-'));
  try {
    const seen = [];
    const deps = {
      probe: () => ({ conflicts: 1, behind: 2 }),
      runAction: async (spec, c, args, o) => { seen.push([spec.name, o.crossReview]); return { skipped: true }; },
      mm: async () => ({}),
      locksRoot: locks,
    };
    await cmdResolveAll(ctx(), { yes: true, asObject: true, only: ['3'], crossReview: true }, deps);
    assert.ok(seen.length > 0);
    assert.ok(seen.every(([, v]) => v === true), `crossReview не доехал: ${JSON.stringify(seen)}`);

    seen.length = 0;
    await cmdResolveAll(ctx(), { yes: true, asObject: true, only: ['3'] }, deps);
    assert.ok(seen.every(([, v]) => !v), 'ручной resolve-all кросс-ревью не гоняет');
  } finally {
    rmSync(locks, { recursive: true, force: true });
  }
});

// --- порог conflict считается по решению, а не по мержу ------------------------------------

const { diffStat } = await import('../src/cross-review.js');

const gitIn = (dir) => (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.st', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Ветка src и ветка main разошлись в одном файле: merge даёт конфликт, агент его решает.
function repoWithResolvedConflict() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cross-review-merge-'));
  const git = gitIn(dir);
  git(['init', '-q', '-b', 'main']);
  writeFileSync(path.join(dir, 'f.txt'), 'база\n');
  git(['add', 'f.txt']);
  git(['commit', '-qm', 'база']);
  git(['checkout', '-qb', 'src']);
  writeFileSync(path.join(dir, 'f.txt'), 'src\n'.repeat(50));
  git(['commit', '-qam', 'работа в ветке']);
  git(['checkout', '-q', 'main']);
  writeFileSync(path.join(dir, 'f.txt'), 'tgt\n'.repeat(50));
  git(['commit', '-qam', 'работа в target']);
  git(['checkout', '-q', 'src']);
  const base = git(['rev-parse', 'HEAD']).trim();
  try { git(['merge', 'main']); } catch {} // конфликт — это ответ, а не сбой
  writeFileSync(path.join(dir, 'f.txt'), 'решено\n'.repeat(60));
  git(['add', 'f.txt']);
  git(['commit', '-qm', 'merge: решил конфликт']);
  git(['update-ref', 'refs/remotes/origin/main', git(['rev-parse', 'main']).trim()]);
  return { dir, base };
}

// Конфликта нет: ветка просто обновлена от target, своих правок агент не вносил.
function repoWithCleanSync() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cross-review-sync-'));
  const git = gitIn(dir);
  git(['init', '-q', '-b', 'main']);
  writeFileSync(path.join(dir, 'f.txt'), 'база\n');
  git(['add', 'f.txt']);
  git(['commit', '-qm', 'база']);
  git(['checkout', '-qb', 'src']);
  writeFileSync(path.join(dir, 'mine.txt'), 'моё\n');
  git(['add', 'mine.txt']);
  git(['commit', '-qm', 'своё']);
  git(['checkout', '-q', 'main']);
  writeFileSync(path.join(dir, 'f.txt'), 'tgt\n'.repeat(80));
  git(['commit', '-qam', 'много работы в target']);
  git(['checkout', '-q', 'src']);
  const base = git(['rev-parse', 'HEAD']).trim();
  git(['merge', '--no-ff', '-m', 'merge target', 'main']);
  git(['update-ref', 'refs/remotes/origin/main', git(['rev-parse', 'main']).trim()]);
  return { dir, base };
}

test('diffStat: считает строки диффа и новые файлы, заголовки ---/+++ не в счёт', () => {
  const diff = [
    'diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1,2 @@', '-было', '+стало', '+ещё',
    'diff --git a/b.txt b/b.txt', 'new file mode 100644', '--- /dev/null', '+++ b/b.txt', '@@ -0,0 +1 @@', '+новый',
  ].join('\n');
  assert.deepEqual(diffStat(diff), { changedLines: 4, newFiles: 1 });
  assert.deepEqual(diffStat(''), { changedLines: 0, newFiles: 0 });
  assert.deepEqual(diffStat(undefined), { changedLines: 0, newFiles: 0 });
});

test('conflict: решение внутри мерж-коммита проходит порог — кросс-ревью видит самый рискованный код', async () => {
  const repo = repoWithResolvedConflict();
  try {
    let called = false;
    const facts = await conflict.verify(conflictCtx(repo, {
      crossReview: true,
      runCrossReview: async () => {
        called = true;
        writeFileSync(path.join(repo.dir, 'f.txt'), 'правка ревьюера\n');
        return { ok: true, output: '' };
      },
    }));
    assert.equal(called, true, 'решение конфликта обязано пройти кросс-ревью');
    assert.deepEqual(facts.cross_review, { ran: true, skipped: null });
    assert.match(facts.diff, /правка ревьюера/, 'дифф решения снят заново, судья видит правку скилла');
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('conflict: чистая синхронизация кросс-ревью не поднимает — своего кода в ней нет', async () => {
  const repo = repoWithCleanSync();
  try {
    let called = false;
    const x = {
      ws: wsOf(repo),
      pre: { conflictFiles: [], sync: true, workspace: { baseRef: 'main' } },
      opts: { cfg: cfgOf(), crossReview: true, runCrossReview: async () => { called = true; return { ok: true }; } },
      say: () => {},
    };
    const facts = await conflict.verify(x);
    assert.equal(called, false, 'мерж чужих коммитов ревьюить нечего');
    assert.deepEqual(facts.cross_review, { ran: false, skipped: null });
    assert.equal(facts.pure_merge, true);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

// --- раунд 3: коммит шага не гейт, причина доезжает в оба канала ---------------------------

const { crossReviewStep, runCrossReview, skipReason } = await import('../src/cross-review.js');
const { formatResolveAllTelegram } = await import('../src/tgbot.js');

test('коммит правок кросс-ревью упал (pre-commit hook): шаг непрогнан, ран живёт, пуш идёт', async () => {
  const repo = repoWithCommit();
  try {
    writeFileSync(path.join(repo.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const facts = await threads.verify(threadsCtx(repo, {
      crossReview: true,
      runCrossReview: async () => {
        writeFileSync(path.join(repo.dir, 'app.txt'), 'правка ревьюера\n');
        return { ok: true, output: '' };
      },
    }));
    assert.equal(facts.cross_review.ran, false, 'шаг без коммита прогнанным не считается');
    assert.match(facts.cross_review.skipped, /коммит/i);
    assert.equal(facts.commits_ahead, 1, 'работа агента на месте, пуш не отменён');
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('crossReviewStep: падение git на add/commit — причина наружу, исключения нет', async () => {
  const repo = repoWithCommit();
  try {
    const real = makeGit(repo.dir);
    const git = (args, cwd, o) => {
      if (args[0] === 'add' || args[0] === 'commit') throw new CliError('git commit не удался: hook отказал', 1, 'git_failed');
      return real(args, cwd, o);
    };
    const res = await crossReviewStep({
      ws: { dir: repo.dir, base: repo.base, git, deps: { available: true } },
      cfg: cfgOf(),
      say: () => {},
      runImpl: async () => { writeFileSync(path.join(repo.dir, 'app.txt'), 'правка ревьюера\n'); return { ok: true, output: '' }; },
    });
    assert.equal(res.ran, false);
    assert.match(res.skipped, /hook отказал/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('diffStat: строка, которая сама начинается с --- или +++, считается', () => {
  // Удалённый md-разделитель «---» даёт в диффе «----»: это изменённая строка, а не заголовок.
  const diff = [
    'diff --git a/d.md b/d.md', 'index 1111111..2222222 100644', '--- a/d.md', '+++ b/d.md',
    '@@ -1,2 +1,2 @@', '----', '+++новый заголовок', ' контекст', '-обычная', '+обычная 2',
  ].join('\n');
  assert.deepEqual(diffStat(diff), { changedLines: 4, newFiles: 0 });
});

test('runCrossReview: сигнал остановки доезжает до claude, обрыв назван', async () => {
  let seen = null;
  const ac = new AbortController();
  await runCrossReview({ cwd: '/tmp', signal: ac.signal, execImpl: async (_c, _a, o) => { seen = o.signal; return { stdout: '' }; } });
  assert.equal(seen, ac.signal);
  assert.match(skipReason({ name: 'AbortError', code: 'ABORT_ERR', killed: true }), /останов/i);
});

test('conflict: непрогнанное кросс-ревью доезжает и в Mattermost, и в Telegram', () => {
  const sync = { status: 'done', runId: 'r1', cross_review: { ran: false, skipped: 'таймаут' } };
  const threadsEntry = { status: 'done', replied: ['a'], resolved: [], commits_ahead: 1, head_sha: 'abcdef1234', cross_review: null };
  assert.match(mmText(threadsEntry, sync), /кросс-ревью не прогнано: таймаут/i);

  const tg = formatResolveAllTelegram({ mrs: [{ iid: 7, sync, threads: threadsEntry, mm: { status: 'sent' } }] }, 7);
  assert.match(tg, /кросс-ревью не прогнано: таймаут/i);
  const clean = formatResolveAllTelegram({ mrs: [{ iid: 7, sync: { status: 'done' }, threads: { status: 'not_needed' }, mm: { status: 'not_needed' } }] }, 7);
  assert.doesNotMatch(clean, /кросс-ревью/i);
});

test('urgent-fix: остановка демона доходит до кросс-ревью', async () => {
  const repo = repoWithCommit();
  try {
    const { signal } = new AbortController();
    let got = null;
    const x = conflictCtx(repo, { crossReview: true, signal, runCrossReview: async (o) => { got = o.signal; return { ok: true, output: '' }; } });
    await urgentFixAction.action.verify({ ...x, pre: {}, signal });
    assert.equal(got, signal);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});
