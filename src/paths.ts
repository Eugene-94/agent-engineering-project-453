import path from "node:path";

/**
 * Все правила путей приложения в одном месте. Их проверяют инструменты (что модель может
 * прочитать и записать), рабочая копия (какие пути принять в режиме files) и changedFiles
 * (какие изменения отдать). Здесь только проверка строки пути; символические ссылки
 * разрешают сами инструменты, применяя к реальному пути те же правила.
 */

export const MAX_FILE_BYTES = 128_000;

// Что модели разрешено читать (контракт: src, public, tests + 4 файла в корне)
const ALLOWED_DIRS = ["src", "public", "tests"];
const ALLOWED_ROOT_FILES = ["README.md", "Makefile", "package.json", "tsconfig.json"];

// Сегменты пути, которые запрещены даже внутри разрешённых каталогов
export const DENIED_SEGMENTS = ["..", ".git", "node_modules"];

/** Что модель может прочитать (read_file, list_files). */
export function isAllowedReadPath(p: string): boolean {
  if (typeof p !== "string" || p === "" || p.includes("\\") || path.isAbsolute(p)) {
    return false;
  }

  const segments = p.split("/");
  const denied = segments.some(
    (s) => DENIED_SEGMENTS.includes(s) || s === ".env" || s.startsWith(".env."),
  );
  if (denied) {
    return false;
  }

  if (segments.length === 1) {
    return ALLOWED_ROOT_FILES.includes(p);
  }

  const [dir, ...rest] = segments;
  return ALLOWED_DIRS.includes(dir ?? "") && rest.every((s) => s !== "" && s !== ".");
}

// Каталоги записи — подмножество каталогов чтения. Файлы в корне (README.md, Makefile,
// package.json, tsconfig.json) читать можно, писать нельзя
export const WRITE_DIRS = ["src", "public", "tests"];
// Телеметрия приложения: исправление не должно глушить ошибки, по которым его проверяют
export const PROTECTED_FILES = ["src/telemetry.ts"];

/**
 * Правило записи строже правила чтения: всё, что можно записать, можно и прочитать.
 * isAllowedReadPath уже отсекает секреты, Git, node_modules, "..", ".", пустые сегменты,
 * абсолютные пути и "\", поэтому "./src/telemetry.ts" и "src//telemetry.ts" сюда не доходят
 * и сравнение с PROTECTED_FILES другим написанием пути не обойти.
 */
export function isAllowedWritePath(p: string): boolean {
  if (!isAllowedReadPath(p)) return false;
  const segments = p.split("/");
  return segments.length >= 2 && WRITE_DIRS.includes(segments[0] ?? "") && !PROTECTED_FILES.includes(p);
}

/**
 * Какие пути принимаются во входе в режиме files (до того, как модель что-то увидит).
 * Мягче правил модели: .github и корневые файлы приложения допустимы, это его код.
 * Контракт: в files нельзя .git, node_modules, .env, абсолютные пути и "..".
 */
export function isSafeFilePath(p: string): boolean {
  if (p === "" || p.includes("\\") || p.includes("\0") || path.isAbsolute(p)) {
    return false;
  }
  return p.split("/").every(
    (s) =>
      s !== "" &&
      s !== "." &&
      s !== ".." &&
      s !== ".git" &&
      s !== "node_modules" &&
      s !== ".env" &&
      !s.startsWith(".env."),
  );
}
