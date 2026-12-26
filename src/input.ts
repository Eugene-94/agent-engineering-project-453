/**
 * Проверки формы входа, общие для /check и CLI.
 * Только форма: значения дальше проверяют createWorkspace, validateReport, isAllowedTarget.
 */

export type Obj = Record<string, unknown>;

export function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** repository, event, model — то, что нужно любому этапу с моделью. null — форма в порядке. */
export function stageInputError(input: Obj): string | null {
  if (!isObject(input.repository) || !isObject(input.event) || !isObject(input.model)) {
    return "INVALID_INPUT";
  }
  // Неизвестный provider не пропускаем: агент без модели SDK запустил бы на своей модели по умолчанию
  const { provider, replies } = input.model;
  if (provider !== "scripted" && provider !== "openai") return "INVALID_INPUT";
  if (provider === "scripted" && !Array.isArray(replies)) return "INVALID_INPUT";
  if (input.config !== undefined && !isObject(input.config)) return "INVALID_INPUT";
  return null;
}

/** Вход run: поля этапа + необязательные github, dryRun, phase, statePath. */
export function runInputError(input: unknown): string | null {
  if (!isObject(input)) return "INVALID_INPUT";

  const stageError = stageInputError(input);
  if (stageError) return stageError;

  const { github, dryRun, phase, statePath } = input;
  if (github !== undefined) {
    if (!isObject(github) || typeof github.repository !== "string") return "INVALID_INPUT";
    if (github.apiBase !== undefined && typeof github.apiBase !== "string") return "INVALID_INPUT";
    if (github.base !== undefined && typeof github.base !== "string") return "INVALID_INPUT";
    const { ciTimeoutMs } = github;
    if (ciTimeoutMs !== undefined && (typeof ciTimeoutMs !== "number" || !Number.isInteger(ciTimeoutMs) || ciTimeoutMs <= 0)) {
      return "INVALID_INPUT";
    }
  }
  if (dryRun !== undefined && typeof dryRun !== "boolean") return "INVALID_INPUT";
  if (phase !== undefined && phase !== "investigate" && phase !== "repair" && phase !== "ci") return "INVALID_INPUT";
  if (statePath !== undefined && (typeof statePath !== "string" || statePath === "")) return "INVALID_INPUT";
  return null;
}
