import { createHash } from "node:crypto";
import type { SdkEvent } from "./types.ts";

export function buildIncidentKey(event: SdkEvent): string {

    const frames = event.exception?.values?.map(val => val.stacktrace?.frames ?? []).flat() ?? [];
    const inAppFrames = frames.filter(f => f.in_app);

    const lastInAppFrame = inAppFrames.at(-1);

    if (!lastInAppFrame) {
        throw Error('event has no in_app frames');
    }

    const type = (event.exception?.values ?? [])[0]?.type ?? '';
    const filename = prepareFileName(lastInAppFrame.filename ?? '');
    const func = lastInAppFrame.function ?? '';
    const route = event.tags?.route ?? '';

    const key = [route, type, filename, func].join('|');

    return createHash('sha256').update(key).digest('hex');
}

function prepareFileName(raw: string): string {
    const marker = '/src/';
    const i = raw.lastIndexOf(marker);
    if (i === -1) return raw;
    return raw.slice(i + marker.length);
}
