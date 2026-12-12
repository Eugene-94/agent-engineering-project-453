# Агент разбора инцидентов

[![hexlet-check](https://github.com/Eugene-94/agent-engineering-project-453/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/Eugene-94/agent-engineering-project-453/actions)

Соберите workflow с агентом на OpenAI Agents SDK. Получайте ошибки приложения, расследуйте причины и открывайте проверенные PR. Выбирайте Python или TypeScript.

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering


## Стек

- Node.js 26, TypeScript (запуск `.ts` напрямую через Node, без сборки)
- [OpenAI Agents SDK](https://github.com/openai/openai-agents-js) (`@openai/agents`), `zod`
- Vitest, oxlint, `tsc --noEmit`
- Docker; в образе также есть `git` и `pnpm` для работы с приложением [incident-lab](https://github.com/hexlet-components/incident-lab)

## Установка

```bash
git clone https://github.com/Eugene-94/agent-engineering-project-453.git
cd agent-engineering-project-453
make setup
cp env.example .env   # заполните ключи
```

Переменные окружения (`.env` подхватывается командой `make start` автоматически):

| Переменная | Назначение |
| --- | --- |
| `MODEL_API_KEY` | Ключ модели (Chat Completions–совместимый провайдер) |
| `GITHUB_TOKEN` | Fine-grained token на свой репозиторий incident-lab. Используется только кодом публикации |
| `HOST`, `PORT` | Адрес HTTP-сервера, по умолчанию `0.0.0.0:8080` |

## Использование

```bash
make start    # HTTP-сервер: GET /health, POST /check
make test     # тесты (Vitest)
make lint     # проверка типов и oxlint
make run INPUT=var/run-input.json   # один проход workflow, см. ниже
```

Проверка сервера:

```bash
curl localhost:8080/health
curl -X POST localhost:8080/check -d '{"operation":"ingest","events":""}'
```

### Docker

```bash
docker build -t incident-agent .
docker run --rm -p 8080:8080 --env-file .env incident-agent
```

## Запуск workflow (phase=investigate)

Один проход: рабочая копия приложения → расследование моделью → issue в GitHub → файл состояния.

```bash
cp examples/run-input.json var/run-input.json   # var/ не попадает в git
# заполните var/run-input.json (см. ниже)
make run INPUT=var/run-input.json
```

Файл содержит то же, что поле `input` у `POST /check run`. Секреты в файл не кладутся:
`MODEL_API_KEY` и `GITHUB_TOKEN` берутся из `.env`.

| Поле | Что указать |
| --- | --- |
| `repository` | `{ "url": "../incident-lab", "ref": "<SHA>" }`, SHA: `git -C ../incident-lab rev-parse HEAD`. Должен совпадать с `event.release` |
| `event` | одно событие Sentry, например строка из `examples/events.jsonl` |
| `model` | `{ "provider": "openai", "id": "deepseek-chat" }` (по умолчанию `baseUrl` DeepSeek) или `{ "provider": "scripted", "replies": [...] }` |
| `github` | необязательно: `{ "repository": "OWNER/incident-lab", "apiBase": "<адрес подставного GitHub>" }`. Без `apiBase` — настоящий GitHub с `GITHUB_TOKEN` |
| `phase` | `investigate` |
| `statePath` | необязательно, например `var/incident-state.json` |
| `dryRun` | необязательно: `true` — расследовать без записи в GitHub и в состояние |

Результат печатается в stdout в формате `Run` и сохраняется журналом в `logs/<время>-<ключ>.json`: итоговый `stop` и `investigation.trace`, то есть фактически выполненные вызовы инструментов с аргументами и ответами. Поле `stop`:

- `ISSUE_OPENED` — отчёт принят, issue создан (или найден прежний для этого инцидента);
- `INVESTIGATED` — отчёт принят, `github` не задан;
- `DRY_RUN` — отчёт принят, запись пропущена;
- `TURN_BUDGET`, `TOOL_BUDGET`, `MODEL_BUDGET`, `TIME_BUDGET`, `EMPTY_MODEL_REPLY`, `MODEL_ERROR` — отчёт не получен, причины отказов в `investigation.validationErrors`;
- `GITHUB_TARGET_DENIED`, `SOURCE_REF_MISMATCH`, `STATE_INPUT_MISMATCH`, `NO_IN_APP_FRAME` — проход остановлен до расследования.

Повторный запуск того же инцидента не создаёт второй issue: ключ инцидента хранится в теле issue, и перед созданием агент ищет прежний.

### Подставной GitHub для локальной проверки

```bash
npx @hexlet/agent-engineering-incident-agent-server start --repo ../incident-lab
```

Адрес из вывода укажите в `github.apiBase`. Токен на подставной GitHub не отправляется.
Созданные issue: `curl <адрес>/__control/state`.

### Запись прохода

<!-- TODO: ссылка на asciinema живого прогона (asciinema rec var/run.cast -c "make run INPUT=var/run-input.json") -->

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
