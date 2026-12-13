import { defineConfig } from "vitest/config";

// Только тесты агента. Без include Vitest ищет *.test.ts по всему корню, а в var/ лежат
// рабочие копии приложения и ссылки pnpm-хранилища на проекты со своими тестами
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
