import { rmSync } from "node:fs";
import { investigate } from "../agent/investigate.ts";
import { modelFactory } from "../agent/model.ts";
import { configFrom } from "../agent/run-state.ts";
import { buildIncidentKey } from "../incident.ts";
import type { Config, ModelSpec, PassState, Repository, SdkEvent, StageResult } from "../types.ts";
import { createWorkspace, DEFAULT_WORK_DIR } from "../workspace.ts";

export type InvestigateInput = {
  repository: Repository;
  event: SdkEvent;
  model: ModelSpec;
  config?: Partial<Config>;
};
export type InvestigateResult = (StageResult & { mode: "mock" | "live" }) | { error: string };

/**
 * Операция /check investigate: один этап расследования на выбранном событии.
 * Всё дешёвое (ключ, модель, конфиг) — до клонирования: отказ не должен стоить git clone.
 */
export async function runInvestigate(
  input: InvestigateInput,
  workDir: string = DEFAULT_WORK_DIR,
): Promise<InvestigateResult> {
  let incidentKey: string;
  try {
    incidentKey = buildIncidentKey(input.event);
  } catch {
    return { error: "NO_IN_APP_FRAME" };
  }

  // Новый на каждый запрос и один на всех: ScriptedModel двигает counter, countingModel — modelCalls
  const pass: PassState = { counter: 0, modelCalls: 0 };
  const mode = input.model.provider === "scripted" ? "mock" : "live";
  let model;
  try {
    model = await modelFactory(input.model, pass);
  } catch {
    // Обычно нет MODEL_API_KEY. Текст ошибки не отдаём: в нём могут быть детали окружения
    return { error: "MODEL_UNAVAILABLE" };
  }

  const config = configFrom(input.config);

  const ws = await createWorkspace(input.repository, input.event, workDir);
  if (!ws.ok) {
    return { error: "stop" in ws ? ws.stop : ws.error };
  }

  try {
    const stage = await investigate({ event: input.event, dir: ws.dir, incidentKey, model, pass, config });
    return { mode, ...stage };
  } finally {
    rmSync(ws.dir, { recursive: true, force: true });
  }
}
