import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildIncidentKey } from "../src/incident.ts";
import { ingest } from "../src/operations/ingest.ts";

const FIXTURE = readFileSync("tests/fixtures/events.jsonl", "utf8");
const LINES = FIXTURE.split("\n").filter(Boolean);
const first = () => JSON.parse(LINES[0] ?? "{}");

// Короткое событие из примера контракта
const event = (id: string, extra: object = {}) =>
  JSON.stringify({
    event_id: id,
    release: "r1",
    tags: { route: "/api/search", run_id: "run-1" },
    exception: {
      values: [
        {
          type: "Error",
          value: "Missing required search parameter q",
          stacktrace: { frames: [{ filename: "/app/src/search.ts", function: "searchProducts", lineno: 7, in_app: true }] },
        },
      ],
    },
    ...extra,
  });

describe("ingest", () => {
  it("настоящие события: 3 инцидента по маршрутам, все 9 событий учтены", () => {
    const { incidents, rejected } = ingest(FIXTURE);

    expect(rejected).toEqual([]);
    expect(incidents.map((i) => i.route).sort()).toEqual(["/api/cart", "/api/orders", "/api/search"]);
    expect(incidents.reduce((n, i) => n + i.events.length, 0)).toBe(9);
  });

  it("инцидент: key, route, type, message и сами события целиком", () => {
    const { incidents } = ingest(LINES[0] ?? "");
    const original = first();

    expect(incidents).toEqual([
      {
        key: buildIncidentKey(original),
        route: original.tags.route,
        type: original.exception.values[0].type,
        message: original.exception.values[0].value,
        events: [original],
      },
    ]);
  });

  it("повтор event_id учитывается один раз", () => {
    const { incidents } = ingest([event("e1"), event("e1"), event("e2")].join("\n"));

    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.events.map((e) => e.event_id)).toEqual(["e1", "e2"]);
  });

  it("id, время, попытка и релиз не создают новую группу", () => {
    const { incidents } = ingest(
      [event("e1"), event("e2", { release: "r2", timestamp: 5, tags: { route: "/api/search", run_id: "other" } })].join("\n"),
    );
    expect(incidents).toHaveLength(1);
  });

  it("повреждённая строка в rejected, остальные события на месте", () => {
    const { incidents, rejected } = ingest([event("e1"), "{not json", event("e2")].join("\n"));

    expect(rejected).toEqual([{ line: 2, error: "INVALID_JSON" }]);
    expect(incidents[0]?.events).toHaveLength(2);
  });

  it("пустые строки пропускаются, но номер line считается по исходному тексту", () => {
    const { rejected } = ingest(["", event("e1"), "", "oops", ""].join("\n"));
    expect(rejected).toEqual([{ line: 4, error: "INVALID_JSON" }]);
  });

  it("JSON не того вида и событие без in_app-кадров — в rejected", () => {
    const noInApp = JSON.stringify({ event_id: "e9", exception: { values: [{ type: "Error" }] } });
    const { incidents, rejected } = ingest(["42", '"text"', "[]", '{"no_id":1}', noInApp].join("\n"));

    expect(incidents).toEqual([]);
    expect(rejected).toEqual([
      { line: 1, error: "INVALID_EVENT" },
      { line: 2, error: "INVALID_EVENT" },
      { line: 3, error: "INVALID_EVENT" },
      { line: 4, error: "INVALID_EVENT" },
      { line: 5, error: "NO_IN_APP_FRAME" },
    ]);
  });

  it("filters.runId и filters.release отсекают чужие события", () => {
    const events = [
      event("e1"),
      event("e2", { tags: { route: "/api/search", run_id: "run-2" } }),
      event("e3", { release: "r2" }),
    ].join("\n");

    const byRun = ingest(events, { runId: "run-1" });
    expect(byRun.incidents[0]?.events.map((e) => e.event_id)).toEqual(["e1", "e3"]);

    const byRelease = ingest(events, { release: "r2" });
    expect(byRelease.incidents[0]?.events.map((e) => e.event_id)).toEqual(["e3"]);
  });

  it("пустой вход — пустой результат", () => {
    expect(ingest("")).toEqual({ incidents: [], rejected: [] });
  });
});
