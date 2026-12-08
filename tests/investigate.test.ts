import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Model } from "@openai/agents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { investigate } from "../src/agent/investigate.ts";
import { ScriptedModel } from "../src/agent/model.ts";
import { DEFAULT_CONFIG } from "../src/agent/run-state.ts";
import { readFile } from "../src/tools/file-reader.ts";
import type { Config, ModelReply, SdkEvent } from "../src/types.ts";

const KEY = "key-1";
const EVENT = { event_id: "e1", tags: { route: "/api/search" } } as SdkEvent;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "inv-"));
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src/search.ts"), "export const search = () => [];\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// id исходника берём так же, как автопроверка: читаем файл тем же readFile
function sourceId(): string {
  const r = readFile(dir, { path: "src/search.ts" });
  if (!r.ok) throw new Error("fixture broken");
  return r.evidence?.[0]?.id ?? "";
}

// Запуск investigate со скриптовой моделью: в тесте задаём только сценарий и, если надо, конфиг
async function runScript(replies: ModelReply[], config: Partial<Config> = {}) {
  const pass = { counter: 0, modelCalls: 0 };
  return investigate({
    event: EVENT,
    dir,
    incidentKey: KEY,
    model: new ScriptedModel(replies, pass),
    pass,
    config: { ...DEFAULT_CONFIG, ...config },
  });
}

const goodReport = () => ({
  incidentKey: KEY,
  title: "Сервер не находит параметр",
  facts: [{ claim: "Ошибка в поиске", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Поиск читает не тот параметр", refs: [sourceId()], check: "Сравнить с клиентом" }],
  questions: [],
  action: "Проверить клиент",
});

const READ_EVENT: ModelReply = { calls: [{ id: "c1", name: "read_event", arguments: {} }] };
const READ_FILE: ModelReply = { calls: [{ id: "c2", name: "read_file", arguments: { path: "src/search.ts" } }] };

describe("investigate", () => {
  it("счастливый путь: read_event → read_file → отчёт → COMPLETE", async () => {
    const report = goodReport();

    const result = await runScript([READ_EVENT, READ_FILE, { calls: [], report }]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual([]);
    expect(result.report).toEqual(report);
    expect(result.evidence.map((e) => e.id)).toEqual(["event:e1", sourceId()]);
    expect(result.trace.map((t) => t.name)).toEqual(["read_event", "read_file"]);
    expect(result.trace[1]?.args).toEqual({ path: "src/search.ts" });
    expect(result.calls).toBe(2);
    expect(result.turns).toBe(3);
    expect(result.inputTokens).toBeNull();
    expect(result.outputTokens).toBeNull();
  });

  it("turns считаются только за этот этап, если pass уже использовали", async () => {
    const pass = { counter: 0, modelCalls: 5 }; // как будто до этого был другой этап
    const result = await investigate({
      event: EVENT,
      dir,
      incidentKey: KEY,
      model: new ScriptedModel([READ_EVENT, READ_FILE, { calls: [], report: goodReport() }], pass),
      pass,
      config: DEFAULT_CONFIG,
    });

    expect(result.turns).toBe(3);
    expect(pass.modelCalls).toBe(8);
  });
});

describe("investigate: повтор при отклонённом отчёте", () => {
  // ссылка на файл, которого модель не читала
  const badRef = () => ({ ...goodReport(), facts: [{ claim: "x", refs: ["source:src/cart.ts:1-80:zzz"] }] });
  // нет факта со ссылкой на событие
  const noEvent = () => ({ ...goodReport(), facts: [{ claim: "x", refs: [sourceId()] }] });

  it("плохой отчёт → модель получает отказ → хороший отчёт принят", async () => {
    const result = await runScript([READ_EVENT, READ_FILE, { calls: [], report: badRef() }, { calls: [], report: goodReport() }]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual(["UNKNOWN_EVIDENCE"]);
    expect(result.report).toEqual(goodReport());
    expect(result.turns).toBe(4);
    // evidence из первой попытки доступны во второй: файл заново не читали
    expect(result.calls).toBe(2);
  });

  it("ответ не JSON → INVALID_REPORT, затем исправление", async () => {
    const result = await runScript([READ_EVENT, READ_FILE, { calls: [], report: "просто текст" }, { calls: [], report: goodReport() }]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual(["INVALID_REPORT"]);
  });

  it("несколько отказов копятся по порядку", async () => {
    const result = await runScript([
      READ_EVENT,
      READ_FILE,
      { calls: [], report: noEvent() },
      { calls: [], report: badRef() },
      { calls: [], report: goodReport() },
    ]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual(["EVENT_EVIDENCE_REQUIRED", "UNKNOWN_EVIDENCE"]);
    expect(result.turns).toBe(5);
  });

  it("модель не исправляется → TURN_BUDGET, бюджет ходов общий на все попытки", async () => {
    // последний ответ повторяется: ходы 3, 4, 5 — плохие отчёты
    const result = await runScript([READ_EVENT, READ_FILE, { calls: [], report: badRef() }], { maxTurns: 5 });

    expect(result.stop).toBe("TURN_BUDGET");
    expect(result.report).toBeNull();
    expect(result.validationErrors).toEqual(["UNKNOWN_EVIDENCE", "UNKNOWN_EVIDENCE", "UNKNOWN_EVIDENCE"]);
    expect(result.turns).toBe(5);
    expect(result.evidence).toHaveLength(2);
  });

  it("в повторной попытке модель видит историю, код отказа и доступные id", async () => {
    const pass = { counter: 0, modelCalls: 0 };
    const scripted = new ScriptedModel(
      [READ_EVENT, READ_FILE, { calls: [], report: badRef() }, { calls: [], report: goodReport() }],
      pass,
    );
    // обёртка запоминает, что SDK отправил модели на каждом ходу
    const inputs: unknown[] = [];
    const spy: Model = {
      getResponse(request) {
        inputs.push(request.input);
        return scripted.getResponse();
      },
      getStreamedResponse() {
        throw new Error("not used");
      },
    };

    await investigate({ event: EVENT, dir, incidentKey: KEY, model: spy, pass, config: DEFAULT_CONFIG });

    const retryInput = inputs[3];
    expect(Array.isArray(retryInput)).toBe(true);
    const items = retryInput as { role?: string; content?: unknown }[];
    const last = items.at(-1);
    expect(last?.role).toBe("user");
    expect(String(last?.content)).toContain("UNKNOWN_EVIDENCE");
    expect(String(last?.content)).toContain("event:e1");
    expect(String(last?.content)).toContain(sourceId());
    // история первой попытки тоже передана: там есть вызов read_file
    expect(JSON.stringify(items)).toContain("read_file");
  });
});
