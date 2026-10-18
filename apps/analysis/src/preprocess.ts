import { createHash } from "node:crypto";
import { extractDocument, extractStructuredFacts } from "../../../packages/connectors/src/index.js";
import type { ExtractDocumentInput, DocumentExtraction } from "../../../packages/connectors/src/index.js";
import type { AnalysisContext, AnalysisLimits, EvidenceCitation, EvidenceFragment, PreparedAnalysis, PreparedFact } from "../../../packages/analysis-contracts/src/index.js";
import { retrieveLegalChunks } from "./legal.js";
import { TesseractOcrEngine } from "./ocr.js";
import type { OcrEngine } from "./ocr.js";
import { redactSensitiveText } from "../../../packages/analysis-contracts/src/validation.js";

// Per-page failures, not document continuations: later batches keep their own budget.
const OCR_MAX_FAILURES = 3;
type OcrPageFailure = { page: number; attempts: number; message: string };
export type PreviousDocumentExtraction = Pick<DocumentExtraction, "pages" | "needsOcrPages"> & { warnings?: string[]; ocrAttemptedPages?: number[]; ocrFailures?: unknown };
export interface PreprocessedDocument {
  extraction: DocumentExtraction;
  evidence: EvidenceFragment[];
  configurationIssue: string | null;
  ocrAttemptedPages: number[];
  ocrFailures: OcrPageFailure[];
  ocrPendingPages: number[];
  ocrFailureIssue: string | null;
}
/** OCR supplements native PDF text; it must not erase source text it failed to recognize. */
function mergeOcrPage(original: DocumentExtraction["pages"][number] | undefined, page: DocumentExtraction["pages"][number]): DocumentExtraction["pages"][number] {
  if (!original) return page;
  if (!page.text.trim() || original.text === page.text) return original;
  const scaleX = original.width && page.width ? original.width / page.width : 1;
  const scaleY = original.height && page.height ? original.height / page.height : 1;
  const fragments = scaleX === 1 && scaleY === 1 ? page.fragments : page.fragments.map(fragment => ({ ...fragment,
    bounds: fragment.bounds ? [fragment.bounds[0] * scaleX, fragment.bounds[1] * scaleY, fragment.bounds[2] * scaleX, fragment.bounds[3] * scaleY] as [number, number, number, number] : undefined }));
  let text = page.text;
  const native = (original.fragments.length ? original.fragments : [{ text: original.text, start: 0, end: original.text.length }])
    .filter(fragment => fragment.text.trim() && !fragment.text.includes("\ufffd")
      && original.text.slice(fragment.start, fragment.end) === fragment.text);
  const retained: typeof original.fragments = [];
  let cursor = 0;
  let missing: typeof original.fragments = [];
  const retain = (fragment: typeof original.fragments[number], start: number) => {
    const end = start + fragment.text.length;
    retained.push({ ...fragment, start, end, ...(fragment.locator && /^page:\d+:text:\d+-\d+$/.test(fragment.locator)
      ? { locator: `page:${page.number}:text:${start}-${end}` } : {}) });
  };
  const appendMissing = () => {
    if (!missing.length) return;
    const start = missing[0]!.start;
    const end = missing.at(-1)!.end;
    if (text && !text.endsWith("\n")) text += "\n";
    const offset = text.length;
    text += original.text.slice(start, end);
    for (const fragment of missing) retain(fragment, offset + fragment.start - start);
    missing = [];
  };
  for (const fragment of native) {
    const match = page.text.indexOf(fragment.text, cursor);
    if (match < 0) {
      if (missing.length && original.text.slice(missing.at(-1)!.end, fragment.start).trim()) appendMissing();
      missing.push(fragment);
    } else {
      appendMissing();
      retain(fragment, match);
      cursor = match + fragment.text.length;
    }
  }
  appendMissing();
  // Native bounds/locators win for exact matches; do not duplicate OCR annotations.
  const mergedFragments = [...fragments.filter(fragment => !retained.some(source => source.start <= fragment.start && source.end >= fragment.end)), ...retained]
    .sort((left, right) => left.start - right.start || left.end - right.end);
  return { ...original, ...page, text, width: original.width ?? page.width, height: original.height ?? page.height, fragments: mergedFragments };
}


export async function preprocessDocument(input: ExtractDocumentInput & {
  materialId: string; sourceVersionId: string;
  previousExtraction?: PreviousDocumentExtraction;
  ocrMaxPages?: number;
}, ocr: OcrEngine = new TesseractOcrEngine()): Promise<PreprocessedDocument> {
  const extraction = await extractDocument(input);
  const isPdf = input.bytes[0] === 37 && input.bytes[1] === 80 && input.bytes[2] === 68 && input.bytes[3] === 70 && input.bytes[4] === 45;
  const mediaType = isPdf ? "application/pdf" : input.mediaType.split(";")[0]!.trim().toLowerCase();
  let configurationIssue: string | null = null;
  let extractionVersion = extraction.parserVersion;
  const initialOcrPages = new Set(extraction.needsOcrPages);
  const initialOcrWarning = /^Page (\d+) (?:has missing or damaged text; OCR is required before absence claims|text extraction failed: .*)$/u;
  // A page/character limit is independent of OCR; resolving missing text cannot clear it.
  const partialWithoutOcr = extraction.status === "partial" && (!initialOcrPages.size
    || extraction.warnings.some(warning => !initialOcrWarning.test(warning)));
  let ocrPartial = false;
  const attempted = new Set(input.previousExtraction?.ocrAttemptedPages ?? []);
  const failures = new Map<number, OcrPageFailure>();
  const storedFailures = input.previousExtraction?.ocrFailures;
  if (Array.isArray(storedFailures)) for (const entry of storedFailures) {
    if (!entry || typeof entry !== "object" || !Number.isInteger(entry.page) || entry.page < 1
      || !Number.isInteger(entry.attempts) || entry.attempts < 1 || typeof entry.message !== "string") continue;
    failures.set(entry.page, { page: entry.page, attempts: Math.min(OCR_MAX_FAILURES, entry.attempts), message: entry.message });
  }
  // Reuse successful pages from this immutable original; never OCR the same early pages on every continuation.
  if (input.previousExtraction) {
    extraction.warnings.push(...(input.previousExtraction.warnings ?? [])
      .filter(warning => /^OCR: страница \d+, низкая уверенность распознавания текста;/u.test(warning)));
    const pending = new Set(input.previousExtraction.needsOcrPages);
    for (const page of input.previousExtraction.pages) {
      if (pending.has(page.number) || !page.text.trim()) continue;
      const index = extraction.pages.findIndex(entry => entry.number === page.number);
      if (index >= 0) extraction.pages[index] = initialOcrPages.has(page.number) ? mergeOcrPage(extraction.pages[index], page) : page;
      else extraction.pages.push(page);
    }
    extraction.needsOcrPages = extraction.needsOcrPages.filter(number =>
      !input.previousExtraction!.pages.some(page => page.number === number && !pending.has(number) && page.text.trim()));
  }
  if (["image/png", "image/jpeg", "image/tiff"].includes(mediaType) && !extraction.needsOcrPages.length
    && !extraction.pages.some(page => page.text.trim())) extraction.needsOcrPages = [1];
  const canRetry = (number: number) => !attempted.has(number) && (failures.get(number)?.attempts ?? 0) < OCR_MAX_FAILURES;
  const requested = extraction.needsOcrPages.filter(canRetry);
  if (requested.length) {
    const maxPages = Math.max(1, Math.min(20, Math.floor(input.ocrMaxPages ?? 20)));
    const batch = requested.slice(0, maxPages);
    const result = await ocr.extract({ bytes: input.bytes, mediaType, pageNumbers: batch, signal: input.signal });
    ocrPartial = result.status !== "ready";
    input.signal?.throwIfAborted();
    for (const page of result.pages) {
      attempted.add(page.number);
      failures.delete(page.number);
      const index = extraction.pages.findIndex((entry) => entry.number === page.number);
      const merged = mergeOcrPage(index >= 0 ? extraction.pages[index] : undefined, page);
      if (index >= 0) extraction.pages[index] = merged;
      else extraction.pages.push(merged);
    }
    extraction.pages.sort((a, b) => a.number - b.number);
    extraction.text = extraction.pages.map((page) => page.text).join("\n\n");
    extraction.needsOcrPages = extraction.needsOcrPages.filter((number) => !result.pages.some((page) => page.number === number && page.text.trim()));
    extraction.warnings.push(...result.warnings);
    if (result.status === "needs_configuration") configurationIssue = result.message;
    else if (result.status === "failed") {
      // Engines may stop before the rest of a batch is touched. Charge only the
      // failing page (or first unfinished operation for engines without detail).
      const failedPage = result.failedPageNumber ?? batch.find(number => !result.pages.some(page => page.number === number));
      if (failedPage !== undefined && batch.includes(failedPage) && !attempted.has(failedPage)) {
        failures.set(failedPage, { page: failedPage, attempts: (failures.get(failedPage)?.attempts ?? 0) + 1, message: result.message });
      }
    }
    extractionVersion += `+${result.parserVersion}`;
    extraction.parserVersion = extractionVersion;
  }
  if (!requested.length && attempted.size) {
    extractionVersion += `+${ocr.id}`;
    extraction.parserVersion = extractionVersion;
  }
  extraction.warnings = extraction.warnings.filter(warning => {
    const match = initialOcrWarning.exec(warning);
    if (!match) return true;
    const number = Number(match[1]);
    return !initialOcrPages.has(number) || extraction.needsOcrPages.includes(number)
      || !extraction.pages.some(page => page.number === number && page.text.trim());
  });
  if (input.previousExtraction || requested.length) {
    extraction.text = extraction.pages.map(page => page.text).join("\n\n");
    extraction.status = extraction.needsOcrPages.length || partialWithoutOcr || ocrPartial || extraction.warnings.length ? "partial" : "ready";
  }
  const ocrFailures = [...failures.values()].filter(entry => extraction.needsOcrPages.includes(entry.page)).sort((a, b) => a.page - b.page);
  const failureMessages = ocrFailures.map(entry => `OCR: страница ${entry.page}, неудачных попыток ${entry.attempts}/${OCR_MAX_FAILURES}${entry.attempts >= OCR_MAX_FAILURES ? " (лимит исчерпан)" : ""}: ${entry.message}`);
  extraction.warnings.push(...failureMessages);
  const evidence = extraction.pages.filter((page) => page.text.trim()).map((page): EvidenceFragment => ({
    id: `fragment_${createHash("sha256").update(`${input.sourceVersionId}:${extractionVersion}:${page.number}:${page.text}`).digest("hex").slice(0, 32)}`,
    materialId: input.materialId, sourceVersionId: input.sourceVersionId,
    page: page.number, text: page.text, locator: mediaType === "text/html" ? `section=${page.number}` : `page=${page.number}`,
    extractionVersion, bbox: page.width && page.height ? [0, 0, page.width, page.height] : null,
  }));
  return { extraction, evidence, configurationIssue, ocrAttemptedPages: [...attempted].sort((left, right) => left - right),
    ocrFailures, ocrPendingPages: extraction.needsOcrPages.filter(canRetry), ocrFailureIssue: failureMessages.join("\n") || null };
}

const CONDITION_PATTERNS: Readonly<Record<Exclude<PreparedFact["kind"], "bin" | "date">, RegExp>> = {
  payment: /оплат|плат[её]ж|предоплат|брон[ьи]|взнос|төлем|алдын ала төле/iu,
  refund: /возврат|возвращ|удержан|қайтар/iu,
  deadline: /срок|ввод|завершен|передач|мерзім|пайдалануға/iu,
  price_change: /изменени[ея]\s+(?:стоимости|цены)|увеличени[ея]\s+цен|бағаны өзгерт/iu,
  additional_payment: /дополнительн\S*\s+(?:оплат|плат[её]ж|взнос)|доплат|қосымша төлем/iu,
  liability: /ответственност|неустойк|пен[яию]|штраф|жауапкершілік|айыппұл/iu,
  unilateral_change: /односторонн|без согласия|біржақты/iu,
  acceptance: /при[её]мк|акт[а-я]*\s+(?:при[её]м|передач)|қабылдау/iu,
  appendix: /приложени|дополнени|қосымша/iu,
  object: /блок|очеред[ьи]|квартир|кадастр|участ[ок]|пәтер|кезек/iu,
};


/** Dates and participants reuse connector parsers. The model receives extracted terms, not an extraction assignment. */
export function prepareAnalysis(context: AnalysisContext, limits: AnalysisLimits, extractionFallback: PreparedAnalysis["extractionFallback"] = { allowed: false, reason: null }): PreparedAnalysis {
  if (context.materials.length > limits.maxMaterials) throw new Error(`Analysis material limit exceeded (${limits.maxMaterials})`);
  if (extractionFallback.allowed && (!extractionFallback.reason || extractionFallback.reason.trim().length < 20)) throw new Error("AI extraction fallback requires an explicit, material-specific explanation");
  const materialInput = context.subject.type === "material";
  const facts: PreparedFact[] = [];
  const warnings: string[] = [];
  const validSourceIds = new Set(context.sourceVersions.filter((version) => version.identityStatus === "verified").map((version) => version.id));
  const publicEvidence = context.evidence.filter(fragment => validSourceIds.has(fragment.sourceVersionId));
  const preparationEvidence = materialInput || context.legalChunks.length ? publicEvidence : [];
  for (const fragment of preparationEvidence) {
    const parsed = extractStructuredFacts({ text: fragment.text, pages: [{ number: fragment.page ?? 1, text: fragment.text, fragments: [] }] });
    const cite = (quote: string): EvidenceCitation | null => {
      const start = fragment.text.indexOf(quote);
      return start < 0 ? null : { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end: start + quote.length };
    };
    for (const participant of parsed.participants) {
      if (!participant.bin || !context.scope.companyBins.includes(participant.bin)) continue;
      const evidence = cite(participant.provenance.quote ?? participant.bin);
      if (evidence) facts.push({ kind: "bin", value: participant.bin, evidence });
    }
    for (const date of parsed.dates) {
      const evidence = cite(date.provenance.quote ?? date.value);
      if (evidence) facts.push({ kind: "date", value: `${date.value} (${date.precision}, ${date.kind})`, evidence });
    }
    // Clause extraction remains deliberately literal: no legality or missing-clause judgment here.
    for (const match of fragment.text.matchAll(/[^\n]+?(?:[.!?](?=\s|$)|\n|$)/gu)) {
      const clause = match[0].trim();
      if (!clause || clause.length > 6_000) continue;
      const evidence = cite(clause);
      if (!evidence) continue;
      for (const [kind, pattern] of Object.entries(CONDITION_PATTERNS)) if (pattern.test(clause)) facts.push({ kind: kind as PreparedFact["kind"], value: clause, evidence });
    }
  }
  const excerpts: EvidenceFragment[] = [];
  let characters = 0;
  const relevantIds = new Set(materialInput ? facts.map((fact) => fact.evidence.evidenceId) : []);
  const ordered = [...publicEvidence].sort((left, right) => Number(relevantIds.has(right.id)) - Number(relevantIds.has(left.id)) || left.id.localeCompare(right.id));
  const sourceCharacters = new Map<string, number>();
  const sourceLimit = materialInput ? limits.maxMaterialCharacters : Math.floor(limits.maxMaterialCharacters / Math.max(1, new Set(publicEvidence.map(fragment => fragment.sourceVersionId)).size));
  for (const fragment of ordered) {
    const used = sourceCharacters.get(fragment.sourceVersionId) ?? 0;
    const remaining = Math.min(limits.maxMaterialCharacters - characters, sourceLimit - used);
    if (remaining <= 0) continue;
    const text = redactSensitiveText(fragment.text, context.scope.companyBins).slice(0, Math.min(remaining, 10_000));
    excerpts.push({ ...fragment, text }); characters += text.length;
    sourceCharacters.set(fragment.sourceVersionId, used + text.length);
  }
  if (characters < publicEvidence.reduce((sum, fragment) => sum + fragment.text.length, 0)) warnings.push("В первоначальный контекст включены выбранные фрагменты. Остальные страницы доступны через read_material; вывод о полноте зависит от прочитанных страниц.");
  const readingContexts: PreparedAnalysis["readingContexts"] = [];
  // Aggregates receive source facts, bounded excerpts and dependency reports; full originals remain readable on demand.
  for (const reading of materialInput ? context.readingContexts : []) {
    if (!validSourceIds.has(reading.sourceVersionId)) continue;
    const remaining = Math.max(0, limits.maxMaterialCharacters - characters);
    const text = redactSensitiveText(reading.text, context.scope.companyBins).slice(0, remaining);
    readingContexts.push({ ...reading, text, truncated: text.length < reading.text.length });
    characters += text.length;
  }
  if (readingContexts.some(reading => reading.truncated)) warnings.push("Часть закрытого текста чтения не вошла в начальный контекст. Продолжение доступно через read_material с purpose=private_reading; короткая публичная цитата не определяет полноту статьи.");
  if (context.sourceVersions.some((version) => version.identityStatus !== "verified")) warnings.push("Сведения с неподтвержденной привязкой к объекту нельзя использовать как установленный факт.");
  if (context.sourceVersions.some((version) => version.extractionStatus !== "ready")) warnings.push("Извлечение части материалов неполное. Непрочитанное условие нельзя объявлять отсутствующим.");
  const dates = [...new Set(context.sourceVersions.flatMap((version) => version.eventAt ? [version.eventAt] : version.issuedAt ? [version.issuedAt] : []))];
  const query = facts.slice(0, 50).map((fact) => fact.value).join(" ") || context.materials.map((material) => material.title).join(" ");
  const relevantLaw: PreparedAnalysis["relevantLaw"] = [];
  for (const at of dates.slice(0, 20)) {
    const selection = retrieveLegalChunks(context.legalChunks, { query, applicableAt: at, limit: 8 });
    for (const chunk of selection.chunks) if (!relevantLaw.some((previous) => previous.id === chunk.id)) relevantLaw.push(chunk);
    warnings.push(...selection.warnings);
  }
  if (!dates.length) warnings.push("Дата юридически значимого события не установлена. Дата загрузки не заменяет ее; применимая редакция нормы не выбрана.");
  if (!context.legalChunks.length) warnings.push("Официальный правовой корпус еще не загружен. Законность нельзя оценивать по памяти модели.");
  const boundedFacts: PreparedFact[] = [];
  let factCharacters = 0;
  for (const fact of materialInput ? facts : []) {
    const size = fact.value.length + fact.evidence.quote.length;
    if (factCharacters + size > 10_000 || boundedFacts.length >= 100) break;
    boundedFacts.push(fact); factCharacters += size;
  }
  const boundedLaw: PreparedAnalysis["relevantLaw"] = [];
  let lawCharacters = 0;
  for (const chunk of relevantLaw) {
    if (lawCharacters + chunk.text.length > 10_000) break;
    boundedLaw.push(chunk); lawCharacters += chunk.text.length;
  }
  return { context, facts: boundedFacts, excerpts, readingContexts, relevantLaw: boundedLaw, warnings: [...new Set(warnings)], extractionFallback };
}
