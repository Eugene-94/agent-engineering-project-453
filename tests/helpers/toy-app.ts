import { BUGGY_API, SHOP_SERVER } from "./toy-shop.ts";

/**
 * Игрушечное приложение для проверки воспроизведения без сети и без настоящего Vitest.
 * vitest — поддельный пакет из локального каталога (file:), ставится pnpm из lock-файла.
 * Его bin пишет JSON-отчёт той же формы, что Vitest 5 (снято с настоящего запуска):
 * - IMPORT:путь   в тесте — если файла нет, файл теста «не загрузился»: suite.message, проверок нет;
 * - EXPECT:путь:строка — проверка падает, если в файле нет строки (так «дефект» живёт в src);
 * - NO_REPORT — выход без отчёта (сбой запуска);
 * - HANG — тест не заканчивается, пока его не убьют;
 * - EXIT_ZERO — код выхода 0 при упавших тестах (отчёт и код выхода расходятся);
 * - иначе тест проходит.
 */
const LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      vitest:
        specifier: file:./fake-vitest
        version: file:fake-vitest
      oxfmt:
        specifier: file:./fake-oxfmt
        version: file:fake-oxfmt

packages:

  oxfmt@file:fake-oxfmt:
    resolution: {directory: fake-oxfmt, type: directory}
    hasBin: true

  vitest@file:fake-vitest:
    resolution: {directory: fake-vitest, type: directory}
    hasBin: true

snapshots:

  oxfmt@file:fake-oxfmt: {}

  vitest@file:fake-vitest: {}
`;

const FAKE_VITEST = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync("vitest.log", JSON.stringify(args) + "\\n");
const out = args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
const files = args.filter((a) => !a.startsWith("-") && a !== "run");
if (files.some((f) => readFileSync(f, "utf8").includes("NO_REPORT"))) process.exit(2);
if (files.some((f) => readFileSync(f, "utf8").includes("HANG"))) await new Promise((r) => setTimeout(r, 120_000));
const results = files.map((f) => {
  const text = readFileSync(f, "utf8");
  const name = process.cwd() + "/" + f;
  const imp = text.match(/IMPORT:(\\S+)/);
  if (imp && !existsSync(imp[1])) {
    return { name, status: "failed", message: "Cannot find module '" + imp[1] + "'", assertionResults: [] };
  }
  const exp = text.match(/EXPECT:([^:\\s]+):(\\S+)/);
  const ok = !exp || readFileSync(exp[1], "utf8").includes(exp[2]);
  const failureMessages = ok ? [] : ["AssertionError: expected " + exp[1] + " to contain " + exp[2] + "\\n    at stack"];
  return {
    name,
    status: ok ? "passed" : "failed",
    message: "",
    assertionResults: [{ fullName: f + " behaviour", status: ok ? "passed" : "failed", failureMessages }],
  };
});
writeFileSync(out, JSON.stringify({ numTotalTestSuites: results.length, success: false, testResults: results }));
const forceZero = files.some((f) => readFileSync(f, "utf8").includes("EXIT_ZERO"));
process.exitCode = results.some((r) => r.status === "failed") && !forceZero ? 1 : 0;
`;

/** Поддельный форматер: заменяет в переданных файлах UNFORMATTED на FORMATTED. */
const FAKE_OXFMT = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
for (const f of process.argv.slice(2).filter((a) => !a.startsWith("-"))) {
  const text = readFileSync(f, "utf8");
  if (text.includes("UNFORMATTED")) writeFileSync(f, text.replaceAll("UNFORMATTED", "FORMATTED"));
}
`;

export const BUGGY_SEARCH = "export const search = (p) => p.get('q');\n";
export const FIXED_SEARCH = "export const search = (p) => p.get('query') ?? p.get('q'); // FIXED\n";

/** Тест, который падает, пока в src/search.ts нет FIXED. */
export const REPRODUCING_TEST = "// EXPECT:src/search.ts:FIXED\n";
/** Тест, который проходит всегда — дефект не подтверждает. */
export const ALWAYS_PASSING_TEST = "// always passes\n";
/** Тест, который импортирует модуль кандидата: на базе его нет. */
export const IMPORTING_TEST = "// IMPORT:src/search-params.ts EXPECT:src/search.ts:FIXED\n";

/** Тест, который падает, пока клиент шлёт ?query= (исправление — FIXED_API в public/api.js). */
export const CLIENT_TEST = "// EXPECT:public/api.js:?q=\n";

/** Файлы приложения (режим files): путь → содержимое. */
export function toyAppFiles(): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "toy",
      version: "1.0.0",
      private: true,
      type: "module",
      devDependencies: { vitest: "file:./fake-vitest", oxfmt: "file:./fake-oxfmt" },
    }),
    "pnpm-lock.yaml": LOCK,
    "fake-vitest/package.json": JSON.stringify({ name: "vitest", version: "0.0.0", type: "module", bin: { vitest: "bin.js" } }),
    "fake-vitest/bin.js": FAKE_VITEST,
    "fake-oxfmt/package.json": JSON.stringify({ name: "oxfmt", version: "0.0.0", type: "module", bin: { oxfmt: "bin.js" } }),
    "fake-oxfmt/bin.js": FAKE_OXFMT,
    ".gitignore": "node_modules/\nvitest.log\n",
    "Makefile": "test:\n\ttrue\nlint:\n\ttrue\n",
    "src/search.ts": BUGGY_SEARCH,
    "public/api.js": "export const searchUrl = (q) => `/api/search?query=${q}`;\n",
    "tests/application.test.ts": ALWAYS_PASSING_TEST,
  };
}

/**
 * То же приложение, но с настоящим сервером магазина и проверками, которые можно провалить:
 * make test падает на BREAKS_OLD_TEST в src, make lint — на BAD_LINT и неотформатированном файле.
 */
export function toyShopAppFiles(): Record<string, string> {
  return {
    ...toyAppFiles(),
    "src/server.ts": SHOP_SERVER,
    "public/api.js": BUGGY_API,
    "Makefile": "test:\n\t! grep -rn BREAKS_OLD_TEST src\nlint:\n\t! grep -rnE 'BAD_LINT|UNFORMATTED' src public tests\n",
  };
}
