import { describe, expect, it } from "vitest";
import { validateReport, type ValidationContext } from "../src/agent/report.ts";

const SOURCE = "source:src/search.ts:1-80:abc123";

function ctx(overrides: Partial<ValidationContext> = {}): ValidationContext {
  return {
    incidentKey: "key-1",
    eventId: "e1",
    evidenceIds: new Set(["event:e1", SOURCE]),
    ...overrides,
  };
}

// Хороший отчёт; в каждом тесте ломаем ровно одно поле
function validReport() {
  return {
    incidentKey: "key-1",
    title: "Сервер не находит параметр q",
    facts: [
      { claim: "Сервер упал с Missing required search parameter q", refs: ["event:e1"] },
      { claim: "Сервер читает параметр q", refs: [SOURCE] },
    ],
    hypotheses: [
      { claim: "Клиент отправляет другой параметр", refs: [SOURCE], check: "Прочитать public/api.js" },
    ],
    questions: [],
    action: "Согласовать параметр запроса",
  };
}

const code = (r: ReturnType<typeof validateReport>) => (r.ok ? "OK" : r.code);

describe("validateReport", () => {
  it("хороший отчёт проходит и возвращается", () => {
    const result = validateReport(validReport(), ctx());
    expect(result).toEqual({ ok: true, report: validReport() });
  });

  it("decision допускает repair и needs_context", () => {
    expect(code(validateReport({ ...validReport(), decision: "repair" }, ctx()))).toBe("OK");
    expect(code(validateReport({ ...validReport(), decision: "needs_context" }, ctx()))).toBe("OK");
  });

  describe("INVALID_REPORT", () => {
    it.each([
      ["не объект", "просто текст"],
      ["null", null],
      ["нет facts", { ...validReport(), facts: undefined }],
      ["пустой title", { ...validReport(), title: "" }],
      ["title длиннее 200", { ...validReport(), title: "x".repeat(201) }],
      ["decision вне списка", { ...validReport(), decision: "ship_it" }],
      ["чужой incidentKey", { ...validReport(), incidentKey: "other" }],
    ])("%s", (_name, raw) => {
      expect(code(validateReport(raw, ctx()))).toBe("INVALID_REPORT");
    });

    it("title ровно 200 символов допустим", () => {
      expect(code(validateReport({ ...validReport(), title: "x".repeat(200) }, ctx()))).toBe("OK");
    });
  });

  describe("UNKNOWN_EVIDENCE", () => {
    it("пустой claim в факте", () => {
      const report = validReport();
      report.facts[1] = { claim: "", refs: [SOURCE] };
      expect(code(validateReport(report, ctx()))).toBe("UNKNOWN_EVIDENCE");
    });

    it("claim из одних пробелов", () => {
      const report = validReport();
      report.facts[1] = { claim: "   ", refs: [SOURCE] };
      expect(code(validateReport(report, ctx()))).toBe("UNKNOWN_EVIDENCE");
    });

    it("пустые refs в гипотезе", () => {
      const report = validReport();
      report.hypotheses[0] = { claim: "Догадка", refs: [], check: "Проверить" };
      expect(code(validateReport(report, ctx()))).toBe("UNKNOWN_EVIDENCE");
    });

    it("ссылка на непрочитанный файл", () => {
      const report = validReport();
      report.facts[1] = { claim: "Корзина ломается", refs: ["source:src/cart.ts:1-80:zzz"] };
      expect(code(validateReport(report, ctx()))).toBe("UNKNOWN_EVIDENCE");
    });

    it("тот же файл и диапазон, но другой хеш — id сравнивается целиком", () => {
      const report = validReport();
      report.hypotheses[0] = { claim: "Догадка", refs: ["source:src/search.ts:1-80:ffffff"], check: "x" };
      expect(code(validateReport(report, ctx()))).toBe("UNKNOWN_EVIDENCE");
    });

    it("проверяется раньше EVENT_EVIDENCE_REQUIRED", () => {
      const report = validReport();
      report.facts = [{ claim: "Корзина ломается", refs: ["source:src/cart.ts:1-80:zzz"] }];
      expect(code(validateReport(report, ctx()))).toBe("UNKNOWN_EVIDENCE");
    });
  });

  describe("EVENT_EVIDENCE_REQUIRED", () => {
    it("event только в одном факте из двух — достаточно", () => {
      expect(code(validateReport(validReport(), ctx()))).toBe("OK");
    });

    it("факты ссылаются только на исходники", () => {
      const report = validReport();
      report.facts = [{ claim: "Сервер читает параметр q", refs: [SOURCE] }];
      expect(code(validateReport(report, ctx()))).toBe("EVENT_EVIDENCE_REQUIRED");
    });

    it("event только в гипотезе не считается", () => {
      const report = validReport();
      report.facts = [{ claim: "Сервер читает параметр q", refs: [SOURCE] }];
      report.hypotheses = [{ claim: "Догадка", refs: ["event:e1"], check: "x" }];
      expect(code(validateReport(report, ctx()))).toBe("EVENT_EVIDENCE_REQUIRED");
    });

    it("пустой список фактов", () => {
      expect(code(validateReport({ ...validReport(), facts: [] }, ctx()))).toBe("EVENT_EVIDENCE_REQUIRED");
    });

    it("event:e10 не засчитывается за event:e1", () => {
      const report = validReport();
      report.facts[0] = { claim: "Сервер упал", refs: ["event:e10"] };
      const c = ctx({ evidenceIds: new Set(["event:e10", SOURCE]) });
      expect(code(validateReport(report, c))).toBe("EVENT_EVIDENCE_REQUIRED");
    });
  });

  describe("SOURCE_EVIDENCE_REQUIRED", () => {
    const onlyEvent = () => ({
      ...validReport(),
      facts: [{ claim: "Сервер упал", refs: ["event:e1"] }],
      hypotheses: [],
    });

    it("расследование не прочитало ни одного исходника", () => {
      const c = ctx({ evidenceIds: new Set(["event:e1"]) });
      expect(code(validateReport(onlyEvent(), c))).toBe("SOURCE_EVIDENCE_REQUIRED");
    });

    it("исходник прочитан, но в отчёте не упомянут — достаточно", () => {
      expect(code(validateReport(onlyEvent(), ctx()))).toBe("OK");
    });

    it("requireSource: false — проверка выключена (отчёт исправления)", () => {
      const c = ctx({ evidenceIds: new Set(["event:e1"]), requireSource: false });
      expect(code(validateReport(onlyEvent(), c))).toBe("OK");
    });

    it("проверяется после EVENT_EVIDENCE_REQUIRED", () => {
      const c = ctx({ evidenceIds: new Set(["event:e1"]) });
      const report = { ...onlyEvent(), facts: [] };
      expect(code(validateReport(report, c))).toBe("EVENT_EVIDENCE_REQUIRED");
    });
  });
});
