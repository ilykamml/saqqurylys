import { createHash } from 'node:crypto';
import { MAX_ARTICLE_QUOTATION_CHARACTERS } from '../../analysis-contracts/src/types.js';
import type { QuotationAttribution, SourceReadingContext } from '../../analysis-contracts/src/types.js';
import { isTechnicalSourceText, redactSensitiveText } from '../../analysis-contracts/src/validation.js';
import type { ExtractedPage, FetchedDocument, NormalizedSourceRecord } from '../../connectors/src/types.js';
import { isPdfDocument } from '../../connectors/src/documents.js';
import { publicDocumentPermission } from '../../connectors/src/public-documents.js';
import { canonicalUrl } from '../../connectors/src/hash.js';
import type { Material, MaterialVersion, Source } from '../../domain/src/index.js';
import { nativeAdvertisementQuotation, nativeAdvertisementQuotationProjection, type NativeAdvertisementQuotation } from './advertisement-text-publication.js';

export interface SourcePublication {
  text: string;
  pages: ExtractedPage[];
  extractionVersion: string;
  textOnly: boolean;
  basis: string;
}

const geometryTitles: Record<string, string> = {
  project_point: "Расположение объекта",
  land_parcel: "Земельный участок",
  building_footprint: "Контур здания",
  cadastral_quarter: "Кадастровый квартал",
  planning_element: "Территория детальной планировки",
  inferred_construction_zone: "Предполагаемая зона строительства",
};

/** Public labels use only published facts, never private cadastral properties or internal layer names. */
export function publicMaterialTitle(sourceId: string, originalTitle: string, publishedText: string): string {
  if (sourceId !== "egkn") return originalTitle;
  const fallback = "Картографические сведения ЕГКН";
  let document: unknown;
  try { document = JSON.parse(publishedText); } catch { return fallback; }
  if (!document || typeof document !== "object" || !("features" in document) || !Array.isArray(document.features) || document.features.length !== 1) return fallback;
  const feature: unknown = document.features[0];
  if (!feature || typeof feature !== "object" || !("layerRole" in feature) || typeof feature.layerRole !== "string" || !Object.hasOwn(geometryTitles, feature.layerRole)) return fallback;
  const title = geometryTitles[feature.layerRole]!;
  const value = "cadastralId" in feature ? feature.cadastralId : undefined;
  const identifier = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
  return /^[\d:./ -]{3,80}$/u.test(identifier) && /\d/u.test(identifier) ? `${title} ${identifier}` : title;
}

/** A document-file grant is independent of page text; facts and quotations never publish the source's raw file. */
export function prepareSourcePublication(source: Source, normalized: NormalizedSourceRecord, document?: FetchedDocument): SourcePublication | null {
  const documentGrant = normalized.kind === 'document' && source.adapterId !== 'document-import' && source.enabled
    && source.config.publicDocuments !== false && document && document.status >= 200 && document.status < 300 && isPdfDocument(document)
    && createHash('sha256').update(document.body).digest('hex') === normalized.rawHash
    ? publicDocumentPermission(normalized.metadata, normalized.rawHash, 'application/pdf', normalized.url) : undefined;
  if (documentGrant) {
    return { text: normalized.text, pages: normalized.pages, extractionVersion: `${normalized.parserVersion}:public-document-1`, textOnly: false,
      basis: `${documentGrant.kind === 'official' ? 'Публичный официальный PDF' : 'Буклет с подтверждённого сайта проекта'}: ${documentGrant.provenance.sourceUrl}, ${documentGrant.provenance.locator}; анонимно полученный оригинал, SHA-256 ${normalized.rawHash}` };
  }
  if (source.config.publicDisplay === true && !(normalized.kind === 'document' && source.config.publicDocuments === false)
    && normalized.metadata.publicDisplayPermitted !== false && normalized.metadata.rawPublicDisplay !== false) {
    return { text: normalized.text, pages: normalized.pages, extractionVersion: normalized.parserVersion, textOnly: false, basis: source.rights };
  }
  let text = '';
  let basis = '';
  let kind = 'facts';
  const projection = normalized.metadata.publicProjection;
  if (source.config.publicFacts === true && normalized.metadata.publicFactsPermitted === true) {
    if (projection && typeof projection === 'object' && !Array.isArray(projection)
      && 'kind' in projection && projection.kind === 'facts'
      && 'text' in projection && typeof projection.text === 'string'
      && 'basis' in projection && typeof projection.basis === 'string') {
      text = projection.text; basis = projection.basis;
    } else if (typeof normalized.metadata.publicFactsBasis === 'string') {
      text = normalized.text; basis = normalized.metadata.publicFactsBasis;
    }
  } else if (source.config.publicQuotations === true) {
    if (projection && typeof projection === 'object' && !Array.isArray(projection)
      && 'kind' in projection && projection.kind === 'quotation'
      && 'text' in projection && typeof projection.text === 'string'
      && 'basis' in projection && typeof projection.basis === 'string') {
      const quotes = projection.text.split(/\n\s*\n/u).map(value => value.trim()).filter(Boolean);
      if (quotes.length && projection.text.length <= 1000 && projection.text.length <= normalized.text.length * 0.2
        && quotes.every(quote => normalized.text.includes(quote))) {
        text = projection.text;
        basis = projection.basis;
        kind = 'quotation';
      }
    }
  }
  const nativeQuotation = nativeAdvertisementQuotationProjection(source, normalized);
  if (nativeQuotation) {
    const fragments: ExtractedPage['fragments'] = text.trim() && basis.trim()
      ? [{ text, start: 0, end: text.length, locator: `public-${kind}:text` }] : [];
    if (!fragments.length) text = '';
    for (const entry of nativeQuotation.provenance) {
      const start = text.length + (text ? 2 : 0);
      text += `${text ? '\n\n' : ''}${entry.quote}`;
      fragments.push({ text: entry.quote, start, end: text.length,
        locator: `public-native-ad-quotation:text:${entry.locator.slice('text:offset:'.length)}` });
    }
    return { text, pages: [{ number: 1, text, fragments }],
      extractionVersion: `${normalized.parserVersion}:public-native-ad-quotation-1:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
      textOnly: true, basis: [basis, nativeQuotation.basis].filter(Boolean).join('\n') };
  }
  if (!text.trim() || !basis.trim()) return null;
  return {
    text,
    pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: `public-${kind}:text` }] }],
    extractionVersion: `${normalized.parserVersion}:public-${kind}-1:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
    textOnly: true,
    basis,
  };
}

/** Count the union already published from this capture, not a fresh allowance per derived version. */
export function quotationPublicationSize(original: string, published: readonly string[]): number {
  const ranges: { start: number; end: number }[] = [];
  const unmatched = new Set<string>();
  for (const text of published) for (const quote of text.split(/\n\s*\n/u).map(value => value.trim()).filter(Boolean)) {
    const start = original.indexOf(quote);
    if (start < 0) unmatched.add(quote);
    else ranges.push({ start, end: start + quote.length });
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged.reduce((sum, range) => sum + range.end - range.start, 0) + [...unmatched].reduce((sum, quote) => sum + quote.length, 0)
    + Math.max(0, merged.length + unmatched.size - 1) * 2;
}

/** A selected ad version shares the capture's existing quote allowance, never a new allowance per derived version. */
export function publicNativeAdvertisementQuotation(source: Source, material: Material, version: MaterialVersion): NativeAdvertisementQuotation | undefined {
  const quote = nativeAdvertisementQuotation(source, material, version);
  const original = version.metadata?.text;
  if (!quote || typeof original !== 'string') return;
  const published = material.versions.filter(candidate => {
    const proof = candidate.metadata?.nativeCreativeTextProof;
    return proof && typeof proof === 'object' && 'copyTextHash' in proof && proof.copyTextHash === quote.creativeCopy.copyTextHash;
  }).flatMap(candidate => candidate.fragments.filter(fragment => fragment.public && fragment.locator?.startsWith('public-native-ad-quotation:')).map(fragment => fragment.text));
  return quotationPublicationSize(original, published) <= Math.min(1000, Math.floor(original.length * 0.2)) ? quote : undefined;
}

/** Attribution is taken only from this immutable capture and filters private author/contact values. */
export function articleAttribution(version: MaterialVersion, sourceUrl: string | null = null): QuotationAttribution | undefined {
  const metadata = version.metadata ?? {};
  const saved = metadata.publicQuotation ?? metadata.publicProjection;
  const projection = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
  const capturedUrl = typeof projection.sourceUrl === 'string' ? projection.sourceUrl : typeof metadata.publisherArticleUrl === 'string' ? metadata.publisherArticleUrl : sourceUrl;
  if (!capturedUrl) return undefined;
  let url: URL;
  try { url = new URL(capturedUrl); } catch { return undefined; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hostname === 'news.google.com'
    || redactSensitiveText(url.href, []) !== url.href) return undefined;
  const publisher = typeof projection.publisher === 'string' ? projection.publisher.trim() : typeof metadata.publisher === 'string' ? metadata.publisher.trim() : url.hostname;
  const rawAuthors = Array.isArray(projection.authors) ? projection.authors : Array.isArray(metadata.authors) ? metadata.authors : [];
  const authors = [...new Set(rawAuthors.filter((author): author is string => typeof author === 'string').map(author => author.trim()).filter(author => author && author.length <= 240
    && redactSensitiveText(author, []) === author && !/https?:\/\/|[<>█]/iu.test(author)))];
  const title = redactSensitiveText(typeof projection.title === 'string' ? projection.title : version.title, []).trim().slice(0, 500);
  if (!publisher || publisher.length > 240 || redactSensitiveText(publisher, []) !== publisher || /[<>█]/u.test(publisher) || !title) return undefined;
  return { publisher, title, sourceUrl: url.href, authors };
}

/** Selection reuses the capture's attributed-quotation grant; it never promotes an entire private article. */
export function articleQuotationPolicy(source: Source, material: Material, version: MaterialVersion, reading: SourceReadingContext): SourceReadingContext['quotationPolicy'] {
  const metadata = version.metadata;
  const projection = metadata?.publicProjection;
  if (source.config.publicQuotations !== true || material.rights !== 'public' || material.kind !== 'news'
    || metadata?.textOrigin !== 'publisher_article' || metadata.articleTextAvailable !== true || metadata.publicTextOnly !== true
    || !projection || typeof projection !== 'object' || Array.isArray(projection)
    || !('kind' in projection) || projection.kind !== 'quotation' || !('basis' in projection) || typeof projection.basis !== 'string' || !projection.basis.trim()
    || !reading.sourceUrl || isTechnicalSourceText(reading.text)) return undefined;
  const attribution = articleAttribution(version, reading.sourceUrl);
  if (!attribution?.authors.length || canonicalUrl(attribution.sourceUrl) !== canonicalUrl(reading.sourceUrl)) return undefined;
  const budget = Math.min(1_000, Math.floor(reading.text.length * 0.2));
  const published = material.versions.filter(candidate => candidate.sourceVersionId === version.sourceVersionId)
    .flatMap(candidate => candidate.fragments.filter(fragment => fragment.public).map(fragment => fragment.text));
  return { maxCharacters: Math.min(MAX_ARTICLE_QUOTATION_CHARACTERS, budget), remainingCharacters: Math.max(0, budget - quotationPublicationSize(reading.text, published)),
    attribution };
}
