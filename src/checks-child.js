import { readFileSync, writeSync } from 'node:fs';
import { runChecks } from './checks.js';

// Проверки отдельным процессом: runChecks синхронный и в демоне остановил бы соседние раны.
const { commands, cwd } = JSON.parse(readFileSync(0, 'utf8'));
const send = (msg) => writeSync(1, `${JSON.stringify(msg)}\n`);
send({ checks: runChecks(commands, cwd, { say: (say) => send({ say }) }) });
