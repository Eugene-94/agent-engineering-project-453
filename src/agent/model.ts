import { OpenAIProvider, Usage, type Model, type ModelRequest, type ModelResponse, type StreamEvent } from "@openai/agents"
import type { ModelReply, ModelSpec, PassState, RunState } from "../types.ts"

export const createLiveModel = (spec: ModelSpec): Promise<Model> => {
    const apiKey = process.env.MODEL_API_KEY;

    if (!apiKey) {
        throw new Error('empty model api key');
    }
    return new OpenAIProvider({
        apiKey,
        baseURL: spec.baseUrl ?? "https://api.deepseek.com",
        useResponses: false,
    })
        .getModel(spec.id ?? "deepseek-chat");
}

export class EmptyModelReplyError extends Error {}

export class ScriptedModel implements Model {

    private readonly replies: ModelReply[];
    private readonly pass: PassState;

    constructor(replies: ModelReply[], pass: PassState) {
        this.replies = replies;
        this.pass = pass;
    }

    public async getResponse(): Promise<ModelResponse> {
        const counter = this.pass.counter;
        const reply = this.replies[Math.min(counter, this.replies.length - 1)];

        if (!reply) {
            throw new Error('there are no replies');
        }

        this.pass.counter++;

        const usage = new Usage({
            input_tokens: reply.inputTokens ?? 0,
            output_tokens: reply.outputTokens ?? 0,
        });

        if (reply.calls.length > 0) {
            return {
                usage,
                output: reply.calls.map(call =>({
                    type: 'function_call',
                    // SDK не выполняет повторно вызов с уже виденным callId, а скрипт повторяет
                    // последний ответ с теми же id. Номер ответа делает id уникальным.
                    callId: `${call.id}#${counter}`,
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                    status: "completed",
                })),
            };
        }

        if (reply.report !== undefined) {
            return {
                usage,
                output: [{
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: JSON.stringify(reply.report) }],
                }],
            };
        }

        throw new EmptyModelReplyError("EMPTY_MODEL_REPLY");
    };

    public getStreamedResponse(): AsyncIterable<StreamEvent> {
        throw new Error("STREAMING_NOT_USED");
    }
}

export class ModelBudgetError extends Error {}

/**
 * Счётчик обращений к модели на весь проход (контракт: 40 по умолчанию).
 * Оборачивает любую модель, live или scripted. Сверх лимита inner не вызывается,
 * этап останавливается с MODEL_BUDGET.
 */
export function countingModel(inner: Model, pass: PassState, maxModelCalls: number, state: RunState): Model {
    return {
        async getResponse(request: ModelRequest): Promise<ModelResponse> {
            if (pass.modelCalls >= maxModelCalls) {
                state.stop = "MODEL_BUDGET";
                state.controller.abort();
                throw new ModelBudgetError("MODEL_BUDGET");
            }

            pass.modelCalls++;

            return inner.getResponse(request);
        },

        getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
            return inner.getStreamedResponse(request);
        },
    };
}

// Модель по спецификации из запроса. provider проверен в check.ts, поэтому вариантов два.
// pass — тот же объект, что уйдёт в investigate: ScriptedModel двигает в нём counter
export async function modelFactory(spec: ModelSpec, pass: PassState): Promise<Model> {
    if (spec.provider === "scripted") return new ScriptedModel(spec.replies ?? [], pass);
    return createLiveModel(spec);
}
