import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { listFiles } from "../src/tools/list-files.ts";
import { readFile } from "../src/tools/file-reader.ts";

let root: string;

function write(rel: string, content = "x\n") {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "list-"));

  // разрешённое
  write("src/search.ts");
  write("src/nested/deep.ts");
  write("public/api.js");
  write("tests/application.test.ts");
  write("README.md");
  write("Makefile");
  write("package.json");
  write("tsconfig.json");

  // запрещённое
  write(".env");
  write("src/.env");
  write(".git/config");
  write("node_modules/pkg/index.js");
  write("src/node_modules/x.js");
  write("scripts/traffic.ts");
  write("compose.yml");
  write("pnpm-lock.yaml");
  symlinkSync("/etc/hostname", path.join(root, "src/link.ts"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("listFiles", () => {
  it("возвращает только разрешённые файлы, отсортированные", () => {
    expect(listFiles(root)).toEqual({
      ok: true,
      data: [
        "Makefile",
        "README.md",
        "package.json",
        "public/api.js",
        "src/nested/deep.ts",
        "src/search.ts",
        "tests/application.test.ts",
        "tsconfig.json",
      ],
    });
  });

  it("не даёт свидетельств", () => {
    const result = listFiles(root);
    expect(result.ok && "evidence" in result).toBe(false);
  });

  it("каждый файл из списка читается через readFile", () => {
    const result = listFiles(root);
    if (!result.ok) throw new Error("listFiles failed");

    for (const file of result.data) {
      expect(readFile(root, { path: file }).ok, file).toBe(true);
    }
  });

  it("несуществующий каталог — пустой список", () => {
    expect(listFiles(path.join(root, "nope"))).toEqual({ ok: true, data: [] });
  });
});
