/**
 * Минимальный клиент GitHub REST API на fetch.
 * Работает и с настоящим GitHub, и с подставным (github.apiBase).
 * Токен читается только здесь, прямо перед запросом, и уходит только на настоящий GitHub.
 */

export type GithubTarget = {
    repository: string;
    base?: string;        // ветка, в которую открывается PR, по умолчанию main
    apiBase?: string;
    ciTimeoutMs?: number; // сколько ждать CI опубликованного коммита, по умолчанию 5 минут
};
export type Issue = { number: number; html_url: string; title?: string; body?: string | null; pull_request?: unknown };
export type Pull = { number: number; html_url: string; title?: string; body?: string | null; state?: string; head?: { ref: string; sha?: string } };
export type CheckRun = { name: string; status: string; conclusion: string | null; html_url?: string | null; details_url?: string | null };
/** Элемент POST /git/trees: содержимое текстом или sha заранее созданного blob. */
export type TreeEntry = { path: string; mode: string; type: "blob"; content?: string; sha?: string };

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

    const owner = target.repository.split("/")[0] ?? "";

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

        // ---------- Git Database API: дерево, коммит и ветка без git push ----------

        /** SHA вершины ветки. Ветки нет — null. */
        async getRef(branch: string): Promise<string | null> {
            try {
                const ref = await request<{ object: { sha: string } }>("GET", `/git/ref/heads/${branchPath(branch)}`);
                return ref.object.sha;
            } catch (error) {
                if (error instanceof GithubError && error.status === 404) return null;
                throw error;
            }
        },

        async getCommit(sha: string): Promise<{ sha: string; tree: { sha: string }; parents: { sha: string }[] }> {
            return request("GET", `/git/commits/${sha}`);
        },

        async createBlob(base64: string): Promise<string> {
            return (await request<{ sha: string }>("POST", "/git/blobs", { content: base64, encoding: "base64" })).sha;
        },

        /** Дерево целиком из entries, без base_tree. */
        async createTree(tree: TreeEntry[]): Promise<string> {
            return (await request<{ sha: string }>("POST", "/git/trees", { tree })).sha;
        },

        async createCommit(message: string, tree: string, parents: string[]): Promise<{ sha: string; tree: { sha: string } }> {
            return request("POST", "/git/commits", { message, tree, parents });
        },

        async createRef(branch: string, sha: string): Promise<void> {
            await request("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });
        },

        /** Без force: GitHub примет только fast-forward. */
        async updateRef(branch: string, sha: string): Promise<void> {
            await request("PATCH", `/git/refs/heads/${branchPath(branch)}`, { sha, force: false });
        },

        // ---------- pull requests ----------

        /** Открытый PR из ветки в base. Нет — null. */
        async findPull(branch: string, base: string): Promise<Pull | null> {
            const head = encodeURIComponent(`${owner}:${branch}`);
            const pulls = await request<Pull[]>("GET", `/pulls?state=open&head=${head}&base=${encodeURIComponent(base)}`);
            return pulls.find((p) => p.head?.ref === undefined || p.head.ref === branch) ?? null;
        },

        async createPull(input: { title: string; body: string; head: string; base: string }): Promise<Pull> {
            return request<Pull>("POST", "/pulls", input);
        },

        async updatePull(number: number, input: { title: string; body: string }): Promise<Pull> {
            return request<Pull>("PATCH", `/pulls/${number}`, input);
        },

        // ---------- CI ----------

        async checkRuns(sha: string): Promise<CheckRun[]> {
            return (await request<{ check_runs: CheckRun[] }>("GET", `/commits/${sha}/check-runs?per_page=${PER_PAGE}`)).check_runs;
        },
    };
}

// Имя ветки в пути: «/» внутри имени остаётся разделителем сегментов, остальное экранируется
function branchPath(branch: string): string {
    return branch.split("/").map(encodeURIComponent).join("/");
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
