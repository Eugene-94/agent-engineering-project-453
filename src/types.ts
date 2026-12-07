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
