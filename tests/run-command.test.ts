import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCommand } from "../src/app/run-command.ts";

// Скрипт печатает окружение, которое увидел дочерний процесс
const PRINT_ENV = ["-e", "console.log(JSON.stringify(process.env))"];

it("код выхода и вывод", async () => {
    const r = await runCommand(
        process.execPath,
        ["-e", 'console.log("hi"); process.exit(3)'],
        { cwd: process.cwd(), timeoutMs: 5000 }
    );
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain("hi");
    expect(r.timedOut).toBe(false); // обычный процесс не помечается убитым
});

describe("таймаут", () => {
    // Вечный процесс: таймер держит его живым, сам он не завершится никогда
    const FOREVER = "setInterval(() => {}, 1000)";

    async function runTimed(script: string) {
        const start = Date.now();
        const r = await runCommand(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 200 });
        return { ...r, elapsed: Date.now() - start };
    }

    it("вечный процесс убивается по таймауту и функция возвращается быстро", async () => {
        const r = await runTimed(FOREVER);

        expect(r.timedOut).toBe(true);
        expect(r.exitCode).toBeNull(); // убит сигналом, а не завершился сам
        expect(r.elapsed).toBeLessThan(2000);
    });

    it("вывод в stderr не отменяет таймаут (Vitest и pnpm пишут туда постоянно)", async () => {
        const r = await runTimed(`console.error("warning"); ${FOREVER}`);

        expect(r.timedOut).toBe(true);
        expect(r.elapsed).toBeLessThan(2000);
        expect(r.output).toContain("warning"); // что успел напечатать — сохраняется
    });

    it("процесс, завершившийся до таймаута, не помечается убитым", async () => {
        const r = await runTimed("process.exit(0)");

        expect(r.timedOut).toBe(false);
        expect(r.exitCode).toBe(0);
    });
});

describe("чистое окружение", () => {
    // Тест меняет process.env: сохраняем и возвращаем как было, иначе ключи утекут в другие тесты
    const saved = { MODEL_API_KEY: process.env.MODEL_API_KEY, GITHUB_TOKEN: process.env.GITHUB_TOKEN };

    beforeEach(() => {
        process.env.MODEL_API_KEY = "secret-model";
        process.env.GITHUB_TOKEN = "secret-gh";
    });

    afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    it("ключи модели и GitHub не доходят до дочернего процесса", async () => {
        const r = await runCommand(process.execPath, PRINT_ENV, { cwd: process.cwd(), timeoutMs: 5000 });

        expect(r.exitCode).toBe(0);
        expect(r.output).not.toContain("secret-model");
        expect(r.output).not.toContain("secret-gh");
    });

    it("HOME — отдельный каталог, а не домашний каталог пользователя", async () => {
        const env = JSON.parse((await runCommand(process.execPath, PRINT_ENV, { cwd: process.cwd(), timeoutMs: 5000 })).output) as Record<string, string>;

        expect(env.HOME).toBeDefined();
        expect(env.HOME).not.toBe(process.env.HOME);
        expect(existsSync(env.HOME!)).toBe(true); // каталог создан: программы в нём пишут свои настройки
    });

    it("PATH передан: без него не найдутся node, pnpm, make", async () => {
        const env = JSON.parse((await runCommand(process.execPath, PRINT_ENV, { cwd: process.cwd(), timeoutMs: 5000 })).output) as Record<string, string>;

        expect(env.PATH).toBeTruthy();
    });
});

describe("потомки: вся группа процессов", () => {
    // Родитель запускает вечного «внука» и пишет его pid в файл (путь — первый аргумент скрипта).
    // stdio внука: "ignore" — свой вывод; "inherit" — держит pipe родителя, как сервер из теста
    const parentScript = (thenWhat: string, stdio: "ignore" | "inherit" = "ignore") => `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "${stdio}" });
        writeFileSync(process.argv[1], String(child.pid));
        ${thenWhat}
    `;

    // Сигнал 0 ничего не делает, только проверяет, что процесс существует
    const isAlive = (pid: number) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    };
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let dir: string;
    let pidFile: string;
    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), "rc-"));
        pidFile = path.join(dir, "pid");
    });
    afterEach(() => {
        // Упавший тест не должен оставить вечный процесс
        if (existsSync(pidFile)) {
            try {
                process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
            } catch {
                // уже мёртв
            }
        }
        rmSync(dir, { recursive: true, force: true });
    });

    const grandchild = () => Number(readFileSync(pidFile, "utf8"));
    const run = (script: string, timeoutMs: number) =>
        runCommand(process.execPath, ["-e", script, pidFile], { cwd: process.cwd(), timeoutMs });

    it("по таймауту убит и внук, а не только прямой потомок", async () => {
        const r = await run(parentScript("setInterval(() => {}, 1000)"), 300);
        await pause(100);

        expect(r.timedOut).toBe(true);
        expect(isAlive(grandchild())).toBe(false);
    });

    it("родитель завершился сам — оставшийся внук всё равно убит", async () => {
        const r = await run(parentScript("process.exit(0)"), 5000);
        await pause(100);

        expect(r.exitCode).toBe(0);
        expect(r.timedOut).toBe(false);
        expect(isAlive(grandchild())).toBe(false);
    });

    it("внук держит pipe родителя — функция не виснет до таймаута", async () => {
        const start = Date.now();
        const r = await run(parentScript("process.exit(0)", "inherit"), 5000);
        await pause(100);

        expect(Date.now() - start).toBeLessThan(2000);
        expect(r.timedOut).toBe(false);
        expect(isAlive(grandchild())).toBe(false);
    });
});

it("длинный вывод дочитывается до конца", async () => {
    const script = 'process.stdout.write("x".repeat(200_000)); process.stdout.write("END")';
    // Лимит выше объёма: проверяем именно дочитывание, а не обрезку
    const r = await runCommand(process.execPath, ["-e", script], { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 300_000 });

    expect(r.output.endsWith("END")).toBe(true);
    expect(r.output).toHaveLength(200_003);
});

describe("сигнал этапа", () => {
    const FOREVER = "setInterval(() => {}, 1000)";

    it("abort убивает процесс сразу, не дожидаясь таймаута", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 100);
        const start = Date.now();

        const r = await runCommand(process.execPath, ["-e", FOREVER], {
            cwd: process.cwd(),
            timeoutMs: 10_000,
            signal: controller.signal,
        });

        expect(r.aborted).toBe(true);
        expect(r.timedOut).toBe(false);
        expect(r.exitCode).toBeNull();
        expect(Date.now() - start).toBeLessThan(2000);
    });

    it("сигнал уже сработал — процесс не запускается", async () => {
        const controller = new AbortController();
        controller.abort();
        const marker = path.join(mkdtempSync(path.join(tmpdir(), "rc-")), "started");

        const r = await runCommand(
            process.execPath,
            ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1")`],
            { cwd: process.cwd(), timeoutMs: 5000, signal: controller.signal },
        );

        expect(r.aborted).toBe(true);
        expect(existsSync(marker)).toBe(false);
        rmSync(path.dirname(marker), { recursive: true, force: true });
    });

    it("обычное завершение не помечается aborted", async () => {
        const r = await runCommand(process.execPath, ["-e", "process.exit(0)"], {
            cwd: process.cwd(),
            timeoutMs: 5000,
            signal: new AbortController().signal,
        });

        expect(r.aborted).toBe(false);
        expect(r.exitCode).toBe(0);
    });
});

describe("лимит вывода", () => {
    it("хранится хвост: итог в конце вывода важнее начала", async () => {
        const script = 'process.stdout.write("a".repeat(50_000)); process.stdout.write("TAIL")';
        const r = await runCommand(process.execPath, ["-e", script], {
            cwd: process.cwd(),
            timeoutMs: 5000,
            maxOutputBytes: 1000,
        });

        expect(r.output.endsWith("TAIL")).toBe(true);
        expect(r.output.startsWith("[...обрезано 49004 байт]\n")).toBe(true);
        expect(Buffer.byteLength(r.output)).toBeLessThan(1100);
    });

    it("короткий вывод не трогается, лимит по умолчанию 20000 байт", async () => {
        const short = await runCommand(process.execPath, ["-e", 'process.stdout.write("ok")'], {
            cwd: process.cwd(),
            timeoutMs: 5000,
        });
        const long = await runCommand(process.execPath, ["-e", 'process.stdout.write("b".repeat(30_000))'], {
            cwd: process.cwd(),
            timeoutMs: 5000,
        });

        expect(short.output).toBe("ok");
        expect(long.output).toMatch(/^\[\.\.\.обрезано 10000 байт\]\n/);
    });
});

describe("прочее", () => {
    it("команды нет — результат, а не исключение и не вечное ожидание", async () => {
        const r = await runCommand("no-such-command-xyz", [], { cwd: process.cwd(), timeoutMs: 5000 });

        expect(r.exitCode).toBeNull();
        expect(r.timedOut).toBe(false);
        expect(r.output).toContain("ENOENT");
    });

    it("durationMs — время работы команды", async () => {
        const r = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 150)"], {
            cwd: process.cwd(),
            timeoutMs: 5000,
        });

        expect(r.durationMs).toBeGreaterThanOrEqual(140);
        expect(r.durationMs).toBeLessThan(2000);
    });
});
