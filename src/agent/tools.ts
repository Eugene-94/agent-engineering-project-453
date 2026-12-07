import { tool } from "@openai/agents";
import type { Limits, RunState, SdkEvent } from "../types.ts";
import { readEvent } from "../tools/event-reader.ts";
import { z } from "zod";
import { readFile } from "../tools/file-reader.ts";
import { listFiles } from "../tools/list-files.ts";
import { DEFAULT_LIMITS, guard } from "./run-state.ts";

export function buildTools(event: SdkEvent, dir: string, state: RunState, limits: Limits = DEFAULT_LIMITS) {
    return [
      tool({
        name: 'read_event',
        description: 'Read the error event under investigation: exception, stack trace, tags, request.',
        parameters: z.object({}),
        execute: guard(state, limits, 'read_event', () => readEvent(event)),
      }),
      tool({
        name: 'list_files',
        description: 'List readable application files (sorted paths relative to app root). Use it to find files that are not in the stack trace, e.g. the browser client in public/.',
        parameters: z.object({}),
        execute: guard(state, limits, 'list_files', () => listFiles(dir)),
      }),
      tool({
        name: 'read_file',
        description: 'Read up to 80 lines of a file. Can read files inside the "src", "public", "tests" directories or the files "README.md", "Makefile", "package.json", "tsconfig.json". The file must be up to 128,000 bytes. Can respond with the errors PATH_DENIED, NOT_FOUND, FILE_LIMIT, LINE_LIMIT, INVALID_RANGE. to - from must be < 80',
        parameters: z.object({
            path: z.string().describe('Path relative to app root, e.g. src/search.ts'),
            from: z.number().int().nullable().describe('First line, 1-based. null = 1'),
            to:   z.number().int().nullable().describe('Last line, inclusive. null = from + 79'),
        }),
        execute: guard(state, limits, 'read_file', (args) => readFile(dir, args)),
      }),
    ];
}