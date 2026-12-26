# Итоговый проход: событие из работающего приложения → issue → PR → CI

Дата прохода: 26.12.2026. Модель: DeepSeek `deepseek-chat` через OpenAI Agents SDK. Репозиторий приложения: [Eugene-94/incident-lab](https://github.com/Eugene-94/incident-lab).

## Итог

| | |
| --- | --- |
| Событие | `07c847849ac347ee9097f365eceebb9e`, `GET /api/search`, «Missing required search parameter q», `run_id=step7-01` |
| Ключ инцидента | `1c57628120864b8faf05e1d6b051776b600e08419d7b43d7d934dca8aaea1d1a` |
| Issue | [#4](https://github.com/Eugene-94/incident-lab/issues/4) (создан на шаге 4, этот проход нашёл его по ключу и не создал второй) |
| PR | [#5](https://github.com/Eugene-94/incident-lab/pull/5), ветка `incident/1c5762812086` → `main`, `Closes #4` |
| CI | [check: failure](https://github.com/Eugene-94/incident-lab/actions/runs/51959973083/job/160650776981), разбор ниже |
| Исход (`stop`) | `CI_FAILED`, стадия в состоянии — `pr_opened` |
| Время | 96 с, 18 обращений к модели (расследование 6, исправление 12) из 40 |

| SHA | Значение |
| --- | --- |
| Исходная версия (`baseSha`, `event.release`) | `e70da0eb66f006b70b7402a6700ed3e15527f871` |
| Проверенный локальный коммит (`localCommitSha` = `verification.release`) | `e408fd7a89d71435426f22c0ab8c263f082c7d9e` |
| Опубликованный коммит (`commitSha`, вершина ветки PR) | `238767c70e0571fc5788bf8e1b92d05d428a1746` |
| Дерево обоих коммитов (`treeSha`) | `0186cc8293d41c37f6b5892b2ab22e0d506defde` |

Локальный и опубликованный коммиты разные (автор и время), а деревья совпадают: публикация собрала дерево на GitHub из файлов локального коммита и сверила его SHA до создания PR.

## Как повторить

Нужны Docker с Compose, Node 26, pnpm 12, соседний клон своего incident-lab (`../incident-lab`), `.env` с `MODEL_API_KEY` и `GITHUB_TOKEN` (fine-grained, только на свой incident-lab: Contents, Issues, Pull requests — запись, Checks — чтение).

```bash
make setup && make app-store                      # агент и хранилище pnpm для приложения

# стенд, нагрузка и событие
cd ../incident-lab
RELEASE=$(git rev-parse HEAD) RUN_ID=browser-01 APP_PORT=8088 make up
RUN_ID=step7-01 make traffic
make events | grep '"run_id":"step7-01"' | grep '"route":"/api/search"' | head -1 > ../agent-engineering-project-453/var/event.json
make down
cd -

# вход: событие, тот же SHA в repository.ref, свой репозиторий в github
node -e '
const fs = require("fs");
const event = JSON.parse(fs.readFileSync("var/event.json", "utf8"));
fs.writeFileSync("var/run-input.json", JSON.stringify({
  repository: { url: "../incident-lab", ref: event.release },
  event,
  model: { provider: "openai", id: "deepseek-chat" },
  github: { repository: "OWNER/incident-lab", base: "main", ciTimeoutMs: 900000 },
  phase: "repair",
  statePath: "var/incident-state.json",
}, null, 2));
'

make run INPUT=var/run-input.json                 # одна команда: расследование → исправление → PR → CI
# CI ещё шёл или его перезапустили: тот же вход с "phase": "ci" (без модели)
```

Прогон на подставном GitHub курса — тот же вход с `"github": { "repository": "OWNER/incident-lab", "apiBase": "http://127.0.0.1:8090" }` после `npx @hexlet/agent-engineering-incident-agent-server start --repo ../incident-lab -p 8090`.

## Версии

| | |
| --- | --- |
| Агент | этот репозиторий, коммит с этим отчётом (код публикации — `3d5d90c`) |
| Node (локально) / pnpm | v24.22.1 / 12.23.0; в образе агента и в CI приложения Node 26, pnpm 12.11.2 |
| `@openai/agents` | 0.23.1 |
| Подставной GitHub | `@hexlet/agent-engineering-incident-agent-server` 1.0.0 |
| `configHash` | `b65afdca7e7aad3aafebf7f08e36385986eb7263e8436ef80ff029df9804993f` |
| `toolsHash` (набор исправления) | `a993f8088cdc72dfda4c1e40d584b02d31d7907bbe364df86be423ac34dbb346` |

Журнал прохода — `logs/2026-12-26T14-20-59-026Z-1c5762812086.json` (каталог `logs/` не входит в git, ниже выдержки).

## Журнал действий

**1. Рабочая копия.** `git clone ../incident-lab` и `checkout e70da0eb…`; SHA совпал с `event.release`. Зависимости приложения поставлены из хранилища pnpm.

**2. Расследование** (6 ходов, 10 вызовов, только чтение): `read_event`, `read_file src/search.ts`, `read_file src/server.ts`, `list_files`, `read_file public/api.js`, `read_file public/app.js`, `read_file public/index.html`, `read_file tests/application.test.ts` (дважды), `read_file README.md`. Отчёт принят с первой попытки:

> GET /api/search throws "Missing required search parameter q" because browser client and load generator send `query` instead of `q`

**3. Issue.** Поиск по маркеру ключа нашёл открытый [#4](https://github.com/Eugene-94/incident-lab/issues/4) — повтор не создал дубль.

**4. Исправление** (12 ходов, 18 вызовов): прочитаны `src/search.ts`, `src/server.ts`, `public/api.js`, `public/app.js`, `tests/application.test.ts`, `src/store.ts`, `package.json`, `Makefile`, `tsconfig.json`, `public/index.html`; затем `write_file tests/regression-search-query-param.test.ts`, `write_file public/api.js`, `run_checks` → `passed: true`, `verify_app` → `passed: true`, отчёт. Изменение — одна строка клиента:

```diff
 export function searchUrl(term) {
-  return `/api/search?query=${encodeURIComponent(term)}`;
+  return `/api/search?q=${encodeURIComponent(term)}`;
 }
```

Вопросы, которые модель оставила человеку вместо лишних правок: какое имя параметра — долгосрочный контракт; нужен ли 400 вместо 500 при пустом запросе; принимать ли оба имени для уже выложенных клиентов.

**5. Проверка кандидата** (код workflow, не модель):

- новый тест на исходной версии (`src/` и `public/` возвращены к базе) упал на проверке поведения, ошибок импорта нет:
  ```text
  ✗ … the URL built by the browser client returns the matching product: AssertionError: expected 500 to be 200
  ✗ … the same client helper finds a product by a case-insensitive name part: AssertionError: expected 500 to be 200
  ```
- на кандидате: новый тест прошёл; `make test` — 2 файла, 9 тестов прошли; `make lint` (tsc, oxlint, oxfmt) — 0 ошибок;
- локальный коммит `e408fd7a…` от базы, затем независимая проверка поведения на чистой базе с `release = e408fd7a…`: `control:catalog` 200, `control:cart` 200, `control:coupon` 201, `target:search:0..2` 200 — все прошли.

**6. Публикация.** `GET /git/ref/heads/incident/1c5762812086` (ветки нет) → `POST /git/trees` (дерево целиком из локального коммита, SHA совпал с `0186cc82…`) → `POST /git/commits` (родитель `e70da0eb…`) → `POST /git/refs` → `GET /pulls` (PR ветки нет) → `POST /pulls` → [#5](https://github.com/Eugene-94/incident-lab/pull/5). Заголовок и сообщение коммита — `fix(search): resolve incident 1c5762812086`.

**7. CI** опубликованного коммита `238767c7…`: `check` — failure, `automerge` — skipped. Ссылка и статус сохранены в `var/incident-state.json` (`stage: pr_opened`, `publication.ciStatus: failure`).

**8. `phase=ci`** тем же входом: без модели и рабочей копии за 1 с снова получил CI коммита `238767c7…` → `CI_FAILED`.

## Разобранный отказ: `CI_FAILED` в PR #5

**Что произошло.** Агент открыл PR и получил `failure` у проверки `check`. Шаги задачи в CI ([лог](https://github.com/Eugene-94/incident-lab/actions/runs/51959973083/job/160650776981)):

| Шаг | Итог |
| --- | --- |
| `mise run setup`, `mise run check` (линтеры и тесты приложения) | success |
| Commit messages (commitlint по коммиту агента) | success |
| **Secrets** (`betterleaks dir --no-banner .`) | **failure**, exit code 80 |
| Dependency vulnerabilities, Container smoke | skipped |

```text
Usage: betterleaks auto [<target> ...] [flags]
betterleaks: error: unexpected argument .
```

**Причина.** `mise.toml` приложения ставит `betterleaks = "latest"`. Версия 2.0.3 больше не знает подкоманду `dir`, и шаг падает на разборе аргументов, ничего не просканировав. Изменение агента тут ни при чём: проверка `check` на самом `main` (`e70da0eb…`) красная с 06.12.2026, ещё до PR агента. Всё, что зависит от кода PR, — тесты, линтеры, сообщение коммита — прошло.

**Как агент обработал.** Как требует контракт: PR не удалён и не переоткрыт, `stop = CI_FAILED`, ссылка на упавшую задачу в `publication.ciUrl`, результат CI отдельно от локальных проверок (`checks`, `verification` — успешны). Автоматического ремонта по логу CI нет — по заданию он не нужен, а здесь и неприменим: агент может менять только `src/`, `public/`, `tests/`, а сломан инструмент CI.

**Что сделать человеку.** Починить CI приложения отдельным PR — закрепить версию (`betterleaks = "1.x"`) или заменить вызов на `betterleaks --no-banner .` — и перезапустить проверку PR #5. Затем `make run` с `"phase": "ci"` дочитает новый результат без модели.

**Ещё одно наблюдение.** Проверка заголовка PR (`lint`, workflow `PR Title`) запускается по `pull_request_target`, поэтому её check-run не привязан к коммиту ветки и в `GET /commits/{sha}/check-runs` не виден. Агент не требует проверки по имени, поэтому статус не завис в `pending`; заголовок PR — conventional commit и этой проверке соответствует.

## Прогон на подставном GitHub (той же моделью)

| Запуск | Исход | Что показал |
| --- | --- | --- |
| `repair` | `PR_OPENED` | issue #1, PR #2; модель тоже исправила одну строку `public/api.js`; в исправлении один отклонённый отчёт (`INVALID_REPORT`), исправлен в пределах бюджета |
| повтор `repair` | `PR_OPENED` | те же issue #1 и PR #2; модель написала тест иначе → новое дерево, ветка продвинута fast-forward (`PATCH /git/refs`), описание PR переписано (`PATCH /pulls/2`) |
| `phase=ci` после `PUT /__control/check-runs` с failure | `CI_FAILED` | 12 мс, один запрос `GET /commits/<commitSha>/check-runs`, модель не вызывалась |

## Тесты механики (подставная модель)

```bash
make lint                                  # tsc, oxlint — чисто
make test                                  # 503 теста, 12 пропущены (нужен incident-lab)
INCIDENT_LAB=../incident-lab make test     # 515 тестов, все прошли
```

Публикация проверяется против подставного GitHub курса: дерево PR равно проверенному, повтор без дублей, потерянные ответы на `POST /pulls`, `/git/refs`, `/git/commits`, `/git/trees` и `PATCH` ветки и PR, `TREE_MISMATCH`, `CI_FAILED`, `CI_PENDING`, `phase=ci`, `STATE_PR_REQUIRED`, быстрая автопроверка в режиме `files`.

## Границы

- Один успешный проход подтверждает работу выбранного сценария (поиск), а не качество агента: статистическая оценка — в проекте по эвалам.
- Сценарии корзины и заказа проверены тестами механики и проверкой поведения на игрушечном магазине, живой моделью в этом проходе — нет.
- PR не слит и не выложен; наблюдение после выкладки — следующий проект.
