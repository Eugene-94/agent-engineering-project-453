import type { Model } from "@openai/agents";
import type { Config, PassState, SdkEvent, StageResult } from "../types.ts";
import { DEFAULT_SYSTEM } from "./prompt.ts";
import { runStage } from "./stage.ts";

/** Этап расследования: только чтение, отчёт обязан опираться на прочитанный исходник. */
export function investigate(args: {
    event: SdkEvent;
    dir: string;
    incidentKey: string;
    model: Model;
    pass: PassState;
    config: Config;
  }): Promise<StageResult> {
    return runStage({
        ...args,
        stage: "investigate",
        instructions: args.config.system ?? DEFAULT_SYSTEM,
        task: `Investigate incident ${args.incidentKey}. Event id: ${args.event.event_id}, route: ${args.event.tags?.route ?? "unknown"}. Return the final report as JSON.`,
        requireSource: true,
    });
}
