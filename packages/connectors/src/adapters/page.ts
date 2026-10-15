import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalUrl, contentHashes, normalizeText, sha256 } from "../hash.js";
import { extractStructuredFacts, parseSourceDate } from "../facts.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { validatePublicUrl } from "../http.js";
import { DOCUMENT_CAPTURE_TIMEOUT_MS, googleDriveDownloadUrl, isPdfDocument, MAX_DOCUMENT_BYTES } from "../documents.js";
import { extractHtmlImageCandidates } from "../image-candidates.js";
import { extractNamedProjectParticipants } from "./project-page-facts.js";
import type { AdapterCapabilities, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, MaterialKind, NormalizedSourceRecord, Provenance, SourceAdapter, SourceDate, SourceRecord } from "../types.js";

const DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", "application/pdf", "text/plain", "text/markdown"];
const DOWNLOAD_TYPES = [...DOCUMENT_TYPES, "application/octet-stream"];
export interface PageAdapterOptions {
  id: string;
  name: string;
  domains: string[];
  seedUrls?: string[];
  kind?: MaterialKind;
  rights?: AdapterCapabilities["rights"];
}

function configuredStrings(value: unknown, fallback: string[], name: string): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || !value.length || value.length > 32 || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${name} должен содержать от 1 до 32 непустых строк.`);
  }
  return value.map((item: string) => item.trim());
}

function pageDomains(options: PageAdapterOptions, context?: ConnectorContext): string[] {
  const domains = configuredStrings(context?.settings?.domains, options.domains, "domains");
  if (!domains.length) throw new Error("Не настроены точные домены источника.");
  for (const host of domains) {
    const url = validatePublicUrl(`https://${host}`);
    if (url.host !== host.toLowerCase() || url.pathname !== "/" || url.search || url.hash) throw new Error("domains принимает только точные имена узлов.");
  }
  return domains;
}

function pagePdfLinks(html: string, sourceUrl: string): { url: string; text: string; locator: string }[] {
  const $ = load(html);
  const links: { url: string; text: string; locator: string }[] = [];
  $("a[href], object[data], embed[src], iframe[src], link[type='application/pdf'][href]").each((index, node) => {
    const element = $(node);
    const raw = element.attr("href") ?? element.attr("data") ?? element.attr("src");
    if (!raw) return;
    try {
      const url = new URL(raw, sourceUrl).toString();
      if (element.attr("type") !== "application/pdf" && !/\.pdf(?:$|[?#])/i.test(url) && !/\.pdf$/i.test(element.attr("download") ?? "") && !googleDriveDownloadUrl(url)) return;
      links.push({ url, text: element.text().trim() || element.attr("title") || element.attr("download") || "", locator: `html:pdf-link:${index}` });
    } catch { /* Malformed embedded references are not documents. */ }
  });
  return links;
}

async function acquirePage(url: string, domains: string[], context?: ConnectorContext, documentCapture = false): Promise<Omit<FetchResult, "record">> {
  validatePublicUrl(url, domains);
  const download = googleDriveDownloadUrl(url);
  const requiresPdf = Boolean(download || /\.pdf(?:$|[?#])/iu.test(url));
  const response = await (context?.http ?? defaultHttpClient).request(download ?? url, { allowedHosts: domains, acceptedMediaTypes: DOWNLOAD_TYPES, signal: context?.signal,
    ...(documentCapture || requiresPdf ? { documentMaxBytes: MAX_DOCUMENT_BYTES, limits: { timeoutMs: DOCUMENT_CAPTURE_TIMEOUT_MS } } : {}) });
  if (response.access.status !== "available" || !response.document) return response;
  validatePublicUrl(response.document.url, domains);
  const pdf = isPdfDocument(response.document);
  if (requiresPdf && !pdf) return { access: sourceAccess(download ? "needs_user_action" : "unsupported", "Источник не вернул публичный PDF; viewer, вход и CAPTCHA не считаются документом и не обходятся.") };
  if (pdf) return { ...response, document: { ...response.document, requestedUrl: url, contentType: "application/pdf" } };
  if (["application/pdf", "application/octet-stream"].includes(response.document.contentType)) return { access: sourceAccess("error", "PDF response has no PDF signature.") };
  if (!response.document.contentType.includes("html")) return response;
  const html = decodeText(response.document.body);
  const render = context?.settings?.renderJavaScript === true;
  if (!render && (extractHtml(html, response.document.url).text.trim() || embeddedPageFields(response.document).fields.length || pagePdfLinks(html, response.document.url).length)) return response;
  if (!render) return { access: sourceAccess("needs_configuration", "HTML не содержит материала; для JavaScript-сайта требуется разрешенный отдельный браузер.",
    { action: "Задать renderJavaScript=true, domains и browser.resourceHosts точными именами узлов; подключить отдельный браузер с pageHosts. Личные сессии не используются." }) };
  if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "JavaScript-сбор страницы не разрешен в настройках источника.") };
  if (!context.browser) return { access: sourceAccess("needs_configuration", "Не настроен отдельный браузер для JavaScript-страницы.") };
  if (context.browser.securityPolicy !== "public-network-only") return { access: sourceAccess("error", "Браузер не ограничен публичной сетью.") };
  const capture = await context.browser.capture({ url: response.document.url, purpose: "official_document", maxBytes: 8 * 1024 * 1024, timeoutMs: 45_000, signal: context.signal });
  if (capture.access.status !== "available") return { access: capture.access };
  validatePublicUrl(capture.finalUrl, domains);
  if (Buffer.byteLength(capture.html) > 8 * 1024 * 1024) throw new Error("Браузерный снимок превышает лимит.");
  if (!extractHtml(capture.html, capture.finalUrl).text.trim() && !embeddedPageFields({ ...response.document, body: new TextEncoder().encode(capture.html) }).fields.length && !pagePdfLinks(capture.html, capture.finalUrl).length) return { access: sourceAccess("needs_user_action", "Браузер не получил читаемый материал JavaScript-страницы; пустая страница не считается документом.") };
  return { access: capture.access, document: { body: new TextEncoder().encode(capture.html), contentType: "text/html", url: capture.finalUrl,
    requestedUrl: url, fetchedAt: capture.capturedAt, status: capture.access.httpStatus ?? 200, headers: {} } };
}

function embeddedPageFields(document: FetchedDocument): { fields: { text: string; provenance: Provenance }[]; dates: SourceDate[] } {
  const fields: { text: string; provenance: Provenance }[] = [];
  const dates: SourceDate[] = [];
  if (!document.contentType.includes("html")) return { fields, dates };
  const $ = load(decodeText(document.body));
  const addDate = (raw: string, kind: string, locator: string) => {
    const parsed = parseSourceDate(raw);
    if (parsed) dates.push({ ...parsed, kind, provenance: { sourceUrl: document.url, locator, quote: raw } });
  };
  $("time[datetime], [itemprop='datePublished'], [itemprop='dateModified']").each((index, node) => {
    const element = $(node);
    const raw = element.attr("datetime") ?? element.attr("content") ?? element.text().trim();
    const property = element.attr("itemprop");
    addDate(raw, property === "dateModified" ? "source_modified_at" : property === "datePublished" || element.is("[pubdate]") ? "published_at" : "source_date", `html:date:${index}`);
  });
  const visit = (value: unknown, locator: string, depth = 0) => {
    if (depth > 12 || fields.length >= 100) return;
    if (Array.isArray(value)) { value.slice(0, 100).forEach((item, index) => visit(item, `${locator}[${index}]`, depth + 1)); return; }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (object["@graph"]) visit(object["@graph"], `${locator}.@graph`, depth + 1);
    const types = Array.isArray(object["@type"]) ? object["@type"] : [object["@type"]];
    if (!types.some((type) => typeof type === "string" && /^(?:NewsArticle|Article|BlogPosting|WebPage|Product|Residence|ApartmentComplex|RealEstateListing)$/.test(type))) return;
    for (const key of ["headline", "name", "articleBody", "description"]) {
      const raw = object[key];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const text = extractHtml(`<main>${raw}</main>`, document.url, 200_000).text;
      if (text) fields.push({ text, provenance: { sourceUrl: document.url, locator: `${locator}.${key}`, quote: text } });
    }
    for (const [key, kind] of [["datePublished", "published_at"], ["dateModified", "source_modified_at"]] as const) {
      if (typeof object[key] === "string") addDate(object[key], kind, `${locator}.${key}`);
    }
  };
  $("script[type='application/ld+json']").slice(0, 32).each((index, node) => {
    try { visit(JSON.parse($(node).text()), `html:jsonld:${index}`); } catch { /* Invalid optional structured data never replaces actual page text. */ }
  });
  return { fields, dates };
}

/** The factual projection excludes marketing prose, contacts and personal identifiers. */
export function publicFactualProjection(input: { sourceUrl: string; text: string; dates: SourceDate[]; participants: NormalizedSourceRecord["participants"]; fields?: Record<string, unknown> }): Record<string, unknown> {
  const commercial: { kind: string; value: number; unit: string; scale?: string; provenance: Provenance }[] = [];
  for (const match of input.text.matchAll(/(?:цена|стоимость|бағасы|баға|от)(?:\s+(?<beforeUnit>м[²2]|кв\.?\s*м))?\s*[:–-]?\s*(?:от|бастап)?\s*[:–-]?\s*(?<amount>\d(?:[\d \u00a0\u202f.,]*\d)?)\s*(?<scale>млн|тыс\.?)?\s*(?:₸|тенге|тг\.?|KZT)(?:\s*\/\s*(?<afterUnit>м[²2]|кв\.?\s*м))?/giu)) {
    const raw = match.groups!.amount!.replace(/[ \u00a0\u202f]/g, "");
    if (!/^\d+(?:[.,]\d{1,2})?$/.test(raw)) continue;
    commercial.push({ kind: "price", value: Number(raw.replace(",", ".")), unit: match.groups!.beforeUnit || match.groups!.afterUnit ? "KZT/m2" : "KZT", ...(match.groups!.scale ? { scale: match.groups!.scale } : {}),
      provenance: { sourceUrl: input.sourceUrl, locator: `text:offset:${match.index}-${match.index! + match[0].length}`, quote: match[0] } });
  }
  for (const match of input.text.matchAll(/(первоначальный\s+взнос|бастапқы\s+жарна|рассрочк[аи]|ипотек[аи]|ставк[аи])\s*[:–-]?\s*(?:от\s*)?(\d{1,2}(?:[.,]\d{1,2})?|100)\s*%/giu)) {
    commercial.push({ kind: match[1]!.toLowerCase(), value: Number(match[2]!.replace(",", ".")), unit: "%",
      provenance: { sourceUrl: input.sourceUrl, locator: `text:offset:${match.index}-${match.index! + match[0].length}`, quote: match[0] } });
  }
  const distinctCommercial = commercial.filter((fact, index, all) => all.findIndex((candidate) => candidate.kind === fact.kind && candidate.value === fact.value && candidate.unit === fact.unit && candidate.scale === fact.scale) === index);
  const participants = input.participants.map(({ name, bin, role }) => ({
    name: name && !/(?:\+?\d[\s()-]*){10,}|ИИН|IIN|ЖСН/iu.test(name) ? name : null, bin, role,
  })).filter((participant) => participant.name || participant.bin);
  const dates = input.dates.map(({ kind, value, precision }) => ({ kind, value, precision }));
  if (!commercial.length && !participants.length && !dates.length && !Object.keys(input.fields ?? {}).length) return {};
  const basis = "https://adilet.zan.kz/rus/docs/Z960000006_ — factual information Art6(4),8(4)";
  return { publicFactsPermitted: true, publicFactsBasis: basis, rawPublicDisplay: false,
    publicProjection: { kind: "facts", text: JSON.stringify({ sourceUrl: input.sourceUrl, ...(input.fields ?? {}), dates, participants, commercial: distinctCommercial }),
      basis, sourceUrl: input.sourceUrl, provenance: [...distinctCommercial.map((fact) => fact.provenance), ...input.dates.map(({ provenance }) => ({ sourceUrl: provenance.sourceUrl, locator: provenance.locator }))] } };
}

/** Configured domains are exact names; adding a developer never requires another parser implementation. */
export function createPageAdapter(options: PageAdapterOptions): SourceAdapter {
  const kind = options.kind ?? "document";
  const coverage = sourceCoverage("Настроенные HTML/JavaScript-страницы, найденные тематические страницы и PDF в пределах явно разрешенных доменов; не весь сайт или реестр.", [
    "Принадлежность домена компании проверяется отдельно; настройка домена не подтверждает связь с проектом.",
    "Пустой HTML, нераспознанный JavaScript и недоступное вложение не доказывают отсутствие материала.",
  ]);
  const adapter: SourceAdapter = {
    id: options.id, name: options.name,
    capabilities: adapterCapabilities({ transports: ["html", "pdf", "http", "browser", "import"], discovery: true, access: "public", coverage: coverage.description,
      rights: options.rights ?? { status: "not_confirmed", note: "Проверить условия первичного сайта и допустимый объем хранения и показа." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      try {
        const domains = pageDomains(options, context);
        const seeds = input.url ? [input.url] : configuredStrings(context?.settings?.seedUrls, options.seedUrls ?? [], "seedUrls");
        if (!seeds.length) return failedDiscovery(sourceAccess("needs_configuration", "Укажите URL исходной страницы или seedUrls."), coverage);
        if (seeds.length > 5) throw new Error("Один обход принимает не более пяти исходных страниц.");
        const offset = input.cursor ? Number(input.cursor) : 0;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 5_000) throw new Error("Некорректный курсор страницы.");
        const maxPages = context?.settings?.maxPages ?? 100;
        if (typeof maxPages !== "number" || !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 1_000) throw new Error("maxPages должен быть целым числом от 1 до 1000.");
        const records: SourceRecord[] = [];
        const seen = new Set<string>();
        for (const seed of seeds) {
          const url = validatePublicUrl(seed, domains);
          const result = await acquirePage(url.toString(), domains, context);
          if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, coverage);
          const document = result.document;
          const id = canonicalUrl(googleDriveDownloadUrl(seed) ? seed : document.url);
          const html = document.contentType.includes("html") ? extractHtml(decodeText(document.body), document.url) : undefined;
          const pdfLinks = html ? pagePdfLinks(decodeText(document.body), document.url) : [];
          const pdfUrls = new Set(pdfLinks.map((link) => link.url));
          html?.links.push(...pdfLinks);
          if (!seen.has(id) && (!html || html.text.trim() || embeddedPageFields(document).fields.length)) {
            seen.add(id);
            records.push({ externalId: id, url: googleDriveDownloadUrl(seed) ? document.requestedUrl : document.url, kind: isPdfDocument(document) ? "document" : kind,
              title: html?.title, document, data: { target: input.target } });
          }
          const followPages = context?.settings?.followPageLinks !== false && kind === "news";
          const links = (html?.links ?? []).filter((link) => pdfUrls.has(link.url) || followPages && /\/(?:news|novosti|press|project|projects|akcii|akcii_view|residential|complex|zhk)(?:[/?#]|$)/i.test(new URL(link.url).pathname))
            .sort((a, b) => Number(!pdfUrls.has(a.url)) - Number(!pdfUrls.has(b.url)) ||
              Number(!/\/(?:news|novosti|press)\//i.test(a.url)) - Number(!/\/(?:news|novosti|press)\//i.test(b.url)));
          for (const link of links) {
            if (records.length >= maxPages) break;
            try {
              const target = validatePublicUrl(link.url, domains);
              const externalId = canonicalUrl(target.toString());
              if (seen.has(externalId)) continue;
              seen.add(externalId);
              records.push({ externalId, url: target.toString(), title: link.text || undefined, kind: pdfUrls.has(link.url) ? "document" : kind,
                data: { target: input.target, discoveredOn: document.url, locator: link.locator, linkText: link.text } });
            } catch { /* Every linked host, including document storage, needs an exact configured domain. */ }
          }
        }
        if (!records.length) return failedDiscovery(sourceAccess("needs_configuration", "Страница содержит только вложения вне разрешенных domains; нужен точный публичный узел документа. Отсутствие материалов не установлено."), coverage);
        const limit = Math.min(100, Math.max(1, input.limit ?? 25));
        return { access: sourceAccess("available", "Прочитаны исходные страницы; найдены доступные для последующей загрузки ссылки."), records: records.slice(offset, offset + limit), coverage,
          ...(offset + limit < records.length ? { nextCursor: String(offset + limit) } : {}) };
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка страницы источника."), coverage); }
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      try {
        const domains = pageDomains(options, context);
        validatePublicUrl(record.url, domains);
        if (record.document) {
          validatePublicUrl(record.document.url, domains);
          if (googleDriveDownloadUrl(record.url) && !isPdfDocument(record.document)) return { access: sourceAccess("needs_user_action", "Drive viewer or access page is not a captured PDF."), record };
          if (record.document.contentType === "application/pdf" && !isPdfDocument(record.document)) return { access: sourceAccess("error", "PDF response has no PDF signature."), record };
          return { access: sourceAccess("available", "Содержимое сохранено при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
        }
        return { ...await acquirePage(record.url, domains, context, record.kind === "document"), record };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Недопустимый URL."), record }; }
    },
    async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
      const normalized = await normalizeFetchedDocument(options.id, fetched, fetched.document && isPdfDocument(fetched.document) ? "document" : fetched.record.kind ?? kind, context);
      const embedded = embeddedPageFields(fetched.document!);
      for (const field of embedded.fields) {
        if (normalizeText(normalized.text).includes(normalizeText(field.text))) continue;
        normalized.text += `${normalized.text ? "\n\n" : ""}${field.text}`;
        normalized.pages.push({ number: normalized.pages.length + 1, text: field.text, fragments: [{ text: field.text, start: 0, end: field.text.length, locator: field.provenance.locator }] });
        normalized.provenance.push(field.provenance);
      }
      normalized.dates.push(...embedded.dates);
      const linkText = fetched.record.data?.linkText;
      const discoveredOn = fetched.record.data?.discoveredOn;
      if (typeof linkText === "string" && typeof discoveredOn === "string") {
        const raw = linkText.match(/^\s*(\d{2}\.\d{2}\.\d{4})(?:\s|$)/)?.[1];
        const parsed = raw ? parseSourceDate(raw) : null;
        if (parsed) normalized.dates.push({ ...parsed, kind: "listed_date", provenance: { sourceUrl: discoveredOn, locator: String(fetched.record.data?.locator ?? "html:a"), quote: linkText } });
      }
      const htmlDocument = fetched.document!.contentType.includes("html");
      if (htmlDocument && normalized.kind === "project") {
        const gallery = extractHtmlImageCandidates(decodeText(fetched.document!.body), fetched.document!.url, {
          placement: "project_gallery", regionSelector: "[data-project-gallery], .project-gallery, .project__gallery, .project-photos, .gallery", includeMetadata: false });
        if (gallery.length) normalized.imageCandidates = [...(normalized.imageCandidates ?? []), ...gallery];
      }
      // Preserve block boundaries: a carousel count "2" is not the day of a following "май 2026" heading.
      const factPages = htmlDocument ? normalized.pages.map((page) => ({ ...page, text: page.text.replace(/\n\n/g, ";\n") })) : normalized.pages;
      const facts = extractStructuredFacts({ text: normalized.text, pages: factPages, sourceUrl: fetched.document!.url });
      normalized.participants = facts.participants;
      if (htmlDocument) {
        normalized.dates = [...facts.dates, ...normalized.dates.filter((date) => date.provenance.locator.startsWith("html:meta:") || embedded.dates.includes(date) || date.kind === "listed_date")];
        for (const page of normalized.pages) {
          for (const fragment of page.fragments) {
            for (const match of fragment.text.matchAll(/(?<![\p{L}\p{N}])([а-яәғқңөұүһіё]+\s+\d{4})(?!\d)/giu)) {
              const parsed = parseSourceDate(match[1]!);
              if (parsed?.precision === "month" && !facts.dates.some((date) => date.provenance.quote?.includes(match[1]!))) {
                normalized.dates.push({ ...parsed, kind: "source_date", provenance: { sourceUrl: fetched.document!.url, locator: fragment.locator ?? `html:page:${page.number}`, page: page.number, quote: match[1]! } });
              }
            }
          }
        }
      }
      if (fetched.document!.contentType.includes("html") && !normalized.text.trim()) throw new Error("Page contains no extracted document text");
      if (embedded.fields.length && normalized.extractionStatus === "partial") {
        normalized.extractionStatus = "ready";
        normalized.warnings = normalized.warnings.filter((warning) => !warning.startsWith("HTML не содержит извлеченного текста"));
      }
      normalized.dates = normalized.dates.filter((date, index, all) => all.findIndex((candidate) => candidate.kind === date.kind && candidate.value === date.value) === index);
      const target = sourceTargetFromRecord(fetched.record);
      if (target) normalized.identity = matchSourceTarget(`${normalized.title}\n${normalized.text}`, target, normalized.url);
      const namedParticipants = target && htmlDocument ? extractNamedProjectParticipants({
        html: decodeText(fetched.document!.body), sourceUrl: normalized.url, target, identity: normalized.identity,
      }) : [];
      if (target && htmlDocument) {
        // A page-level project match never lends a neighboring row its company, BIN or role.
        if (normalized.identity?.status === "matched" && normalized.identity.subject?.type === "project") normalized.participants = namedParticipants;
        else if (normalized.identity?.status === "matched" && normalized.identity.subject?.type === "company") {
          const companyId = normalized.identity.subject.id;
          const bins = new Set([...(target.companies ?? []).filter(company => company.id === companyId).flatMap(company => company.bins),
            ...(target.companyId === companyId ? target.bins ?? [] : [])]);
          normalized.participants = normalized.participants.filter(participant => participant.bin && bins.has(participant.bin)).map(participant => ({ ...participant, role: "mentioned" }));
        } else normalized.participants = [];
      }
      Object.assign(normalized, contentHashes(fetched.document!.body, { text: normalized.text, dates: normalized.dates, participants: normalized.participants, namedParticipants }));
      normalized.parserVersion = `${normalized.parserVersion}/page-3`;
      normalized.metadata = { ...normalized.metadata, discoveredOn: discoveredOn ?? null, linkLocator: fetched.record.data?.locator ?? null, linkText: linkText ?? null,
        target: target ?? null, namedParticipants,
        ...publicFactualProjection({ sourceUrl: normalized.url, text: normalized.text, dates: normalized.dates, participants: normalized.participants }),
        aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true };
      normalized.warnings.push(...coverage.limitations);
      return normalized;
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
