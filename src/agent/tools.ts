import { createHash } from "node:crypto";
import { tool } from "@openai/agents";
import type { Limits, RunState, SdkEvent } from "../types.ts";
import { readEvent } from "../tools/event-reader.ts";
import { z } from "zod";
import { readFile, type ReadFileArgs } from "../tools/file-reader.ts";
import { listFiles } from "../tools/list-files.ts";
import { writeFile, type WriteFileArgs } from "../tools/file-writer.ts";
import { runChecks, type ChecksOptions } from "../app/checks.ts";
import { verifyApp } from "../app/verify.ts";
import { DEFAULT_LIMITS, guard, guardAsync } from "./run-state.ts";

// Инструменты чтения и записи синхронные, run_checks и verify_app ждут процессы
export type ToolFn = (args: unknown) => string | Promise<string>;
export type ToolFunctions = {
    read_event: ToolFn;
    list_files: ToolFn;
    read_file: ToolFn;
    write_file?: ToolFn;
    run_checks?: ToolFn;
    verify_app?: ToolFn;
};
/** Этап определяет набор инструментов: расследование только читает, исправление пишет и проверяет */
export type ToolStage = "investigate" | "repair";
/**
 * Что нужно инструментам исправления: run_checks — baseSha для форматирования изменённых файлов,
 * verify_app — baseSha как метка версии (release) в результате,
 * write_file — frozen, существующие тесты (их менять нельзя, новые тесты создаются рядом)
 */
export type RepairOptions = Pick<ChecksOptions, "baseSha" | "timeoutMs" | "store" | "env"> & {
    frozen?: ReadonlySet<string>;
};

/**
 * Инструменты этапа, уже обёрнутые в guard.
 * Общие для агента (buildTools) и операции /check tools: один код, одни ограничения.
 * Инструмента, которого нет в наборе этапа, просто нет: его вызов даёт TOOL_DENIED.
 */
export function toolFunctions(
    event: SdkEvent,
    dir: string,
    state: RunState,
    limits: Limits = DEFAULT_LIMITS,
    stage: ToolStage = "investigate",
    repair: RepairOptions = {},
): ToolFunctions {
    const read: ToolFunctions = {
        read_event: guard(state, limits, "read_event", () => readEvent(event)),
        list_files: guard(state, limits, "list_files", () => listFiles(dir)),
        // Аргументы от модели проверяет zod-схема, от /check tools — сам readFile
        read_file: guard(state, limits, "read_file", (args) => readFile(dir, args as ReadFileArgs)),
    };
    if (stage === "investigate") return read;
    return {
        ...read,
        // Аргументы проверяет сам writeFile: из /check tools приходит что угодно
        write_file: guard(state, limits, "write_file", (args) => writeFile(dir, args as WriteFileArgs, repair.frozen)),
        // Сигнал этапа: TOOL_BUDGET или остановка этапа убивают тесты и поднятый ими сервер
        run_checks: guardAsync(state, limits, "run_checks", async () => {
            const r = await runChecks(dir, { ...repair, outputBytes: limits.outputBytes, signal: state.controller.signal });
            // Пакеты не поставились — это не провал кода: модели нечего чинить
            if (!r.ok) return { ok: false, error: r.stop };
            return { ok: true, data: { passed: r.passed, output: r.output } };
        }),
        // Та же проверка, что решает судьбу кандидата в checkCandidate, но по просьбе модели.
        // Её результат — подсказка: принять исправление он не может, после отчёта проверка идёт заново.
        // repair.timeoutMs не передаём: это лимит одной команды run_checks, у verifyApp свой
        verify_app: guardAsync(state, limits, "verify_app", async () => {
            const v = await verifyApp(dir, event.tags?.route ?? "", {
                release: repair.baseSha ?? "",
                signal: state.controller.signal,
                ...(repair.store ? { store: repair.store } : {}),
                ...(repair.env ? { env: repair.env } : {}),
            });
            if ("stop" in v) return { ok: false, error: v.stop };
            return { ok: true, data: v, evidence: [{ id: `verification:${v.runId}`, kind: "verification", value: v }] };
        }),
    };
}

export function buildTools(
    event: SdkEvent,
    dir: string,
    state: RunState,
    limits: Limits = DEFAULT_LIMITS,
    stage: ToolStage = "investigate",
    repair: RepairOptions = {},
) {
    const fns = toolFunctions(event, dir, state, limits, stage, repair);
    const tools = [
      tool({
        name: 'read_event',
        description: 'Read the error event under investigation: exception, stack trace, tags, request.',
        parameters: z.object({}),
        execute: fns.read_event,
      }),
      tool({
        name: 'list_files',
        description: 'List readable application files (sorted paths relative to app root). Use it to find files that are not in the stack trace, e.g. the browser client in public/.',
        parameters: z.object({}),
        execute: fns.list_files,
      }),
      tool({
        name: 'read_file',
        description: 'Read up to 80 lines of a file. Can read files inside the "src", "public", "tests" directories or the files "README.md", "Makefile", "package.json", "tsconfig.json". The file must be up to 128,000 bytes. Can respond with the errors PATH_DENIED, NOT_FOUND, FILE_LIMIT, LINE_LIMIT, INVALID_RANGE. to - from must be < 80',
        // Обычная JSON-схема, не strict: from/to можно не присылать вовсе (контракт: тогда 1..80).
        // zod-схема в SDK работает только в strict-режиме, где все поля обязательны, и вызов
        // { path } без from/to SDK отклонил бы ещё до execute. Аргументы проверяет сам readFile.
        parameters: {
            type: 'object' as const,
            properties: {
                path: { type: 'string', description: 'Path relative to app root, e.g. src/search.ts' },
                from: { type: ['integer', 'null'], description: 'First line, 1-based. Omit or null = 1' },
                to:   { type: ['integer', 'null'], description: 'Last line, inclusive. Omit or null = from + 79' },
            },
            required: ['path'],
            additionalProperties: true as const,
        },
        strict: false,
        execute: fns.read_file,
      }),
    ];
    if (fns.write_file) {
      tools.push(
        tool({
          name: 'write_file',
          description: 'Write the full content of a file (the file is replaced entirely, there are no patches). Allowed only inside the "src", "public", "tests" directories, except the protected "src/telemetry.ts" and the existing files in "tests" (create new test files instead). Missing directories are created. Content must be up to 128,000 bytes of UTF-8. Can respond with the errors PATH_DENIED, FILE_LIMIT, INVALID_ARGS.',
          // Оба поля обязательны, поэтому строгая zod-схема подходит (в отличие от read_file)
          parameters: z.object({
            path: z.string().describe('Path relative to app root, e.g. tests/search-url.test.ts'),
            content: z.string().describe('Full new file content'),
          }),
          execute: fns.write_file,
        }),
      );
    }
    if (fns.run_checks) {
      tools.push(
        tool({
          name: 'run_checks',
          description: 'Run the application checks in the working copy: "make test" (Vitest, all tests including yours), then "make lint" (tsc, oxlint, oxfmt --check). Stops at the first failure. Changed files are formatted with oxfmt before the checks. Returns { passed, output } with the tail of the output. Can respond with the error APPLICATION_SETUP_FAILED (dependencies could not be installed, not a code problem).',
          parameters: z.object({}),
          execute: fns.run_checks,
        }),
      );
    }
    if (fns.verify_app) {
      tools.push(
        tool({
          name: 'verify_app',
          description: 'Start the application from the working copy on clean data and use it like a real user. Checks named "target:*" repeat the user action from the incident, "control:*" are features that worked before your fix. Does not run or read your tests. Returns { passed, targetPassed, controlsPassed, checks: [{ name, status, passed }], detail }: a 2xx status with passed=false means that the content of the response is wrong, status null means no response (see detail). Can respond with the errors UNSUPPORTED_ROUTE, APPLICATION_SETUP_FAILED (not a code problem).',
          parameters: z.object({}),
          execute: fns.verify_app,
        }),
      );
    }
    return tools;
}
/**
 * Отпечаток набора инструментов: что именно видела модель (имена, описания, схемы).
 * Поменяли описание или схему — поменялся хеш, и запуски с разными инструментами не спутать.
 */
type ToolShape = { name: string; description: string; parameters: unknown; strict: boolean };

export function toolsHash(tools: readonly ToolShape[]): string {
    const shape = tools
        .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, strict: t.strict }))
        .sort((a, b) => a.name.localeCompare(b.name));
    return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}
