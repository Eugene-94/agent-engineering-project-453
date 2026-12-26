import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { investigate } from "../agent/investigate.ts";
import { repair } from "../agent/repair.ts";
import { checkCandidate, type CandidateResult } from "../app/candidate.ts";
import { patchOf } from "../app/commit.ts";
import { type Regression } from "../app/regression.ts";
import { installDependencies } from "../app/setup.ts";
import { runChecks } from "../app/checks.ts";
import { verifyApp } from "../app/verify.ts";
import { modelFactory } from "../agent/model.ts";
import { configFrom } from "../agent/run-state.ts";
import { isAllowedTarget, type GithubTarget } from "../github.ts";
import { buildIncidentKey } from "../incident.ts";
import type { PassState, Repository, StageResult } from "../types.ts";
import { changedFiles, createWorkspace, DEFAULT_WORK_DIR } from "../workspace.ts";
import type { InvestigateInput } from "./investigate.ts";
import { waitForCi, type CiStatus } from "./ci-status.ts";
import { commitMessage, prBody, prBranch, prTitle } from "./pr-body.ts";
import { publishIssue } from "./publish-issue.ts";
import { publishPr } from "./publish-pr.ts";
import type { AcceptResult } from "../agent/stage.ts";
import type { Verification } from "../app/verify.ts";

export type Phase = "investigate" | "repair" | "ci";

export type RunInput = InvestigateInput & {
  github?: GithubTarget;
  dryRun?: boolean;
  phase?: Phase;
  statePath?: string;
};

/**
 * Что опубликовано в GitHub. Поля PR появляются после публикации проверенного дерева,
 * ciStatus и ciUrl — после опроса CI (contracts: «Результат запуска», «Опубликованный коммит»).
 */
export type Publication = {
  issueUrl: string;
  issueNumber: number;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  commitSha?: string;      // опубликованный коммит: CI спрашиваем у него
  treeSha?: string;        // его дерево, равное проверенному
  localCommitSha?: string; // проверенный локальный коммит
  ciStatus?: CiStatus;
  ciUrl?: string;
};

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
  baseline?: Verification;
  baselineChecks?: { passed: boolean; output: string };
  regression?: Regression;
  publication?: Publication;
  durationMs: number;
  configHash: string;
  inputHash: string;
  toolsHash?: string;
  checks?: CandidateResult["checks"];
  verification?: Verification;
  localCommitSha?: string; // проверенный локальный коммит, равен verification.release
  treeSha?: string;        // его дерево
  commitSha?: string;      // опубликованный коммит, равен publication.commitSha
  patch?: string;          // git diff базы и проверенного коммита
};

/**
 * Стадия — достигнутая веха инцидента, а не название фазы. Порядок важен:
 * повторный запуск не откатывает стадию назад (неудачное повторное расследование
 * не отменяет уже открытый issue). Результат CI — не стадия: он лежит в publication.ciStatus
 * и может смениться при следующем phase=ci.
 */
export const STAGES = ["started", "investigated", "issue_opened", "regression_reproduced", "verified", "pr_opened"] as const;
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
 * phase=repair: копия → зависимости → расследование → issue → исправление с проверками
 * кандидата → локальный коммит → ветка, PR и CI опубликованного коммита.
 * phase=ci: без модели и без копии — CI коммита, сохранённого в statePath.
 * Отказы по ходу прохода (цель GitHub, ревизия, бюджеты) — это stop в обычном результате,
 * а { error } — только для входа, который нельзя выполнить вообще.
 */
export async function runWorkflow(input: RunInput, workDir: string = DEFAULT_WORK_DIR): Promise<Run | { error: string }> {
  const start = Date.now();
  const phase = input.phase ?? "repair";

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

  // phase=ci: модель, рабочая копия и зависимости не нужны, поэтому до modelFactory
  if (phase === "ci") {
    const published = previous?.publication;
    if (!input.statePath || !previous || !published?.commitSha || !published.prUrl) {
      return finish({ stop: "STATE_PR_REQUIRED", incidentKey });
    }
    const github: GithubTarget = input.github ?? { repository: published.repository };
    const ci = await waitForCi(github, published.commitSha, published.prUrl);
    const publication = { ...published, ciStatus: ci.ciStatus, ciUrl: ci.ciUrl };
    const stop = CI_STOP[ci.ciStatus];
    if (!input.dryRun) {
      writeState(input.statePath, { ...previous, lastStop: stop, updatedAt: new Date().toISOString(), publication });
    }
    const { repository: _, ...forRun } = publication;
    return finish({
      stop,
      incidentKey,
      baseSha: previous.baseSha,
      ...(published.localCommitSha ? { localCommitSha: published.localCommitSha } : {}),
      treeSha: published.treeSha ?? "",
      commitSha: published.commitSha,
      publication: forRun,
    });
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
    // Новые поля поверх прежних: неудачный повтор не теряет ссылку на уже открытый PR
    const sameTarget = input.github && previous?.publication?.repository?.toLowerCase() === input.github.repository.toLowerCase(); // у файлов старого формата repository нет
    const kept =
      publication && input.github
        ? { ...(sameTarget ? previous?.publication : {}), ...publication, repository: input.github.repository }
        : previous?.publication;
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
    const route = input.event.tags?.route ?? "";
    let baselineFields: Pick<Run, "baseline" | "baselineChecks"> = {};
    if (phase === "repair") {
      const setup = await installDependencies(ws.dir);
      if (!setup.ok) {
        save(setup.stop, "started", null);
        return finish({ stop: setup.stop, incidentKey, baseSha: ws.baseSha, detail: setup.detail });
      }

      // Воспроизведение до модели (шаг 2 контракта): исходный сценарий на чистой базе должен
      // падать, контрольные — проходить, а исходные тесты и линтер — быть зелёными.
      // Иначе исправлять нечего (ALREADY_FIXED) или результат проверок кандидата ничего не скажет
      const baseline = await verifyApp(ws.dir, route, { release: ws.baseSha });
      if ("stop" in baseline) {
        save(baseline.stop, "started", null);
        return finish({ stop: baseline.stop, incidentKey, baseSha: ws.baseSha, ...(baseline.detail ? { detail: baseline.detail } : {}) });
      }
      baselineFields = { baseline };
      if (baseline.targetPassed) {
        save("ALREADY_FIXED", "started", null);
        return finish({ stop: "ALREADY_FIXED", incidentKey, baseSha: ws.baseSha, ...baselineFields });
      }
      const baseChecks = await runChecks(ws.dir, { outputBytes: config.outputBytes });
      if (!baseChecks.ok) {
        save(baseChecks.stop, "started", null);
        return finish({ stop: baseChecks.stop, incidentKey, baseSha: ws.baseSha, detail: baseChecks.detail, ...baselineFields });
      }
      baselineFields = { baseline, baselineChecks: { passed: baseChecks.passed, output: baseChecks.output } };
      if (!baseChecks.passed) {
        save("BASE_CHECKS_FAILED", "started", null);
        return finish({ stop: "BASE_CHECKS_FAILED", incidentKey, baseSha: ws.baseSha, ...baselineFields });
      }
    }

    const investigation = await investigate({ event: input.event, dir: ws.dir, incidentKey, model, pass, config });
    const common = { incidentKey, baseSha: ws.baseSha, investigation, toolsHash: investigation.toolsHash, ...baselineFields };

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

    let candidate: CandidateResult | undefined;
    const accept = async (signal: AbortSignal): Promise<AcceptResult> => {
      const result = await checkCandidate(ws.dir, ws.baseSha, route, {
        outputBytes: config.outputBytes,
        signal,
        commitMessage: commitMessage(incidentKey, route),
      });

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

    const verified = repaired.report !== null;
    const candidateFields = {
      ...(candidate?.regression ? { regression: candidate.regression } : {}),
      ...(candidate?.checks ? { checks: candidate.checks } : {}),
      ...(candidate?.verification ? { verification: candidate.verification } : {}),
      ...(candidate?.localCommitSha ? { localCommitSha: candidate.localCommitSha } : {}),
      ...(candidate?.treeSha ? { treeSha: candidate.treeSha } : {}),
      ...(verified && candidate?.localCommitSha ? { patch: await patchOf(ws.dir, ws.baseSha, candidate.localCommitSha) } : {}),
    };

    if (!verified) {
      const failedStop = repaired.candidateErrors.at(-1) ?? repaired.stop;
      const stage: Stage = candidate?.regression?.failedOnBase ? "regression_reproduced" : investigated;
      save(failedStop, stage, investigation.report, publication);
      return finish({ stop: failedStop, ...repairFields, ...candidateFields, ...withPublication });
    }

    // Публикация только проверенного: без GitHub или при dryRun проход заканчивается локально
    if (input.dryRun || !input.github || !publication || !candidate?.ok) {
      const localStop = input.dryRun ? "DRY_RUN" : "VERIFIED_LOCAL";
      save(localStop, "verified", investigation.report, publication);
      return finish({ stop: localStop, ...repairFields, ...candidateFields, ...withPublication });
    }

    // --- публикация: ветка, PR, CI ---
    const { localCommitSha, treeSha, regression, checks, verification } = candidate;
    if (!localCommitSha || !treeSha || !regression || !checks || !verification || !repaired.report) {
      throw new Error("verified candidate without commit or check results");
    }
    const branch = prBranch(incidentKey);
    const pr = await publishPr({
      github: input.github,
      dir: ws.dir,
      baseSha: ws.baseSha,
      localCommitSha,
      treeSha,
      branch,
      title: prTitle(incidentKey, route),
      message: commitMessage(incidentKey, route),
      body: prBody({
        incidentKey,
        route,
        issueNumber: publication.issueNumber,
        baseSha: ws.baseSha,
        treeSha,
        localCommitSha,
        branch,
        investigation: investigation.report,
        repair: repaired.report,
        changedFiles: Object.keys(changed),
        regression,
        checksOutput: checks.output,
        verification,
      }),
    });
    if (!pr.ok) {
      save(pr.error, "verified", investigation.report, publication);
      return finish({ stop: pr.error, ...repairFields, ...candidateFields, ...withPublication });
    }

    const ci = await waitForCi(input.github, pr.pr.commitSha, pr.pr.prUrl);
    const fullPublication: Publication = { ...publication, ...pr.pr, localCommitSha, ciStatus: ci.ciStatus, ciUrl: ci.ciUrl };
    const ciStop = CI_STOP[ci.ciStatus];
    save(ciStop, "pr_opened", investigation.report, fullPublication);
    return finish({
      stop: ciStop,
      ...repairFields,
      ...candidateFields,
      commitSha: pr.pr.commitSha,
      publication: fullPublication,
    });
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}

/** Итог CI → stop прохода (contracts: «Результат запуска»). */
const CI_STOP: Record<CiStatus, string> = { success: "PR_OPENED", failure: "CI_FAILED", pending: "CI_PENDING" };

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
