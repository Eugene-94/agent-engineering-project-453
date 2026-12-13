import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "../types.ts";
import { isAllowedWritePath, MAX_FILE_BYTES } from "../paths.ts";

export type WriteFileArgs = { path: string; content: string };

/**
 * write_file: полное содержимое файла в src, public или tests.
 * Все проверки идут до первой записи на диск: при отказе диск не меняется.
 * frozen — файлы, которые нельзя переписать в этой копии (существующие тесты из baseSha).
 * Правило зависит от копии, поэтому его нет в paths.ts, где только строка пути.
 */
export function writeFile(
  root: string,
  args: WriteFileArgs,
  frozen: ReadonlySet<string> = new Set(),
): ToolResult<{ written: string }> {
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
  const realTarget = realWriteTarget(root, args.path, frozen);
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
function realWriteTarget(root: string, rel: string, frozen: ReadonlySet<string>): string | null {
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
  // frozen проверяется только здесь, по реальному пути: так ловится и прямая запись
  // в существующий тест, и ссылка tests/x.test.ts → application.test.ts
  return isAllowedWritePath(realRel) && !frozen.has(realRel) ? realTarget : null;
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
