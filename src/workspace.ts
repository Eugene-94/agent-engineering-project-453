import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isAllowedWritePath, isSafeFilePath, WRITE_DIRS } from "./paths.ts";
import type { Repository, SdkEvent } from "./types.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_WORK_DIR = path.resolve("var/work");
const GIT_TIMEOUT_MS = 120_000;

export type Workspace = { ok: true; dir: string; baseSha: string };
export type WorkspaceFailure =
  // Ревизия кода не совпала с release события: проход останавливается
  | { ok: false; stop: "SOURCE_REF_MISMATCH"; expected: string; actual: string }
  // Не удалось подготовить копию: нет репозитория, плохие пути в files и т.п.
  | { ok: false; error: string; detail?: string };

/**
 * Создаёт отдельную Git-копию приложения в workDir/<uuid>.
 * - режим url: git clone + checkout ref, baseSha = HEAD клона;
 * - режим files: файлы пишутся в пустой каталог, git init + commit, baseSha = этот коммит.
 * В обоих режимах ревизия сверяется с event.release до любых проверок и записей.
 */
export async function createWorkspace(
  repository: Repository,
  event: SdkEvent,
  workDir: string = DEFAULT_WORK_DIR,
): Promise<Workspace | WorkspaceFailure> {
  const release = event.release ?? "";

  if (repository.files) {
    return fromFiles(repository.files, repository.ref, release, workDir);
  }
  if (repository.url) {
    return fromUrl(repository.url, repository.ref, release, workDir);
  }
  return { ok: false, error: "INVALID_REPOSITORY", detail: "repository needs url or files" };
}

async function fromUrl(
  url: string,
  ref: string | undefined,
  release: string,
  workDir: string,
): Promise<Workspace | WorkspaceFailure> {
  const dir = newDir(workDir);
  const source = resolveSource(url);

  try {
    // "--" отделяет аргументы от опций: url вида "--upload-pack=..." не станет флагом
    await git(workDir, ["clone", "--quiet", "--", source, dir]);
    if (ref) {
      await git(dir, ["checkout", "--quiet", "--detach", ref]);
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: "CLONE_FAILED", detail: errorText(error) };
  }

  const baseSha = await headSha(dir);
  if (baseSha !== release) {
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, stop: "SOURCE_REF_MISMATCH", expected: release, actual: baseSha };
  }

  return { ok: true, dir, baseSha };
}

async function fromFiles(
  files: Record<string, string>,
  ref: string | undefined,
  release: string,
  workDir: string,
): Promise<Workspace | WorkspaceFailure> {
  // ref в режиме files — исходная ревизия комплекта. Сверка до любых записей
  if (ref !== undefined && ref !== release) {
    return { ok: false, stop: "SOURCE_REF_MISMATCH", expected: release, actual: ref };
  }

  const badPath = Object.keys(files).find((p) => !isSafeFilePath(p));
  if (badPath !== undefined) {
    return { ok: false, error: "PATH_DENIED", detail: badPath };
  }

  const dir = newDir(workDir);
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }

    await git(dir, ["init", "--quiet", "--initial-branch=main"]);
    await git(dir, ["add", "--all"]);
    await git(dir, [
      "-c", "user.name=incident-agent",
      "-c", "user.email=incident-agent@localhost",
      "commit", "--quiet", "--allow-empty", "--no-verify", "-m", "Source snapshot",
    ]);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: "WORKSPACE_FAILED", detail: errorText(error) };
  }

  return { ok: true, dir, baseSha: await headSha(dir) };
}

/**
 * Изменения рабочей копии относительно baseSha: путь → полное содержимое с диска.
 * Только src, public, tests (без src/telemetry.ts). Без изменений — пустой объект.
 * Содержимое читается с диска, а не из аргументов write_file: после форматирования
 * или повторной записи на диске актуальная версия.
 */
export async function changedFiles(dir: string, baseSha: string): Promise<Record<string, string>> {
  // -z: пути разделены нулевым байтом и не экранируются. Без него путь с пробелом
  // или кириллицей Git отдаёт в кавычках и с \-последовательностями
  // Отслеживаемые файлы, чьё содержимое отличается от baseSha (рабочее дерево против коммита)
  // Pathspec только каталоги записи: без .gitignore в копии (режим files) иначе git перечислял бы
  // весь node_modules после установки зависимостей
  const tracked = await git(dir, ["diff", "--name-only", "--no-renames", "-z", baseSha, "--", ...WRITE_DIRS]);
  // Новые файлы: git diff их не видит, а новый тест модели — как раз такой
  const untracked = await git(dir, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...WRITE_DIRS]);

  const paths = [...new Set([...splitZ(tracked.stdout), ...splitZ(untracked.stdout)])]
    .filter((p) => isAllowedWritePath(p) && existsSync(path.join(dir, p)))
    .sort();

  const result: Record<string, string> = {};
  for (const p of paths) {
    result[p] = readFileSync(path.join(dir, p), "utf8");
  }
  return result;
}

/**
 * Файлы каталога в коммите baseSha (не на диске): так существующий тест отличается от нового,
 * даже если модель уже переписала или создала файл с тем же именем.
 */
export async function baseFiles(dir: string, baseSha: string, prefix: string): Promise<Set<string>> {
  const { stdout } = await git(dir, ["ls-tree", "-r", "--name-only", "-z", baseSha, "--", prefix]);
  return new Set(splitZ(stdout));
}

/**
 * Возвращает каталоги dirs к содержимому baseSha: изменённые файлы — из коммита,
 * новые неотслеживаемые — удаляются. Каталог, которого в коммите нет, только чистится
 * (git checkout на нём упал бы: «pathspec did not match»).
 * Игнорируемые файлы (.gitignore) git clean без -x не трогает.
 */
export async function resetToBase(dir: string, baseSha: string, dirs: string[]): Promise<void> {
  const inBase = splitZ((await git(dir, ["ls-tree", "--name-only", "-z", baseSha, "--", ...dirs])).stdout);
  if (inBase.length > 0) await git(dir, ["checkout", baseSha, "--", ...inBase]);
  await git(dir, ["clean", "-fdq", "--", ...dirs]);
}

function splitZ(out: string): string[] {
  return out.split("\0").filter((p) => p !== "");
}

// Локальный относительный путь ("../incident-lab") считаем от текущего каталога процесса,
// иначе git отсчитал бы его от workDir. URL (https://, git@host:) оставляем как есть.
function resolveSource(url: string): string {
  const isRemote = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/]+@[^/]+:/.test(url);
  return isRemote || url.startsWith("-") ? url : path.resolve(url);
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await git(dir, ["rev-parse", "HEAD"]);
  return stdout.trim();
}

function newDir(workDir: string): string {
  mkdirSync(workDir, { recursive: true });
  return path.join(workDir, randomUUID());
}

/**
 * git без shell и с очищенным окружением: ключи модели и токен GitHub
 * в дочерний процесс не попадают, интерактивный запрос пароля отключён.
 */
function git(cwd: string, args: string[]) {
  return execFileAsync("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      LANG: "C",
    },
  });
}

function errorText(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string" && error.stderr) {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
