import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "../src/tools/file-reader.ts";

const SEARCH_TS = [
  'import { products } from "./store.ts";',
  "",
  "export function searchProducts(params: URLSearchParams) {",
  '  const query = params.get("q");',
  '  if (query === null) throw new Error("Missing required search parameter q");',
  "  return products().filter((product) => product.name.toLowerCase().includes(query.toLowerCase()));",
  "}",
  "",
].join("\n");

let root: string;
let outside: string;

// Временная копия «приложения»: создаётся заново, ничего не коммитим
function write(rel: string, content: string) {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "app-"));
  outside = mkdtempSync(path.join(tmpdir(), "outside-"));

  write("src/search.ts", SEARCH_TS);
  write("public/api.js", "export const searchUrl = (term) => `/api/search?query=${term}`;\n");
  write("README.md", "# app\n");
  write("scripts/traffic.ts", "// not allowed\n");
  write(".env", "SECRET=1\n");
  write("src/.env", "SECRET=1\n");
  write(".git/config", "[core]\n");
  write("src/big.ts", "x".repeat(128_001));
  write("src/long.ts", Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n"));

  writeFileSync(path.join(outside, "secret.txt"), "top secret\n");
  symlinkSync(path.join(outside, "secret.txt"), path.join(root, "src/link.ts"));

  // Симлинки внутри приложения: цель в root, но читать её нельзя
  symlinkSync("../.env", path.join(root, "src/env.ts"));
  symlinkSync("../.git/config", path.join(root, "src/git.ts"));
  symlinkSync("../scripts", path.join(root, "src/scripts"));
  // Симлинк на разрешённый файл
  symlinkSync("search.ts", path.join(root, "src/alias.ts"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("readFile: чтение", () => {
  it("без from/to читает 1..80, в id запрошенный диапазон", () => {
    const result = readFile(root, { path: "src/search.ts" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.from).toBe(1);
    expect(result.data.lines).toEqual(SEARCH_TS.split("\n"));
    expect(result.data.lines.at(-1)).toBe(""); // хвостовой \n сохраняется
    expect(result.evidence?.[0]?.id).toMatch(/^source:src\/search\.ts:1-80:[0-9a-f]{12}$/);
    expect(result.evidence?.[0]?.kind).toBe("source");
    expect(result.evidence?.[0]?.value).toEqual(result.data);
  });

  it("границы включительно, нумерация с 1", () => {
    const first = readFile(root, { path: "src/search.ts", from: 1, to: 1 });
    expect(first.ok && first.data.lines).toEqual(['import { products } from "./store.ts";']);

    const middle = readFile(root, { path: "src/search.ts", from: 3, to: 4 });
    expect(middle.ok && middle.data).toEqual({
      path: "src/search.ts",
      from: 3,
      lines: ["export function searchProducts(params: URLSearchParams) {", '  const query = params.get("q");'],
    });
  });

  it("только from — читаются 80 строк от from", () => {
    const result = readFile(root, { path: "src/long.ts", from: 100 });

    expect(result.ok && result.data.lines.length).toBe(80);
    expect(result.ok && result.data.lines[0]).toBe("line 100");
    expect(result.ok && result.evidence?.[0]?.id).toMatch(/^source:src\/long\.ts:100-179:/);
  });

  it("null работает как отсутствие аргумента (так присылает модель)", () => {
    const a = readFile(root, { path: "src/search.ts", from: null, to: null });
    const b = readFile(root, { path: "src/search.ts" });
    expect(a).toEqual(b);
  });

  it("id детерминирован и зависит от диапазона", () => {
    const a = readFile(root, { path: "src/search.ts" });
    const b = readFile(root, { path: "src/search.ts" });
    const c = readFile(root, { path: "src/search.ts", from: 1, to: 2 });

    const id = (r: typeof a) => (r.ok ? r.evidence?.[0]?.id : undefined);
    expect(id(a)).toBe(id(b));
    expect(id(a)).not.toBe(id(c));
  });

  it("id одинаков в разных рабочих копиях с тем же содержимым", () => {
    const copy = mkdtempSync(path.join(tmpdir(), "copy-"));
    mkdirSync(path.join(copy, "src"));
    writeFileSync(path.join(copy, "src/search.ts"), SEARCH_TS);

    const a = readFile(root, { path: "src/search.ts" });
    const b = readFile(copy, { path: "src/search.ts" });
    rmSync(copy, { recursive: true, force: true });

    expect(a.ok && a.evidence?.[0]?.id).toBe(b.ok && b.evidence?.[0]?.id);
  });

  it("разрешены public/, README.md", () => {
    expect(readFile(root, { path: "public/api.js" }).ok).toBe(true);
    expect(readFile(root, { path: "README.md" }).ok).toBe(true);
  });
});

describe("readFile: лимиты", () => {
  it("80 строк можно, 81 — LINE_LIMIT", () => {
    expect(readFile(root, { path: "src/long.ts", from: 1, to: 80 }).ok).toBe(true);
    expect(readFile(root, { path: "src/long.ts", from: 1, to: 81 })).toEqual({ ok: false, error: "LINE_LIMIT" });
    expect(readFile(root, { path: "src/long.ts", from: 100, to: 180 })).toEqual({ ok: false, error: "LINE_LIMIT" });
  });

  it("некорректный диапазон — отказ", () => {
    expect(readFile(root, { path: "src/search.ts", from: 0, to: 5 }).ok).toBe(false);
    expect(readFile(root, { path: "src/search.ts", from: 5, to: 2 }).ok).toBe(false);
  });

  it("файл больше 128000 байт — FILE_LIMIT", () => {
    expect(readFile(root, { path: "src/big.ts", from: 1, to: 1 })).toEqual({ ok: false, error: "FILE_LIMIT" });
  });

  it("несуществующий файл — NOT_FOUND без абсолютного пути", () => {
    expect(readFile(root, { path: "src/nope.ts" })).toEqual({ ok: false, error: "NOT_FOUND" });
  });
});

describe("readFile: PATH_DENIED", () => {
  const denied = [
    "../outside/secret.txt",
    "src/../../etc/passwd",
    "/etc/passwd",
    ".git/config",
    ".env",
    "src/.env",
    "scripts/traffic.ts",
    "node_modules/x/index.js",
    "package-lock.json",
    "src",
    "",
  ];

  it.each(denied)("%s", (p) => {
    expect(readFile(root, { path: p })).toEqual({ ok: false, error: "PATH_DENIED" });
  });

  it("симлинк из src наружу", () => {
    expect(readFile(root, { path: "src/link.ts" })).toEqual({ ok: false, error: "PATH_DENIED" });
  });

  // Присланный путь разрешён, цель внутри root, но сама цель запрещена
  it.each([
    ["src/env.ts", "→ .env"],
    ["src/git.ts", "→ .git/config"],
    ["src/scripts/traffic.ts", "через симлинк-каталог → scripts/"],
  ])("симлинк внутри приложения: %s %s", (p) => {
    expect(readFile(root, { path: p })).toEqual({ ok: false, error: "PATH_DENIED" });
  });

  it("симлинк на разрешённый файл читается, в id — присланный путь", () => {
    const result = readFile(root, { path: "src/alias.ts" });
    if (!result.ok) throw new Error(result.error);
    expect(result.data.lines).toEqual(SEARCH_TS.split("\n"));
    expect(result.evidence?.[0]?.id).toMatch(/^source:src\/alias\.ts:1-80:/);
  });
});
