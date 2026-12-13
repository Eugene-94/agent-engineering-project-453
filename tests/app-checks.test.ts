import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runChecks, tailBytes, type ChecksOptions } from "../src/app/checks.ts";
import { pnpmStore } from "../src/app/setup.ts";
import { createRunState } from "../src/agent/run-state.ts";
import { toolFunctions } from "../src/agent/tools.ts";
import type { SdkEvent } from "../src/types.ts";

// Игрушечное приложение: make test / make lint вызывают check.mjs, поведение задаёт behavior.json.
// oxfmt — поддельный пакет из локального каталога: пишет аргументы в format.log и «форматирует»
// файлы, заменяя UNFORMATTED на formatted. Сети не нужно
const LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      oxfmt:
        specifier: file:./fake-oxfmt
        version: file:fake-oxfmt

packages:

  oxfmt@file:fake-oxfmt:
    resolution: {directory: fake-oxfmt, type: directory}
    hasBin: true

snapshots:

  oxfmt@file:fake-oxfmt: {}
`;

const FAKE_OXFMT = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const files = process.argv.slice(2);
appendFileSync("format.log", JSON.stringify(files) + "\\n");
for (const f of files.filter((f) => !f.startsWith("-"))) {
  writeFileSync(f, readFileSync(f, "utf8").replaceAll("UNFORMATTED", "formatted"));
}
`;

const CHECK = `import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const target = process.argv[2];
appendFileSync("ran.log", target + "\\n");
const mode = JSON.parse(readFileSync("behavior.json", "utf8"))[target] ?? "pass";
if (mode === "fail") { console.log("FAIL-MARKER in " + target); process.exit(1); }
// exitCode, а не exit(): exit() сразу после большой записи в pipe теряет недописанный вывод
if (mode === "big") { console.log("x".repeat(1_000_000)); console.log("END-MARKER"); process.exitCode = 1; }
if (mode === "ansi") { console.log("\\u001b[31mRED\\u001b[39m done"); process.exit(0); }
if (mode === "env") { const e = process.env; console.log(JSON.stringify({ NO_COLOR: e.NO_COLOR, MODEL_API_KEY: e.MODEL_API_KEY })); process.exit(0); }
if (mode === "unformatted") {
  const bad = readdirSync("src").filter((f) => readFileSync("src/" + f, "utf8").includes("UNFORMATTED"));
  if (bad.length) { console.log("not formatted: " + bad.join(",")); process.exit(1); }
  process.exit(0);
}
if (mode === "hang") {
  // как тест, поднявший сервер: внук живёт сам по себе
  const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync("server.pid", String(server.pid));
  setInterval(() => {}, 1000);
} else if (mode === "pass") process.exit(0);
`;

const NO_NETWORK = { pnpm_config_registry: "http://127.0.0.1:9/", pnpm_config_fetch_retries: "0" };

let root: string;
let app: string;
let baseSha: string;

const put = (p: string, content: string) => {
  mkdirSync(path.dirname(path.join(app, p)), { recursive: true });
  writeFileSync(path.join(app, p), content);
};
const behave = (b: Record<string, string>) => put("behavior.json", JSON.stringify(b));
const ran = () => (existsSync(path.join(app, "ran.log")) ? readFileSync(path.join(app, "ran.log"), "utf8").split("\n").filter(Boolean) : []);
const opts = (extra: Partial<ChecksOptions> = {}): ChecksOptions => ({
  baseSha,
  outputBytes: 26_000,
  store: path.join(root, "store"),
  env: NO_NETWORK,
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "app-checks-"));
  app = path.join(root, "app");
  put("package.json", JSON.stringify({ name: "toy", version: "1.0.0", private: true, devDependencies: { oxfmt: "file:./fake-oxfmt" } }));
  put("pnpm-lock.yaml", LOCK);
  put("fake-oxfmt/package.json", JSON.stringify({ name: "oxfmt", version: "0.0.0", type: "module", bin: { oxfmt: "bin.js" } }));
  put("fake-oxfmt/bin.js", FAKE_OXFMT);
  put("check.mjs", CHECK);
  put("Makefile", "test:\n\tnode check.mjs test\nlint:\n\tnode check.mjs lint\n");
  put(".gitignore", "node_modules/\nran.log\nformat.log\nserver.pid\nbehavior.json\n");
  put("src/b.ts", "export const b = 1;\n");
  behave({});
  const git = (...args: string[]) => execFileSync("git", args, { cwd: app, encoding: "utf8" });
  git("init", "--quiet");
  git("add", "--all");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");
  baseSha = git("rev-parse", "HEAD").trim();
});

afterEach(() => {
  const pidFile = path.join(app, "server.pid");
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {
      // уже убит
    }
  }
  rmSync(root, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("runChecks", () => {
  it("тесты и линтер прошли — passed, обе команды в выводе", async () => {
    const r = await runChecks(app, opts());

    expect(r).toMatchObject({ ok: true, passed: true });
    expect(ran()).toEqual(["test", "lint"]);
    if (!r.ok) return;
    expect(r.output).toContain("$ make test (exit 0)");
    expect(r.output).toContain("$ make lint (exit 0)");
  });

  it("тесты упали — make lint не запускается, причина в выводе", async () => {
    behave({ test: "fail" });

    const r = await runChecks(app, opts());

    expect(r).toMatchObject({ ok: true, passed: false });
    expect(ran()).toEqual(["test"]);
    if (!r.ok) return;
    expect(r.output).toContain("$ make test (exit 2)"); // make возвращает 2, если упала команда цели
    expect(r.output).toContain("FAIL-MARKER in test");
  });

  it("линтер упал — passed false", async () => {
    behave({ lint: "fail" });

    const r = await runChecks(app, opts());

    expect(r).toMatchObject({ ok: true, passed: false });
    expect(ran()).toEqual(["test", "lint"]);
    if (!r.ok) return;
    expect(r.output).toContain("FAIL-MARKER in lint");
  });

  it("огромный вывод — хвост в пределах половины outputBytes, ответ инструмента влезает целиком", async () => {
    behave({ test: "big" });

    const r = await runChecks(app, opts({ outputBytes: 4_000 }));

    expect(r).toMatchObject({ ok: true, passed: false });
    if (!r.ok) return;
    expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(2_000);
    expect(r.output).toContain("END-MARKER");
    expect(r.output).toContain("[...обрезано");
    const toolAnswer = JSON.stringify({ ok: true, data: { passed: r.passed, output: r.output } });
    expect(Buffer.byteLength(toolAnswer)).toBeLessThanOrEqual(4_000);
  });

  it("цвета убраны: ни одного управляющего символа в выводе", async () => {
    behave({ test: "ansi" });

    const r = await runChecks(app, opts());

    if (!r.ok) throw new Error("setup failed");
    expect(r.output).toContain("RED done");
    expect(r.output).not.toContain("\u001b");
  });

  it("окружение команд чистое: ключей агента нет, цвета выключены", async () => {
    behave({ test: "env" });
    process.env.MODEL_API_KEY = "secret-model";
    try {
      const r = await runChecks(app, opts());
      if (!r.ok) throw new Error("setup failed");
      expect(r.output).not.toContain("secret-model");
      expect(r.output).toContain('"NO_COLOR":"1"');
    } finally {
      delete process.env.MODEL_API_KEY;
    }
  });

  it("зависимости ставятся один раз на рабочую копию", async () => {
    await runChecks(app, opts());
    const marker = path.join(app, "node_modules", ".modules.yaml");
    const installedAt = statSync(marker).mtimeMs;

    // второй вызов не ставит пакеты: даже без хранилища ничего не ломается
    const r = await runChecks(app, opts({ store: path.join(root, "no-such-store") }));

    expect(r).toMatchObject({ ok: true, passed: true });
    expect(statSync(marker).mtimeMs).toBe(installedAt);
  });

  it("установка не удалась — APPLICATION_SETUP_FAILED, проверки не запускались", async () => {
    rmSync(path.join(app, "pnpm-lock.yaml"));

    const r = await runChecks(app, opts());

    expect(r).toMatchObject({ ok: false, stop: "APPLICATION_SETUP_FAILED" });
    expect(ran()).toEqual([]);
  });

  describe("форматирование изменённых файлов", () => {
    const formatLog = () => readFileSync(path.join(app, "format.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);

    it("без изменений oxfmt не вызывается", async () => {
      await runChecks(app, opts());
      expect(existsSync(path.join(app, "format.log"))).toBe(false);
    });

    it("форматируются только изменённые и новые файлы src, public, tests", async () => {
      put("src/a.ts", "new\n");
      put("src/b.ts", "changed\n");
      put("tests/a.test.ts", "test\n");
      put("check.mjs", CHECK + "\n"); // корневой файл: не форматируем, не наш

      await runChecks(app, opts());

      expect(formatLog()).toEqual([["--no-error-on-unmatched-pattern", "src/a.ts", "src/b.ts", "tests/a.test.ts"]]);
    });

    it("форматирование идёт до make lint: неотформатированный код модели проходит проверку", async () => {
      put("src/a.ts", "export const a = 'UNFORMATTED';\n");
      behave({ lint: "unformatted" });

      const r = await runChecks(app, opts());

      expect(r).toMatchObject({ ok: true, passed: true });
      expect(readFileSync(path.join(app, "src", "a.ts"), "utf8")).toBe("export const a = 'formatted';\n");
    });

    it("без baseSha форматирования нет", async () => {
      put("src/a.ts", "export const a = 'UNFORMATTED';\n");
      behave({ lint: "unformatted" });

      const { baseSha: _, ...withoutBase } = opts();
      const r = await runChecks(app, withoutBase);

      expect(r).toMatchObject({ ok: true, passed: false });
    });
  });

  describe("таймаут и остановка этапа", () => {
    it("зависший тест убивается по таймауту вместе с поднятым сервером, lint не запускается", async () => {
      behave({ test: "hang" });

      const r = await runChecks(app, opts({ timeoutMs: 3_000 }));

      expect(r).toMatchObject({ ok: true, passed: false });
      if (!r.ok) return;
      expect(r.output).toMatch(/\$ make test \(timed out after \d+ ms\)/);
      expect(ran()).toEqual(["test"]);
      expect(alive(Number(readFileSync(path.join(app, "server.pid"), "utf8")))).toBe(false);
    });

    it("сигнал этапа убивает проверки сразу", async () => {
      behave({ test: "hang" });
      const controller = new AbortController();
      const pidFile = path.join(app, "server.pid");
      const timer = setInterval(() => existsSync(pidFile) && controller.abort(), 50);

      const started = Date.now();
      const r = await runChecks(app, opts({ signal: controller.signal, timeoutMs: 60_000 }));
      clearInterval(timer);

      expect(Date.now() - started).toBeLessThan(10_000);
      expect(r).toMatchObject({ ok: true, passed: false });
      if (!r.ok) return;
      expect(r.output).toContain("$ make test (aborted)");
      expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
    });
  });
});

describe("инструмент run_checks", () => {
  const event = { event_id: "e1" } as SdkEvent;
  const tool = (limits = { maxToolCalls: 10, outputBytes: 26_000 }) => {
    const state = createRunState();
    const fns = toolFunctions(event, app, state, limits, "repair", { baseSha, store: path.join(root, "store"), env: NO_NETWORK });
    return { state, run: async () => JSON.parse(await fns.run_checks!({})) as unknown };
  };

  it("результат { passed, output }, вызов в trace", async () => {
    const { state, run } = tool();

    expect(await run()).toEqual({ ok: true, data: { passed: true, output: expect.stringContaining("make lint") } });
    expect(state.trace.map((t) => t.name)).toEqual(["run_checks"]);
  });

  it("установка не удалась — отказ APPLICATION_SETUP_FAILED, а не passed: false", async () => {
    rmSync(path.join(app, "pnpm-lock.yaml"));
    expect(await tool().run()).toEqual({ ok: false, error: "APPLICATION_SETUP_FAILED" });
  });

  it("остановка этапа (state.controller) убивает идущие проверки", async () => {
    behave({ test: "hang" });
    const { state, run } = tool();
    const pidFile = path.join(app, "server.pid");
    const timer = setInterval(() => existsSync(pidFile) && state.controller.abort(), 50);

    const started = Date.now();
    const r = await run();
    clearInterval(timer);

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r).toMatchObject({ ok: true, data: { passed: false, output: expect.stringContaining("(aborted)") } });
  });

  it("бюджет списывается до ожидания: два параллельных вызова при maxToolCalls=1", async () => {
    const { state, run } = tool({ maxToolCalls: 1, outputBytes: 26_000 });

    const results = await Promise.all([run(), run()]);

    expect(results).toContainEqual({ ok: false, error: "TOOL_BUDGET" });
    expect(state.toolCalls).toBe(1);
    expect(state.stop).toBe("TOOL_BUDGET");
  });
});

describe("tailBytes", () => {
  it("короткая строка не меняется", () => {
    expect(tailBytes("abc", 10)).toBe("abc");
  });

  it("оставляет хвост, пометка с точным числом отброшенных байт, итог не длиннее лимита", () => {
    const text = "a".repeat(1_000) + "TAIL";
    const r = tailBytes(text, 100);

    expect(Buffer.byteLength(r)).toBeLessThanOrEqual(100);
    expect(r.endsWith("TAIL")).toBe(true);
    const dropped = Number(/обрезано (\d+) байт/.exec(r)?.[1]);
    expect(dropped + Buffer.byteLength(r.slice(r.indexOf("\n") + 1))).toBe(1_004);
  });

  it("не режет многобайтовый символ посередине", () => {
    const r = tailBytes("я".repeat(1_000), 101);
    expect(r).not.toContain("�");
    expect(Buffer.byteLength(r)).toBeLessThanOrEqual(101);
  });
});

// Настоящее приложение: INCIDENT_LAB=../incident-lab make test (хранилище заполняет make app-store)
const LAB = path.resolve(process.env.INCIDENT_LAB ?? "../incident-lab");
describe.skipIf(!process.env.INCIDENT_LAB)("настоящий incident-lab", () => {
  it("исходный код проходит, неотформатированный тест форматируется, упавший тест виден", { timeout: 300_000 }, async () => {
    const lab = path.join(root, "lab");
    execFileSync("git", ["clone", "--quiet", LAB, lab]);
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: lab, encoding: "utf8" }).trim();
    const o = { baseSha: sha, outputBytes: 26_000, store: pnpmStore(), env: NO_NETWORK };

    expect(await runChecks(lab, o)).toMatchObject({ ok: true, passed: true });

    // проходящий, но неотформатированный тест: без форматирования упал бы oxfmt --check
    writeFileSync(
      path.join(lab, "tests", "extra.test.ts"),
      'import {it,expect} from "vitest"\nit("works",()=>{expect(1+1).toBe(2)})\n',
    );
    expect(await runChecks(lab, o)).toMatchObject({ ok: true, passed: true });

    writeFileSync(
      path.join(lab, "tests", "extra.test.ts"),
      'import { expect, it } from "vitest";\n\nit("breaks on purpose", () => {\n  expect(1 + 1).toBe(3);\n});\n',
    );
    const failed = await runChecks(lab, o);
    expect(failed).toMatchObject({ ok: true, passed: false });
    if (!failed.ok) return;
    expect(failed.output).toContain("breaks on purpose");
    expect(failed.output).not.toContain("$ make lint");
    expect(Buffer.byteLength(failed.output)).toBeLessThanOrEqual(13_000);
  });
});
