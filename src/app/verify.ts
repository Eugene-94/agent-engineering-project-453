import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { dependenciesInstalled, tailBytes } from "./checks.ts";
import { cleanEnv, killGroup, runCommand } from "./run-command.ts";
import { installDependencies } from "./setup.ts";

export const VERIFY_TIMEOUT_MS = 30_000;
// Один зависший запрос не должен съесть время остальных
const REQUEST_TIMEOUT_MS = 5_000;
const HEALTH_POLL_MS = 50;
const DETAIL_BYTES = 4_000;

/** status: null — ответа не было (сервер не поднялся, соединение оборвалось, таймаут). */
export type VerifyCheck = { name: string; status: number | null; passed: boolean };

/** Результат проверки поведения (контракт: baseline, verification, data у verify_app). */
export type Verification = {
    passed: boolean;
    targetPassed: boolean;
    controlsPassed: boolean;
    release: string;
    runId: string;
    errors: number;    // проваленные целевые запросы (контрольные сюда не входят)
    successes: number; // успешные целевые запросы
    checks: VerifyCheck[];
    detail?: string;   // почему запросы не удалось выполнить: вывод упавшего сервера, ошибка searchUrl
};

export type VerifyOptions = {
    release: string;
    signal?: AbortSignal;         // сигнал этапа
    timeoutMs?: number;           // на запуск и все запросы вместе (без установки зависимостей)
    store?: string;               // хранилище pnpm (тесты)
    env?: Record<string, string>; // добавки к окружению установки (тесты)
};

export type VerifyFailure = { stop: "UNSUPPORTED_ROUTE" | "APPLICATION_SETUP_FAILED"; detail?: string };

const ROUTES = ["/api/search", "/api/cart", "/api/orders"] as const;
type Route = (typeof ROUTES)[number];

// Три разные строки: патч, который чинит одну книгу, провалит остальные
const SEARCH_TERMS = ["Книга", "бЛоКнОт", "not-a-product-739"];

type Product = { id: number; name: string; price: number };
type Cart = { total: number; lines: { productId: number }[] };
type Order = { id: number; total: number };

/**
 * Независимая проверка поведения: поднимает приложение из рабочей копии на чистых данных
 * и шлёт ему запросы. Тесты модели не читает и не запускает, файлы копии не меняет.
 * Сломанное приложение (не стартует, отвечает 500, зависло) — это обычная Verification
 * с passed=false: такое чинит модель. stop — только когда проверять нечего или не на чем.
 */
export async function verifyApp(dir: string, route: string, opts: VerifyOptions): Promise<Verification | VerifyFailure> {
    if (!isRoute(route)) return { stop: "UNSUPPORTED_ROUTE", detail: route };

    if (!dependenciesInstalled(dir)) {
        const setup = await installDependencies(dir, {
            ...(opts.signal ? { signal: opts.signal } : {}),
            ...(opts.store ? { store: opts.store } : {}),
            ...(opts.env ? { env: opts.env } : {}),
        });
        if (!setup.ok) return { stop: setup.stop, detail: setup.detail };
    }

    const runId = `verify-${randomUUID()}`;
    const timeoutMs = opts.timeoutMs ?? VERIFY_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    // Вне рабочей копии: иначе база и телеметрия приложения остались бы рядом с кодом
    const tmp = mkdtempSync(path.join(tmpdir(), "verify-"));
    const dataDir = path.join(tmp, "data");
    mkdirSync(dataDir);
    let server: AppServer | null = null;

    try {
        server = await startServer(dir, { dataDir, release: opts.release, runId });
        const started = await waitForHealth(server, runId, deadline);
        const notes = started.ok ? [] : [started.detail];
        // Сервер не поднялся — дальше идём тем же путём, но каждый запрос даёт status: null
        const base = started.ok ? server.base : null;

        const checks: VerifyCheck[] = [];
        /** Один запрос: ответ 2xx и подходящее тело. Возвращает тело, чтобы взять из него каталог. */
        const check = async (name: string, url: string | null, accept: (body: unknown) => boolean, json?: unknown) => {
            const { status, body } = await request(base, url, runId, deadline, json);
            const passed = status !== null && status >= 200 && status < 300 && accepts(accept, body);
            checks.push({ name, status, passed });
            return passed ? body : null;
        };

        // --- контрольные запросы: исправление не сломало остальное ---
        const catalogBody = await check("control:catalog", "/api/products", (b) => (b as { products: Product[] }).products.length === 3);
        const catalog = (catalogBody as { products: Product[] } | null)?.products ?? [];
        // Каталога нет — сравнивать не с чем. NaN не равен ничему, поэтому проверки по цене не пройдут
        const first = catalog[0] ?? { id: -1, name: "", price: NaN };

        await check("control:cart", "/api/cart", (b) => (b as Cart).total === first.price && (b as Cart).lines.length === 1);
        await check(
            "control:coupon",
            "/api/orders",
            (b) => (b as Order).total === Math.round(first.price * 0.9),
            { items: [{ productId: first.id, quantity: 1 }], coupon: "WELCOME" },
        );

        // --- целевые запросы: повторяем действие пользователя из инцидента ---
        if (route === "/api/search") {
            const built = await searchUrls(dir, tmp, deadline);
            if (built.detail) notes.push(built.detail);
            for (const [i, term] of SEARCH_TERMS.entries()) {
                const expected = catalog.filter((p) => p.name.toLowerCase().includes(term.toLowerCase())).map((p) => p.id);
                await check(`target:search:${i}`, built.urls[i] ?? null, (b) => {
                    const ids = (b as { products: Product[] }).products.map((p) => p.id);
                    return catalog.length > 0 && JSON.stringify(ids) === JSON.stringify(expected);
                });
            }
        } else if (route === "/api/cart") {
            for (let i = 0; i < 3; i++) {
                await check(`target:cart:${i}`, "/api/cart?saved=1", (b) => {
                    const { total, lines } = b as Cart;
                    return total === first.price && lines.length === 1 && lines[0]?.productId === first.id;
                });
            }
        } else {
            for (let quantity = 1; quantity <= 3; quantity++) {
                await check(
                    `target:order:${quantity}`,
                    "/api/orders",
                    (b) => (b as Order).total === first.price * quantity && Number.isInteger((b as Order).id),
                    { items: [{ productId: first.id, quantity }] },
                );
            }
        }

        if (opts.signal?.aborted) notes.push("verification aborted");
        else if (timeout.aborted) notes.push(`verification timed out after ${timeoutMs} ms`);
        return summarize(checks, opts.release, runId, notes);
    } finally {
        await server?.stop();
        rmSync(tmp, { recursive: true, force: true });
    }
}

function isRoute(route: string): route is Route {
    return (ROUTES as readonly string[]).includes(route);
}

function summarize(checks: VerifyCheck[], release: string, runId: string, notes: string[]): Verification {
    const targets = checks.filter((c) => c.name.startsWith("target:"));
    const controls = checks.filter((c) => c.name.startsWith("control:"));
    const successes = targets.filter((c) => c.passed).length;
    const targetPassed = targets.length === 3 && successes === 3;
    const controlsPassed = controls.length === 3 && controls.every((c) => c.passed);
    return {
        passed: targetPassed && controlsPassed,
        targetPassed,
        controlsPassed,
        release,
        runId,
        errors: targets.length - successes,
        successes,
        checks,
        ...(notes.length > 0 ? { detail: tailBytes(notes.join("\n"), DETAIL_BYTES) } : {}),
    };
}

// ---------- сервер приложения ----------

type AppServer = {
    base: string;
    exited(): boolean;
    output(): string;
    stop(): Promise<void>;
};

/**
 * Запускает node src/server.ts и сразу возвращает управление. runCommand не подходит:
 * он ждёт завершения команды, а сервер сам не завершается.
 */
async function startServer(dir: string, run: { dataDir: string; release: string; runId: string }): Promise<AppServer> {
    const port = await freePort();
    const child: ChildProcess = spawn("node", ["src/server.ts"], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true, // своя группа процессов: killGroup убьёт и потомков
        env: cleanEnv({
            HOST: "127.0.0.1",
            PORT: String(port),
            DATA_DIR: run.dataDir,
            RELEASE: run.release,
            RUN_ID: run.runId,
        }),
    });

    let output = "";
    let exited = false;
    // Вывод надо читать, даже если он не нужен: заполненный pipe остановил бы сервер
    const collect = (chunk: Buffer) => {
        output = tailBytes(output + chunk.toString("utf8"), DETAIL_BYTES);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    // close приходит и после exit, и после error (процесс не запустился)
    const closed = new Promise<void>((resolve) => {
        child.on("close", () => {
            exited = true;
            resolve();
        });
        child.on("error", (error) => {
            output += error.message;
            exited = true;
            resolve();
        });
    });
    // Сервер упал сам, а его потомок жив и держит pipe: без этого close не придёт
    child.on("exit", () => killGroup(child.pid));

    return {
        base: `http://127.0.0.1:${port}`,
        exited: () => exited,
        output: () => output.trim(),
        stop: async () => {
            if (!exited) killGroup(child.pid);
            await closed; // иначе каталог данных удалялся бы под живым процессом
        },
    };
}

/** Порт 0 — «любой свободный»: спрашиваем у системы номер и сразу освобождаем. */
function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = createServer();
        probe.on("error", reject);
        probe.listen(0, "127.0.0.1", () => {
            const { port } = probe.address() as AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

/**
 * Ждёт GET /health. runId в ответе должен быть нашим: между freePort и запуском порт мог
 * занять кто-то другой, и без сверки мы проверили бы чужой сервер.
 */
async function waitForHealth(
    server: AppServer,
    runId: string,
    deadline: AbortSignal,
): Promise<{ ok: true } | { ok: false; detail: string }> {
    while (!deadline.aborted) {
        // Процесс умер (синтаксическая ошибка, исключение при старте) — ждать таймаута незачем
        if (server.exited()) return { ok: false, detail: `application did not start\n${server.output()}` };
        const { status, body } = await request(server.base, "/health", runId, deadline);
        if (status === 200 && (body as { runId?: unknown } | null)?.runId === runId) return { ok: true };
        await sleep(HEALTH_POLL_MS);
    }
    return { ok: false, detail: `application did not answer GET /health\n${server.output()}` };
}

// ---------- запросы ----------

/** Никогда не бросает: нет ответа — status: null, тело не JSON — body: null. */
async function request(
    base: string | null,
    url: string | null,
    runId: string,
    deadline: AbortSignal,
    json?: unknown,
): Promise<{ status: number | null; body: unknown }> {
    if (base === null || url === null) return { status: null, body: null };
    let status: number | null = null;
    try {
        const target = new URL(url, base);
        // URL строит код кандидата. Ответить должно проверяемое приложение, а не чужой адрес
        if (target.origin !== base) return { status: null, body: null };
        const response = await fetch(target, {
            method: json === undefined ? "GET" : "POST",
            headers: { "x-run-id": runId, ...(json === undefined ? {} : { "content-type": "application/json" }) },
            ...(json === undefined ? {} : { body: JSON.stringify(json) }),
            redirect: "manual", // перенаправление тоже увело бы на другой адрес; 3xx — не успех
            signal: AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        status = response.status;
        return { status, body: await response.json() };
    } catch {
        return { status, body: null };
    }
}

// Тело пришло от кандидата и может быть любой формы: обращение к полю null — просто «не подошло»
function accepts(accept: (body: unknown) => boolean, body: unknown): boolean {
    try {
        return accept(body);
    } catch {
        return false;
    }
}

// ---------- клиентская функция searchUrl ----------

// Аргументы: URL модуля, строки поиска, файл результата. process.exit: таймеры модуля не держат процесс
const SEARCH_URL_SCRIPT = `
import { writeFileSync } from "node:fs";
const [moduleUrl, terms, out] = process.argv.slice(1);
const { searchUrl } = await import(moduleUrl);
writeFileSync(out, JSON.stringify(JSON.parse(terms).map((term) => String(searchUrl(term)))));
process.exit(0);
`;

/**
 * URL для строк поиска строит searchUrl из public/api.js кандидата — в отдельном процессе:
 * - это код модели: в процессе агента он получил бы ключи из process.env и мог бы его уронить;
 * - import кеширует модуль, и вторая попытка модели проверялась бы по коду первой.
 * Ответ читаем из файла: в stdout может печатать и сам модуль.
 */
async function searchUrls(dir: string, tmp: string, signal: AbortSignal): Promise<{ urls: string[]; detail?: string }> {
    const out = path.join(tmp, "urls.json");
    const moduleUrl = pathToFileURL(path.resolve(dir, "public/api.js")).href;
    const result = await runCommand(
        "node",
        ["--input-type=module", "-e", SEARCH_URL_SCRIPT, moduleUrl, JSON.stringify(SEARCH_TERMS), out],
        { cwd: dir, timeoutMs: REQUEST_TIMEOUT_MS, signal, maxOutputBytes: DETAIL_BYTES },
    );
    try {
        return { urls: JSON.parse(readFileSync(out, "utf8")) as string[] };
    } catch {
        return { urls: [], detail: `searchUrl from public/api.js failed\n${result.output.trim()}` };
    }
}
