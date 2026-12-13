import { readdirSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "../types.ts";
import { DENIED_SEGMENTS, isAllowedReadPath } from "../paths.ts";

/**
 * Список файлов приложения, которые можно прочитать через read_file.
 * Фильтр тот же, что у readFile (isAllowedReadPath), поэтому всё из списка читается.
 * Свидетельства не даёт: на список файлов нельзя сослаться в отчёте.
 */
export function listFiles(root: string): ToolResult<string[]> {
  const files: string[] = [];
  walk(root, "", files);
  files.sort();
  return { ok: true, data: files };
}

function walk(root: string, rel: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    // .git и node_modules не обходим вовсе: там тысячи файлов, и читать их всё равно нельзя
    if (DENIED_SEGMENTS.includes(entry.name)) continue;

    const childRel = rel ? `${rel}/${entry.name}` : entry.name;

    // Симлинки пропускаем: они могут вести за пределы приложения
    if (entry.isDirectory()) {
      walk(root, childRel, out);
    } else if (entry.isFile() && isAllowedReadPath(childRel)) {
      out.push(childRel);
    }
  }
}
