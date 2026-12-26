import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIncidentKey } from "../src/incident.ts";
import { runWorkflow, type Run, type RunInput } from "../src/operations/run-workflow.ts";
import type { ModelReply, SdkEvent } from "../src/types.ts";
import { fault, gitRepo, startGithubDouble, type GithubDouble } from "./helpers/github-double.ts";
import { CLIENT_TEST, toyShopAppFiles } from "./helpers/toy-app.ts";
import { FIXED_API } from "./helpers/toy-shop.ts";

// Полный проход до PR на игрушечном магазине. Подставной GitHub курса клонирует тот же
// репозиторий, поэтому SHA исходной версии ему известен, как при работе с настоящим GitHub
let root: string;
let source: string;
let baseSha: string;
let savedStore: string | undefined;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "wf-publish-"));
  source = path.join(root, "app");
  baseSha = gitRepo(source, toyShopAppFiles());
  savedStore = process.env.APP_PNPM_STORE;
  process.env.APP_PNPM_STORE = path.join(root, "store");
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  if (savedStore === undefined) delete process.env.APP_PNPM_STORE;
  else process.env.APP_PNPM_STORE = savedStore;
});

const event = (release: string): SdkEvent =>
  ({
    event_id: "e1",
    release,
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
  }) as SdkEvent;
const KEY = buildIncidentKey(event(""));

const call = (name: string, args: object = {}): ModelReply => ({ calls: [{ id: name, name, arguments: args }] });
const report = (title: string) => ({
  incidentKey: KEY,
  title,
  facts: [{ claim: "Сервер не получил q", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт query, сервер ждёт q", refs: ["event:e1"], check: "Регрессионный тест" }],
  questions: [],
  action: "public/api.js: searchUrl шлёт q; tests/search.test.ts: новый тест",
});
const INVESTIGATION: ModelReply[] = [call("read_event"), call("read_file", { path: "src/search.ts" }), { calls: [], report: report("Расследование") }];
const ADD_TEST = call("write_file", { path: "tests/search.test.ts", content: CLIENT_TEST });
const FIX = call("write_file", { path: "public/api.js", content: FIXED_API });
const DONE: ModelReply = { calls: [], report: report("Исправление") };
const GOOD = [...INVESTIGATION, ADD_TEST, FIX, DONE];

const ghGit = (gh: GithubDouble, ...args: string[]) =>
  execFileSync("git", args, { env: { ...process.env, GIT_DIR: gh.gitDir }, encoding: "utf8" }).trim();

/** Свой подставной GitHub и свой файл состояния на тест: тесты идут одновременно. */
async function setup(unknownCommitsAsBase = false) {
  const gh = await startGithubDouble(source, unknownCommitsAsBase);
  const dir = mkdtempSync(path.join(root, "case-"));
  const statePath = path.join(dir, "state.json");
  const input = (replies: ModelReply[], extra: Partial<RunInput> = {}): RunInput => ({
    repository: { url: source },
    event: event(baseSha),
    model: { provider: "scripted", replies },
    github: { repository: "student/incident-lab", apiBase: gh.apiBase, ciTimeoutMs: 500 },
    statePath,
    ...extra,
  });
  const run = async (i: RunInput): Promise<Run> => {
    const result = await runWorkflow(i, dir);
    if ("error" in result) throw new Error(result.error);
    return result;
  };
  const state = () => JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown> & { publication: Record<string, unknown> };
  return { gh, input, run, state, statePath, close: () => gh.close() };
}

describe.concurrent("runWorkflow: публикация PR и CI", { timeout: 60_000 }, () => {
  it("проверенное исправление → PR_OPENED: дерево PR совпадает с проверенным, всё сохранено", async () => {
    const t = await setup();
    try {
      const r = await t.run(t.input(GOOD));

      expect(r.stop).toBe("PR_OPENED");
      // SHA: исходный, локальный (по нему проверено поведение), опубликованный и дерево
      expect(r.baseSha).toBe(baseSha);
      expect(r.verification?.release).toBe(r.localCommitSha);
      expect(r.commitSha).toBe(r.publication?.commitSha);
      expect(r.commitSha).not.toBe(r.localCommitSha);
      expect(ghGit(t.gh, "rev-parse", `${r.commitSha}^{tree}`)).toBe(r.treeSha);
      expect(r.publication).toEqual({
        issueUrl: "https://github.com/student/incident-lab/issues/1",
        issueNumber: 1,
        prUrl: "https://github.com/student/incident-lab/pull/2",
        prNumber: 2,
        branch: `incident/${KEY.slice(0, 12)}`,
        commitSha: r.commitSha,
        treeSha: r.treeSha,
        localCommitSha: r.localCommitSha,
        ciStatus: "success",
        ciUrl: "https://github.com/student/incident-lab/actions/runs/1",
      });
      // В PR то, что проверяет контракт
      const body = t.gh.state.prs[0]!.body;
      expect(body.split("\n")[0]).toBe("Closes #1");
      expect(body).toContain(r.treeSha!);
      expect(body).toContain(baseSha);
      expect(t.gh.state.prs[0]!.title).toBe("fix(search): resolve incident " + KEY.slice(0, 12));
      // CI спрошен у опубликованного коммита
      expect(t.gh.state.calls).toContain(`GET /commits/${r.commitSha}/check-runs`);
      expect(t.state()).toMatchObject({ stage: "pr_opened", lastStop: "PR_OPENED", publication: { ...r.publication, repository: "student/incident-lab" } });
    } finally {
      await t.close();
    }
  });

  it("повтор того же инцидента: те же issue и PR, дублей нет", async () => {
    const t = await setup();
    try {
      const first = await t.run(t.input(GOOD));
      const second = await t.run(t.input(GOOD));

      expect(second.stop).toBe("PR_OPENED");
      expect(second.publication).toMatchObject({ issueNumber: first.publication?.issueNumber, prNumber: first.publication?.prNumber });
      expect(t.gh.state.issues).toHaveLength(1);
      expect(t.gh.state.prs).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  it("ответ на создание PR потерян после записи → один PR, ссылка в результате и состоянии", async () => {
    const t = await setup();
    try {
      fault(t.gh, "POST", "/pulls");
      const r = await t.run(t.input(GOOD));

      expect(r.stop).toBe("PR_OPENED");
      expect(t.gh.state.prs).toHaveLength(1);
      expect(t.state().publication.prNumber).toBe(t.gh.state.prs[0]!.number);
    } finally {
      await t.close();
    }
  });

  it("CI упал → CI_FAILED, PR сохранён; phase=ci позже читает новый результат без модели", async () => {
    const t = await setup();
    try {
      t.gh.state.checkRuns = [{ name: "check", conclusion: "failure" }, { name: "lint", conclusion: "success" }];
      const r = await t.run(t.input(GOOD));
      expect(r).toMatchObject({ stop: "CI_FAILED", publication: { ciStatus: "failure", prNumber: 2 } });
      expect(t.state()).toMatchObject({ stage: "pr_opened", publication: { ciStatus: "failure" } });

      // CI перезапустили: идёт → CI_PENDING, закончился успешно → PR_OPENED
      t.gh.state.checkRuns = [{ name: "check", status: "in_progress", conclusion: null }];
      const calls = t.gh.state.calls.length;
      // replies пустые: обращение к модели уронило бы проход
      const pending = await t.run(t.input([], { phase: "ci" }));
      expect(pending).toMatchObject({ stop: "CI_PENDING", commitSha: r.commitSha, publication: { ciStatus: "pending" } });
      expect(t.gh.state.calls.slice(calls).every((c) => c === `GET /commits/${r.commitSha}/check-runs`)).toBe(true);

      t.gh.state.checkRuns = [{ name: "check", conclusion: "success" }];
      const passed = await t.run(t.input([], { phase: "ci" }));
      expect(passed).toMatchObject({ stop: "PR_OPENED", treeSha: r.treeSha, localCommitSha: r.localCommitSha });
      expect(t.state()).toMatchObject({ stage: "pr_opened", lastStop: "PR_OPENED", publication: { ciStatus: "success", prNumber: 2 } });
      expect(t.gh.state.prs).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  it("phase=ci без опубликованного PR → STATE_PR_REQUIRED", async () => {
    const t = await setup();
    try {
      await t.run(t.input(GOOD, { phase: "investigate" }));
      expect(t.state().stage).toBe("issue_opened");

      expect((await t.run(t.input([], { phase: "ci" }))).stop).toBe("STATE_PR_REQUIRED");
    } finally {
      await t.close();
    }
  });

  it("кандидат не прошёл проверки → PR нет, issue остаётся; ссылка на прежний PR не теряется", async () => {
    const t = await setup();
    try {
      await t.run(t.input(GOOD));
      const failed = await t.run(t.input([...INVESTIGATION, ADD_TEST, DONE], { config: { maxTurns: 3 } }));

      expect(failed.stop).toBe("CHECKS_FAILED");
      expect(failed).not.toHaveProperty("commitSha");
      expect(t.gh.state.prs).toHaveLength(1);
      expect(t.state()).toMatchObject({ stage: "pr_opened", lastStop: "CHECKS_FAILED", publication: { prNumber: 2 } });
    } finally {
      await t.close();
    }
  });

  it("dryRun: всё проверено, но GitHub и файл состояния не тронуты", async () => {
    const t = await setup();
    try {
      const r = await t.run(t.input(GOOD, { dryRun: true }));

      expect(r.stop).toBe("DRY_RUN");
      expect(r.localCommitSha).toBe(r.verification?.release);
      expect(t.gh.state.issues).toEqual([]);
      expect(t.gh.state.prs).toEqual([]);
      expect(existsSync(t.statePath)).toBe(false);
    } finally {
      await t.close();
    }
  });

  it("быстрая автопроверка (repository.files): базы на сервере нет, а дерево PR всё равно совпадает", async () => {
    // Сервер клонировал другой репозиторий и читает неизвестный коммит как свой исходный
    const other = path.join(mkdtempSync(path.join(root, "other-")), "repo");
    gitRepo(other, { "README.md": "другое приложение\n" });
    const gh = await startGithubDouble(other, true);
    const dir = mkdtempSync(path.join(root, "files-"));
    try {
      const result = await runWorkflow(
        {
          repository: { files: toyShopAppFiles() },
          event: event(""),
          model: { provider: "scripted", replies: GOOD },
          github: { repository: "student/incident-lab", apiBase: gh.apiBase, ciTimeoutMs: 500 },
        },
        dir,
      );
      if ("error" in result) throw new Error(result.error);

      expect(result.stop).toBe("PR_OPENED");
      expect(ghGit(gh, "rev-parse", `${result.commitSha}^{tree}`)).toBe(result.treeSha);
      expect(gh.state.prs[0]!.body).toContain(result.treeSha!);
    } finally {
      await gh.close();
    }
  });
});
