import { rmSync } from "node:fs";
import { createRunState, DEFAULT_LIMITS } from "../agent/run-state.ts";
import { toolFunctions, type ToolFunctions } from "../agent/tools.ts";
import type { Limits, Repository, SdkEvent, ToolResult } from "../types.ts";
import { createWorkspace, DEFAULT_WORK_DIR } from "../workspace.ts";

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
 * (те же функции, guard, лимиты), но без модели. Рабочая копия удаляется после ответа.
 */
export async function runTools(input: ToolsInput, workDir: string = DEFAULT_WORK_DIR): Promise<ToolsResult> {
  const ws = await createWorkspace(input.repository, input.event, workDir);
  if (!ws.ok) {
    return { error: "stop" in ws ? ws.stop : ws.error };
  }

  try {
    const state = createRunState();
    const limits = limitsFrom(input.config);
    const fns = toolFunctions(input.event, ws.dir, state, limits);

    const results = input.calls.map((call): ToolResult<unknown> => {
      // hasOwn: имя вроде "constructor" не должно найти метод Object.prototype
      if (!Object.hasOwn(fns, call.name)) {
        return { ok: false, error: "TOOL_DENIED" };
      }
      const fn = fns[call.name as keyof ToolFunctions];
      return JSON.parse(fn(call.arguments ?? {})) as ToolResult<unknown>;
    });

    // Инструментов записи на этом шаге нет, поэтому изменений нет. Пустой объект, не массив
    return { results, changedFiles: {}, baseSha: ws.baseSha };
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}

function limitsFrom(config: Partial<Limits> | undefined): Limits {
  const pick = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
  return {
    maxToolCalls: pick(config?.maxToolCalls, DEFAULT_LIMITS.maxToolCalls),
    outputBytes: pick(config?.outputBytes, DEFAULT_LIMITS.outputBytes),
  };
}
