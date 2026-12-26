import { existsSync } from "node:fs";
import path from "node:path";
import { runCommand } from "./run-command.ts";

/** Хранилище в образе: его заполняет сборка Dockerfile, пока сеть ещё есть. */
export const IMAGE_PNPM_STORE = "/opt/incident-pnpm-store";

export const INSTALL_TIMEOUT_MS = 180_000;
// В detail кладём только хвост вывода pnpm: там код ошибки (ERR_PNPM_…) и её причина
const DETAIL_BYTES = 4_000;

export type SetupResult =
  | { ok: true; durationMs: number }
  | { ok: false; stop: "APPLICATION_SETUP_FAILED"; detail: string };

export type SetupOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  store?: string; // по умолчанию pnpmStore()
  env?: Record<string, string>; // добавки к чистому окружению (тесты подменяют реестр)
};

/**
 * Где лежит хранилище pnpm. Путь берётся из настройки, а не вписан в код:
 * в образе APP_PNPM_STORE=/opt/incident-pnpm-store, на своей машине — var/pnpm-store рядом с агентом.
 * Абсолютный путь: pnpm запускается с cwd рабочей копии, относительный путь разрешился бы от неё.
 */
export function pnpmStore(): string {
  return path.resolve(process.env.APP_PNPM_STORE || "var/pnpm-store");
}

/**
 * Ставит зависимости приложения в рабочую копию из хранилища pnpm.
 * Сети у проверки нет, поэтому пакеты должны уже лежать в хранилище:
 * --frozen-lockfile  ставим ровно то, что в pnpm-lock.yaml, lockfile не переписываем;
 * --ignore-scripts   не исполняем postinstall пакетов (чужой код и походы в сеть);
 * --prefer-offline   берём из хранилища, в сеть — только за недостающим (без сети это провал);
 * --store-dir        то самое хранилище, заполненное на сборке образа;
 * --trust-lockfile   без сверки lockfile с политиками поставки (minimumReleaseAge и др.):
 *                    сверка ходит в реестр за метаданными и без сети висит до таймаута.
 *                    Этот же lockfile сверен при сборке образа, когда сеть была,
 *                    а пакеты всё равно проверяются по integrity из хранилища.
 * Никогда не бросает: любой провал — APPLICATION_SETUP_FAILED с причиной в detail.
 */
export async function installDependencies(dir: string, opts: SetupOptions = {}): Promise<SetupResult> {
  // Проверяем сами, а не полагаемся на pnpm: pnpm 12.11.2 (версия образа) в каталоге
  // без package.json создаёт пустой проект и выходит с 0, более новые версии отказывают
  for (const file of ["package.json", "pnpm-lock.yaml"]) {
    if (!existsSync(path.join(dir, file))) {
      return { ok: false, stop: "APPLICATION_SETUP_FAILED", detail: `${file} not found in the application` };
    }
  }
  const store = opts.store ?? pnpmStore();
  const result = await runCommand(
    "pnpm",
    ["install", "--frozen-lockfile", "--ignore-scripts", "--prefer-offline", "--trust-lockfile", "--store-dir", store],
    {
      cwd: dir,
      timeoutMs: opts.timeoutMs ?? INSTALL_TIMEOUT_MS,
      // exactOptionalPropertyTypes: ключ signal со значением undefined не равен отсутствию ключа
      ...(opts.signal ? { signal: opts.signal } : {}),
      maxOutputBytes: DETAIL_BYTES,
      env: { CI: "true", ...opts.env },
    },
  );

  if (result.exitCode === 0 && !result.timedOut && !result.aborted) {
    return { ok: true, durationMs: result.durationMs };
  }
  return { ok: false, stop: "APPLICATION_SETUP_FAILED", detail: failureDetail(result) };
}

function failureDetail(r: Awaited<ReturnType<typeof runCommand>>): string {
  const reason = r.timedOut
    ? `pnpm install timed out after ${r.durationMs} ms`
    : r.aborted
      ? "pnpm install aborted"
      : `pnpm install exited with ${r.exitCode ?? "no exit code (not started)"}`;
  const output = r.output.trim();
  return output ? `${reason}\n${output}` : reason;
}
