import { existsSync } from "node:fs";
import path from "node:path";
import { installDependencies } from "./setup.ts";
import { runCommand, type CommandResult } from "./run-command.ts";
import { changedFiles } from "../workspace.ts";

export const CHECK_TIMEOUT_MS = 120_000;
// Сколько вывода прошедшей команды оставлять: ей хватит итоговой строки Vitest
const PASSED_TAIL_BYTES = 1_000;

// Цвета Vitest и oxlint: escape-последовательности раздувают вывод (в JSON \u001b — 6 байт)
// и мешают модели его читать. CI=true: никаких интерактивных режимов
export const CHECK_ENV = { NO_COLOR: "1", FORCE_COLOR: "0", CI: "true" };

export type ChecksResult =
  | { ok: true; passed: boolean; output: string }
  | { ok: false; stop: "APPLICATION_SETUP_FAILED"; detail: string };

export type ChecksOptions = {
  baseSha?: string; // от него считаются изменённые файлы для форматирования; нет — без форматирования
  outputBytes: number; // сколько байт вывода можно вернуть
  signal?: AbortSignal; // сигнал этапа: остановка убивает тесты вместе с поднятым ими сервером
  timeoutMs?: number; // на каждую команду
  store?: string; // хранилище pnpm (тесты)
  env?: Record<string, string>; // добавки к окружению (тесты)
};

/**
 * Проверка кандидата и инструмент run_checks: make test, затем make lint, до первой неудачи.
 * 1. Зависимости ставятся один раз на рабочую копию.
 * 2. Изменённые файлы форматируются (pnpm exec oxfmt): модель не тратит ходы на пробелы,
 *    а changedFiles и коммит берут с диска уже отформатированное.
 * 3. make test; упал — make lint не запускается.
 * 4. make lint (проверка типов, oxlint, oxfmt --check).
 * Makefile берётся из копии, но корневые файлы модель писать не может, поэтому подменить
 * цели (test: true) ей нечем.
 */
export async function runChecks(dir: string, opts: ChecksOptions): Promise<ChecksResult> {
  const timeoutMs = opts.timeoutMs ?? CHECK_TIMEOUT_MS;
  const signalOpt = opts.signal ? { signal: opts.signal } : {};

  if (!dependenciesInstalled(dir)) {
    const setup = await installDependencies(dir, {
      ...signalOpt,
      ...(opts.store ? { store: opts.store } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
    if (!setup.ok) return setup;
  }

  const env = { ...CHECK_ENV, ...opts.env };
  const command = (cmd: string, args: string[]) =>
    runCommand(cmd, args, { cwd: dir, timeoutMs, env, maxOutputBytes: opts.outputBytes, ...signalOpt });

  const steps: Step[] = [];
  const formatted = opts.baseSha ? await formatChanged(dir, opts.baseSha, command) : null;
  if (formatted) steps.push(formatted);

  for (const target of ["test", "lint"]) {
    const result = await command("make", [target]);
    const passed = result.exitCode === 0 && !result.timedOut && !result.aborted;
    steps.push({ title: `make ${target}`, result, passed, important: !passed });
    if (!passed) return { ok: true, passed: false, output: compose(steps, opts.outputBytes) };
  }
  return { ok: true, passed: true, output: compose(steps, opts.outputBytes) };
}

type Step = { title: string; result: CommandResult; passed: boolean; important: boolean };

// pnpm пишет .modules.yaml в конце успешной установки. Модель node_modules писать не может
export function dependenciesInstalled(dir: string): boolean {
  return existsSync(path.join(dir, "node_modules", ".modules.yaml"));
}

/**
 * Форматирует только изменённые файлы: `pnpm format` прошёлся бы по всему приложению.
 * Неудача форматирования не останавливает проверки: синтаксическую ошибку покажет make lint.
 */
async function formatChanged(
  dir: string,
  baseSha: string,
  command: (cmd: string, args: string[]) => Promise<CommandResult>,
): Promise<Step | null> {
  const files = Object.keys(await changedFiles(dir, baseSha));
  if (files.length === 0) return null;
  // Пути прошли isAllowedWritePath и начинаются с src/, public/ или tests/, поэтому за флаг
  // их не примут. Файлы, которые oxfmt не форматирует (.md, .json), он пропускает сам
  const result = await command("pnpm", ["exec", "oxfmt", "--no-error-on-unmatched-pattern", ...files]);
  return { title: `pnpm exec oxfmt ${files.join(" ")}`, result, passed: result.exitCode === 0, important: false };
}

/**
 * Склеивает вывод шагов в пределах outputBytes с запасом на JSON-экранирование.
 * Упавшей команде — всё оставшееся место, прошедшим — только хвост с итогом.
 */
function compose(steps: Step[], outputBytes: number): string {
  // Ответ инструмента целиком проходит лимит outputBytes в guard, а превращение в
  // OUTPUT_LIMIT здесь бессмысленно: «сузить диапазон» у run_checks нельзя.
  // Половина лимита: в JSON перевод строки занимает 2 байта, кавычка — 2
  const budget = Math.floor(outputBytes / 2);
  const header = (s: Step) => `$ ${s.title} (${status(s.result)})\n`;

  const minor = steps.filter((s) => !s.important);
  const minorText = minor.map((s) => header(s) + tailBytes(clean(s.result.output), PASSED_TAIL_BYTES));
  const used = minorText.reduce((n, t) => n + Buffer.byteLength(t), 0);

  const texts = steps.map((s) => {
    if (!s.important) return minorText[minor.indexOf(s)];
    const room = Math.max(0, budget - used - Buffer.byteLength(header(s)));
    return header(s) + tailBytes(clean(s.result.output), room);
  });
  return tailBytes(texts.join("\n"), budget);
}

function status(r: CommandResult): string {
  if (r.timedOut) return `timed out after ${r.durationMs} ms`;
  if (r.aborted) return "aborted";
  return `exit ${r.exitCode ?? "none"}`;
}

// ANSI-последовательности (если программа всё же раскрасила вывод) и прочие управляющие символы
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** Последние maxBytes байт строки, без разрезанного посередине символа UTF-8. */
export function tailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  // Место под пометку оцениваем по самому длинному числу: пометка с итоговым числом не длиннее
  const reserve = Buffer.byteLength(`[...обрезано ${buf.length} байт]\n`);
  let start = buf.length - Math.max(0, maxBytes - reserve);
  // Байты продолжения UTF-8 имеют вид 10xxxxxx: сдвигаемся к началу символа
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return `[...обрезано ${start} байт]\n` + buf.subarray(start).toString("utf8");
}
