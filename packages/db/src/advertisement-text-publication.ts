import { z } from 'zod';
import { redactSensitiveText } from '../../analysis-contracts/src/validation.js';
import { sha256 } from '../../connectors/src/hash.js';
import { publicAttributedQuotation } from '../../connectors/src/quotations.js';
import type { FetchedDocument, NormalizedSourceRecord, SourceTarget } from '../../connectors/src/types.js';
import type { Material, MaterialVersion, Source } from '../../domain/src/index.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const creativeCopySchema = z.object({
  version: z.literal('native-creative-text-1'),
  platform: z.enum(['meta-ads', 'google-ads']),
  nativeId: z.string().max(32),
  advertiserId: z.string().max(32),
  country: z.literal('KZ'),
  countryProof: z.enum(['visible-native-country-filter', 'lookup:1.17[1=2398]', 'request:countries=[KZ]']),
  transport: z.enum(['browser', 'google-native-http', 'meta-ready-collector']),
  sourceUrl: z.string().url().max(4096),
  captureUrl: z.string().url().max(4096),
  captureRawHash: hash,
  copyTextHash: hash,
  locator: z.string().min(1).max(2048),
  mode: z.enum(['source_text', 'ocr_frame_text', 'frame_dom_text', 'preview_payload_text']),
}).strict();
const quotationSchema = z.object({
  policyVersion: z.literal('native-ad-quotation-1'),
  kind: z.literal('quotation'),
  projectId: z.string().min(1).max(200),
  text: z.string().min(1).max(1000),
  basis: z.string().min(1).max(2000),
  sourceUrl: z.string().url().max(4096),
  title: z.string().min(1).max(500),
  publisher: z.string().min(1).max(240),
  authors: z.tuple([]),
  provenance: z.array(z.object({ sourceUrl: z.string().url(), locator: z.string(), quote: z.string().min(1).max(1000) }).strict()).min(1).max(100),
  creativeCopy: creativeCopySchema,
}).strict();
export type NativeAdvertisementQuotation = z.infer<typeof quotationSchema>;

/** Deny-only marker: a damaged grant or orphan quotation fragment never becomes a downloadable original. */
export function hasNativeAdvertisementQuotationPurpose(capture: { metadata?: Record<string, unknown>; fragments?: readonly { locator?: string | null }[] }): boolean {
  return capture.metadata?.nativeAdQuotation !== undefined && capture.metadata.nativeAdQuotation !== null
    || capture.fragments?.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')) === true;
}

function permittedSource(source: Source): boolean {
  return source.enabled && (source.id === 'meta-ads' || source.id === 'google-ads') && source.adapterId === source.id && source.config.publicQuotations !== false;
}

/** A native copy is the immutable private creative text, not account prose or the library HTML. */
export function capturedCopy(sourceId: string, metadata: Record<string, unknown>, rawHash: string, text: string, sourceUrl: string) {
  const parsed = creativeCopySchema.safeParse(metadata.nativeCreativeTextProof);
  if (!parsed.success || !text.trim() || metadata.text !== text) return;
  const proof = parsed.data;
  if (proof.platform !== sourceId || proof.sourceUrl !== sourceUrl || proof.captureRawHash !== rawHash || proof.copyTextHash !== sha256(text)
    || proof.nativeId !== metadata.id || proof.advertiserId !== metadata.advertiserId || proof.mode !== metadata.creativeTextStatus || proof.transport !== metadata.transport) return;
  const filters = metadata.verifiedFilters;
  if (!filters || typeof filters !== 'object' || !('country' in filters) || filters.country !== 'KZ') return;
  const url = new URL(proof.sourceUrl);
  const capture = new URL(proof.captureUrl);
  if ([url, capture].some(value => value.protocol !== 'https:' || value.username || value.password || value.port || value.hash)) return;
  if (proof.platform === 'meta-ads') {
    const ready = proof.transport === 'meta-ready-collector';
    if (!/^\d{3,30}$/.test(proof.nativeId) || !/^\d{1,30}$/.test(proof.advertiserId)
      || (ready ? proof.countryProof !== 'request:countries=[KZ]' : proof.transport !== 'browser' || proof.countryProof !== 'visible-native-country-filter')
      || ![url, capture].every(value => /^(?:www\.)?facebook\.com$/.test(value.hostname) && value.pathname === '/ads/library/' && value.searchParams.getAll('country').length === 1 && value.searchParams.get('country') === 'KZ')
      || url.searchParams.getAll('id').length !== 1 || url.searchParams.get('id') !== proof.nativeId
      || [...url.searchParams.keys()].some(key => !['id', 'country'].includes(key))
      || capture.searchParams.has('id') && capture.searchParams.get('id') !== proof.nativeId
      || (ready ? proof.locator !== `json:meta-ad:${proof.nativeId}` : !proof.locator.startsWith(`html:library-id:${proof.nativeId}`))) return;
  } else {
    const lookup = metadata.googleNative;
    if (!/^CR\d{1,30}$/.test(proof.nativeId) || !/^AR\d{1,30}$/.test(proof.advertiserId) || proof.transport !== 'google-native-http' || proof.countryProof !== 'lookup:1.17[1=2398]'
      || url.hostname !== 'adstransparency.google.com' || url.pathname !== `/advertiser/${proof.advertiserId}/creative/${proof.nativeId}`
      || url.searchParams.getAll('region').length !== 1 || url.searchParams.get('region') !== 'KZ' || [...url.searchParams.keys()].some(key => key !== 'region')
      || capture.origin !== url.origin || capture.pathname !== '/anji/_/rpc/LookupService/GetCreativeById' || capture.search !== '?authuser=0'
      || !lookup || typeof lookup !== 'object' || !('lookupResponseSha256' in lookup) || lookup.lookupResponseSha256 !== rawHash
      || !('countryEntry' in lookup) || !lookup.countryEntry || typeof lookup.countryEntry !== 'object' || !('1' in lookup.countryEntry) || lookup.countryEntry['1'] !== 2398
      || !proof.locator.startsWith(`json:1[id=${proof.nativeId}]/native-creative`)) return;
  }
  return proof;
}

function literalQuotation(quotation: NativeAdvertisementQuotation, original: string): boolean {
  if (quotation.text.length > Math.min(1000, Math.floor(original.length * 0.2)) || redactSensitiveText(quotation.text, []) !== quotation.text) return false;
  if (quotation.provenance.map(entry => entry.quote).join('\n\n') !== quotation.text) return false;
  return quotation.provenance.every(entry => {
    const offsets = /^text:offset:(\d+)-(\d+)$/.exec(entry.locator);
    return entry.sourceUrl === quotation.sourceUrl && !!offsets && Number(offsets[2]) > Number(offsets[1])
      && original.slice(Number(offsets[1]), Number(offsets[2])) === entry.quote;
  });
}

function savedQuotation(source: Source, metadata: Record<string, unknown>, rawHash: string, sourceUrl: string): NativeAdvertisementQuotation | undefined {
  if (!permittedSource(source) || typeof metadata.text !== 'string') return;
  const parsed = quotationSchema.safeParse(metadata.nativeAdQuotation);
  if (!parsed.success) return;
  const quote = parsed.data;
  const target = metadata.target;
  if (!target || typeof target !== 'object' || !('projectId' in target) || target.projectId !== quote.projectId) return;
  const proof = capturedCopy(source.id, metadata, rawHash, metadata.text, sourceUrl);
  if (!proof || JSON.stringify(proof) !== JSON.stringify(quote.creativeCopy) || quote.sourceUrl !== proof.sourceUrl || !literalQuotation(quote, metadata.text)) return;
  return quote;
}

/** Ingestion separately checks the current project/region and the cumulative already-public quote union. */
export function prepareNativeAdvertisementQuotation(source: Source, normalized: NormalizedSourceRecord, target?: SourceTarget, document?: FetchedDocument): NativeAdvertisementQuotation | undefined {
  const readyMeta = source.id === 'meta-ads' && normalized.parserVersion === 'meta-ready-1' && normalized.metadata.transport === 'meta-ready-collector';
  if (!permittedSource(source) || normalized.sourceId !== source.id || normalized.kind !== 'advertisement' || !readyMeta && normalized.parserVersion !== 'advertising-8'
    || normalized.extractionStatus !== 'ready' || !target?.projectId || normalized.identity?.status !== 'matched' || normalized.identity.subject?.type !== 'project'
    || normalized.identity.subject.id !== target.projectId || !document || document.status !== 200 || sha256(document.body) !== normalized.rawHash) return;
  const proof = capturedCopy(source.id, normalized.metadata, normalized.rawHash, normalized.text, normalized.url);
  if (!proof || proof.captureUrl !== document.url || (proof.platform === 'meta-ads' && !readyMeta ? document.contentType !== 'text/html' : document.contentType !== 'application/json')) return;
  const publisher = proof.platform === 'meta-ads' ? `Meta Ad Library — страница ${proof.advertiserId}` : `Google Ads Transparency — рекламодатель ${proof.advertiserId}`;
  const title = `${normalized.title}${proof.mode === 'ocr_frame_text' ? ' — распознанный текст кадра' : ''}`;
  const selected = publicAttributedQuotation({ text: normalized.text, target, sourceUrl: normalized.url, title, publisher, authors: [], evidence: normalized.identity.evidence });
  if (!selected) return;
  const parsed = quotationSchema.safeParse({ ...selected, policyVersion: 'native-ad-quotation-1', projectId: target.projectId, creativeCopy: proof });
  return parsed.success && literalQuotation(parsed.data, normalized.text) ? parsed.data : undefined;
}

/** Only the explicit ingestion grant augments facts; a raw creative field is never a public projection. */
export function nativeAdvertisementQuotationProjection(source: Source, normalized: NormalizedSourceRecord): NativeAdvertisementQuotation | undefined {
  const readyMeta = source.id === 'meta-ads' && normalized.parserVersion === 'meta-ready-1' && normalized.metadata.transport === 'meta-ready-collector';
  if (normalized.sourceId !== source.id || normalized.kind !== 'advertisement' || !readyMeta && normalized.parserVersion !== 'advertising-8'
    || normalized.extractionStatus !== 'ready' || normalized.identity?.status !== 'matched' || normalized.identity.subject?.type !== 'project'
    || normalized.metadata.text !== normalized.text) return;
  const quote = savedQuotation(source, normalized.metadata, normalized.rawHash, normalized.url);
  return quote?.projectId === normalized.identity.subject.id ? quote : undefined;
}

/** Reads only this selected frozen version; neither current metadata nor a whole-library permission can replace it. */
export function nativeAdvertisementQuotation(source: Source, material: Material, version: MaterialVersion): NativeAdvertisementQuotation | undefined {
  const readyMeta = source.id === 'meta-ads' && version.extractionVersion.startsWith('meta-ready-1:') && version.metadata?.transport === 'meta-ready-collector';
  if (!permittedSource(source) || material.sourceId !== source.id || material.kind !== 'advertisement' || material.rights !== 'public'
    || version.metadata?.publicTextOnly !== true || !readyMeta && !version.extractionVersion.startsWith('advertising-8:') || !version.rawHash) return;
  const sourceUrl = typeof version.metadata.adUrl === 'string' ? version.metadata.adUrl : '';
  const quote = savedQuotation(source, version.metadata, version.rawHash, sourceUrl);
  if (!quote || version.storageKey !== `private/${quote.creativeCopy.captureRawHash.slice(0, 2)}/${quote.creativeCopy.captureRawHash}`
    || !material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === quote.projectId)) return;
  return quote;
}
