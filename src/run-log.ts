import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const DEFAULT_LOG_DIR = path.resolve("logs");

/**
 * Журнал запуска: итоговый статус (stop) и фактически выполненные действия (investigation.trace)
 * вместе с остальным результатом — один JSON-файл на запуск.
 * Имя: <время UTC>-<начало ключа инцидента>.json, сортируется по времени.
 * Секретов в результате нет: токены живут только в окружении и в github.ts.
 */
export function saveRunLog(result: unknown, logDir: string = DEFAULT_LOG_DIR, now: Date = new Date()): string {
  mkdirSync(logDir, { recursive: true });

  const stamp = now.toISOString().replace(/[:.]/g, "-"); // 2026-12-12T10-30-00-000Z: без ":" в имени файла
  const key = keyOf(result);
  const file = path.join(logDir, `${stamp}-${key}.json`);

  writeFileSync(file, JSON.stringify({ savedAt: now.toISOString(), result }, null, 2) + "\n");
  return file;
}

// Ключ из результата, только безопасные символы; нет ключа (ранний отказ) — "run"
function keyOf(result: unknown): string {
  const key = typeof result === "object" && result !== null ? (result as { incidentKey?: unknown }).incidentKey : undefined;
  return typeof key === "string" && /^[A-Za-z0-9_-]+$/.test(key) ? key.slice(0, 12) : "run";
}
