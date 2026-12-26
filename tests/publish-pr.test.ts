import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitCandidate, type LocalCommit } from "../src/app/commit.ts";
import { summarize, waitForCi } from "../src/operations/ci-status.ts";
import { publishPr, type PublishPrInput } from "../src/operations/publish-pr.ts";
import { fault, gitRepo, startGithubDouble, type GithubDouble } from "./helpers/github-double.ts";

const FILES = {
  "src/search.ts": "export const search = (p) => p.get('q');\n",
  "public/api.js": "export const searchUrl = (q) => `/api/search?query=${q}`;\n",
  "public/logo.bin": "\u0000\u0001binary",
  "tests/application.test.ts": "// old\n",
  "README.md": "# app\n",
};
const FIX = "export const searchUrl = (q) => `/api/search?q=${q}`;\n";
const BRANCH = "incident/1c5762812086";

let root: string;
let source: string; // «репозиторий на GitHub»
let work: string;   // рабочая копия агента
let baseSha: string;
let gh: GithubDouble;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const ghGit = (...args: string[]) => execFileSync("git", args, { env: { ...process.env, GIT_DIR: gh.gitDir }, encoding: "utf8" }).trim();
const github = () => ({ repository: "student/incident-lab", apiBase: gh.apiBase, ciTimeoutMs: 1_000 });

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "publish-pr-"));
  source = path.join(root, "source");
  baseSha = gitRepo(source, FILES);
  work = path.join(root, "work");
  git(root, "clone", "--quiet", source, work);
  gh = await startGithubDouble(source);
});
afterEach(async () => {
  await gh.close();
  rmSync(root, { recursive: true, force: true });
});

/** Кандидат в рабочей копии: файлы на диск и локальный коммит, как делает checkCandidate. */
async function candidate(files: Record<string, string>): Promise<LocalCommit> {
  for (const [p, content] of Object.entries(files)) writeFileSync(path.join(work, p), content);
  return commitCandidate(work, baseSha, Object.keys(files), "fix(search): resolve incident 1c5762812086");
}

const input = (commit: LocalCommit, extra: Partial<PublishPrInput> = {}): PublishPrInput => ({
  github: github(),
  dir: work,
  baseSha,
  ...commit,
  branch: BRANCH,
  title: "fix(search): resolve incident 1c5762812086",
  message: "fix(search): resolve incident 1c5762812086",
  body: `Closes #1\n\ntree ${commit.treeSha}`,
  ...extra,
});

async function publish(i: PublishPrInput) {
  const r = await publishPr(i);
  if (!r.ok) throw new Error(r.error);
  return r.pr;
}

describe("commitCandidate", () => {
  it("коммит от базы с изменениями с диска; HEAD, индекс и рабочая копия не тронуты", async () => {
    const c = await candidate({ "public/api.js": FIX });

    expect(git(work, "rev-parse", `${c.localCommitSha}^`)).toBe(baseSha);
    expect(git(work, "rev-parse", `${c.localCommitSha}^{tree}`)).toBe(c.treeSha);
    expect(git(work, "show", `${c.localCommitSha}:public/api.js`) + "\n").toBe(FIX);
    expect(git(work, "diff", "--name-only", baseSha, c.localCommitSha)).toBe("public/api.js");
    expect(git(work, "rev-parse", "HEAD")).toBe(baseSha);
    expect(git(work, "status", "--porcelain")).toBe("M public/api.js");
  });

  it("вторая попытка — снова от базы, а не поверх первой", async () => {
    await candidate({ "public/api.js": "first\n" });
    const second = await candidate({ "public/api.js": FIX });
    expect(git(work, "rev-parse", `${second.localCommitSha}^`)).toBe(baseSha);
  });
});

describe("publishPr", () => {
  it("дерево на GitHub совпадает с проверенным, ветка от базы, PR в main", async () => {
    const c = await candidate({ "public/api.js": FIX, "tests/search-url.test.ts": "// new test\n" });

    const pr = await publish(input(c));

    expect(pr).toMatchObject({ prNumber: 1, branch: BRANCH, treeSha: c.treeSha });
    expect(pr.commitSha).not.toBe(c.localCommitSha); // коммиты разные: автор и время свои
    expect(ghGit("rev-parse", `${pr.commitSha}^{tree}`)).toBe(c.treeSha);
    expect(ghGit("rev-parse", `${pr.commitSha}^`)).toBe(baseSha);
    expect(ghGit("rev-parse", `refs/heads/${BRANCH}`)).toBe(pr.commitSha);
    expect(ghGit("log", "-1", "--format=%s", pr.commitSha)).toBe("fix(search): resolve incident 1c5762812086");
    expect(gh.state.prs).toMatchObject([{ number: 1, head: { ref: BRANCH }, base: { ref: "main" }, body: `Closes #1\n\ntree ${c.treeSha}` }]);
    // Бинарный файл не испорчен: дерево совпало, значит и он побайтно тот же
    expect(gh.state.calls).toContain("POST /git/blobs");
  });

  it("повтор того же дерева: новый коммит не создаётся, PR тот же", async () => {
    const c = await candidate({ "public/api.js": FIX });
    const first = await publish(input(c));
    gh.state.calls.length = 0;

    const second = await publish(input(c));

    expect(second).toEqual(first);
    expect(gh.state.prs).toHaveLength(1);
    expect(gh.state.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  });

  it("повтор с другим исправлением: ветка продвигается fast-forward, тот же PR с новым treeSha", async () => {
    const first = await publish(input(await candidate({ "public/api.js": "export const searchUrl = () => 'x';\n" })));
    const c = await candidate({ "public/api.js": FIX });

    const second = await publish(input(c));

    expect(second.prNumber).toBe(first.prNumber);
    expect(ghGit("rev-parse", `${second.commitSha}^`)).toBe(first.commitSha); // родитель — прежняя вершина
    expect(ghGit("rev-parse", `${second.commitSha}^{tree}`)).toBe(c.treeSha);
    expect(gh.state.prs).toHaveLength(1);
    expect(gh.state.prs[0]!.body).toContain(c.treeSha);
  });

  it.each([
    ["POST", "/pulls"],
    ["POST", "/git/refs"],
    ["POST", "/git/commits"],
    ["POST", "/git/trees"],
  ])("ответ на %s %s потерян после записи → один PR, ветка на нашем коммите", async (method, p) => {
    const c = await candidate({ "public/api.js": FIX });
    fault(gh, method, p);

    const pr = await publish(input(c));

    expect(gh.state.prs).toHaveLength(1);
    expect(ghGit("rev-parse", `refs/heads/${BRANCH}`)).toBe(pr.commitSha);
    expect(ghGit("rev-parse", `${pr.commitSha}^{tree}`)).toBe(c.treeSha);
  });

  it("ответ на PATCH ветки и PATCH PR потерян → повтор с новым исправлением всё равно доходит", async () => {
    await publish(input(await candidate({ "public/api.js": "export const searchUrl = () => 'x';\n" })));
    const c = await candidate({ "public/api.js": FIX });
    fault(gh, "PATCH", `/git/refs/heads/${BRANCH}`);
    fault(gh, "PATCH", "/pulls/1");

    const pr = await publish(input(c));

    expect(ghGit("rev-parse", `refs/heads/${BRANCH}`)).toBe(pr.commitSha);
    expect(gh.state.prs[0]!.body).toContain(c.treeSha);
  });

  it("дерево на GitHub не совпало с проверенным → TREE_MISMATCH, ни ветки, ни PR", async () => {
    const c = await candidate({ "public/api.js": FIX });

    const r = await publishPr(input({ ...c, treeSha: "0".repeat(40) }));

    expect(r).toEqual({ ok: false, error: "TREE_MISMATCH" });
    expect(gh.state.calls).not.toContain("POST /git/commits"); // стоп сразу после дерева
    expect(gh.state.prs).toEqual([]);
    expect(() => ghGit("rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`)).toThrow();
  });

  it("GitHub отвечает ошибкой → GITHUB_ERROR без подробностей", async () => {
    const c = await candidate({ "public/api.js": FIX });
    fault(gh, "POST", "/git/trees", 2); // и повтор тоже

    expect(await publishPr(input(c))).toEqual({ ok: false, error: "GITHUB_ERROR" });
  });

  it("базовой ветки нет → GITHUB_ERROR", async () => {
    const c = await candidate({ "public/api.js": FIX });
    expect(await publishPr(input(c, { github: { ...github(), base: "release" } }))).toEqual({ ok: false, error: "GITHUB_ERROR" });
  });
});

describe("CI опубликованного коммита", () => {
  const PR = "https://github.com/o/n/pull/1";
  const runs = (...list: [string, string, string | null][]) =>
    list.map(([name, status, conclusion]) => ({ name, status, conclusion, html_url: `https://ci/${name}` }));

  it.each([
    ["все прошли", runs(["check", "completed", "success"], ["lint", "completed", "skipped"]), "success", "https://ci/check"],
    ["одна упала, другая ещё идёт", runs(["check", "in_progress", null], ["lint", "completed", "failure"]), "failure", "https://ci/lint"],
    ["отменена", runs(["check", "completed", "cancelled"]), "failure", "https://ci/check"],
    ["ещё идут", runs(["check", "queued", null]), "pending", "https://ci/check"],
    ["проверок пока нет", [], "pending", `${PR}/checks`],
  ])("%s → %s", (_, list, status, url) => {
    expect(summarize(list, PR)).toMatchObject({ ciStatus: status, ciUrl: url });
  });

  it("берёт check-runs именно опубликованного коммита", async () => {
    const pr = await publish(input(await candidate({ "public/api.js": FIX })));

    const ci = await waitForCi(github(), pr.commitSha, pr.prUrl);

    expect(ci).toMatchObject({ ciStatus: "success", checks: [{ name: "check" }, { name: "lint" }] });
    expect(gh.state.calls).toContain(`GET /commits/${pr.commitSha}/check-runs`);
  });

  it("CI упал → failure сразу, с ссылкой на упавшую проверку", async () => {
    gh.state.checkRuns = [{ name: "check", conclusion: "failure" }, { name: "lint", conclusion: "success" }];
    const ci = await waitForCi(github(), baseSha, "https://github.com/o/n/pull/1");
    expect(ci).toMatchObject({ ciStatus: "failure", ciUrl: expect.stringContaining("/actions/runs/1") });
  });

  it("CI не закончился за ciTimeoutMs → pending; результат приходит, когда CI закончится", async () => {
    gh.state.checkRuns = [{ name: "check", status: "in_progress", conclusion: null }];
    const started = Date.now();
    expect((await waitForCi({ ...github(), ciTimeoutMs: 300 }, baseSha, "u")).ciStatus).toBe("pending");
    expect(Date.now() - started).toBeLessThan(3_000);

    setTimeout(() => (gh.state.checkRuns = [{ name: "check", conclusion: "success" }]), 200);
    expect((await waitForCi({ ...github(), ciTimeoutMs: 15_000 }, baseSha, "u")).ciStatus).toBe("success");
  }, 30_000);

  it("GitHub недоступен → pending, а не ошибка", async () => {
    const ci = await waitForCi({ repository: "o/n", apiBase: "http://127.0.0.1:9", ciTimeoutMs: 200 }, baseSha, "https://pr");
    expect(ci).toEqual({ ciStatus: "pending", ciUrl: "https://pr/checks", checks: [] });
  });
});
