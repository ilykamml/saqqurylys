import { createHash } from 'node:crypto';
import { MAX_ARTICLE_QUOTATION_CHARACTERS } from '../../../packages/analysis-contracts/src/types.js';
import type { AnalysisContext, AnalysisRunner, ArticleQuotationSelection, EvidenceCitation, EvidenceFragment, SourceReadingContext } from '../../../packages/analysis-contracts/src/types.js';
import { articleQuotationSpan, redactSensitiveText, validateEvidenceCitation } from '../../../packages/analysis-contracts/src/validation.js';
import { quotationPublicationSize } from '../../../packages/db/src/publication.js';
import { publicEvidenceLines } from './privacy.js';

function fragmentKey(fragment: Pick<EvidenceFragment, 'id' | 'sourceVersionId'>): string {
  return createHash('sha256').update(JSON.stringify([fragment.id, fragment.sourceVersionId])).digest('hex');
}

/** Opaque model-facing selection, bound to an immutable source and exact UTF-16 span. */
export function evidenceReference(citation: EvidenceCitation): string {
  return `ev:${fragmentKey({ id: citation.evidenceId, sourceVersionId: citation.sourceVersionId })}:${citation.start}:${citation.end}`;
}

/** Snapshot-local aliases are restored before the ordinary immutable-lineage validator runs. */
export function restoreModelEvidenceReference(reference: string, fragments: readonly EvidenceFragment[]): string {
  const match = /^e(\d+):(\d+):(\d+)$/u.exec(reference);
  if (!match) return reference;
  const index = Number(match[1]);
  const fragment = Number.isSafeInteger(index) ? fragments[index] : undefined;
  if (!fragment) throw new Error('Unknown snapshot evidence alias');
  return evidenceReference({ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId,
    start: Number(match[2]), end: Number(match[3]), quote: '' });
}

/** Callers pass only verified public fragments, never private reading contexts. */
export function createEvidenceResolver(fragments: readonly EvidenceFragment[], allowedCorporateBins: readonly string[]): (reference: string) => EvidenceCitation {
  const byKey = new Map(fragments.map(fragment => [fragmentKey(fragment), { fragment, publicText: redactSensitiveText(fragment.text, allowedCorporateBins) }]));
  return reference => {
    const match = /^ev:([a-f0-9]{64}):(\d+):(\d+)$/u.exec(reference);
    const entry = match ? byKey.get(match[1]!) : undefined;
    if (!entry || !match) throw new Error('Unknown public evidence reference');
    const { fragment, publicText } = entry;
    const start = Number(match[2]);
    const end = Number(match[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > fragment.text.length) throw new Error('Public evidence reference is outside its fragment');
    const quote = fragment.text.slice(start, end);
    if (!quote.trim() || publicText.slice(start, end) !== quote) throw new Error('Public evidence reference includes non-public text');
    return { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end };
  };
}

export type StoredEvidenceLine = { citation: EvidenceCitation } | { redactedText: string; citation: null };

/** Stored lineage must be exact before privacy masking can expose its remaining public spans. */
export function createStoredEvidenceReader(fragments: readonly EvidenceFragment[], allowedCorporateBins: readonly string[]) {
  const byKey = new Map(fragments.map(fragment => [fragmentKey(fragment), { fragment, publicText: redactSensitiveText(fragment.text, allowedCorporateBins) }]));
  return (citation: EvidenceCitation, maxQuoteCharacters = Number.POSITIVE_INFINITY): StoredEvidenceLine[] => {
    const entry = byKey.get(fragmentKey({ id: citation.evidenceId, sourceVersionId: citation.sourceVersionId }));
    const issue = entry ? validateEvidenceCitation(citation, [entry.fragment]) : 'unknown evidence fragment or source version';
    if (issue || !entry) throw new Error(`Stored evidence citation mismatches its immutable source: ${issue}`);
    const text = entry.publicText.slice(citation.start, citation.end);
    if (text === citation.quote && citation.quote.length <= maxQuoteCharacters) return [{ citation }];
    return publicEvidenceLines(entry.fragment, text, allowedCorporateBins, maxQuoteCharacters, citation.start);
  };
}

/** One opaque handle per saved reading, not a pre-expanded list of every article sentence. */
export function articleReadingReference(reading: SourceReadingContext): string {
  return `rd:${createHash('sha256').update(JSON.stringify([reading.materialId,reading.materialVersionId,reading.sourceVersionId,reading.extractionVersion,reading.contentHash])).digest('hex')}`;
}

type PublicEvidenceSelection = { reference: string };
export type ModelEvidenceSelection = PublicEvidenceSelection | { readingReference: string; quote: string };

/** A rejected model choice can be corrected without granting more quotation rights. */
export class ModelEvidenceSelectionError extends Error {
  constructor(message: string, readonly sourceVersionId: string, readonly selection?: ModelEvidenceSelection) {
    super(message);
    this.name = "ModelEvidenceSelectionError";
  }
}

export class ArticleQuotationLimitError extends ModelEvidenceSelectionError {
  constructor(sourceVersionId: string, readonly observed: number, readonly limit: number,
    readonly unit: "new quotations" | "characters", selection?: ModelEvidenceSelection) {
    super(`News citations exceed the short article quotation allowance: ${observed} ${unit}, limit ${limit}, source ${sourceVersionId}`,
      sourceVersionId, selection);
    this.name = "ArticleQuotationLimitError";
  }
}

/** A new quotation becomes citable only after the repository has persisted its public fragment. */
export async function resolveEvidenceSelections(selections: readonly ModelEvidenceSelection[], context: AnalysisContext,
  persist: Parameters<AnalysisRunner['run']>[2]['selectArticleQuotations']): Promise<EvidenceCitation[]> {
  const verified = new Set(context.sourceVersions.filter(source => source.identityStatus === 'verified').map(source => source.id));
  const citableEvidence = context.evidence.filter(fragment => verified.has(fragment.sourceVersionId));
  const resolve = createEvidenceResolver(citableEvidence, context.scope.companyBins);
  const readings = new Map(context.readingContexts.filter(reading => reading.quotationPolicy && verified.has(reading.sourceVersionId)).map(reading => [articleReadingReference(reading), reading]));
  const requests: ArticleQuotationSelection[] = [];
  const newQuotationCounts = new Map<string, number>();
  const requestedReadings = new Map<string, SourceReadingContext>();
  const requestIndices: number[] = [];
  const resolved: (EvidenceCitation | null)[] = [];
  for (const selection of selections) {
    if ('reference' in selection) {
      const reference = restoreModelEvidenceReference(selection.reference, citableEvidence);
      let citation: EvidenceCitation;
      try {
        citation = resolve(reference);
      } catch (error) {
        if (error instanceof Error && error.message === 'Public evidence reference is outside its fragment') {
          const match = /^ev:([a-f0-9]{64}):(\d+):(\d+)$/u.exec(reference);
          const fragment = match ? citableEvidence.find(candidate => fragmentKey(candidate) === match[1]) : undefined;
          if (fragment) {
            throw new ModelEvidenceSelectionError(
              `Public evidence span is outside its fragment (public length ${fragment.text.length})`,
              fragment.sourceVersionId, selection);
          }
        }
        throw error;
      }
      if (context.sourceVersions.find(source => source.id === citation.sourceVersionId)?.kind === 'news' && citation.quote.length > MAX_ARTICLE_QUOTATION_CHARACTERS)
        throw new ModelEvidenceSelectionError('News evidence must be a short supporting quotation', citation.sourceVersionId, selection);
      resolved.push(citation);
      requestIndices.push(-1);
      continue;
    }
    const reading = readings.get(selection.readingReference);
    if (!reading) throw new Error('Unknown permitted article reading reference');
    const request: ArticleQuotationSelection = { materialId: reading.materialId, materialVersionId: reading.materialVersionId,
      sourceVersionId: reading.sourceVersionId, extractionVersion: reading.extractionVersion, contentHash: reading.contentHash, quote: selection.quote };
    try { articleQuotationSpan(request, reading, context.scope.companyBins); }
    catch (error) {
      throw new ModelEvidenceSelectionError(error instanceof Error ? error.message : "Invalid article quotation", reading.sourceVersionId, selection);
    }
    const existing = context.evidence.find(fragment => fragment.sourceVersionId === reading.sourceVersionId && fragment.text.includes(request.quote));
    if (existing) {
      const start = existing.text.indexOf(request.quote);
      resolved.push(resolve(evidenceReference({ evidenceId: existing.id, sourceVersionId: existing.sourceVersionId,
        start, end: start + request.quote.length, quote: request.quote })));
      requestIndices.push(-1);
      continue;
    }
    let index = requests.findIndex(previous => previous.materialVersionId === request.materialVersionId && previous.quote === request.quote);
    if (index < 0) {
      const count = (newQuotationCounts.get(request.sourceVersionId) ?? 0) + 1;
      if (count > 4) throw new ArticleQuotationLimitError(request.sourceVersionId, count, 4, "new quotations");
      newQuotationCounts.set(request.sourceVersionId, count);
      index = requests.length;
      requestedReadings.set(request.materialVersionId, reading);
      requests.push(request);
    }
    requestIndices.push(index);
    resolved.push(null);
  }
  const articleQuotes = new Map<string, Set<string>>();
  for (let index = 0; index < selections.length; index++) {
    const citation = resolved[index];
    const request = requestIndices[index]! < 0 ? undefined : requests[requestIndices[index]!];
    const sourceVersionId = citation?.sourceVersionId ?? request!.sourceVersionId;
    if (context.sourceVersions.find(source => source.id === sourceVersionId)?.kind !== 'news') continue;
    const quotes = articleQuotes.get(sourceVersionId) ?? new Set<string>();
    quotes.add(citation?.quote ?? request!.quote);
    articleQuotes.set(sourceVersionId, quotes);
    const characters = [...quotes].join('\n\n').length;
    if (characters > 1_000) throw new ArticleQuotationLimitError(sourceVersionId, characters, 1_000, "characters");
  }
  if (!requests.length) return resolved as EvidenceCitation[];
  for (const reading of requestedReadings.values()) {
    const published = context.evidence.filter(fragment => fragment.materialId === reading.materialId && fragment.sourceVersionId === reading.sourceVersionId)
      .map(fragment => fragment.text);
    const baseline = quotationPublicationSize(reading.text, published);
    const combined = [...published];
    const remaining = reading.quotationPolicy!.remainingCharacters;
    let offendingQuote: string | undefined;
    for (const request of requests) {
      if (request.materialVersionId !== reading.materialVersionId) continue;
      combined.push(request.quote);
      const additional = quotationPublicationSize(reading.text, combined) - baseline;
      if (offendingQuote === undefined && additional > remaining) offendingQuote = request.quote;
    }
    const additional = quotationPublicationSize(reading.text, combined) - baseline;
    if (additional > remaining) {
      const reference = articleReadingReference(reading);
      const selection = offendingQuote === undefined ? undefined : selections.find(item => 'readingReference' in item
        && item.readingReference === reference && item.quote === offendingQuote);
      throw new ArticleQuotationLimitError(reading.sourceVersionId, additional, remaining, "characters", selection);
    }
  }
  if (!persist) throw new Error('Article quotation persistence is unavailable');
  const persisted = await persist(requests);
  if (persisted.length !== requests.length) throw new Error('Article quotation persistence returned incomplete evidence');
  for (let index = 0; index < requests.length; index++) {
    const citation = persisted[index]!;
    const request = requests[index]!;
    if (citation.quote !== request.quote || citation.sourceVersionId !== request.sourceVersionId || validateEvidenceCitation(citation, context.evidence))
      throw new Error('Persisted article quotation does not match its public evidence lineage');
  }
  return resolved.map((citation, index) => citation ?? persisted[requestIndices[index]!]!);
}
