import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkRegression, parseVitestReport } from "../src/app/regression.ts";
import { installDependencies } from "../src/app/setup.ts";
import { changedFiles } from "../src/workspace.ts";
import {
  ALWAYS_PASSING_TEST,
  BUGGY_SEARCH,
  FIXED_SEARCH,
  IMPORTING_TEST,
  REPRODUCING_TEST,
  toyAppFiles,
} from "./helpers/toy-app.ts";

// --- разбор отчёта: формы сняты с настоящего Vitest 5 на incident-lab ---

const suite = (extra: object) => ({ name: "/w/app/tests/a.test.ts", status: "failed", message: "", assertionResults: [], ...extra });
const assertion = (status: string, failureMessages: string[] = []) => ({ fullName: "search uses q", status, failureMessages });

describe("parseVitestReport", () => {
  it("упавшая проверка поведения — failedTests, без ошибок запуска; пути относительно копии", () => {
    const report = {
      testResults: [
        suite({
          assertionResults: [
            assertion("failed", ["AssertionError: expected '/api/search?query=x' to be '/api/search?q=x'\n    at stack"]),
            assertion("passed"),
          ],
        }),
      ],
    };

    expect(parseVitestReport(report, "/w/app")).toEqual({
      failedTests: 1,
      runtimeErrors: 0,
      failures: ["✗ search uses q: AssertionError: expected '/api/search?query=x' to be '/api/search?q=x'"],
    });
  });

  it("файл не загрузился (нет модуля, исключение при загрузке): suite.message без проверок — ошибка запуска", () => {
    const report = {
      testResults: [
        suite({ message: "Cannot find module '../src/nope.ts' imported from /w/app/tests/a.test.ts" }),
        suite({ name: "/w/app/tests/b.test.ts", message: "boom at load" }),
      ],
    };

    const parsed = parseVitestReport(report, "/w/app");
    expect(parsed?.failedTests).toBe(0);
    expect(parsed?.runtimeErrors).toBe(2);
    expect(parsed?.failures[0]).toBe("✗ tests/a.test.ts: Cannot find module '../src/nope.ts' imported from /w/app/tests/a.test.ts");
  });

  it.each([
    "Error: Cannot find module './x'",
    "Error [ERR_MODULE_NOT_FOUND]: ...",
    "Failed to resolve import \"./x\" from \"tests/a.test.ts\"",
    "SyntaxError: The requested module './x.js' does not provide an export named 'y'",
    "Error: Transform failed with 1 error",
    // Vitest 5: именованного экспорта нет в модуле базы — падение внутри проверки, а не при загрузке
    "TypeError: (0 , __vite_ssr_import_1__.missingExport) is not a function\n    at stack",
    "TypeError: __vite_ssr_import_0__.Client is not a constructor",
  ])("признак ошибки импорта в failureMessages → runtimeErrors, а не failedTests: %s", (message) => {
    const parsed = parseVitestReport({ testResults: [suite({ assertionResults: [assertion("failed", [message])] })] });
    expect(parsed).toMatchObject({ failedTests: 0, runtimeErrors: 1 });
  });

  it("обычный TypeError в коде приложения — это падение поведения", () => {
    const parsed = parseVitestReport({
      testResults: [suite({ assertionResults: [assertion("failed", ["TypeError: Cannot read properties of undefined"])] })],
    });
    expect(parsed).toMatchObject({ failedTests: 1, runtimeErrors: 0 });
  });

  it("numRuntimeErrorTestSuites из контракта учитывается, если есть", () => {
    expect(parseVitestReport({ numRuntimeErrorTestSuites: 2, testResults: [] })).toMatchObject({ runtimeErrors: 2 });
  });

  it.each([null, "text", {}, { testResults: "x" }])("не отчёт → null: %j", (raw) => {
    expect(parseVitestReport(raw)).toBeNull();
  });
});

// --- запуск на игрушечном приложении ---

let root: string;
let template: string; // базовая копия с установленными зависимостями: ставим один раз
let app: string;
let baseSha: string;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const put = (p: string, content: string) => {
  mkdirSync(path.dirname(path.join(app, p)), { recursive: true });
  writeFileSync(path.join(app, p), content);
};
const read = (p: string) => readFileSync(path.join(app, p), "utf8");
const vitestCalls = () =>
  readFileSync(path.join(app, "vitest.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const OPTS = { outputBytes: 26_000 };

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "regression-"));
  template = path.join(root, "template");
  for (const [p, content] of Object.entries(toyAppFiles())) {
    mkdirSync(path.dirname(path.join(template, p)), { recursive: true });
    writeFileSync(path.join(template, p), content);
  }
  git(template, "init", "--quiet");
  git(template, "add", "--all");
  git(template, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");
  const setup = await installDependencies(template, { store: path.join(root, "store") });
  if (!setup.ok) throw new Error(setup.detail);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  app = path.join(root, `app-${Math.random().toString(36).slice(2)}`);
  execFileSync("cp", ["-a", template, app]);
  baseSha = git(app, "rev-parse", "HEAD").trim();
});
afterEach(() => rmSync(app, { recursive: true, force: true }));

describe("checkRegression", () => {
  it("тест падает на исходной версии → failedOnBase, хотя на кандидате он проходит", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("src/search.ts", FIXED_SEARCH);

    const r = await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS);

    expect(r).toMatchObject({ failedOnBase: true, failedTests: 1, runtimeErrors: 0, files: ["tests/search.test.ts"] });
    expect(r.output).toContain("✗ tests/search.test.ts behaviour: AssertionError");
  });

  it("vitest запускается с json-отчётом в файл вне копии и только с новыми тестами", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);

    await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS);

    const [args] = vitestCalls();
    expect(args?.slice(0, 3)).toEqual(["run", "tests/search.test.ts", "--reporter=json"]);
    const out = args?.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length) ?? "";
    expect(path.isAbsolute(out)).toBe(true);
    expect(out.startsWith(app)).toBe(false);
    expect(existsSync(out)).toBe(false); // временный отчёт убран
  });

  it("тест проходит и на базе → не воспроизведено", async () => {
    put("tests/search.test.ts", ALWAYS_PASSING_TEST);
    put("src/search.ts", FIXED_SEARCH);

    expect(await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS)).toMatchObject({
      failedOnBase: false,
      failedTests: 0,
      runtimeErrors: 0,
    });
  });

  it("тест импортирует новый модуль кандидата → на базе ошибка импорта, не воспроизведено", async () => {
    put("tests/search.test.ts", IMPORTING_TEST);
    put("src/search-params.ts", "export const x = 1;\n");
    put("src/search.ts", FIXED_SEARCH);

    const r = await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS);

    expect(r).toMatchObject({ failedOnBase: false, failedTests: 0, runtimeErrors: 1 });
    expect(r.output).toContain("Cannot find module 'src/search-params.ts'");
  });

  it("один тест падает честно, другой не загрузился → не воспроизведено: ошибок запуска быть не должно", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("tests/params.test.ts", IMPORTING_TEST);
    put("src/search-params.ts", "export const x = 1;\n");

    expect(await checkRegression(app, baseSha, ["tests/params.test.ts", "tests/search.test.ts"], OPTS)).toMatchObject({
      failedOnBase: false,
      failedTests: 1,
      runtimeErrors: 1,
    });
  });

  it("код выхода 0 при упавшем тесте в отчёте → не воспроизведено (нужны оба признака)", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST + "// EXIT_ZERO\n");

    expect(await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS)).toMatchObject({
      failedOnBase: false,
      failedTests: 1,
    });
  });

  it("vitest не оставил отчёта → не воспроизведено, runtimeErrors=1", async () => {
    put("tests/search.test.ts", "// NO_REPORT\n");

    expect(await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS)).toMatchObject({
      failedOnBase: false,
      runtimeErrors: 1,
    });
  });

  it("кандидат возвращается целиком: правки, новые файлы и каталоги, тест", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("src/search.ts", FIXED_SEARCH);
    put("src/params/parse.ts", "export const parse = 1;\n");
    put("public/api.js", "export const searchUrl = (q) => `/api/search?q=${q}`;\n");
    const before = await changedFiles(app, baseSha);

    await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS);

    expect(await changedFiles(app, baseSha)).toEqual(before);
    expect(Object.keys(before)).toHaveLength(4);
  });

  it("на время запуска код действительно базовый: новый файл убран, правка откатана", async () => {
    // тест «видит» код: проверяет, что правки кандидата на время запуска нет
    put("tests/search.test.ts", "// EXPECT:src/search.ts:p.get('q');\n");
    put("src/search.ts", FIXED_SEARCH);

    const r = await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS);

    expect(r.failedTests).toBe(0); // на базе в search.ts именно исходный код → проверка прошла
    expect(read("src/search.ts")).toBe(FIXED_SEARCH);
    expect(BUGGY_SEARCH).toContain("p.get('q');");
  });

  it("node_modules и игнорируемые файлы откат не трогает", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);

    await checkRegression(app, baseSha, ["tests/search.test.ts"], OPTS);

    expect(existsSync(path.join(app, "node_modules", ".modules.yaml"))).toBe(true);
  });
});
