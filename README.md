# FS-Harness

Персональный харнесс разработчика. `fsh` — это повседневная работа с merge request'ами и пайплайнами GitLab поверх [`glab`](https://gitlab.com/gitlab-org/cli) плюс запуск AI-агента на конфликтах с приёмкой результата судьёй: детерминированный вывод, режим `--json`, понятные ошибки, живой прогресс. Им одинаково удобно пользуются люди и AI-агенты.

Куда растёт — в [PLAN.md](PLAN.md): движок «действие → контекстный промпт → запуск агента → проверка судьёй» уже на месте, дальше по плану — демон-наблюдатель и работа с бэкендом.

Зависимости ставятся через `npm ci`; из внешних программ нужны только `node` (≥22), `git` (≥2.38), `glab` и `claude` (агент и судья). `opencode` и `agy` опциональны.
Из системного используются `security` (ключи в keychain) и `cp -Rc` (клон `node_modules` в worktree через APFS clonefile) — то есть **macOS**.

## Установка

```bash
git clone https://github.com/kimci621/fs-harness.git ~/Projects/FS-Harness
cd ~/Projects/FS-Harness
npm ci            # зависимости
npm link          # ставит `fsh` в PATH
npm test          # 304 теста, сеть не нужна
```

`glab` должен быть залогинен на нужный GitLab-хост:

```bash
glab auth login --hostname ваш.gitlab.example.com
```

## Настройка

```bash
fsh config init    # создаст ~/.config/gl-helper/config.json
fsh config show
fsh config get repo   # одно значение: project, repo, host, dir, targetBranch, branchPattern
```

```json
{
  "version": 2,
  "activeProject": "ваш-проект",
  "projects": {
    "ваш-проект": {
      "repo": "ваш-неймспейс/ваш-проект",
      "host": "ваш.gitlab.example.com",
      "dir": "~/Projects/ваш-проект",
      "agent": "cc",
      "targetBranch": "dev",
      "branchPattern": "feature/{key}",
      "jira": { "baseUrl": "https://ваш.atlassian.net", "email": "вы@example.com", "projectKey": "FD" }
    }
  },
  "mattermost": {
    "baseUrl": "https://mm.example.com",
    "channels": { "review": "frontend-merge-requests" }
  },
  "judge": {
    "profiles": {
      "opus-cli": { "provider": "cli", "bin": "claude", "model": "opus", "effort": "xhigh" },
      "haiku-cli": { "provider": "cli", "bin": "claude", "model": "haiku", "effort": "medium" }
    },
    "roles": { "acceptance": ["opus-cli"] }
  }
}
```

Старый плоский конфиг (v1: `repo`/`host`/`projectDir` в корне) продолжает работать — он мигрируется
в память при каждом запуске. `fsh config migrate` записывает миграцию на диск, оставив рядом `.v1.bak`.

- `repo` — дефолтный репозиторий (можно перебить флагом `-R` или env `GL_HELPER_REPO`).
- `host` — **важно**: glab сам выбирает хост по git remote текущей директории. `fsh` всегда передаёт `--hostname` из конфига, чтобы команда работала из любой директории. Перебивается флагом `--host` или env `GL_HELPER_HOST`.
- `projects` — проекты по имени: `repo`, `host`, `dir` (в нём `conflict` и `threads` создают временный worktree, а `review` и `analyze` читают его как есть), плюс необязательные `agent`, `buildJob`, `targetBranch` (куда `task push` открывает MR), `branchPattern` (дефолт `feature/{key}`), `checks`, `jira`, `growthbook`, `dict`. Активный выбирается так: `-P <имя>` > `FS_HARNESS_PROJECT` > проект, в чьём репозитории (или его worktree) запущен `fsh` > `activeProject` > единственный.
- `jira` — `baseUrl`, `email`, `projectKey`, `componentField` (имя checkbox-поля для `--component`, дефолт «Компонент»), `team` (команда новых задач: подставляется в `jira create`, если нет `--team`). Токен не в конфиге, а в keychain: `security add-generic-password -s fs-harness -a jira -w '<токен>'`. Без токена работает всё, кроме `jira` и `analyze`.
- `agents` — профили агентов: `bin`, `args`, `env`, `keyFile`. Встроенные — `cc` (Claude Code), `ccq`/`cco`/`ccd` (тот же Claude Code, но через Alibaba / OpenRouter / DeepSeek), `opencode` (deepseek-v4.1-flash, фолбэк при рейт-лимите claude, исполнитель `implement` и мастер `fsh ask`), `agy`. Проект выбирает свой полем `agent`, разово перебивается флагом `--agent`.
- `chat.agent` — каким профилем отвечает мастер `fsh ask`. Если он не ответил (agy отказывает по региону, процесс упал), вопрос уходит `opencode`, затем `cc`; явный `--agent` не подменяется.
- `judge` — профили судьи и назначение их на роли (см. раздел «Судья»).
- `telegram` — `chat_id` и `bot_token` (опционально, можно задать в keychain или через `TELEGRAM_BOT_TOKEN`). Пустые — уведомления не шлются. `approvals: true` + `allowed_user_ids: [<id>]` — гейт pre-push ждёт кнопку в Telegram вместо push; бот — `fsh bot`.
- `mattermost` — `baseUrl` и `channels` (канал на сценарий). Токен не в конфиге: его кладёт в keychain `fsh mm login`.

## Команды

| Команда | Что делает |
|---|---|
| `mrs [фильтры]` | Открытые MR: название, ветки `from→to`, статус пайплайна, комменты (всего / открытых тредов / решённых), конфликт ✅/⚠. Фильтры: `--author`, `--assignee`, `--reviewer`, `--target`, `--label`, `--search`, `--draft`/`--no-draft`, `--conflicts`, `--threads`, `--pipeline` |
| `mr <ветка\|номер>` | Один MR в том же формате. Ветку можно вводить частично и с ошибками — `mr banner-fl` найдёт `fix/main-banner-flicker`. Принимает `!2547` и `2547` |
| `conflict <mr\|ветка>` | Решает конфликт силами AI-агента в отдельном worktree, отдаёт результат судье и пушит только после `approve`, затем запускает build (подробнее ниже) |
| `ci-fix <mr\|ветка>` | Чинит упавшие джобы пайплайна силами AI-агента: логи джоб → фикс в worktree → судья → push и перезапуск джоб. Только свои MR, число попыток на MR ограничено (`ci.maxRetries`) |
| `threads <mr\|ветка>` | Разбирает нерешённые треды ревью: агент правит код и готовит ответы, fs-harness после `approve` пушит, отвечает и резолвит треды |
| `review <mr\|ветка>` | Ревью диффа MR по правилам проекта. Читающее: ничего не правит и не комментирует MR |
| `analyze <KEY>` | Разбор задачи Jira по коду проекта: что делать, где, что сломается, вопросы к постановщику. Читающее |
| `jira [mine\|<KEY>\|show\|search\|move\|sprint\|comment\|field\|parent\|attach\|create\|link\|delete]` | Задачи Jira: список с фильтрами (`--assignee`, `--sprint`, `--component`, `--status`, `--jql`), одна задача с комментариями (`show`/`view` — синонимы ключа), поиск по JQL (`search`), смена статуса (`transition` — синоним `move`) и спринта, комментарий (текстом или `--file`), чтение и запись любого поля из `editmeta` (`--append` дописывает в текстовое), родитель-эпик (`parent`), вложения (список, аплоад, выгрузка), создание, связь (`link FD-2 blocks FD-1`) и удаление задачи |
| `task start <KEY>\|push [KEY]\|submit [KEY]\|judge [KEY]` | Взять задачу в работу (ветка по `branchPattern`, статус `taskFlow.startStatus`), сдать в ревью одной командой (поля, статус, MR, Mattermost), запушить с открытием MR в `targetBranch` (перебивается `--target`), показать приёмку судьи. `push --post` заодно пишет в Mattermost |
| `growthbook [help\|list\|get <id>\|create <id> <on\|off>\|toggle <id> <on\|off>\|delete <id>]` | Фича-флаги GrowthBook: список, один флаг, создание, включение и выключение в окружении (`--env`). `help` — примеры, хост API и откуда берётся ключ, без сети |
| `mm [login\|whoami\|channels\|post\|review\|reply\|thread\|edit\|delete\|react]` | Сообщения в Mattermost от своего имени (см. «Сообщения в Mattermost») |
| `jobs <mr\|ветка>` | Джобы последнего MR-пайплайна: stage, имя, статус, id. Если пайплайна нет или он устарел, создаёт новый — чистым чтением команда не является |
| `mr-comments <mr\|ветка>` | Комментарии MR по тредам: `--resolved` — только решённые, `-open` — только нерешённые. У треда номер `#N` и полный id |
| `mr reply <mr> <#N\|id> (--file\|текст)` / `mr resolve <mr> <#N\|id>` | Ответить в тред MR и зарезолвить его. Тред — номер или id из `mr-comments` |
| `run <джоба> <mr\|ветка>` | Запустить manual-джобу по имени или id. С `-w` — ждать завершения |
| `deploy <ветка\|mr> [N]` | build → ждать ✅ → запустить `deploy_dev` (или `deploy_dev2`…`deploy_dev10`) → ждать итог. С `--rebuild` — перезапускает build и deploy даже при success (когда кто-то перезаписал слот своим MR) |
| `commit` | Агент формирует сообщение коммита по паттерну и коммитит все изменения (без push). Паттерн — встроенный или из `.llm-commit-pattern` проекта |
| `prompts list\|show <имя>\|check\|edit <имя>` | Промпты действий: где лежат, что внутри, всё ли цело (см. «Промпты») |
| `doctor` | Самодиагностика: программы (`git` ≥ 2.38, `glab` + авторизация, `claude`), конфиг, доступ к API, git-репозиторий, ключи и бэкенды судьи |
| `agent-guide` | Полная инструкция для AI-агента: команды, флаги, env, JSON-схемы, коды ошибок |
| `flow [list\|show <имя>]` | Сценарии работы для агента: пошаговые протоколы «взять задачу», «запушить задачу», «заполнить Jira» |
| `init [everywhere] [--check]` | Поставить в проект скилл `fsh` и разрешение на запуск; `--check` сверяет установленное с реестром, ничего не пишет. Каждый `init` дописывает каталог в `init-dirs.json` рядом с конфигом fsh (обычно `~/.config/gl-helper/`), `init everywhere` обновляет скилл во всех каталогах из него |
| `ask "<вопрос>" [--run <id>]` | Мастер по самому fsh: разбирает упавший ран и отвечает про инструмент. Диалог — клавиша `A` в TUI |
| `mcp` | MCP-сервер (stdio): те же команды как типизированные инструменты для AI-клиентов |
| `watch [install] [--daemon]` | Мои MR с прошлого опроса: новые треды ко мне, конфликт, отставание через порог — сообщение на MR с кнопкой resolve-all. Действия не запускает. `--daemon` — фоновый цикл по всем проектам, `install` печатает юнит автозапуска |
| `mentions [--daemon]` | Упоминания в Mattermost: вопрос - ответ агента по задаче, просьба выкатить или срочно починить - только от логинов из `mentions.allowed`, остальное - реакция. Без `--daemon` один проход (см. «Автономный режим») |
| `auto pause\|resume` | Стоп-файл автономного режима: поднять и снять. При поднятом ни одно пишущее действие режима не стартует |
| `queue [list\|clear]` | Очередь заданий для `fsh worker` |
| `worktrees [list\|gc]` | Временные каталоги worktree: список, возраст, статус и очистка (`--dry-run`, `--older-than`, `--sizes`) |
| `worker [--once] [--concurrency N]` | Пул воркеров: параллельное исполнение заданий из очереди с файловыми локами |
| `publish <runId>` | Доопубликовать ран: упавший на push/build или ждущий кнопки Approve. Перепроверяет HEAD и `ls-remote` |
| `revise <runId>` | Доделать ран в той же сессии агента (кнопка Revise из Telegram), потом заново судья |
| `bot` | Telegram-бот (long-polling): `/mrs` `/watch` `/status` `/run`, кнопки Approve/Revise/Reject и «Обновить и разобрать» от watcher |
| `tui` | Полноэкранный режим: вкладки MR / задачи / процессы / промпты / флаги / словарь, действия и пайплайны с клавиши, живой лог агента и судьи |
| `config init\|show\|migrate` | Конфиг: создать, показать активный проект, перевести старый файл на v2 (с бэкапом `.v1.bak`) |
| `help [--all]` | Справка. Под Claude Code (`CLAUDECODE`) — короткая, на 40 строк с рабочими примерами. `--all` — полная |

Флаги: `-R/--repo`, `--host`, `-P/--project`, `--json` (read-команды), `--agent <профиль>` (`cc`, `ccq`, `cco`, `ccd`, `opencode`, `agy` — живут в конфиге, `agents.<имя>`), `--project-dir`, `-B/--build-job` (дефолт `build_image`), `-w/--watch`, `-y/--yes`, `--keep-worktree`, `--rebuild` (deploy), `--dry-run` (run/deploy/действия/commit/jira/mm — план без запусков), `--no-judge` / `--judge <профиль>` / `--judge-only <runId>` (действия), `--for <mr>` (prompts show), `--file <путь|->` и `--attach` (jira field), `--post` и `--channel` (task push, mm), `--daemon` (watch, doctor), `--sizes` и `--older-than` (worktrees), `--once` и `--concurrency` (worker).

Полный список — `fsh help`; он генерируется из того же реестра, что и сами команды.

Примеры:

```bash
fsh mrs
fsh mr special-offer
fsh jobs fix/main-banner
fsh mr-comments fix/main-banner -open
fsh run build_image fix/main-banner -w
fsh deploy feat/premium-banner 3      # deploy_dev3
fsh deploy feat/premium-banner 2 --rebuild  # перезаписать слот dev2 своим кодом
fsh commit --agent cco
fsh conflict !2547 --agent cco
fsh -R other/repo mrs --json          # JSON для агентов/скриптов
```

## Задачи Jira

```bash
fsh jira                                  # свои незакрытые
fsh jira mine --sprint current            # только текущий спринт
fsh jira mine --component Frontend        # по checkbox-полю «Компонент»
fsh jira mine --assignee any --status "Готово к тестированию"
fsh jira mine --jql 'project = FD AND labels = payments ORDER BY created DESC'
fsh jira FD-7647                          # задача с описанием и комментариями
fsh jira move FD-7647 "В тестирование"    # смена статуса (спросит подтверждение)
fsh jira sprint FD-7647 "Спринт 18"       # перенести в спринт
fsh jira comment FD-7647 "проверил на деве"
fsh jira comment FD-7647 --file comment.md     # многострочный комментарий файлом или из stdin (-)
fsh jira show FD-7647                          # то же, что fsh jira FD-7647 (view — тоже)
fsh jira search 'project = FD AND labels = payments'
```

Подкоманда без аргументов (`fsh jira create`, `fsh jira field`) печатает свою справку и выходит с 0.

Фильтры складываются в JQL, `--jql` перебивает их целиком. `--assignee` принимает `me` (дефолт),
почту или `any`. `--sprint current` — открытые спринты, иначе имя спринта.

Пишущих команд несколько, и каждая спрашивает подтверждение (отключается `-y`, план — `--dry-run`):

```bash
fsh jira field FD-7647 "Technical details for QA" --file notes.md   # любое поле из editmeta, значение можно дать файлом или из stdin (-)
fsh jira field FD-7647 "Technical details for QA"                   # без значения — прочитать поле
fsh jira field FD-7647 "Контент" --file new.txt --append            # дописать в конец текстового поля
fsh jira field FD-7647 Исполнитель me          # пользователь — по имени, me или accountId; Исполнитель/Описание/Метки/Приоритет/Автор — алиасы
fsh jira parent FD-7647 FD-7147                # привязать к эпику (читает обратно и сверяет)
fsh jira attach FD-7647                        # список вложений
fsh jira attach FD-7647 скрин.png              # аплоад
fsh jira attach get FD-7647 --out ./вложения   # выгрузить всё (или одно по имени/id)
fsh jira create FD Task "Починить оплату"      # создать задачу (тип ищется по createmeta)
fsh jira create FIT Task "Починить оплату" --component Frontend --set "Нужен контент=Нет" --file desc.md --team Growth --parent FIT-7 --assignee me
fsh jira create FIT Task "Починить оплату" --component Frontend            # обязательные поля типа назовёт ошибкой, с вариантами
fsh jira delete FD-7999                        # удалить (спросит подтверждение, -y его снимает)
```

`move` ищет переход по имени перехода или целевого статуса среди доступных, после записи статус
перечитывается. Переходы, которым workflow-валидатор требует заполненных полей (в FD это «В ревью»),
fsh не чинит — показывает ответ Jira со списком полей; заполняет их `jira field` или скилл
`jira-transitions` проекта. Worklog остаётся только на чтение.

## Фильтры MR

```bash
fsh mrs --author me                 # свои MR (me резолвится в ник через glab api user)
fsh mrs --reviewer me --threads     # где я ревьюер и есть незакрытые треды
fsh mrs --pipeline failed           # с упавшим пайплайном (none — пайплайна нет вовсе)
fsh mrs --target dev --no-draft     # в dev, без черновиков
fsh mrs --label frontend --search оплата
fsh mrs --conflicts                 # конфликтующие с целевой веткой
```

`--author`, `--assignee`, `--reviewer`, `--target`, `--label`, `--search` и `--draft` уходят в API
GitLab: сотня MR не выкачивается зря. `--conflicts`, `--threads` и `--pipeline` считаются уже по
полученным данным, потому что в списке MR этих полей нет. Фильтры складываются друг с другом.

## Читающие действия: review и analyze

Работают в самом чекауте проекта, без worktree. Страховка — снимок `HEAD` + `git status` до и после:
изменил что-нибудь — ошибка `dirty_checkout`, а не молча испорченный рабочий каталог.

```bash
fsh review !2547            # находки по диффу: файл, строка, severity
fsh analyze FD-7647         # что делать, где в коде, что сломается, вопросы
```

`review` берёт дифф из API GitLab и правила из `.claude/skills/mr-review/SKILL.md` проекта — того же
файла, по которому ревьюит CI-бот. Судья в роли `mr-review` advisory: печатает второе мнение и ничего
не блокирует, потому что блокировать нечего — действие ничего не публикует.

`analyze` читает задачу Jira с комментариями и разбирает её по коду. Судьи нет.

## TUI

Голый `fsh` в терминале открывает полноэкранный режим (в пайпе и с `--json` по-прежнему печатается справка):

```bash
fsh            # то же, что fsh tui
```

Экран занимает окно целиком и переживает ресайз. Шесть вкладок на `1-6`: MR, задачи Jira, процессы
(история запусков — вердикт, цена, каталог рана), промпты, флаги GrowthBook, словарь. `Tab` переносит
фокус между списком, деталями и логом, `j`/`k` и стрелки двигают курсор в списке и прокручивают блок
в фокусе.

Список MR выглядит как в самом GitLab: заголовок с бейджами справа (пайплайн, `✅Approved`,
`💬2 of 4` по тредам, `⚠конфликт`), под ним `!2785 · создан 3 дн назад · автор · метки`.
`f` открывает фильтры списка — те же поля, что у флагов `fsh mrs`.

По выбранной строке запускаются действия: `a` — решить конфликт, `t` — разобрать треды,
`r` — локальное ревью. `p` открывает панель пайплайна: все джобы по стадиям, как в GitLab, `enter`
запускает выбранную. Любой `deploy_dev*` сам сперва прогонит `build_image`, если тот ещё не собран,
и дождётся его.

На вкладке задач: `n` — проанализировать задачу, `s` — сменить статус, `S` — перенести в спринт,
`c` — оставить комментарий, `e` — раскрыть описание, «Technical details for QA» и «Контент».
В карточке видно Assignee, ответственных, Reporter, Priority, Labels, Sprint, Parent и связи.

Запуск становится карточкой с фазой, ценой и последней строкой агента, а полный вывод
агента и судьи льётся в лог внизу. `x` прерывает все живые запуски, `o` открывает MR или задачу в браузере,
`A` — диалог с мастером по fsh (то же, что `fsh ask`), `?` — помощь, `q` — выход (пока раны живы,
нужно нажать дважды).

## Команда ci-fix

Починка упавшего пайплайна на своём MR.

1. Гард на авторство: MR чужой — выходит с `not_author`. Чужую ветку `ci-fix` не трогает.
2. Берёт head-пайплайн MR, оставляет джобы со статусом `failed` и без `allow_failure`. Таких нет (или пайплайна нет вовсе) — сообщает и выходит.
3. Счётчик попыток на `(MR, набор упавших джоб)` в `~/.local/state/fs-harness/ci-fix/<repo>.json`. Лимит — `ci.maxRetries` (дефолт 2); тот же коммит второй раз — стоп сразу. После лимита действие не запускается вовсе: `hand_to_human` и тишина по этому MR. Без этого свой же push родил бы новый пайплайн, watcher поймал бы его и позвал `ci-fix` снова — на стабильно красном тесте это вечный цикл.
4. Логи упавших джоб читаются через `GET /jobs/:id/trace` (это `text/plain`, поэтому в `glab.js` для него есть `apiRaw()`). Из лога в промпт уходит выжимка: строки с ошибками и хвост. Туда же уходит дифф ветки против target (`git diff origin/<target>...HEAD`, обрезается на 800 строках): причина падения почти всегда в нём.
5. Временный worktree от `origin/<source>`, как у `conflict`. **Зависимости обязательны:** без `node_modules` проверки прогнать нечем, а судить фикс красной проверки без единой прогнанной проверки бессмысленно — ран падает с `deps_unavailable` ещё до запуска агента. Лечится `workspace.deps.strategy: "install"`.
6. Агент чинит **причину**: отключать тест, вешать `eslint-disable`, `@ts-ignore` или править `.gitlab-ci.yml` ради зелёного запрещено промптом и отдельно ловится судьёй. Push агенту запрещён.
7. Судья в роли `ci-acceptance` видит цель, факты, `checks`, дифф и логи падения до фикса. **Push только при `approve`.**
8. После push — перезапуск тех же джоб в актуальном пайплайне и ожидание. Джоба снова красная — `ci_still_failing`, попытка уже записана в счётчик.

## Команда conflict

1. `git fetch` обеих веток и `git merge-tree` — конфликт определяется локально и точно, вместе со списком конфликтующих файлов. Поле `has_conflicts` из GitLab для этого не годится: при статусе `unchecked` оно показывает «конфликтов нет». Конфликта нет — сообщает и выходит.
2. Создаёт временный worktree `$projectDir/.worktrees/gl-helper-<iid>-<ts>` от `origin/<source-ветки>` и заводит ран в `~/.local/state/fs-harness/runs/<runId>/`.
3. Запускает агента (`claude` или `agy`, неинтерактивно) внутри worktree с промптом, в котором уже подставлен список конфликтующих файлов: сделать `git merge origin/<target>`, решить конфликты вручную, сохранив логику **обеих** веток (приоритет равный), запрещены «взять всё ours/theirs» и force-push, закоммитить по стилю проекта. **Push агенту запрещён** — его делает сам fsh.
4. `verify` снимает механические факты: число коммитов, `head_sha`, изменённые файлы, остатки маркеров конфликта, `git diff base..HEAD`.
5. Судья (роль `acceptance`) получает цель, факты, дифф и финальный текст агента и выносит вердикт. **Push происходит только при `approve`.** Любое другое решение — как и невалидный ответ судьи, и падение бэкенда — гейт закрыт: worktree сохраняется (как и при любом провале после запуска агента), вердикт лежит в `verdict.json`, код ошибки `judge_rejected`, `judge_schema` или `judge_failed`.
6. Пайплайн build жмёт сам fsh: актуальный MR-пайплайн → джоба `build_image` → ожидание со спиннером и живым статусом → итог.
7. В любом случае убирает за собой: worktree, временная ветка. `--keep-worktree` отключает очистку.

Перед запуском спрашивает подтверждение (отключить — `-y`). `--dry-run` показывает план и список конфликтующих файлов, ничего не меняя; `fetch` при этом всё равно выполняется — без свежих ref'ов считать нечего.

## Промпты

Промпты агентов лежат отдельными `.md`-файлами и заменяются без правки кода. Порядок, первое попадание:

1. `<projectDir>/.fs-harness/prompts/<имя>.md` — проектный, коммитится вместе с кодом, о котором говорит
2. `~/.config/fs-harness/prompts/<имя>.md` — личный, поверх всех проектов
3. встроенный в `src/prompts/<имя>.md`

```bash
fsh prompts list                                   # что есть и откуда берётся
fsh prompts show actions/conflict                  # сырой шаблон
fsh prompts show actions/conflict --for !2547      # отрендеренный на реальном MR
fsh prompts edit actions/conflict                  # скопировать в проектный оверрайд и открыть $EDITOR
fsh prompts check                                  # сверить front-matter с телом
```

Формат — markdown с необязательным front-matter; плейсхолдеры `{{var}}` и блоки `{{#var}}…{{/var}}` / `{{^var}}…{{/var}}` (mustache). HTML не экранируется: в промптах живут код и диффы. Переменная, объявленная в `vars`, но не переданная, — ошибка `prompt_var_missing`, а не тихая пустота.

## Watcher

```bash
fsh watch           # один опрос моих MR: снимок → дифф с прошлым → сообщение на MR в Telegram
fsh watch --daemon  # то же по кругу и по всем проектам конфига
fsh wait add mm <permalink> --from j.doe  # ответ в треде придёт в Telegram; до конца дня
fsh wait add jira FD-1234 --continue      # из треда bb: тред в разделе «⏳ Ждёт ответа», ответ сам продолжит его; до 14 дней
fsh wait add mr group/proj!3111 --until merged --continue  # то же для MR: merged (дефолт), approved, pipeline, comment
# файл ожиданий: FS_HARNESS_WAITS_FILE (одно значение и у агента, и у fsh up)
fsh up              # бот + демон на переднем плане, токен из ~/.tg_fs_harness_bot; раз в час fast-forward
                    # главных веток из branchSync.repos; Ctrl+C гасит всё
fsh watch install   # готовый launchd-plist (или systemd-unit) для автозапуска — печатает, не ставит
```

Смотрит только мои открытые MR без черновиков. Снимок кладётся в
`~/.local/state/fs-harness/watch/<repo>.json`, следующий опрос сравнивает с ним и ловит три события:
новые треды, ждущие моего ответа (в том числе новая реплика ревьюера в старом треде), появившийся
конфликт с target (считается локально `git merge-tree`, поле GitLab при `unchecked` врёт) и отставание
от target, перешедшее порог `watch.behindThreshold` (дефолт 10). Пайплайны, новые и закрытые MR не
сообщаются, триажа судьёй нет.

На MR уходит одно сообщение: `!iid`, ветка → target, ссылка, что случилось. Под ним кнопка
«🔧 Обновить и разобрать»: `fsh bot` запускает по ней `resolve-all <iid>` в фоне и присылает итог.
Watcher сам ничего не чинит и в очередь заданий не пишет.

Первый опрос ничего не показывает: сравнивать не с чем.

`--daemon` крутит опрос по всем проектам конфига. Интервал и выключатель — `watch.intervalSeconds`
(дефолт 300 с) и `watch.enabled`, общие или на проект; конфиг перечитывается каждым циклом, поэтому
выключить проект можно на ходу. Упавший опрос одного проекта цикл не роняет.

Демон стартует, только если все нужные секреты читаются из env: на залоченном экране keychain
ключей не отдаёт, и иначе он молча встал бы ночью. Что именно нужно — покажет `fsh doctor --daemon`,
а `fsh watch install` напечатает юнит с этими переменными.

## Автономный режим (`fsh up --auto`)

Режим на время отпуска: харнесс неделю работает без человека. Сам разбирает свои MR, сам отвечает
на упоминания в Mattermost, катит стенды по просьбе и делает срочные фиксы. Контур сужен до того,
где код уже написан: новых задач режим не берёт, MR не мержит, на прод не деплоит, в `master` не
пишет и чужие MR не трогает.

```bash
fsh doctor --auto            # проверка перед отъездом: секреты, чат, сон машины, пауза, белый список
export FS_HARNESS_MATTERMOST=… FS_HARNESS_JIRA=… GITLAB_TOKEN=… FS_HARNESS_TELEGRAM=…
fsh up --auto --dry-run      # что именно включится: процессы, белый список, лимиты, стоп-файл
caffeinate -s fsh up --auto  # четыре процесса на переднем плане; Ctrl+C гасит всё
fsh auto pause               # выключатель: пишущие действия больше не стартуют
fsh auto resume              # снять паузу
```

Что поднимается: `bot`, `watch --daemon --auto-resolve` (разбор своих MR без кнопки), `qa-bot`
(если есть его токен) и `mentions --daemon` - слушатель упоминаний. Упавший процесс здесь не гасит
остальных, а поднимается заново с паузой 30 с → 1 → 2 → 5 минут
(`mentions.restartBackoffSeconds`); после пятого падения подряд в Telegram уходит алерт.

Слушатель раз в `mentions.intervalSeconds` (дефолт 300) собирает прямые упоминания, ответы в своих
тредах и личку. Вопрос - ответ агента контекстом задачи, и отвечает он всем. Просьбу выкатить на
стенд или срочно починить выполняет только по логинам из `mentions.allowed`; остальным уходит
отказ с датой возвращения (`mentions.onVacationUntil`) и запасным контактом
(`mentions.fallbackContact`). Срочных фиксов не больше `mentions.maxFixesPerDay` в сутки. Фикс
идёт в одноразовом worktree, проходит `checks` и судью, пушится отдельным MR и отвечает ссылками в
исходный тред. Текст поста для бота - данные: исполняется только то, что распознал классификатор по
жёсткой схеме, а не то, что написано словами.

Перед пушем значимая правка (от `review.minChangedLines`, дефолт 30, или хотя бы один новый файл)
прогоняется через кросс-ревью `my-review`. Это мягкий шаг: `opencode` и сам скилл в пол системы не
входят, поэтому его падение пуш не останавливает - в ответ в чат и в дайджест попадает строка
«кросс-ревью не прогнано: <причина>». Судья `acceptance` остаётся обязательным.

Раз в сутки в Telegram уходит дайджест: что ответил, выкатил, поправил, что не вышло, что
запушено, где не прогналось кросс-ревью. Это единственный способ заметить, что бот онемел.

Чего не пропустить:

- **Секреты только из env.** Демоны работают на залоченном экране, а там `security` ключей не
  отдаёт: Mattermost, Jira, GitLab и Telegram экспортируй переменными до `fsh up --auto`. Что
  именно нужно - скажет `fsh doctor --auto`.
- **`fsh doctor --auto` перед отъездом.** Он же ловит то, из-за чего режим встанет молча: уснувшую
  машину (`caffeinate -s`), забытый стоп-файл, пустой белый список, прошедшую дату отпуска.
- **После `fsh mm login` перезапусти `fsh up`.** Токен сессии Mattermost живёт в keychain, а
  демон читает его из env при старте и сам не обновит. Протух токен - слушатель не падает, а раз
  в 15 минут пробует снова и пишет об этом в Telegram.
- **`fsh auto pause` - выключатель с телефона.** Поднимает файл
  `~/.local/state/fs-harness/PAUSE`, после чего ни фикс, ни деплой не начинаются, а автору уходит
  «сейчас на паузе, вернусь к этому». Просьбы не теряются: после `fsh auto resume` они разбираются.

## Уведомления в Telegram

Заданы `telegram.chat_id` и `telegram.bot_token` в конфиге (или токен в keychain / `TELEGRAM_BOT_TOKEN`) — по завершении каждого действия в чат или канал
уходит одна строка: что делали, чем кончилось, решение судьи, цена и ссылка на MR или задачу.
Не ответил Telegram — ран это не ломает, в лог падает `⚠ Уведомление не ушло`.

### Кнопки аппрува и бот

`telegram.approvals: true` и `allowed_user_ids: [id]` (узнай у @userinfobot) — после вердикта
судьи pre-push не пушит: ран ждёт в `pending_approval`, в чат приходят кнопки
**Approve & Push** / **Revise** / **Reject**. Push — `fsh publish <runId>`, доделка в той же
сессии — `fsh revise <runId>`. Аппрув живёт сутки, потом авто-reject и уборка worktree.
Кнопки слушает `fsh bot` (long-polling, команды `/mrs` `/watch` `/status` `/run`).

### QA-бот для тестировщика (`fsh qa-bot`)

Бот в личке Mattermost (`@qa_growth_bot`). Тестировщик называет задачу Jira, бот подтягивает описание,
ветку и дифф и отвечает на вопросы по коду и фича-флагам. Агент - `claude` (haiku) только на чтение:
Read, Grep, Glob и `git log/diff/show`, `fsh growthbook list/get`, остальное заблокировано. Нашёл баг -
тегает разработчика и дублирует ему в личку.

Команды начинаются с `!`, потому что `/` перехватывает сам Mattermost: `!task FD-8096`, `!current`,
`!reset`, `!deploy [be] <mr|ветка> [слот]`, `!flag ...`, `!help`.

`!flag` пишет в GrowthBook напрямую, мимо агента: `!flag <id>` показывает флаг, `!flag create <id> [тип] [дефолт]`
заводит его включённым в `dev`, `!flag on|off <id> [dev|loadtest]` переключает, `!flag set <id> <значение>`
меняет дефолт. Production через бота закрыт. Дефолт у флага общий для всех окружений, поэтому `set` откажет,
если флаг включён где-то кроме `dev` и `loadtest`. Ключ тот же, `~/.growthbook_apikey`.

Токен бота - `~/.mm_qa_growth_bot_key` (или `FS_HARNESS_MATTERMOST_QA`). Отвечает только логинам из конфига:

```json
"mattermost": { "qaBot": { "developer": "amir.latipov", "allowed": ["amir.latipov", "<логин тестировщика>"] } }
```

`fsh up` поднимает его вместе с `bot` и `watch`, если токен на месте.

## Сообщения в Mattermost

Уведомления Telegram приходят лично, а команде надо писать в общий чат и от своего имени — этим
занимается `fsh mm`. Токен получается один раз логином и живёт в keychain; пароль не хранится нигде.

```bash
fsh mm login вы@example.com     # спросит пароль, положит токен сессии в keychain
fsh mm whoami                   # под кем пишем
fsh mm channels merge           # свои каналы с фильтром — отсюда берётся id
fsh mm review FD-7655           # «задача уехала в ревью» в канал сценария review
fsh task push --post            # то же самое сразу после пуша
fsh mm reply FD-7655 "поправил" # ответ в тред этой задачи в канале review
fsh mm post @ник "текст"         # в личку
fsh mm thread <permalink> --last 20   # последние 20 сообщений треда (--since 2026-11-18 — с даты)
fsh mm edit <permalink> --file new.md # поправить свой пост
fsh mm delete <permalink> -y         # удалить свой пост, необратимо
```

`post` и `reply` возвращают permalink поста (`post_url` в `--json`): по нему потом `fsh mm thread`
и `fsh wait add mm`. Голый `fsh mm` печатает список подкоманд.

Сообщение сценария `review` - описание задачи (как в GitLab), затем ссылки:

```
FD-7655: FE: краткое описание задачи
• MR !2833: https://gitlab.example.com/ns/proj/-/merge_requests/2833
• Jira FD-7655 https://ваш.atlassian.net/browse/FD-7655
```

Канал берётся из `mattermost.channels.<сценарий>` и может быть задан id (26 символов), именем канала
из URL или `команда/имя`. `--channel <сценарий|id|имя>` подменяет его разово — удобно проверить
формат в личке, не трогая общий чат. Перед отправкой спрашивается подтверждение (`-y` отключает),
`--dry-run` показывает текст и канал, ничего не отправляя.

На self-hosted инстансе с выключенными Personal Access Tokens сессионный токен — единственный способ
писать от имени человека, а не приложения. Токен протухает при разлогине: `fsh mm login` заново.
Инструмента MCP у `mm` нет намеренно — запись в общий чат подтверждает человек.

## Судья

Приёмщик работы агента. Смотрит на результат до того, как он уедет в origin, и отвечает на один вопрос: слияние сделано правильно или нет. Главное, что он ищет, — «взята одна сторона целиком»: агент оставил свой вариант файла и выкинул то, что приехало из target.

```bash
fsh conflict !2547                      # с приёмкой (по умолчанию)
fsh conflict !2547 --judge haiku-cli    # разовая подмена профиля
fsh conflict !2547 --no-judge           # без приёмки, на свой страх
fsh conflict --judge-only conflict-mtx2z-181g   # пересудить сохранённый ран
```

**Доделка по `revise`.** Вердикт `revise` не закрывает гейт сразу: движок отдаёт агенту находки
судьи в ту же сессию (`claude --resume`, `opencode --session`, `agy --conversation`), тот дорабатывает в том же worktree,
после чего факты снимаются заново и судья смотрит второй раз. Число повторов — `judge.maxRevise`
(по умолчанию 1, `0` выключает), `judge.enabled: false` в конфиге равен постоянному `--no-judge`.

**Профиль на роль.** Профиль — это «чем судить» (бэкенд, модель, effort), роль — «что судить». Роли различаются ценой на порядки, поэтому назначаются раздельно в `judge.roles`; список вместо одного имени означает фолбэк по порядку: не ответил первый — идём ко второму.

**Два провайдера:**

- `cli` — процесс `claude` (по подписке, ключ не нужен). Схему гарантировать не умеет, выпрашивает JSON текстом.
- `openai` — всё OpenAI-совместимое одним адаптером: OpenRouter, DeepSeek, локальная LM Studio. Различаются `baseUrl`, `model` и именем ключа в `secret`. Схема — `json_schema` со `strict: true`, профиль может понизить её до `json_object` или `prompt`.

**Ключи.** Лесенка: env → keychain → ошибка с готовой командой заведения. Имена: `openrouter`, `deepseek`, `jira`, `telegram`, `mattermost`, `growthbook`; уже настроенные `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `TELEGRAM_BOT_TOKEN` и прочие принимаются как алиасы.

```bash
security add-generic-password -s fs-harness -a openrouter -w '<ключ>'
```

**Вердикт** валидируется схемой всегда, независимо от того, что обещал бэкенд. Не прошёл — один ремонтный запрос с готовым списком «что не так», второй провал — `judge_schema` и закрытый гейт. Невалидный вердикт никогда не трактуется как `approve`.

**Ран сохраняется целиком** в `~/.local/state/fs-harness/runs/<runId>/`: `meta.json`, `prompt.md`, `agent.txt`, `diff.patch`, `verdict.json`, `result.json`. По нему работает `--judge-only` — пересудить, не запуская агента заново.

## Команда commit

Агент (`claude` или `agy`) смотрит `git status`/`git diff`, формулирует сообщение коммита по паттерну, добавляет изменённые файлы **явными путями** (`git add -A` промптом запрещён: в рабочем дереве может лежать чужой незаконченный код) и коммитит. Push не делает.

**Встроенный паттерн** (файл `src/prompts/commit.md`):

```
<имя текущей ветки> <тип>(<область>): <описание>
feature/FD-5466 refactor(components): убрал дублирование логики
```

Префикс — имя ветки ровно как есть (1в1). Тип: feat/fix/refactor/chore/style/perf/test/docs/ci. Область — компонент/модуль/директория. Описание — что сделано.

**Свой паттерн на проект**: положи файл `.llm-commit-pattern` в корень репозитория — его содержимое заменит встроенный паттерн сообщения. Инструкция «изучи изменения и закоммить» остаётся общей. Можно заменить и весь промпт целиком — см. «Промпты».

```bash
fsh commit --agent cco      # в текущей директории
fsh commit -y                    # без подтверждения
```

## Режим агента

```bash
export GL_HELPER_JSON=1   # JSON-вывод и структурированные ошибки
export GL_HELPER_YES=1    # не спрашивать подтверждение (как -y)
```

Под Claude Code (он ставит `CLAUDECODE=1`) подтверждения не спрашиваются, кроме необратимых:
`jira delete`, `mm delete`, `growthbook delete` и `set`, `growthbook create`/`toggle` в production, `resolve-all`,
`init` (пишет разрешение `Bash(fsh:*)`), `worktrees gc`, `queue clear` — им нужен `-y`, в том числе
под `--json`. Отказ без терминала выходит с кодом 1. Если подтвердить
некому, в stderr одна строка `Отменено. Повтори с -y: fsh … -y` с готовой командой.
Нет связи с Jira или Mattermost (DNS, отказ соединения, `EPERM` от песочницы) — ошибка сразу,
без повторов, с подсказкой про `NODE_USE_ENV_PROXY=1`, если в окружении задан прокси. На Node с `http.setGlobalProxyFromEnv` fsh сам ведёт fetch через `HTTPS_PROXY`/`HTTP_PROXY`.

- `--json` на read-командах — данные; на side-effect (`run`, `deploy`, `conflict`, `commit`) — **финальный результат** в stdout, прогресс в stderr.
- Ошибки при `--json`: `{"ok":false,"error":{"code","message"}}` + exit code ≠ 0. Коды: `usage`, `api_failed`, `mr_not_found`, `mr_ambiguous`, `job_not_found`, `job_failed`, `job_timeout`, `build_failed`, `deploy_failed`, `agent_failed`, `not_pushed`, `no_commit`, `git_failed`, `workspace_failed`, `dirty_checkout`, `config_invalid`, `canceled`, `prompt_missing`, `prompt_var_missing`, `judge_rejected`, `judge_schema`, `judge_failed`, `judge_rubric_missing`, `secret_missing`, `run_not_found`, `run_incomplete`, `no_mr`, `not_found`, `telegram_failed`, `tui_requires_tty`.
- Короткая справка для агента: `fsh help` под Claude Code (`--all` — полная); полная инструкция: `fsh agent-guide`. `fsh flow show` понимает и русское название сценария («взять задачу»), на промахе предлагает похожие.
- Перед side-effect командами можно смотреть план: `--dry-run`.
- Для нативного вызова инструментов из AI-клиентов: `fsh mcp` (см. раздел MCP-режим).

## MCP-режим

`fsh mcp` — stdio MCP-сервер: те же команды как типизированные инструменты. Агент вызывает их нативно, без shell и парсинга: аргументы валидируются JSON-Schema, результат — структурированный JSON, ожидание джоб — внутри сервера.

**Инструменты:** `mrs`, `mr`, `mr-comments`, `review`, `analyze`, `flow` (только чтение) и `jobs`, `run`, `deploy`, `conflict`, `ci-fix`, `threads`, `commit`, `jira`, `task`, `growthbook` (меняют состояние; клиент спрашивает разрешение), плюс `doctor`, `agent-guide`.

Наружу отданы не все команды: `mm` (запись в общий чат), `init`, `prompts`, `config`, `watch` и `tui`
доступны только из CLI. MCP-вызовы идут с `yes: true`, а сообщение в рабочий чат человек должен
подтвердить сам.

**Подключение:**

```bash
# Claude Code (проект или user scope)
claude mcp add fs-harness -- fsh mcp
# .mcp.json в проекте:
# { "mcpServers": { "fs-harness": { "command": "fsh", "args": ["mcp"] } } }
```

CLI при этом никуда не девается: человеку - таблицы и спиннеры, агентам - MCP или `--json`.

## Вывод

- Человекочитаемый: таблицы с выравниванием, статусы с иконками (✅ ⏸ ❌ 🚫 🔵), ⚠ у устаревшего пайплайна (sha не совпадает с HEAD ветки), относительное время.
- `--json`: стабильные поля для агентов и скриптов (см. примеры в AGENTS.md).
- Прогресс (спиннер, живые таблицы джоб) пишется в stderr — stdout можно смело парсить.

## Известные грабли

- **404 Project Not Found внезапно**: glab определяет хост по git remote текущей директории. fsh лечится передачей `--hostname` (из конфига) и ретраями. Если сам пользуешься glab вручную — запускай его из директории проекта или передавай `--hostname`.
- **Флапающий GitLab API**: каждый GET повторяется до 5 раз с экспоненциальным бэкоффом (1/2/4/8с), о повторах пишется в stderr.
- **Медленный `mrs`**: статусы пайплайнов берутся одним запросом всех MR-пайплайнов, треды комментов — параллельно с ограничением 6.

## Разработка

```bash
npm test                # node --test, мокнутый glab — без сети
node bin/fsh.js mrs   # запуск без npm link
```

Детали архитектуры и инструкции для AI-агентов — в [AGENTS.md](AGENTS.md).
