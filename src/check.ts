import { ingest, type IngestFilters } from "./operations/ingest.ts";
import { runInvestigate, type InvestigateInput } from "./operations/investigate.ts";
import { publishIssue, type PublishIssueInput } from "./operations/publish-issue.ts";
import { runTools, type ToolsInput } from "./operations/tools.ts";

type Body = Record<string, unknown>;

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
  if (!isObject(body.repository) || !isObject(body.event) || !isObject(body.model)) {
    return { error: "INVALID_INPUT" };
  }
  // Неизвестный provider не пропускаем: агент без модели SDK запустил бы на своей модели по умолчанию
  const { provider, replies } = body.model;
  if (provider !== "scripted" && provider !== "openai") {
    return { error: "INVALID_INPUT" };
  }
  if (provider === "scripted" && !Array.isArray(replies)) {
    return { error: "INVALID_INPUT" };
  }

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

function isObject(value: unknown): value is Body {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
