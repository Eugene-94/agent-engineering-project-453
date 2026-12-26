import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIncidentKey } from "../src/incident.ts";
import { runWorkflow, type Run, type RunInput } from "../src/operations/run-workflow.ts";
import type { ModelReply, SdkEvent } from "../src/types.ts";
import { startFakeGithub } from "./helpers/fake-github.ts";
import {
  ALWAYS_PASSING_TEST,
  CLIENT_TEST,
  FIXED_SEARCH,
  IMPORTING_TEST,
  toyShopAppFiles,
} from "./helpers/toy-app.ts";
import { FIXED_API } from "./helpers/toy-shop.ts";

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
const REPAIR_DONE: ModelReply = { calls: [], report: report({ title: "Клиент шлёт q" }) };
const TEST_PATH = "tests/search.test.ts";
const ADD_TEST = write(TEST_PATH, CLIENT_TEST);
const FIX = write("public/api.js", FIXED_API);
// Патч под один запрос: свой тест, все тесты и линтер зелёные, но другие строки поиска не работают
const ONE_BOOK = write("public/api.js", "export const searchUrl = () => '/api/search?q=' + encodeURIComponent('книга');\n");

let root: string;
let savedStore: string | undefined;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "wf-repair-"));
  // Хранилище pnpm общее на файл: игрушечные зависимости — локальные каталоги, сети не нужно
  savedStore = process.env.APP_PNPM_STORE;
  process.env.APP_PNPM_STORE = path.join(root, "store");
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (savedStore === undefined) delete process.env.APP_PNPM_STORE;
  else process.env.APP_PNPM_STORE = savedStore;
});

const input = (replies: ModelReply[], extra: Partial<RunInput> = {}): RunInput => ({
  repository: { files: toyShopAppFiles() },
  event: EVENT,
  model: { provider: "scripted", replies },
  phase: "repair",
  ...extra,
});

async function run(i: RunInput): Promise<Run> {
  const workDir = mkdtempSync(path.join(root, "work-"));
  const result = await runWorkflow(i, workDir);
  if ("error" in result) throw new Error(`unexpected error ${result.error}`);
  expect(readdirSync(workDir)).toEqual([]); // рабочая копия удалена при любом исходе
  return result;
}

// Скрипт повторяет последний ответ, и отклонённый кандидат проверялся бы до конца бюджета.
// turns(N) даёт этапу ровно N обращений к модели (расследованию нужно 3)
const turns = (maxTurns: number) => ({ config: { maxTurns } });

// Файл состояния во временном каталоге теста
function stateFile() {
  const statePath = path.join(mkdtempSync(path.join(root, "state-")), "state.json");
  return { statePath, state: () => JSON.parse(readFileSync(statePath, "utf8")) as { stage: string; lastStop: string } };
}

// Тесты независимы (своя рабочая копия, свой файл состояния, свой GitHub) и идут одновременно
describe.concurrent("runWorkflow, phase=repair", { timeout: 60_000 }, () => {
  it("исправление прошло все проверки → VERIFIED_LOCAL, всё сохранено в Run и в состоянии", async () => {
    const { statePath, state } = stateFile();
    const result = await run(input([...INVESTIGATION, ADD_TEST, FIX, REPAIR_DONE], { statePath }));

    expect(result.stop).toBe("VERIFIED_LOCAL");
    expect(result.investigation?.stop).toBe("COMPLETE");
    // исходная версия: сценарий падает, контрольные и исходные тесты проходят
    expect(result.baseline).toMatchObject({ targetPassed: false, controlsPassed: true, release: result.baseSha });
    expect(result.baselineChecks?.passed).toBe(true);
    expect(result.repair).toMatchObject({ stop: "COMPLETE", candidateErrors: [], turns: 3 }); // ответы идут сквозным счётчиком
    expect(result.repair?.trace.map((t) => t.name)).toEqual(["write_file", "write_file"]);
    expect(result.changedFiles).toEqual({ "public/api.js": FIXED_API, [TEST_PATH]: CLIENT_TEST });
    expect(result.regression).toMatchObject({ failedOnBase: true, failedTests: 1, runtimeErrors: 0, files: [TEST_PATH] });
    expect(result.regression?.output).toContain("AssertionError");
    expect(result.checks?.passed).toBe(true);
    expect(result.verification).toMatchObject({ passed: true, errors: 0, successes: 3, release: result.localCommitSha });
    expect(result.patch).toContain("+++ b/public/api.js");
    // хеш набора исправления, а не расследования: модель видела все шесть инструментов
    expect(result.toolsHash).toBe(result.repair?.toolsHash);
    expect(result.toolsHash).not.toBe(result.investigation?.toolsHash);
    expect(state()).toMatchObject({ stage: "verified", lastStop: "VERIFIED_LOCAL" });
  });

  it("verify_app говорит «прошло», но тест всегда зелёный → решает проверка workflow, а не модель", async () => {
    const result = await run(
      input([...INVESTIGATION, write(TEST_PATH, ALWAYS_PASSING_TEST), FIX, call("verify_app"), REPAIR_DONE], turns(4)),
    );

    expect(result.repair?.trace.at(-1)).toMatchObject({ name: "verify_app", result: { ok: true, data: { passed: true } } });
    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
  });

  it("dryRun: проверки те же, исход DRY_RUN, файл состояния не создаётся", async () => {
    const { statePath } = stateFile();
    const result = await run(input([...INVESTIGATION, ADD_TEST, FIX, REPAIR_DONE], { statePath, dryRun: true }));

    expect(result.stop).toBe("DRY_RUN");
    expect(result.verification?.passed).toBe(true);
    expect(existsSync(statePath)).toBe(false);
  });

  it("первый кандидат отклонён, модель исправилась → VERIFIED_LOCAL, отказ остался в журнале", async () => {
    const result = await run(input([...INVESTIGATION, ADD_TEST, ONE_BOOK, REPAIR_DONE, FIX, REPAIR_DONE]));

    expect(result.stop).toBe("VERIFIED_LOCAL");
    expect(result.repair).toMatchObject({ candidateErrors: ["VERIFICATION_FAILED"], turns: 5 });
    expect(result.verification?.passed).toBe(true); // итог последней проверки, а не первой
    expect(result.changedFiles?.["public/api.js"]).toBe(FIXED_API);
  });

  it("патч на одну книгу: тесты и линтер зелёные → VERIFICATION_FAILED, стадия regression_reproduced", async () => {
    const { statePath, state } = stateFile();
    const result = await run(input([...INVESTIGATION, ADD_TEST, ONE_BOOK, REPAIR_DONE], { ...turns(3), statePath }));

    expect(result).toMatchObject({
      stop: "VERIFICATION_FAILED",
      repair: { stop: "TURN_BUDGET", report: null },
      regression: { failedOnBase: true },
      checks: { passed: true },
      verification: { passed: false, errors: 2 },
    });
    expect(state()).toMatchObject({ stage: "regression_reproduced", lastStop: "VERIFICATION_FAILED" });
  });

  it("только тест, без исправления → CHECKS_FAILED, дефект воспроизведён", async () => {
    const result = await run(input([...INVESTIGATION, ADD_TEST, REPAIR_DONE, REPAIR_DONE], turns(3)));

    expect(result).toMatchObject({ stop: "CHECKS_FAILED", regression: { failedOnBase: true }, checks: { passed: false } });
    expect(result).not.toHaveProperty("verification");
  });

  it("после отказа модель подменила тест на всегда зелёный → REGRESSION_NOT_REPRODUCED", async () => {
    const badLint = write("src/extra.ts", "// BAD_LINT\n");
    const alwaysGreen = write(TEST_PATH, ALWAYS_PASSING_TEST);
    const result = await run(
      input([...INVESTIGATION, ADD_TEST, FIX, badLint, REPAIR_DONE, alwaysGreen, REPAIR_DONE], turns(6)),
    );

    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
    expect(result.repair?.candidateErrors).toEqual(["CHECKS_FAILED", "REGRESSION_NOT_REPRODUCED"]);
    expect(result.regression?.failedOnBase).toBe(false);
  });

  it("время вышло посреди второй проверки → в Run остаётся итог первой, полной", async () => {
    const { statePath, state } = stateFile();
    const badLint = write("src/extra.ts", "// BAD_LINT\n");
    const hangs = write(TEST_PATH, "// HANG EXPECT:public/api.js:?q=\n");
    const result = await run(
      input([...INVESTIGATION, ADD_TEST, FIX, badLint, REPAIR_DONE, hangs, REPAIR_DONE], {
        statePath,
        config: { timeoutMs: 10_000 },
      }),
    );

    expect(result.repair).toMatchObject({ stop: "TIME_BUDGET", candidateErrors: ["CHECKS_FAILED"], turns: 6 });
    expect(result).toMatchObject({ stop: "CHECKS_FAILED", regression: { failedOnBase: true } });
    expect(state().stage).toBe("regression_reproduced");
  });

  it("маршрут, который проверка не знает → UNSUPPORTED_ROUTE до модели", async () => {
    const event = { ...EVENT, tags: { route: "/api/foo" } };
    const result = await run(input(INVESTIGATION, { event }));

    expect(result.stop).toBe("UNSUPPORTED_ROUTE");
    expect(result).not.toHaveProperty("investigation");
  });

  it("исходный сценарий уже проходит → ALREADY_FIXED до модели, baseline в Run", async () => {
    const result = await run(input(INVESTIGATION, { repository: { files: { ...toyShopAppFiles(), "public/api.js": FIXED_API } } }));

    expect(result.stop).toBe("ALREADY_FIXED");
    expect(result.baseline).toMatchObject({ targetPassed: true, controlsPassed: true });
    expect(result).not.toHaveProperty("investigation");
  });

  it("исходные тесты не проходят → BASE_CHECKS_FAILED до модели", async () => {
    const files = { ...toyShopAppFiles(), "src/old.ts": "// BREAKS_OLD_TEST\n" };
    const result = await run(input(INVESTIGATION, { repository: { files } }));

    expect(result.stop).toBe("BASE_CHECKS_FAILED");
    expect(result.baseline?.targetPassed).toBe(false);
    expect(result.baselineChecks?.passed).toBe(false);
    expect(result).not.toHaveProperty("investigation");
  });

  it("команды оболочки в тексте ответа не выполняются", async () => {
    const marker = path.join(root, "pwned");
    const shell = `touch ${marker}; $(touch ${marker})`;
    const result = await run(
      input([
        ...INVESTIGATION,
        ADD_TEST,
        FIX,
        { calls: [], report: shell }, // просто текст вместо отчёта
        { calls: [], report: report({ title: shell, action: shell }) }, // и внутри принятого отчёта
      ]),
    );

    expect(result.stop).toBe("VERIFIED_LOCAL");
    expect(result.repair?.validationErrors).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });

  it("тест проходит и на базе → REGRESSION_NOT_REPRODUCED", async () => {
    const result = await run(
      input([...INVESTIGATION, write(TEST_PATH, ALWAYS_PASSING_TEST), FIX, REPAIR_DONE], turns(3)),
    );

    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
    expect(result.regression?.failedOnBase).toBe(false);
  });

  it("тест импортирует новый модуль кандидата → ошибка импорта на базе, REGRESSION_NOT_REPRODUCED", async () => {
    const result = await run(
      input([
        ...INVESTIGATION,
        write(TEST_PATH, IMPORTING_TEST),
        write("src/search-params.ts", "export const x = 1;\n"),
        write("src/search.ts", FIXED_SEARCH),
        REPAIR_DONE,
      ], turns(4)),
    );

    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
    expect(result.regression).toMatchObject({ failedOnBase: false, runtimeErrors: 1 });
  });

  it("ничего не изменено → NO_CHANGE, тест не запускается", async () => {
    const result = await run(input([...INVESTIGATION, REPAIR_DONE], turns(3)));

    expect(result.stop).toBe("NO_CHANGE");
    expect(result.changedFiles).toEqual({});
    expect(result).not.toHaveProperty("regression");
  });

  it("правка без нового теста → REGRESSION_TEST_REQUIRED; вспомогательный файл в tests/ — не тест", async () => {
    const result = await run(
      input([...INVESTIGATION, write("src/search.ts", FIXED_SEARCH), write("tests/helpers/url.ts", "export {};\n"), REPAIR_DONE], turns(3)),
    );

    expect(result.stop).toBe("REGRESSION_TEST_REQUIRED");
    expect(result).not.toHaveProperty("regression");
  });

  it("попытка переписать существующий тест: PATH_DENIED, файл не входит в changedFiles", async () => {
    const result = await run(
      input([
        ...INVESTIGATION,
        write("tests/application.test.ts", CLIENT_TEST),
        write("src/search.ts", FIXED_SEARCH),
        REPAIR_DONE,
      ], turns(3)),
    );

    expect(result.repair?.trace[0]?.result).toEqual({ ok: false, error: "PATH_DENIED" });
    expect(Object.keys(result.changedFiles ?? {})).toEqual(["src/search.ts"]);
    expect(result.stop).toBe("REGRESSION_TEST_REQUIRED");
  });

  it("этап исправления не закончил (бюджет) → его stop, кандидат не проверяется", async () => {
    // последний ответ повторяется: модель пишет тест, пока не кончатся вызовы инструментов
    const result = await run(
      input([...INVESTIGATION, ADD_TEST], { config: { maxToolCalls: 3 } }),
    );

    expect(result.stop).toBe("TOOL_BUDGET");
    expect(result.repair?.report).toBeNull();
    expect(result.changedFiles).toEqual({ [TEST_PATH]: CLIENT_TEST });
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
    const { "pnpm-lock.yaml": _, ...noLock } = toyShopAppFiles();
    const result = await run(input(INVESTIGATION, { repository: { files: noLock } }));

    expect(result.stop).toBe("APPLICATION_SETUP_FAILED");
    expect(result.detail).toMatch(/pnpm-lock.yaml not found/);
    expect(result).not.toHaveProperty("investigation");
  });

  it("issue открыт, исправление не удалось → issue в результате, стадия issue_opened", async () => {
    const gh = await startFakeGithub();
    const { statePath, state } = stateFile();
    try {
      const github = { repository: "student/incident-lab", apiBase: gh.apiBase };
      const result = await run(input([...INVESTIGATION, REPAIR_DONE], { ...turns(3), github, statePath }));

      expect(result.stop).toBe("NO_CHANGE");
      expect(result.publication?.issueNumber).toBe(1);
      expect(gh.issues).toHaveLength(1);
      expect(state()).toMatchObject({ stage: "issue_opened", lastStop: "NO_CHANGE" });
    } finally {
      await gh.close();
    }
  });

  it("повторный неудачный запуск не откатывает стадию", async () => {
    const { statePath, state } = stateFile();

    await run(input([...INVESTIGATION, ADD_TEST, REPAIR_DONE], { ...turns(3), statePath }));
    expect(state()).toMatchObject({ stage: "regression_reproduced", lastStop: "CHECKS_FAILED" });

    await run(input([...INVESTIGATION, REPAIR_DONE], { ...turns(3), statePath }));
    expect(state()).toMatchObject({ stage: "regression_reproduced", lastStop: "NO_CHANGE" });
  });
});
