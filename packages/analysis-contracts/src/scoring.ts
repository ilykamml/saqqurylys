import { RULES_VERSION } from "./types.js";
import type { RiskAssessment, RiskFactorId, VerifiedRiskFact } from "./types.js";

export const RISK_WEIGHTS: Readonly<Record<RiskFactorId, number>> = Object.freeze({ R1: 35, R2: 25, R3: 10, R4: 15, R5: 10, R6: 5 });
export const RISK_CRITERIA: Readonly<Record<RiskFactorId, string>> = Object.freeze({
  R1: "all_applicable_legal_routes_absent",
  R2: "direct_payment_offer",
  R3: "construction_advertising",
  R4: "verified_collective_appeal",
  R5: "comparable_progress_gap",
  R6: "documented_material_delay_or_idle",
});

function assertConfirmed(fact: VerifiedRiskFact): void {
  if (fact.verifiedBy !== "deterministic" && fact.verifiedBy !== "human") throw new Error(`${fact.factor}: a model hypothesis is not a verified factor`);
  if (fact.criterion !== RISK_CRITERIA[fact.factor]) throw new Error(`${fact.factor}: unrecognized verification criterion`);
  if (!fact.evidence.length || fact.evidence.some((entry) => !entry.quote.trim() || entry.end <= entry.start)) throw new Error(`${fact.factor}: exact evidence is required`);
  const details = fact.details ?? {};
  if (fact.factor === "R1") {
    const applicable = details.applicableRoutes;
    const absent = details.absentRoutes;
    if (!Array.isArray(applicable) || applicable.length === 0 || !Array.isArray(absent) || !applicable.every((route) => typeof route === "string" && absent.includes(route)) || details.alternativeBasisChecked !== true) {
      throw new Error("R1 requires established absence of every applicable legal route, including alternative bases; an empty registry search is insufficient");
    }
  }
  if (fact.factor === "R4") {
    const count = details.participantCount;
    const minimum = details.minimumParticipantCount;
    const collectiveCount = typeof count === "number" && Number.isInteger(count) && count >= 2
      || count == null && typeof minimum === "number" && Number.isInteger(minimum) && minimum >= 2
        && details.participantCountBasis === "explicit_collective_appeal";
    if (details.verifiedCollective !== true || !collectiveCount) throw new Error("R4 requires a verified collective appeal, not comments or reposts");
  }
  if (fact.factor === "R5") {
    const advertised = details.advertisedReadyPercent;
    const observed = details.observedReadyPercent;
    if (details.comparable !== true || typeof advertised !== "number" || !Number.isFinite(advertised) || typeof observed !== "number" || !Number.isFinite(observed) || advertised < 0 || advertised > 100 || observed < 0 || observed > 100 || Math.abs(advertised - observed) < 20 || typeof details.comparisonBasis !== "string" || !details.comparisonBasis.trim() || typeof details.advertisedAt !== "string" || !Number.isFinite(Date.parse(details.advertisedAt)) || typeof details.observedAt !== "string" || !Number.isFinite(Date.parse(details.observedAt))) throw new Error("R5 requires a gap of at least 20 percentage points on comparable dates and measurement bases");
  }
  if (fact.factor === "R6") {
    const standstill = details.verificationMethod === "selected_documented_standstill_v1";
    const documented = typeof details.materialityBasis === "string" && !!details.materialityBasis.trim();
    if (standstill) {
      if (!documented || details.temporal !== "current_at_source_date" || typeof details.observationAt !== "string" ||
        !Number.isFinite(Date.parse(details.observationAt)) || !Array.isArray(details.lineage) || !details.lineage.length ||
        "idleDays" in details || "delayDays" in details) throw new Error("R6 standstill requires exact dated source evidence and materiality, not invented duration");
    } else if (!documented || !((typeof details.delayDays === "number" && Number.isFinite(details.delayDays) && details.delayDays > 0) ||
      (typeof details.idleDays === "number" && Number.isFinite(details.idleDays) && details.idleDays > 0))) {
      throw new Error("R6 requires documented delay or idle time with an explicit materiality basis");
    }
  }
}

/** Only trusted machine or human verification enters this calculation. Unknown contributes zero, never a claim of safety. */
export function scoreRisk(facts: readonly VerifiedRiskFact[], rulesVersion = RULES_VERSION): RiskAssessment {
  const byFactor = new Map<RiskFactorId, VerifiedRiskFact>();
  for (const fact of facts) {
    if (!Object.hasOwn(RISK_WEIGHTS, fact.factor)) throw new Error("Unknown risk factor");
    if (byFactor.has(fact.factor)) throw new Error(`${fact.factor}: duplicate factor; resolve verification before scoring`);
    if (fact.state === "confirmed") assertConfirmed(fact);
    byFactor.set(fact.factor, fact);
  }
  const factors = (Object.keys(RISK_WEIGHTS) as RiskFactorId[]).map((id) => {
    const fact = byFactor.get(id);
    return { id, weight: RISK_WEIGHTS[id], state: fact?.state ?? "unknown", evidence: fact?.evidence ?? [], explanation: fact?.explanation ?? "Данных для проверки этого фактора недостаточно." };
  });
  const score = Math.min(100, factors.reduce((sum, fact) => sum + (fact.state === "confirmed" ? fact.weight : 0), 0));
  const criticalPair = byFactor.get("R1")?.state === "confirmed" && byFactor.get("R2")?.state === "confirmed";
  const zone = score < 25 ? "green" : score >= 60 && criticalPair ? "red" : "yellow";
  return { rulesVersion, score, zone, factors, unknownFactors: factors.filter((factor) => factor.state === "unknown").map((factor) => factor.id), label: "Приоритет проверки, не оценка качества компании" };
}
