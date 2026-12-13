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
| `APP_PNPM_STORE` | Хранилище pnpm с пакетами incident-lab. В образе `/opt/incident-pnpm-store`, без переменной `var/pnpm-store` |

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

## Зависимости приложения без сети

Командам в рабочей копии (`make test`, `make lint`, `node src/server.ts`) нужны пакеты incident-lab, а сети у проверки нет. Поэтому пакеты скачиваются заранее в хранилище pnpm, а в рабочую копию ставятся только из него (`src/app/setup.ts`):

```bash
pnpm install --frozen-lockfile --ignore-scripts --prefer-offline --trust-lockfile --store-dir $APP_PNPM_STORE
```

| Флаг | Зачем |
| --- | --- |
| `--frozen-lockfile` | ставится ровно `pnpm-lock.yaml`, lockfile не переписывается |
| `--ignore-scripts` | postinstall пакетов не выполняются: это чужой код и походы в сеть |
| `--prefer-offline` | пакеты берутся из хранилища, в сеть только за недостающими |
| `--trust-lockfile` | без сверки lockfile с политиками поставки: она ходит в реестр и без сети висит до таймаута. Тот же lockfile сверяется при сборке образа |

Где хранилище заполняется:

- **Образ.** `Dockerfile` копирует `app-deps/package.json` и `app-deps/pnpm-lock.yaml` и выполняет `pnpm install` на сборке, пока сеть есть. `app-deps/` — копия файлов из incident-lab, Docker не видит соседний каталог. После обновления шаблона выполните `make app-deps` и пересоберите образ. Тест `app-deps совпадает с incident-lab` напомнит, если копия устарела.
- **Своя машина.** `make app-store` один раз заполняет `var/pnpm-store` (нужна сеть, около 225 МБ). Если сеть есть, недостающее докачается и при обычном запуске.

Ловушка с версией pnpm: в incident-lab указан `packageManager: pnpm@12.11.2`, и pnpm другой версии пытается скачать нужную. В окружении команд приложения переключение выключено (`pnpm_config_manage_package_manager_versions=false`). В образе установлена ровно 12.11.2.

Провал установки (нет lockfile, lockfile не совпадает с `package.json`, пакета нет в хранилище, таймаут 3 минуты) останавливает проход с `APPLICATION_SETUP_FAILED`, а хвост вывода pnpm попадает в `detail`.

Проверка на настоящем приложении (медленно, поэтому по запросу):

```bash
make app-store
INCIDENT_LAB=../incident-lab make test
```

Проверка образа без сети:

```bash
docker build -t incident-agent .
docker run --rm --network none -v "$PWD/../incident-lab":/lab:ro incident-agent sh -c \
  'cp -r /lab /tmp/c && rm -rf /tmp/c/node_modules && cd /tmp/c \
   && pnpm install --frozen-lockfile --ignore-scripts --prefer-offline --trust-lockfile --store-dir $APP_PNPM_STORE \
   && make test && make lint'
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
- `NEEDS_CONTEXT` — отчёт принят с `decision=needs_context`: по доступному коду причину не установить. Issue создаётся с пометкой «Нужен контекст» и вопросами из отчёта (при `dryRun` без записи), исправление не начинается;
- `TURN_BUDGET`, `TOOL_BUDGET`, `MODEL_BUDGET`, `TIME_BUDGET`, `EMPTY_MODEL_REPLY`, `MODEL_ERROR` — отчёт не получен, причины отказов в `investigation.validationErrors`;
- `GITHUB_TARGET_DENIED`, `SOURCE_REF_MISMATCH`, `STATE_INPUT_MISMATCH`, `NO_IN_APP_FRAME` — проход остановлен до расследования.

Повторный запуск того же инцидента не создаёт второй issue: ключ инцидента хранится в теле issue, и перед созданием агент ищет прежний.

### Состояние инцидента (`statePath`)

Один инцидент может пройти через несколько запусков. Файл `statePath` хранит его идентичность и внешние ссылки. Пример:

```json
{
  "repository": "url:../incident-lab",
  "incidentKey": "1c5762812086…",
  "release": "e70da0eb…",
  "stage": "issue_opened",
  "lastStop": "ISSUE_OPENED",
  "decision": "repair",
  "baseSha": "e70da0eb…",
  "updatedAt": "2026-12-12T17:38:25.582Z",
  "publication": { "issueUrl": "https://github.com/OWNER/incident-lab/issues/1", "issueNumber": 1, "repository": "OWNER/incident-lab" }
}
```

- `stage` — достигнутая веха: `started` → `investigated` → `issue_opened`. Неудачный повтор стадию не откатывает и ссылку не теряет, его исход виден в `lastStop`.
- Файл пишется через временный файл и `rename`. В нём нет токенов, ответов API и окружения; из `repository.url` убираются логин и пароль.
- Другой репозиторий приложения, ключ, `release` или issue, опубликованный в другом репозитории GitHub, дают `STATE_INPUT_MISMATCH`: чужое состояние не используется.
- Файл хранит ссылки, но источником правды остаётся GitHub: перед записью агент ищет issue по ключу. Если ответ на создание потерян (запись прошла, пришёл 502), агент сразу проверяет GitHub, а повторный запуск находит issue и восстанавливает ссылку в файле.
- `dryRun` выполняет расследование и возвращает отчёт (CLI сохраняет его в `logs/`), но не обращается к GitHub и не трогает файл состояния.

### Ручная проверка повторов с подставным GitHub

Подставной GitHub хранит данные в памяти: между запусками перезапускается **агент**, а не он.

```bash
# 1. Подставной GitHub (адрес из вывода → github.apiBase во входе, statePath: var/incident-state.json)
npx @hexlet/agent-engineering-incident-agent-server start --repo ../incident-lab

# 2. Два запуска подряд, затем тот же вход через перезапущенный сервер агента
make run INPUT=var/run-input.json
make run INPUT=var/run-input.json
make start   # в другом терминале
curl -X POST localhost:8080/check -d "{\"operation\":\"run\",\"input\":$(cat var/run-input.json)}"
curl <адрес>/__control/state          # issues: ровно один

# 3. Потеря ответа: перезапустите подставной GitHub (чистое состояние), удалите файл состояния, затем
curl -X POST <адрес>/__control/faults -d '{"method":"POST","path":"/issues","times":1}'
make run INPUT=var/run-input.json     # ISSUE_OPENED, ссылка в файле состояния
curl <адрес>/__control/state          # calls: GET, POST (502), GET; issues: один

# 4. dryRun: "dryRun": true во входе → DRY_RUN, calls не прибавились, файл состояния не изменился
```

Порядок проверен на подставном сервере курса 12.12.2026 со скриптовой моделью: три запуска (два через CLI, один через перезапущенный сервер) дали один issue; при потере ответа журнал вызовов `GET /issues`, `POST /issues` (502), `GET /issues`, ссылка восстановлена; `dryRun` не сделал ни одного запроса.

### Подставной GitHub для локальной проверки

```bash
npx @hexlet/agent-engineering-incident-agent-server start --repo ../incident-lab
```

Адрес из вывода укажите в `github.apiBase`. Токен на подставной GitHub не отправляется.
Созданные issue: `curl <адрес>/__control/state`.

### Запись прохода

<!-- TODO: ссылка на asciinema живого прогона (asciinema rec var/run.cast -c "make run INPUT=var/run-input.json") -->

## Инструменты расследования и права

На этапе расследования модели доступны только инструменты чтения, на этапе исправления добавляются запись и проверки. Права задаёт код, а не модель:
текст события и комментарии в исходниках — недоверенные данные, и просьба в них прочитать другой файл ничего не разрешает.

| Инструмент | Аргументы | Результат | Свидетельство |
| --- | --- | --- | --- |
| `read_event` | — | выбранное событие | `event:EVENT_ID` |
| `list_files` | — | отсортированный список путей, которые можно прочитать | нет |
| `read_file` | `path`, `from`, `to` | `{ path, from, lines }`, границы включительно, нумерация с 1, без `from`/`to` — строки 1–80 | `source:ПУТЬ:FROM-TO:ХЕШ` (хеш содержимого строк) |
| `write_file` (только исправление) | `path`, `content` | `{ written: путь }`; файл заменяется целиком, недостающие каталоги создаются | нет |
| `run_checks` (только исправление) | — | `{ passed, output }`: `make test`, затем `make lint` в рабочей копии, до первой неудачи | нет |

Код читается из рабочей копии на ревизии `event.release`; другая ревизия останавливает проход с `SOURCE_REF_MISMATCH`.

**Что можно читать:** каталоги `src/`, `public/`, `tests/` и файлы в корне `README.md`, `Makefile`, `package.json`, `tsconfig.json`.

**Что запрещено:** абсолютные пути и `..`, `.git`, `node_modules`, `.env` и `.env.*` в любом каталоге, всё остальное в корне (CI, lock-файлы, скрипты). Симлинк проверяется по пути цели: ссылка наружу или на запрещённый файл внутри приложения (`src/x.ts -> ../.env`) даёт `PATH_DENIED`.

**Что можно писать:** только `src/`, `public/`, `tests/`, кроме защищённого `src/telemetry.ts` и **существующих файлов `tests/`**. Новый тест создаётся рядом, отдельным файлом. Существующие файлы определяются по коммиту `baseSha` (`git ls-tree`), а не по диску: так собственный новый тест модель может переписывать, а исходный нет. Файлы в корне читать можно, а писать нельзя. Запись идёт по символическим ссылкам, поэтому проверяется путь, куда она попадёт на самом деле: ссылка на `.env`, `.git`, на `src/telemetry.ts` или на существующий тест, ссылка-каталог наружу и битая ссылка дают `PATH_DENIED`. Все проверки выполняются до записи: при отказе диск не меняется.

**Изменения (`changedFiles`):** файлы из `src/`, `public/`, `tests/`, отличающиеся от `baseSha`, включая новые. Содержимое берётся с диска. Запись того же содержимого изменением не считается. Без изменений — `{}`. Операция `/check tools` выполняет вызовы с правами этапа исправления.

**Проверки (`run_checks`, `src/app/checks.ts`):**

1. Зависимости ставятся из хранилища pnpm один раз на рабочую копию (признак — `node_modules/.modules.yaml`). Неудача — отказ `APPLICATION_SETUP_FAILED`, а не `passed: false`: чинить код модели незачем.
2. Изменённые файлы (`changedFiles`) форматируются: `pnpm exec oxfmt ФАЙЛЫ`. Модель не тратит ходы на пробелы, а `make lint` с `oxfmt --check .` не падает на форматировании. Чужие файлы не трогаются.
3. `make test`; при неудаче `make lint` не запускается.
4. `make lint` приложения: `tsc`, `oxlint`, `oxfmt --check .`.

`Makefile` берётся из рабочей копии, но корневые файлы модель писать не может, поэтому подменить цели (`test: true`) ей нечем. Каждая команда — со своим таймаутом (2 минуты), в чистом окружении и в своей группе процессов; остановка этапа (`TOOL_BUDGET`, истёкший `timeoutMs` этапа) убивает тесты вместе с поднятым ими сервером. Цвета выключены (`NO_COLOR=1`), управляющие символы вырезаются. В `output` попадает не больше половины `outputBytes`: упавшей команде — всё оставшееся место (хвост, где итог Vitest и ошибка), прошедшим — 1000 байт. Половина — запас на JSON-экранирование, чтобы ответ никогда не превращался в `OUTPUT_LIMIT`: «сузить диапазон» у проверок нельзя.

**Лимиты:** не больше 80 строк за вызов (`to - from < 80`, диапазон не усекается), файл до 128000 байт (для записи — байт UTF-8, не символов), ответ инструмента до `config.outputBytes` (по умолчанию 26000 байт), до `config.maxToolCalls` вызовов на этап (по умолчанию 50).

### Коды отказа инструментов

Отказ — это обычный результат `{ "ok": false, "error": КОД }`: модель его видит и может сменить запрос.

| Код | Когда |
| --- | --- |
| `PATH_DENIED` | путь или цель симлинка вне разрешённых; для записи — также каталог вместо файла |
| `NOT_FOUND` | файла нет или это каталог |
| `INVALID_RANGE` | `from`/`to` не целые, `from < 1` или `to < from` |
| `LINE_LIMIT` | диапазон длиннее 80 строк |
| `FILE_LIMIT` | файл (или записываемое содержимое) больше 128000 байт |
| `INVALID_ARGS` | у `write_file` `path` или `content` не строка |
| `APPLICATION_SETUP_FAILED` | у `run_checks`: зависимости приложения не установились |
| `OUTPUT_LIMIT: request a narrower range` | ответ больше `outputBytes`; заменяется целиком, `truncated: true`, свидетельства нет |
| `TOOL_DENIED` | инструмента нет на этапе (например, `write_file` при расследовании) |
| `TOOL_BUDGET` | исчерпан `maxToolCalls`, этап останавливается |
| `TOOL_ERROR` | непредвиденное исключение внутри инструмента |

### Проверка отчёта

Отчёт содержит `facts` (`claim` + непустые `refs`), `hypotheses` (ещё и `check` — как проверить), `questions`, `action` и `decision` (`repair` по умолчанию или `needs_context`). Перед публикацией код проверяет его по порядку и при первом нарушении отклоняет. Модель получает код и список доступных id и может исправить ответ:

1. `INVALID_REPORT` — нет обязательного поля, `incidentKey` не совпал с ключом ingest, название пустое или длиннее 200 символов, `decision` вне допустимых;
2. `UNKNOWN_EVIDENCE` — пустое утверждение, пустые `refs` или ссылка на свидетельство, которое этап не получал;
3. `EVENT_EVIDENCE_REQUIRED` — ни один факт не ссылается на `event:EVENT_ID`;
4. `SOURCE_EVIDENCE_REQUIRED` — не прочитан ни один исходник (только у отчёта расследования).

Невалидный отчёт не создаёт issue. Происхождение каждой ссылки видно в журнале: id из `refs` совпадает с `evidence[].id` записи `investigation.trace`, которая его выдала.

## Этап исправления (`src/agent/repair.ts`)

Оба этапа работают на одном движке `runStage` (`src/agent/stage.ts`): агент SDK, повтор при отклонённом отчёте, бюджеты и коды остановки общие. Этапы различаются тем, что передают в движок:

| | Расследование | Исправление |
| --- | --- | --- |
| Инструменты | `read_event`, `list_files`, `read_file` | плюс `write_file`, `run_checks` |
| Инструкция | `config.system` или `DEFAULT_SYSTEM` | `REPAIR_SYSTEM` (`src/agent/prompt.ts`) |
| Первое сообщение | ключ, событие, маршрут | то же плюс принятый отчёт расследования и id его свидетельств |
| На что ссылается отчёт | свидетельства этапа | свидетельства расследования и этого этапа |
| `SOURCE_EVIDENCE_REQUIRED` | да | нет: перечитывать исходник не нужно |

- **Модель и лимиты.** Обе стадии используют один `pass`: скриптовые ответы берутся из одного массива по очереди, а `maxModelCalls` считается на весь проход. `maxTurns`, `maxToolCalls` и `timeoutMs` у каждого этапа свои, и `turns` в результате считаются только за этот этап.
- **Свидетельства.** В `evidence` результата исправления попадают только свидетельства, полученные на этом этапе. Свидетельства расследования доступны для ссылок, но не копируются.
- **Время.** Истёкший `timeoutMs` этапа гасит и сигнал инструментов: идущий `run_checks` вместе с поднятым тестом сервером останавливается сразу, а не по своему двухминутному таймауту.
- **`config.system`** заменяет инструкцию только расследования. Без правил `REPAIR_SYSTEM` (новый тест, проверка содержимого ответа, связь клиента с сервером) исправление бессмысленно.

Чего требует `REPAIR_SYSTEM`, без подсказок под конкретный инцидент:

- регрессионный тест в новом файле `tests/`;
- тест падает на исходном коде на проверке поведения, а не на импорте;
- тест проверяет содержимое ответа, а не только HTTP 200;
- если запрос строит клиент из `public/`, тест импортирует клиентскую функцию и отправляет на сервер именно тот URL, который она строит;
- зависимости не добавляются;
- исправление устраняет причину, без особых случаев под значения из теста;
- перед отчётом нужен успешный `run_checks`.

Этап только предлагает кандидата. Подтверждает ли тест исходный дефект, решает обычный код: workflow запускает тест на базовой версии.

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
