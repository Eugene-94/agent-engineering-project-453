import { Agent, MaxTurnsExceededError, Runner, type AgentInputItem, type Model } from "@openai/agents";
import type { Config, PassState, RunState, SdkEvent, StageResult } from "../types.ts";
import { DEFAULT_SYSTEM } from "./prompt.ts";
import { buildTools, toolsHash } from "./tools.ts";
import { createRunState, guard } from "./run-state.ts";
import { countingModel, EmptyModelReplyError } from "./model.ts";
import { validateReport, type Report } from "./report.ts";

export async function investigate(args: {
    event: SdkEvent;
    dir: string;
    incidentKey: string;
    model: Model;
    pass: PassState;
    config: Config;
  }): Promise<StageResult> {

    const runState = createRunState();
    const startCalls = args.pass.modelCalls;

    const limits = { maxToolCalls: args.config.maxToolCalls, outputBytes: args.config.outputBytes };
    const tools = buildTools(args.event, args.dir, runState, limits);

    const agent = new Agent({
        name: 'investigate',
        instructions: args.config.system ?? DEFAULT_SYSTEM,
        model: countingModel(args.model, args.pass, args.config.maxModelCalls, runState),
        tools,
    });

    // Инструмент вне этапа (например, write_file по «просьбе» из текста события) не должен ронять
    // расследование исключением SDK. Модель получает обычный отказ TOOL_DENIED, а вызов проходит
    // через guard: считается в бюджете и попадает в trace. Аргументы SDK в форматер не передаёт
    const denied = (name: string) =>
        guard(runState, limits, name, () => ({ ok: false, error: "TOOL_DENIED" }))(null);
    const runner = new Runner({
        tracingDisabled: true,
        toolNotFoundBehavior: "return_error_to_model",
        toolErrorFormatter: ({ kind, toolName }) => (kind === "tool_not_found" ? denied(toolName) : undefined),
    });
    const task = `Investigate incident ${ args.incidentKey }. Event id: ${ args.event.event_id }, route: ${args.event.tags?.route ?? "unknown"}. Return the final report as JSON.`;

    let input: string | AgentInputItem[] = task;

    const validationErrors: string[] = [];
    let report: Report | null = null;
    let stop = "TURN_BUDGET";

    // Один сигнал на весь этап: abort от guard/countingModel или истёкший таймер.
    // Создаём до цикла, чтобы timeoutMs считался на все попытки вместе
    const timeout = AbortSignal.timeout(args.config.timeoutMs);
    const signal = AbortSignal.any([runState.controller.signal, timeout]);

    try {
        while (true) {
            const turns = args.pass.modelCalls - startCalls;
            const remaining = args.config.maxTurns - turns;
            if (remaining <= 0) break;                      // бюджет ходов кончился → TURN_BUDGET

            const result = await runner.run(agent, input, { maxTurns: remaining, signal });
            const raw = parseReport(String(result.finalOutput));
            const evidenceIds = new Set(runState.evidence.keys());
            const validation = validateReport(
                raw,
                { incidentKey: args.incidentKey, eventId: args.event.event_id, evidenceIds },
            );

            if (validation.ok) {
                report = validation.report;
                stop = "COMPLETE";
                break;
            }

            const history: AgentInputItem[] =  result.history;
            validationErrors.push(validation.code);
            input = [...history, { role: 'user', content: rejectionMessage(validation.code, evidenceIds) }];
        }
    } catch (error) {
        // Этап не падает: возвращаем причину и всё, что успели собрать
        stop = stopReason(error, runState, timeout);
    }

    return {
        stop,
        report,
        validationErrors,
        evidence: [...runState.evidence.values()],
        trace: runState.trace,
        calls: runState.toolCalls,
        turns: args.pass.modelCalls - startCalls,
        inputTokens: null,
        outputTokens: null,
        toolsHash: toolsHash(tools),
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

// Исключение из runner.run → код stop этапа.
// state.stop первым: при TOOL_BUDGET SDK бросает безликий AbortError, причину знает только guard
function stopReason(error: unknown, state: RunState, timeout: AbortSignal): string {
    if (state.stop) return state.stop;
    if (error instanceof MaxTurnsExceededError) return "TURN_BUDGET";
    if (error instanceof EmptyModelReplyError) return "EMPTY_MODEL_REPLY";
    if (timeout.aborted) return "TIME_BUDGET";
    return "MODEL_ERROR";
}
