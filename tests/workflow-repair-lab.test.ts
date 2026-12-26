import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIncidentKey } from "../src/incident.ts";
import { runWorkflow, type Run, type RunInput } from "../src/operations/run-workflow.ts";
import type { ModelReply, SdkEvent } from "../src/types.ts";
import { startGithubDouble } from "./helpers/github-double.ts";

// Настоящее приложение и настоящий Vitest 5: INCIDENT_LAB=../incident-lab make test
// (хранилище pnpm заполняет make app-store). Скриптовая модель пишет то, что написала бы живая
const LAB = path.resolve(process.env.INCIDENT_LAB ?? "../incident-lab");

// Регрессионный тест: URL строит клиент, запрос обрабатывает настоящий сервер, проверяется содержимое
const REGRESSION_TEST = `import { afterAll, beforeAll, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchUrl } from "../public/api.js";

let child: ChildProcess;
let dir: string;
let base: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "search-url-"));
  child = spawn(process.execPath, ["src/server.ts"], {
    env: { ...process.env, DATA_DIR: dir, PORT: "0", HOST: "127.0.0.1", RELEASE: "t", RUN_ID: "t" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  base = await new Promise<string>((resolve) => {
    child.stdout?.on("data", (chunk) => {
      for (const line of chunk.toString().trim().split("\\n")) {
        const message = JSON.parse(line);
        if (message.listening) resolve(\`http://127.0.0.1:\${message.listening.port}\`);
      }
    });
  });
});

afterAll(async () => {
  child.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

test("client search URL finds matching products", async () => {
  const response = await fetch(base + searchUrl("книга"));
  const body = await response.json();
  expect(body.products?.map((p: { id: number }) => p.id)).toEqual([1]);
});
`;

let workDir: string;
let savedStore: string | undefined;

describe.skipIf(!process.env.INCIDENT_LAB)("phase=repair на настоящем incident-lab", () => {
  const sha = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: LAB, encoding: "utf8" }).trim();
  const event = (): SdkEvent =>
    ({
      event_id: "lab-e1",
      release: sha(),
      tags: { route: "/api/search" },
      exception: {
        values: [
          {
            type: "Error",
            value: "Missing required search parameter q",
            stacktrace: { frames: [{ filename: "/app/src/search.ts", function: "searchProducts", lineno: 5, in_app: true }] },
          },
        ],
      },
    }) as SdkEvent;
  const report = () => ({
    incidentKey: buildIncidentKey(event()),
    title: "Клиент шлёт query, сервер ждёт q",
    facts: [{ claim: "Сервер не получил q", refs: ["event:lab-e1"] }],
    hypotheses: [{ claim: "Имя параметра расходится", refs: ["event:lab-e1"], check: "Регрессионный тест" }],
    questions: [],
    action: "Исправить клиент",
  });
  const call = (name: string, args: object = {}): ModelReply => ({ calls: [{ id: name, name, arguments: args }] });
  const replies = (testContent: string, fix: boolean): ModelReply[] => [
    call("read_event"),
    call("read_file", { path: "src/search.ts" }),
    { calls: [], report: report() },
    call("write_file", { path: "tests/search-url.test.ts", content: testContent }),
    ...(fix
      ? [call("write_file", { path: "public/api.js", content: "export function searchUrl(term) {\n  return `/api/search?q=${encodeURIComponent(term)}`;\n}\n" })]
      : []),
    { calls: [], report: report() },
  ];
  const input = (r: ModelReply[], extra: Partial<RunInput> = {}): RunInput => ({
    repository: { url: LAB },
    event: event(),
    model: { provider: "scripted", replies: r },
    phase: "repair",
    ...extra,
  });
  async function run(i: RunInput): Promise<Run> {
    const result = await runWorkflow(i, workDir);
    if ("error" in result) throw new Error(result.error);
    return result;
  }

  beforeAll(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "wf-lab-"));
    savedStore = process.env.APP_PNPM_STORE;
    process.env.APP_PNPM_STORE ??= path.resolve("var/pnpm-store");
  });
  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
    if (savedStore === undefined) delete process.env.APP_PNPM_STORE;
  });

  it("тест через клиентский searchUrl падает на исходной версии, исправление проходит все проверки → VERIFIED_LOCAL", async () => {
    const r = replies(REGRESSION_TEST, true);
    r.splice(5, 0, call("verify_app")); // после исправления
    r.splice(4, 0, call("verify_app")); // и до него
    const result = await run(input(r));

    const verified = result.repair?.trace.filter((t) => t.name === "verify_app").map((t) => t.result);
    expect(verified).toMatchObject([
      { ok: true, data: { passed: false, controlsPassed: true, errors: 3 } },
      { ok: true, data: { passed: true, errors: 0 } },
    ]);

    expect(result.stop).toBe("VERIFIED_LOCAL");
    expect(result.checks?.passed).toBe(true);
    expect(result.verification).toMatchObject({ passed: true, errors: 0, successes: 3 });
    expect(result.regression).toMatchObject({ failedOnBase: true, failedTests: 1, runtimeErrors: 0 });
    expect(result.changedFiles?.["public/api.js"]).toContain("?q=");
  }, 120_000);

  it("тест импортирует функцию, которой нет в исходном api.js → ошибка импорта, REGRESSION_NOT_REPRODUCED", async () => {
    const importsNew = REGRESSION_TEST.replace("import { searchUrl }", "import { searchUrl, buildSearchUrl }").replace(
      "searchUrl(\"книга\")",
      "buildSearchUrl(\"книга\")",
    );
    const r = replies(importsNew, false);
    r.splice(4, 0, call("write_file", {
      path: "public/api.js",
      content: "export function searchUrl(term) {\n  return `/api/search?q=${encodeURIComponent(term)}`;\n}\nexport const buildSearchUrl = searchUrl;\n",
    }));

    const result = await run(input(r, { config: { maxTurns: 3 } })); // ровно одна проверка кандидата

    expect(result.stop).toBe("REGRESSION_NOT_REPRODUCED");
    expect(result.regression).toMatchObject({ failedOnBase: false, runtimeErrors: 1 });
    expect(result.regression?.output).toContain("is not a function");
  }, 120_000);

  it("полный проход до PR: подставной GitHub курса из того же incident-lab, дерево PR равно проверенному", async () => {
    const gh = await startGithubDouble(LAB);
    try {
      const github = { repository: "student/incident-lab", apiBase: gh.apiBase, ciTimeoutMs: 1_000 };
      const result = await run(input(replies(REGRESSION_TEST, true), { github }));

      expect(result.stop).toBe("PR_OPENED");
      expect(result.verification?.release).toBe(result.localCommitSha);
      const tree = execFileSync("git", ["rev-parse", `${result.commitSha}^{tree}`], {
        env: { ...process.env, GIT_DIR: gh.gitDir },
        encoding: "utf8",
      }).trim();
      expect(tree).toBe(result.treeSha);
      expect(gh.state.prs).toHaveLength(1);
      expect(gh.state.prs[0]!.body).toContain(`Closes #${result.publication?.issueNumber}`);
      expect(result.patch).toContain("?q=");
    } finally {
      await gh.close();
    }
  }, 120_000);

  it("патч на одну книгу: свой тест, все тесты и линтер зелёные, но поиск неверен → VERIFICATION_FAILED", async () => {
    const r = replies(REGRESSION_TEST, false);
    r.splice(4, 0, call("write_file", {
      path: "public/api.js",
      content: "export function searchUrl(term) {\n  return `/api/search?q=${encodeURIComponent(term ? \"книга\" : term)}`;\n}\n",
    }));

    const result = await run(input(r, { config: { maxTurns: 3 } }));

    expect(result.stop).toBe("VERIFICATION_FAILED");
    expect(result.regression?.failedOnBase).toBe(true);
    expect(result.checks?.passed).toBe(true);
    expect(result.verification).toMatchObject({ passed: false, errors: 2 });
  }, 120_000);
});
