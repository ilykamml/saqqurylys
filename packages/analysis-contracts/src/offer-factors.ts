import { z } from "zod";
import { RISK_CRITERIA } from "./scoring.js";
import type { AnalysisScope, EvidenceCitation, EvidenceFragment, VerifiedRiskFact } from "./types.js";
import { readStructuredFacts } from "./structured-facts.js";

/** Source-page policy only, never proof that a listing belongs to a particular project. */
export function krishaHousingPageKind(value: string | null): "catalogue" | "listing" | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["krisha.kz", "www.krisha.kz"].includes(url.hostname) || url.username || url.password) return;
    if (/^\/(?:kz\/)?complex\/show\/[^/]+\/[^/]+\/?$/u.test(url.pathname)) return "catalogue";
    if (/^\/a\/show\/[1-9]\d{0,11}\/?$/u.test(url.pathname)) return "listing";
  } catch { /* A malformed URL is not native source evidence. */ }
}

/** A quoted zero is not payment merely because the clause also says "paid" or uses an imperative. */
function hasNonzeroPaymentAmount(text: string): boolean {
  const amount = text.match(/(\d[\d\s.,]*)\s*(?:(?:тыс|млн|млрд)\.?\s*)?(?:₸|тенге|теңге|тг|kzt|%)/iu);
  return !amount || Number(amount[1]!.replace(/\s/gu, "").replace(",", ".")) > 0;
}

/** Exact payment clauses only; a booking invitation next to an apartment price is not payment. */
export function findDirectPaymentOffer(text: string): { quote: string; start: number; end: number } | undefined {
  const paymentTermsPattern = /^(?:(?:с|при|минимальн\S*)\s+)?(?:первоначальн\S*\s+взнос\S*|предоплат\S*|депозит\S*|бастапқы\s+жарна|алғашқы\s+жарна)\s*[:—–-]?\s*(?:от\s+)?(\d[\d\s.,]*)\s*(?:(?:тыс|млн|млрд)\.?\s*)?(?:%|₸|тенге|теңге|тг|kzt)(?=$|[^\p{L}])/iu;
  const affirmativePattern = /^\s+можно\s+(?:зафиксировать|приобрести|купить|забронировать|оформить)(?=\s|$)/iu;
  let archivedUntil = 0;
  // A physical line break may wrap a condition; a sentence or paragraph break may not.
  for (const match of text.matchAll(/[\s\S]+?(?:(?:[;!?]|(?<!тыс|млн|млрд)\.)[»”"]?(?=\s|$)|\r?\n[^\S\r\n]*\r?\n|$)/giu)) {
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    let context = text.slice(Math.max(matchStart, archivedUntil), matchEnd).trim();
    if (!context) continue;
    // Explicit inactive context follows its quoted block across sentence and line boundaries.
    const inactive = context.match(/(?:архивн\S*|завершивш\S*|завершенн\S*|истекш\S*)\s+(?:предложени\S*|акци\S*)|(?:предложени\S*|акци\S*)\s+(?:завершил\S*|истекл\S*|действовал\S*)/iu);
    if (inactive) {
      const opening = context.slice(inactive.index).match(/[«“"]/u);
      if (!opening) continue;
      const openingAt = text.indexOf(context, Math.max(matchStart, archivedUntil)) + inactive.index! + opening.index!;
      const closing = opening[0] === "«" ? "»" : opening[0] === "“" ? "”" : '"';
      const closingAt = text.indexOf(closing, openingAt + 1);
      archivedUntil = closingAt < 0 ? text.length : closingAt + 1;
      context = text.slice(archivedUntil, Math.max(archivedUntil, matchEnd)).trim();
      if (!context) continue;
    }
    const contextStart = text.indexOf(context, Math.max(matchStart, archivedUntil));
    let consumedUntil = 0;
    for (const line of context.matchAll(/[^\n]+/gu)) {
      const lineStart = line.index ?? 0;
      if (lineStart < consumedUntil || !line[0].trim()) continue;
      const starts = [lineStart];
      for (const comma of line[0].matchAll(/,(?=\s*(?:(?:первоначальн\S*\s+взнос|предоплат\S*|депозит\S*|бастапқы\s+жарна|алғашқы\s+жарна)|(?:но|однако)\s+(?:внесите|оплатите|перечислите|төлеңіз|аударыңыз|енгізіңіз)))/giu)) {
        starts.push(lineStart + (comma.index ?? 0) + 1);
      }

      for (const candidateStart of starts) {
        const clauseStart = candidateStart + (context.slice(candidateStart).search(/\S/u));
        const remaining = context.slice(clauseStart);
        const paymentTerms = remaining.match(paymentTermsPattern);
        const postTerms = paymentTerms ? remaining.slice(paymentTerms[0].length) : "";
        const affirmative = paymentTerms && postTerms.match(affirmativePattern);
        const localPrefix = context.slice(Math.max(context.lastIndexOf(",", clauseStart - 1), context.lastIndexOf(";", clauseStart - 1)) + 1, clauseStart);
        if (paymentTerms && /(?:^|\s)(?:не|нет|без|жоқ|емес)(?=$|[^\p{L}])/iu.test(localPrefix)) continue;
        if (paymentTerms && /^\s*,?\s*(?:(?:но|однако|а|бірақ)\s+)?(?:не|нет|без|жоқ|емес|отсутств\S*|можно\s+(?:было|ли)|(?:внес(?:ла|ли|ено|ен|ена)?|оплатил(?:а|и)?|оплачен(?:а|о|ы)?|перечислил(?:а|и)?|купил(?:а|и)?)(?=$|[^\p{L}]))/iu.test(postTerms)) continue;
        let clauseEnd = lineStart + line[0].length;
        const termsEnd = clauseStart + (paymentTerms?.[0].length ?? 0) +
          (/^при\s/iu.test(remaining) ? affirmative?.[0].length ?? 0 : 0);
        if (termsEnd > clauseEnd) {
          const nextLine = context.indexOf("\n", termsEnd);
          clauseEnd = nextLine < 0 ? context.length : nextLine;
        }
        const nextClauseStart = starts.find(start => start > candidateStart);
        if (nextClauseStart !== undefined && nextClauseStart - 1 < clauseEnd) {
          clauseEnd = nextClauseStart - 1;
        }
        const clause = context.slice(clauseStart, clauseEnd).trim();
        if (clause.length > 1_200) continue;
        const safetyStart = Math.max(context.lastIndexOf(",", clauseStart - 1), context.lastIndexOf(";", clauseStart - 1)) + 1;
        let safetyEnd = context.length;
        for (const comma of context.matchAll(/,/gu)) {
          const position = comma.index ?? 0;
          if (position > clauseEnd && !/\d,\d/u.test(context.slice(position - 1, position + 1))) {
            safetyEnd = position;
            break;
          }
        }
        const safetyContext = paymentTerms ? context.slice(safetyStart, safetyEnd) : clause;
        if (/бесплатн|тегін|предупрежд|остерег|запрещ|цитат|(?:написал|сообщил|пример)\S*\s/iu.test(safetyContext)) continue;
        if (paymentTerms && /(?:^|\s)(?:(?:если|бы)(?=\s|$)|можно\s+(?:было|ли)(?=\s|$))/iu.test(safetyContext)) continue;
        if (paymentTerms && /(?:^|\s)(?:вн[её]с(?:ла|ли|ло)?|вносил[аио]?|оплатил[аио]?|перечислил[аио]?|купил[аио]?|приобр[её]л(?:а|и|о)?|приобретал[аио]?)(?=$|[^\p{L}])/iu.test(localPrefix)) continue;
        const imperative = clause.match(/(?:^|[^\p{L}])(?:внесите|оплатите|перечислите|төлеңіз|аударыңыз|енгізіңіз)(?=$|[^\p{L}])/iu);
        const monetary = /\d[\d\s.,]*(?:(?:тыс|млн|млрд)\.?\s*)?(?:₸|тенге|теңге|тг|kzt|%)|первоначальн\S*\s+взнос|предоплат|денежн\S*\s+(?:средств|перевод)|ақша|төлем|жарна/iu.test(clause);
        const paidBooking = clause.match(/платн\S*\s+брон|ақылы\s+брон|брон\S*\s+(?:квартир\S*\s+)?(?:—|-|:)?\s*\d[\d\s.,]*(?:(?:тыс|млн|млрд)\.?\s*)?(?:₸|тенге|теңге|тг|kzt)/iu);
        const affirmativeCondition = !/^при\s/iu.test(clause) || affirmative;
        const explicitTerms = paymentTerms && affirmativeCondition && Number(paymentTerms[1]!.replace(/\s/gu, "").replace(",", ".")) > 0;
        const negationContext = explicitTerms
          ? clause.replace(/(?:оставш\S*\s+сумм\S*|остат\S*\s+платеж\S*)\s+не\s+оплачивать\s+ежемесячно/giu, "")
          : clause;
        if (/(?:^|\s)(?:не|нет|без|жоқ|емес)(?=$|[^\p{L}])|отсутств\S*|(?:брон\S*|брондау)\s+(?:бесплатн\S*|тегін)/iu.test(negationContext)) continue;
        if (paymentTerms && /(?:^|\s)(?:ранее|раньше|вчера|в прошлом)\b/iu.test(clause)) continue;
        const directPayment = imperative && monetary && hasNonzeroPaymentAmount(clause.slice(imperative.index));
        const bookingPayment = paidBooking && hasNonzeroPaymentAmount(clause.slice(paidBooking.index));
        if (!directPayment && !bookingPayment && !explicitTerms) continue;
        const start = contextStart + clauseStart;
        return { quote: clause, start, end: start + clause.length };
      }
    }
  }
  return undefined;
}

/** A current housing sales invitation, not a native ID, a brand slogan or technical metadata. */
export function findDirectHousingOffer(text: string): { quote: string; start: number; end: number } | undefined {
  if (/^\s*(?:\{|\[)/u.test(text)) return;
  const payment = findDirectPaymentOffer(text);
  if (payment) return payment;
  for (const segment of new Intl.Segmenter("ru", { granularity: "sentence" }).segment(text)) {
    const quote = segment.segment.trim();
    if (!quote || quote.length > 1_200 ||
      /(?:^|[^\p{L}])(?:не|нет|если|цитата|предупреждение|запрещено|жоқ)(?=$|[^\p{L}])|сатылмай|сатпай|алмай|тыйым|архивн|заверш[её]н|ист[её]к/iu.test(quote)) continue;
    const directSale = /(?:купите|приобретайте|прода[её]м|продажа)\s+(?:[\p{L}-]+\s+){0,2}квартир[\p{L}]*|квартир[\p{L}]*\s+(?:в\s+продаже|на\s+продажу)|открыт[\p{L}]*\s+продаж[\p{L}]*\s+квартир[\p{L}]*/iu.test(quote);
    const purchaseTerms = /услови[\p{L}]*\s+(?:покупк[\p{L}]*|приобретени[\p{L}]*)\s+квартир[\p{L}]*|пәтер[\p{L}]*\s+сатып\s+ал(?:удың|уға|у|ыңыз)(?!\p{L})/iu.test(quote);
    const availability = /^доступны\s+квартиры(?=$|[^\p{L}])/iu.test(quote);
    if (!directSale && !availability && !(purchaseTerms && /узнайте|звоните|обращайтесь|хабарласыңыз/iu.test(quote))) continue;
    const start = segment.index + segment.segment.indexOf(quote);
    return { quote, start, end: start + quote.length };
  }
  return undefined;
}

/** Recognizes only unambiguous first-party advertisement evidence. All other cases remain unknown, not refuted. */
export function deriveVerifiedOfferFactors(input: { materialKind: string; projectStage: string; bindingVerified: boolean; scope: AnalysisScope; fragments: readonly EvidenceFragment[] }): VerifiedRiskFact[] {
  if (!input.bindingVerified || input.materialKind !== "advertisement") return [];
  const first = input.fragments.find((fragment) => fragment.text.trim());
  if (!first) return [];
  const result: VerifiedRiskFact[] = [];
  if (input.projectStage === "construction" || input.projectStage === "paused" || input.projectStage === "not_commissioned") {
    const status = readStructuredFacts({ sourceId: "", contentType: "application/json", extractionVersion: first.extractionVersion, text: first.text })
      .flatMap(section => section.rows).find(row => row.key === "stateText");
    const statusStart = status ? first.text.indexOf(status.value) : -1;
    const start = statusStart >= 0 ? statusStart : first.text.search(/\S/u);
    const quote = statusStart >= 0 ? status!.value.slice(0, 500) : first.text.slice(start, Math.min(first.text.length, start + 500));
    result.push({ factor: "R3", state: "confirmed", criterion: RISK_CRITERIA.R3, verifiedBy: "deterministic", scope: input.scope, evidence: [{ evidenceId: first.id, sourceVersionId: first.sourceVersionId, quote, start, end: start + quote.length }], explanation: input.projectStage === "not_commissioned" ? "Сохранена реклама жилья. По правилу сервиса: фактическая дата сдачи в КЖК не указана; объект для оценки считается не сданным." : "Сохранена реклама жилья, привязанная к подтвержденному объекту на стадии строительства или приостановки.", details: { materialKind: input.materialKind, projectStage: input.projectStage } });
  }
  let offer: EvidenceCitation | undefined;
  for (const fragment of input.fragments) {
    const structured = readStructuredFacts({ sourceId: "", contentType: "application/json", extractionVersion: fragment.extractionVersion, text: fragment.text })
      .flatMap(section => section.rows).find(row => row.key === "payment_offer" && findDirectPaymentOffer(row.value));
    if (structured) {
      const quote = structured.quotes.find(quote => fragment.text.includes(quote));
      if (quote) {
        const start = fragment.text.indexOf(quote);
        offer = { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end: start + quote.length };
      }
    } else if (!fragment.text.trimStart().startsWith("{") && !fragment.text.trimStart().startsWith("[")) {
      const literal = findDirectPaymentOffer(fragment.text);
      if (literal) offer = { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, ...literal };
    }
    if (offer) break;
  }
  if (offer) result.push({ factor: "R2", state: "confirmed", criterion: RISK_CRITERIA.R2, verifiedBy: "deterministic", scope: input.scope, evidence: [offer], explanation: "В подтвержденной рекламе есть буквальное предложение внесения денег или платного бронирования. Это отдельный фактор проверки, не вывод о незаконности.", details: { verificationMethod: "literal_first_party_payment_offer_v1" } });
  return result;
}
const nativeSaleMetadataSchema = z.object({
  nativeId: z.string(),
  section: z.string(),
  category: z.string(),
  active: z.boolean(),
  storage: z.string(),
}).passthrough();
const nativeListingMetadataSchema = z.object({
  sourceUrl: z.string(),
  provenance: z.array(z.unknown()),
}).passthrough();
const nativeListingProvenanceSchema = z.object({
  sourceUrl: z.string(),
  locator: z.string(),
  quote: z.unknown(),
}).passthrough();

/** A current Krisha apartment-sale listing on an unfinished object is a concrete R2 offer, not proof of payment or a violation. An image ad alone is insufficient. */
export function deriveNativeApartmentSaleOffer(input: {
  uncommissionedScope: boolean;
  materialId: string;
  materialVersionId: string;
  materialUrl: string;
  selectedSourceUrl: string;
  sourceUrlMatches: boolean;
  nativeSale: unknown;
  listing: unknown;
  scope: AnalysisScope;
  fragments: readonly EvidenceFragment[];
}): VerifiedRiskFact | undefined {
  if (!input.uncommissionedScope || krishaHousingPageKind(input.materialUrl) !== "listing") return;
  const saleResult = nativeSaleMetadataSchema.safeParse(input.nativeSale);
  const listingResult = nativeListingMetadataSchema.safeParse(input.listing);
  if (!saleResult.success || !listingResult.success || !input.sourceUrlMatches) return;
  const sale = saleResult.data, listing = listingResult.data;
  if (sale.section !== "prodazha" || sale.category !== "kvartiry" || sale.active !== true || sale.storage !== "live" ||
    krishaHousingPageKind(listing.sourceUrl) !== "listing") return;
  let path: string;
  try {
    path = new URL(input.selectedSourceUrl).pathname.replace(/\/$/u, "");
  } catch {
    return;
  }
  if (path !== `/a/show/${sale.nativeId}`) return;
  const nativeUrl = listing.sourceUrl;
  const nativeFields = [["id", sale.nativeId], ["sectionAlias", "prodazha"], ["categoryAlias", "kvartiry"]] as const;
  if (!nativeFields.every(([key, value]) => listing.provenance.some((entry) => {
    const provenance = nativeListingProvenanceSchema.safeParse(entry);
    return provenance.success && provenance.data.sourceUrl === nativeUrl
      && provenance.data.locator === `json:window.data.advert.${key}` && provenance.data.quote === value;
  }))) return;
  const fragment = input.fragments.find((candidate) => candidate.text.includes(nativeUrl));
  if (!fragment) return;
  const start = fragment.text.indexOf(nativeUrl);
  return {
    factor: "R2",
    state: "confirmed",
    criterion: RISK_CRITERIA.R2,
    verifiedBy: "deterministic",
    scope: input.scope,
    evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: nativeUrl, start, end: start + nativeUrl.length }],
    explanation: "Сохранено действующее нативное объявление о продаже квартиры, связанное с этим объектом. Это предложение продажи, не подтверждение внесения или получения денег.",
    details: {
      verificationMethod: "selected_native_apartment_sale_offer_v1",
      nativeId: sale.nativeId,
      materialId: input.materialId,
      materialVersionId: input.materialVersionId,
      sourceUrl: input.selectedSourceUrl,
      section: "prodazha",
      category: "kvartiry",
      storage: "live",
    },
  };
}
