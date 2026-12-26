import { setTimeout as sleep } from "node:timers/promises";
import { githubClient, type CheckRun, type GithubTarget } from "../github.ts";

export const CI_TIMEOUT_MS = 300_000;
const POLL_MS = 10_000;

export type CiStatus = "success" | "failure" | "pending";
export type CiResult = { ciStatus: CiStatus; ciUrl: string; checks: { name: string; status: string; conclusion: string | null }[] };

// Всё, что не успех. neutral и skipped успехом считаются: проверка намеренно ничего не решила
const FAILED = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);

/**
 * CI опубликованного коммита: опрашивает check-runs, пока не будет итога или не истечёт ciTimeoutMs.
 * - хотя бы одна проверка провалилась — failure сразу, остальные не ждём;
 * - все завершены без провалов — success;
 * - проверки ещё идут, их пока нет вовсе или GitHub не ответил — pending.
 * Проверок нет — это не успех: CI мог ещё не стартовать.
 */
export async function waitForCi(github: GithubTarget, commitSha: string, prUrl: string): Promise<CiResult> {
    const client = githubClient(github);
    const deadline = Date.now() + (github.ciTimeoutMs ?? CI_TIMEOUT_MS);
    let result: CiResult = { ciStatus: "pending", ciUrl: `${prUrl}/checks`, checks: [] };

    while (true) {
        try {
            result = summarize(await client.checkRuns(commitSha), prUrl);
        } catch {
            // CI недоступен: оставляем прежний результат, ссылка сохранится, phase=ci спросит позже
        }
        const left = deadline - Date.now();
        if (result.ciStatus !== "pending" || left <= 0) return result;
        await sleep(Math.min(POLL_MS, left));
    }
}

export function summarize(runs: CheckRun[], prUrl: string): CiResult {
    const checks = runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion }));
    const failed = runs.find((r) => r.status === "completed" && FAILED.has(r.conclusion ?? ""));
    const ciStatus: CiStatus =
        failed ? "failure" : runs.length > 0 && runs.every((r) => r.status === "completed") ? "success" : "pending";
    const link = failed ?? runs[0];
    return { ciStatus, ciUrl: link?.html_url ?? link?.details_url ?? `${prUrl}/checks`, checks };
}
