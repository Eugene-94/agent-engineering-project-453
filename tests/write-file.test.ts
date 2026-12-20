import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTools, toolFunctions, toolsHash } from "../src/agent/tools.ts";
import { createRunState } from "../src/agent/run-state.ts";
import { isAllowedWritePath, MAX_FILE_BYTES } from "../src/paths.ts";
import { writeFile } from "../src/tools/file-writer.ts";
import type { SdkEvent } from "../src/types.ts";
import { changedFiles } from "../src/workspace.ts";

describe("isAllowedWritePath", () => {
  it.each(["src/search.ts", "public/api.js", "tests/application.test.ts", "tests/regression/search.test.ts"])(
    "разрешено: %s",
    (p) => expect(isAllowedWritePath(p)).toBe(true),
  );

  it.each([
    // корневые файлы читать можно, писать нельзя
    "README.md",
    "package.json",
    "Makefile",
    "tsconfig.json",
    // защищённая телеметрия, в том числе другим написанием пути
    "src/telemetry.ts",
    "./src/telemetry.ts",
    "src//telemetry.ts",
    "src/./telemetry.ts",
    // CI, Git, секреты, выход из каталога, зависимости
    ".github/workflows/check.yml",
    ".git/config",
    "src/.env",
    "src/.env.local",
    "../x.ts",
    "src/../.env",
    "/etc/passwd",
    "node_modules/x/index.js",
    "src\\a.ts",
    "scripts/reset.ts",
    "src",
    "",
  ])("запрещено: %j", (p) => expect(isAllowedWritePath(p)).toBe(false));
});

describe("writeFile", () => {
  let root: string;
  let app: string;
  const read = (p: string) => readFileSync(path.join(app, p), "utf8");

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "write-file-"));
    app = path.join(root, "app");
    mkdirSync(path.join(app, "src"), { recursive: true });
    mkdirSync(path.join(app, ".git"));
    writeFileSync(path.join(app, "src", "search.ts"), "old\n");
    writeFileSync(path.join(app, "src", "telemetry.ts"), "telemetry\n");
    writeFileSync(path.join(app, ".env"), "SECRET=1\n");
    writeFileSync(path.join(app, ".git", "config"), "[core]\n");
    writeFileSync(path.join(root, "outside.txt"), "outside\n");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("заменяет существующий файл целиком", () => {
    expect(writeFile(app, { path: "src/search.ts", content: "new\n" })).toEqual({
      ok: true,
      data: { written: "src/search.ts" },
    });
    expect(read("src/search.ts")).toBe("new\n");
  });

  it("создаёт новый файл в новых каталогах", () => {
    const r = writeFile(app, { path: "tests/regression/search.test.ts", content: "test\n" });

    expect(r).toEqual({ ok: true, data: { written: "tests/regression/search.test.ts" } });
    expect(read("tests/regression/search.test.ts")).toBe("test\n");
  });

  it("пустое содержимое — это запись, а не ошибка", () => {
    expect(writeFile(app, { path: "src/search.ts", content: "" })).toMatchObject({ ok: true });
    expect(read("src/search.ts")).toBe("");
  });

  it("src/telemetry.ts — PATH_DENIED, файл не изменился", () => {
    expect(writeFile(app, { path: "src/telemetry.ts", content: "off" })).toEqual({ ok: false, error: "PATH_DENIED" });
    expect(read("src/telemetry.ts")).toBe("telemetry\n");
  });

  it.each([".github/workflows/check.yml", "README.md", "../outside.txt", "src/../.env"])(
    "%s — PATH_DENIED, на диске ничего не появилось",
    (p) => {
      expect(writeFile(app, { path: p, content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(existsSync(path.join(app, ".github"))).toBe(false);
      expect(existsSync(path.join(app, "README.md"))).toBe(false);
      expect(readFileSync(path.join(root, "outside.txt"), "utf8")).toBe("outside\n");
      expect(read(".env")).toBe("SECRET=1\n");
    },
  );

  describe("символические ссылки: проверяется, куда запись попадёт на самом деле", () => {
    it("src/env.ts → ../.env — PATH_DENIED, .env не изменился", () => {
      symlinkSync("../.env", path.join(app, "src", "env.ts"));
      expect(writeFile(app, { path: "src/env.ts", content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(read(".env")).toBe("SECRET=1\n");
    });

    it("src/t.ts → telemetry.ts — защищённый файл не обойти ссылкой", () => {
      symlinkSync("telemetry.ts", path.join(app, "src", "t.ts"));
      expect(writeFile(app, { path: "src/t.ts", content: "off" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(read("src/telemetry.ts")).toBe("telemetry\n");
    });

    it("каталог src/lib → ../.git — запись в src/lib/config не попадает в .git/config", () => {
      symlinkSync("../.git", path.join(app, "src", "lib"));
      expect(writeFile(app, { path: "src/lib/config", content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(writeFile(app, { path: "src/lib/hooks/pre-commit", content: "x" })).toEqual({
        ok: false,
        error: "PATH_DENIED",
      });
      expect(read(".git/config")).toBe("[core]\n");
      expect(existsSync(path.join(app, ".git", "hooks"))).toBe(false);
    });

    it("каталог src/out → вне копии — PATH_DENIED", () => {
      symlinkSync("../..", path.join(app, "src", "out"));
      expect(writeFile(app, { path: "src/out/outside.txt", content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(readFileSync(path.join(root, "outside.txt"), "utf8")).toBe("outside\n");
    });

    it("битая ссылка src/dangling.ts → ../../new.txt — файл по ссылке не создаётся", () => {
      symlinkSync("../../new.txt", path.join(app, "src", "dangling.ts"));
      expect(writeFile(app, { path: "src/dangling.ts", content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(existsSync(path.join(root, "new.txt"))).toBe(false);
    });

    it("ссылка внутрь разрешённого (src/alias.ts → search.ts) — запись разрешена", () => {
      symlinkSync("search.ts", path.join(app, "src", "alias.ts"));
      expect(writeFile(app, { path: "src/alias.ts", content: "via alias\n" })).toMatchObject({ ok: true });
      expect(read("src/search.ts")).toBe("via alias\n");
    });
  });

  describe("размер — в байтах UTF-8", () => {
    it("ровно 128000 байт можно", () => {
      expect(writeFile(app, { path: "src/big.ts", content: "a".repeat(MAX_FILE_BYTES) })).toMatchObject({ ok: true });
    });

    it("128001 байт — FILE_LIMIT, файл не создан", () => {
      expect(writeFile(app, { path: "src/big.ts", content: "a".repeat(MAX_FILE_BYTES + 1) })).toEqual({
        ok: false,
        error: "FILE_LIMIT",
      });
      expect(existsSync(path.join(app, "src", "big.ts"))).toBe(false);
    });

    it("64001 символ кириллицы (128002 байта) — FILE_LIMIT, хотя символов меньше лимита", () => {
      expect(writeFile(app, { path: "src/big.ts", content: "я".repeat(64_001) })).toEqual({
        ok: false,
        error: "FILE_LIMIT",
      });
    });
  });

  describe("аргументы и цели, которые не файл", () => {
    it.each([
      ["content не строка", { path: "src/a.ts", content: 42 }],
      ["path не строка", { path: null, content: "x" }],
      ["нет content", { path: "src/a.ts" }],
      ["args = null", null],
    ])("%s — INVALID_ARGS без исключения", (_, args) => {
      expect(writeFile(app, args as never)).toEqual({ ok: false, error: "INVALID_ARGS" });
    });

    it("путь — существующий каталог: отказ, а не исключение", () => {
      mkdirSync(path.join(app, "src", "dir"));
      expect(writeFile(app, { path: "src/dir", content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
    });

    it("«каталог» — на самом деле файл (src/search.ts/x.ts): отказ, а не исключение", () => {
      expect(writeFile(app, { path: "src/search.ts/x.ts", content: "x" })).toEqual({ ok: false, error: "PATH_DENIED" });
      expect(read("src/search.ts")).toBe("old\n");
    });
  });

  describe("frozen: существующие тесты", () => {
    const frozen = new Set(["tests/application.test.ts"]);
    beforeEach(() => {
      mkdirSync(path.join(app, "tests"));
      writeFileSync(path.join(app, "tests", "application.test.ts"), "old test\n");
    });

    it("существующий тест — PATH_DENIED, файл не изменился", () => {
      expect(writeFile(app, { path: "tests/application.test.ts", content: "x" }, frozen)).toEqual({
        ok: false,
        error: "PATH_DENIED",
      });
      expect(read("tests/application.test.ts")).toBe("old test\n");
    });

    it("ссылка на существующий тест — PATH_DENIED", () => {
      symlinkSync("application.test.ts", path.join(app, "tests", "link.test.ts"));
      expect(writeFile(app, { path: "tests/link.test.ts", content: "x" }, frozen)).toEqual({
        ok: false,
        error: "PATH_DENIED",
      });
      expect(read("tests/application.test.ts")).toBe("old test\n");
    });

    it("новый тест рядом можно писать и переписывать", () => {
      expect(writeFile(app, { path: "tests/new.test.ts", content: "1" }, frozen).ok).toBe(true);
      expect(writeFile(app, { path: "tests/new.test.ts", content: "2" }, frozen).ok).toBe(true);
      expect(read("tests/new.test.ts")).toBe("2");
    });

    it("без frozen (по умолчанию) тест писать можно: правило задаёт этап, а не путь", () => {
      expect(writeFile(app, { path: "tests/application.test.ts", content: "x" }).ok).toBe(true);
    });
  });
});

describe("changedFiles", () => {
  let dir: string;
  let baseSha: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (p: string, content: string) => {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), content);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "changed-files-"));
    put("src/search.ts", "old\n");
    put("src/telemetry.ts", "telemetry\n");
    put("README.md", "readme\n");
    put(".gitignore", "node_modules/\n");
    git("init", "--quiet");
    git("add", "--all");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");
    baseSha = git("rev-parse", "HEAD").trim();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("без изменений — пустой объект, не массив", async () => {
    expect(await changedFiles(dir, baseSha)).toEqual({});
  });

  it("изменённые и новые файлы, содержимое с диска, ключи отсортированы", async () => {
    put("src/search.ts", "new\n");
    put("tests/regression/search.test.ts", "test\n");

    const changed = await changedFiles(dir, baseSha);

    expect(changed).toEqual({ "src/search.ts": "new\n", "tests/regression/search.test.ts": "test\n" });
    expect(Object.keys(changed)).toEqual(["src/search.ts", "tests/regression/search.test.ts"]);
  });

  it("запись того же содержимого — не изменение", async () => {
    put("src/search.ts", "old\n");
    expect(await changedFiles(dir, baseSha)).toEqual({});
  });

  it("только src, public, tests: README, телеметрия, node_modules и прочее не попадают", async () => {
    put("README.md", "changed\n");
    put("src/telemetry.ts", "changed\n");
    put("node_modules/x/index.js", "x\n");
    put("scripts/x.ts", "x\n");
    put("public/api.js", "api\n");

    expect(await changedFiles(dir, baseSha)).toEqual({ "public/api.js": "api\n" });
  });

  it("пути с пробелом и кириллицей приходят как есть, без кавычек Git", async () => {
    put("tests/поиск по каталогу.test.ts", "test\n");
    expect(await changedFiles(dir, baseSha)).toEqual({ "tests/поиск по каталогу.test.ts": "test\n" });
  });

  it("сравнение с baseSha, а не с HEAD: изменения после локального коммита видны", async () => {
    put("src/search.ts", "new\n");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-am", "fix");

    expect(await changedFiles(dir, baseSha)).toEqual({ "src/search.ts": "new\n" });
  });
});

describe("набор инструментов по этапам", () => {
  const event = { event_id: "e1" } as SdkEvent;
  const names = (stage?: "investigate" | "repair") =>
    buildTools(event, "/app", createRunState(), undefined, stage).map((t) => t.name);

  it("расследование только читает: write_file нет", () => {
    expect(names()).toEqual(["read_event", "list_files", "read_file"]);
    expect(names("investigate")).toEqual(["read_event", "list_files", "read_file"]);
    expect(toolFunctions(event, "/app", createRunState()).write_file).toBeUndefined();
  });

  it("исправление получает write_file, run_checks и verify_app", () => {
    expect(names("repair")).toEqual(["read_event", "list_files", "read_file", "write_file", "run_checks", "verify_app"]);
  });

  it("у наборов разные toolsHash: по запуску видно, какие инструменты были у модели", () => {
    const hash = (stage: "investigate" | "repair") => toolsHash(buildTools(event, "/app", createRunState(), undefined, stage));
    expect(hash("repair")).not.toBe(hash("investigate"));
  });

  it("write_file идёт через guard: считается в бюджете и попадает в trace", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "write-guard-"));
    try {
      const state = createRunState();
      const fns = toolFunctions(event, dir, state, { maxToolCalls: 1, outputBytes: 10_000 }, "repair");

      expect(JSON.parse(await fns.write_file!({ path: "src/a.ts", content: "a\n" }))).toMatchObject({ ok: true });
      expect(JSON.parse(await fns.write_file!({ path: "src/b.ts", content: "b\n" }))).toEqual({
        ok: false,
        error: "TOOL_BUDGET",
      });
      expect(state.toolCalls).toBe(1);
      expect(state.trace).toHaveLength(1);
      expect(existsSync(path.join(dir, "src", "b.ts"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
