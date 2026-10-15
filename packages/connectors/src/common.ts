import { DEFAULT_HTTP_LIMITS, defaultHttpClient } from "./http.js";
import { canonicalUrl, contentHashes, normalizeText } from "./hash.js";
import { decodeText, extractDocument, extractHtml } from "./extraction.js";
import { extractStructuredFacts, parseSourceDate } from "./facts.js";
import { extractHtmlImageCandidates } from "./image-candidates.js";
import { MAX_DOCUMENT_BYTES } from "./documents.js";
import type { AdapterCapabilities, ConnectorContext, DiscoveryResult, FetchResult, MaterialKind, NormalizedSourceRecord, SourceAccess, SourceCoverage } from "./types.js";

export function sourceAccess(status: SourceAccess["status"], message: string, extra: Partial<SourceAccess> = {}): SourceAccess {
  return { status, message, checkedAt: new Date().toISOString(), ...extra };
}

export function sourceCoverage(description: string, limitations: string[] = []): SourceCoverage {
  return { complete: false, description, limitations };
}

export function adapterCapabilities(input: Omit<AdapterCapabilities, "limits"> & { limits?: AdapterCapabilities["limits"] }): AdapterCapabilities {
  return { ...input, limits: input.limits ?? { ...DEFAULT_HTTP_LIMITS } };
}

export function failedDiscovery(access: SourceAccess, coverage: SourceCoverage): DiscoveryResult {
  return { access, records: [], coverage };
}

export function parseJsonDocument(fetched: FetchResult): Record<string, unknown> {
  if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize source access state ${fetched.access.status}`);
  const parsed: unknown = JSON.parse(decodeText(fetched.document.body));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Source JSON response must be an object");
  const result = parsed as Record<string, unknown>;
  if (result.success === false || result.suceess === false) throw new Error("Source reports an unsuccessful query");
  return result;
}

export async function normalizeFetchedDocument(sourceId: string, fetched: FetchResult, kind: MaterialKind, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
  if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize source access state ${fetched.access.status}`);
  const document = fetched.document;
  const htmlSource = document.contentType.includes("html") ? decodeText(document.body) : undefined;
  const html = htmlSource !== undefined ? extractHtml(htmlSource, document.url) : undefined;
  const extraction = html ?? await extractDocument({ bytes: document.body, mediaType: document.contentType, filename: document.filename,
    sourceUrl: document.url, signal: context?.signal, ...(kind === "document" ? { documentMaxBytes: MAX_DOCUMENT_BYTES } : {}) });
  const facts = extractStructuredFacts({ text: extraction.text, sourceUrl: document.url, pages: extraction.pages });
  for (const [field, kind] of Object.entries({ "article:published_time": "published_at", "article:modified_time": "source_modified_at", date: "published_at", datePublished: "published_at", dateModified: "source_modified_at" })) {
    const raw = html?.metadata[field];
    const parsed = raw ? parseSourceDate(raw) : null;
    if (parsed) facts.dates.push({ ...parsed, kind, provenance: { sourceUrl: document.url, locator: `html:meta:${field}`, quote: raw! } });
  }
  const title = html?.title || fetched.record.title || document.filename || fetched.record.externalId;
  const paragraphs = extraction.pages.flatMap((page) => page.fragments.map((fragment) => normalizeText(fragment.text)));
  const significant = html ? { title, blocks: paragraphs.sort(), publishedDates: facts.dates.filter((date) => date.kind === "published_at").map(({ value, precision }) => ({ value, precision })),
    documents: html.links.filter((link) => /\.pdf(?:$|[?#])/i.test(link.url))
    .map((link) => ({ url: canonicalUrl(link.url), text: link.text })).sort((a, b) => a.url.localeCompare(b.url)) } :
    { title, text: normalizeText(extraction.text).replace(/\s+/g, " "), status: extraction.status };
  return { sourceId, externalId: fetched.record.externalId, url: canonicalUrl(fetched.record.url), title, kind,
    fetchedAt: document.fetchedAt, ...contentHashes(document.body, { text: extraction.text, dates: facts.dates, participants: facts.participants }, significant),
    parserVersion: extraction.parserVersion, text: extraction.text, pages: extraction.pages, extractionStatus: extraction.status,
    dates: facts.dates, participants: facts.participants, geometries: [],
    imageCandidates: htmlSource !== undefined ? extractHtmlImageCandidates(htmlSource, document.url, { placement: kind === "project" ? "project_gallery" : kind === "advertisement" ? "advertisement" : kind === "news" ? "article" : "unknown" }) : [],
    provenance: [{ sourceUrl: document.url, locator: document.contentType.includes("html") ? "html:main" : "document" }],
    metadata: { contentType: document.contentType, filename: document.filename ?? null, finalUrl: document.url, requestedUrl: document.requestedUrl,
      responseContentType: document.headers["content-type"] ?? document.contentType,
      language: extraction.language, needsOcrPages: extraction.needsOcrPages, ...(html ? { links: html.links, htmlMetadata: html.metadata } : {}) },
    warnings: extraction.warnings };
}

export { defaultHttpClient };
