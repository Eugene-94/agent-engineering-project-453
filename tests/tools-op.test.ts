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
    // /check tools работает с правами исправления: write_file есть, путь в .github запрещён
    expect(result.results[1]).toEqual({ ok: false, error: "PATH_DENIED" });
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

  it("write_file меняет файл: read_file видит новое содержимое, свидетельство другое", async () => {
    const before = await ok(input([{ name: "read_file", arguments: { path: "src/search.ts" } }]));
    const result = await ok(
      input([
        { name: "write_file", arguments: { path: "src/search.ts", content: "export const search = () => [1];\n" } },
        { name: "read_file", arguments: { path: "src/search.ts" } },
      ]),
    );

    expect(result.results[0]).toEqual({ ok: true, data: { written: "src/search.ts" } });
    expect(result.results[1]).toMatchObject({ ok: true, data: { lines: ["export const search = () => [1];", ""] } });
    const id = (r: (typeof result.results)[number]) => (r.ok ? r.evidence?.[0]?.id : undefined);
    expect(id(result.results[1]!)).not.toBe(id(before.results[0]!));
  });

  it("changedFiles: изменённые и новые файлы с содержимым с диска", async () => {
    const result = await ok(
      input([
        { name: "write_file", arguments: { path: "public/api.js", content: "fixed\n" } },
        { name: "write_file", arguments: { path: "tests/regression/search.test.ts", content: "test\n" } },
        { name: "write_file", arguments: { path: "src/search.ts", content: "export const search = () => [];\n" } },
        { name: "write_file", arguments: { path: "src/telemetry.ts", content: "off" } },
      ]),
    );

    expect(result.results.map((r) => (r.ok ? "ok" : r.error))).toEqual(["ok", "ok", "ok", "PATH_DENIED"]);
    // src/search.ts записан тем же содержимым — это не изменение
    expect(result.changedFiles).toEqual({
      "public/api.js": "fixed\n",
      "tests/regression/search.test.ts": "test\n",
    });
  });

  it("write_file с плохими аргументами — INVALID_ARGS, операция не падает", async () => {
    const result = await ok(
      input([
        { name: "write_file", arguments: { path: "src/a.ts", content: 42 } },
        { name: "write_file", arguments: { path: null, content: "x" } },
        { name: "write_file" },
      ]),
    );
    expect(result.results).toEqual(Array(3).fill({ ok: false, error: "INVALID_ARGS" }));
    expect(result.changedFiles).toEqual({});
  });

  it("существующий тест не переписать (PATH_DENIED), новый рядом — можно", async () => {
    const existing = "export const old = 1;\n";
    const files = { "src/search.ts": "export const search = () => [];\n", "tests/application.test.ts": existing };
    const result = await ok(
      input(
        [
          { name: "write_file", arguments: { path: "tests/application.test.ts", content: "gone\n" } },
          { name: "write_file", arguments: { path: "tests/new.test.ts", content: "v1\n" } },
          { name: "write_file", arguments: { path: "tests/new.test.ts", content: "v2\n" } },
          { name: "read_file", arguments: { path: "tests/application.test.ts" } },
        ],
        { repository: { files } },
      ),
    );
    expect(result.results[0]).toEqual({ ok: false, error: "PATH_DENIED" });
    expect(result.results[1]).toEqual({ ok: true, data: { written: "tests/new.test.ts" } });
    expect(result.results[2]).toEqual({ ok: true, data: { written: "tests/new.test.ts" } });
    expect(result.results[3]).toMatchObject({ ok: true, data: { lines: ["export const old = 1;", ""] } });
    expect(result.changedFiles).toEqual({ "tests/new.test.ts": "v2\n" });
  });

  it("неизвестные инструменты и имена из Object.prototype — TOOL_DENIED", async () => {
    const result = await ok(input([{ name: "run_shell" }, { name: "constructor" }, { name: "toString" }]));
    expect(result.results).toEqual(Array(3).fill({ ok: false, error: "TOOL_DENIED" }));
  });

  it("run_checks без package.json — APPLICATION_SETUP_FAILED, а не провал проверок", async () => {
    const result = await ok(input([{ name: "run_checks", arguments: {} }]));
    expect(result.results[0]).toEqual({ ok: false, error: "APPLICATION_SETUP_FAILED" });
  });

  it("verify_app доступен; маршрут, который проверка не знает, — UNSUPPORTED_ROUTE", async () => {
    const event = { ...EVENT, tags: { route: "/api/foo" } } as SdkEvent;
    const result = await ok(input([{ name: "verify_app" }], { event }));
    expect(result.results).toEqual([{ ok: false, error: "UNSUPPORTED_ROUTE" }]);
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
