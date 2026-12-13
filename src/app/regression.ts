import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { changedFiles, resetToBase } from "../workspace.ts";
import { CHECK_ENV, CHECK_TIMEOUT_MS, tailBytes } from "./checks.ts";
import { runCommand } from "./run-command.ts";

/** Результат проверки воспроизведения (контракт: run.regression). */
export type Regression = {
    failedOnBase: boolean;  // тест исполнился и упал на проверке поведения
    failedTests: number;    // упавшие проверки (assertionResults со status=failed), кроме ошибок импорта
    runtimeErrors: number;  // файлы, которые не загрузились, и падения из-за импорта
    output: string;         // что упало и почему, ограниченно
    files: string[];        // какие тесты запускались
};

export type RegressionOptions = {
    outputBytes: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string>; // добавки к окружению (тесты)
};

// Код приложения, который возвращается к базе. tests/ не трогаем: там новый тест
const CODE_DIRS = ["src", "public"];

// Признаки ошибки импорта из контракта. Последний — находка на Vitest 5: модуль есть,
// а именованного экспорта в нём нет (функцию добавил кандидат). Vite превращает импорт
// в обращение к свойству, и вместо «does not provide an export» тест падает внутри
// проверки с TypeError — то есть выглядит как обычное падение assertion
const IMPORT_MARKERS: (string | RegExp)[] = [
    "ERR_MODULE_NOT_FOUND",
    "MODULE_NOT_FOUND",
    "Cannot find module",
    "Failed to resolve import",
    "does not provide an export",
    "Transform failed",
    /__vite_ssr_import_\d+__\.\S+ is not a (function|constructor)/,
];

/**
 * Новый тест на исходной версии приложения.
 * 1. Запоминает кандидата (изменения src и public относительно baseSha) — в памяти.
 * 2. Возвращает src и public к baseSha; tests/ кандидата остаются.
 * 3. pnpm exec vitest run ТЕСТЫ --reporter=json --outputFile=ФАЙЛ (файл вне копии).
 * 4. Читает отчёт из файла: в режиме json Vitest в stdout его не печатает.
 * 5. В finally возвращает кандидата — при любом исходе, в том числе при исключении.
 */
export async function checkRegression(
    dir: string,
    baseSha: string,
    testFiles: string[],
    opts: RegressionOptions,
): Promise<Regression> {
    const candidate = Object.entries(await changedFiles(dir, baseSha))
        .filter(([p]) => CODE_DIRS.some((d) => p.startsWith(`${d}/`)));
    const reportDir = mkdtempSync(path.join(tmpdir(), "regression-"));
    const reportPath = path.join(reportDir, "vitest.json");

    try {
        await resetToBase(dir, baseSha, CODE_DIRS);
        const run = await runCommand(
            "pnpm",
            ["exec", "vitest", "run", ...testFiles, "--reporter=json", `--outputFile=${reportPath}`],
            {
                cwd: dir,
                timeoutMs: opts.timeoutMs ?? CHECK_TIMEOUT_MS,
                env: { ...CHECK_ENV, ...opts.env },
                maxOutputBytes: opts.outputBytes,
                ...(opts.signal ? { signal: opts.signal } : {}),
            },
        );

        const parsed = parseVitestReport(readJson(reportPath), dir);
        const status = run.timedOut ? "timed out" : run.aborted ? "aborted" : `exit ${run.exitCode ?? "none"}`;
        if (parsed === null) {
            // Отчёта нет: Vitest не запустился, не нашёл файлов или был убит
            return {
                failedOnBase: false,
                failedTests: 0,
                runtimeErrors: 1,
                output: limit(`vitest ${status}, no JSON report\n${run.output}`, opts.outputBytes),
                files: testFiles,
            };
        }

        const failedOnBase =
            run.exitCode !== null && run.exitCode !== 0 && parsed.failedTests > 0 && parsed.runtimeErrors === 0;
        return {
            failedOnBase,
            failedTests: parsed.failedTests,
            runtimeErrors: parsed.runtimeErrors,
            output: limit([`vitest ${status}`, ...parsed.failures, run.output.trim()].filter(Boolean).join("\n"), opts.outputBytes),
            files: testFiles,
        };
    } finally {
        restoreCandidate(dir, candidate);
        rmSync(reportDir, { recursive: true, force: true });
    }
}

/** Кандидат = база + его изменения, поэтому после resetToBase достаточно записать их обратно. */
function restoreCandidate(dir: string, files: [string, string][]): void {
    for (const [p, content] of files) {
        mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
        writeFileSync(path.join(dir, p), content);
    }
}

function readJson(file: string): unknown {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return null;
    }
}

type VitestReport = {
    numRuntimeErrorTestSuites?: number;
    testResults?: {
        name?: string;
        status?: string;
        message?: string;
        assertionResults?: { fullName?: string; status?: string; failureMessages?: string[] }[];
    }[];
};

/**
 * Разбор JSON-отчёта Vitest. null — это не отчёт.
 * Ошибки запуска считаются тремя способами, потому что Vitest 5 пишет их по-разному:
 * - numRuntimeErrorTestSuites (поле из контракта; Vitest 5 его не пишет, но учитываем);
 * - файл не загрузился (импорт, исключение при загрузке): status=failed, непустой message
 *   и ни одной проверки;
 * - проверка упала с признаком ошибки импорта в failureMessages.
 */
export function parseVitestReport(raw: unknown, root = ""): { failedTests: number; runtimeErrors: number; failures: string[] } | null {
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as VitestReport).testResults)) return null;
    const report = raw as VitestReport;

    let failedTests = 0;
    let runtimeErrors = typeof report.numRuntimeErrorTestSuites === "number" ? report.numRuntimeErrorTestSuites : 0;
    const failures: string[] = [];

    for (const suite of report.testResults ?? []) {
        // В отчёте абсолютные пути: внутри копии они ничего не говорят модели и человеку
        const file = suite.name ? (root ? path.relative(root, suite.name) : suite.name) : "?";
        if (suite.message) {
            runtimeErrors++;
            failures.push(`✗ ${file}: ${firstLine(suite.message)}`);
        }
        for (const test of suite.assertionResults ?? []) {
            if (test.status !== "failed") continue;
            const messages = test.failureMessages ?? [];
            if (messages.some(isImportError)) runtimeErrors++;
            else failedTests++;
            failures.push(`✗ ${test.fullName ?? "?"}: ${firstLine(messages[0] ?? "")}`);
        }
    }
    return { failedTests, runtimeErrors, failures };
}

function isImportError(message: string): boolean {
    return IMPORT_MARKERS.some((m) => (typeof m === "string" ? message.includes(m) : m.test(message)));
}

// Первая строка сообщения: «AssertionError: expected … to be …». Стек модели не нужен
function firstLine(message: string): string {
    return message.split("\n")[0]?.slice(0, 500) ?? "";
}

function limit(text: string, outputBytes: number): string {
    return tailBytes(text, Math.floor(outputBytes / 2));
}
