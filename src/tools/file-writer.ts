import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "../types.ts";
import { isAllowedPath, MAX_FILE_BYTES } from "./file-reader.ts";

// Каталоги записи — подмножество каталогов чтения. Файлы в корне (README.md, Makefile,
// package.json, tsconfig.json) читать можно, писать нельзя
const WRITE_DIRS = ["src", "public", "tests"];
// Телеметрия приложения: исправление не должно глушить ошибки, по которым его проверяют
export const PROTECTED_FILES = ["src/telemetry.ts"];

export type WriteFileArgs = { path: string; content: string };

/**
 * Правило записи строже правила чтения: всё, что можно записать, можно и прочитать.
 * isAllowedPath уже отсекает секреты, Git, node_modules, "..", ".", пустые сегменты,
 * абсолютные пути и "\", поэтому "./src/telemetry.ts" и "src//telemetry.ts" сюда не доходят
 * и сравнение с PROTECTED_FILES другим написанием пути не обойти.
 */
export function isAllowedWritePath(p: string): boolean {
  if (!isAllowedPath(p)) return false;
  const segments = p.split("/");
  return segments.length >= 2 && WRITE_DIRS.includes(segments[0] ?? "") && !PROTECTED_FILES.includes(p);
}

/**
 * write_file: полное содержимое файла в src, public или tests.
 * Все проверки идут до первой записи на диск: при отказе диск не меняется.
 */
export function writeFile(root: string, args: WriteFileArgs): ToolResult<{ written: string }> {
  // 1. Аргументы. От /check tools приходит что угодно, не только то, что пропустила бы схема модели
  if (!args || typeof args !== "object" || typeof args.path !== "string" || typeof args.content !== "string") {
    return { ok: false, error: "INVALID_ARGS" };
  }

  // 2. Путь как прислан
  if (!isAllowedWritePath(args.path)) {
    return { ok: false, error: "PATH_DENIED" };
  }

  // 3. Размер в байтах UTF-8, не в символах: кириллица — 2 байта, эмодзи — 4
  if (Buffer.byteLength(args.content, "utf8") > MAX_FILE_BYTES) {
    return { ok: false, error: "FILE_LIMIT" };
  }

  // 4. Куда запись попадёт на самом деле. writeFileSync идёт по символическим ссылкам,
  //    поэтому то же правило применяем к реальному пути цели
  const realTarget = realWriteTarget(root, args.path);
  if (realTarget === null) {
    return { ok: false, error: "PATH_DENIED" };
  }

  // 5. Запись. Новый тест может лежать в новом каталоге (tests/regression/…)
  mkdirSync(path.dirname(realTarget), { recursive: true });
  writeFileSync(realTarget, args.content, "utf8");
  return { ok: true, data: { written: args.path } };
}

/**
 * Реальный путь, куда пойдёт запись, или null, если он вне правил.
 * Файла (и даже его каталогов) может ещё не быть, поэтому разрешаем ссылки
 * у ближайшего существующего предка и приклеиваем к нему несуществующий хвост.
 */
function realWriteTarget(root: string, rel: string): string | null {
  const realRoot = realpathSync(root);
  const target = path.resolve(realRoot, rel);

  let existing = target;
  while (!existsSync(existing)) {
    // existsSync идёт по ссылке: у битой ссылки он даёт false, а writeFileSync потом
    // создал бы файл там, куда она указывает (в том числе вне копии)
    if (isSymlink(existing)) return null;
    existing = path.dirname(existing);
  }

  const realExisting = realpathSync(existing);
  // Существующий путь должен быть файлом, а его предок для нового файла — каталогом
  if (existing === target ? !statSync(realExisting).isFile() : !statSync(realExisting).isDirectory()) {
    return null;
  }

  const realTarget = path.join(realExisting, path.relative(existing, target));
  const realRel = path.relative(realRoot, realTarget).split(path.sep).join("/");
  return isAllowedWritePath(realRel) ? realTarget : null;
}

// lstat без исключений. throwIfNoEntry спасает только от ENOENT: если на пути «каталог»
// на самом деле файл (src/search.ts/x.ts), lstat бросает ENOTDIR
function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
