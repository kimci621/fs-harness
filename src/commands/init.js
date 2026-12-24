import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listFlows } from './flow.js';
import { configPath, expandHome } from '../config.js';
import { finish } from '../output.js';
import { confirm } from '../ui.js';
import { CliError } from '../errors.js';

const SKILL_REL = path.join('.claude', 'skills', 'fsh', 'SKILL.md');
const SETTINGS_REL = path.join('.claude', 'settings.local.json');
const PERMISSION = 'Bash(fsh:*)';

// Блок для CLAUDE.md проекта печатается, а не вписывается: CLAUDE.md — файл человека,
// в нём порядок разделов и формулировки его, и чинить их за него не наше дело.
export const CLAUDE_BLOCK = `## Задачи Jira и MR: скилл \`fsh\`

Увидел в реплике ключ задачи (FD-1234) или номер MR (!2547) — читай скилл \`fsh\`
(\`.claude/skills/fsh/SKILL.md\`). Он покрывает: задачи Jira (чтение, поля, статус, спринт,
комментарии), ветку задачи и MR в GitLab, конфликты и треды ревью, пайплайны и деплой,
фича-флаги GrowthBook.

Это CLI, он уже в PATH. Собирать то же самое руками из git, glab, curl и веб-интерфейсов не надо.
Сценарии («возьми задачу в работу», «запушь задачу», «заполни поля Jira») разворачиваются
командой \`fsh flow show <имя>\`.`;

// Скилл генерируется из реестра: список команд и сценариев не должен расходиться
// с тем, что в харнессе есть на самом деле.
export function buildSkill(commands, { projectDir } = {}) {
  const cmds = commands.filter((c) => c.name !== 'mcp').map((c) => `- \`fsh ${c.usage}\` — ${c.description}`).join('\n');
  const flows = listFlows({ projectDir }).map((f) => `- \`fsh flow show ${f.name}\` — ${f.description}`).join('\n');
  return `---
name: fsh
description: Use when в работе всплыл ключ задачи Jira (FD-1234, вида БУКВЫ-ЦИФРЫ) или merge request. Триггеры — «возьми FD-1234 в работу», «что в задаче FD-1234», «мои задачи», «покажи задачи спринта», «переведи задачу в тестирование», «переведи в ревью», «добавь комментарий в задачу», «заполни Technical details for QA», «положи слова в Контент», «создай ветку под задачу», «запушь задачу», «открой MR», «черновик MR», «мои MR», «что с MR», «реши конфликты в MR», «разбери треды ревью», «сделай ревью MR <ссылка>», «что с пайплайном», «задеплой ветку», «включи фича-флаг», «какие флаги есть в growthbook», «заведи флаг». Всё это делает CLI fsh — Jira (чтение, поля, статус, спринт, комментарии), ветка задачи и MR в GitLab, конфликты и треды ревью, пайплайны и деплой, фича-флаги GrowthBook. Читай этот скилл прежде, чем собирать то же самое руками из git, glab, curl и веб-интерфейсов.
---

# fsh — механика вокруг задачи и MR

\`fsh\` уже стоит в PATH. Он делает механическую часть работы: находит задачу, заводит ветку,
пушит, открывает MR, пишет поля Jira, разбирает конфликты и треды, переключает фича-флаги.
Решения принимаешь ты; руками через git, glab, curl и веб-интерфейсы эти шаги не повторяешь —
там легко сделать не то и молча.

## Когда именно брать fsh

| Человек говорит | Команда |
| --- | --- |
| «возьми FD-1234 в работу» | \`fsh flow show take-task\`, дальше по протоколу |
| «что в задаче», «мои задачи», «задачи спринта» | \`fsh jira FD-1234\`, \`fsh jira mine --sprint current\` |
| «переведи в тестирование» | \`fsh jira move FD-1234 тестирование -y\` |
| «переведи в ревью», «отправь в ревью» | \`fsh task submit FD-1234\` — переводит Jira, снимает черновик с MR и пишет пост в канал |
| «что в поле», «заполни поле», «допиши в поле» | \`fsh jira field FD-1234 "Technical details for QA"\` (чтение), \`fsh jira field FD-1234 "<поле>" --file qa.md -y\`, дописать — \`fsh jira field FD-1234 "<поле>" "строка" --append -y\` |
| «добавь комментарий» | \`fsh jira comment FD-1234 --file comment.md -y\` |
| «привяжи к эпику» | \`fsh jira parent FD-1234 FD-7147 -y\` |
| «заведи задачу» | \`fsh jira create FD Task "<заголовок>" --component Frontend --file desc.md --parent FD-7147 --sprint 4176 --assignee me -y\` |
| «заполни Technical details for QA», «положи в Контент» | \`fsh flow show fill-jira\` |
| «запушь задачу», «открой MR» | \`fsh flow show push-task\` |
| «мои MR», «что с MR», «где конфликты» | \`fsh mrs --author me\`, \`fsh mr <ветка>\` |
| «реши конфликты» | \`fsh conflict <mr>\` |
| «разбери все треды и конфликты», «обнови все MR от dev» | \`fsh resolve-all\` (сначала \`--dry-run\`) |
| «разбери треды ревью», «ответь ревьюеру» | \`fsh flow show resolve-threads\` |
| «сделай ревью MR <ссылка на пост MM или MR>» | \`fsh flow show review-mr\`: замечания — треды в GitLab и 👀 на пост, без замечаний — approve и ✅ |
| «что с пайплайном», «задеплой ветку» | \`fsh jobs <mr>\`, \`fsh deploy <ветка>\` |
| «почини упавший пайплайн», «CI красный» | \`fsh ci-fix <mr>\` |
| «включи флаг», «какие есть флаги» | \`fsh growthbook list\`, \`fsh growthbook toggle <id> on -y\` |

Ключ задачи (FD-1234) или номер MR (!2547) в реплике человека — почти всегда сигнал, что работа
начинается отсюда.

## Чего fsh не делает

- Не пишет код за тебя: реализацию задачи делаешь ты, по правилам проекта.
- Не мержит MR. Approve ставит только сценарий \`review-mr\`, когда по чужому MR нет замечаний.
- Не двигает статус задачи через обязательные поля workflow: простой переход делает
  \`fsh jira move\`, а сложный — скилл проекта про переходы Jira, если он есть. Исключение —
  ревью: туда задачу переводит только \`fsh task submit\`, \`fsh jira move\` для этого не подходит.
- Не заводит ветки и не пушит без прямой просьбы человека.

## Сценарии

Пошаговые протоколы. Перед тем как выполнять сценарий, разверни его — там точный порядок шагов,
команды и что делать с ошибками. Не пересказывай протокол по памяти.

${flows}

## Команды

${cmds}

Все понимают \`--json\` (машинный вывод и структурированные ошибки), пишущие — \`--dry-run\`
(печатает план, ничего не делает) и \`-y\` (не спрашивать подтверждение).
Полная инструкция со схемами ответов и кодами ошибок: \`fsh agent-guide\`.

## Правила

- Ветку задачи заводит \`fsh task start\`, а не \`git switch -c\`: имя ветки и база берутся из конфига
  проекта, а незакоммиченные правки останавливают переключение.
- Пушишь только по прямой просьбе человека и только через \`fsh task push\`. Ни \`--force\`, ни
  переписывания истории.
- В ревью задачу переводит только \`fsh task submit\`. \`fsh jira move\` в ревью не снимает черновик
  и не пишет пост в канал; из другого чекаута добавь \`--project-dir <каталог задачи>\`.
- Не уверен, что команда сделает — запусти её с \`--dry-run\` и покажи план человеку.
- Команда упала с понятной ошибкой (\`dirty_checkout\`, \`no_commit\`, «нет такого поля») — покажи
  ошибку человеку, а не обходи её своими руками.
`;
}

// fsh init — поставить скилл в проект. --check сравнивает, не переписывая.
export function cmdInit(commands, ctx, opts = {}) {
  const dir = expandHome(opts.projectDir || ctx.cfg?.projectDir || '');
  if (!dir) throw new CliError('Не задан каталог проекта: --project-dir или projects.<имя>.dir в конфиге.', 1, 'config_invalid');
  if (!existsSync(dir)) throw new CliError(`Каталога ${dir} нет.`, 1, 'config_invalid');

  const file = path.join(dir, SKILL_REL);
  const want = buildSkill(commands, { projectDir: dir });
  const have = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const state = have === null ? 'missing' : have === want ? 'current' : 'stale';

  if (opts.check) {
    const result = { ok: state === 'current', dir, skill: file, state };
    if (opts.asObject) return result;
    if (opts.json) return finish(result.ok, result);
    console.log(state === 'current' ? `Скилл fsh на месте и актуален: ${file}`
      : state === 'stale' ? `Скилл fsh устарел (реестр изменился): ${file}\nОбнови: fsh init`
        : `Скилла fsh в проекте нет. Поставь: fsh init`);
    return result;
  }

  const settings = path.join(dir, SETTINGS_REL);
  const perm = permissionState(settings);
  if (opts.dryRun) {
    const result = { ok: true, dry_run: true, dir, skill: file, state, permission: perm, plan: plan(state, perm, file, settings) };
    if (opts.asObject) return result;
    if (opts.json) return finish(true, result);
    for (const line of result.plan) console.log(`  ${line}`);
    return result;
  }
  // Битый список каталогов ловим до записи скилла, а не после.
  readInitDirs(opts.dirsFile);
  if (state === 'current' && perm === 'present') {
    rememberDir(dir, opts.dirsFile);
    const result = { ok: true, dir, skill: file, state, permission: perm, changed: false };
    if (!opts.asObject && !opts.json) console.log(`Всё на месте: ${file}`);
    return opts.json ? finish(true, result) : result;
  }
  if (!opts.yes && !opts.asObject && !confirm(`Записать скилл в ${file}${perm === 'present' ? '' : ` и разрешение ${PERMISSION} в ${settings}`}? [y/N] `, { irreversible: true })) {
    throw new CliError('Отменено.', 0, 'canceled');
  }

  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, want);
  if (perm !== 'present') addPermission(settings);
  rememberDir(dir, opts.dirsFile);

  const result = { ok: true, dir, skill: file, state, permission: 'present', changed: true, claude_block: CLAUDE_BLOCK };
  if (opts.asObject) return result;
  if (opts.json) return finish(true, result);
  console.log(`Скилл записан: ${file}`);
  if (perm !== 'present') console.log(`Разрешение ${PERMISSION} добавлено в ${settings}`);
  console.log(`\nДобавь в ${path.join(dir, 'CLAUDE.md')} (сам, это твой файл):\n\n${CLAUDE_BLOCK}\n`);
  return result;
}

const permissionState = (file) => {
  const json = readJson(file);
  if (!json) return 'missing';
  return (json.permissions?.allow ?? []).includes(PERMISSION) ? 'present' : 'absent';
};

// settings.local.json — личный файл, он исключён из git проекта. Общий settings.json
// не трогаем: он поедет в чужой коммит.
function addPermission(file) {
  const json = readJson(file) ?? {};
  const permissions = json.permissions ?? {};
  permissions.allow = [...(permissions.allow ?? []), PERMISSION];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...json, permissions }, null, 2)}\n`);
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new CliError(`${file} повреждён (${err.message}). Поправь файл или убери его.`, 1, 'config_invalid');
  }
}

const plan = (state, perm, file, settings) => [
  state === 'current' ? `скилл актуален: ${file}` : `${state === 'missing' ? 'записать' : 'обновить'} ${file}`,
  perm === 'present' ? `разрешение ${PERMISSION} уже есть` : `добавить ${PERMISSION} в ${settings}`,
  'напечатать блок для CLAUDE.md проекта',
];

// Список каталогов, где стоит скилл, лежит рядом с конфигом fsh: его пополняет каждый fsh init,
// а fsh init everywhere обходит. Править руками можно — это обычный JSON.
export const initDirsFile = () => path.join(path.dirname(configPath()), 'init-dirs.json');

export function readInitDirs(file = initDirsFile()) {
  const json = readJson(file);
  if (json === null) return [];
  if (!Array.isArray(json.dirs) || !json.dirs.every((d) => typeof d === 'string')) {
    throw new CliError(`${file}: ожидается {"dirs": ["<каталог>", ...]}.`, 1, 'config_invalid');
  }
  return json.dirs;
}

function rememberDir(dir, file = initDirsFile()) {
  const abs = path.resolve(dir);
  const dirs = readInitDirs(file);
  if (dirs.some((d) => path.resolve(expandHome(d)) === abs)) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ dirs: [...dirs, abs] }, null, 2)}\n`);
}

// fsh init everywhere — тот же init по каждому каталогу из списка. Пропавший каталог —
// ошибка в отчёте, а не молчаливое удаление из списка: человек сам решит, убрать ли его.
export function cmdInitEverywhere(commands, opts = {}) {
  const file = opts.dirsFile ?? initDirsFile();
  const dirs = readInitDirs(file);
  if (!dirs.length) throw new CliError(`Список каталогов пуст (${file}). Он пополняется командой fsh init --project-dir <каталог>.`, 1, 'config_invalid');
  const writes = !opts.check && !opts.dryRun;
  if (writes && !opts.yes && !opts.asObject && !confirm(`Обновить скилл fsh в ${dirs.length} каталогах из ${file}? [y/N] `, { irreversible: true })) {
    throw new CliError('Отменено.', 0, 'canceled');
  }
  const results = dirs.map((d) => {
    try {
      return cmdInit(commands, { cfg: {} }, { projectDir: d, check: opts.check, dryRun: opts.dryRun, yes: true, asObject: true, dirsFile: file });
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      return { ok: false, dir: expandHome(d), error: err.message };
    }
  });
  const result = { ok: results.every((r) => r.ok), file, results };
  if (opts.asObject) return result;
  if (opts.json) finish(true, result);
  else for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.dir}: ${r.error ?? describe(r)}`);
  return result.ok ? 0 : 1;
}

const describe = (r) => r.dry_run ? r.plan.join('; ')
  : r.changed === undefined ? `скилл ${r.state}`
    : r.changed ? `обновлён (был ${r.state})` : 'актуален';
