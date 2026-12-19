import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_OUTPUT_BYTES = 20_000;

export type CommandResult = {
    exitCode: number | null; // null — убит сигналом или не запустился
    output: string;          // stdout + stderr вперемешку, только хвост
    timedOut: boolean;       // убит по своему таймауту
    aborted: boolean;        // убит по сигналу этапа (или не запускался: сигнал уже сработал)
    durationMs: number;
};

export type CommandOptions = {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal;        // сигнал этапа: TOOL_BUDGET, TIME_BUDGET…
    maxOutputBytes?: number;     // по умолчанию DEFAULT_MAX_OUTPUT_BYTES
    env?: Record<string, string>; // добавки к чистому окружению (только то, что нужно команде)
};

/**
 * Запускает команду приложения. Никогда не бросает исключение: ненулевой код выхода,
 * таймаут, остановка этапа и «команды нет» — обычные исходы в полях результата.
 */
export function runCommand(cmd: string, args: string[], opts: CommandOptions): Promise<CommandResult> {
    const { cwd, signal } = opts;
    const start = Date.now();
    const output = new OutputTail(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);

    // Этап уже остановлен — не запускаем вовсе
    if (signal?.aborted) {
        return Promise.resolve({ exitCode: null, output: "", timedOut: false, aborted: true, durationMs: 0 });
    }

    return new Promise((resolve) => {
      let timedOut = false;
      let aborted = false;
      let settled = false;

      // detached: процесс становится лидером новой группы. Туда же попадут все его потомки
      // (make → pnpm → vitest → тест → сервер), и их можно убить одним вызовом killGroup
      const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: cleanEnv(opts.env), detached: true });

      const timer = setTimeout(() => {
            timedOut = true;
            killGroup(child.pid);
        }, opts.timeoutMs);
      const onAbort = () => {
        aborted = true;
        killGroup(child.pid);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      // Ровно один результат: после error может прийти и close
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // Слушатель снимаем: один сигнал этапа переживает десятки команд
        signal?.removeEventListener("abort", onAbort);
        resolve({ exitCode, output: output.text(), timedOut, aborted, durationMs: Date.now() - start });
      };

      child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
      // exit: сам процесс завершился, но его потомки могут жить и держать наш pipe открытым.
      // Убираем их: иначе close не придёт, пока они живы
      child.on("exit", () => {
        clearTimeout(timer);
        killGroup(child.pid);
      });
      // close: процесс завершён и все pipe закрыты — вывод дочитан до конца
      child.on("close", (code) => finish(code));
      // error: процесс не запустился (ENOENT — команды нет). Без этого промис не разрешился бы никогда
      child.on("error", (error) => {
        output.push(Buffer.from(`${error.message}\n`));
        finish(null);
      });
    });
}

/**
 * Хранит последние maxBytes байт вывода. Хвост полезнее головы:
 * ошибка теста и итог Vitest печатаются в конце.
 */
class OutputTail {
    private chunks: Buffer[] = [];
    private size = 0;
    private dropped = 0;
    private readonly maxBytes: number;

    constructor(maxBytes: number) {
        this.maxBytes = maxBytes;
    }

    push(chunk: Buffer): void {
        this.chunks.push(chunk);
        this.size += chunk.length;
        // Ужимаем не на каждом куске, а когда накопилось вдвое больше лимита
        if (this.size > this.maxBytes * 2) this.compact();
    }

    text(): string {
        this.compact();
        const tail = Buffer.concat(this.chunks).toString("utf8");
        return this.dropped > 0 ? `[...обрезано ${this.dropped} байт]\n${tail}` : tail;
    }

    private compact(): void {
        if (this.size <= this.maxBytes) return;
        const all = Buffer.concat(this.chunks);
        const cut = all.length - this.maxBytes;
        this.dropped += cut;
        this.chunks = [all.subarray(cut)];
        this.size = this.maxBytes;
    }
}

/** Убивает всю группу процессов. Минус перед pid означает «группа с этим лидером». */
export function killGroup(pid: number | undefined): void {
    if (pid === undefined) return; // процесс не запустился
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        // ESRCH: группы уже нет — все и так завершились
    }
}

/**
 * Окружение команд приложения собирается с нуля: ключи модели и токен GitHub
 * из process.env сюда не попадают. extra — явные добавки конкретной команды.
 */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
    const home = path.resolve("var/home");
    mkdirSync(home, { recursive: true });
    return {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        LANG: "C",
        // pnpm сверяет себя с packageManager из package.json приложения и при другой версии
        // скачивает нужную. Сети нет, поэтому работает установленный pnpm (в образе версия совпадает).
        // pnpm 12 читает настройки из pnpm_config_*, старые версии — из npm_config_*: задаём обе
        pnpm_config_manage_package_manager_versions: "false",
        npm_config_manage_package_manager_versions: "false",
        ...extra,
    };
}
