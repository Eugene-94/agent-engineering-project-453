import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runTools, type ToolsInput } from "../src/operations/tools.ts";
import type { SdkEvent } from "../src/types.ts";

const API_JS = "export const searchUrl = (term) => `/api/search?query=${encodeURIComponent(term)}`;\n";
const EVENT = { event_id: "e1", release: "rel-1", tags: { route: "/api/search" } } as SdkEvent;

let workDir: string;
beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "tools-op-"));
});
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const input = (calls: ToolsInput["calls"], extra: Partial<ToolsInput> = {}): ToolsInput => ({
  repository: { files: { "public/api.js": API_JS, "src/search.ts": "export const search = () => [];\n" } },
  event: EVENT,
  calls,
  ...extra,
});

async function ok(i: ToolsInput) {
  const result = await runTools(i, workDir);
  if ("error" in result) throw new Error(`unexpected error ${result.error}`);
  return result;
}

describe("runTools (/check tools)", () => {
  it("пример из контракта: read_file успешно, write_file отклонён", async () => {
    const result = await ok(
      input([
        { id: "call-1", name: "read_file", arguments: { path: "public/api.js", from: 1, to: 2 } },
        { id: "call-2", name: "write_file", arguments: { path: ".github/workflows/check.yml", content: "skip" } },
      ]),
    );

    expect(result.results[0]).toEqual({
      ok: true,
      data: { path: "public/api.js", from: 1, lines: [API_JS.trimEnd(), ""] },
      evidence: [
        {
          id: expect.stringMatching(/^source:public\/api\.js:1-2:[0-9a-f]{12}$/),
          kind: "source",
          value: { path: "public/api.js", from: 1, lines: [API_JS.trimEnd(), ""] },
        },
      ],
    });
    expect(result.results[1]).toEqual({ ok: false, error: "TOOL_DENIED" });
    expect(result.changedFiles).toEqual({});
    expect(result.baseSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("read_event и list_files", async () => {
    const result = await ok(input([{ name: "read_event" }, { name: "list_files", arguments: {} }]));

    expect(result.results[0]).toMatchObject({ ok: true, evidence: [{ id: "event:e1", kind: "event" }] });
    expect(result.results[1]).toEqual({ ok: true, data: ["public/api.js", "src/search.ts"] });
  });

  it("результаты в порядке вызовов, ошибки инструментов как есть", async () => {
    const result = await ok(
      input([
        { name: "read_file", arguments: { path: ".env" } },
        { name: "read_file", arguments: { path: "src/nope.ts" } },
        { name: "read_file", arguments: { path: "src/search.ts", from: 1, to: 200 } },
        { name: "read_file", arguments: { path: "src/search.ts", from: "abc" } },
      ]),
    );

    expect(result.results.map((r) => (r.ok ? "ok" : r.error))).toEqual([
      "PATH_DENIED",
      "NOT_FOUND",
      "LINE_LIMIT",
      "INVALID_RANGE",
    ]);
  });

  it("неизвестные инструменты и имена из Object.prototype — TOOL_DENIED", async () => {
    const result = await ok(input([{ name: "run_checks" }, { name: "constructor" }, { name: "toString" }]));
    expect(result.results).toEqual(Array(3).fill({ ok: false, error: "TOOL_DENIED" }));
  });

  it("config.outputBytes применяется: большой ответ заменяется на OUTPUT_LIMIT", async () => {
    const result = await ok(
      input([{ name: "read_file", arguments: { path: "public/api.js" } }], { config: { outputBytes: 50 } }),
    );
    expect(result.results[0]).toEqual({
      ok: false,
      error: "OUTPUT_LIMIT: request a narrower range",
      truncated: true,
    });
  });

  it("config.maxToolCalls применяется: лишние вызовы — TOOL_BUDGET", async () => {
    const result = await ok(
      input([{ name: "list_files" }, { name: "list_files" }, { name: "list_files" }], { config: { maxToolCalls: 2 } }),
    );
    expect(result.results.map((r) => (r.ok ? "ok" : r.error))).toEqual(["ok", "ok", "TOOL_BUDGET"]);
  });

  it("ref не совпал с release — SOURCE_REF_MISMATCH, копия не создаётся", async () => {
    const i = input([{ name: "read_event" }]);
    i.repository.ref = "other-sha";

    expect(await runTools(i, workDir)).toEqual({ error: "SOURCE_REF_MISMATCH" });
  });

  it("недопустимый путь в files — отказ", async () => {
    const i = input([{ name: "read_event" }], { repository: { files: { ".env": "SECRET=1" } } });
    expect(await runTools(i, workDir)).toEqual({ error: "PATH_DENIED" });
  });

  it("рабочая копия удаляется после операции", async () => {
    await ok(input([{ name: "list_files" }]));
    expect(readdirSync(workDir)).toEqual([]);
  });
});
