import { describe, expect, it } from "vitest";
import { createRunState, DEFAULT_LIMITS, guard } from "../src/agent/run-state.ts";
import type { Evidence, ToolResult } from "../src/types.ts";

const LIMITS = { maxToolCalls: 2, outputBytes: 100 };
const EV: Evidence = { id: "event:e1", kind: "event", value: { event_id: "e1" } };

const okWithEvidence = (): ToolResult<unknown> => ({ ok: true, data: "hi", evidence: [EV] });

describe("createRunState", () => {
  it("пустое состояние", () => {
    const state = createRunState();
    expect(state.toolCalls).toBe(0);
    expect(state.evidence.size).toBe(0);
    expect(state.trace).toEqual([]);
    expect(state.stop).toBeNull();
    expect(state.controller.signal.aborted).toBe(false);
  });

  it("лимиты по умолчанию из контракта", () => {
    expect(DEFAULT_LIMITS).toEqual({ maxToolCalls: 50, outputBytes: 26000 });
  });
});

describe("guard", () => {
  it("возвращает JSON-строку результата, считает вызов и пишет trace", () => {
    const state = createRunState();
    const run = guard(state, LIMITS, "read_event", okWithEvidence);

    const text = run({});

    expect(typeof text).toBe("string");
    expect(JSON.parse(text)).toEqual(okWithEvidence());
    expect(state.toolCalls).toBe(1);
    expect(state.trace).toEqual([{ name: "read_event", args: {}, result: okWithEvidence() }]);
  });

  it("передаёт args в функцию и в trace", () => {
    const state = createRunState();
    let received: unknown;
    const run = guard(state, LIMITS, "read_file", (args: { path: string }) => {
      received = args;
      return { ok: true, data: null };
    });

    run({ path: "src/search.ts" });

    expect(received).toEqual({ path: "src/search.ts" });
    expect(state.trace[0]?.args).toEqual({ path: "src/search.ts" });
  });

  it("собирает evidence успешных вызовов, дубли по id схлопываются", () => {
    const state = createRunState();
    const run = guard(state, { ...LIMITS, maxToolCalls: 10 }, "read_event", okWithEvidence);

    run({});
    run({});

    expect([...state.evidence.keys()]).toEqual(["event:e1"]);
    expect(state.evidence.get("event:e1")).toEqual(EV);
  });

  it("ошибка инструмента: evidence нет, trace есть", () => {
    const state = createRunState();
    const run = guard(state, LIMITS, "read_file", () => ({ ok: false, error: "NOT_FOUND" }));

    expect(JSON.parse(run({ path: "src/nope.ts" }))).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(state.evidence.size).toBe(0);
    expect(state.trace).toHaveLength(1);
  });

  describe("OUTPUT_LIMIT", () => {
    const LIMIT_RESULT = { ok: false, error: "OUTPUT_LIMIT: request a narrower range", truncated: true };
    const big = (): ToolResult<unknown> => ({ ok: true, data: "x".repeat(200), evidence: [EV] });

    it("большой ответ заменяется целиком, модель получает замену", () => {
      const state = createRunState();
      const text = guard(state, LIMITS, "read_file", big)({});

      expect(JSON.parse(text)).toEqual(LIMIT_RESULT);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMITS.outputBytes);
    });

    it("в trace замена, evidence не собирается", () => {
      const state = createRunState();
      guard(state, LIMITS, "read_file", big)({});

      expect(state.trace[0]?.result).toEqual(LIMIT_RESULT);
      expect(state.evidence.size).toBe(0);
    });

    it("считаются байты UTF-8, а не символы", () => {
      // 40 символов кириллицы = 80 байт, плюс обвязка JSON — больше 100 байт,
      // хотя .length строки меньше 100
      const state = createRunState();
      const cyr = (): ToolResult<unknown> => ({ ok: true, data: "я".repeat(40) });
      const text = guard(state, LIMITS, "read_file", cyr)({});

      expect(JSON.stringify(cyr()).length).toBeLessThan(LIMITS.outputBytes);
      expect(JSON.parse(text)).toEqual(LIMIT_RESULT);
    });

    it("ответ ровно в лимит проходит", () => {
      const state = createRunState();
      const base = JSON.stringify({ ok: true, data: "" }).length;
      const exact = (): ToolResult<unknown> => ({ ok: true, data: "x".repeat(LIMITS.outputBytes - base) });
      const text = guard(state, LIMITS, "read_file", exact)({});

      expect(Buffer.byteLength(text)).toBe(LIMITS.outputBytes);
      expect(JSON.parse(text).ok).toBe(true);
    });
  });

  describe("TOOL_BUDGET", () => {
    it("вызов сверх лимита не выполняется, прогон останавливается", () => {
      const state = createRunState();
      let calls = 0;
      const run = guard(state, LIMITS, "list_files", () => {
        calls++;
        return { ok: true, data: [] };
      });

      run({});
      run({});
      expect(state.stop).toBeNull();
      expect(state.controller.signal.aborted).toBe(false);

      const text = run({});

      expect(calls).toBe(2);
      expect(JSON.parse(text)).toEqual({ ok: false, error: "TOOL_BUDGET" });
      expect(state.stop).toBe("TOOL_BUDGET");
      expect(state.controller.signal.aborted).toBe(true);
    });

    it("бюджет общий для всех инструментов этапа", () => {
      const state = createRunState();
      const a = guard(state, LIMITS, "read_event", okWithEvidence);
      const b = guard(state, LIMITS, "list_files", () => ({ ok: true, data: [] }));

      a({});
      b({});

      expect(JSON.parse(a({})).error).toBe("TOOL_BUDGET");
      expect(state.toolCalls).toBe(2);
    });
  });

  it("исключение в инструменте превращается в TOOL_ERROR и попадает в trace", () => {
    const state = createRunState();
    const run = guard(state, LIMITS, "read_file", () => {
      throw new Error("/home/secret/path exploded");
    });

    const text = run({});

    expect(JSON.parse(text)).toEqual({ ok: false, error: "TOOL_ERROR" });
    expect(text).not.toContain("/home");
    expect(state.trace[0]?.result).toEqual({ ok: false, error: "TOOL_ERROR" });
    expect(state.toolCalls).toBe(1);
  });
});
