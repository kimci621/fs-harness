import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { runSkill } from './skill-run.js';
import { CliError } from './errors.js';

// Проверки владельца перед push: хуки PreToolUse из его настроек и pre-push репозитория. Push делает
// программа, а не сессия Claude, поэтому сами эти хуки не сработали бы. Отметки о ревью здесь не ставим
// никогда: их ставят прогнанные ревью.
export const GATE_ROUNDS = 3;
const GATE_MS = 120 * 60_000;

function sh(bin, args, { cwd, input = '', env = {}, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, timeout: timeoutMs, signal });
    const out = { stdout: '', stderr: '' };
    for (const s of ['stdout', 'stderr']) child[s].on('data', (d) => { out[s] += d; });
    child.stdin.on('error', () => {}); // хук может не читать stdin
    child.stdin.end(input);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, ...out }));
  });
}

export function bashHooks(dir, home = homedir()) {
  return [path.join(home, '.claude'), path.join(dir, '.claude')]
    .flatMap((d) => [path.join(d, 'settings.json'), path.join(d, 'settings.local.json')])
    .filter((f) => existsSync(f))
    .flatMap((f) => JSON.parse(readFileSync(f, 'utf8')).hooks?.PreToolUse ?? [])
    .filter((h) => !h.matcher || h.matcher === '*' || new RegExp(`^(?:${h.matcher})$`).test('Bash'))
    .flatMap((h) => h.hooks.filter((x) => x.type === 'command'));
}

// Причина отказа или null. Сломанный хук - ошибка: молча пропустить значило бы пушить без проверки.
async function hookSays(hook, command, cwd, signal) {
  const { code, stdout, stderr } = await sh('sh', ['-c', hook.command], {
    cwd, signal, timeoutMs: (hook.timeout ?? 60) * 1000, env: { CLAUDE_PROJECT_DIR: cwd },
    input: JSON.stringify({ session_id: `fsh-${process.pid}`, cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
  });
  if (code === 2) return stderr.trim() || 'хук отказал без объяснения';
  if (code !== 0) throw new CliError(`Хук перед push не отработал (код ${code}): ${hook.command}\n${stderr.trim().slice(-300)}`, 1, 'gate_broken');
  if (!stdout.trim().startsWith('{')) return null;
  const res = JSON.parse(stdout);
  const own = res.hookSpecificOutput ?? {};
  if (['deny', 'ask'].includes(own.permissionDecision)) return own.permissionDecisionReason ?? 'хук отказал без объяснения';
  return res.decision === 'block' ? res.reason : null;
}

// pre-push репозитория на пробном push. CLAUDECODE включает в нём проверки для агентов.
async function prePush(ws, branch, signal) {
  const hook = path.resolve(ws.dir, ws.git(['rev-parse', '--git-path', 'hooks/pre-push'], ws.dir));
  if (!existsSync(hook)) return null;
  const { code, stdout, stderr } = await sh('git', ['push', '--dry-run', 'origin', `HEAD:refs/heads/${branch}`], { cwd: ws.dir, signal, env: { CLAUDECODE: '1' } });
  if (code === 0) return null;
  const text = `${stdout}\n${stderr}`.trim();
  if (/\[(remote )?rejected\]|^fatal:/m.test(text)) throw new CliError(`Пробный push в ${branch} не прошёл: ${text.slice(-500)}`, 1, 'git_failed');
  return text.slice(-6000);
}

// Что не пускает push. plan: { branch, fresh, commands, files } - см. gates у действий.
export async function redGates(ws, plan, { home, signal } = {}) {
  const red = (plan.files ?? []).filter((f) => !existsSync(f.path)).map((f) => `Нет файла ${f.path}. ${f.what}`);
  const hooks = plan.fresh ? bashHooks(ws.dir, home) : [];
  for (const command of plan.commands ?? []) {
    const said = await Promise.all(hooks.map((h) => hookSays(h, command, ws.dir, signal)));
    red.push(...said.filter(Boolean).map((why) => `Команда \`${command}\` не разрешена:\n${why}`));
  }
  if (red.length) return red;
  if (plan.fresh) return [await prePush(ws, plan.branch, signal)].filter(Boolean);
  // Ветка уже в origin, и ревью её могли отметить раньше под настоящим именем. На detached HEAD
  // pre-push смотрит отметку этого имени, на ветке worktree - отметку ревью, сделанных в этом ране.
  ws.git(['checkout', '-q', '--detach'], ws.dir);
  let why;
  try {
    why = await prePush(ws, plan.branch, signal);
  } finally {
    ws.git(['checkout', '-q', ws.branch], ws.dir);
  }
  return why && (why = await prePush(ws, plan.branch, signal)) ? [why] : [];
}

export const gatePrompt = (ws, plan, red) => `Код готов и принят, но проверки владельца репозитория не пускают его в origin. Человека рядом нет: спросить некого, решай сам и доведи до конца.

Рабочая копия: ${ws.dir}, ветка ${ws.branch}. После проверок программа сама запушит её в ${plan.branch}.
${plan.about}

Что не пускает:

${red.map((r, i) => `${i + 1}. ${r}`).join('\n\n')}

Как действовать:
- Сделай то, что просят проверки, по-настоящему: запусти названные скиллы, ревьюеров и съёмку. Там, где проверка или скилл предлагает спросить владельца, ответ такой: ревью запускать, из вариантов брать рекомендованный.
- Обходить проверки нельзя: ни MY_REVIEW_SKIP, ни --skip, ни --no-verify, ни отметка о ревью без самого ревью.
- Каждую находку проверь по коду. Подтверждённые critical и high почини и закоммить в этой ветке, остальное честно перечисли там, где этого требует описание MR.
- Ревью, которое смотрит на текущий коммит, прогони последним, после всех правок.
- Не пушь, не создавай и не меняй MR, ничего не пиши в Jira, GitLab и чат. Разрешена только загрузка скриншотов, если её требует проверка.
- Останови за собой всё, что запустил: dev-сервер, браузер, контейнеры.

Если проверку честно пройти нельзя, не обходи её: ответь, что именно мешает.`;

// Сессия с настройками владельца чинит то, что не пустило.
export function fixGates(ws, plan, red, { signal, run = runSkill } = {}) {
  return run({ prompt: gatePrompt(ws, plan, red), cwd: ws.dir, timeoutMs: GATE_MS, signal });
}

// Проверки прошли на этом же коммите: настоящий push второй раз их не гоняет.
export function dropGitHooks(ws) {
  if (ws.created) rmSync(path.join(ws.dir, '.husky', '_'), { recursive: true, force: true });
}
