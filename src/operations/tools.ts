import { rmSync } from "node:fs";
import { configFrom, createRunState } from "../agent/run-state.ts";
import { toolFunctions, type ToolFn } from "../agent/tools.ts";
import type { Limits, Repository, SdkEvent, ToolResult } from "../types.ts";
import { baseFiles, changedFiles, createWorkspace, DEFAULT_WORK_DIR } from "../workspace.ts";

export type ToolCall = { id?: string; name: string; arguments?: unknown };
export type ToolsInput = {
  repository: Repository;
  event: SdkEvent;
  calls: ToolCall[];
  config?: Partial<Limits>;
};
export type ToolsResult =
  | { results: ToolResult<unknown>[]; changedFiles: Record<string, string>; baseSha: string }
  | { error: string };

/**
 * Операция /check tools: выполняет вызовы инструментов так же, как их выполнил бы агент
 * (те же функции, guard, лимиты), но без модели. Права — как у этапа исправления:
 * доступны все инструменты, поэтому запись в .github даёт PATH_DENIED, а не TOOL_DENIED.
 * Рабочая копия удаляется после ответа.
 */
export async function runTools(input: ToolsInput, workDir: string = DEFAULT_WORK_DIR): Promise<ToolsResult> {
  const ws = await createWorkspace(input.repository, input.event, workDir);
  if (!ws.ok) {
    return { error: "stop" in ws ? ws.stop : ws.error };
  }

  try {
    const state = createRunState();
    const limits = limitsFrom(input.config);
    const fns: Record<string, ToolFn | undefined> = toolFunctions(input.event, ws.dir, state, limits, "repair", {
      baseSha: ws.baseSha,
      frozen: await baseFiles(ws.dir, ws.baseSha, "tests"),
    });

    // Строго по очереди: write_file, затем run_checks должен проверять уже записанное
    const results: ToolResult<unknown>[] = [];
    for (const call of input.calls) {
      // hasOwn: имя вроде "constructor" не должно найти метод Object.prototype
      const fn = Object.hasOwn(fns, call.name) ? fns[call.name] : undefined;
      results.push(fn ? (JSON.parse(await fn(call.arguments ?? {})) as ToolResult<unknown>) : { ok: false, error: "TOOL_DENIED" });
    }

    // До rmSync в finally: содержимое читается с диска копии
    return { results, changedFiles: await changedFiles(ws.dir, ws.baseSha), baseSha: ws.baseSha };
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}

function limitsFrom(config: Partial<Limits> | undefined): Limits {
  const { maxToolCalls, outputBytes } = configFrom(config);
  return { maxToolCalls, outputBytes };
}
