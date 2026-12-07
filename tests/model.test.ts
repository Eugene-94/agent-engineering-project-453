import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, Runner, type Model, type ModelRequest, type ModelResponse } from "@openai/agents";
import {
  countingModel,
  createLiveModel,
  EmptyModelReplyError,
  ModelBudgetError,
  ScriptedModel,
} from "../src/agent/model.ts";
import { createRunState } from "../src/agent/run-state.ts";
import { buildTools } from "../src/agent/tools.ts";
import type { ModelReply, PassState, SdkEvent } from "../src/types.ts";

const REQUEST = {} as ModelRequest;
const newPass = (): PassState => ({ counter: 0, modelCalls: 0 });

const CALL_REPLY: ModelReply = {
  calls: [
    { id: "c1", name: "read_event", arguments: {} },
    { id: "c2", name: "read_file", arguments: { path: "src/search.ts", from: 1, to: 8 } },
  ],
};
const REPORT = { incidentKey: "k", title: "t" };
const REPORT_REPLY: ModelReply = { calls: [], report: REPORT };

// Достаём из ответа SDK то, что важно для тестов
type Item = { type: string; callId?: string; name?: string; arguments?: string; content?: { text: string }[] };
const items = (r: ModelResponse) => r.output as unknown as Item[];
const text = (r: ModelResponse) => items(r)[0]?.content?.[0]?.text;

describe("ScriptedModel", () => {
  it("calls → по одному function_call на вызов, arguments строкой", async () => {
    const res = await new ScriptedModel([CALL_REPLY], newPass()).getResponse();

    expect(items(res)).toEqual([
      { type: "function_call", callId: "c1#0", name: "read_event", arguments: "{}", status: "completed" },
      {
        type: "function_call",
        callId: "c2#0",
        name: "read_file",
        arguments: JSON.stringify({ path: "src/search.ts", from: 1, to: 8 }),
        status: "completed",
      },
    ]);
  });

  it("повтор последнего ответа даёт новые callId (иначе SDK не выполнит вызов)", async () => {
    const model = new ScriptedModel([CALL_REPLY], newPass());
    const first = items(await model.getResponse()).map((i) => i.callId);
    const second = items(await model.getResponse()).map((i) => i.callId);

    expect(second).not.toEqual(first);
  });

  it("calls и report вместе → report игнорируется", async () => {
    const res = await new ScriptedModel([{ ...CALL_REPLY, report: REPORT }], newPass()).getResponse();

    expect(items(res).every((i) => i.type === "function_call")).toBe(true);
  });

  it("только report → одно сообщение с отчётом в виде JSON-текста", async () => {
    const res = await new ScriptedModel([REPORT_REPLY], newPass()).getResponse();

    expect(items(res)).toHaveLength(1);
    expect(items(res)[0]?.type).toBe("message");
    expect(JSON.parse(text(res) ?? "")).toEqual(REPORT);
  });

  it("«ложный» report (пустая строка, null) — всё равно отчёт, его отклонит валидация", async () => {
    for (const report of ["", null, 0]) {
      const res = await new ScriptedModel([{ calls: [], report }], newPass()).getResponse();
      expect(items(res)[0]?.type).toBe("message");
    }
  });

  it("пустой calls без report → EmptyModelReplyError", async () => {
    await expect(new ScriptedModel([{ calls: [] }], newPass()).getResponse()).rejects.toBeInstanceOf(
      EmptyModelReplyError,
    );
  });

  it("ответы по очереди, после конца повторяется последний", async () => {
    const model = new ScriptedModel([CALL_REPLY, REPORT_REPLY], newPass());

    expect(items(await model.getResponse())[0]?.type).toBe("function_call");
    expect(items(await model.getResponse())[0]?.type).toBe("message");
    expect(items(await model.getResponse())[0]?.type).toBe("message");
  });

  it("счётчик сквозной: вторая модель с тем же pass продолжает с места первой", async () => {
    const pass = newPass();
    const replies = [CALL_REPLY, REPORT_REPLY];

    await new ScriptedModel(replies, pass).getResponse(); // расследование взяло ответ 0
    const res = await new ScriptedModel(replies, pass).getResponse(); // исправление берёт ответ 1

    expect(items(res)[0]?.type).toBe("message");
    expect(pass.counter).toBe(2);
  });

  it("токены из ответа попадают в usage, неизвестные — 0", async () => {
    const known = await new ScriptedModel([{ ...REPORT_REPLY, inputTokens: 10, outputTokens: 3 }], newPass()).getResponse();
    expect(known.usage.inputTokens).toBe(10);
    expect(known.usage.outputTokens).toBe(3);

    const unknown = await new ScriptedModel([{ ...REPORT_REPLY, inputTokens: null }], newPass()).getResponse();
    expect(unknown.usage.inputTokens).toBe(0);
  });

  it("пустой replies → ошибка, а не undefined", async () => {
    await expect(new ScriptedModel([], newPass()).getResponse()).rejects.toThrow();
  });
});

describe("countingModel", () => {
  // Фейковая внутренняя модель: считает, сколько раз её реально вызвали
  function fakeInner() {
    const inner = {
      calls: 0,
      async getResponse() {
        inner.calls++;
        return { usage: {}, output: [] } as unknown as ModelResponse;
      },
      getStreamedResponse() {
        throw new Error("not used");
      },
    };
    return inner as typeof inner & Model;
  }

  it("пропускает вызовы в пределах лимита и считает их в pass", async () => {
    const inner = fakeInner();
    const pass = newPass();
    const model = countingModel(inner, pass, 2, createRunState());

    await model.getResponse(REQUEST);
    await model.getResponse(REQUEST);

    expect(inner.calls).toBe(2);
    expect(pass.modelCalls).toBe(2);
  });

  it("сверх лимита: MODEL_BUDGET, abort, внутренняя модель не вызывается", async () => {
    const inner = fakeInner();
    const state = createRunState();
    const model = countingModel(inner, newPass(), 2, state);

    await model.getResponse(REQUEST);
    await model.getResponse(REQUEST);
    await expect(model.getResponse(REQUEST)).rejects.toBeInstanceOf(ModelBudgetError);

    expect(inner.calls).toBe(2);
    expect(state.stop).toBe("MODEL_BUDGET");
    expect(state.controller.signal.aborted).toBe(true);
  });

  it("лимит общий на проход: два этапа с одним pass", async () => {
    const pass = newPass();
    const investigation = countingModel(fakeInner(), pass, 2, createRunState());
    const repairState = createRunState();
    const repair = countingModel(fakeInner(), pass, 2, repairState);

    await investigation.getResponse(REQUEST);
    await investigation.getResponse(REQUEST);

    await expect(repair.getResponse(REQUEST)).rejects.toBeInstanceOf(ModelBudgetError);
    expect(repairState.stop).toBe("MODEL_BUDGET");
  });
});

describe("createLiveModel", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.MODEL_API_KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = saved;
  });

  it("без ключа — понятная ошибка до обращения к сети", () => {
    delete process.env.MODEL_API_KEY;
    expect(() => createLiveModel({ provider: "openai" })).toThrow();
  });

  it("с ключом создаётся без сети", async () => {
    process.env.MODEL_API_KEY = "test-key";
    const model = await createLiveModel({ provider: "openai", id: "deepseek-chat" });
    expect(typeof model.getResponse).toBe("function");
  });
});

// Проверка, что SDK понимает наш формат output: настоящий Runner + наши инструменты.
// Это заготовка для пункта D — там то же самое, плюс бюджеты и валидация.
describe("ScriptedModel внутри SDK Runner", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sdk-"));
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, "src/search.ts"), "export const search = 1;\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const event = { event_id: "e1" } as SdkEvent;

  it("вызывает инструменты, собирает evidence и отдаёт отчёт текстом", async () => {
    const state = createRunState();
    const model = new ScriptedModel([CALL_REPLY, REPORT_REPLY], newPass());
    const agent = new Agent({ name: "investigator", model, tools: buildTools(event, dir, state) });

    const result = await new Runner({ tracingDisabled: true }).run(agent, "investigate", { maxTurns: 5 });

    expect(JSON.parse(String(result.finalOutput))).toEqual(REPORT);
    expect(state.trace.map((t) => t.name)).toEqual(["read_event", "read_file"]);
    expect([...state.evidence.keys()]).toEqual([
      "event:e1",
      expect.stringMatching(/^source:src\/search\.ts:1-8:[0-9a-f]{12}$/),
    ]);
  });

  it("зацикленная модель упирается в maxTurns", async () => {
    const state = createRunState();
    const loop: ModelReply = { calls: [{ id: "c1", name: "list_files", arguments: {} }] };
    const agent = new Agent({
      name: "investigator",
      model: new ScriptedModel([loop], newPass()),
      tools: buildTools(event, dir, state),
    });

    await expect(new Runner({ tracingDisabled: true }).run(agent, "investigate", { maxTurns: 3 })).rejects.toThrow(
      /max turns/i,
    );
    expect(state.toolCalls).toBe(3);
  });
});
