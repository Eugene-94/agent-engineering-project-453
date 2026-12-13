import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSafeFilePath } from "../src/paths.ts";
import { createWorkspace } from "../src/workspace.ts";
import { readFile } from "../src/tools/file-reader.ts";
import type { SdkEvent } from "../src/types.ts";

let sandbox: string; // всё временное здесь
let repo: string; // «incident-lab» с двумя коммитами
let workDir: string; // сюда createWorkspace кладёт копии
let firstSha: string;
let secondSha: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@test", ...args], { cwd, encoding: "utf8" }).trim();

const eventFor = (release: string): SdkEvent => ({ event_id: "e1", release });

beforeAll(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), "ws-"));
  repo = path.join(sandbox, "repo");
  workDir = path.join(sandbox, "work");

  mkdirSync(path.join(repo, "src"), { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main");

  writeFileSync(path.join(repo, "src/search.ts"), "export const v = 1;\n");
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "-m", "first");
  firstSha = git(repo, "rev-parse", "HEAD");

  writeFileSync(path.join(repo, "src/search.ts"), "export const v = 2;\n");
  git(repo, "commit", "--quiet", "-am", "second");
  secondSha = git(repo, "rev-parse", "HEAD");
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("createWorkspace: режим url", () => {
  it("клонирует в отдельный каталог, baseSha = release", async () => {
    const ws = await createWorkspace({ url: repo, ref: secondSha }, eventFor(secondSha), workDir);

    expect(ws).toMatchObject({ ok: true, baseSha: secondSha });
    if (!ws.ok) return;
    expect(path.dirname(ws.dir)).toBe(workDir);
    expect(readFileSync(path.join(ws.dir, "src/search.ts"), "utf8")).toBe("export const v = 2;\n");
  });

  it("checkout старого ref даёт старый код", async () => {
    const ws = await createWorkspace({ url: repo, ref: firstSha }, eventFor(firstSha), workDir);

    expect(ws).toMatchObject({ ok: true, baseSha: firstSha });
    if (!ws.ok) return;
    expect(readFileSync(path.join(ws.dir, "src/search.ts"), "utf8")).toBe("export const v = 1;\n");
  });

  it("каждый вызов — новая копия, исходный репозиторий не трогается", async () => {
    const a = await createWorkspace({ url: repo, ref: secondSha }, eventFor(secondSha), workDir);
    const b = await createWorkspace({ url: repo, ref: secondSha }, eventFor(secondSha), workDir);

    expect(a.ok && b.ok && a.dir !== b.dir).toBe(true);
    expect(git(repo, "rev-parse", "HEAD")).toBe(secondSha);
  });

  it("SHA клона не совпал с release — SOURCE_REF_MISMATCH, копия удалена", async () => {
    const ws = await createWorkspace({ url: repo, ref: firstSha }, eventFor(secondSha), workDir);

    expect(ws).toEqual({ ok: false, stop: "SOURCE_REF_MISMATCH", expected: secondSha, actual: firstSha });
  });

  it("без ref сверяется HEAD клона", async () => {
    expect(await createWorkspace({ url: repo }, eventFor(secondSha), workDir)).toMatchObject({ ok: true });
    expect(await createWorkspace({ url: repo }, eventFor(firstSha), workDir)).toMatchObject({
      ok: false,
      stop: "SOURCE_REF_MISMATCH",
    });
  });

  it("относительный локальный путь считается от текущего каталога", async () => {
    const relative = path.relative(process.cwd(), repo);
    const ws = await createWorkspace({ url: relative, ref: secondSha }, eventFor(secondSha), workDir);

    expect(ws).toMatchObject({ ok: true, baseSha: secondSha });
  });

  it("несуществующий репозиторий — CLONE_FAILED, без падения", async () => {
    const ws = await createWorkspace({ url: path.join(sandbox, "nope") }, eventFor(secondSha), workDir);

    expect(ws).toMatchObject({ ok: false, error: "CLONE_FAILED" });
  });

  it("url, похожий на опцию git, не исполняется как флаг", async () => {
    const ws = await createWorkspace({ url: "--upload-pack=touch /tmp/pwned" }, eventFor(secondSha), workDir);

    expect(ws).toMatchObject({ ok: false, error: "CLONE_FAILED" });
  });
});

describe("createWorkspace: режим files", () => {
  const files = {
    "src/search.ts": "export const v = 3;\n",
    "public/api.js": "export const searchUrl = () => '/api/search';\n",
  };

  it("пишет файлы, делает git-коммит, baseSha = HEAD новой копии", async () => {
    const ws = await createWorkspace({ files }, eventFor("any-release"), workDir);

    expect(ws.ok).toBe(true);
    if (!ws.ok) return;
    expect(ws.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(ws.dir, "rev-parse", "HEAD")).toBe(ws.baseSha);
    expect(git(ws.dir, "status", "--porcelain")).toBe("");
    expect(readFileSync(path.join(ws.dir, "public/api.js"), "utf8")).toBe(files["public/api.js"]);
  });

  it("стыкуется с readFile", async () => {
    const ws = await createWorkspace({ files }, eventFor("any-release"), workDir);
    if (!ws.ok) throw new Error("workspace failed");

    const result = readFile(ws.dir, { path: "src/search.ts", from: 1, to: 1 });
    expect(result.ok && result.data.lines).toEqual(["export const v = 3;"]);
  });

  it("ref совпал с release — ок", async () => {
    expect(await createWorkspace({ files, ref: "abc" }, eventFor("abc"), workDir)).toMatchObject({ ok: true });
  });

  it("ref не совпал с release — SOURCE_REF_MISMATCH до записи файлов", async () => {
    const before = existsSync(workDir) ? readdir(workDir) : [];
    const ws = await createWorkspace({ files, ref: "abc" }, eventFor("def"), workDir);

    expect(ws).toEqual({ ok: false, stop: "SOURCE_REF_MISMATCH", expected: "def", actual: "abc" });
    expect(readdir(workDir)).toEqual(before);
  });

  it.each(["../escape.ts", "/etc/passwd", ".git/config", "node_modules/x.js", ".env", "src/.env", "src/../x"])(
    "недопустимый путь %s — PATH_DENIED",
    async (bad) => {
      const ws = await createWorkspace({ files: { ...files, [bad]: "x" } }, eventFor("r"), workDir);
      expect(ws).toEqual({ ok: false, error: "PATH_DENIED", detail: bad });
    },
  );

  it("isSafeFilePath пропускает обычные пути", () => {
    expect(isSafeFilePath("src/search.ts")).toBe(true);
    expect(isSafeFilePath("tests/application.test.ts")).toBe(true);
    expect(isSafeFilePath(".github/workflows/check.yml")).toBe(true);
  });
});

describe("createWorkspace: без url и files", () => {
  it("INVALID_REPOSITORY", async () => {
    expect(await createWorkspace({}, eventFor("r"), workDir)).toMatchObject({ ok: false, error: "INVALID_REPOSITORY" });
  });
});

function readdir(dir: string): string[] {
  return execFileSync("ls", ["-1", dir], { encoding: "utf8" }).split("\n").filter(Boolean).sort();
}
