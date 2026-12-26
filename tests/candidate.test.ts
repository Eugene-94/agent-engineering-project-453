import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkCandidate } from "../src/app/candidate.ts";
import { installDependencies } from "../src/app/setup.ts";
import {
  ALWAYS_PASSING_TEST,
  CLIENT_TEST,
  FIXED_SEARCH,
  IMPORTING_TEST,
  REPRODUCING_TEST,
  toyShopAppFiles,
} from "./helpers/toy-app.ts";
import { FIXED_API } from "./helpers/toy-shop.ts";

const APP_FILES = toyShopAppFiles();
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
const read = (p: string) => readFileSync(path.join(app, p), "utf8");
const check = (signal?: AbortSignal, route = "/api/search") =>
  checkCandidate(app, baseSha, route, { outputBytes: 26_000, ...(signal ? { signal } : {}) });
// Поддельный vitest записывает свои аргументы. Файла нет — его не запускали
const vitestRan = () => existsSync(path.join(app, "vitest.log"));
const testedFiles = () => {
  const [first] = readFileSync(path.join(app, "vitest.log"), "utf8").split("\n");
  return (JSON.parse(first ?? "[]") as string[]).filter((a) => a !== "run" && !a.startsWith("--"));
};

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "candidate-"));
  template = path.join(root, "template");
  for (const [p, content] of Object.entries(APP_FILES)) write(template, p, content);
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
    expect(r.stop).not.toBe("REGRESSION_NOT_REPRODUCED");
    expect(read("src/search.ts")).toBe(FIXED_SEARCH);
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

describe("checkCandidate: все тесты, линтер и работающее приложение", () => {
  const started = () => existsSync(path.join(app, "started.jsonl")); // сервер магазина оставляет этот файл
  beforeEach(() => {
    put("tests/search-url.test.ts", CLIENT_TEST);
    put("public/api.js", FIXED_API);
  });

  it("всё прошло → ok и результаты всех проверок", async () => {
    const r = await check();

    expect(r).toMatchObject({
      ok: true,
      regression: { failedOnBase: true },
      checks: { passed: true },
      verification: { passed: true, errors: 0, successes: 3 },
      changedFiles: { "public/api.js": FIXED_API, "tests/search-url.test.ts": CLIENT_TEST },
    });
    expect(r).not.toHaveProperty("stop");
    expect(r).not.toHaveProperty("feedback");
    // Поведение проверено у локального коммита: его SHA — метка версии в проверке
    expect(r.localCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(r.verification?.release).toBe(r.localCommitSha);
    expect(r.localCommitSha).not.toBe(baseSha);
    expect(git(app, "rev-parse", `${r.localCommitSha}^`).trim()).toBe(baseSha); // родитель — база
    expect(git(app, "rev-parse", `${r.localCommitSha}^{tree}`).trim()).toBe(r.treeSha);
    // В коммите ровно изменения кандидата, HEAD рабочей копии не сдвинут
    expect(git(app, "diff", "--name-only", baseSha, r.localCommitSha!).trim().split("\n").sort()).toEqual(Object.keys(r.changedFiles).sort());
    expect(git(app, "rev-parse", "HEAD").trim()).toBe(baseSha);
  });

  it.each([
    ["старый тест", "BREAKS_OLD_TEST", "make test"],
    ["линтер", "BAD_LINT", "make lint"],
  ])("упал %s → CHECKS_FAILED с выводом, приложение не запускается", async (_, marker, command) => {
    put("src/extra.ts", `// ${marker}\n`);

    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "CHECKS_FAILED", checks: { passed: false }, regression: { failedOnBase: true } });
    expect(r.feedback).toContain(`$ ${command}`);
    expect(r.feedback).toContain("src/extra.ts");
    expect(r).not.toHaveProperty("verification");
    expect(started()).toBe(false);
  });

  it("файлы форматируются до линтера, changedFiles берёт уже отформатированное", async () => {
    put("src/extra.ts", "// UNFORMATTED\n");

    const r = await check();

    expect(r.ok).toBe(true);
    expect(r.changedFiles["src/extra.ts"]).toBe("// FORMATTED\n");
  });

  it("патч на одну книгу: тесты и линтер зелёные, но приложение работает неверно → VERIFICATION_FAILED", async () => {
    put("public/api.js", "export const searchUrl = () => '/api/search?q=' + encodeURIComponent('книга');\n");

    const r = await check();

    expect(r).toMatchObject({ ok: false, stop: "VERIFICATION_FAILED", checks: { passed: true }, verification: { passed: false, errors: 2 } });
    expect(r.feedback).toContain("- target:search:1: HTTP 200");
    expect(r.feedback).toContain("- target:search:2: HTTP 200");
    expect(r.feedback).not.toContain("- target:search:0"); // прошедшие запросы не перечисляются
    expect(r.feedback).not.toMatch(/блокнот|not-a-product/i); // строки поиска не раскрываем: под них можно подогнать код
  });

  it("исправление сломало запуск сервера → модель получает его ошибку", async () => {
    put("src/server.ts", "throw new Error('cannot start');\n");

    const r = await check();

    expect(r.stop).toBe("VERIFICATION_FAILED");
    expect(r.feedback).toContain("- control:catalog: no response");
    expect(r.feedback).toContain("cannot start");
  });

  it("незнакомый маршрут → UNSUPPORTED_ROUTE, а не провал исправления", async () => {
    const r = await check(undefined, "/api/foo");

    expect(r).toMatchObject({ ok: false, stop: "UNSUPPORTED_ROUTE", checks: { passed: true } });
    expect(r).not.toHaveProperty("verification");
  });
});
