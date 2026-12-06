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

<!-- TODO: команда запуска workflow (phase=investigate) и запись asciinema -->

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
