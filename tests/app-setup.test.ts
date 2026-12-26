import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installDependencies, pnpmStore } from "../src/app/setup.ts";
import { runCommand } from "../src/app/run-command.ts";

// Игрушечное приложение: одна зависимость из локального каталога, поэтому установка не ходит в сеть
const TOY_PACKAGE = { name: "toy", version: "1.0.0", private: true, dependencies: { dep: "file:./dep" } };
const TOY_LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      dep:
        specifier: file:./dep
        version: file:dep

packages:

  dep@file:dep:
    resolution: {directory: dep, type: directory}

snapshots:

  dep@file:dep: {}
`;

// Пакет из реестра, которого нет в пустом хранилище. Целостность не проверится: до скачивания не дойдёт
const REGISTRY_LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      is-number:
        specifier: 7.0.0
        version: 7.0.0

packages:

  is-number@7.0.0:
    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==}
    engines: {node: '>=0.12.0'}

snapshots:

  is-number@7.0.0: {}
`;
// «Сети нет»: реестр на закрытом порту и без повторов, иначе pnpm ждал бы между попытками.
// pnpm 12 читает настройки из pnpm_config_*, переменные npm_config_* он не видит
const NO_NETWORK = {
  pnpm_config_registry: "http://127.0.0.1:9/",
  pnpm_config_fetch_retries: "0",
};

let root: string;
let app: string;
let store: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "app-setup-"));
  app = path.join(root, "app");
  store = path.join(root, "store");
  mkdirSync(path.join(app, "dep"), { recursive: true });
  writeFileSync(path.join(app, "dep", "package.json"), JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js" }));
  writeFileSync(path.join(app, "dep", "index.js"), "module.exports = 42;\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeApp(pkg: object | null, lock: string | null): void {
  if (pkg) writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg));
  if (lock) writeFileSync(path.join(app, "pnpm-lock.yaml"), lock);
}

describe("installDependencies", () => {
  it("ставит зависимости по lockfile", async () => {
    writeApp(TOY_PACKAGE, TOY_LOCK);

    const r = await installDependencies(app, { store, env: NO_NETWORK });

    expect(r).toEqual({ ok: true, durationMs: expect.any(Number) });
    expect(existsSync(path.join(app, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("lockfile не переписывается", async () => {
    writeApp(TOY_PACKAGE, TOY_LOCK);

    await installDependencies(app, { store, env: NO_NETWORK });

    expect(readFileSync(path.join(app, "pnpm-lock.yaml"), "utf8")).toBe(TOY_LOCK);
  });

  it("нет pnpm-lock.yaml — APPLICATION_SETUP_FAILED, а не установка наугад", async () => {
    writeApp(TOY_PACKAGE, null);

    const r = await installDependencies(app, { store, env: NO_NETWORK });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stop).toBe("APPLICATION_SETUP_FAILED");
    expect(r.detail).toBe("pnpm-lock.yaml not found in the application");
    expect(existsSync(path.join(app, "node_modules"))).toBe(false);
  });

  it("lockfile не совпадает с package.json — APPLICATION_SETUP_FAILED", async () => {
    writeApp({ ...TOY_PACKAGE, dependencies: { ...TOY_PACKAGE.dependencies, "is-number": "7.0.0" } }, TOY_LOCK);

    const r = await installDependencies(app, { store, env: NO_NETWORK });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stop).toBe("APPLICATION_SETUP_FAILED");
    expect(r.detail).toMatch(/lockfile/i);
  });

  it("нет package.json — APPLICATION_SETUP_FAILED", async () => {
    const r = await installDependencies(app, { store, env: NO_NETWORK });

    expect(r).toMatchObject({ ok: false, stop: "APPLICATION_SETUP_FAILED", detail: "package.json not found in the application" });
    expect(existsSync(path.join(app, "package.json"))).toBe(false); // pnpm не запускался и проект не создал
  });

  it("пакета нет в хранилище и нет сети — APPLICATION_SETUP_FAILED с причиной", async () => {
    writeApp({ name: "toy", version: "1.0.0", private: true, dependencies: { "is-number": "7.0.0" } }, REGISTRY_LOCK);

    const r = await installDependencies(app, { store, env: NO_NETWORK, timeoutMs: 30_000 });

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stop).toBe("APPLICATION_SETUP_FAILED");
    expect(r.detail).toContain("is-number");
  });

  it("таймаут — APPLICATION_SETUP_FAILED с пометкой о таймауте", async () => {
    writeApp(TOY_PACKAGE, TOY_LOCK);

    const r = await installDependencies(app, { store, env: NO_NETWORK, timeoutMs: 1 });

    expect(r).toMatchObject({ ok: false, stop: "APPLICATION_SETUP_FAILED" });
    if (r.ok) return;
    expect(r.detail).toContain("timed out");
  });

  it("остановленный этап — установка не запускается", async () => {
    writeApp(TOY_PACKAGE, TOY_LOCK);
    const controller = new AbortController();
    controller.abort();

    const r = await installDependencies(app, { store, env: NO_NETWORK, signal: controller.signal });

    expect(r).toMatchObject({ ok: false, stop: "APPLICATION_SETUP_FAILED" });
    expect(existsSync(path.join(app, "node_modules"))).toBe(false);
  });
});

describe("pnpmStore", () => {
  const saved = process.env.APP_PNPM_STORE;
  afterEach(() => {
    if (saved === undefined) delete process.env.APP_PNPM_STORE;
    else process.env.APP_PNPM_STORE = saved;
  });

  it("без APP_PNPM_STORE — var/pnpm-store рядом с агентом, абсолютный путь", () => {
    delete process.env.APP_PNPM_STORE;
    expect(pnpmStore()).toBe(path.resolve("var/pnpm-store"));
  });

  it("APP_PNPM_STORE задаёт путь (в образе /opt/incident-pnpm-store)", () => {
    process.env.APP_PNPM_STORE = "/opt/incident-pnpm-store";
    expect(pnpmStore()).toBe("/opt/incident-pnpm-store");
  });
});

describe("pnpm в командах приложения", () => {
  it("не переключает версию по packageManager (переключение — это скачивание)", async () => {
    // Версии 12.0.0 нет ни в системе, ни в кеше: переключение означало бы скачивание
    writeApp({ ...TOY_PACKAGE, packageManager: "pnpm@12.0.0" }, TOY_LOCK);
    const installed = (await runCommand("pnpm", ["--version"], { cwd: root, timeoutMs: 10_000 })).output.trim();

    const r = await runCommand("pnpm", ["--version"], { cwd: app, timeoutMs: 10_000, env: NO_NETWORK });

    expect(r.exitCode, r.output).toBe(0);
    // pnpm 12.11.2 сначала пишет предупреждение о закреплённой версии, но работает установленная
    expect(r.output.trim().split("\n").at(-1)).toBe(installed);
  });
});

// Хранилище в образе собирается из app-deps/. Если шаблон incident-lab обновил lockfile,
// а копию не обновили, установка в проверке уйдёт в сеть и упадёт
const LAB = path.resolve(process.env.INCIDENT_LAB ?? "../incident-lab");

describe.skipIf(!existsSync(path.join(LAB, "pnpm-lock.yaml")))("app-deps совпадает с incident-lab", () => {
  it.each(["package.json", "pnpm-lock.yaml"])("%s", (file) => {
    const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    expect(hash(path.join("app-deps", file)), "запустите make app-deps").toBe(hash(path.join(LAB, file)));
  });
});

// Настоящее приложение, только по запросу: INCIDENT_LAB=../incident-lab make test.
// Перед первым запуском заполните хранилище: make app-store (нужна сеть, ~225 МБ)
describe.skipIf(!process.env.INCIDENT_LAB)("настоящий incident-lab", () => {
  it("после установки в копии работают make test и make lint", { timeout: 300_000 }, async () => {
    execFileSync("git", ["clone", "--quiet", LAB, app + "-lab"]);
    const lab = app + "-lab";

    // Хранилище заполнено заранее (make app-store), реестр закрыт: установка обязана обойтись без сети
    const r = await installDependencies(lab, { store: pnpmStore(), env: NO_NETWORK, timeoutMs: 60_000 });
    expect(r).toMatchObject({ ok: true });

    for (const target of ["test", "lint"]) {
      const check = await runCommand("make", [target], { cwd: lab, timeoutMs: 120_000 });
      expect(check.exitCode, check.output).toBe(0);
    }
  });
});
