import { z } from "zod";

export type ValidationResult =
    | { ok: true; report: Report }
    | { ok: false; code: string };

export type ValidationContext = {
    incidentKey: string;
    eventId: string;
    evidenceIds: Set<string>;
    // Только у отчёта расследования. Отчёт исправления (шаг 3+) передаст false.
    requireSource?: boolean;
};

export type Report = z.infer<typeof ReportSchema>;

export const ReportSchema = z.object({
    incidentKey: z.string(),
    title: z.string().min(1).max(200),
    facts: z.array(z.object({
        claim: z.string(),
        refs: z.array(z.string()),
    })),
    hypotheses: z.array(z.object({
        claim: z.string(),
        refs: z.array(z.string()),
        check: z.string(),
    })),
    questions: z.array(z.string()),
    action: z.string(),
    decision: z.enum(["repair", "needs_context"]).optional(),
});

// Порядок проверок задан контрактом: возвращаем первую найденную причину
export function validateReport(raw: unknown, ctx: ValidationContext): ValidationResult {
    // 1. Формат и ключ инцидента
    const parsed = ReportSchema.safeParse(raw);
    if (!parsed.success) {
        return { ok: false, code: "INVALID_REPORT" };
    }
    const report = parsed.data;
    if (report.incidentKey !== ctx.incidentKey) {
        return { ok: false, code: "INVALID_REPORT" };
    }

    // 2. Каждое утверждение непустое и опирается только на полученные свидетельства
    for (const item of [...report.facts, ...report.hypotheses]) {
        if (item.claim.trim() === "" || item.refs.length === 0) {
            return { ok: false, code: "UNKNOWN_EVIDENCE" };
        }
        if (item.refs.some((ref) => !ctx.evidenceIds.has(ref))) {
            return { ok: false, code: "UNKNOWN_EVIDENCE" };
        }
    }

    // 3. Хотя бы один факт ссылается на событие этого инцидента (точное совпадение)
    const eventRef = `event:${ctx.eventId}`;
    if (!report.facts.some((fact) => fact.refs.includes(eventRef))) {
        return { ok: false, code: "EVENT_EVIDENCE_REQUIRED" };
    }

    // 4. Расследование прочитало хотя бы один исходник
    const requireSource = ctx.requireSource ?? true;
    if (requireSource && ![...ctx.evidenceIds].some((id) => id.startsWith("source:"))) {
        return { ok: false, code: "SOURCE_EVIDENCE_REQUIRED" };
    }

    return { ok: true, report };
}
