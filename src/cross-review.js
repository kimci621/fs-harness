// Мягкий шаг кросс-ревью перед пушем: личный скилл владельца my-review через claude -p.
// Решение владельца (2026-12-21): падение шага пуш не блокирует — наружу уходит {ok:false, skipped}.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// 20 минут: скилл гоняет панель внешних ревьюеров, это долго.
export const CROSS_REVIEW_TIMEOUT_MS = 20 * 60 * 1000;
export const MIN_CHANGED_LINES = 30;

export function isSignificant({ changedLines = 0, newFiles = 0, minChangedLines = MIN_CHANGED_LINES } = {}) {
  return newFiles > 0 || changedLines >= minChangedLines;
}

// Свои коммиты рана = первые родители base..head без merge-коммитов:
// merge целевой ветки приносит чужое вторым родителем и в счёт не идёт.
const OWN_COMMITS = ['--first-parent', '--no-merges', '--format='];

export function ownDiffStat(git, { base, head = 'HEAD', cwd } = {}) {
  const range = `${base}..${head}`;
  const numstat = git(['log', ...OWN_COMMITS, '--numstat', range], cwd, { allowFail: true });
  let changedLines = 0;
  for (const line of numstat.split('\n')) {
    const [added, deleted] = line.split('\t');
    // Бинарные файлы git печатает как «-\t-\tпуть»: в строках их не посчитать.
    if (added === '-' || !line.trim()) continue;
    changedLines += Number(added || 0) + Number(deleted || 0);
  }
  const names = git(['log', ...OWN_COMMITS, '--name-only', '--diff-filter=A', range], cwd, { allowFail: true });
  const added = new Set(names.split('\n').map((l) => l.trim()).filter(Boolean));
  return { changedLines, newFiles: added.size };
}

function skipReason(err) {
  if (err.killed || err.signal === 'SIGTERM') return 'таймаут';
  if (err.code === 'ENOENT') return 'нет claude в PATH';
  return String(err.message || err).trim().slice(0, 300);
}

export async function runCrossReview({ cwd, timeoutMs = CROSS_REVIEW_TIMEOUT_MS, execImpl = execFileAsync } = {}) {
  try {
    const { stdout } = await execImpl('claude', ['-p', '/my-review'], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { ok: true, output: String(stdout ?? '').trim() };
  } catch (err) {
    return { ok: false, skipped: skipReason(err) };
  }
}
