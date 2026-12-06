import type { SdkEvent, ToolResult } from "../types.ts";

export function readEvent(event: SdkEvent): ToolResult<SdkEvent> {
    return {
        ok: true,
        data: event,
        evidence: [{
            id: `event:${ event.event_id }`,
            kind: 'event',
            value: event,
        }],
    };
}
