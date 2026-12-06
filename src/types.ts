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
