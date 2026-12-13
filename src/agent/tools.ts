import { createHash } from "node:crypto";
import { tool } from "@openai/agents";
import type { Limits, RunState, SdkEvent } from "../types.ts";
import { readEvent } from "../tools/event-reader.ts";
import { z } from "zod";
import { readFile, type ReadFileArgs } from "../tools/file-reader.ts";
import { listFiles } from "../tools/list-files.ts";
import { writeFile, type WriteFileArgs } from "../tools/file-writer.ts";
import { DEFAULT_LIMITS, guard } from "./run-state.ts";

export type ToolFn = (args: unknown) => string;
export type ToolFunctions = { read_event: ToolFn; list_files: ToolFn; read_file: ToolFn; write_file?: ToolFn };
/** Этап определяет набор инструментов: расследование только читает, исправление ещё и пишет */
export type ToolStage = "investigate" | "repair";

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
        write_file: guard(state, limits, "write_file", (args) => writeFile(dir, args as WriteFileArgs)),
    };
}

export function buildTools(
    event: SdkEvent,
    dir: string,
    state: RunState,
    limits: Limits = DEFAULT_LIMITS,
    stage: ToolStage = "investigate",
) {
    const fns = toolFunctions(event, dir, state, limits, stage);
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
          description: 'Write the full content of a file (the file is replaced entirely, there are no patches). Allowed only inside the "src", "public", "tests" directories, except the protected "src/telemetry.ts". Missing directories are created. Content must be up to 128,000 bytes of UTF-8. Can respond with the errors PATH_DENIED, FILE_LIMIT, INVALID_ARGS.',
          // Оба поля обязательны, поэтому строгая zod-схема подходит (в отличие от read_file)
          parameters: z.object({
            path: z.string().describe('Path relative to app root, e.g. tests/search-url.test.ts'),
            content: z.string().describe('Full new file content'),
          }),
          execute: fns.write_file,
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
