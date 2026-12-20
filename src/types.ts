import type { Report } from "./agent/report.ts";

export type Frame = {
    filename?: string;
    function?: string;
    lineno?: number;
    in_app?: boolean;
};

export type SdkEvent = {
    event_id: string;
    release?: string;
    tags?: { route?: string; run_id?: string; request_id?: string };
    exception?: {
        values?: Array<{
            type?: string;
            value?: string;
            stacktrace?: { frames?: Frame[] };
        }>;
    };
}

export type Evidence = {
    id: string;
    kind: 'event' | 'source' | 'verification';
    value: unknown;
}

export type ToolResult<T> = {
    ok: true,
    data: T,
    evidence?: Evidence[];
} | {
    ok: false;
    error: string;
    truncated?: boolean
}

export type FileSlice = { path: string; from: number; lines: string[] }

// Откуда брать код приложения: по url (GitHub или локальный путь) или словарём файлов
export type Repository = {
    url?: string;
    ref?: string;
    files?: Record<string, string>;
}

export type TraceEntry = { name: string; args: unknown; result: unknown };

export type RunState = {
    toolCalls: number;
    evidence: Map<string, Evidence>;   // ключ — id: дубли схлопываются сами
    trace: TraceEntry[];
    stop: string | null;               // сюда обёртка пишет "TOOL_BUDGET"
    controller: AbortController;       // чтобы остановить прогон изнутри инструмента
};

export type Limits = { maxToolCalls: number; outputBytes: number };

export type ModelCall = { id: string; name: string; arguments: unknown };

export type ModelReply = {
    calls: ModelCall[];
    report?: unknown;
    inputTokens?: number | null;
    outputTokens?: number | null;
};

export type ModelSpec = {
    provider: "openai" | "scripted";
    id?: string;
    baseUrl?: string;
    replies?: ModelReply[];
};

export type PassState = { counter: number; modelCalls: number };

export type Config = {
    maxTurns: number;        // 25   на этап
    maxToolCalls: number;    // 50   на этап
    maxModelCalls: number;   // 40   на весь проход
    timeoutMs: number;       // 600000 на этап
    outputBytes: number;     // 26000
    system?: string;         // системная инструкция; нет → своя по умолчанию
};

export type StageResult = {
    stop: string;                    // COMPLETE | TURN_BUDGET | TOOL_BUDGET | MODEL_BUDGET | TIME_BUDGET | EMPTY_MODEL_REPLY | MODEL_ERROR
    report: Report | null;           // принятый отчёт или null
    validationErrors: string[];      // по коду на каждый отклонённый отчёт, по порядку
    evidence: Evidence[];
    trace: TraceEntry[];
    calls: number;                   // вызовы инструментов этапа (state.toolCalls)
    turns: number;                   // обращения к модели на этом этапе
    inputTokens: number | null;
    outputTokens: number | null;
    toolsHash: string;
    candidateErrors: string[];
};
