import { RISK_CRITERIA } from "./scoring.js";
import type { AnalysisScope, EvidenceCitation, EvidenceFragment, VerifiedRiskFact } from "./types.js";

/** Recognizes only unambiguous first-party advertisement evidence. All other cases remain unknown, not refuted. */
export function deriveVerifiedOfferFactors(input: { materialKind: string; projectStage: string; bindingVerified: boolean; scope: AnalysisScope; fragments: readonly EvidenceFragment[] }): VerifiedRiskFact[] {
  if (!input.bindingVerified || input.materialKind !== "advertisement") return [];
  const first = input.fragments.find((fragment) => fragment.text.trim());
  if (!first) return [];
  const result: VerifiedRiskFact[] = [];
  if (input.projectStage === "construction" || input.projectStage === "paused") {
    const start = first.text.search(/\S/u);
    const quote = first.text.slice(start, Math.min(first.text.length, start + 500));
    result.push({ factor: "R3", state: "confirmed", criterion: RISK_CRITERIA.R3, verifiedBy: "deterministic", scope: input.scope, evidence: [{ evidenceId: first.id, sourceVersionId: first.sourceVersionId, quote, start, end: start + quote.length }], explanation: "Сохранена реклама жилья, привязанная к подтвержденному объекту на стадии строительства или приостановки.", details: { materialKind: input.materialKind, projectStage: input.projectStage } });
  }
  let offer: EvidenceCitation | undefined;
  for (const fragment of input.fragments) {
    for (const match of fragment.text.matchAll(/[^\n]+?(?:[.!?](?=\s|$)|\n|$)/gu)) {
      const clause = match[0].trim();
      if (!clause || clause.length > 1_200) continue;
      // Negation, warnings and attributed examples are not a verified direct offer.
      if (/(?:^|\s)(?:не|нет|без)(?=\s)|бесплатн|предупрежд|остерег|запрещ|цитат|(?:написал|сообщил|пример)\S*\s/iu.test(clause)) continue;
      const imperative = /(?:^|[^\p{L}])(?:внесите|оплатите|перечислите|забронируйте|төлеңіз|аударыңыз|енгізіңіз)(?=$|[^\p{L}])/iu.test(clause);
      const monetary = /\d[\d\s.,]*(?:₸|тенге|теңге|тг|kzt|%)|первоначальн\S*\s+взнос|предоплат|денежн\S*\s+(?:средств|перевод)|ақша|төлем|жарна/iu.test(clause);
      const paidBooking = /платн\S*\s+брон|ақылы\s+брон|брон\S*\s+(?:квартир\S*\s+)?(?:—|-|:)?\s*\d[\d\s.,]*(?:₸|тенге|теңге|тг|kzt)/iu.test(clause);
      if (!(imperative && monetary) && !paidBooking) continue;
      const start = (match.index ?? 0) + match[0].indexOf(clause);
      offer = { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: clause, start, end: start + clause.length };
      break;
    }
    if (offer) break;
  }
  if (offer) result.push({ factor: "R2", state: "confirmed", criterion: RISK_CRITERIA.R2, verifiedBy: "deterministic", scope: input.scope, evidence: [offer], explanation: "В подтвержденной рекламе есть буквальное предложение внесения денег или платного бронирования. Это отдельный фактор проверки, не вывод о незаконности.", details: { verificationMethod: "literal_first_party_payment_offer_v1" } });
  return result;
}
