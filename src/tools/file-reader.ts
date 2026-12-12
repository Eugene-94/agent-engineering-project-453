import { readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { FileSlice, ToolResult } from "../types.ts";

export const MAX_LINES = 80;
export const MAX_FILE_BYTES = 128_000;

// Что модели разрешено читать (контракт: src, public, tests + 4 файла в корне)
const ALLOWED_DIRS = ["src", "public", "tests"];
const ALLOWED_ROOT_FILES = ["README.md", "Makefile", "package.json", "tsconfig.json"];

// Сегменты пути, которые запрещены даже внутри разрешённых каталогов
export const DENIED_SEGMENTS = ["..", ".git", "node_modules"];

export type ReadFileArgs = { path: string; from?: number | null; to?: number | null };

export function readFile(root: string, args: ReadFileArgs): ToolResult<FileSlice> {
  // 1. Диапазон: умолчания 1..80, границы включительно, нумерация с 1
  const from = args.from ?? 1;
  // Без to читаем 80 строк от from (без from и to это 1..80, как в контракте)
  const to = args.to ?? from + MAX_LINES - 1;

  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
    return { ok: false, error: "INVALID_RANGE" };
  }
  if (to - from >= MAX_LINES) {
    return { ok: false, error: "LINE_LIMIT" };
  }

  // 2. Путь, который прислала модель: проверяем как есть, до склейки
  if (!isAllowedPath(args.path)) {
    return { ok: false, error: "PATH_DENIED" };
  }

  // 3. Реальный путь на диске. Симлинк может вести наружу (../secret)
  //    или внутрь на запрещённое (src/x.ts -> ../.env), поэтому то же правило
  //    применяем к пути цели относительно root, а не только к присланному
  let realFile: string;
  try {
    const realRoot = realpathSync(root);
    realFile = realpathSync(path.resolve(realRoot, args.path));
    if (!isAllowedPath(path.relative(realRoot, realFile).split(path.sep).join("/"))) {
      return { ok: false, error: "PATH_DENIED" };
    }
  } catch {
    return { ok: false, error: "NOT_FOUND" };
  }

  // 4. Размер и тип файла
  const stat = statSync(realFile);
  if (!stat.isFile()) {
    return { ok: false, error: "NOT_FOUND" };
  }
  if (stat.size > MAX_FILE_BYTES) {
    return { ok: false, error: "FILE_LIMIT" };
  }

  // 5. Чтение. Пустую строку после последнего \n не выкидываем (как в контракте)
  const lines = readFileSync(realFile, "utf8").split("\n").slice(from - 1, to);
  const slice: FileSlice = { path: args.path, from, lines };

  return {
    ok: true,
    data: slice,
    // В id — запрошенный диапазон, а не число реально прочитанных строк
    evidence: [{ id: sourceId(args.path, from, to, lines), kind: "source", value: slice }],
  };
}

export function isAllowedPath(p: string): boolean {
  if (typeof p !== "string" || p === "" || p.includes("\\") || path.isAbsolute(p)) {
    return false;
  }

  const segments = p.split("/");
  const denied = segments.some(
    (s) => DENIED_SEGMENTS.includes(s) || s === ".env" || s.startsWith(".env."),
  );
  if (denied) {
    return false;
  }

  if (segments.length === 1) {
    return ALLOWED_ROOT_FILES.includes(p);
  }

  const [dir, ...rest] = segments;
  return ALLOWED_DIRS.includes(dir ?? "") && rest.every((s) => s !== "" && s !== ".");
}

// Детерминированный id: зависит только от пути, диапазона и содержимого строк
function sourceId(p: string, from: number, to: number, lines: string[]): string {
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
  return `source:${p}:${from}-${to}:${hash}`;
}
