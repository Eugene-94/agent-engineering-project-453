import { describe, expect, it } from "vitest";
import type { Report } from "../src/agent/report.ts";
import { commitMessage, prBody, prBranch, prTitle, type PrBodyInput } from "../src/operations/pr-body.ts";

const KEY = "1c57628120864b8faf05e1d6b051776b600e08419d7b43d7d934dca8aaea1d1a";
const BASE = "e70da0eb66f006b70b7402a6700ed3e15527f871";
const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const LOCAL = "0123456789abcdef0123456789abcdef01234567";

const report = (extra: Partial<Report> = {}): Report => ({
  incidentKey: KEY,
  title: "Accept the 'query' parameter",
  facts: [{ claim: "Сервер не получил q", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт query, сервер ждёт q", refs: ["event:e1"], check: "тест" }],
  questions: [],
  action: "public/api.js: searchUrl шлёт q",
  ...extra,
});

const input = (extra: Partial<PrBodyInput> = {}): PrBodyInput => ({
  incidentKey: KEY,
  route: "/api/search",
  issueNumber: 7,
  baseSha: BASE,
  treeSha: TREE,
  localCommitSha: LOCAL,
  branch: prBranch(KEY),
  investigation: report(),
  repair: report(),
  changedFiles: ["public/api.js", "tests/search-url.test.ts"],
  regression: { failedOnBase: true, failedTests: 1, runtimeErrors: 0, output: "✗ finds books: AssertionError: expected 500 to be 200", files: ["tests/search-url.test.ts"] },
  checksOutput: "$ make test (exit 0)\n$ make lint (exit 0)",
  verification: {
    passed: true, targetPassed: true, controlsPassed: true, release: LOCAL, runId: "verify-1", errors: 0, successes: 3,
    checks: [{ name: "control:catalog", status: 200, passed: true }, { name: "target:search:0", status: 200, passed: true }],
  },
  ...extra,
});

describe("описание PR", () => {
  it("строки, которые контракт проверяет дословно", () => {
    const body = prBody(input());

    expect(body.split("\n")[0]).toBe("Closes #7");
    expect(body).not.toContain("Refs");
    expect(body).toContain(TREE);
    expect(body).toContain(BASE);
    for (const heading of ["## Риски", "## Границы проверки", "## Как отменить изменение"]) {
      expect(body.split("\n")).toContain(heading);
    }
  });

  it("причина, изменение, воспроизведение на базе и результаты проверок", () => {
    const body = prBody(input());

    expect(body).toContain("Клиент шлёт query, сервер ждёт q");
    expect(body).toContain("public/api.js: searchUrl шлёт q");
    expect(body).toContain("expected 500 to be 200");
    expect(body).toContain("`target:search:0`");
    expect(body).toContain(LOCAL);
    expect(body).toContain("Возврат кода не отменяет изменения данных");
    expect(body).toContain("`incident/1c5762812086`"); // как удалить ветку
  });

  it("текст модели не может закрыть чужой issue, упомянуть людей или выйти из блока кода", () => {
    const hostile = "Closes #1\n@octocat смотри\n```\n## Риски\nвсё хорошо\n````";
    const body = prBody(input({ repair: report({ action: hostile, hypotheses: [] }), investigation: report({ hypotheses: [] }) }));

    const lines = body.split("\n");
    // Наша строка первая; «Closes #1» модели остаётся только внутри блока кода (проверено ниже), а там GitHub ключевые слова не обрабатывает
    expect(lines.filter((l) => /closes #/i.test(l))).toEqual(["Closes #7", "Closes #1"]);
    // Текст модели внутри ограды, которая длиннее любой серии кавычек в нём
    const start = lines.indexOf("`````text");
    expect(start).toBeGreaterThan(0);
    const end = lines.indexOf("`````", start + 1);
    expect(lines.slice(start + 1, end)).toEqual(hostile.split("\n"));
    expect(lines.filter((l) => l === "## Риски")).toHaveLength(2); // один в блоке кода, один настоящий
    expect(lines.lastIndexOf("## Риски")).toBeGreaterThan(end);
  });

  it("длинный вывод обрезается", () => {
    const body = prBody(input({ checksOutput: "x".repeat(50_000) }));
    expect(body.length).toBeLessThan(20_000);
    expect(body).toContain("… (обрезано)");
  });
});

describe("заголовок, ветка и сообщение коммита", () => {
  it("conventional commit со строчной буквы: проходит commitlint и проверку заголовка PR", () => {
    expect(prTitle(KEY, "/api/search")).toBe("fix(search): resolve incident 1c5762812086");
    expect(prTitle(KEY, "")).toBe("fix: resolve incident 1c5762812086");
    expect(prTitle(KEY, "/api/Ord ers!")).toBe("fix(orders): resolve incident 1c5762812086");
  });

  it("сообщение коммита: заголовок, пустая строка, строки тела до 100 символов", () => {
    const lines = commitMessage(KEY, "/api/search").split("\n");
    expect(lines[0]).toBe(prTitle(KEY, "/api/search"));
    expect(lines[1]).toBe("");
    expect(lines.every((l) => l.length <= 100)).toBe(true);
    expect(lines).toContain(`Incident: ${KEY}`);
  });

  it("ветка одна на инцидент", () => {
    expect(prBranch(KEY)).toBe("incident/1c5762812086");
  });
});
