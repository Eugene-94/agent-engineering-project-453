import type { Config, Limits, RunState, ToolResult } from "../types.ts";

export const DEFAULT_LIMITS: Limits = { maxToolCalls: 50, outputBytes: 26000 };
export const DEFAULT_CONFIG: Config = {
    maxTurns: 25, maxToolCalls: 50, maxModelCalls: 40, timeoutMs: 600_000, outputBytes: 26_000,
};

/**
 * Конфиг из запроса поверх DEFAULT_CONFIG. Берём только положительные целые числа
 * и непустой system; остальное (нет поля, строка, -1, 1.5) — значение по умолчанию.
 */
export function configFrom(raw: unknown): Config {
    const src = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const pick = (key: keyof Omit<Config, "system">): number => {
        const value = src[key];
        return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : DEFAULT_CONFIG[key];
    };
    const config: Config = {
        maxTurns: pick("maxTurns"),
        maxToolCalls: pick("maxToolCalls"),
        maxModelCalls: pick("maxModelCalls"),
        timeoutMs: pick("timeoutMs"),
        outputBytes: pick("outputBytes"),
    };
    if (typeof src.system === "string" && src.system.trim() !== "") config.system = src.system;
    return config;
}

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
    return (args: A): string => {
        const denied = takeBudget(state, limits);
        if (denied !== null) return denied;

        // try только вокруг fn: исключение превращаем в обычный результат-ошибку,
        // а дальше он идёт по тем же шагам (размер, trace), что и любой другой
        let result: ToolResult<unknown>;
        try {
            result = fn(args);
        } catch {
            result = { ok: false, error: "TOOL_ERROR" };
        }
        return record(state, limits, name, args, result);
    };
}

/**
 * То же, что guard, для инструментов, которые ждут процесс (run_checks).
 * Синхронный guard остаётся: toolErrorFormatter в SDK синхронный.
 */
export function guardAsync<A>(
    state: RunState,
    limits: Limits,
    name: string,
    fn: (args: A) => Promise<ToolResult<unknown>>,
): (args: A) => Promise<string> {
    return async (args: A): Promise<string> => {
        // Бюджет списывается до await: два вызова одного хода, выполняемые параллельно,
        // не должны оба увидеть «бюджет ещё есть»
        const denied = takeBudget(state, limits);
        if (denied !== null) return denied;

        let result: ToolResult<unknown>;
        try {
            result = await fn(args);
        } catch {
            result = { ok: false, error: "TOOL_ERROR" };
        }
        return record(state, limits, name, args, result);
    };
}

/** Списывает один вызов. Бюджет исчерпан — останавливает этап и возвращает отказ. */
function takeBudget(state: RunState, limits: Limits): string | null {
    if (state.toolCalls >= limits.maxToolCalls) {
        state.stop = "TOOL_BUDGET";
        state.controller.abort();
        return JSON.stringify({ ok: false, error: "TOOL_BUDGET" });
    }
    state.toolCalls++;
    return null;
}

/** Общий хвост вызова: лимит размера ответа, свидетельства, trace. */
function record(state: RunState, limits: Limits, name: string, args: unknown, result: ToolResult<unknown>): string {
    let textResult = JSON.stringify(result);

    if (Buffer.byteLength(textResult) > limits.outputBytes) {
        result = { ok: false, error: "OUTPUT_LIMIT: request a narrower range", truncated: true };
        textResult = JSON.stringify(result);
    }

    if (result.ok) {
        (result.evidence || []).forEach((ev) => {
            state.evidence.set(ev.id, ev);
        });
    }

    state.trace.push({ name, args, result });
    return textResult;
}
