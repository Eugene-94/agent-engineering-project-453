/**
 * Минимальный клиент GitHub REST API на fetch.
 * Работает и с настоящим GitHub, и с подставным (github.apiBase).
 * Токен читается только здесь, прямо перед запросом, и уходит только на настоящий GitHub.
 */

export type GithubTarget = { repository: string; base?: string; apiBase?: string };
export type Issue = { number: number; html_url: string; title?: string; body?: string | null; pull_request?: unknown };

export const DEFAULT_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const PER_PAGE = 100;
const MAX_PAGES = 50; // защита от бесконечной пагинации на сломанном сервере

// Защищённый template-репозиторий курса: публиковать туда нельзя
const DENIED_REPOSITORY = "hexlet-components/incident-lab";

/** OWNER/NAME и не шаблон курса (регистр не важен). */
export function isAllowedTarget(repository: string): boolean {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) return false;
    return repository.toLowerCase() !== DENIED_REPOSITORY;
}

/** Ответ GitHub не 2xx. Тело ответа сюда не кладём: там могут быть детали запроса. */
export class GithubError extends Error {
    status: number;
    constructor(status: number) {
        super(`GitHub responded ${status}`);
        this.name = "GithubError";
        this.status = status;
    }
}

export function githubClient(target: GithubTarget) {
    const apiBase = (target.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    const repoPath = `/repos/${target.repository}`;

    async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const init: RequestInit = {
            method,
            headers: headers(apiBase),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        };
        if (body !== undefined) init.body = JSON.stringify(body);

        const res = await fetch(`${apiBase}${repoPath}${path}`, init);
        if (!res.ok) {
            await res.body?.cancel(); // освобождаем соединение, тело не читаем
            throw new GithubError(res.status);
        }
        return (await res.json()) as T;
    }

    return {
        /** Issue (не PR) с маркером в теле, в любом состоянии. Нет — null. */
        async findIssue(marker: string): Promise<Issue | null> {
            for (let page = 1; page <= MAX_PAGES; page++) {
                const items = await request<Issue[]>("GET", `/issues?state=all&per_page=${PER_PAGE}&page=${page}`);
                const found = items.find((i) => !i.pull_request && (i.body ?? "").includes(marker));
                if (found) return found;
                if (items.length < PER_PAGE) return null;
            }
            return null;
        },

        async createIssue(title: string, body: string): Promise<Issue> {
            return request<Issue>("POST", "/issues", { title, body });
        },
    };
}

function headers(apiBase: string): Record<string, string> {
    const result: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "incident-agent",
    };
    // Подставной GitHub не должен получать настоящий токен (contracts: «Подставной GitHub»)
    const token = process.env.GITHUB_TOKEN;
    if (token && isRealGithub(apiBase)) result.Authorization = `Bearer ${token}`;
    return result;
}

function isRealGithub(apiBase: string): boolean {
    try {
        const url = new URL(apiBase);
        return url.protocol === "https:" && url.host === "api.github.com";
    } catch {
        return false;
    }
}
