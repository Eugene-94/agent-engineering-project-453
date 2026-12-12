import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveRunLog } from "../src/run-log.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "run-log-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = new Date("2026-12-12T10:30:00.000Z");
const RUN = {
  stop: "ISSUE_OPENED",
  incidentKey: "49f826090fbbb527d9218cc6",
  investigation: { trace: [{ name: "read_event", args: {}, result: { ok: true } }] },
};

describe("saveRunLog", () => {
  it("пишет весь результат: статус и журнал действий", () => {
    const file = saveRunLog(RUN, dir, NOW);
    const saved = JSON.parse(readFileSync(file, "utf8"));

    expect(saved).toEqual({ savedAt: "2026-12-12T10:30:00.000Z", result: RUN });
    expect(saved.result.stop).toBe("ISSUE_OPENED");
    expect(saved.result.investigation.trace[0].name).toBe("read_event");
  });

  it("имя: время без двоеточий + начало ключа", () => {
    expect(path.basename(saveRunLog(RUN, dir, NOW))).toBe("2026-12-12T10-30-00-000Z-49f826090fbb.json");
  });

  it("нет ключа или он со странными символами → run", () => {
    expect(path.basename(saveRunLog({ error: "PHASE_NOT_SUPPORTED" }, dir, NOW))).toMatch(/-run\.json$/);
    expect(path.basename(saveRunLog({ incidentKey: "../../etc" }, dir, NOW))).toMatch(/-run\.json$/);
  });

  it("создаёт каталог, каждый запуск — отдельный файл", () => {
    const nested = path.join(dir, "a", "b");
    saveRunLog(RUN, nested, NOW);
    saveRunLog(RUN, nested, new Date(NOW.getTime() + 1));

    expect(readdirSync(nested)).toHaveLength(2);
  });
});
