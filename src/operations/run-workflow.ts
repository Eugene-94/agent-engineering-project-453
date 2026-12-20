import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { investigate } from "../agent/investigate.ts";
import { repair } from "../agent/repair.ts";
import { checkCandidate, type CandidateResult } from "../app/candidate.ts";
import { type Regression } from "../app/regression.ts";
import { installDependencies } from "../app/setup.ts";
import { modelFactory } from "../agent/model.ts";
import { configFrom } from "../agent/run-state.ts";
import { isAllowedTarget, type GithubTarget } from "../github.ts";
import { buildIncidentKey } from "../incident.ts";
import type { PassState, Repository, StageResult } from "../types.ts";
import { changedFiles, createWorkspace, DEFAULT_WORK_DIR } from "../workspace.ts";
import type { InvestigateInput } from "./investigate.ts";
import { publishIssue } from "./publish-issue.ts";
import type { AcceptResult } from "../agent/stage.ts";
import type { Verification } from "../app/verify.ts";

export type Phase = "investigate" | "repair" | "ci";

export type RunInput = InvestigateInput & {
  github?: GithubTarget;
  dryRun?: boolean;
  phase?: Phase;
  statePath?: string;
};

export type Publication = { issueUrl: string; issueNumber: number };

/** Результат запуска. Поля, до которых проход не дошёл, отсутствуют (contracts: «Результат запуска»). */
export type Run = {
  mode: "mock" | "live";
  model: { provider: string; id?: string };
  stop: string;
  incidentKey?: string;
  baseSha?: string;
  detail?: string; // причина APPLICATION_SETUP_FAILED (хвост вывода pnpm)
  investigation?: StageResult;
  repair?: StageResult;
  changedFiles?: Record<string, string>;
  regression?: Regression;
  publication?: Publication;
  durationMs: number;
  configHash: string;
  inputHash: string;
  toolsHash?: string;
  checks?: CandidateResult["checks"];
  verification?: Verification;
};

/**
 * Стадия — достигнутая веха инцидента, а не название фазы. Порядок важен:
 * повторный запуск не откатывает стадию назад (неудачное повторное расследование
 * не отменяет уже открытый issue). Следующие этапы добавят сюда свои вехи (PR, CI).
 */
export const STAGES = ["started", "investigated", "issue_opened", "regression_reproduced", "verified"] as const;
const NOT_FIXABLE = ["APPLICATION_SETUP_FAILED", "UNSUPPORTED_ROUTE"];

export type Stage = (typeof STAGES)[number];

/** Ссылка на issue и куда он опубликован (OWNER/NAME): чужую ссылку не переносим. */
export type StatePublication = Publication & { repository: string };

/** Файл statePath. Ключей доступа здесь нет и быть не может: таких полей нет в типе. */
export type WorkflowState = {
  repository: string;
  incidentKey: string;
  release: string;
  stage: Stage;
  lastStop: string; // исход последнего запуска, в том числе неудачного
  decision?: "repair" | "needs_context"; // из последнего принятого отчёта
  baseSha: string;
  updatedAt: string;
  publication?: StatePublication;
};

/**
 * Workflow.
 * phase=investigate: копия приложения → расследование → issue → состояние.
 * phase=repair: копия → зависимости → расследование → issue → исправление → новый тест
 * на исходной версии.
 * Отказы по ходу прохода (цель GitHub, ревизия, бюджеты) — это stop в обычном результате,
 * а { error } — только для входа, который нельзя выполнить вообще.
 */
export async function runWorkflow(input: RunInput, workDir: string = DEFAULT_WORK_DIR): Promise<Run | { error: string }> {
  const start = Date.now();
  const phase = input.phase ?? "repair";
  if (phase !== "investigate" && phase !== "repair") {
    // ci — шаг публикации PR
    return { error: "PHASE_NOT_SUPPORTED" };
  }

  const config = configFrom(input.config);
  const base = {
    mode: input.model.provider === "scripted" ? ("mock" as const) : ("live" as const),
    model: modelInfo(input),
    configHash: sha256(JSON.stringify(config)),
    inputHash: sha256(JSON.stringify(input)),
  };
  const finish = (fields: Omit<Run, keyof typeof base | "durationMs">): Run => ({
    ...base,
    ...fields,
    durationMs: Date.now() - start,
  });

  // --- всё дешёвое — до клонирования ---
  if (input.github && !isAllowedTarget(input.github.repository)) {
    return finish({ stop: "GITHUB_TARGET_DENIED" });
  }

  let incidentKey: string;
  try {
    incidentKey = buildIncidentKey(input.event);
  } catch {
    return finish({ stop: "NO_IN_APP_FRAME" });
  }

  const identity = { repository: repositoryId(input.repository), incidentKey, release: input.event.release ?? "" };
  let previous: WorkflowState | null = null;
  if (input.statePath) {
    const loaded = readState(input.statePath);
    if (loaded === "MISMATCH" || (loaded && !sameIdentity(loaded, identity))) {
      return finish({ stop: "STATE_INPUT_MISMATCH", incidentKey });
    }
    // Issue уже опубликован в другом репозитории GitHub — это состояние не наше
    const publishedTo = loaded?.publication?.repository;
    if (publishedTo && input.github && publishedTo.toLowerCase() !== input.github.repository.toLowerCase()) {
      return finish({ stop: "STATE_INPUT_MISMATCH", incidentKey });
    }
    previous = loaded;
  }

  const pass: PassState = { counter: 0, modelCalls: 0 };
  let model;
  try {
    model = await modelFactory(input.model, pass);
  } catch {
    return { error: "MODEL_UNAVAILABLE" };
  }

  // --- рабочая копия и расследование ---
  const ws = await createWorkspace(input.repository, input.event, workDir);
  if (!ws.ok) {
    if ("stop" in ws) return finish({ stop: ws.stop, incidentKey });
    return { error: ws.error };
  }

  // Состояние после прохода. При dryRun состояние публикации не создаётся и не заменяется
  const save = (stop: string, reached: Stage, report: StageResult["report"], publication?: Publication) => {
    if (!input.statePath || input.dryRun) return;
    const kept =
      publication && input.github ? { ...publication, repository: input.github.repository } : previous?.publication;
    const decision = report ? (report.decision ?? "repair") : previous?.decision;
    writeState(input.statePath, {
      ...identity,
      stage: laterStage(previous?.stage, reached),
      lastStop: stop,
      ...(decision ? { decision } : {}),
      baseSha: ws.baseSha,
      updatedAt: new Date().toISOString(),
      ...(kept ? { publication: kept } : {}),
    });
  };

  try {
    // Зависимости — до модели: без них новый тест не запустить, и тратить на расследование
    // обращения к модели незачем. Расследованию они не нужны, поэтому только для repair
    if (phase === "repair") {
      const setup = await installDependencies(ws.dir);
      if (!setup.ok) {
        save(setup.stop, "started", null);
        return finish({ stop: setup.stop, incidentKey, baseSha: ws.baseSha, detail: setup.detail });
      }
    }

    const investigation = await investigate({ event: input.event, dir: ws.dir, incidentKey, model, pass, config });
    const common = { incidentKey, baseSha: ws.baseSha, investigation, toolsHash: investigation.toolsHash };

    let stop: string;
    let publication: Publication | undefined;
    let published = false; // issue создан, либо публиковать было не нужно (dryRun, нет github)

    // needs_context — явный исход: агент не понял причину, и дальше (к исправлению) проход не идёт.
    // Issue всё равно публикуется: вопросы из отчёта — то, на что должен ответить человек.
    // Ошибка публикации (GITHUB_ERROR) важнее: issue, на который рассчитывали, не создан
    const needsContext = investigation.report?.decision === "needs_context";
    const outcome = (normal: string) => (needsContext ? "NEEDS_CONTEXT" : normal);

    if (investigation.report === null) {
      stop = investigation.stop; // отчёт не принят: TURN_BUDGET, TOOL_BUDGET, EMPTY_MODEL_REPLY…
    } else if (input.dryRun) {
      stop = outcome("DRY_RUN");
      published = true;
    } else if (!input.github) {
      stop = outcome("INVESTIGATED");
      published = true;
    } else {
      const result = await publishIssue({
        report: investigation.report,
        evidence: investigation.evidence,
        incidentKey,
        github: input.github,
      });
      if ("error" in result) {
        stop = result.error;
      } else {
        stop = outcome("ISSUE_OPENED");
        publication = result;
        published = true;
      }
    }

    const investigated: Stage = publication ? "issue_opened" : investigation.report ? "investigated" : "started";
    const withPublication = publication ? { publication } : {};

    // Дальше только repair с принятым отчётом decision=repair и без сбоя публикации
    if (phase !== "repair" || investigation.report === null || needsContext || !published) {
      save(stop, investigated, investigation.report, publication);
      return finish({ stop, ...common, ...withPublication });
    }

    const route = input.event.tags?.route ?? "";
    let candidate: CandidateResult | undefined;
    const accept = async (signal: AbortSignal): Promise<AcceptResult> => {
      const result = await checkCandidate(ws.dir, ws.baseSha, route, { outputBytes: config.outputBytes, signal });

      // Прерванную проверку не запоминаем: её результат неполный
      if (result.ok || !signal.aborted) candidate = result;

      if (result.ok) return { ok: true };

      const code = result.stop ?? "CHECK_ERROR";
      return {
        ok: false,
        code,
        message: result.feedback ?? "",
        retry: !NOT_FIXABLE.includes(code),
      };
    };

    // --- исправление ---
    const repaired = await repair({
      event: input.event,
      dir: ws.dir,
      incidentKey,
      model,
      pass,
      config,
      baseSha: ws.baseSha,
      investigation: { report: investigation.report, evidence: investigation.evidence },
      accept,
    });
    const changed = await changedFiles(ws.dir, ws.baseSha);
    // Набор исправления включает все инструменты расследования с теми же описаниями,
    // поэтому его хеш описывает всё, что модель видела за проход
    const repairFields = { ...common, toolsHash: repaired.toolsHash, repair: repaired, changedFiles: changed };

    const repairStop = repaired.report !== null
    ? (input.dryRun ? "DRY_RUN" : "VERIFIED_LOCAL")
    : (repaired.candidateErrors.at(-1) ?? repaired.stop);

    const stage = repaired.report ? "verified" : candidate?.regression?.failedOnBase ? "regression_reproduced" : investigated;
    save(repairStop, stage, investigation.report, publication);
    return finish({
      stop: repairStop,
      ...repairFields,
      ...(candidate?.regression ? { regression: candidate.regression } : {}),
      ...(candidate?.checks ? { checks: candidate.checks } : {}),
      ...(candidate?.verification ? { verification: candidate.verification } : {}),
      ...withPublication
    });
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}

// ---------- состояние ----------

/** null — файла нет; "MISMATCH" — файл есть, но это не наше состояние (битый JSON, чужой формат). */
function readState(statePath: string): WorkflowState | null | "MISMATCH" {
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return "MISMATCH";
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WorkflowState>;
    if (typeof parsed.repository !== "string" || typeof parsed.incidentKey !== "string" || typeof parsed.release !== "string") {
      return "MISMATCH";
    }
    return parsed as WorkflowState;
  } catch {
    return "MISMATCH";
  }
}

/** Через временный файл и rename: файл всегда либо старый целиком, либо новый целиком. */
function writeState(statePath: string, state: WorkflowState): void {
  mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, statePath);
}

function sameIdentity(state: WorkflowState, id: Pick<WorkflowState, "repository" | "incidentKey" | "release">): boolean {
  return state.repository === id.repository && state.incidentKey === id.incidentKey && state.release === id.release;
}

/** Стадия не откатывается. Неизвестная (старый формат файла, "investigate") считается началом. */
function laterStage(previous: string | undefined, reached: Stage): Stage {
  const prev = STAGES.indexOf(previous as Stage);
  return prev > STAGES.indexOf(reached) ? STAGES[prev]! : reached;
}

// url — без логина и пароля (https://TOKEN@github.com/… не должен попасть в файл);
// files — хеш содержимого, иначе один и тот же комплект не узнать
export function repositoryId(repository: Repository): string {
  if (repository.url) return `url:${withoutCredentials(repository.url)}`;
  const files = Object.entries(repository.files ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return `files:${sha256(JSON.stringify(files))}`;
}

// Локальный путь ("../incident-lab") — не URL, остаётся как есть
function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

// ---------- мелочи ----------

function modelInfo(input: RunInput): Run["model"] {
  return input.model.id ? { provider: input.model.provider, id: input.model.id } : { provider: input.model.provider };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
