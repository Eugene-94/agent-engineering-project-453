import { createHash } from "node:crypto";
import { tool } from "@openai/agents";
import type { Limits, RunState, SdkEvent } from "../types.ts";
import { readEvent } from "../tools/event-reader.ts";
import { z } from "zod";
import { readFile, type ReadFileArgs } from "../tools/file-reader.ts";
import { listFiles } from "../tools/list-files.ts";
import { DEFAULT_LIMITS, guard } from "./run-state.ts";

export type ToolFn = (args: unknown) => string;
export type ToolFunctions = { read_event: ToolFn; list_files: ToolFn; read_file: ToolFn };

/**
 * Инструменты этапа расследования, уже обёрнутые в guard.
 * Общие для агента (buildTools) и операции /check tools: один код, одни ограничения.
 */
export function toolFunctions(event: SdkEvent, dir: string, state: RunState, limits: Limits = DEFAULT_LIMITS): ToolFunctions {
    return {
        read_event: guard(state, limits, "read_event", () => readEvent(event)),
        list_files: guard(state, limits, "list_files", () => listFiles(dir)),
        // Аргументы от модели проверяет zod-схема, от /check tools — сам readFile
        read_file: guard(state, limits, "read_file", (args) => readFile(dir, args as ReadFileArgs)),
    };
}

export function buildTools(event: SdkEvent, dir: string, state: RunState, limits: Limits = DEFAULT_LIMITS) {
    const fns = toolFunctions(event, dir, state, limits);
    return [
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
