import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalUrl, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import type { AdapterCapabilities, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, MaterialKind, NormalizedSourceRecord, SourceAdapter, SourceRecord } from "../types.js";

const DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", "application/pdf", "text/plain", "text/markdown"];
export interface PageAdapterOptions {
  id: string;
  name: string;
  domains: string[];
  seedUrls?: string[];
  kind?: MaterialKind;
  rights?: AdapterCapabilities["rights"];
}

/** Configured domains are exact names; adding a developer never requires another parser implementation. */
export function createPageAdapter(options: PageAdapterOptions): SourceAdapter {
  const kind = options.kind ?? "document";
  const coverage = sourceCoverage("Только явно заданные страницы и найденные на них ссылки PDF; не весь сайт или реестр.", [
    "Принадлежность домена компании подтверждается оператором отдельно.", "Пустой HTML или недоступное вложение не доказывают отсутствие документа.",
  ]);
  const adapter: SourceAdapter = {
    id: options.id, name: options.name,
    capabilities: adapterCapabilities({ transports: ["html", "pdf", "http", "import"], discovery: true, access: "public", coverage: coverage.description,
      rights: options.rights ?? { status: "not_confirmed", note: "Проверить условия первичного сайта и допустимый объем хранения и показа." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      const value = input.url ?? options.seedUrls?.[0];
      if (!value) return failedDiscovery(sourceAccess("needs_configuration", "Укажите URL исходной страницы или документа."), coverage);
      let url: URL;
      try { url = validatePublicUrl(value, options.domains); }
      catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимый URL."), coverage); }
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), {
        allowedHosts: options.domains, acceptedMediaTypes: DOCUMENT_TYPES, signal: context?.signal,
      });
      if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, coverage);
      const document = result.document;
      const records: SourceRecord[] = [{ externalId: canonicalUrl(url.toString()), url: url.toString(), kind, document }];
      if (document.contentType.includes("html")) {
        const html = extractHtml(decodeText(document.body), document.url);
        records[0]!.title = html.title;
        const seen = new Set([canonicalUrl(url.toString())]);
        for (const link of html.links) {
          if (!/\.pdf(?:$|[?#])/i.test(link.url)) continue;
          try {
            const target = validatePublicUrl(link.url, options.domains);
            const id = canonicalUrl(target.toString());
            if (!seen.has(id)) { seen.add(id); records.push({ externalId: id, url: target.toString(), title: link.text || undefined, kind: "document",
              data: { discoveredOn: document.url, locator: link.locator } }); }
          } catch { /* External document domains need an explicit operator-approved domain entry. */ }
        }
      }
      const offset = input.cursor ? Number(input.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_001) return failedDiscovery(sourceAccess("error", "Некорректный курсор страницы."), coverage);
      const limit = Math.min(100, Math.max(1, input.limit ?? 25));
      return { access: result.access, records: records.slice(offset, offset + limit), coverage,
        ...(offset + limit < records.length ? { nextCursor: String(offset + limit) } : {}) };
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      try { validatePublicUrl(record.url, options.domains); }
      catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Недопустимый URL."), record }; }
      if (record.document) return { access: sourceAccess("available", "Содержимое сохранено при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
      const result = await (context?.http ?? defaultHttpClient).request(record.url, { allowedHosts: options.domains, acceptedMediaTypes: DOCUMENT_TYPES, signal: context?.signal });
      return { ...result, record };
    },
    async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
      return normalizeFetchedDocument(options.id, fetched, fetched.record.kind ?? kind, context);
    },
  };
  return adapter;
}

export interface ImportDocumentInput {
  bytes: Uint8Array;
  mediaType: string;
  filename?: string;
  sourceUrl?: string;
  externalId?: string;
  title?: string;
  kind?: MaterialKind;
  importedAt?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
}

export async function importDocument(input: ImportDocumentInput, context?: ConnectorContext): Promise<{ document: FetchedDocument; normalized: NormalizedSourceRecord }> {
  if (!input.bytes.length || input.bytes.length > 32 * 1024 * 1024) throw new RangeError("Import must contain between 1 byte and 32 MiB");
  if (!DOCUMENT_TYPES.includes(input.mediaType.split(";")[0]!.trim().toLowerCase())) throw new TypeError("Import supports PDF, HTML and text only");
  if (input.sourceUrl) validatePublicUrl(input.sourceUrl);
  const digest = sha256(input.bytes);
  const url = input.sourceUrl ?? `urn:saq:import:${digest}`;
  const fetchedAt = input.importedAt ?? new Date().toISOString();
  const document: FetchedDocument = { body: input.bytes, contentType: input.mediaType, filename: input.filename,
    fetchedAt, url, requestedUrl: url, status: 0, headers: {} };
  const record: SourceRecord = { externalId: input.externalId ?? (input.sourceUrl ? canonicalUrl(input.sourceUrl) : digest), url,
    title: input.title ?? input.filename, kind: input.kind ?? "document" };
  const normalized = await normalizeFetchedDocument(input.sourceId ?? "document-import", { access: sourceAccess("available", "Документ импортирован оператором.", { checkedAt: fetchedAt }), document, record }, record.kind!, context);
  normalized.metadata = { ...normalized.metadata, ...input.metadata, transport: "manual_import", importedAt: fetchedAt,
    authenticity: "not_verified", publicDisplayPermission: context?.permissions?.publicDisplay ?? false };
  return { document, normalized };
}

export const documentImportAdapter: SourceAdapter = {
  id: "document-import", name: "Разрешенный импорт ссылки или документа",
  capabilities: adapterCapabilities({ transports: ["import", "http", "html", "pdf"], discovery: true, access: "manual_import",
    coverage: "Только явно переданный оператором материал.", rights: { status: "permission_required", note: "Оператор определяет права на хранение, анализ и публичный показ оригинала." },
    limitations: ["Импорт не подтверждает подлинность, юридическую силу или полноту архива."] }),
  async discover(input = {}) {
    const coverage = sourceCoverage("Переданная оператором ссылка.");
    if (!input.url) return failedDiscovery(sourceAccess("needs_configuration", "Передайте URL или используйте importDocument для локального файла."), coverage);
    try { const url = validatePublicUrl(input.url); return { access: sourceAccess("available", "Ссылка принята для ограниченной загрузки."), records: [{ externalId: canonicalUrl(url.toString()), url: url.toString(), kind: "document" as const }], coverage }; }
    catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимый URL."), coverage); }
  },
  async fetch(record, context) {
    if (record.document) return { access: sourceAccess("available", "Документ передан оператором."), record, document: record.document };
    const result = await (context?.http ?? defaultHttpClient).request(record.url, { acceptedMediaTypes: DOCUMENT_TYPES, signal: context?.signal });
    return { ...result, record };
  },
  async normalize(fetched, context) { return normalizeFetchedDocument("document-import", fetched, fetched.record.kind ?? "document", context); },
};
