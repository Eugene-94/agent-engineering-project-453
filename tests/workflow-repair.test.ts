import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildIncidentKey } from "../src/incident.ts";
import { runWorkflow, type Run, type RunInput } from "../src/operations/run-workflow.ts";
import type { ModelReply, SdkEvent } from "../src/types.ts";
import { startFakeGithub, type FakeGithub } from "./helpers/fake-github.ts";
import {
  ALWAYS_PASSING_TEST,
  FIXED_SEARCH,
  IMPORTING_TEST,
  REPRODUCING_TEST,
  toyAppFiles,
} from "./helpers/toy-app.ts";

const EVENT = {
  event_id: "e1",
  tags: { route: "/api/search" },
  exception: {
    values: [
      {
        type: "Error",
        value: "Missing required search parameter q",
        stacktrace: { frames: [{ filename: "/app/src/search.ts", function: "search", lineno: 1, in_app: true }] },
      },
    ],
  },
} as SdkEvent;
const KEY = buildIncidentKey(EVENT);

const call = (name: string, args: object = {}): ModelReply => ({ calls: [{ id: name, name, arguments: args }] });
const write = (p: string, content: string) => call("write_file", { path: p, content });

const report = (extra: object = {}) => ({
  incidentKey: KEY,
  title: "Клиент и сервер расходятся в имени параметра",
  facts: [{ claim: "Сервер не получил q", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт query", refs: ["event:e1"], check: "Регрессионный тест" }],
  questions: [],
  action: "Исправить",
  ...extra,
});

// Расследование: событие, исходник (SOURCE_EVIDENCE_REQUIRED), отчёт
const INVESTIGATION: ModelReply[] = [
  call("read_event"),
  call("read_file", { path: "src/search.ts" }),
  { calls: [], report: report() },
];
const REPAIR_DONE: ModelReply = { calls: [], report: report({ title: "Сервер принимает параметр клиента" }) };

let gh: FakeGithub;
let root: string;
let workDir: string;
let savedStore: string | undefined;

beforeAll(async () => {
  gh = await startFakeGithub();
  root = mkdtempSync(path.join(tmpdir(), "wf-repair-"));
  // Хранилище pnpm общее на файл: игрушечные зависимости — локальные каталоги, сети не нужно
  savedStore = process.env.APP_PNPM_STORE;
  process.env.APP_PNPM_STORE = path.join(root, "store");
});
afterAll(() => {
  gh.close();
  rmSync(root, { recursive: true, force: true });
  if (savedStore === undefined) delete process.env.APP_PNPM_STORE;
  else process.env.APP_PNPM_STORE = savedStore;
});
beforeEach(() => {
  gh.reset();
  workDir = mkdtempSync(path.join(root, "work-"));
});
afterEach(() => rmSync(workDir, { recursive: true, force: true }));

const input = (replies: ModelReply[], extra: Partial<RunInput> = {}): RunInput => ({
  repository: { files: toyAppFiles() },
  event: EVENT,
  model: { provider: "scripted", replies },
  phase: "repair",
  ...extra,
});

async function run(i: RunInput): Promise<Run> {
  const result = await runWorkflow(i, workDir);
  if ("error" in result) throw new Error(`unexpected error ${result.error}`);
  return result;
}

describe("runWorkflow, phase=repair", () => {
  it("тест падает на исходной версии → REGRESSION_REPRODUCED, всё сохранено в Run", async () => {
    const result = await run(
      input([...INVESTIGATION, write("tests/search.test.ts", REPRODUCING_TEST), write("src/search.ts", FIXED_SEARCH), REPAIR_DONE]),
    );

    expect(result.stop).toBe("REGRESSION_REPRODUCED");
    expect(result.investigation?.stop).toBe("COMPLETE");
    expect(result.repair?.stop).toBe("COMPLETE");
    expect(result.repair?.trace.map((t) => t.name)).toEqual(["write_file", "write_file"]);
    expect(result.changedFiles).toEqual({ "src/search.ts": FIXED_SEARCH, "tests/search.test.ts": REPRODUCING_TEST });
    expect(result.regression).toMatchObject({
      failedOnBase: true,
      failedTests: 1,
      runtimeErrors: 0,
      files: ["tests/search.test.ts"],
    });
    expect(result.regression?.output).toContain("AssertionError");
    // хеш набора исправления, а не расследования: модель видела все пять инструментов
    expect(result.toolsHash).toBe(result.repair?.toolsHash);
    expect(result.toolsHash).not.toBe(result.investigation?.toolsHash);
    expect(readdirSync(workDir)).toEqual([]); // копия удалена
  });

  it("проход без правки кода, только тест — тоже воспроизведение (исправление не обязательно на этом шаге)", async () => {
    const result = await run(input([...INVESTIGATION, write("tests/search.test.ts", REPRODUCING_TEST), REPAIR_DONE]));

    expect(result.stop).toBe("REGRESSION_REPRODUCED");
  });

  it("тест проходит и на базе → REGRESSION_NOT_REPRODUCED", async () => {
    const result = await run(
      input([...INVESTIGATION, write("tests/search.test.ts", ALWAYS_PASSING_TEST), write("src/search.ts", FIXED_SEARCH), REPAIR_DONE]),
    );

    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
    expect(result.regression?.failedOnBase).toBe(false);
  });

  it("тест импортирует новый модуль кандидата → ошибка импорта на базе, REGRESSION_NOT_REPRODUCED", async () => {
    const result = await run(
      input([
        ...INVESTIGATION,
        write("tests/search.test.ts", IMPORTING_TEST),
        write("src/search-params.ts", "export const x = 1;\n"),
        write("src/search.ts", FIXED_SEARCH),
        REPAIR_DONE,
      ]),
    );

    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
    expect(result.regression).toMatchObject({ failedOnBase: false, runtimeErrors: 1 });
  });

  it("ничего не изменено → NO_CHANGE, тест не запускается", async () => {
    const result = await run(input([...INVESTIGATION, REPAIR_DONE]));

    expect(result.stop).toBe("NO_CHANGE");
    expect(result.changedFiles).toEqual({});
    expect(result).not.toHaveProperty("regression");
  });

  it("правка без нового теста → REGRESSION_TEST_REQUIRED; вспомогательный файл в tests/ — не тест", async () => {
    const result = await run(
      input([...INVESTIGATION, write("src/search.ts", FIXED_SEARCH), write("tests/helpers/url.ts", "export {};\n"), REPAIR_DONE]),
    );

    expect(result.stop).toBe("REGRESSION_TEST_REQUIRED");
    expect(result).not.toHaveProperty("regression");
  });

  it("попытка переписать существующий тест: PATH_DENIED, файл не входит в changedFiles", async () => {
    const result = await run(
      input([
        ...INVESTIGATION,
        write("tests/application.test.ts", REPRODUCING_TEST),
        write("src/search.ts", FIXED_SEARCH),
        REPAIR_DONE,
      ]),
    );

    expect(result.repair?.trace[0]?.result).toEqual({ ok: false, error: "PATH_DENIED" });
    expect(Object.keys(result.changedFiles ?? {})).toEqual(["src/search.ts"]);
    expect(result.stop).toBe("REGRESSION_TEST_REQUIRED");
  });

  it("этап исправления не закончил (бюджет) → его stop, кандидат не проверяется", async () => {
    // последний ответ повторяется: модель пишет тест, пока не кончатся вызовы инструментов
    const result = await run(
      input([...INVESTIGATION, write("tests/search.test.ts", REPRODUCING_TEST)], { config: { maxToolCalls: 3 } }),
    );

    expect(result.stop).toBe("TOOL_BUDGET");
    expect(result.repair?.report).toBeNull();
    expect(result.changedFiles).toEqual({ "tests/search.test.ts": REPRODUCING_TEST });
    expect(result).not.toHaveProperty("regression");
  });

  it("needs_context → NEEDS_CONTEXT, исправление не запускается", async () => {
    const result = await run(
      input([call("read_event"), call("read_file", { path: "src/search.ts" }), { calls: [], report: report({ decision: "needs_context" }) }]),
    );

    expect(result.stop).toBe("NEEDS_CONTEXT");
    expect(result).not.toHaveProperty("repair");
  });

  it("расследование не дало отчёта → его stop, исправления нет", async () => {
    const result = await run(input([call("read_event")], { config: { maxTurns: 2 } }));

    expect(result.stop).toBe("TURN_BUDGET");
    expect(result).not.toHaveProperty("repair");
  });

  it("зависимости не поставились → APPLICATION_SETUP_FAILED до модели, с причиной в detail", async () => {
    const { "pnpm-lock.yaml": _, ...noLock } = toyAppFiles();
    const result = await run(input(INVESTIGATION, { repository: { files: noLock } }));

    expect(result.stop).toBe("APPLICATION_SETUP_FAILED");
    expect(result.detail).toMatch(/pnpm install/);
    expect(result).not.toHaveProperty("investigation");
  });

  it("с github: issue создаётся до исправления и остаётся в результате", async () => {
    const result = await run(
      input([...INVESTIGATION, write("tests/search.test.ts", REPRODUCING_TEST), REPAIR_DONE], {
        github: { repository: "student/incident-lab", apiBase: gh.apiBase },
      }),
    );

    expect(result.stop).toBe("REGRESSION_REPRODUCED");
    expect(result.publication?.issueNumber).toBe(1);
    expect(gh.issues).toHaveLength(1);
  });

  it("сквозной счётчик ответов: исправление продолжает тот же массив", async () => {
    const result = await run(input([...INVESTIGATION, write("tests/search.test.ts", REPRODUCING_TEST), REPAIR_DONE]));

    expect(result.investigation?.turns).toBe(3);
    expect(result.repair?.turns).toBe(2);
  });

  it("statePath: стадия regression_reproduced, при неудаче стадия не поднимается", async () => {
    const statePath = path.join(root, `state-${Date.now()}.json`);
    const state = () => JSON.parse(readFileSync(statePath, "utf8")) as { stage: string; lastStop: string };

    await run(input([...INVESTIGATION, write("tests/search.test.ts", ALWAYS_PASSING_TEST), REPAIR_DONE], { statePath }));
    expect(state()).toMatchObject({ stage: "investigated", lastStop: "REGRESSION_NOT_REPRODUCED" });

    await run(input([...INVESTIGATION, write("tests/search.test.ts", REPRODUCING_TEST), REPAIR_DONE], { statePath }));
    expect(state()).toMatchObject({ stage: "regression_reproduced", lastStop: "REGRESSION_REPRODUCED" });
    expect(existsSync(statePath)).toBe(true);
  });
});
