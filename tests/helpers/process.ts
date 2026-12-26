import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Процесс завершён: его нет или он зомби (убит, но родитель ещё не забрал код выхода).
 * Зомби для kill(pid, 0) выглядит живым. В Docker сирот усыновляет PID 1 — там это make,
 * а он зомби не убирает, поэтому одного kill(pid, 0) мало.
 */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0); // сигнал 0 ничего не посылает, только проверяет, что процесс есть
  } catch {
    return true;
  }
  try {
    // /proc/PID/stat: "PID (имя) СОСТОЯНИЕ ..."; имя может содержать пробелы и скобки
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return true; // процесс исчез между проверками
  }
}

/** SIGKILL доходит не мгновенно: ждём завершения до timeoutMs. */
export async function exited(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!gone(pid)) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}
