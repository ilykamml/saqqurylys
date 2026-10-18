import { DEFAULT_HTTP_LIMITS, defaultHttpClient, responseFilename } from "./http.js";
import { canonicalUrl, contentHashes, normalizeText } from "./hash.js";
import { decodeText, extractDocument, extractReadableHtml } from "./extraction.js";
import { extractStructuredFacts } from "./facts.js";
import { extractHtmlSourceDates } from "./source-dates.js";
import { extractHtmlImageCandidates } from "./image-candidates.js";
import { MAX_DOCUMENT_BYTES } from "./documents.js";
import { capturePublicDocumentPermission } from "./public-documents.js";
import { extractSocialProfiles } from "./social-profiles.js";
import { extractArchiveDocument, isArchiveDocument } from "./archive-documents.js";
import { instagramPostExtraction } from "./instagram-post.js";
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
  const instagram = await instagramPostExtraction(document);
  const headerFilename = responseFilename(document.headers["content-disposition"]);
  const archive = isArchiveDocument(document) ? await extractArchiveDocument(document, context?.signal) : undefined;
  const htmlSource = !archive && document.contentType.includes("html") ? decodeText(document.body) : undefined;
  const html = htmlSource !== undefined ? await extractReadableHtml(document.body, document.url) : undefined;
  const socialProfiles = html ? extractSocialProfiles(html.links, document.url) : [];
  const socialFacts = socialProfiles.length ? { socialProfiles } : {};
  const extraction = instagram?.extraction ?? archive?.extraction ?? html ?? await extractDocument({ bytes: document.body, mediaType: document.contentType, filename: headerFilename ?? document.filename,
    sourceUrl: document.url, signal: context?.signal, ...(kind === "document" ? { documentMaxBytes: MAX_DOCUMENT_BYTES } : {}) });
  const facts = extractStructuredFacts({ text: extraction.text, sourceUrl: document.url, pages: extraction.pages });
  if (htmlSource !== undefined) {
    facts.dates = [...extractHtmlSourceDates(htmlSource, document.url),
      ...facts.dates.map(date => date.kind === "published_at" ? { ...date, kind: "mentioned_at" } : date)];
  }
  if (instagram?.snapshot.timestamp !== null && instagram?.snapshot.timestamp !== undefined) {
    const publishedAt = new Date(instagram.snapshot.timestamp * 1_000);
    if (Number.isFinite(publishedAt.valueOf())) {
      facts.dates.unshift({ kind: "published_at", value: publishedAt.toISOString(), precision: "instant", timeZone: "UTC",
        provenance: { sourceUrl: document.url, locator: `tool:${instagram.snapshot.tool}:timestamp`, quote: String(instagram.snapshot.timestamp) } });
    }
  }
  let urlFilename: string | undefined;
  if (!html) {
    try {
      const basename = decodeURIComponent(new URL(document.url).pathname.split("/").at(-1) ?? "").normalize("NFC");
      if (/^[^\\/\\\u0000-\u001f\u007f]{1,180}\.[a-z0-9]{1,10}$/iu.test(basename)) urlFilename = basename;
    } catch { /* A malformed URL escape is not a human-readable file name. */ }
  }
  const filename = headerFilename ?? document.filename ?? urlFilename;
  const title = instagram?.snapshot.title || html?.title || filename || fetched.record.title || fetched.record.externalId;
  const paragraphs = extraction.pages.flatMap((page) => page.fragments.map((fragment) => normalizeText(fragment.text)));
  const significant = html ? { title, blocks: paragraphs.sort(), publishedDates: facts.dates.filter((date) => date.kind === "published_at").map(({ value, precision }) => ({ value, precision })),
    ...(socialProfiles.length ? { socialProfiles: socialProfiles.map(({ platform, url }) => ({ platform, url })).sort((a, b) => a.url.localeCompare(b.url)) } : {}),
    documents: html.links.filter((link) => /\.pdf(?:$|[?#])/i.test(link.url))
    .map((link) => ({ url: canonicalUrl(link.url), text: link.text })).sort((a, b) => a.url.localeCompare(b.url)) } :
    { title, text: normalizeText(extraction.text).replace(/\s+/g, " "), status: extraction.status };
  const normalized: NormalizedSourceRecord = { sourceId, externalId: fetched.record.externalId, url: canonicalUrl(fetched.record.url), title, kind,
    fetchedAt: document.fetchedAt, ...contentHashes(document.body, { text: extraction.text, dates: facts.dates, participants: facts.participants, ...socialFacts }, significant),
    parserVersion: `${extraction.parserVersion}${html ? "/source-dates-2" : ""}${!html && headerFilename ? "/source-filename-1" : ""}${socialProfiles.length ? "/social-profiles-1" : ""}`, text: extraction.text, pages: extraction.pages, extractionStatus: extraction.status,
    dates: facts.dates, participants: facts.participants, geometries: [],
    imageCandidates: instagram?.snapshot.media ? instagram.snapshot.media.flatMap(media => {
      const url = media.kind === "image" ? media.url : media.previewUrl;
      return url ? [{ url, placement: "unknown" as const,
        provenance: { sourceUrl: document.url, locator: `tool:gallery-dl:media:${media.order}:${media.id}:${media.kind === "image" ? "url" : "previewUrl"}` },
        ...(media.width ? { width: media.width } : {}), ...(media.height ? { height: media.height } : {}) }] : [];
    }) : instagram?.snapshot.cover.url ? [{ url: instagram.snapshot.cover.url, placement: "unknown",
      provenance: { sourceUrl: document.url, locator: `tool:${instagram.snapshot.tool}:thumbnail` },
      ...(instagram.snapshot.cover.width ? { width: instagram.snapshot.cover.width } : {}),
      ...(instagram.snapshot.cover.height ? { height: instagram.snapshot.cover.height } : {}) }] :
      htmlSource !== undefined ? extractHtmlImageCandidates(htmlSource, document.url, { placement: kind === "project" ? "project_gallery" : kind === "advertisement" ? "advertisement" : kind === "news" ? "article" : "unknown" }) : [],
    provenance: [{ sourceUrl: document.url, locator: instagram ? `tool:${instagram.snapshot.tool}:description` : archive ? "archive" : document.contentType.includes("html") ? "html:main" : "document" },
      ...(archive?.provenance ?? [])],
    metadata: { contentType: document.contentType, filename: filename ?? null,
      ...(archive ? { archive: archive.archive } : {}),
      ...(instagram ? { acquisition: { tool: instagram.snapshot.tool, version: instagram.snapshot.toolVersion, format: instagram.snapshot.schema,
        publisherHtmlObtained: false, videoDownloaded: false }, instagramPost: instagram.snapshot } : {}),
      ...(filename ? { filenameProvenance: { sourceUrl: document.url, locator: headerFilename || document.filename ? "http:header:content-disposition" : "url:pathname",
        quote: headerFilename || document.filename ? document.headers["content-disposition"] ?? document.filename : new URL(document.url).pathname } } : {}),
      finalUrl: document.url, requestedUrl: document.requestedUrl,
      responseContentType: document.headers["content-type"] ?? document.contentType,
      language: extraction.language, needsOcrPages: extraction.needsOcrPages, ...(html ? { links: html.links, htmlMetadata: html.metadata, ...socialFacts } : {}) },
    warnings: extraction.warnings };
  const permission = capturePublicDocumentPermission(normalized, document, context);
  if (permission) normalized.metadata.publicDocument = permission;
  return normalized;
}

export { defaultHttpClient };
