import { RISK_CRITERIA } from "./scoring.js";
import { MAX_ARTICLE_QUOTATION_CHARACTERS, type AnalysisScope, type ArticleQuotationSelection, type EvidenceCitation, type EvidenceFragment, type SourceReadingContext, type SourceVersionInput, type VerifiedRiskFact } from "./types.js";
import { articleQuotationSpan, redactSensitiveText, sourceScopeIssues, validateEvidenceCitation } from "./validation.js";

export type CollectiveAppealSubject = {
  scope: AnalysisScope;
  bindingVerified: boolean;
  /** Confirmed current or former project names, not search suggestions. */
  projectNames: readonly string[];
  /** One confirmed label per scoped part, in the order of scope.partIds. */
  partNames: readonly string[];
};

/** Supplied by verified capture provenance, never inferred from a host, material kind or model claim. */
export type CollectiveAppealOrigin = {
  sourceVersionId: string;
  /** Authority records include official responses and court acts. */
  kind: "authority_record" | "public_original_appeal" | "firsthand_publication";
  verifiedBy: "deterministic" | "human";
  originalClaimKey: string;
};

export type CollectiveAppealInput = {
  subject: CollectiveAppealSubject;
  source: SourceVersionInput;
  materialVersionId: string;
  /** The selected original extraction; quotation supplements are admitted separately below. */
  extractionVersion: string;
  origin: CollectiveAppealOrigin | null;
};

type Passage = { text: string; start: number; end: number };
type Appeal = { passages: Passage[]; participantCount?: number };
const sentences = new Intl.Segmenter("ru", { granularity: "sentence" });
const collectiveAppeal = /(?:коллективн(?:ое|ого|ом|ому|ым|ая|ой|ую)|совместн(?:ое|ого|ом|ому|ым|ая|ой|ую))\s+(?:(?:публичн|письменн|открыт)\p{L}*\s+)?(?:обращени\p{L}*|заявлени\p{L}*|жалоб\p{L}*|петици\p{L}*)/iu;
const completedAppeal = /(?:подали|подано|подан[аоы]?|направили|направлено|направлен[аоы]?|отправили|отправлено|поступило|поступила|получено|получила|получил|зарегистрирован\p{L}*|рассмотрен\p{L}*|опубликовали|опубликован\p{L}*|подписали|подписано)/iu;
const futureAppeal = /(?:планиру\p{L}*|намерен\p{L}*|собира\p{L}*|готовят|готовится|готовим|призыва\p{L}*)[^.!?]{0,70}(?:подать|направить|обратиться|составить|подписать|обращени\p{L}*|заявлени\p{L}*|жалоб\p{L}*|петици\p{L}*)|(?:будет|будут|будем)\s+(?:подан\p{L}*|направлен\p{L}*|обращаться|подавать)/iu;
const deniedAppeal = /(?:не\s+(?:было\s+)?(?:подан\p{L}*|подали|направлен\p{L}*|направляли|поступ\p{L}*|получен\p{L}*|подписан\p{L}*)|обращени\p{L}*\s+не\s+было)/iu;
const separateAppeals = /индивидуальн\p{L}*\s+(?:обращени|заявлени|жалоб)|(?:отдельн\p{L}*|каждый\s+сво[её])\s+(?:обращени|заявлени|жалоб)|\d+\s+(?:отдельн\p{L}*\s+)?(?:обращений|заявлений|жалоб)/iu;
const buyers = /дольщик|покупател|вкладчик|пайщик|участник\p{L}*\s+долевого\s+строительств/iu;
const moneySubject = /привлечени\p{L}*[^.!?]{0,90}(?:денежн\p{L}*\s+средств|средств\s+(?:дольщик|покупател|граждан|вкладчик))|(?:возврат\p{L}*|вернуть|возместить)[^.!?]{0,60}(?:денег|деньги|денежн\p{L}*\s+средств|вложени\p{L}*)|финансиру\p{L}*[^.!?]{0,80}(?:за\s+сч[её]т\s+)?(?:денежн\p{L}*\s+)?средств\s+(?:дольщик|покупател|вкладчик)|(?:получени\p{L}*|взимани\p{L}*|передач\p{L}*)[^.!?]{0,50}(?:денежн\p{L}*\s+средств|денег)\s+(?:граждан|покупател|дольщик)|платн\p{L}*\s+брон\p{L}*|оплаченн\p{L}*\s+договор\p{L}*\s+бронировани/iu;
const maintenanceMoney = /(?:возврат\p{L}*|вернуть|сбор\p{L}*)[^.!?]{0,60}(?:денег|деньги|средств)[^.!?]{0,25}(?:на|за)\s+(?:текущ\p{L}*\s+)?(?:ремонт|паркинг|парковк|благоустройств|содержани)/iu;
const appealContent = /^(?:[«"“]\s*)?(?:в\s+(?:н[её]м|ней|этом\s+обращении|обращении|заявлении|жалобе|петиции)|авторы\s+обращения|заявители\s+(?:просят|требуют|сообщают)|они\s+(?:просят|требуют)\s+в\s+обращении)/iu;
const anaphoricProject = /(?:данн\p{L}*|эт\p{L}*)\s+(?:жил\p{L}*\s+комплекс\p{L}*|ЖК|дом\p{L}*|объект\p{L}*)/iu;

/** Infers publication origin, not appeal truth. Callers supply only the selected capture and admitted evidence. */
export function inferCollectiveAppealOrigin(input: { source: SourceVersionInput; reading?: SourceReadingContext; fragments: readonly EvidenceFragment[] }): CollectiveAppealOrigin | null {
  const { source, reading } = input;
  if (source.identityStatus !== "verified" || !["ready", "partial"].includes(source.extractionStatus)
    || reading && (reading.materialId !== source.materialId || reading.sourceVersionId !== source.id)) return null;
  let url: URL;
  try {
    url = new URL(source.sourceUrl ?? "");
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    if (reading?.sourceUrl && new URL(reading.sourceUrl).hostname !== url.hostname) return null;
  } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/^www\./u, "");
  const texts = reading ? [reading.text] : input.fragments.filter(fragment => fragment.materialId === source.materialId && fragment.sourceVersionId === source.id).map(fragment => fragment.text);
  if (!texts.some(text => text.trim())) return null;
  let kind: CollectiveAppealOrigin["kind"];
  if (host === "gov.kz" || host.endsWith(".gov.kz")) {
    kind = "authority_record";
  } else {
    const publisher = host.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const ownCorrespondent = new RegExp(`(?:переда[её]т|сообщает|пишет|рассказывает)\\s+(?:собственн\\p{L}*\\s+)?корреспондент\\p{L}*\\s+(?:издания\\s+)?${publisher}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])|(?:журналисты|корреспондент)\\s+${publisher}\\s+(?:выяснили|выяснил|встретились|встретился|побывали|побывал)`, "iu");
    const ownPublisher = new RegExp(`(?:переда[её]т|сообщает|разбирался|разбиралась)\\s+${publisher}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])`, "iu");
    const hasByline = Boolean(reading?.authors.some(author => author.trim() && !author.includes("://")));
    const firstPersonReporting = texts.some(text => text.split(/\r?\n[ \t]*\r?\n/u).some(item => {
      const passage = item.trim();
      return !/^[«"“]|со\s+ссылкой\s+на|по\s+материалам|перепечат|перепублик/iu.test(passage)
        && (ownCorrespondent.test(passage) || hasByline && ownPublisher.test(passage));
    }));
    if (!firstPersonReporting) return null;
    kind = "firsthand_publication";
  }
  // A first-person pronoun, petition genre or unverified channel name cannot establish original provenance.
  // Public original appeals remain supported by an explicitly verified origin supplied to the verifier.
  url.hash = "";
  return { sourceVersionId: source.id, kind, verifiedBy: "deterministic", originalClaimKey: `${kind}:${url.toString()}` };
}

function comparable(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/ё/gu, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function projectLabel(value: string): string {
  return comparable(value).replace(/^(?:мжк|жк|жилой комплекс|жилого комплекса)\s+/u, "");
}
function hasProject(text: string, subject: CollectiveAppealSubject): boolean {
  const value = ` ${comparable(text)} `;
  return subject.projectNames.some(name => { const label = projectLabel(name); return label.length > 0 && value.includes(` ${label} `); });
}
function hasOtherProject(text: string, subject: CollectiveAppealSubject): boolean {
  const markers = /(?<![\p{L}\p{N}])(?:М?ЖК|жил(?:ой|ого|ому|ом)\s+комплекс[ауе]?)(?![\p{L}\p{N}])\s*/giu;
  for (const marker of text.matchAll(markers)) {
    const tail = text.slice(marker.index! + marker[0].length);
    const quoted = /^[«"“]([^»"”\n]+)[»"”]/u.exec(tail);
    if (quoted) {
      if (!subject.projectNames.some(name => projectLabel(name) === projectLabel(quoted[1]!))) return true;
    } else if (/^\p{Lu}/u.test(tail)) {
      const value = `${comparable(tail)} `;
      if (!subject.projectNames.some(name => value.startsWith(`${projectLabel(name)} `))) return true;
    }
  }
  return false;
}
function partKeys(text: string): string[] {
  const result: string[] = [];
  const ordinal = (value: string): string => {
    const word = comparable(value);
    const roots = ["перв", "втор", "трет", "четверт", "пят", "шест", "седьм", "восьм", "девят", "десят"];
    const index = roots.findIndex(root => word.startsWith(root));
    if (index >= 0) return String(index + 1);
    const roman: Record<string, string> = { i: "1", ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10" };
    return roman[word] ?? word.replace(/\s+(?:я|ая|й|ой|го)$/u, "");
  };
  const phase = /(?<![\p{L}\p{N}])(\d+(?:[-\s]*(?:я|ая|й|ой|го))?|[ivx]+|перв\p{L}*|втор\p{L}*|трет\p{L}*|четверт\p{L}*|пят\p{L}*|шест\p{L}*|седьм\p{L}*|восьм\p{L}*|девят\p{L}*|десят\p{L}*)\s+очеред\p{L}*|очеред\p{L}*\s*№?\s*(\d+|[ivx]+)(?![\p{L}\p{N}])/giu;
  for (const match of text.matchAll(phase)) result.push(`phase:${ordinal(match[1] ?? match[2]!)}`);
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])(корпус[аеу]?|блок[аеу]?|секци[яиюе])\s*№?\s*[«"“]?([\p{L}\p{N}-]+)(?![\p{L}\p{N}])/giu)) {
    const kind = match[1]!.toLowerCase().startsWith("корпус") ? "building" : match[1]!.toLowerCase().startsWith("блок") ? "block" : "section";
    result.push(`${kind}:${comparable(match[2]!)}`);
  }
  return [...new Set(result)];
}
function supportsScope(text: string, subject: CollectiveAppealSubject): boolean {
  if (hasOtherProject(text, subject)) return false;
  const actual = partKeys(text);
  if (!subject.scope.partIds.length) return actual.length === 0;
  const expected = subject.partNames.flatMap(partKeys);
  return actual.every(part => expected.includes(part)) && subject.partNames.every(name => {
    const keys = partKeys(name);
    return keys.length ? keys.every(key => actual.includes(key)) : ` ${comparable(text)} `.includes(` ${comparable(name)} `);
  });
}
function eligible(input: CollectiveAppealInput): boolean {
  const { subject, source, origin } = input;
  if (!origin) return false;
  return Boolean(subject.bindingVerified && subject.scope.projectId && subject.projectNames.some(name => projectLabel(name))
    && subject.partNames.length === subject.scope.partIds.length && subject.partNames.every(name => name.trim())
    && input.materialVersionId.trim() && input.extractionVersion.trim() && source.identityStatus === "verified" && ["ready", "partial"].includes(source.extractionStatus)
    && sourceScopeIssues(subject.scope, source).length === 0 && origin.sourceVersionId === source.id
    && ["authority_record", "public_original_appeal", "firsthand_publication"].includes(origin.kind)
    && ["deterministic", "human"].includes(origin.verifiedBy) && origin.originalClaimKey.trim());
}
function matchesReading(input: CollectiveAppealInput, reading: SourceReadingContext): boolean {
  return reading.materialId === input.source.materialId && reading.sourceVersionId === input.source.id
    && reading.materialVersionId === input.materialVersionId && Boolean(reading.extractionVersion && reading.contentHash);
}
function span(text: string, start: number, end: number): Passage {
  const value = text.slice(start, end);
  const leading = value.length - value.trimStart().length;
  return { text: value.trim(), start: start + leading, end: end - (value.length - value.trimEnd().length) };
}

/** Resolves typography only inside an already-bound single-project source with a separately printed exact name.
 * This neither establishes project identity nor creates a reusable alias. Both spellings remain exact citations. */
function articleIdentity(text: string, input: CollectiveAppealInput): { subject: CollectiveAppealSubject; canonical?: Passage } {
  const subject = input.subject;
  if (input.source.scope.projectId !== subject.scope.projectId
    || input.source.subjects.some(item => item.type === "project" && item.id !== subject.scope.projectId)
    || !hasProject(text, subject)) return { subject };
  const latinLookalikes: Record<string, string> = { а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", і: "i" };
  const localNames: string[] = [];
  for (const match of text.matchAll(/(?:М?ЖК|жил(?:ой|ого|ому|ом)\s+комплекс[ауе]?)\s*[«"“]([^»"”\n]+)[»"”]/giu)) {
    const label = match[1]!;
    if (subject.projectNames.some(name => projectLabel(name) === projectLabel(label))) continue;
    if (!/\p{Script=Cyrillic}/u.test(label) || !/\p{Script=Latin}/u.test(label)) return { subject };
    const local = projectLabel(label).replace(/[авекмнорстухі]/gu, letter => latinLookalikes[letter]!);
    if (!subject.projectNames.some(name => /^[a-z\d ]+$/u.test(projectLabel(name)) && projectLabel(name) === local)) return { subject };
    localNames.push(label);
  }
  if (!localNames.length) return { subject };
  const resolved = { ...subject, projectNames: [...subject.projectNames, ...localNames] };
  if (hasOtherProject(text, resolved)) return { subject };
  // A quoted object description explicitly identifies the same object without importing the surrounding court claim.
  for (const match of text.matchAll(/по\s+объекту\s+[«"][^»"\n]+[»"]/giu)) {
    if (hasProject(match[0], subject)) return { subject: resolved, canonical: span(text, match.index!, match.index! + match[0].length) };
  }
  for (const item of sentences.segment(text)) {
    if (hasProject(item.segment, subject) && !hasOtherProject(item.segment, subject)) {
      return { subject: resolved, canonical: span(text, item.index, item.index + item.segment.length) };
    }
  }
  return { subject };
}
function isJointAppeal(text: string, origin: CollectiveAppealOrigin): boolean {
  if (futureAppeal.test(text) || deniedAppeal.test(text) || separateAppeals.test(text)) return false;
  const count = explicitParticipantCount(text);
  if (count !== undefined) return count >= 2;
  if (collectiveAppeal.test(text) && (completedAppeal.test(text) || origin.kind === "public_original_appeal")) return true;
  if (/(?:совместно|вместе)\s+(?:подали|направили|опубликовали|подписали)\s+(?:одно\s+|это\s+)?(?:обращение|заявление|жалобу|петицию)/iu.test(text)) return true;
  // One singular appeal explicitly attributed to its plural authors is joint authorship, not merely a plural noun.
  if (/(?:пишут|написали|заявили|сообщили)\s+в\s+(?:сво[её]м|их|совместном|коллективном)\s+(?:обращении|заявлении|письме)\s+(?:люди|дольщики|покупатели|вкладчики|жители)|(?:дольщики|покупатели|вкладчики|жители)\s+(?:пишут|написали)\s+в\s+сво[её]м\s+обращении/iu.test(text)) return true;
  if (/(?:просим|требуем|обращаемся)/iu.test(text) && /[,—–-]\s*обратились\s+(?:дольщики|покупатели|вкладчики|жители|участники\s+долевого\s+строительства)/iu.test(text)) return true;
  return origin.kind === "public_original_appeal" && /мы\s*,\s*(?:нижеподписавшиеся|дольщики|покупатели|вкладчики|жители)/iu.test(text) && /(?:просим|требуем|обращаемся)/iu.test(text);
}
function explicitParticipantCount(text: string): number | undefined {
  const expressions = [
    /(?<![\p{L}\p{N}])(\d+)\s+(?:человек|дольщик\p{L}*|заявител\p{L}*|подписант\p{L}*|покупател\p{L}*)\s+(?:подписали|подали|направили)\s+(?:это\s+|одно\s+)?(?:(?:коллективн\p{L}*|совместн\p{L}*)\s+)?(?:обращение|заявление|жалобу|петицию)/giu,
    /(?:обращение|заявление|жалобу|петицию)\s+подписал[аои]?\s+(\d+)\s+(?:человек|дольщик\p{L}*|заявител\p{L}*|покупател\p{L}*)/giu,
    /(?:под\s+(?:этим\s+)?(?:обращением|заявлением|жалобой|петицией)\s+подписал\p{L}*|число\s+подписантов\s*(?:составило|составляет|:))\s*(\d+)(?!\d)/giu,
  ];
  const counts: number[] = [];
  for (const expression of expressions) for (const match of text.matchAll(expression)) {
    if (/(?:более|менее|около|свыше|примерно|не\s+меньше|не\s+больше)\s*$/iu.test(text.slice(Math.max(0, match.index! - 30), match.index))) continue;
    const count = Number(match[1]);
    if (Number.isSafeInteger(count)) counts.push(count);
  }
  if (counts.some(count => count < 2)) return 1;
  return counts.length && counts.every(count => count === counts[0]) ? counts[0] : undefined;
}

/** Only local sentences and an explicitly referenced immediately preceding project paragraph may share context. */
function appeals(text: string, input: CollectiveAppealInput): Appeal[] {
  const identity = articleIdentity(text, input);
  const paragraphs = [...text.matchAll(/[^\r\n]+(?:\r?\n(?![ \t]*\r?\n)[^\r\n]+)*/gu)].map(match => {
    const passage = span(text, match.index!, match.index! + match[0].length);
    const items = [...sentences.segment(passage.text)].map(item => span(text, passage.start + item.index, passage.start + item.index + item.segment.length));
    return { passage, items };
  });
  const result: Appeal[] = [];
  for (let p = 0; p < paragraphs.length; p += 1) {
    const paragraph = paragraphs[p]!;
    for (let i = 0; i < paragraph.items.length; i += 1) {
      const event = paragraph.items[i]!;
      if (!isJointAppeal(event.text, input.origin!)) continue;
      const next = paragraph.items[i + 1];
      const nextCount = next ? explicitParticipantCount(next.text) : undefined;
      const options: Passage[][] = next && nextCount !== undefined ? [[event, next]] : [[event]];
      if (next && nextCount === undefined && appealContent.test(next.text)) options.push([event, next]);
      const previousParagraph = paragraphs[p - 1];
      if (input.origin!.kind === "public_original_appeal" && paragraph.passage.text.length <= 200 && collectiveAppeal.test(event.text) && paragraphs[p + 1]) {
        const nextParagraph = paragraphs[p + 1]!;
        if (nextParagraph.items[0]) options.push([event, nextParagraph.items[0]]);
      }
      for (const option of options) {
        const topic = option.map(item => item.text).join(" ");
        const anchors: (Passage | undefined)[] = [undefined];
        const previous = paragraph.items[i - 1];
        if (previous && !isJointAppeal(previous.text, input.origin!) && hasProject(previous.text, identity.subject)) anchors.push(previous);
        if (previousParagraph && anaphoricProject.test(event.text) && event.end - previousParagraph.passage.start <= 1_600) {
          const anchor = previousParagraph.items.find(item => hasProject(item.text, identity.subject));
          if (anchor) anchors.push(anchor);
        }
        for (const anchor of anchors) {
          const passages = anchor ? [anchor, ...option] : option;
          const context = text.slice(passages[0]!.start, passages.at(-1)!.end);
          if (!hasProject(passages.map(item => item.text).join(" "), identity.subject) || !supportsScope(context, identity.subject)
            || !moneySubject.test(topic) || maintenanceMoney.test(topic)
            || !(buyers.test(context) || /(?:на\s+строительств|за\s+квартир|в\s+строительств)/iu.test(topic))) continue;
          const participantCount = explicitParticipantCount(topic);
          if (participantCount !== undefined && participantCount < 2) continue;
          if (identity.canonical && !hasProject(passages.map(item => item.text).join(" "), input.subject)) passages.push(identity.canonical);
          result.push({ passages, ...(participantCount === undefined ? {} : { participantCount }) });
        }
      }
    }
  }
  return result.sort((left, right) => left.passages.reduce((sum, item) => sum + item.text.length, 0) - right.passages.reduce((sum, item) => sum + item.text.length, 0));
}

/** Proposes exact, rights-bounded quotations only. This never creates a trusted R4 from private source text. */
export function selectCollectiveAppealQuotations(input: CollectiveAppealInput & { reading: SourceReadingContext }): ArticleQuotationSelection[] {
  const { reading } = input;
  const policy = reading.quotationPolicy;
  if (!eligible(input) || !matchesReading(input, reading) || !policy || !Number.isFinite(policy.remainingCharacters) || policy.remainingCharacters <= 0) return [];
  const budget = Math.min(MAX_ARTICLE_QUOTATION_CHARACTERS, policy.maxCharacters, policy.remainingCharacters);
  for (const appeal of appeals(reading.text, input)) {
    if (appeal.passages.reduce((sum, item) => sum + item.text.length, 0) + Math.max(0, appeal.passages.length - 1) * 2 > budget) continue;
    const selections: ArticleQuotationSelection[] = appeal.passages.map(item => ({
      materialId: reading.materialId, materialVersionId: reading.materialVersionId, sourceVersionId: reading.sourceVersionId,
      extractionVersion: reading.extractionVersion, contentHash: reading.contentHash, quote: item.text,
    }));
    try {
      if (selections.every((item, index) => articleQuotationSpan(item, reading, input.subject.scope.companyBins).start === appeal.passages[index]!.start)) return selections;
    } catch { /* A private or inadmissible passage cannot be shortened into public evidence. */ }
  }
  return [];
}
function publicCitation(passage: Passage, input: CollectiveAppealInput, fragments: readonly EvidenceFragment[], reading?: SourceReadingContext): EvidenceCitation | null {
  for (const fragment of fragments) {
    if (fragment.materialId !== input.source.materialId || fragment.sourceVersionId !== input.source.id) continue;
    const start = fragment.text.indexOf(passage.text);
    if (start < 0 || redactSensitiveText(fragment.text, input.subject.scope.companyBins).slice(start, start + passage.text.length) !== passage.text) continue;
    if (fragment.origin === "article_quotation") {
      if (!reading?.quotationPolicy || !fragment.attribution) continue;
      const attribution = reading.quotationPolicy.attribution;
      if (fragment.attribution.sourceUrl !== attribution.sourceUrl || fragment.attribution.publisher !== attribution.publisher
        || fragment.attribution.title !== attribution.title || JSON.stringify(fragment.attribution.authors) !== JSON.stringify(attribution.authors)) continue;
      try {
        const original = articleQuotationSpan({ materialId: reading.materialId, materialVersionId: reading.materialVersionId,
          sourceVersionId: reading.sourceVersionId, extractionVersion: reading.extractionVersion, contentHash: reading.contentHash,
          quote: fragment.text }, reading, input.subject.scope.companyBins);
        if (fragment.locator !== `text:offset:${original.start}-${original.end}` || original.start + start !== passage.start) continue;
      } catch { continue; }
      // Public quotation supplements have their own extraction version. The caller must admit them through
      // the existing publicQuotation metadata boundary; exact reading, attribution and offsets are rechecked here.
    } else if (fragment.extractionVersion !== input.extractionVersion) continue;
    const citation = { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: passage.text, start, end: start + passage.text.length };
    if (validateEvidenceCitation(citation, fragments) === null) return citation;
  }
  return null;
}

/** Confirms at most one appeal per source and exact scope, only after every supporting passage is public. */
export function deriveVerifiedCollectiveAppealFactors(input: CollectiveAppealInput & { fragments: readonly EvidenceFragment[]; reading?: SourceReadingContext }): VerifiedRiskFact[] {
  if (!eligible(input) || input.reading && !matchesReading(input, input.reading)) return [];
  const texts = input.reading ? [input.reading.text] : input.fragments.filter(fragment => fragment.materialId === input.source.materialId
    && fragment.sourceVersionId === input.source.id && fragment.extractionVersion === input.extractionVersion && fragment.origin !== "article_quotation").map(fragment => fragment.text);
  for (const text of texts) for (const appeal of appeals(text, input)) {
    const evidence = appeal.passages.map(passage => publicCitation(passage, input, input.fragments, input.reading));
    if (evidence.some(citation => citation === null)) continue;
    const count = appeal.participantCount;
    return [{ factor: "R4", state: "confirmed", criterion: RISK_CRITERIA.R4, verifiedBy: "deterministic",
      scope: { projectId: input.subject.scope.projectId, partIds: [...input.subject.scope.partIds], companyBins: [...input.subject.scope.companyBins] },
      evidence: evidence as EvidenceCitation[],
      explanation: `Проверено совместное обращение о привлечении или возврате средств покупателей по подтвержденному объекту. ${count === undefined ? "Точное число участников не установлено; подтверждено не менее двух." : `В источнике прямо установлено число участников обращения: ${count}.`} Это подтверждение обращения, а не достоверности изложенных обвинений.`,
      details: { verifiedCollective: true, ...(count === undefined ? { minimumParticipantCount: 2, participantCountBasis: "explicit_collective_appeal" } : { participantCount: count, participantCountBasis: "explicit_appeal_signatories" }),
        verificationMethod: "literal_collective_fundraising_appeal_v1", originalClaimKey: input.origin!.originalClaimKey, originKind: input.origin!.kind, originVerifiedBy: input.origin!.verifiedBy,
        extractionVersion: input.extractionVersion } }];
  }
  return [];
}
