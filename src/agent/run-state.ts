import type { Config, Limits, RunState, ToolResult } from "../types.ts";

export const DEFAULT_LIMITS: Limits = { maxToolCalls: 50, outputBytes: 26000 };
export const DEFAULT_CONFIG: Config = {
    maxTurns: 25, maxToolCalls: 50, maxModelCalls: 40, timeoutMs: 600_000, outputBytes: 26_000,
};

export const createRunState = (): RunState => ({
    toolCalls: 0,
    evidence: new Map(),
    trace: [],
    stop: null,
    controller: new AbortController(),
});

export function guard<A>(
    state: RunState,
    limits: Limits,
    name: string,
    fn: (args: A) => ToolResult<unknown>,
): (args: A) => string {

    const guardFn = (args: A): string => {
        if (state.toolCalls >= limits.maxToolCalls) {
            state.stop = "TOOL_BUDGET";
            state.controller.abort();

            return JSON.stringify({ ok:false, error:"TOOL_BUDGET" })
        }

        state.toolCalls++;

        // try только вокруг fn: исключение превращаем в обычный результат-ошибку,
        // а дальше он идёт по тем же шагам (размер, trace), что и любой другой
        let result: ToolResult<unknown>;
        try {
            result = fn(args);
        } catch {
            result = { ok: false, error: "TOOL_ERROR" };
        }

        let textResult = JSON.stringify(result);

        if (Buffer.byteLength(textResult) > limits.outputBytes) {
            result = { ok: false, error: "OUTPUT_LIMIT: request a narrower range", truncated: true };
            textResult = JSON.stringify(result);
        }

        if (result.ok) {
            (result.evidence || []).forEach(ev => {
                state.evidence.set(ev.id, ev);
            });
        }

        state.trace.push({ name, args, result });

        return textResult;
    };

    return guardFn;
}
