import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkCandidate } from "../src/app/candidate.ts";
import { installDependencies } from "../src/app/setup.ts";
import { ALWAYS_PASSING_TEST, FIXED_SEARCH, IMPORTING_TEST, REPRODUCING_TEST, toyAppFiles } from "./helpers/toy-app.ts";

let root: string;
let template: string; // базовая копия с установленными зависимостями: ставим один раз
let app: string;
let baseSha: string;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const write = (dir: string, p: string, content: string) => {
  mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
  writeFileSync(path.join(dir, p), content);
};
const put = (p: string, content: string) => write(app, p, content);
const check = (signal?: AbortSignal) =>
  checkCandidate(app, baseSha, "/api/search", { outputBytes: 26_000, ...(signal ? { signal } : {}) });
// Поддельный vitest записывает свои аргументы. Файла нет — его не запускали
const vitestRan = () => existsSync(path.join(app, "vitest.log"));
const testedFiles = () => {
  const [first] = readFileSync(path.join(app, "vitest.log"), "utf8").split("\n");
  return (JSON.parse(first ?? "[]") as string[]).filter((a) => a !== "run" && !a.startsWith("--"));
};

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "candidate-"));
  template = path.join(root, "template");
  for (const [p, content] of Object.entries(toyAppFiles())) write(template, p, content);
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

describe("checkCandidate: изменения и новый тест", () => {
  it("ничего не изменено → NO_CHANGE, тесты не запускаются", async () => {
    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "NO_CHANGE", changedFiles: {} });
    expect(r.feedback).toContain("No files were changed");
    expect(vitestRan()).toBe(false);
  });

  it.each([
    ["исправление без теста", "src/extra.ts"],
    ["вспомогательный файл в tests/", "tests/helpers/shop.ts"],
    ["имя без .test", "tests/search.ts"],
    ["тест не в корневой папке tests/", "src/tests/search.test.ts"],
  ])("%s → REGRESSION_TEST_REQUIRED, тесты не запускаются", async (_, file) => {
    put("src/search.ts", FIXED_SEARCH);
    put(file, REPRODUCING_TEST);

    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "REGRESSION_TEST_REQUIRED" });
    expect(r.feedback).toContain("tests/<name>.test.ts"); // модель должна узнать нужное имя файла
    expect(Object.keys(r.changedFiles).sort()).toEqual([file, "src/search.ts"].sort());
    expect(vitestRan()).toBe(false);
  });
});

describe("checkCandidate: новый тест на исходной версии", () => {
  it("тест падает на исходном коде → проверка пройдена, исправление осталось на месте", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("src/search.ts", FIXED_SEARCH);

    const r = await check();

    expect(r.regression).toMatchObject({ failedOnBase: true, failedTests: 1, runtimeErrors: 0 });
    expect(r.ok).toBe(true);
    expect(readFileSync(path.join(app, "src/search.ts"), "utf8")).toBe(FIXED_SEARCH);
  });

  it("запускаются только новые тесты: без старых и без вспомогательных файлов", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("tests/helpers/shop.ts", "export {};\n");
    put("src/search.ts", FIXED_SEARCH);

    await check();

    expect(testedFiles()).toEqual(["tests/search.test.ts"]);
  });

  it("тест всегда проходит → отказ: модель узнаёт, что он не ловит баг", async () => {
    put("tests/search.test.ts", ALWAYS_PASSING_TEST);
    put("src/search.ts", FIXED_SEARCH);

    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "REGRESSION_NOT_REPRODUCED", regression: { failedOnBase: false, runtimeErrors: 0 } });
    expect(r.feedback).toContain("passes on the original code");
  });

  it("тест импортирует модуль из исправления → отказ с другим советом и выводом запуска", async () => {
    put("tests/search.test.ts", IMPORTING_TEST);
    put("src/search-params.ts", "export const x = 1;\n");
    put("src/search.ts", FIXED_SEARCH);

    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "REGRESSION_NOT_REPRODUCED", regression: { runtimeErrors: 1 } });
    expect(r.feedback).toContain("could not run on the original code");
    expect(r.feedback).toContain("Cannot find module 'src/search-params.ts'");
    expect(r.feedback).not.toContain("[object Object]");
  });

  it("после отказа тест подменили на всегда зелёный → вторая попытка проверяется заново", async () => {
    put("src/search.ts", FIXED_SEARCH);
    put("tests/search.test.ts", REPRODUCING_TEST);
    expect((await check()).regression?.failedOnBase).toBe(true);

    put("tests/search.test.ts", ALWAYS_PASSING_TEST);

    expect((await check()).stop).toBe("REGRESSION_NOT_REPRODUCED");
  });

  it("тест падает и после исправления → CHECKS_FAILED с выводом теста", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("src/search.ts", "export const search = (p) => p.get('wrong');\n");

    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "CHECKS_FAILED", regression: { failedOnBase: true }, checks: { passed: false } });
    expect(r.feedback).toContain("still fails after your fix");
    expect(r.feedback).toContain("AssertionError");
  });

  it("сигнал этапа доходит до запуска тестов", async () => {
    put("tests/search.test.ts", REPRODUCING_TEST);
    put("src/search.ts", FIXED_SEARCH);

    const r = await check(AbortSignal.abort());

    expect(r.ok).toBe(false);
    expect(r.regression?.output).toContain("aborted");
    expect(vitestRan()).toBe(false);
  });
});
