import { Agent, MaxTurnsExceededError, Runner, type AgentInputItem, type Model } from "@openai/agents";
import type { Config, Evidence, PassState, RunState, SdkEvent, StageResult } from "../types.ts";
import { buildTools, toolsHash, type RepairOptions, type ToolStage } from "./tools.ts";
import { createRunState, guard } from "./run-state.ts";
import { countingModel, EmptyModelReplyError } from "./model.ts";
import { validateReport, type Report } from "./report.ts";

export type AcceptResult =
    | { ok: true }
    | { ok: false; code: string; message: string; retry: boolean };

/** Всё, чем этапы отличаются друг от друга. Цикл модели, лимиты и проверка отчёта общие. */
export type StageSpec = {
    stage: ToolStage;                 // набор инструментов
    instructions: string;             // системная инструкция
    task: string;                     // первое сообщение модели
    requireSource: boolean;           // SOURCE_EVIDENCE_REQUIRED (только расследование)
    priorEvidence?: Evidence[];       // свидетельства прошлых этапов: на них можно ссылаться в отчёте
    repair?: RepairOptions;           // что нужно write_file и run_checks
    event: SdkEvent;
    dir: string;
    incidentKey: string;
    model: Model;
    pass: PassState;
    config: Config;
    accept?: (signal: AbortSignal) => Promise<AcceptResult>
};

/**
 * Один этап: агент SDK с инструментами этапа, повтор при отклонённом отчёте, бюджеты.
 * Этап не бросает исключений: любая остановка — это stop в результате вместе со всем собранным.
 */
export async function runStage(spec: StageSpec): Promise<StageResult> {
    const runState = createRunState();
    const startCalls = spec.pass.modelCalls;

    const limits = { maxToolCalls: spec.config.maxToolCalls, outputBytes: spec.config.outputBytes };
    const tools = buildTools(spec.event, spec.dir, runState, limits, spec.stage, spec.repair);

    const agent = new Agent({
        name: spec.stage,
        instructions: spec.instructions,
        model: countingModel(spec.model, spec.pass, spec.config.maxModelCalls, runState),
        tools,
    });

    // Инструмент вне этапа (например, write_file по «просьбе» из текста события) не должен ронять
    // этап исключением SDK. Модель получает обычный отказ TOOL_DENIED, а вызов проходит
    // через guard: считается в бюджете и попадает в trace. Аргументы SDK в форматер не передаёт
    const denied = (name: string) =>
        guard(runState, limits, name, () => ({ ok: false, error: "TOOL_DENIED" }))(null);
    const runner = new Runner({
        tracingDisabled: true,
        toolNotFoundBehavior: "return_error_to_model",
        toolErrorFormatter: ({ kind, toolName }) => (kind === "tool_not_found" ? denied(toolName) : undefined),
    });

    // Один таймер на весь этап: timeoutMs считается на все попытки вместе.
    // Истёк — гасим и controller: его сигнал получает run_checks, и make test вместе
    // с поднятым тестом сервером умирает сразу, а не через свой собственный таймаут.
    // Так время инструмента укладывается в лимит этапа (контракт, «Config»)
    const timeout = AbortSignal.timeout(spec.config.timeoutMs);
    const stopTools = () => runState.controller.abort();
    timeout.addEventListener("abort", stopTools, { once: true });
    const signal = AbortSignal.any([runState.controller.signal, timeout]);

    // Ссылаться можно на свидетельства прошлых этапов и этого. В результат этапа идут только
    // свидетельства этого этапа (контракт: «все свидетельства, которые вернули вызовы этапа»)
    const prior = new Map((spec.priorEvidence ?? []).map((e) => [e.id, e]));
    const knownIds = () => new Set([...prior.keys(), ...runState.evidence.keys()]);

    let input: string | AgentInputItem[] = spec.task;
    const validationErrors: string[] = [];
    const candidateErrors: string[] = [];
    let report: Report | null = null;
    let stop = "TURN_BUDGET";

    try {
        while (true) {
            const turns = spec.pass.modelCalls - startCalls;
            const remaining = spec.config.maxTurns - turns;
            if (remaining <= 0) break;                      // бюджет ходов кончился → TURN_BUDGET

            const result = await runner.run(agent, input, { maxTurns: remaining, signal });
            const evidenceIds = knownIds();
            const validation = validateReport(parseReport(String(result.finalOutput)), {
                incidentKey: spec.incidentKey,
                eventId: spec.event.event_id,
                evidenceIds,
                requireSource: spec.requireSource,
            });

            const history: AgentInputItem[] = result.history;
            if (!validation.ok) {
                validationErrors.push(validation.code);
                input = [...history, { role: "user", content: rejectionMessage(validation.code, evidenceIds) }];
                continue;
            } else {
                const verdict = await runAccept(spec.accept, signal);
                if (verdict.ok) {
                    report = validation.report;
                    stop = "COMPLETE";
                    break;
                } else {
                    signal.throwIfAborted();
                    candidateErrors.push(verdict.code);
                    if (!verdict.retry) {
                        stop = verdict.code;
                        break;
                    }
                    input = [...history, { role: "user", content: candidateMessage(verdict.code, verdict.message) }];
                }
            }
        }
    } catch (error) {
        stop = stopReason(error, runState, timeout);
    } finally {
        timeout.removeEventListener("abort", stopTools);
    }

    return {
        stop,
        report,
        validationErrors,
        evidence: [...runState.evidence.values()],
        trace: runState.trace,
        calls: runState.toolCalls,
        turns: spec.pass.modelCalls - startCalls,
        inputTokens: null,
        outputTokens: null,
        toolsHash: toolsHash(tools),
        candidateErrors,
    };
}

// Текст ответа модели → объект для validateReport.
// Не разобралось → undefined, и validateReport вернёт INVALID_REPORT.
function parseReport(text: string): unknown {
    // Живая модель иногда оборачивает JSON в ```json ... ```
    const cleaned = text.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
    try {
        return JSON.parse(cleaned);
    } catch {
        return undefined;
    }
}

function rejectionMessage(code: string, evidenceIds: Set<string>): string {
    return [
      `Report rejected: ${code}.`,
      `Available evidence ids: ${[...evidenceIds].join(", ") || "none"}.`,
      "Return a corrected report as JSON only.",
    ].join("\n");
}

function candidateMessage(code: string, message: string): string {
    return [
      `Changes were not accepted: ${code}.`,
      `${ message }`,
      'Fix the files with write_file, then return the final report as JSON only.'
    ].join("\n");
}

async function runAccept(accept: StageSpec["accept"], signal: AbortSignal): Promise<AcceptResult> {
    if (!accept) return { ok: true };
    try {
        return await accept(signal);
    } catch (error) {
        return { ok: false, code: "CHECK_ERROR", message: String(error), retry: false };
    }
}

// Исключение из runner.run → код stop этапа.
// state.stop первым: при TOOL_BUDGET SDK бросает безликий AbortError, причину знает только guard
function stopReason(error: unknown, state: RunState, timeout: AbortSignal): string {
    if (state.stop) return state.stop;
    if (error instanceof MaxTurnsExceededError) return "TURN_BUDGET";
    if (error instanceof EmptyModelReplyError) return "EMPTY_MODEL_REPLY";
    if (timeout.aborted) return "TIME_BUDGET";
    return "MODEL_ERROR";
}
