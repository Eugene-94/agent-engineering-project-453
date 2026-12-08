import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isAllowedTarget } from "../src/github.ts";
import { issueMarker, publishIssue, type PublishIssueInput } from "../src/operations/publish-issue.ts";
import type { Evidence } from "../src/types.ts";

// ---------- маленький подставной GitHub: только то, что нужно publish_issue ----------
type StoredIssue = { number: number; html_url: string; title: string; body: string; pull_request?: unknown };
const gh = {
  issues: [] as StoredIssue[],
  requests: [] as { method: string; url: string; headers: IncomingHttpHeaders }[],
  faults: 0, // сколько следующих POST /issues выполнить, но ответить 502
  reset() {
    this.issues = [];
    this.requests = [];
    this.faults = 0;
  },
};

let server: Server;
let apiBase: string;

beforeAll(async () => {
  server = createServer((req, res) => {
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
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

let savedToken: string | undefined;
beforeEach(() => {
  gh.reset();
  savedToken = process.env.GITHUB_TOKEN;
});
afterEach(() => {
  if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = savedToken;
});

// ---------- данные ----------
const KEY = "49f826090fbbb527d9218cc6";
const SOURCE_ID = "source:src/search.ts:1-80:abcdef123456";
const EVIDENCE: Evidence[] = [
  { id: "event:e1", kind: "event", value: {} },
  { id: SOURCE_ID, kind: "source", value: {} },
];
const REPORT = {
  incidentKey: KEY,
  title: "Поиск не находит параметр q",
  facts: [{ claim: "Сервер не получил q", refs: ["event:e1"] }],
  hypotheses: [{ claim: "Клиент шлёт query вместо q", refs: [SOURCE_ID], check: "Сравнить имена параметров" }],
  questions: ["Когда поменяли клиент?"],
  action: "Проверить клиент",
};

const input = (extra: Partial<PublishIssueInput> = {}): PublishIssueInput => ({
  report: REPORT,
  evidence: EVIDENCE,
  incidentKey: KEY,
  github: { repository: "student/incident-lab", apiBase },
  ...extra,
});
const posts = () => gh.requests.filter((r) => r.method === "POST").length;

describe("publishIssue", () => {
  it("создаёт issue: заголовок из отчёта, ключ инцидента в теле", async () => {
    const result = await publishIssue(input());

    expect(result).toEqual({ issueUrl: "http://github.test/o/n/issues/1", issueNumber: 1 });
    expect(gh.issues).toHaveLength(1);
    expect(gh.issues[0]?.title).toBe(REPORT.title);
    expect(gh.issues[0]?.body).toContain(issueMarker(KEY));
    expect(gh.issues[0]?.body).toContain("## Гипотезы");
    expect(gh.issues[0]?.body).toContain(SOURCE_ID);
    expect(gh.requests.every((r) => r.url.startsWith("/repos/student/incident-lab/issues"))).toBe(true);
  });

  it("повторный вызов возвращает тот же issue, второй не создаётся", async () => {
    const first = await publishIssue(input());
    const second = await publishIssue(input());

    expect(second).toEqual(first);
    expect(gh.issues).toHaveLength(1);
    expect(posts()).toBe(1);
  });

  it("потерянный ответ: запись прошла, пришёл 502 → находим созданный issue, он один", async () => {
    gh.faults = 1;

    const result = await publishIssue(input());

    expect(result).toEqual({ issueUrl: "http://github.test/o/n/issues/1", issueNumber: 1 });
    expect(gh.issues).toHaveLength(1);
    expect(posts()).toBe(1);

    // и повтор после такого сбоя тоже не плодит issue
    expect(await publishIssue(input())).toEqual(result);
    expect(gh.issues).toHaveLength(1);
  });

  it("другой инцидент → отдельный issue", async () => {
    await publishIssue(input());
    const other = await publishIssue(input({ incidentKey: "other-key", report: { ...REPORT, incidentKey: "other-key" } }));

    expect(other).toMatchObject({ issueNumber: 2 });
  });

  it("PR с тем же маркером не считается issue", async () => {
    gh.issues.push({ number: 1, html_url: "http://github.test/pr/1", title: "PR", body: issueMarker(KEY), pull_request: {} });

    expect(await publishIssue(input())).toMatchObject({ issueNumber: 2 });
  });

  it("находит issue на второй странице списка", async () => {
    for (let n = 1; n <= 100; n++) gh.issues.push({ number: n, html_url: `u${n}`, title: "t", body: "other" });
    gh.issues.push({ number: 101, html_url: "u101", title: "t", body: `x ${issueMarker(KEY)}` });

    expect(await publishIssue(input())).toEqual({ issueUrl: "u101", issueNumber: 101 });
    expect(posts()).toBe(0);
  });

  it("невалидный отчёт → код отказа, в GitHub ни одного запроса", async () => {
    const report = { ...REPORT, facts: [{ claim: "x", refs: ["source:src/cart.ts:1-80:zzz"] }] };

    expect(await publishIssue(input({ report }))).toEqual({ error: "UNKNOWN_EVIDENCE" });
    expect(gh.requests).toHaveLength(0);
  });

  it("без прочитанного исходника → SOURCE_EVIDENCE_REQUIRED, запросов нет", async () => {
    const report = { ...REPORT, hypotheses: [] };
    const evidence = EVIDENCE.filter((e) => e.kind === "event");

    expect(await publishIssue(input({ report, evidence }))).toEqual({ error: "SOURCE_EVIDENCE_REQUIRED" });
    expect(gh.requests).toHaveLength(0);
  });

  it("ключ отчёта не совпал с incidentKey → INVALID_REPORT", async () => {
    expect(await publishIssue(input({ incidentKey: "another" }))).toEqual({ error: "INVALID_REPORT" });
    expect(gh.requests).toHaveLength(0);
  });

  it.each(["Hexlet-Components/Incident-Lab", "hexlet-components/incident-lab", "no-slash", "a/b/c", "a/ b"])(
    "цель %s → GITHUB_TARGET_DENIED, запросов нет",
    async (repository) => {
      expect(await publishIssue(input({ github: { repository, apiBase } }))).toEqual({ error: "GITHUB_TARGET_DENIED" });
      expect(gh.requests).toHaveLength(0);
    },
  );

  it("подставной GitHub не получает токен", async () => {
    process.env.GITHUB_TOKEN = "secret-token";

    await publishIssue(input());

    expect(gh.requests.length).toBeGreaterThan(0);
    expect(gh.requests.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("GitHub недоступен → GITHUB_ERROR, без исключения", async () => {
    const result = await publishIssue(input({ github: { repository: "student/incident-lab", apiBase: "http://127.0.0.1:1" } }));

    expect(result).toEqual({ error: "GITHUB_ERROR" });
  });
});

describe("isAllowedTarget", () => {
  it("OWNER/NAME своего репозитория — можно", () => {
    expect(isAllowedTarget("student/incident-lab")).toBe(true);
    expect(isAllowedTarget("hexlet-components/other")).toBe(true);
  });
});
