import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnAgent } from './agent/spawn.js';
import { CliError } from './errors.js';
import { GIT_MAX_BUFFER } from './workspace.js';

// Коды выхода проверок проекта снимаем сами. Судья по рубрике не верит словам агента,
// а до сих пор в фактах не было ни одного кода выхода — он честно упирался в это блокером.
export const CHECK_TIMEOUT_MS = 20 * 60 * 1000;

// Сколько раз добивать упавшую проверку. Один — потому что живой флейк (тест, зависящий
// от тайминга под параллельной нагрузкой) уже на втором заходе зелёный, а настоящую поломку
// лишний заход не спрячет: exit_code останется ненулевым и судья его увидит.
export const CHECK_RETRIES = 1;

export function runChecks(commands, cwd, { say = () => {}, tailLines = 15, timeout = CHECK_TIMEOUT_MS, retries = CHECK_RETRIES } = {}) {
  return commands.map((cmd) => {
    let attempts = 0;
    let firstExit = null;
    let res = null;
    let exitCode = null;
    for (;;) {
      attempts += 1;
      say(attempts === 1 ? `🧪 ${cmd}…` : `🔁 ${cmd}: повтор ${attempts}/${retries + 1}…`);
      res = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout, maxBuffer: GIT_MAX_BUFFER });
      const timedOut = res.error?.code === 'ETIMEDOUT';
      exitCode = timedOut ? `таймаут ${Math.round(timeout / 60000)} мин` : res.status;
      if (firstExit === null) firstExit = exitCode;
      // Таймаут не повторяем: если не уложились в бюджет, второй заход сожжёт столько же зря.
      if (exitCode === 0 || timedOut || attempts > retries) break;
      say(`   ${cmd}: код ${exitCode} — пробую ещё раз (флейк?)`);
    }
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split('\n').filter(Boolean);
    const flake = attempts > 1 && exitCode === 0 ? ` (со ${attempts}-й попытки — флейк)` : '';
    say(`   ${cmd}: ${exitCode === 0 ? `ok${flake}` : `код ${exitCode}`}`);
    return {
      cmd,
      exit_code: exitCode,
      // Повтор — часть факта, а не служебная мелочь: судья должен видеть, что проверка
      // была флейком, а не молча принять зелёный со второго раза за чистую работу.
      ...(attempts > 1 ? { attempts, first_exit_code: firstExit } : {}),
      tail: out.slice(-tailLines).join('\n'),
    };
  });
}

// MR разбираются параллельно, а машина одна: тесты и typecheck двух MR разом не влезают в память и время.
// ponytail: очередь на процесс. Проверки, которые агент гоняет в своей сессии, в неё не попадают.
let last = Promise.resolve();
export function inTurn(work, signal) {
  const mine = last.then(() => {
    if (signal?.aborted) throw new CliError('остановка демона', 1, 'canceled');
    return work();
  });
  last = mine.catch(() => {});
  return mine;
}

// Команда со своей группой процессов: остановка демона и таймаут гасят её вместе со всем, что она запустила.
// code null - не уложилась в timeoutMs.
export async function sh(bin, args, { cwd, input = '', env = {}, timeoutMs, signal } = {}) {
  const out = { stdout: [], stderr: [] };
  const child = spawnAgent({ bin, args, cwd, input, env: { ...process.env, ...env }, signal });
  child.events.on((e) => { if (e.t === 'log') out[e.stream].push(e.text); });
  const timer = timeoutMs ? setTimeout(child.abort, timeoutMs) : null;
  try {
    const { code } = await child.result;
    if (signal?.aborted) throw new CliError('остановка демона', 1, 'canceled');
    return { code, stdout: out.stdout.join('\n'), stderr: out.stderr.join('\n') };
  } finally {
    clearTimeout(timer);
  }
}

// git, который запускает хуки проекта: линт и typecheck идут минуты и делят очередь с проверками.
const HOOKS_MS = 30 * 60_000;
export async function gitInTurn(ws, args, { signal, env, timeoutMs = HOOKS_MS } = {}) {
  const res = await inTurn(() => sh('git', args, { cwd: ws.dir, env, timeoutMs, signal }), signal);
  if (res.code === null) throw new CliError(`git ${args.join(' ')} не уложился в ${Math.round(timeoutMs / 60_000)} мин и остановлен`, 1, 'git_failed');
  return res;
}

// runChecks для ранов: в своей очереди и отдельным процессом, чтобы соседние MR не стояли.
export function runChecksInTurn(commands, cwd, { say = () => {}, signal } = {}) {
  return inTurn(async () => {
    let checks = null;
    const err = [];
    const child = spawnAgent({
      bin: process.execPath, args: [fileURLToPath(new URL('./checks-child.js', import.meta.url))],
      cwd, env: process.env, signal, input: JSON.stringify({ commands, cwd }),
    });
    child.events.on((e) => {
      if (e.t !== 'log') return;
      if (e.stream === 'stderr') return void err.push(e.text);
      const msg = JSON.parse(e.text);
      if (msg.say) say(msg.say);
      else checks = msg.checks;
    });
    const { code } = await child.result;
    if (signal?.aborted) throw new CliError('остановка демона', 1, 'canceled');
    if (!checks) throw new CliError(`Проверки не запустились (код ${code}): ${err.join('\n').slice(-300)}`, 1, 'checks_broken');
    return checks;
  }, signal);
}

// Отдельная строка вместо пустого списка: судья должен видеть разницу между
// «проверки прогнаны и зелёные» и «проверок нет — их некому было запускать».
export function checksFact(commands, depsAvailable) {
  if (!commands.length) return 'не настроены (projects.<имя>.checks в конфиге)';
  if (!depsAvailable) return 'не прогонялись: в worktree нет node_modules или vendor';
  return null;
}
