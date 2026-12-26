import { treeFiles } from "../app/commit.ts";
import { githubClient, type GithubTarget, type TreeEntry } from "../github.ts";

export type PublishPrInput = {
    github: GithubTarget;
    dir: string;            // рабочая копия с локальным коммитом
    baseSha: string;
    localCommitSha: string; // проверенный коммит
    treeSha: string;        // его дерево
    branch: string;
    title: string;
    message: string;        // сообщение опубликованного коммита
    body: string;           // описание PR
};

export type PublishedPr = { prUrl: string; prNumber: number; commitSha: string; treeSha: string; branch: string };
export type PublishPrResult = { ok: true; pr: PublishedPr } | { ok: false; error: "TREE_MISMATCH" | "GITHUB_ERROR" };

/**
 * Публикует проверенное дерево в отдельную ветку и открывает (или обновляет) PR.
 * 1. Дерево собирается на GitHub целиком из файлов локального коммита, без base_tree: так оно
 *    совпадает с проверенным, даже если базового коммита на сервере нет (быстрая автопроверка).
 *    SHA дерева сверяется с локальным; не совпал — PR не открывается.
 * 2. Родитель коммита — вершина ветки, если она есть: обновление ветки без fast-forward GitHub отклоняет.
 *    Если на вершине уже ровно это дерево, новый коммит не создаётся: повтор ничего не меняет.
 * 3. Каждая запись при ошибке перепроверяется чтением: ответ мог потеряться после записи (502).
 */
export async function publishPr(input: PublishPrInput): Promise<PublishPrResult> {
    const client = githubClient(input.github);
    const base = input.github.base ?? "main";

    try {
        const head = await client.getRef(input.branch);
        let commitSha: string;

        if (head !== null && (await client.getCommit(head)).tree.sha === input.treeSha) {
            commitSha = head;
        } else {
            const entries = await treeEntries(input, client);
            // POST /git/trees повторять безопасно: то же содержимое даёт тот же SHA
            const treeSha = await retryOnce(() => client.createTree(entries));
            if (treeSha !== input.treeSha) return { ok: false, error: "TREE_MISMATCH" };

            // Потерянный ответ оставит на сервере лишний коммит без ветки: он ни на что не влияет
            const commit = await retryOnce(() => client.createCommit(input.message, treeSha, [head ?? input.baseSha]));
            if (commit.tree.sha !== input.treeSha) return { ok: false, error: "TREE_MISMATCH" };
            commitSha = commit.sha;

            await verifiedWrite(
                () => (head === null ? client.createRef(input.branch, commitSha) : client.updateRef(input.branch, commitSha)),
                async () => (await client.getRef(input.branch)) === commitSha,
            );
        }

        const pull = await openPull(client, input, base);
        return { ok: true, pr: { prUrl: pull.html_url, prNumber: pull.number, commitSha, treeSha: input.treeSha, branch: input.branch } };
    } catch {
        // Подробности ответа GitHub наружу не отдаём (как у publishIssue)
        return { ok: false, error: "GITHUB_ERROR" };
    }
}

type Client = ReturnType<typeof githubClient>;

/** PR ветки: есть — переписываем заголовок и описание (там новый treeSha), нет — создаём. */
async function openPull(client: Client, input: PublishPrInput, base: string) {
    const content = { title: input.title, body: input.body };
    const existing = await client.findPull(input.branch, base);
    if (existing) {
        await verifiedWrite(
            () => client.updatePull(existing.number, content),
            async () => (await client.findPull(input.branch, base))?.body === input.body,
        );
        return existing;
    }
    try {
        return await client.createPull({ ...content, head: input.branch, base });
    } catch (error) {
        // Запись могла пройти: второй PR той же ветки GitHub всё равно не создаст (422)
        const created = await client.findPull(input.branch, base);
        if (created) return created;
        throw error;
    }
}

/** Текстовые файлы идут содержимым прямо в дереве, остальные — заранее созданными blob в base64. */
async function treeEntries(input: PublishPrInput, client: Client): Promise<TreeEntry[]> {
    const entries: TreeEntry[] = [];
    for (const file of await treeFiles(input.dir, input.localCommitSha)) {
        const text = file.content.toString("utf8");
        if (Buffer.from(text, "utf8").equals(file.content) && !text.includes("\0")) {
            entries.push({ path: file.path, mode: file.mode, type: "blob", content: text });
        } else {
            const sha = await retryOnce(() => client.createBlob(file.content.toString("base64")));
            entries.push({ path: file.path, mode: file.mode, type: "blob", sha });
        }
    }
    return entries;
}

async function retryOnce<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch {
        return fn();
    }
}

/** Запись с проверкой: упала, но чтение показывает нужное состояние — значит, потерялся только ответ. */
async function verifiedWrite(write: () => Promise<unknown>, done: () => Promise<boolean>): Promise<void> {
    try {
        await write();
    } catch (error) {
        if (!(await done())) throw error;
    }
}
