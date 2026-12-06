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
