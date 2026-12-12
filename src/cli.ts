/**
 * Запуск workflow из командной строки: make run INPUT=var/run-input.json
 * Файл содержит то же, что поле input у POST /check run.
 * Секреты (MODEL_API_KEY, GITHUB_TOKEN) — только из окружения (.env), не из файла.
 * Результат печатается в stdout и сохраняется журналом в logs/ (путь — в stderr).
 */
import { readFileSync } from "node:fs";
import { runInputError } from "./input.ts";
import { runWorkflow, type RunInput } from "./operations/run-workflow.ts";
import { saveRunLog } from "./run-log.ts";

const USAGE = "usage: node src/cli.ts run <input.json>";

async function main(argv: string[]): Promise<number> {
  const [command, file] = argv;
  if (command !== "run" || !file) {
    console.error(USAGE);
    return 2;
  }

  let input: unknown;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`cannot read ${file}: ${(error as Error).message}`);
    return 2;
  }

  const inputError = runInputError(input);
  if (inputError) {
    console.error(`invalid input: ${inputError}`);
    return 2;
  }

  const result = await runWorkflow(input as RunInput);
  console.log(JSON.stringify(result, null, 2));
  console.error(`run log: ${saveRunLog(result)}`);
  return "error" in result ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
