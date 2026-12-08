import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configFrom, DEFAULT_CONFIG } from "../src/agent/run-state.ts";
import { buildIncidentKey } from "../src/incident.ts";
import { runInvestigate, type InvestigateInput } from "../src/operations/investigate.ts";
import { runTools } from "../src/operations/tools.ts";
import type { Config, ModelReply, SdkEvent } from "../src/types.ts";

const SEARCH_TS = "export const search = () => [];\n";
const EVENT = {
  event_id: "e1",
  release: "rel-1",
  tags: { route: "/api/search" },
  exception: {
    values: [
      {
        type: "Error",
        value: "Missing required search parameter q",
        stacktrace: { frames: [{ filename: "/app/src/search.ts", function: "searchProducts", lineno: 1, in_app: true }] },
      },
    ],
  },
} as SdkEvent;
const KEY = buildIncidentKey(EVENT);
const REPOSITORY = { files: { "src/search.ts": SEARCH_TS } };

const READ_EVENT: ModelReply = { calls: [{ id: "c1", name: "read_event", arguments: {} }] };
const READ_FILE: ModelReply = { calls: [{ id: "c2", name: "read_file", arguments: { path: "src/search.ts" } }] };

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "inv-op-"));
});
afterEach(() => rmSync(workDir, { recursive: true, force: true }));

// id исходника берём так же, как автопроверка: из ответа операции tools для того же файла
async function sourceId(): Promise<string> {
  const res = await runTools(
    { repository: REPOSITORY, event: EVENT, calls: [{ name: "read_file", arguments: { path: "src/search.ts" } }] },
    workDir,
  );
  if ("error" in res) throw new Error(res.error);
  const first = res.results[0];
  if (!first?.ok || !first.evidence?.[0]) throw new Error("no evidence");
  return first.evidence[0].id;
}

const report = (refs: string[]) => ({
  incidentKey: KEY,
  title: "Поиск не находит параметр q",
  facts: [{ claim: "Сервер не получил q", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт другое имя параметра", refs, check: "Сравнить клиент и сервер" }],
  questions: [],
  action: "Проверить клиент",
});

const scripted = (replies: ModelReply[], extra: Partial<InvestigateInput> = {}): InvestigateInput => ({
  repository: REPOSITORY,
  event: EVENT,
  model: { provider: "scripted", replies },
  ...extra,
});

async function ok(input: InvestigateInput) {
  const result = await runInvestigate(input, workDir);
  if ("error" in result) throw new Error(`unexpected error ${result.error}`);
  return result;
}

describe("runInvestigate (/check investigate)", () => {
  it("скриптовая модель: read_event → read_file → отчёт → COMPLETE, mode=mock", async () => {
    const id = await sourceId();

    const result = await ok(scripted([READ_EVENT, READ_FILE, { calls: [], report: report([id]) }]));

    expect(result.mode).toBe("mock");
    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual([]);
    expect(result.report?.incidentKey).toBe(KEY);
    expect(result.evidence.map((e) => e.id)).toEqual(["event:e1", id]);
    expect(result.toolsHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("зацикленная модель, maxToolCalls: 2 → TOOL_BUDGET", async () => {
    const result = await ok(scripted([READ_EVENT], { config: { maxToolCalls: 2 } }));

    expect(result.stop).toBe("TOOL_BUDGET");
    expect(result.calls).toBe(2);
  });

  it("зацикленная модель, maxTurns: 3 → TURN_BUDGET", async () => {
    const result = await ok(scripted([READ_EVENT], { config: { maxTurns: 3 } }));

    expect(result.stop).toBe("TURN_BUDGET");
    expect(result.turns).toBe(3);
  });

  it("ссылка на непрочитанный исходник → UNKNOWN_EVIDENCE в validationErrors", async () => {
    const bad = report(["source:src/cart.ts:1-80:000000000000"]);
    const result = await ok(scripted([READ_EVENT, { calls: [], report: bad }], { config: { maxTurns: 3 } }));

    expect(result.validationErrors).toContain("UNKNOWN_EVIDENCE");
    expect(result.report).toBeNull();
  });

  it("событие без in_app-кадра → NO_IN_APP_FRAME, копия не создаётся", async () => {
    const event = { ...EVENT, exception: { values: [] } } as SdkEvent;

    expect(await runInvestigate(scripted([READ_EVENT], { event }), workDir)).toEqual({ error: "NO_IN_APP_FRAME" });
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("openai без MODEL_API_KEY → MODEL_UNAVAILABLE, копия не создаётся", async () => {
    const saved = process.env.MODEL_API_KEY;
    delete process.env.MODEL_API_KEY;
    try {
      const result = await runInvestigate(scripted([], { model: { provider: "openai", id: "deepseek-chat" } }), workDir);
      expect(result).toEqual({ error: "MODEL_UNAVAILABLE" });
      expect(readdirSync(workDir)).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.MODEL_API_KEY = saved;
    }
  });

  it("ref не совпал с release → SOURCE_REF_MISMATCH", async () => {
    const result = await runInvestigate(scripted([READ_EVENT], { repository: { ...REPOSITORY, ref: "other" } }), workDir);

    expect(result).toEqual({ error: "SOURCE_REF_MISMATCH" });
  });

  it("рабочая копия удаляется после прогона", async () => {
    await ok(scripted([READ_EVENT], { config: { maxTurns: 2 } }));

    expect(readdirSync(workDir)).toEqual([]);
  });

  it("кривой config игнорируется, этап идёт с умолчаниями", async () => {
    const config = { maxTurns: -1, maxToolCalls: "abc" } as unknown as Partial<Config>;
    const id = await sourceId();
    const result = await ok(scripted([READ_EVENT, READ_FILE, { calls: [], report: report([id]) }], { config }));

    expect(result.stop).toBe("COMPLETE");
  });
});

describe("configFrom", () => {
  it("нет конфига → DEFAULT_CONFIG", () => {
    expect(configFrom(undefined)).toEqual(DEFAULT_CONFIG);
  });

  it("берёт только положительные целые и непустой system", () => {
    expect(configFrom({ maxTurns: 3, maxToolCalls: 0, timeoutMs: 1.5, outputBytes: "9", system: "be brief" })).toEqual({
      ...DEFAULT_CONFIG,
      maxTurns: 3,
      system: "be brief",
    });
    expect(configFrom({ system: "  " })).not.toHaveProperty("system");
  });
});
