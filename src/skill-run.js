import { spawnAgent } from './agent/spawn.js';
import { isLimitText, limitError } from './limits.js';
import { CliError } from './errors.js';

// Скилл владельца через claude -p: его настройки, хуки и права, как в обычной сессии.
// Возвращает последнюю реплику. Процесс запускается группой: по сроку гаснут и ревьюеры, которых поднял скилл.
export async function runSkill({ prompt, cwd, timeoutMs, signal, model = 'claude-opus-5-6', effort = 'medium', env = {}, tmp, spawnImpl = spawnAgent }) {
  const stop = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const child = spawnImpl({
    bin: 'claude',
    args: ['-p', '--model', model, '--effort', effort, '--output-format', 'json'],
    cwd, env: { ...process.env, ...env }, signal: stop, input: prompt, tmp,
  });
  const out = { stdout: [], stderr: [] };
  child.events.on((e) => { if (e.t === 'log') out[e.stream].push(e.text); });
  const { ok, code } = await child.result;
  if (signal?.aborted) throw new CliError('остановка демона', 1, 'canceled');
  if (stop.aborted) throw new CliError(`агент не закончил за ${Math.round(timeoutMs / 60_000)} мин`, 1, 'agent_timeout');
  let res;
  try {
    res = JSON.parse(out.stdout.join('\n'));
  } catch {
    throw new CliError(`claude вышел с кодом ${code}: ${(out.stderr.join('\n').trim() || out.stdout.join('\n').trim()).slice(-300) || 'пустой ответ'}`, 1, 'agent_failed');
  }
  if (res.is_error && isLimitText(res.result)) throw limitError(res.result, res.result, 'agent_rate_limited');
  if (res.is_error || !ok) throw new CliError(res.result || `claude вышел с кодом ${code}`, 1, 'agent_failed');
  return String(res.result ?? '');
}

// Последний JSON-объект ответа: агент иногда добавляет пару слов до него.
export function jsonFrom(text) {
  const body = String(text ?? '').replace(/```(?:json)?/g, '');
  try {
    return JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
  } catch {
    throw new CliError(`агент вернул не JSON: ${body.trim().slice(0, 200)}`, 1, 'agent_failed');
  }
}
