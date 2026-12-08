import { tmpdir } from "node:os";
import path from "node:path";
import { isObject, runInputError, stageInputError, type Obj } from "./input.ts";
import { ingest, type IngestFilters } from "./operations/ingest.ts";
import { runInvestigate, type InvestigateInput } from "./operations/investigate.ts";
import { publishIssue, type PublishIssueInput } from "./operations/publish-issue.ts";
import { runWorkflow, type RunInput } from "./operations/run-workflow.ts";
import { runTools, type ToolsInput } from "./operations/tools.ts";

type Body = Obj;

/**
 * POST /check: выбирает операцию по полю operation.
 * Для всех операций, кроме run, поля лежат в теле плоско, рядом с operation.
 * Ответ — сам результат без обёртки, отказ — объект с непустой строкой error.
 */
export async function handleCheck(body: unknown): Promise<unknown> {
  if (!isObject(body)) {
    return { error: "INVALID_REQUEST" };
  }

  switch (body.operation) {
    case "ingest":
      return checkIngest(body);
    case "tools":
      return checkTools(body);
    case "investigate":
      return checkInvestigate(body);
    case "publish_issue":
      return checkPublishIssue(body);
    case "run":
      return checkRun(body);
    default:
      return { error: "UNKNOWN_OPERATION" };
  }
}

function checkIngest(body: Body) {
  if (typeof body.events !== "string") {
    return { error: "INVALID_INPUT" };
  }

  const filters: IngestFilters = {};
  if (isObject(body.filters)) {
    if (typeof body.filters.runId === "string") filters.runId = body.filters.runId;
    if (typeof body.filters.release === "string") filters.release = body.filters.release;
  }

  return ingest(body.events, filters);
}

function checkTools(body: Body) {
  if (!isObject(body.repository) || !isObject(body.event) || !Array.isArray(body.calls)) {
    return { error: "INVALID_INPUT" };
  }
  if (!body.calls.every((call) => isObject(call) && typeof call.name === "string")) {
    return { error: "INVALID_INPUT" };
  }

  // Форму repository и event дальше проверяют createWorkspace и инструменты
  return runTools(body as unknown as ToolsInput);
}

function checkInvestigate(body: Body) {
  const error = stageInputError(body);
  if (error) return { error };

  // Ответы скрипта глубже не проверяем: кривой ответ сам остановит этап (EMPTY_MODEL_REPLY, INVALID_REPORT)
  return runInvestigate(body as unknown as InvestigateInput);
}

function checkPublishIssue(body: Body) {
  // Ключ попадает в HTML-комментарий issue: только безопасные символы, иначе "-->" сломал бы маркер
  if (typeof body.incidentKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.incidentKey)) {
    return { error: "INVALID_INPUT" };
  }
  if (!Array.isArray(body.evidence) || !body.evidence.every((e) => isObject(e) && typeof e.id === "string")) {
    return { error: "INVALID_INPUT" };
  }
  if (!isObject(body.github) || typeof body.github.repository !== "string") {
    return { error: "INVALID_INPUT" };
  }
  if (body.github.apiBase !== undefined && typeof body.github.apiBase !== "string") {
    return { error: "INVALID_INPUT" };
  }

  // report не проверяем здесь: его разбирает validateReport и вернёт INVALID_REPORT
  return publishIssue(body as unknown as PublishIssueInput);
}

// У run поля лежат во вложенном input, снаружи только operation
function checkRun(body: Body) {
  const error = runInputError(body.input);
  if (error) return { error };

  const input = body.input as unknown as RunInput;
  if (input.statePath !== undefined && !isAllowedStatePath(input.statePath)) {
    return { error: "INVALID_INPUT" };
  }
  return runWorkflow(input);
}

/**
 * statePath приходит по сети, а агент пишет по нему файл. Пускаем только *.json внутри var/
 * проекта или во временном каталоге, иначе запрос мог бы перезаписать, например, src/app.ts.
 * CLI это ограничение не касается: там путь задаёт сам владелец машины.
 */
function isAllowedStatePath(statePath: string): boolean {
  if (!statePath.endsWith(".json")) return false;
  const resolved = path.resolve(statePath);
  const roots = [path.resolve("var"), path.resolve(tmpdir())];
  return roots.some((root) => resolved.startsWith(root + path.sep));
}
