import { validateReport, type Report } from "../agent/report.ts";
import { githubClient, isAllowedTarget, type GithubTarget, type Issue } from "../github.ts";
import type { Evidence } from "../types.ts";

export type PublishIssueInput = {
  report: unknown;
  evidence: Evidence[];
  incidentKey: string;
  github: GithubTarget;
};
export type PublishIssueResult = { issueUrl: string; issueNumber: number } | { error: string };

/**
 * Операция publish_issue: отчёт расследования → один issue на инцидент.
 *
 * Всё, что может отказать без GitHub (цель, отчёт), проверяется до первого запроса.
 * Идемпотентность: в теле issue лежит маркер с ключом инцидента. Перед созданием ищем issue
 * с маркером, а если POST упал (502 после записи, таймаут), ищем ещё раз: запись могла пройти.
 */
export async function publishIssue(input: PublishIssueInput): Promise<PublishIssueResult> {
  if (!isAllowedTarget(input.github.repository)) {
    return { error: "GITHUB_TARGET_DENIED" };
  }

  const validation = validateReport(input.report, {
    incidentKey: input.incidentKey,
    eventId: eventIdFrom(input.evidence),
    evidenceIds: new Set(input.evidence.map((e) => e.id)),
    requireSource: true, // до первой записи в GitHub нужен прочитанный исходник
  });
  if (!validation.ok) {
    return { error: validation.code };
  }

  const marker = issueMarker(input.incidentKey);
  const client = githubClient(input.github);

  try {
    const existing = await client.findIssue(marker);
    if (existing) return toResult(existing);

    try {
      return toResult(await client.createIssue(validation.report.title, issueBody(validation.report, marker)));
    } catch (error) {
      // Ответ потерян, но запись могла пройти: проверяем, прежде чем сдаваться
      const created = await client.findIssue(marker);
      if (created) return toResult(created);
      throw error;
    }
  } catch {
    // Подробности ответа GitHub наружу не отдаём
    return { error: "GITHUB_ERROR" };
  }
}

/** Невидимая в разметке строка, по которой находим issue инцидента. */
export function issueMarker(incidentKey: string): string {
  return `<!-- incident-key: ${incidentKey} -->`;
}

export function issueBody(report: Report, marker: string): string {
  const refs = (ids: string[]) => ids.map((id) => `\`${id}\``).join(", ");
  const sections: string[] = [];

  if (report.decision === "needs_context") {
    sections.push("**Нужен контекст.** Агент не смог установить причину по доступному коду. Ответьте на вопросы ниже.");
  }
  if (report.facts.length > 0) {
    sections.push(["## Факты", ...report.facts.map((f) => `- ${f.claim} (${refs(f.refs)})`)].join("\n"));
  }
  if (report.hypotheses.length > 0) {
    sections.push(
      [
        "## Гипотезы",
        ...report.hypotheses.map((h) => `- ${h.claim} (${refs(h.refs)})\n  Проверка: ${h.check}`),
      ].join("\n"),
    );
  }
  if (report.questions.length > 0) {
    sections.push(["## Вопросы", ...report.questions.map((q) => `- ${q}`)].join("\n"));
  }
  sections.push(`## Действие\n${report.action}`);
  sections.push(`Инцидент: \`${report.incidentKey}\`\n\n${marker}`);

  return sections.join("\n\n") + "\n";
}

// event:e1 → e1. Нет события в evidence — пустая строка, и валидация вернёт EVENT_EVIDENCE_REQUIRED
function eventIdFrom(evidence: Evidence[]): string {
  const event = evidence.find((e) => e.kind === "event" && e.id.startsWith("event:"));
  return event ? event.id.slice("event:".length) : "";
}

function toResult(issue: Issue): PublishIssueResult {
  return { issueUrl: issue.html_url, issueNumber: issue.number };
}
