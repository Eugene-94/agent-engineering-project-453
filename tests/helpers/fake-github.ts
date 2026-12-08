import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Маленький подставной GitHub для тестов: только GET/POST /repos/:o/:n/issues.
 * faults > 0 — следующий POST записывает issue, но отвечает 502 (как /__control/faults у мока курса).
 */
export type StoredIssue = { number: number; html_url: string; title: string; body: string; pull_request?: unknown };

export type FakeGithub = {
  apiBase: string;
  issues: StoredIssue[];
  requests: { method: string; url: string; headers: IncomingHttpHeaders }[];
  faults: number;
  reset(): void;
  posts(): number;
  close(): Promise<void>;
};

export async function startFakeGithub(): Promise<FakeGithub> {
  const gh = {
    apiBase: "",
    issues: [] as StoredIssue[],
    requests: [] as FakeGithub["requests"],
    faults: 0,
    reset() {
      gh.issues = [];
      gh.requests = [];
      gh.faults = 0;
    },
    posts() {
      return gh.requests.filter((r) => r.method === "POST").length;
    },
    close: async () => {},
  };

  const server = createServer((req, res) => {
    gh.requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };

    if (!url.pathname.endsWith("/issues")) return send(404, { message: "Not Found" });

    if (req.method === "GET") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const perPage = Number(url.searchParams.get("per_page") ?? "30");
      return send(200, gh.issues.slice((page - 1) * perPage, page * perPage));
    }

    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const { title, body } = JSON.parse(raw) as { title: string; body: string };
      const number = gh.issues.length + 1;
      const issue = { number, html_url: `http://github.test/o/n/issues/${number}`, title, body };
      gh.issues.push(issue);
      if (gh.faults > 0) {
        gh.faults--;
        return send(502, { message: "Bad Gateway" }); // запись выполнена, ответ потерян
      }
      send(201, issue);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  gh.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  gh.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return gh;
}
