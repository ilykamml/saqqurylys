import { RISK_CRITERIA } from "./scoring.js";
import type { AnalysisScope, EvidenceCitation, EvidenceFragment, VerifiedRiskFact } from "./types.js";
import { dateRange, validateEvidenceCitation } from "./validation.js";

/** A current, identity-verified source assertion, not a project deadline/revision row. */
export interface OverdueCompletionCard {
  sourceVersionId: string;
  scope: AnalysisScope;
  plannedCompletion: {
    /** Canonical YYYY-MM-DD, YYYY-MM, YYYY-Qn or YYYY; retain the source precision. */
    value: string;
    evidence: EvidenceCitation;
  } | null;
  actualCompletion:
    | { state: "absent" }
    | { state: "present"; value: string; evidence: EvidenceCitation }
    | { state: "unavailable" };
}

const CALENDAR_DAY_MS = 86_400_000;

function sameScope(left: AnalysisScope, right: AnalysisScope): boolean {
  return left.projectId === right.projectId
    && left.partIds.every(value => right.partIds.includes(value)) && right.partIds.every(value => left.partIds.includes(value))
    && left.companyBins.every(value => right.companyBins.includes(value)) && right.companyBins.every(value => left.companyBins.includes(value));
}

/** Inclusive calendar-day endpoints in UTC, without Date.UTC's special handling of years 0–99. */
function completionRange(value: string): [number, number] | null {
  const match = /^(\d{4})(?:-(?:(\d{2})(?:-(\d{2}))?|Q([1-4])))?$/u.exec(value);
  if (!match || Number(match[1]) === 0) return null;
  const year = Number(match[1]);
  const month = match[2] === undefined ? null : Number(match[2]);
  if (month !== null && (month < 1 || month > 12)) return null;
  if (match[3] !== undefined) {
    const range = dateRange(value);
    return range ? [range[0], range[0]] : null;
  }
  const quarter = match[4] === undefined ? null : Number(match[4]);
  const firstMonth = month ?? (quarter === null ? 1 : quarter * 3 - 2);
  const lastMonth = month ?? (quarter === null ? 12 : quarter * 3);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = lastMonth === 2 ? (leapYear ? 29 : 28) : [4, 6, 9, 11].includes(lastMonth) ? 30 : 31;
  const start = dateRange(`${match[1]}-${String(firstMonth).padStart(2, "0")}-01`);
  const end = dateRange(`${match[1]}-${String(lastMonth).padStart(2, "0")}-${lastDay}`);
  return start && end ? [start[0], end[0]] : null;
}

export function overdueDeadlineEnd(value: string): string | null {
  const range = completionRange(value);
  return range ? new Date(range[1]).toISOString().slice(0, 10) : null;
}

function citationKey(citation: EvidenceCitation): string {
  return JSON.stringify([citation.sourceVersionId, citation.evidenceId, citation.start, citation.end, citation.quote]);
}

/**
 * Calendar R6 only: a fully elapsed planned range and explicitly absent actual date suffice.
 * Callers supply all current selected cards for the exact scope, with verified identity,
 * normalized actual-date state and public evidence from the selected extraction versions.
 * Missing/invalid actual data must be "unavailable", never inferred "absent".
 * Returns [] for an unestablished calendar decision, not a finding of safety.
 */
export function deriveVerifiedOverdueFactors(input: {
  asOf: string;
  bindingVerified: boolean;
  scope: AnalysisScope;
  cards: readonly OverdueCompletionCard[];
  fragments: readonly EvidenceFragment[];
}): VerifiedRiskFact[] {
  if (!input.bindingVerified || !input.scope.projectId || !/^\d{4}-\d{2}-\d{2}$/u.test(input.asOf)) return [];
  const today = completionRange(input.asOf);
  if (!today) return [];
  const cards = input.cards.filter(card => sameScope(card.scope, input.scope));
  // Also inspect cards without a planned date: another source's actual date is counterevidence.
  // Missing fields alone neither establish absence nor contradict another card's explicit absence.
  if (cards.some(card => card.actualCompletion.state === "present") || !cards.some(card => card.actualCompletion.state === "absent")) return [];

  const assertions = new Map<string, {
    sourceVersionId: string;
    value: string;
    rangeStart: string;
    deadlineEnd: string;
    end: number;
    evidence: EvidenceCitation[];
  }>();
  const citations = new Map<string, EvidenceCitation>();
  for (const card of cards) {
    const planned = card.plannedCompletion;
    if (!planned) continue;
    const range = completionRange(planned.value);
    if (!range || planned.evidence.sourceVersionId !== card.sourceVersionId || validateEvidenceCitation(planned.evidence, input.fragments)) continue;
    // Do not pick an earlier convenient date from a current/future alternative.
    if (range[1] >= today[0]) return [];
    const rangeStart = new Date(range[0]).toISOString().slice(0, 10);
    const deadlineEnd = new Date(range[1]).toISOString().slice(0, 10);
    const key = JSON.stringify([card.sourceVersionId, planned.value]);
    let assertion = assertions.get(key);
    if (!assertion) {
      assertion = { sourceVersionId: card.sourceVersionId, value: planned.value, rangeStart, deadlineEnd, end: range[1], evidence: [] };
      assertions.set(key, assertion);
    }
    const evidenceKey = citationKey(planned.evidence);
    if (!assertion.evidence.some(evidence => citationKey(evidence) === evidenceKey)) assertion.evidence.push(planned.evidence);
    citations.set(evidenceKey, planned.evidence);
  }
  if (!assertions.size) return [];
  const plannedAssertions = [...assertions.values()].sort((left, right) => left.end - right.end || left.value.localeCompare(right.value) || left.sourceVersionId.localeCompare(right.sourceVersionId));
  const latest = plannedAssertions[plannedAssertions.length - 1]!;
  const deadlineDisagreement = new Set(plannedAssertions.map(assertion => `${assertion.rangeStart}/${assertion.deadlineEnd}`)).size > 1;
  const materialityBasis = "Плановый срок истёк, фактическая дата сдачи отсутствует; этого достаточно для календарной просрочки по правилу 5127.";
  return [{
    factor: "R6", state: "confirmed", verifiedBy: "deterministic", criterion: RISK_CRITERIA.R6,
    scope: { projectId: input.scope.projectId, partIds: [...input.scope.partIds], companyBins: [...input.scope.companyBins] },
    evidence: [...citations.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, citation]) => citation),
    explanation: deadlineDisagreement
      ? "Источники расходятся в плановых сроках, но все подтверждённые сроки истекли, а фактическая дата сдачи отсутствует. Минимальная просрочка рассчитана от самого позднего срока; официальное изменение срока не установлено."
      : "Подтверждённый плановый срок истёк, фактическая дата сдачи для того же объекта и состава частей отсутствует.",
    details: {
      verificationMethod: "verified_calendar_overdue_v1",
      asOf: input.asOf,
      plannedCompletion: latest.value,
      deadlineEnd: latest.deadlineEnd,
      actualCommissioningDate: null,
      delayDays: (today[0] - latest.end) / CALENDAR_DAY_MS,
      materialityBasis,
      deadlineDisagreement,
      // These are independent source assertions, never an inferred official revision chain.
      plannedAssertions: plannedAssertions.map(({ end: _end, ...assertion }) => assertion),
      sourceVersionIds: [...new Set(cards.map(card => card.sourceVersionId))].sort(),
    },
  }];
}
