import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunState } from "../src/agent/run-state.ts";
import { toolFunctions } from "../src/agent/tools.ts";
import { validateReport } from "../src/agent/report.ts";
import { verifyApp, type Verification, type VerifyOptions } from "../src/app/verify.ts";
import type { SdkEvent, ToolResult } from "../src/types.ts";
import { BUGGY_API, FIXED_API, FIXED_CART_SERVER, FIXED_ORDER_SERVER, SHOP_SERVER } from "./helpers/toy-shop.ts";

const write = (dir: string, file: string, content: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
};

async function verify(dir: string, route: string, opts: Partial<VerifyOptions> = {}): Promise<Verification> {
  const result = await verifyApp(dir, route, { release: "r1", ...opts });
  if ("stop" in result) throw new Error(`${result.stop}: ${result.detail}`);
  return result;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0); // сигнал 0 ничего не посылает, только проверяет, что процесс есть
    return true;
  } catch {
    return false;
  }
};

describe("verifyApp", () => {
  let dir: string;

  const lines = <T>(file: string) =>
    readFileSync(path.join(dir, file), "utf8").trim().split("\n").map((l) => JSON.parse(l) as T);
  const starts = () => lines<{ pid: number; dataDir: string; dataFiles: string[]; env: Record<string, string> }>("started.jsonl");

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "shop-"));
    write(dir, "package.json", '{"type":"module"}');
    write(dir, "node_modules/.modules.yaml", ""); // признак «зависимости стоят»
    write(dir, "src/server.ts", SHOP_SERVER);
    write(dir, "public/api.js", BUGGY_API);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("поиск на исходной версии: контрольные прошли, все три целевых упали с 500", async () => {
    const v = await verify(dir, "/api/search");

    expect(v).toMatchObject({ passed: false, targetPassed: false, controlsPassed: true, errors: 3, successes: 0, release: "r1" });
    expect(v.checks).toEqual([
      { name: "control:catalog", status: 200, passed: true },
      { name: "control:cart", status: 200, passed: true },
      { name: "control:coupon", status: 201, passed: true },
      { name: "target:search:0", status: 500, passed: false },
      { name: "target:search:1", status: 500, passed: false },
      { name: "target:search:2", status: 500, passed: false },
    ]);
  });

  it.each([
    ["/api/search", "public/api.js", FIXED_API],
    ["/api/cart", "src/server.ts", FIXED_CART_SERVER],
    ["/api/orders", "src/server.ts", FIXED_ORDER_SERVER],
  ])("%s: до исправления падают целевые, после — проходит всё", async (route, file, fixed) => {
    expect(await verify(dir, route)).toMatchObject({ controlsPassed: true, errors: 3, successes: 0 });

    write(dir, file, fixed);

    const v = await verify(dir, route);
    expect(v).toMatchObject({ passed: true, targetPassed: true, controlsPassed: true, errors: 0, successes: 3 });
    expect(v).not.toHaveProperty("detail");
  });

  it("патч на одну книгу: ответы 200, но содержимое неверное → targetPassed=false", async () => {
    write(dir, "public/api.js", "export const searchUrl = () => '/api/search?q=' + encodeURIComponent('книга');\n");

    const v = await verify(dir, "/api/search");

    expect(v).toMatchObject({ passed: false, errors: 2, successes: 1 });
    expect(v.checks.every((c) => c.status !== 500)).toBe(true);
  });

  it("исправление сломало купон: целевые прошли, контрольный нет → passed=false", async () => {
    write(dir, "src/server.ts", FIXED_ORDER_SERVER.replace("total * 0.9", "total * 1"));

    expect(await verify(dir, "/api/orders")).toMatchObject({ passed: false, targetPassed: true, controlsPassed: false, errors: 0 });
  });

  it("пустой каталог не делает поиск успешным, хотя везде пустые списки", async () => {
    write(dir, "public/api.js", FIXED_API);
    write(dir, "src/server.ts", SHOP_SERVER.replace("all.filter((p) => p.active)", "[]"));

    expect(await verify(dir, "/api/search")).toMatchObject({ controlsPassed: false, targetPassed: false, successes: 0 });
  });

  it("searchUrl ведёт на чужой адрес → запрос не отправляется, проверка не пройдена", async () => {
    write(dir, "public/api.js", "export const searchUrl = () => 'http://127.0.0.1:1/api/search?q=x';\n");

    const v = await verify(dir, "/api/search");

    expect(v.checks.slice(3).map((c) => c.status)).toEqual([null, null, null]);
    expect(v.errors).toBe(3);
  });

  it("api.js не загружается → три проваленных целевых и причина в detail", async () => {
    write(dir, "public/api.js", "throw new Error('broken client');\n");

    const v = await verify(dir, "/api/search");

    expect(v).toMatchObject({ controlsPassed: true, errors: 3 });
    expect(v.detail).toContain("broken client");
  });

  it("каждый вызов читает api.js заново: вторая попытка модели не проверяется по коду первой", async () => {
    write(dir, "public/api.js", FIXED_API);
    expect((await verify(dir, "/api/search")).passed).toBe(true);
    write(dir, "public/api.js", BUGGY_API);
    expect((await verify(dir, "/api/search")).passed).toBe(false);
  });

  it("сервер не стартует → не исключение, а проваленная проверка с выводом сервера, без ожидания таймаута", async () => {
    write(dir, "src/server.ts", "throw new Error('cannot start');\n");

    const start = Date.now();
    const v = await verify(dir, "/api/cart");

    expect(v).toMatchObject({ passed: false, controlsPassed: false, errors: 3 });
    expect(v.checks).toHaveLength(6);
    expect(v.checks.every((c) => c.status === null)).toBe(true);
    expect(v.detail).toContain("cannot start");
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it("чистые данные и уборка: каждый запуск со своим пустым каталогом, после — ни процесса, ни каталога", async () => {
    const a = await verify(dir, "/api/cart");
    const b = await verify(dir, "/api/cart");

    const runs = starts();
    expect(runs).toHaveLength(2);
    expect(runs[0]?.dataDir).not.toBe(runs[1]?.dataDir);
    expect(a.runId).not.toBe(b.runId);
    for (const run of runs) {
      expect(run.dataFiles).toEqual([]);
      expect(run.dataDir.startsWith(dir)).toBe(false);
      expect(alive(run.pid)).toBe(false);
      expect(existsSync(run.dataDir)).toBe(false);
    }
  });

  it("сервер получает чистое окружение, а каждый запрос — x-run-id", async () => {
    vi.stubEnv("OPENAI_API_KEY", "secret-key");

    const v = await verify(dir, "/api/cart");

    expect(starts()[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(starts()[0]?.env).toMatchObject({ RELEASE: "r1", RUN_ID: v.runId });
    expect(new Set(lines<{ runId: string }>("requests.jsonl").map((r) => r.runId))).toEqual(new Set([v.runId]));
  });

  it("сервер молчит → останов по timeoutMs, процесс убит", async () => {
    write(dir, "src/server.ts", SHOP_SERVER.replace("createServer(async (req, res) => {", "createServer(async (req, res) => { return;"));

    const v = await verify(dir, "/api/cart", { timeoutMs: 1_000 });

    expect(v.passed).toBe(false);
    expect(v.detail).toContain("timed out after 1000 ms");
    expect(alive(starts()[0]!.pid)).toBe(false);
  });

  it("сигнал этапа останавливает проверку и убивает сервер", async () => {
    write(dir, "src/server.ts", SHOP_SERVER.replace("createServer(async (req, res) => {", "createServer(async (req, res) => { return;"));
    const controller = new AbortController();
    const running = verify(dir, "/api/cart", { signal: controller.signal });
    await vi.waitFor(() => expect(starts()).toHaveLength(1), { timeout: 10_000 });

    controller.abort();
    const v = await running;

    expect(v.passed).toBe(false);
    expect(v.detail).toContain("aborted");
    expect(alive(starts()[0]!.pid)).toBe(false);
  });

  it("чужой маршрут → UNSUPPORTED_ROUTE, приложение не запускается", async () => {
    expect(await verifyApp(dir, "/api/foo", { release: "r1" })).toMatchObject({ stop: "UNSUPPORTED_ROUTE" });
    expect(readdirSync(dir)).not.toContain("started.jsonl");
  });

  it("зависимости не ставятся → APPLICATION_SETUP_FAILED, а не провал поведения", async () => {
    rmSync(path.join(dir, "node_modules"), { recursive: true });

    // pnpm-lock.yaml нет, а установка идёт с --frozen-lockfile
    write(dir, "package.json", '{"type":"module","dependencies":{"nope":"1.0.0"}}');
    expect(await verifyApp(dir, "/api/cart", { release: "r1" })).toMatchObject({ stop: "APPLICATION_SETUP_FAILED" });
  });
});

// Настоящее приложение: INCIDENT_LAB=../incident-lab make test (хранилище заполняет make app-store)
const LAB = path.resolve(process.env.INCIDENT_LAB ?? "../incident-lab");

describe.skipIf(!process.env.INCIDENT_LAB)("verifyApp на настоящем incident-lab", () => {
  let dir: string;
  const store = path.resolve(process.env.APP_PNPM_STORE || "var/pnpm-store");
  const edit = (file: string, from: string, to: string) => {
    const before = readFileSync(path.join(dir, file), "utf8");
    expect(before).toContain(from);
    write(dir, file, before.replace(from, to));
  };

  beforeAll(() => {
    dir = path.join(mkdtempSync(path.join(tmpdir(), "verify-lab-")), "app");
    execFileSync("git", ["clone", "--quiet", "--", LAB, dir]);
  });
  afterAll(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

  it.each([
    ["/api/search", "public/api.js", "?query=", "?q="],
    ["/api/cart", "src/cart.ts", "items.map(", "items.filter((item) => findProduct(item.productId)).map("],
    ["/api/orders", "src/checkout.ts", "input.coupon!.trim()", "input.coupon?.trim()"],
  ])("%s: errors=3 на исходной версии, passed после исправления", async (route, file, from, to) => {
    const before = await verify(dir, route, { store });
    expect(before).toMatchObject({ controlsPassed: true, errors: 3, successes: 0 });

    edit(file, from, to);
    const after = await verify(dir, route, { store });
    expect(after, JSON.stringify(after)).toMatchObject({ passed: true, errors: 0, successes: 3 });
    expect(passedCount(after)).toBe(6);
  }, 240_000);

  it("рабочая копия не засорена: в git видны только исправления", () => {
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" });
    expect(status.trim().split("\n").map((l) => l.trim().split(" ").pop()).sort()).toEqual(["public/api.js", "src/cart.ts", "src/checkout.ts"]);
  });

  const passedCount = (v: Verification) => v.checks.filter((c) => c.passed).length;
});

describe("инструмент verify_app", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "shop-tool-"));
    write(dir, "package.json", '{"type":"module"}');
    write(dir, "node_modules/.modules.yaml", "");
    write(dir, "src/server.ts", SHOP_SERVER);
    write(dir, "public/api.js", FIXED_API);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const tool = (route?: string) => {
    const event = { event_id: "e1", ...(route ? { tags: { route } } : {}) } as SdkEvent;
    const state = createRunState();
    const fns = toolFunctions(event, dir, state, { maxToolCalls: 10, outputBytes: 26_000 }, "repair", { baseSha: "sha-1" });
    return { state, run: async () => JSON.parse(await fns.verify_app!({})) as ToolResult<Verification> };
  };

  it("маршрут берёт из события, возвращает Verification и свидетельство verification:RUNID", async () => {
    const { state, run } = tool("/api/search");
    const r = await run();

    if (!r.ok) throw new Error(r.error);
    expect(r.data).toMatchObject({ passed: true, errors: 0, successes: 3, release: "sha-1" });
    const id = `verification:${r.data.runId}`;
    expect(r.evidence).toEqual([{ id, kind: "verification", value: r.data }]);
    expect(state.trace.map((t) => t.name)).toEqual(["verify_app"]);

    // На свидетельство можно сослаться в отчёте
    const report = {
      incidentKey: "k", title: "t", questions: [], action: "a",
      facts: [{ claim: "поиск работает", refs: ["event:e1", id] }],
      hypotheses: [{ claim: "c", refs: [id], check: "x" }],
    };
    const ctx = { incidentKey: "k", eventId: "e1", evidenceIds: new Set(["event:e1", ...state.evidence.keys()]), requireSource: false };
    expect(validateReport(report, ctx).ok).toBe(true);
  });

  it("приложение сломано → ok: true и passed: false: это результат проверки, а не отказ инструмента", async () => {
    write(dir, "public/api.js", BUGGY_API);
    expect(await tool("/api/search").run()).toMatchObject({ ok: true, data: { passed: false, controlsPassed: true, errors: 3 } });
  });

  it.each([["/api/foo"], [undefined]])("маршрут %s → UNSUPPORTED_ROUTE, свидетельства нет", async (route) => {
    const { state, run } = tool(route);
    expect(await run()).toEqual({ ok: false, error: "UNSUPPORTED_ROUTE" });
    expect(state.evidence.size).toBe(0);
  });

  it("остановка этапа прерывает проверку и убивает сервер", async () => {
    // Сервер живёт, но на /health не отвечает: без сигнала проверка ждала бы 30 с
    write(dir, "src/server.ts", `import { writeFileSync } from "node:fs";\nwriteFileSync("pid", String(process.pid));\nsetInterval(() => {}, 1000);\n`);
    const { state, run } = tool("/api/search");
    const timer = setInterval(() => existsSync(path.join(dir, "pid")) && state.controller.abort(), 50);
    const started = Date.now();
    const r = await run();
    clearInterval(timer);

    expect(r).toMatchObject({ ok: true, data: { passed: false, detail: expect.stringContaining("aborted") } });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(Number(readFileSync(path.join(dir, "pid"), "utf8")))).toBe(false);
  }, 15_000);
});
