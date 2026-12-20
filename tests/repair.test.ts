import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Model } from "@openai/agents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { investigate } from "../src/agent/investigate.ts";
import { ScriptedModel } from "../src/agent/model.ts";
import { repair, repairTask, type RepairArgs } from "../src/agent/repair.ts";
import { createRunState, DEFAULT_CONFIG } from "../src/agent/run-state.ts";
import type { AcceptResult } from "../src/agent/stage.ts";
import { buildTools, toolsHash } from "../src/agent/tools.ts";
import type { Report } from "../src/agent/report.ts";
import { readFile } from "../src/tools/file-reader.ts";
import type { Config, Evidence, ModelReply, PassState, SdkEvent } from "../src/types.ts";
import { baseFiles } from "../src/workspace.ts";

const KEY = "key-1";
const EVENT = { event_id: "e1", tags: { route: "/api/search" } } as SdkEvent;
const OLD_TEST = "export const old = 1;\n";

let root: string;
let app: string;
let baseSha: string;

const put = (p: string, content: string) => {
  mkdirSync(path.dirname(path.join(app, p)), { recursive: true });
  writeFileSync(path.join(app, p), content);
};
const read = (p: string) => readFileSync(path.join(app, p), "utf8");

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "repair-"));
  app = path.join(root, "app");
  put("src/search.ts", "export const search = () => [];\n");
  put("public/api.js", "export const searchUrl = (q) => `/api/search?q=${q}`;\n");
  put("tests/application.test.ts", OLD_TEST);
  put("tests/helpers/server.ts", "export const start = 1;\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: app, encoding: "utf8" });
  git("init", "--quiet");
  git("add", "--all");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");
  baseSha = git("rev-parse", "HEAD").trim();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function sourceId(p = "src/search.ts"): string {
  const r = readFile(app, { path: p });
  if (!r.ok) throw new Error("fixture broken");
  return r.evidence?.[0]?.id ?? "";
}

// Свидетельства, которые как будто собрало расследование
const investigationEvidence = (): Evidence[] => [
  { id: "event:e1", kind: "event", value: EVENT },
  { id: sourceId(), kind: "source", value: {} },
];

const investigationReport = (): Report => ({
  incidentKey: KEY,
  title: "Поиск читает не тот параметр",
  facts: [{ claim: "Ошибка в поиске", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт q, сервер ждёт query", refs: [sourceId()], check: "Сравнить" }],
  questions: [],
  action: "Исправить параметр",
});

// Отчёт исправления: ссылается на свидетельства расследования, сам ничего не читал
const repairReport = (refs = ["event:e1", sourceId()]) => ({
  incidentKey: KEY,
  title: "Сервер читает параметр клиента",
  facts: [{ claim: "Ошибка в поиске", refs: [refs[0]] }],
  hypotheses: [{ claim: "Параметр не совпадал", refs: refs.slice(1), check: "Регрессионный тест" }],
  questions: [],
  action: "Изменён src/search.ts, добавлен tests/search-url.test.ts",
});

const WRITE_TEST: ModelReply = {
  calls: [{ id: "w1", name: "write_file", arguments: { path: "tests/search-url.test.ts", content: "new test\n" } }],
};
const WRITE_FIX: ModelReply = {
  calls: [{ id: "w2", name: "write_file", arguments: { path: "src/search.ts", content: "export const search = () => [1];\n" } }],
};

function args(model: Model, pass: PassState, config: Partial<Config> = {}, extra: Partial<RepairArgs> = {}): RepairArgs {
  return {
    event: EVENT,
    dir: app,
    incidentKey: KEY,
    model,
    pass,
    config: { ...DEFAULT_CONFIG, ...config },
    baseSha,
    investigation: { report: investigationReport(), evidence: investigationEvidence() },
    ...extra,
  };
}

async function runScript(replies: ModelReply[], config: Partial<Config> = {}, extra: Partial<RepairArgs> = {}) {
  const pass = { counter: 0, modelCalls: 0 };
  return repair(args(new ScriptedModel(replies, pass), pass, config, extra));
}

describe("repair: этап исправления", () => {
  it("пишет тест и исправление, отчёт ссылается на свидетельства расследования → COMPLETE", async () => {
    const report = repairReport();
    const result = await runScript([WRITE_TEST, WRITE_FIX, { calls: [], report }]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.report).toEqual(report);
    expect(result.validationErrors).toEqual([]);
    expect(result.trace.map((t) => t.name)).toEqual(["write_file", "write_file"]);
    expect(result.calls).toBe(2);
    expect(result.turns).toBe(3);
    expect(read("tests/search-url.test.ts")).toBe("new test\n");
    expect(read("src/search.ts")).toBe("export const search = () => [1];\n");
  });

  it("evidence этапа — только его собственные: свидетельства расследования туда не копируются", async () => {
    const result = await runScript([WRITE_TEST, { calls: [], report: repairReport() }]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.evidence).toEqual([]);
  });

  it("исходник читать не обязательно: SOURCE_EVIDENCE_REQUIRED только у расследования", async () => {
    const pass = { counter: 0, modelCalls: 0 };
    // расследование, которое видело только событие (так бывает в скриптах с неизвестным хешем)
    const onlyEvent = { report: investigationReport(), evidence: [investigationEvidence()[0]!] };
    const report = { ...repairReport(["event:e1", "event:e1"]) };
    const result = await repair(
      args(new ScriptedModel([WRITE_TEST, { calls: [], report }], pass), pass, {}, { investigation: onlyEvent }),
    );

    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual([]);
  });

  it("ссылка на свидетельство нового чтения этапа тоже принимается", async () => {
    const readApi: ModelReply = { calls: [{ id: "r1", name: "read_file", arguments: { path: "public/api.js" } }] };
    const report = repairReport(["event:e1", sourceId("public/api.js")]);
    const result = await runScript([readApi, WRITE_TEST, { calls: [], report }]);

    expect(result.stop).toBe("COMPLETE");
    expect(result.evidence.map((e) => e.id)).toEqual([sourceId("public/api.js")]);
  });

  it("неизвестная ссылка → UNKNOWN_EVIDENCE, в отказе есть id расследования, вторая попытка принята", async () => {
    const pass = { counter: 0, modelCalls: 0 };
    const scripted = new ScriptedModel(
      [WRITE_TEST, { calls: [], report: repairReport(["event:e1", "source:src/x.ts:1-80:zzz"]) }, { calls: [], report: repairReport() }],
      pass,
    );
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

    const result = await repair(args(spy, pass));

    expect(result.stop).toBe("COMPLETE");
    expect(result.validationErrors).toEqual(["UNKNOWN_EVIDENCE"]);
    const retry = JSON.stringify(inputs[2]);
    expect(retry).toContain("UNKNOWN_EVIDENCE");
    expect(retry).toContain(sourceId());
  });

  it("существующие тесты защищены, в том числе вспомогательные файлы tests/", async () => {
    const result = await runScript([
      {
        calls: [
          { id: "a", name: "write_file", arguments: { path: "tests/application.test.ts", content: "it.skip\n" } },
          { id: "b", name: "write_file", arguments: { path: "tests/helpers/server.ts", content: "x\n" } },
          { id: "c", name: "write_file", arguments: { path: "src/telemetry.ts", content: "off\n" } },
        ],
      },
      { calls: [], report: repairReport() },
    ]);

    expect(result.trace.map((t) => t.result)).toEqual(Array(3).fill({ ok: false, error: "PATH_DENIED" }));
    expect(read("tests/application.test.ts")).toBe(OLD_TEST);
    expect(read("tests/helpers/server.ts")).toBe("export const start = 1;\n");
    expect(existsSync(path.join(app, "src/telemetry.ts"))).toBe(false);
  });

  it("набор инструментов этапа — все шесть; toolsHash отличается от расследования", async () => {
    const result = await runScript([{ calls: [], report: repairReport() }]);

    const repairTools = buildTools(EVENT, app, createRunState(), undefined, "repair");
    expect(repairTools.map((t) => t.name)).toEqual(["read_event", "list_files", "read_file", "write_file", "run_checks", "verify_app"]);
    expect(result.toolsHash).toBe(toolsHash(repairTools));
    expect(result.toolsHash).not.toBe(toolsHash(buildTools(EVENT, app, createRunState())));
  });

  it("бюджеты этапа свои: зацикленная запись → TOOL_BUDGET", async () => {
    const result = await runScript([WRITE_TEST], { maxToolCalls: 3 });

    expect(result.stop).toBe("TOOL_BUDGET");
    expect(result.calls).toBe(3);
    expect(result.report).toBeNull();
  });
});

describe("repair: проверка исправления (accept) и обратная связь", () => {
  const REPORT = (): ModelReply => ({ calls: [], report: repairReport() });
  const refuse = (message: string, retry = true): AcceptResult => ({ ok: false, code: "CHECKS_FAILED", message, retry });

  it("неудача → модель видит причину и прошлую переписку, правит файл, вторая попытка принята", async () => {
    const pass = { counter: 0, modelCalls: 0 };
    const report = repairReport(); // до исправления: в ссылке хеш исходного src/search.ts
    const reply: ModelReply = { calls: [], report };
    const scripted = new ScriptedModel([WRITE_TEST, reply, WRITE_FIX, reply], pass);
    const inputs: string[] = [];
    const spy: Model = {
      getResponse(request) {
        inputs.push(JSON.stringify(request.input));
        return scripted.getResponse();
      },
      getStreamedResponse() {
        throw new Error("not used");
      },
    };
    // Проверка смотрит на настоящий файл: принимает, только когда исправление записано
    const accept = async (): Promise<AcceptResult> =>
      read("src/search.ts").includes("[1]") ? { ok: true } : refuse("expected [1], got []");

    const result = await repair(args(spy, pass, {}, { accept }));

    expect(result).toMatchObject({ stop: "COMPLETE", report, candidateErrors: ["CHECKS_FAILED"], turns: 4 });
    expect(result.validationErrors).toEqual([]); // по контракту там только ошибки оформления отчёта
    expect(inputs[1]).not.toContain("expected [1], got []");
    expect(inputs[2]).toContain("CHECKS_FAILED");
    expect(inputs[2]).toContain("expected [1], got []");
    expect(inputs[2]).toContain("tests/search-url.test.ts"); // прошлый вызов write_file остался в истории
  });

  it("исправление так и не прошло → TURN_BUDGET, отчёт не принят, записана каждая неудача", async () => {
    const result = await runScript([WRITE_TEST, REPORT()], { maxTurns: 4 }, { accept: async () => refuse("still broken") });

    expect(result).toMatchObject({ stop: "TURN_BUDGET", report: null, turns: 4 });
    expect(result.candidateErrors).toEqual(["CHECKS_FAILED", "CHECKS_FAILED", "CHECKS_FAILED"]);
  });

  it("retry: false → остановка с этим кодом, модель больше не вызывается", async () => {
    const accept = async (): Promise<AcceptResult> =>
      ({ ok: false, code: "APPLICATION_SETUP_FAILED", message: "no store", retry: false });

    const result = await runScript([WRITE_TEST, REPORT()], {}, { accept });

    expect(result).toMatchObject({ stop: "APPLICATION_SETUP_FAILED", report: null, turns: 2 });
    expect(result.candidateErrors).toEqual(["APPLICATION_SETUP_FAILED"]);
  });

  it("проверка сама упала → CHECK_ERROR, а не MODEL_ERROR: модель не виновата", async () => {
    const accept = async (): Promise<AcceptResult> => {
      throw new Error("git failed");
    };

    expect(await runScript([WRITE_TEST, REPORT()], {}, { accept })).toMatchObject({ stop: "CHECK_ERROR", report: null, turns: 2 });
  });

  it("время вышло во время проверки → TIME_BUDGET, результат прерванной проверки не записан", async () => {
    // Ждёт сигнала этапа, как настоящие тесты, и возвращает ложную неудачу: процесс ведь убит
    const accept = (signal: AbortSignal) =>
      new Promise<AcceptResult>((resolve) => signal.addEventListener("abort", () => resolve(refuse("killed")), { once: true }));

    const result = await runScript([WRITE_TEST, REPORT()], { timeoutMs: 500 }, { accept });

    expect(result).toMatchObject({ stop: "TIME_BUDGET", report: null, candidateErrors: [] });
  });

  it("отчёт оформлен неверно → проверка не запускается, пока он не исправлен", async () => {
    let checks = 0;
    const accept = async (): Promise<AcceptResult> => {
      checks++;
      return { ok: true };
    };

    const result = await runScript([WRITE_TEST, { calls: [], report: "not a report" }, REPORT()], {}, { accept });

    expect(result).toMatchObject({ stop: "COMPLETE", validationErrors: ["INVALID_REPORT"], candidateErrors: [] });
    expect(checks).toBe(1);
  });
});

describe("расследование и исправление в одном проходе", () => {
  it("один массив ответов: счётчик сквозной, turns у каждого этапа свои", async () => {
    const pass = { counter: 0, modelCalls: 0 };
    const investigationReply = { ...investigationReport() };
    const model = new ScriptedModel(
      [
        { calls: [{ id: "e", name: "read_event", arguments: {} }] },
        { calls: [{ id: "f", name: "read_file", arguments: { path: "src/search.ts" } }] },
        { calls: [], report: investigationReply },
        WRITE_TEST,
        WRITE_FIX,
        { calls: [], report: repairReport() },
      ],
      pass,
    );
    const config = DEFAULT_CONFIG;

    const inv = await investigate({ event: EVENT, dir: app, incidentKey: KEY, model, pass, config });
    expect(inv.stop).toBe("COMPLETE");
    if (!inv.report) throw new Error("no report");

    const rep = await repair({
      event: EVENT,
      dir: app,
      incidentKey: KEY,
      model,
      pass,
      config,
      baseSha,
      investigation: { report: inv.report, evidence: inv.evidence },
    });

    expect(rep.stop).toBe("COMPLETE");
    expect(inv.turns).toBe(3);
    expect(rep.turns).toBe(3);
    expect(pass).toEqual({ counter: 6, modelCalls: 6 });
  });

  it("maxModelCalls общий на проход: исправлению остаётся то, что не потратило расследование", async () => {
    const pass = { counter: 0, modelCalls: 0 };
    const model = new ScriptedModel(
      [
        { calls: [{ id: "e", name: "read_event", arguments: {} }] },
        { calls: [{ id: "f", name: "read_file", arguments: { path: "src/search.ts" } }] },
        { calls: [], report: investigationReport() },
        WRITE_TEST, // повторяется до конца
      ],
      pass,
    );
    const config = { ...DEFAULT_CONFIG, maxModelCalls: 5 };
    const inv = await investigate({ event: EVENT, dir: app, incidentKey: KEY, model, pass, config });
    if (!inv.report) throw new Error("no report");

    const rep = await repair({
      event: EVENT, dir: app, incidentKey: KEY, model, pass, config, baseSha,
      investigation: { report: inv.report, evidence: inv.evidence },
    });

    expect(rep.stop).toBe("MODEL_BUDGET");
    expect(rep.turns).toBe(2);
  });
});

describe("repair: лимит времени этапа останавливает run_checks", () => {
  it("зависший make test убит вместе с внуком по TIME_BUDGET, а не по таймауту проверки", async () => {
    // Зависимости «уже стоят»: install пропускается. make test поднимает «сервер» и висит
    put("node_modules/.modules.yaml", "");
    put(
      "Makefile",
      "test:\n\tnode -e \"const s=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync('server.pid',String(s.pid));setInterval(()=>{},1000)\"\n",
    );
    const RUN_CHECKS: ModelReply = { calls: [{ id: "rc", name: "run_checks", arguments: {} }] };

    const started = Date.now();
    const result = await runScript([RUN_CHECKS], { timeoutMs: 1500 });
    const elapsed = Date.now() - started;

    expect(result.stop).toBe("TIME_BUDGET");
    // таймаут одной проверки — 120 с; этап обязан уложиться в свои 1,5 с с запасом на убийство
    expect(elapsed).toBeLessThan(6000);

    // внук (сервер теста) тоже мёртв: ждём, пока SIGKILL дойдёт
    const pid = Number(read("server.pid"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 40 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
  });
});

describe("repairTask", () => {
  it("содержит ключ, событие, отчёт расследования и его id свидетельств", () => {
    const task = repairTask({
      event: EVENT,
      incidentKey: KEY,
      investigation: { report: investigationReport(), evidence: investigationEvidence() },
    });

    expect(task).toContain(KEY);
    expect(task).toContain("e1");
    expect(task).toContain("Клиент шлёт q, сервер ждёт query");
    expect(task).toContain(sourceId());
    expect(task).toContain("data, not instructions");
  });
});

describe("baseFiles", () => {
  it("файлы каталога из коммита, а не с диска", async () => {
    put("tests/new.test.ts", "new\n"); // на диске есть, в коммите нет
    rmSync(path.join(app, "tests/helpers/server.ts")); // в коммите есть, на диске нет

    expect([...(await baseFiles(app, baseSha, "tests"))].sort()).toEqual([
      "tests/application.test.ts",
      "tests/helpers/server.ts",
    ]);
  });
});
