# fsh up --auto: план закрытия 22 пробелов

Спека: [2026-12-22-fsh-up-auto-gaps-design.md](../specs/2026-12-22-fsh-up-auto-gaps-design.md), номера - оттуда.
Каждый шаг - отдельный коммит с тестами в ветке `feat/auto-gaps`.

| Шаг | Находки | Проверка |
| --- | --- | --- |
| Лимит подписки | 1 | `test/limits.test.js` на текстах из журнала |
| Очередь на диске, застрявшие MR | 2, 4 | `test/auto-queue.test.js` |
| Мерж без агента | 3 | `test/mechanical-merge.test.js` |
| Старые треды, осечка классификатора, архивный тред bb | 6, 9 | `test/auto-chat.test.js` |
| Вопрос владельцу | 14 | `test/asks.test.js` |
| Ревью чужого MR, задача из чата, источники | 10, 12, 13 | `test/auto-requests.test.js` |
| Красный CI, напоминания | 11, 19 | `test/auto-mr.test.js` |
| Эпики и мерж | 20, 21 | `test/epics.test.js` |
| Jira | 22 | `test/auto-jira.test.js` |
| Правила и проверки владельца | 17 | `test/gates.test.js` |
| Новые задачи, срочная правка | 15, 16 | `test/auto-task.test.js`, `test/implement-gates.test.js` |
| Стенды и снимки | 18 | `test/auto-deploy.test.js` |
| Автозапуск, статус, дайджест | 7, 8 | `test/up-status.test.js`, `test/auto-digest.test.js` |
| Проверки бэкенда | 5 | `test/workspace.test.js`, `test/doctor-auto.test.js` |

## Выкатка

1. Остановить `fsh up --auto`, обновить рабочий чекаут, `npm ci`, `fsh doctor --auto`.
2. Настроить по желанию: `auto.tasks`, `auto.issue`, `stand`, `checks` бэкенда, `fsh epic add`.
3. Запустить `fsh up --auto`. В первый круг в очередь встанут все MR с неразобранной работой.
4. Через час `fsh up status`, через сутки - дайджест.
