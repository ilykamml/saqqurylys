import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalUrl, contentHashes, normalizeText, sha256 } from "../hash.js";
import { extractStructuredFacts, parseSourceDate } from "../facts.js";
import { matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { validatePublicUrl } from "../http.js";
import { DOCUMENT_CAPTURE_TIMEOUT_MS, googleDriveDownloadUrl, isPdfDocument, MAX_DOCUMENT_BYTES } from "../documents.js";
import { capturePublicDocumentPermission } from "../public-documents.js";
import { extractHtmlImageCandidates } from "../image-candidates.js";
import { extractProgressMeasurements, type ProgressMeasurementCandidate } from "../progress-facts.js";
import { extractNamedProjectParticipants, isDedicatedProjectPage } from "./project-page-facts.js";
import { capturedDocument, isDocumentFileLink, isServiceNavigationLink, PUBLIC_WEB_DOCUMENT_TYPES, reviewedPageLinks } from "./public-web-links.js";
import type { AdapterCapabilities, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, MaterialKind, NormalizedSourceRecord, Provenance, SourceAdapter, SourceDate, SourceRecord, SourceTarget } from "../types.js";

const DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", "application/pdf", "text/plain", "text/markdown"];
const DOWNLOAD_TYPES = PUBLIC_WEB_DOCUMENT_TYPES;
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
  const linkedDomains = options.id === "developer-page" && Array.isArray(context?.settings?.targetDomains) ?
    context.settings.targetDomains.filter((value): value is string => typeof value === "string") : [];
  const domains = [...new Set([...configuredStrings(context?.settings?.domains, options.domains, "domains"), ...linkedDomains])];
  if (!domains.length) throw new Error("Не настроены точные домены источника.");
  for (const host of domains) {
    const url = validatePublicUrl(`https://${host}`);
    if (url.host !== host.toLowerCase() || url.pathname !== "/" || url.search || url.hash) throw new Error("domains принимает только точные имена узлов.");
  }
  return domains;
}

function pageDocumentLinks(html: string, sourceUrl: string): { url: string; text: string; locator: string }[] {
  const $ = load(html);
  const links: { url: string; text: string; locator: string }[] = [];
  $("a[href], object[data], embed[src], iframe[src], link[type][href]").each((index, node) => {
    const element = $(node);
    const raw = element.attr("href") ?? element.attr("data") ?? element.attr("src");
    if (!raw) return;
    try {
      const url = new URL(raw, sourceUrl).toString();
      const mediaType = (element.attr("type") ?? "").split(";")[0]!.trim().toLowerCase();
      const typedDocument = !mediaType.includes("html") && PUBLIC_WEB_DOCUMENT_TYPES.includes(mediaType);
      if (element.is("link") && /\b(?:icon|stylesheet|preload|prefetch|preconnect)\b/iu.test(element.attr("rel") ?? "")) return;
      if (!typedDocument && !isDocumentFileLink(url) && element.attr("download") === undefined) return;
      links.push({ url, text: element.text().trim() || element.attr("title") || element.attr("download") || "", locator: `html:document-link:${index}` });
    } catch { /* Malformed embedded references are not documents. */ }
  });
  return links;
}

/** Crawl relevance is a candidate gate, never a promotion to confirmed identity. */
function pageTargetContext(text: string, target: SourceTarget, sourceUrl: string): boolean {
  const identity = matchSourceTarget(text, target, sourceUrl, "publication");
  if (identity.status !== "unrelated" && identity.evidence.length) return true;
  return (target.cadastralNumbers ?? []).some(number => {
    const escaped = number.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
  });
}

/** Shared indexes need link-local evidence; opaque attachments inherit only a dedicated project page. */
function relevantPageLinks(document: FetchedDocument, target: SourceTarget | undefined): (link: { url: string; text: string }) => boolean {
  if (!target || !document.contentType.includes("html")) return link => !isServiceNavigationLink(link.url, link.text);
  const html = decodeText(document.body);
  const $ = load(html);
  const dedicated = isDedicatedProjectPage({ html, sourceUrl: document.url, target,
    identity: matchSourceTarget(extractHtml(html, document.url).text, target, document.url, "publication") });
  const local = new Map<string, string[]>();
  $("a[href],object[data],embed[src],iframe[src],link[type][href]").each((_index, node) => {
    const element = $(node);
    const raw = element.attr("href") ?? element.attr("data") ?? element.attr("src");
    if (!raw) return;
    try {
      const url = canonicalUrl(new URL(raw, document.url).toString());
      // Do not climb to a directory/body whose other entries happen to name the target.
      const block = element.closest("p,li,tr,article,section,div");
      let text = normalizeText(block.text());
      // A short card/accordion heading can disambiguate a name-only attachment without
      // inheriting the text (or attachments) of the enclosing directory.
      for (const parent of element.parents().slice(0, 4).toArray()) {
        if ($(parent).is("main,body,html")) break;
        const lead = $(parent).children().first();
        const heading = normalizeText(lead.text());
        if (lead.is("a") || lead.find("a").length || heading.length > 300) continue;
        if (matchSourceTarget(heading, target, document.url, "publication").evidence.length) {
          text = `${heading} ${text}`;
          break;
        }
      }
      if (text.length <= 1_200 && !element.parents("nav,header,footer,aside").length) {
        local.set(url, [...(local.get(url) ?? []), text]);
      }
    } catch { /* Only observed, valid references can supply context. */ }
  });
  return link => !isServiceNavigationLink(link.url, link.text) && (dedicated ||
    (local.get(canonicalUrl(link.url)) ?? [link.text]).some(text => pageTargetContext(text, target, document.url)));
}

async function acquirePage(url: string, domains: string[], context?: ConnectorContext, documentCapture = false): Promise<Omit<FetchResult, "record">> {
  validatePublicUrl(url, domains);
  const download = googleDriveDownloadUrl(url);
  const requiresPdf = Boolean(download || /\.pdf(?:$|[?#])/iu.test(url));
  const response = await (context?.http ?? defaultHttpClient).request(download ?? url, { allowedHosts: domains, acceptedMediaTypes: DOWNLOAD_TYPES, signal: context?.signal,
    ...(documentCapture || requiresPdf ? { limits: { timeoutMs: DOCUMENT_CAPTURE_TIMEOUT_MS } } : {}), ...(requiresPdf ? { documentMaxBytes: MAX_DOCUMENT_BYTES } : {}) });
  if (response.access.status !== "available" || !response.document) return response;
  validatePublicUrl(response.document.url, domains);
  const pdf = isPdfDocument(response.document);
  if (requiresPdf && !pdf) return { access: sourceAccess(download ? "needs_user_action" : "unsupported", "Источник не вернул публичный PDF; viewer, вход и CAPTCHA не считаются документом и не обходятся.") };
  if (pdf) return { ...response, document: { ...response.document, requestedUrl: url, contentType: "application/pdf" } };
  if (response.document.contentType === "application/pdf") return { access: sourceAccess("error", "PDF response has no PDF signature.") };
  if (!response.document.contentType.includes("html")) return response;
  const html = decodeText(response.document.body);
  const render = context?.settings?.renderJavaScript === true;
  if (!render && (extractHtml(html, response.document.url).text.trim() || embeddedPageFields(response.document).fields.length || pageDocumentLinks(html, response.document.url).length)) return response;
  if (!render) return { access: sourceAccess("needs_configuration", "HTML не содержит материала; для JavaScript-сайта требуется разрешенный отдельный браузер.",
    { action: "Задать renderJavaScript=true, domains и browser.resourceHosts точными именами узлов; подключить отдельный браузер с pageHosts. Личные сессии не используются." }) };
  if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "JavaScript-сбор страницы не разрешен в настройках источника.") };
  if (!context.browser) return { access: sourceAccess("needs_configuration", "Не настроен отдельный браузер для JavaScript-страницы.") };
  if (context.browser.securityPolicy !== "public-network-only") return { access: sourceAccess("error", "Браузер не ограничен публичной сетью.") };
  const capture = await context.browser.capture({ url: response.document.url, purpose: "official_document", maxBytes: 8 * 1024 * 1024, timeoutMs: 45_000, signal: context.signal });
  if (capture.access.status !== "available") return { access: capture.access };
  validatePublicUrl(capture.finalUrl, domains);
  if (Buffer.byteLength(capture.html) > 8 * 1024 * 1024) throw new Error("Браузерный снимок превышает лимит.");
  if (!extractHtml(capture.html, capture.finalUrl).text.trim() && !embeddedPageFields({ ...response.document, body: new TextEncoder().encode(capture.html) }).fields.length && !pageDocumentLinks(capture.html, capture.finalUrl).length) return { access: sourceAccess("needs_user_action", "Браузер не получил читаемый материал JavaScript-страницы; пустая страница не считается документом.") };
  return { access: capture.access, document: { body: new TextEncoder().encode(capture.html), contentType: "text/html", url: capture.finalUrl,
    requestedUrl: url, fetchedAt: capture.capturedAt, status: capture.access.httpStatus ?? 200, headers: {} } };
}

function embeddedPageFields(document: FetchedDocument): { fields: { text: string; provenance: Provenance }[] } {
  const fields: { text: string; provenance: Provenance }[] = [];
  if (!document.contentType.includes("html")) return { fields };
  const $ = load(decodeText(document.body));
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
  };
  $("script[type='application/ld+json']").slice(0, 32).each((index, node) => {
    try { visit(JSON.parse($(node).text()), `html:jsonld:${index}`); } catch { /* Invalid optional structured data never replaces actual page text. */ }
  });
  return { fields };
}

/** The factual projection excludes marketing prose, contacts and personal identifiers. */
export function publicFactualProjection(input: { sourceUrl: string; text: string; dates: SourceDate[]; participants: NormalizedSourceRecord["participants"]; fields?: Record<string, unknown>; progressMeasurements?: readonly ProgressMeasurementCandidate[] }): Record<string, unknown> {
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
  const progressMeasurements = input.progressMeasurements ?? [];
  if (!commercial.length && !participants.length && !dates.length && !Object.keys(input.fields ?? {}).length && !progressMeasurements.length) return {};
  const progressProvenance = progressMeasurements.flatMap(measurement => [...Object.values(measurement.provenance).flat(), ...(measurement.comparison?.provenance ?? [])]);
  const distinctProgressProvenance = [...new Map(progressProvenance.map(proof => [JSON.stringify(proof), proof])).values()];
  const basis = "https://adilet.zan.kz/rus/docs/Z960000006_ — factual information Art6(4),8(4)";
  return { ...(progressMeasurements.length ? { progressMeasurements } : {}), publicFactsPermitted: true, publicFactsBasis: basis, rawPublicDisplay: false,
    publicProjection: { kind: "facts", text: JSON.stringify({ sourceUrl: input.sourceUrl, ...(input.fields ?? {}), ...(progressMeasurements.length ? { progressMeasurements } : {}), dates, participants, commercial: distinctCommercial }),
      basis, sourceUrl: input.sourceUrl, provenance: [...distinctCommercial.map((fact) => fact.provenance), ...input.dates.map(({ provenance }) => ({ sourceUrl: provenance.sourceUrl, locator: provenance.locator })), ...distinctProgressProvenance] } };
}

/** Configured domains are exact names; adding a developer never requires another parser implementation. */
export function createPageAdapter(options: PageAdapterOptions): SourceAdapter {
  const kind = options.kind ?? "document";
  const coverage = sourceCoverage("Настроенные HTML/JavaScript-страницы, найденные тематические страницы и PDF в пределах явно разрешенных доменов; не весь сайт или реестр.", [
    "Принадлежность домена компании проверяется отдельно; настройка домена не подтверждает связь с проектом.",
    "Пустой HTML, нераспознанный JavaScript и недоступное вложение не доказывают отсутствие материала.",
    "При целевом обходе общий каталог отдаёт только ссылки с локальным контекстом проекта, компании или идентификатора; непрозрачные вложения наследуют контекст только отдельной страницы проекта. Неполный охват не означает отсутствия разрешения.",
  ]);
  const adapter: SourceAdapter = {
    id: options.id, name: options.name,
    capabilities: adapterCapabilities({ transports: ["html", "pdf", "http", "browser", "import"], discovery: true, access: "public", coverage: coverage.description,
      rights: options.rights ?? { status: "not_confirmed", note: "Проверить условия первичного сайта и допустимый объем хранения и показа." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      try {
        const domains = pageDomains(options, context);
        const configuredSeeds = input.url ? [input.url] : configuredStrings(context?.settings?.seedUrls, options.seedUrls ?? [], "seedUrls");
        if (configuredSeeds.length > 5) throw new Error("Один обход принимает не более пяти исходных страниц.");
        const knownSites = !input.url && options.id === "developer-page" && Array.isArray(context?.settings?.targetWebsiteUrls) ?
          context.settings.targetWebsiteUrls.filter((value): value is string => typeof value === "string") : [];
        const seeds = [...new Set([...knownSites, ...configuredSeeds])].slice(0, 5);
        if (!seeds.length) return failedDiscovery(sourceAccess("needs_configuration", "Укажите URL исходной страницы или seedUrls; подтверждённый сайт цели пока не обнаружен."), coverage);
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
          const relevant = relevantPageLinks(document, input.target);
          const html = document.contentType.includes("html") ? extractHtml(decodeText(document.body), document.url) : undefined;
          const reviewed = await reviewedPageLinks({ document, target: input.target, context,
            identity: input.target && html ? matchSourceTarget(html.text, input.target, document.url, "publication") : undefined });
          const documentLinks = [...(html ? pageDocumentLinks(decodeText(document.body), document.url) : []),
            ...reviewed.links.filter(link => link.kind === "document")];
          const documentUrls = new Set(documentLinks.map((link) => link.url));
          html?.links.push(...documentLinks);
          if (!seen.has(id) && (!html || (html.text.trim() || embeddedPageFields(document).fields.length) &&
            (!input.target || pageTargetContext(html.text, input.target, document.url)))) {
            seen.add(id);
            records.push({ externalId: id, url: googleDriveDownloadUrl(seed) ? document.requestedUrl : document.url, kind: capturedDocument(document) ? "document" : document.contentType.includes("html") && kind === "document" ? "project" : kind,
              title: html?.title, document, data: { target: input.target, ...(reviewed.review ? { pageReview: reviewed.review } : {}) } });
          }
          const followPages = context?.settings?.followPageLinks !== false && kind === "news";
          const links = (html?.links ?? []).filter((link) => relevant(link) && (documentUrls.has(link.url) || followPages && /\/(?:news|novosti|press|project|projects|akcii|akcii_view|residential|complex|zhk)(?:[/?#]|$)/i.test(new URL(link.url).pathname)))
            .sort((a, b) => Number(!documentUrls.has(a.url)) - Number(!documentUrls.has(b.url)) ||
              Number(!/\/(?:news|novosti|press)\//i.test(a.url)) - Number(!/\/(?:news|novosti|press)\//i.test(b.url)));
          for (const link of links) {
            if (records.length >= maxPages) break;
            try {
              const target = validatePublicUrl(link.url, domains);
              const externalId = canonicalUrl(target.toString());
              if (seen.has(externalId)) continue;
              seen.add(externalId);
              records.push({ externalId, url: target.toString(), title: link.text || undefined, kind: documentUrls.has(link.url) ? "document" : kind,
                data: { target: input.target, discoveredOn: document.url, locator: link.locator, linkText: link.text } });
            } catch { /* Every linked host, including document storage, needs an exact configured domain. */ }
          }
        }
        if (!records.length && input.target) return failedDiscovery(sourceAccess("no_coverage", "На прочитанных страницах не найдены материалы с контекстом цели. Охват неполный; отсутствие разрешений или иных документов не установлено."), coverage);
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
      const normalized = await normalizeFetchedDocument(options.id, fetched, fetched.document && capturedDocument(fetched.document) ? "document" :
        fetched.document?.contentType.includes("html") && (fetched.record.kind ?? kind) === "document" ? "project" : fetched.record.kind ?? kind, context);
      const embedded = embeddedPageFields(fetched.document!);
      for (const field of embedded.fields) {
        if (normalizeText(normalized.text).includes(normalizeText(field.text))) continue;
        normalized.text += `${normalized.text ? "\n\n" : ""}${field.text}`;
        normalized.pages.push({ number: normalized.pages.length + 1, text: field.text, fragments: [{ text: field.text, start: 0, end: field.text.length, locator: field.provenance.locator }] });
        normalized.provenance.push(field.provenance);
      }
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
        normalized.dates = [...normalized.dates.filter(date => date.provenance.locator.startsWith("html:source-date:") || date.kind === "listed_date"),
          ...facts.dates.map(date => date.kind === "published_at" ? { ...date, kind: "mentioned_at" } : date)];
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
      if (target) normalized.identity = !normalized.text.trim() && capturedDocument(fetched.document!) && ["unsupported", "needs_ocr", "partial"].includes(normalized.extractionStatus) ?
        { status: "ambiguous", method: "programmatic", subject: null, evidence: [], reasons: ["Получен оригинал вложения, но текст пока не извлечён; принадлежность цели требует извлечения или OCR."] } :
        matchSourceTarget(normalized.text, target, normalized.url, "publication");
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
      const projectBound = !target || normalized.identity?.status === "matched" && normalized.identity.subject?.type === "project";
      const progressNames = target ? [target.projectName ?? "", ...(target.projectAliases ?? [])].map(name => projectSearchName(name).toLowerCase()).filter(Boolean) : [];
      const progressMeasurements = projectBound ? extractProgressMeasurements({
        sourceUrl: normalized.url, pages: normalized.pages, role: options.id === "developer-page" ? "developer_statement" : "unattributed_statement",
      }).filter(measurement => !target || progressNames.includes(projectSearchName(measurement.objectLabel).toLowerCase())) : [];
      const reviewed = await reviewedPageLinks({ document: fetched.document!, target, identity: normalized.identity, context, previous: fetched.record.data?.pageReview });
      const normalizedContent = { text: normalized.text, dates: normalized.dates, participants: normalized.participants, namedParticipants, progressMeasurements,
        ...(normalized.metadata.socialProfiles ? { socialProfiles: normalized.metadata.socialProfiles } : {}) };
      Object.assign(normalized, contentHashes(fetched.document!.body, normalizedContent,
        capturedDocument(fetched.document!) && !normalized.text.trim() ? { rawHash: normalized.rawHash } : normalizedContent));
      normalized.parserVersion = `${normalized.parserVersion}/page-5`;
      normalized.metadata = { ...normalized.metadata, discoveredOn: discoveredOn ?? null, linkLocator: fetched.record.data?.locator ?? null, linkText: linkText ?? null,
        target: target ?? null, namedParticipants, progressMeasurements,
        ...(reviewed.review ? { pageReview: reviewed.review } : {}),
        documentCapture: { status: capturedDocument(fetched.document!) ? "obtained" : htmlDocument ? "html_candidate" : "unsupported",
          contentType: fetched.document!.contentType, sourceUrl: fetched.document!.url, requestedUrl: fetched.document!.requestedUrl,
          rawHash: normalized.rawHash, extractionStatus: normalized.extractionStatus },
        ...publicFactualProjection({ sourceUrl: normalized.url, text: normalized.text, dates: normalized.dates, participants: normalized.participants, progressMeasurements }),
        aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true };
      const documentPermission = capturePublicDocumentPermission(normalized, fetched.document!, context,
        typeof discoveredOn === "string" && typeof fetched.record.data?.locator === "string" ?
          { sourceUrl: discoveredOn, locator: fetched.record.data.locator, ...(typeof linkText === "string" ? { quote: linkText } : {}) } : undefined);
      if (documentPermission) normalized.metadata.publicDocument = documentPermission;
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
