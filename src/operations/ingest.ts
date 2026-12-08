import { buildIncidentKey } from "../incident.ts";
import type { SdkEvent } from "../types.ts";

export type Incident = { key: string; route: string; type: string; message: string; events: SdkEvent[] };
export type Rejected = { line: number; error: string };
export type IngestResult = { incidents: Incident[]; rejected: Rejected[] };
export type IngestFilters = { runId?: string; release?: string };

/**
 * Разбирает JSONL с событиями Sentry и группирует их в инциденты по incidentKey.
 * Повреждённая строка попадает в rejected и не мешает остальным.
 */
export function ingest(events: string, filters: IngestFilters = {}): IngestResult {
  const groups = new Map<string, Incident>();
  const seen = new Set<string>();
  const rejected: Rejected[] = [];

  // Номер строки — в исходном тексте, с 1, пустые строки тоже считаются
  events.split("\n").forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "") return;

    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      rejected.push({ line, error: "INVALID_JSON" });
      return;
    }

    if (!isEvent(event)) {
      rejected.push({ line, error: "INVALID_EVENT" });
      return;
    }

    if (filters.runId !== undefined && event.tags?.run_id !== filters.runId) return;
    if (filters.release !== undefined && event.release !== filters.release) return;

    // Один event_id учитывается один раз
    if (seen.has(event.event_id)) return;

    let key: string;
    try {
      key = buildIncidentKey(event);
    } catch {
      rejected.push({ line, error: "NO_IN_APP_FRAME" });
      return;
    }
    seen.add(event.event_id);

    const group = groups.get(key);
    if (group) {
      group.events.push(event);
      return;
    }

    // type и message — из того же исключения, по которому строится ключ
    const exception = event.exception?.values?.[0];
    groups.set(key, {
      key,
      route: event.tags?.route ?? "",
      type: exception?.type ?? "",
      message: exception?.value ?? "",
      events: [event],
    });
  });

  return { incidents: [...groups.values()], rejected };
}

function isEvent(value: unknown): value is SdkEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { event_id?: unknown }).event_id === "string"
  );
}
