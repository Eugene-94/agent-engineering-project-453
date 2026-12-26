import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/** Автор локального коммита. Коммит на GitHub будет другим, поэтому сравниваются деревья, а не коммиты. */
export const COMMIT_AUTHOR = { name: "Incident Agent", email: "incident-agent@example.invalid" };

export type LocalCommit = { localCommitSha: string; treeSha: string };

/** Файл дерева коммита: режим (100644, 100755, 120000) и содержимое байтами. */
export type TreeFile = { path: string; mode: string; content: Buffer };

/**
 * Фиксирует кандидата: коммит с родителем baseSha, в котором поверх базы лежат файлы paths с диска.
 * HEAD, индекс и рабочая копия не меняются: дерево собирается во временном индексе.
 * Поэтому каждая попытка модели — новый коммит от той же базы, а не цепочка коммитов.
 */
export async function commitCandidate(dir: string, baseSha: string, paths: string[], message: string): Promise<LocalCommit> {
    const tmp = mkdtempSync(path.join(tmpdir(), "commit-"));
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    try {
        await git(dir, ["read-tree", baseSha], env);
        // --: путь, похожий на флаг, остаётся путём. Пустой список — коммит с деревом базы
        if (paths.length > 0) await git(dir, ["update-index", "--add", "--", ...paths], env);
        const treeSha = (await git(dir, ["write-tree"], env)).trim();
        const localCommitSha = (
            await git(dir, ["commit-tree", treeSha, "-p", baseSha, "-m", message], {
                GIT_AUTHOR_NAME: COMMIT_AUTHOR.name,
                GIT_AUTHOR_EMAIL: COMMIT_AUTHOR.email,
                GIT_COMMITTER_NAME: COMMIT_AUTHOR.name,
                GIT_COMMITTER_EMAIL: COMMIT_AUTHOR.email,
            })
        ).trim();
        return { localCommitSha, treeSha };
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

/** Все файлы дерева коммита: из них публикация собирает то же дерево на GitHub. */
export async function treeFiles(dir: string, commitSha: string): Promise<TreeFile[]> {
    // Строка ls-tree: "РЕЖИМ ТИП SHA\tПУТЬ", -z разделяет записи нулём и не экранирует пути
    const listing = await git(dir, ["ls-tree", "-r", "-z", "--full-tree", commitSha]);
    const files: TreeFile[] = [];
    for (const line of listing.split("\0").filter(Boolean)) {
        const tab = line.indexOf("\t");
        const [mode, type, sha] = line.slice(0, tab).split(" ");
        if (type !== "blob" || !mode || !sha) {
            // Подмодули и прочее опубликовать как файлы нельзя: дерево не совпадёт, и публикация остановится
            continue;
        }
        files.push({ path: line.slice(tab + 1), mode, content: await blob(dir, sha) });
    }
    return files;
}

/** Изменение кандидата текстом (git diff базы и коммита): для журнала и отчёта. */
export async function patchOf(dir: string, baseSha: string, commitSha: string): Promise<string> {
    return git(dir, ["diff", "--no-color", "--no-ext-diff", baseSha, commitSha]);
}

async function blob(dir: string, sha: string): Promise<Buffer> {
    const { stdout } = await execFileAsync("git", ["cat-file", "blob", sha], {
        cwd: dir,
        encoding: "buffer",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
    });
    return stdout;
}

async function git(dir: string, args: string[], env: Record<string, string> = {}): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
        cwd: dir,
        env: { ...process.env, ...env },
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
    });
    return stdout;
}
