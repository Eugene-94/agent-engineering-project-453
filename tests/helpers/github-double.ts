import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startGitHub } from "@hexlet/agent-engineering-incident-agent-server";

/**
 * Подставной GitHub курса (тот же, что в автопроверке): issues и PR в памяти,
 * Git-объекты в настоящем bare-репозитории, поэтому SHA деревьев и коммитов настоящие.
 */
export type GithubDouble = Awaited<ReturnType<typeof startGitHub>> & { apiBase: string };

export async function startGithubDouble(source: string, unknownCommitsAsBase = false): Promise<GithubDouble> {
  const gh = await startGitHub({ source, unknownCommitsAsBase });
  return Object.assign(gh, { apiBase: `http://127.0.0.1:${gh.port}` });
}

/** Сбой: следующий подходящий запрос выполняет запись, а ответ заменяется на 502. */
export function fault(gh: GithubDouble, method: string, pathWithoutRepo: string, times = 1): void {
  gh.state.faults.push({ method, path: pathWithoutRepo, times });
}

/** Git-репозиторий приложения из словаря файлов: один коммит. Возвращает его SHA. */
export function gitRepo(dir: string, files: Record<string, string>): string {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), content);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "Initial commit");
  return git("rev-parse", "HEAD");
}
