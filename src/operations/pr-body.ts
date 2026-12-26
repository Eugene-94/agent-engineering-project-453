import type { Report } from "../agent/report.ts";
import type { Regression } from "../app/regression.ts";
import type { Verification } from "../app/verify.ts";

/**
 * Тексты публикации: заголовок PR, сообщение коммита и описание PR.
 * Собирает их код, а не модель:
 * - CI приложения проверяет сообщения коммитов commitlint (conventional commits),
 *   а заголовок PR — отдельной проверкой lint. Заголовок отчёта модели туда не годится:
 *   он может начинаться с заглавной буквы или быть длиннее 100 символов;
 * - контракт проверяет описание дословно: Closes #N, treeSha, baseSha и три раздела.
 * Текст модели — недоверенные данные. Он попадает в описание только внутри блока кода:
 * там не срабатывают ни разметка, ни @упоминания, ни «Closes #5» на чужой issue.
 */

export type PrBodyInput = {
    incidentKey: string;
    route: string;
    issueNumber: number;
    baseSha: string;
    treeSha: string;
    localCommitSha: string;
    branch: string;
    investigation: Report; // причина: принятый отчёт расследования
    repair: Report;        // что изменено: принятый отчёт исправления
    changedFiles: string[];
    regression: Regression;
    checksOutput: string;  // вывод make test и make lint кандидата
    verification: Verification;
};

// Лимиты, чтобы описание не упёрлось в предел GitHub (65536 символов)
const MODEL_TEXT_CHARS = 4_000;
const OUTPUT_CHARS = 3_000;

/** Ветка инцидента: одна на ключ, поэтому повтор находит ту же ветку и тот же PR. */
export function prBranch(incidentKey: string): string {
    return `incident/${incidentKey.slice(0, 12)}`;
}

/** Conventional commit: «fix(search): resolve incident 1c5762812086», только строчные буквы и цифры. */
export function prTitle(incidentKey: string, route: string): string {
    const scope = route.split("/").filter(Boolean).at(-1)?.toLowerCase().replace(/[^a-z0-9-]/g, "");
    return `fix${scope ? `(${scope})` : ""}: resolve incident ${incidentKey.slice(0, 12)}`;
}

/** Сообщение коммита: заголовок, пустая строка, тело со строками короче 100 символов (commitlint). */
export function commitMessage(incidentKey: string, route: string): string {
    return [prTitle(incidentKey, route), "", `Incident: ${incidentKey}`, `Route: ${route || "unknown"}`].join("\n");
}

export function prBody(i: PrBodyInput): string {
    const v = i.verification;
    const checkRows = v.checks.map((c) => `| \`${c.name}\` | ${c.status ?? "нет ответа"} | ${c.passed ? "да" : "нет"} |`);
    const causes = i.repair.hypotheses.length > 0 ? i.repair.hypotheses : i.investigation.hypotheses;

    return [
        `Closes #${i.issueNumber}`,
        "",
        `Исправление инцидента \`${i.incidentKey}\` (маршрут \`${i.route || "unknown"}\`). Подготовлено агентом: код и регрессионный тест написала модель, проверки выполнил код workflow. Перед слиянием нужна ревизия человеком.`,
        "",
        "| | SHA |",
        "| --- | --- |",
        `| Исходная версия (\`baseSha\`) | \`${i.baseSha}\` |`,
        `| Проверенное дерево (\`treeSha\`) | \`${i.treeSha}\` |`,
        `| Проверенный локальный коммит | \`${i.localCommitSha}\` |`,
        "",
        "Дерево коммита в этом PR совпадает с проверенным: публикация сверяет SHA дерева до открытия PR.",
        "",
        "## Причина",
        "",
        "Из отчёта агента (текст модели):",
        "",
        fence(causes.map((h) => `- ${h.claim}`).join("\n"), MODEL_TEXT_CHARS),
        "",
        "## Изменение поведения",
        "",
        "Что изменено, со слов модели:",
        "",
        fence(i.repair.action, MODEL_TEXT_CHARS),
        "",
        "Изменённые файлы:",
        "",
        ...i.changedFiles.map((f) => `- \`${f}\``),
        "",
        "## Воспроизведение на исходной версии",
        "",
        `Новый тест (${i.regression.files.map((f) => `\`${f}\``).join(", ")}) запущен на \`${i.baseSha.slice(0, 12)}\` и упал на проверке поведения: упавших проверок ${i.regression.failedTests}, ошибок запуска и импорта ${i.regression.runtimeErrors}.`,
        "",
        fence(i.regression.output, OUTPUT_CHARS),
        "",
        "## Результаты проверок",
        "",
        "- Новый тест на исправленной версии: прошёл.",
        "- `make test` (все тесты приложения) и `make lint` (tsc, oxlint, oxfmt): прошли.",
        `- Независимая проверка поведения: приложение запущено из проверенного коммита на чистой базе (\`release\` = \`${v.release}\`, \`runId\` = \`${v.runId}\`). Целевые запросы: ${v.successes} из ${v.successes + v.errors}, контрольные: ${v.controlsPassed ? "прошли" : "не прошли"}.`,
        "",
        "| Запрос | HTTP | Прошёл |",
        "| --- | --- | --- |",
        ...checkRows,
        "",
        "<details><summary>Вывод make test и make lint</summary>",
        "",
        fence(i.checksOutput, OUTPUT_CHARS),
        "",
        "</details>",
        "",
        "Результат CI этого PR агент сохраняет отдельно от локальных проверок.",
        "",
        "## Риски",
        "",
        `- Изменение затрагивает сценарий \`${i.route || "unknown"}\` и файлы из списка выше. Сценарии, которые эти файлы тоже используют, проверены только тестами приложения и контрольными запросами (каталог, корзина, скидка WELCOME).`,
        "- Код написан моделью. Тесты и проверка поведения подтверждают исправленный сценарий, но не доказывают отсутствие лишних изменений: просмотрите diff целиком, особенно обработку ошибок и телеметрию.",
        "- Изменение ответа API (статусы, поля) может затронуть клиентов, которых нет в этом репозитории.",
        "",
        "## Границы проверки",
        "",
        "- Проверено локально: новый тест на исходной и исправленной версиях, все тесты и линтер приложения, запуск приложения из проверенного коммита на пустой базе с тремя целевыми и тремя контрольными запросами.",
        "- Не проверено: работа на реальных данных и после миграций, нагрузка, браузер (клиентский код проверен через вызов функции, а не через страницу), маршруты вне контрольных запросов.",
        "- Открытый PR не означает выкладку. Наблюдение после деплоя не выполнялось.",
        "",
        "## Как отменить изменение",
        "",
        `- До слияния: закройте PR и удалите ветку \`${i.branch}\`.`,
        "- После слияния: `git revert` коммита слияния (или кнопка Revert в PR) и повторная выкладка.",
        "- Возврат кода не отменяет изменения данных: заказы, корзины и другие записи, созданные исправленной версией, останутся в базе. Если после выкладки появились такие записи, проверьте, что старая версия их читает, или подготовьте отдельную миграцию.",
        "",
    ].join("\n");
}

/**
 * Блок кода для недоверенного текста. Ограда длиннее любой серии обратных кавычек в тексте:
 * иначе текст мог бы закрыть блок и продолжиться разметкой.
 */
function fence(text: string, limit: number): string {
    const clipped = text.length > limit ? `${text.slice(0, limit)}\n… (обрезано)` : text;
    const longest = Math.max(0, ...(clipped.match(/`+/g) ?? []).map((s) => s.length));
    const bar = "`".repeat(Math.max(3, longest + 1));
    return `${bar}text\n${clipped.trimEnd()}\n${bar}`;
}
