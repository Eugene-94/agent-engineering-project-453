import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildIncidentKey } from "../src/incident.ts";
import { issueMarker } from "../src/operations/publish-issue.ts";
import { repositoryId, runWorkflow, type Run, type RunInput } from "../src/operations/run-workflow.ts";
import { runTools } from "../src/operations/tools.ts";
import type { ModelReply, SdkEvent } from "../src/types.ts";
import { startFakeGithub, type FakeGithub } from "./helpers/fake-github.ts";

const SEARCH_TS = "export const search = () => [];\n";
const EVENT = {
  event_id: "e1",
  release: "rel-1",
  tags: { route: "/api/search" },
  exception: {
    values: [
      {
        type: "Error",
        value: "Missing required search parameter q",
        stacktrace: { frames: [{ filename: "/app/src/search.ts", function: "searchProducts", lineno: 1, in_app: true }] },
      },
    ],
  },
} as SdkEvent;
const KEY = buildIncidentKey(EVENT);
const REPOSITORY = { files: { "src/search.ts": SEARCH_TS } };

const READ_EVENT: ModelReply = { calls: [{ id: "c1", name: "read_event", arguments: {} }] };
const READ_FILE: ModelReply = { calls: [{ id: "c2", name: "read_file", arguments: { path: "src/search.ts" } }] };

let gh: FakeGithub;
beforeAll(async () => {
  gh = await startFakeGithub();
});
afterAll(() => gh.close());

let workDir: string;
let savedToken: string | undefined;
beforeEach(() => {
  gh.reset();
  workDir = mkdtempSync(path.join(tmpdir(), "wf-"));
  savedToken = process.env.GITHUB_TOKEN;
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = savedToken;
});

// id исходника — из операции tools, как делает автопроверка
async function sourceId(): Promise<string> {
  const res = await runTools(
    { repository: REPOSITORY, event: EVENT, calls: [{ name: "read_file", arguments: { path: "src/search.ts" } }] },
    path.join(workDir, "tools"),
  );
  if ("error" in res) throw new Error(res.error);
  const id = res.results[0]?.ok ? res.results[0].evidence?.[0]?.id : undefined;
  if (!id) throw new Error("no evidence");
  return id;
}

const report = (refs: string[]) => ({
  incidentKey: KEY,
  title: "Поиск не находит параметр q",
  facts: [{ claim: "Сервер не получил q", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт другое имя параметра", refs, check: "Сравнить клиент и сервер" }],
  questions: [],
  action: "Проверить клиент",
});

async function goodReplies(): Promise<ModelReply[]> {
  return [READ_EVENT, READ_FILE, { calls: [], report: report([await sourceId()]) }];
}

const runInput = (replies: ModelReply[], extra: Partial<RunInput> = {}): RunInput => ({
  repository: REPOSITORY,
  event: EVENT,
  model: { provider: "scripted", replies },
  phase: "investigate",
  ...extra,
});
const github = () => ({ repository: "student/incident-lab", apiBase: gh.apiBase });

async function run(input: RunInput): Promise<Run> {
  const result = await runWorkflow(input, path.join(workDir, "work"));
  if ("error" in result) throw new Error(`unexpected error ${result.error}`);
  return result;
}
const workCopies = () => (existsSync(path.join(workDir, "work")) ? readdirSync(path.join(workDir, "work")) : []);

describe("runWorkflow, phase=investigate", () => {
  it("без github → INVESTIGATED, полный результат без publication", async () => {
    const result = await run(runInput(await goodReplies()));

    expect(result.stop).toBe("INVESTIGATED");
    expect(result.mode).toBe("mock");
    expect(result.model).toEqual({ provider: "scripted" });
    expect(result.incidentKey).toBe(KEY);
    expect(result.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.investigation?.stop).toBe("COMPLETE");
    expect(result.investigation?.validationErrors).toEqual([]);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.toolsHash).toBe(result.investigation?.toolsHash);
    expect(result).not.toHaveProperty("publication");
    expect(workCopies()).toEqual([]);
  });

  it("с github → ISSUE_OPENED и publication", async () => {
    const result = await run(runInput(await goodReplies(), { github: github() }));

    expect(result.stop).toBe("ISSUE_OPENED");
    expect(result.publication).toEqual({ issueUrl: "http://github.test/o/n/issues/1", issueNumber: 1 });
    expect(gh.issues).toHaveLength(1);
  });

  it("повторный запуск → тот же issue, второй не создаётся", async () => {
    const replies = await goodReplies();
    const first = await run(runInput(replies, { github: github() }));
    const second = await run(runInput(replies, { github: github() }));

    expect(second.publication).toEqual(first.publication);
    expect(gh.issues).toHaveLength(1);
  });

  it("dryRun → DRY_RUN, в GitHub ни одного запроса, state не пишется", async () => {
    const statePath = path.join(workDir, "state.json");
    const result = await run(runInput(await goodReplies(), { github: github(), dryRun: true, statePath }));

    expect(result.stop).toBe("DRY_RUN");
    expect(gh.requests).toHaveLength(0);
    expect(existsSync(statePath)).toBe(false);
  });

  it("отчёт так и не принят → stop этапа, UNKNOWN_EVIDENCE в investigation, issue нет", async () => {
    const bad = report(["source:src/cart.ts:1-80:000000000000"]);
    const result = await run(
      runInput([READ_EVENT, READ_FILE, { calls: [], report: bad }], { github: github(), config: { maxTurns: 4 } }),
    );

    expect(result.stop).toBe("TURN_BUDGET");
    expect(result.investigation?.validationErrors).toContain("UNKNOWN_EVIDENCE");
    expect(result.investigation?.report).toBeNull();
    expect(gh.requests).toHaveLength(0);
  });

  it("зацикленная модель → TOOL_BUDGET", async () => {
    const result = await run(runInput([READ_EVENT], { config: { maxToolCalls: 2 } }));

    expect(result.stop).toBe("TOOL_BUDGET");
  });

  it("шаблон курса → stop GITHUB_TARGET_DENIED (не error), копия не создаётся", async () => {
    const result = await run(
      runInput(await goodReplies(), { github: { repository: "Hexlet-Components/Incident-Lab", apiBase: gh.apiBase } }),
    );

    expect(result.stop).toBe("GITHUB_TARGET_DENIED");
    expect(result).not.toHaveProperty("investigation");
    expect(workCopies()).toEqual([]);
    expect(gh.requests).toHaveLength(0);
  });

  it("ref не совпал с release → stop SOURCE_REF_MISMATCH", async () => {
    const result = await run(runInput([READ_EVENT], { repository: { ...REPOSITORY, ref: "other" } }));

    expect(result.stop).toBe("SOURCE_REF_MISMATCH");
    expect(result).not.toHaveProperty("investigation");
  });

  it("событие без in_app-кадра → stop NO_IN_APP_FRAME", async () => {
    const event = { ...EVENT, exception: { values: [] } } as SdkEvent;

    expect((await run(runInput([READ_EVENT], { event }))).stop).toBe("NO_IN_APP_FRAME");
  });

  it("phase не investigate → error (repair и ci — следующий шаг)", async () => {
    expect(await runWorkflow(runInput([READ_EVENT], { phase: "repair" }), workDir)).toEqual({
      error: "PHASE_NOT_SUPPORTED",
    });
    const { phase: _, ...withoutPhase } = runInput([READ_EVENT]);
    expect(await runWorkflow(withoutPhase, workDir)).toEqual({ error: "PHASE_NOT_SUPPORTED" });
  });

  it("одинаковый вход → одинаковые хеши, другой конфиг → другой configHash", async () => {
    const replies = await goodReplies();
    const a = await run(runInput(replies));
    const b = await run(runInput(replies));
    const c = await run(runInput(replies, { config: { maxTurns: 10 } }));

    expect(b.inputHash).toBe(a.inputHash);
    expect(b.configHash).toBe(a.configHash);
    expect(c.configHash).not.toBe(a.configHash);
  });
});

describe("runWorkflow: decision=needs_context", () => {
  async function needsContextReplies(extra: object = {}): Promise<ModelReply[]> {
    const needs = {
      ...report([await sourceId()]),
      questions: ["Какой параметр ожидает сервер в проде?"],
      decision: "needs_context",
      ...extra,
    };
    return [READ_EVENT, READ_FILE, { calls: [], report: needs }];
  }

  it("с github → issue создан, но исход явный: NEEDS_CONTEXT", async () => {
    const result = await run(runInput(await needsContextReplies(), { github: github() }));

    expect(result.stop).toBe("NEEDS_CONTEXT");
    expect(result.investigation?.report?.decision).toBe("needs_context");
    expect(result.publication).toEqual({ issueUrl: "http://github.test/o/n/issues/1", issueNumber: 1 });
    expect(gh.issues).toHaveLength(1);
  });

  it("без github → NEEDS_CONTEXT, а не INVESTIGATED", async () => {
    const result = await run(runInput(await needsContextReplies()));

    expect(result.stop).toBe("NEEDS_CONTEXT");
    expect(result).not.toHaveProperty("publication");
  });

  it("dryRun → NEEDS_CONTEXT важнее DRY_RUN, в GitHub ни одного запроса", async () => {
    const result = await run(runInput(await needsContextReplies(), { github: github(), dryRun: true }));

    expect(result.stop).toBe("NEEDS_CONTEXT");
    expect(gh.requests).toHaveLength(0);
  });

  it("decision=repair явно → обычный исход ISSUE_OPENED", async () => {
    const result = await run(runInput(await needsContextReplies({ decision: "repair" }), { github: github() }));

    expect(result.stop).toBe("ISSUE_OPENED");
  });

  it("needs_context не освобождает от проверки: неизвестная ссылка → issue нет", async () => {
    const replies = await needsContextReplies({
      hypotheses: [{ claim: "Дело в .env", refs: ["source:.env:1-80:000000000000"], check: "Прочитать .env" }],
    });
    const result = await run(runInput(replies, { github: github(), config: { maxTurns: 4 } }));

    expect(result.stop).toBe("TURN_BUDGET");
    expect(result.investigation?.validationErrors).toContain("UNKNOWN_EVIDENCE");
    expect(gh.requests).toHaveLength(0);
  });
});

describe("runWorkflow: statePath", () => {
  it("пишет состояние: ключ, релиз, baseSha, publication; без токена", async () => {
    process.env.GITHUB_TOKEN = "secret-token";
    const statePath = path.join(workDir, "nested", "state.json");

    const result = await run(runInput(await goodReplies(), { github: github(), statePath }));
    const raw = readFileSync(statePath, "utf8");
    const state = JSON.parse(raw) as Record<string, unknown>;

    expect(state).toMatchObject({
      incidentKey: KEY,
      release: "rel-1",
      stage: "issue_opened",
      lastStop: "ISSUE_OPENED",
      decision: "repair",
      baseSha: result.baseSha,
      publication: { ...result.publication, repository: "student/incident-lab" },
    });
    expect(state.repository).toMatch(/^files:[0-9a-f]{64}$/);
    expect(raw).not.toContain("secret-token");
    expect(readdirSync(path.dirname(statePath))).toEqual(["state.json"]); // временный файл не остался
  });

  it("повтор с тем же входом читает своё состояние и проходит", async () => {
    const statePath = path.join(workDir, "state.json");
    const replies = await goodReplies();

    await run(runInput(replies, { github: github(), statePath }));
    const second = await run(runInput(replies, { github: github(), statePath }));

    expect(second.stop).toBe("ISSUE_OPENED");
    expect(gh.issues).toHaveLength(1);
  });

  it("публикация из прежнего состояния сохраняется, если в этот раз GitHub не задан", async () => {
    const statePath = path.join(workDir, "state.json");
    const replies = await goodReplies();

    const first = await run(runInput(replies, { github: github(), statePath }));
    await run(runInput(replies, { statePath }));

    expect(JSON.parse(readFileSync(statePath, "utf8")).publication).toEqual({
      ...first.publication,
      repository: "student/incident-lab",
    });
  });

  it.each([
    ["чужой ключ", { incidentKey: "other" }],
    ["другой релиз", { release: "rel-2" }],
    ["другой репозиторий", { repository: "url:https://example.com/x" }],
  ])("%s → STATE_INPUT_MISMATCH, копия не создаётся", async (_name, override) => {
    const statePath = path.join(workDir, "state.json");
    await run(runInput(await goodReplies(), { statePath }));
    const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...state, ...override }));

    const result = await run(runInput([READ_EVENT], { statePath }));

    expect(result.stop).toBe("STATE_INPUT_MISMATCH");
    expect(workCopies()).toEqual([]);
  });

  it("битый файл состояния → STATE_INPUT_MISMATCH", async () => {
    const statePath = path.join(workDir, "state.json");
    writeFileSync(statePath, "{ not json");

    expect((await run(runInput([READ_EVENT], { statePath }))).stop).toBe("STATE_INPUT_MISMATCH");
  });
});

describe("runWorkflow: стадия и ссылки в состоянии (шаг 4)", () => {
  const statePath = () => path.join(workDir, "state.json");
  const readState = () => JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, unknown>;

  it("без github → investigated", async () => {
    await run(runInput(await goodReplies(), { statePath: statePath() }));

    expect(readState()).toMatchObject({ stage: "investigated", lastStop: "INVESTIGATED", decision: "repair" });
    expect(readState()).not.toHaveProperty("publication");
  });

  it("неудачный повтор не откатывает стадию и не теряет ссылку", async () => {
    const first = await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));
    await run(runInput([READ_EVENT], { github: github(), statePath: statePath(), config: { maxToolCalls: 2 } }));

    expect(readState()).toMatchObject({
      stage: "issue_opened",
      lastStop: "TOOL_BUDGET",
      publication: { ...first.publication, repository: "student/incident-lab" },
    });
  });

  it("needs_context → issue_opened и decision в состоянии", async () => {
    const needs = { ...report([await sourceId()]), decision: "needs_context" };
    await run(runInput([READ_EVENT, READ_FILE, { calls: [], report: needs }], { github: github(), statePath: statePath() }));

    expect(readState()).toMatchObject({ stage: "issue_opened", lastStop: "NEEDS_CONTEXT", decision: "needs_context" });
  });

  it("issue опубликован в другом репозитории GitHub → STATE_INPUT_MISMATCH, в GitHub ни одного запроса", async () => {
    await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));
    gh.reset();

    const other = { repository: "someone-else/incident-lab", apiBase: gh.apiBase };
    const result = await run(runInput([READ_EVENT], { github: other, statePath: statePath() }));

    expect(result.stop).toBe("STATE_INPUT_MISMATCH");
    expect(gh.requests).toHaveLength(0);
    expect(workCopies()).toEqual([]);
  });

  it("тот же репозиторий в другом регистре — тот же репозиторий", async () => {
    await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));
    const upper = { repository: "Student/Incident-Lab", apiBase: gh.apiBase };

    expect((await run(runInput(await goodReplies(), { github: upper, statePath: statePath() }))).stop).toBe("ISSUE_OPENED");
    expect(gh.issues).toHaveLength(1);
  });

  it("файл старого формата (stage=investigate, publication без repository) читается и обновляется", async () => {
    await run(runInput(await goodReplies(), { statePath: statePath() }));
    const { lastStop: _l, decision: _d, ...old } = readState();
    writeFileSync(statePath(), JSON.stringify({ ...old, stage: "investigate", publication: { issueUrl: "u", issueNumber: 7 } }));

    const result = await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));

    expect(result.stop).toBe("ISSUE_OPENED");
    expect(readState()).toMatchObject({ stage: "issue_opened", publication: { issueNumber: 1, repository: "student/incident-lab" } });
  });
});

describe("runWorkflow: восстановление ссылки на issue (шаг 4)", () => {
  const statePath = () => path.join(workDir, "state.json");
  const readState = () => JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, unknown>;

  it("ответ потерян после записи (502) → ссылка восстановлена в результате и в состоянии, issue один", async () => {
    gh.faults = 1;
    const result = await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));

    expect(result.stop).toBe("ISSUE_OPENED");
    expect(result.publication).toEqual({ issueUrl: "http://github.test/o/n/issues/1", issueNumber: 1 });
    expect(gh.issues).toHaveLength(1);
    expect(readState()).toMatchObject({ stage: "issue_opened", publication: { issueNumber: 1 } });
  });

  it("процесс упал после записи в GitHub, но до файла состояния → повтор находит issue, новый не создаёт", async () => {
    // Issue с маркером инцидента уже есть, а файла состояния нет
    gh.issues.push({ number: 1, html_url: "http://github.test/o/n/issues/1", title: "t", body: `x\n\n${issueMarker(KEY)}` });

    const result = await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));

    expect(result.publication?.issueNumber).toBe(1);
    expect(gh.posts()).toBe(0);
    expect(readState()).toMatchObject({ stage: "issue_opened", publication: { issueNumber: 1 } });
  });

  it("три запуска подряд (каждый читает только файл и GitHub) → в GitHub одна задача", async () => {
    const replies = await goodReplies();
    for (let i = 0; i < 3; i++) {
      expect((await run(runInput(replies, { github: github(), statePath: statePath() }))).stop).toBe("ISSUE_OPENED");
    }
    expect(gh.issues).toHaveLength(1);
    expect(gh.posts()).toBe(1);
  });

  it("dryRun после настоящего запуска: файл состояния не изменился, в GitHub ни одного запроса", async () => {
    await run(runInput(await goodReplies(), { github: github(), statePath: statePath() }));
    const before = readFileSync(statePath(), "utf8");
    gh.reset();

    const result = await run(runInput(await goodReplies(), { github: github(), statePath: statePath(), dryRun: true }));

    expect(result.stop).toBe("DRY_RUN");
    expect(result.investigation?.report).not.toBeNull(); // отчёт в результате есть
    expect(gh.requests).toHaveLength(0);
    expect(readFileSync(statePath(), "utf8")).toBe(before);
  });
});

describe("repositoryId: без секретов", () => {
  it("логин и пароль из url не попадают в идентичность", () => {
    const id = repositoryId({ url: "https://x-access-token:ghp_SECRET@github.com/me/incident-lab.git" });

    expect(id).toBe("url:https://github.com/me/incident-lab.git");
    expect(id).not.toContain("ghp_SECRET");
  });

  it("обычный url и локальный путь — как есть (старые файлы состояния остаются своими)", () => {
    expect(repositoryId({ url: "https://github.com/me/incident-lab.git" })).toBe("url:https://github.com/me/incident-lab.git");
    expect(repositoryId({ url: "../incident-lab" })).toBe("url:../incident-lab");
  });
});
