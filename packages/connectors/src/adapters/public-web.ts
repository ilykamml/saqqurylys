import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText, extractHtml } from "../extraction.js";
import { extractStructuredFacts, parseSourceDate } from "../facts.js";
import { canonicalUrl, contentHashes, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { publicAttributedQuotation } from "../quotations.js";
import { publicFactualProjection } from "./page.js";
import { searchDuckDuckGoLite } from "./duckduckgo-lite.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, ExtractedPage, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceIdentityMatch, SourceRecord, SourceTarget } from "../types.js";

const VERSION = "public-web-3";
const LIMITS = { maxBytes: 16 * 1024 * 1024, maxRedirects: 5, timeoutMs: 25_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
const DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", "application/pdf", "application/octet-stream", "text/plain", "text/markdown"];
const DOCUMENT_HINTS = /(разреш|декларац|лиценз|экспертиз|заключен|документ|сараптама|рұқсат|permit|licen[cs]e|declaration|expertise|document|download|attachment)/iu;
const coverage = sourceCoverage("Ограниченный программный поиск страниц ЖК, компаний и документов: DuckDuckGo Lite, затем Bing RSS и Seznam при отсутствии подходящих кандидатов.", [
  "Индексные заголовки и сниппеты — только кандидаты. Факты и привязка извлекаются отдельно из действительно полученной страницы/PDF.",
  "Поиск неполон: пустая выдача, старый материал и недоступный источник не доказывают отсутствие разрешения на другую дату, адрес или очередь.",
  "Найденный домен не признаётся официальным сайтом застройщика; права первичного сайта и поискового индекса проверяются отдельно.",
  "Не обходятся CAPTCHA, TLS, авторизация и ограничения частоты; нераспознанная выдача не считается пустой.",
]);
type AdapterId = "public-web-search" | "project-documents";
export const PUBLIC_WEB_SEARCH_PROVIDERS = ["duckduckgo-lite", "bing-rss", "seznam"] as const;
type Provider = typeof PUBLIC_WEB_SEARCH_PROVIDERS[number];
interface SearchReference {
  provider: Provider;
  indexUrl: string;
  locator: string;
  query: string;
  title: string;
  description: string;
  discoveredAt: string;
  indexPublishedRaw: string | null;
  copyright: string | null;
}
interface SearchHit { url: string; reference: SearchReference }
interface SearchAttempt { provider: Provider; indexUrl: string; query: string; access: SourceAccess; candidates: number }
interface PageLink { url: string; text: string; locator: string; kind: "document" | "project" }

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown): string { return typeof value === "string" ? normalizeText(value) : ""; }
function unique(values: string[]): string[] { return [...new Set(values.filter(Boolean))]; }
function safeUrl(value: string, base?: string): string | null {
  try { return canonicalUrl(validatePublicUrl(new URL(value, base).toString(), undefined, LIMITS.maxUrlLength).toString()); }
  catch { return null; }
}
function boundedSetting(context: ConnectorContext | undefined, name: string, fallback: number, maximum: number): number {
  const value = context?.settings?.[name] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be an integer from 1 to ${maximum}.`);
  return value;
}

function searchQueries(input: DiscoveryInput, target: SourceTarget | undefined, documents: boolean, maximum: number): string[] {
  const quote = (value: string) => `"${value.replace(/["«»“”\r\n]/gu, " ").replace(/\s+/gu, " ").trim()}"`;
  const city = target?.city ? ` ${cityAliases(target.city)[0] ?? target.city}` : "";
  const names = unique([target?.projectName ?? "", ...(target?.projectAliases ?? [])].map(projectSearchName));
  const companies = unique([...(target?.developerNames ?? []), ...(target?.companies ?? []).flatMap(company => company.names)]
    .map(name => name.replace(/^\s*(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?=\s|[«"'])\s*/iu, "").replace(/[«»"“”]/gu, "").trim()));
  const bins = unique([...(target?.bins ?? []), ...(target?.companies ?? []).flatMap(company => company.bins)]);
  const bases: string[] = [];
  if (input.query?.trim()) bases.push(`${input.query.trim()}${city}`);
  if (names[0]) bases.push(`${quote(names[0])}${city || (target?.address ? ` ${quote(target.address)}` : "")}`);
  if (target?.address) bases.push(`${quote(target.address)}${city}`);
  for (let index = 0; index < Math.max(companies.length, bins.length) && index < 3; index += 1) {
    if (companies[index]) bases.push(`${quote(companies[index]!)}${city}`);
    if (bins[index]) bases.push(quote(bins[index]!));
  }
  bases.push(...names.slice(1, 3).map(name => `${quote(name)}${city}`));
  const distinct = unique(bases);
  if (!documents) return distinct.slice(0, maximum);
  if (!distinct.length) return [];
  const legal = '(разрешение OR "проектная декларация" OR лицензия OR экспертиза)';
  // Reserve a query for actual PDFs rather than assuming that an HTML mention is a downloaded document.
  return unique([`${distinct[0]} filetype:pdf`, ...distinct.map(query => `${query} ${legal}`)]).slice(0, maximum);
}

/** Detect visible interstitials, not the word "captcha" inside an ordinary site's scripts or article. */
function restriction(document: FetchedDocument): SourceAccess | undefined {
  if (!document.contentType.includes("html")) return undefined;
  const $ = load(decodeText(document.body));
  const title = normalizeText($("title").first().text());
  if ($("#challenge-form, form[action*='anomaly.js'], #cf-challenge-running, #challenge-running").length ||
    /^(?:captcha|access denied|robot check|just a moment|verify (?:you|your)|you (?:have been|are) blocked)/iu.test(title)) {
    return sourceAccess("needs_user_action", "Источник требует CAPTCHA/проверку доступа; она не обходилась и не считается отсутствием документов.");
  }
  const captchaWidget = $("#captcha, .g-recaptcha, .h-captcha").length > 0;
  const passwordForm = $("input[type='password']").length > 0;
  // Contact/newsletter forms commonly have their own CAPTCHA; neither the widget nor its prompt gates an otherwise readable article.
  $("script, style, noscript, nav, header, footer, form").remove();
  const visible = normalizeText($("body").text()).slice(0, 4_000);
  if (captchaWidget && !visible || /(?:please complete the following challenge|(?:confirm|verify) (?:that )?you are (?:a )?human|complete (?:the )?captcha to (?:continue|access)|unusual traffic from your|подозрительн\w* активност|подтвердите,? что вы не робот|ověřte,? že nejste robot)/iu.test(visible)) {
    return sourceAccess("needs_user_action", "Источник вернул проверку человека вместо материала; отсутствие материала не установлено.");
  }
  if (passwordForm && /login|sign in|авторизац|вход|přihlášení/iu.test(title)) return sourceAccess("needs_authentication", "Источник вернул страницу входа вместо публичного материала.");
  return undefined;
}

function parseRss(document: FetchedDocument, query: string): SearchHit[] {
  const $ = load(decodeText(document.body), { xml: true });
  const channel = $("rss > channel");
  if (channel.length !== 1) throw new Error("Bing did not return a recognizable RSS channel; an HTML/error response is not empty search coverage.");
  const copyright = text(channel.children("copyright").text()) || null;
  const hits: SearchHit[] = [];
  channel.children("item").slice(0, 12).each((index, node) => {
    const item = $(node);
    const url = safeUrl(text(item.children("link").text()));
    const title = text(item.children("title").text()).slice(0, 600);
    if (!url || !title) return;
    hits.push({ url, reference: { provider: "bing-rss", indexUrl: document.url, locator: `rss:channel:item:${index}`, query, title,
      description: normalizeText(load(item.children("description").text()).text()).slice(0, 1_200), discoveredAt: document.fetchedAt,
      indexPublishedRaw: text(item.children("pubDate").text()) || null, copyright } });
  });
  if (channel.children("item").length && !hits.length) throw new Error("Bing RSS items exposed no valid public target URLs/titles.");
  return hits;
}

function parseSeznam(document: FetchedDocument, query: string): SearchHit[] {
  const $ = load(decodeText(document.body));
  const anchors = $("h3 a[data-e-a='heading']");
  if (!anchors.length) {
    if ($("h3").toArray().some(node => /^Bohužel jsem nic nenašel[.!]?$/u.test(normalizeText($(node).text())))) return [];
    throw new Error("Seznam did not expose recognized result headings or its explicit empty-result state; the search may be blocked or its markup changed.");
  }
  const hits: SearchHit[] = [];
  anchors.slice(0, 12).each((index, node) => {
    const item = $(node);
    const url = safeUrl(item.attr("href") ?? "", document.url);
    const title = normalizeText(item.text()).slice(0, 600);
    if (!url || !title || new URL(url).hostname === "search.seznam.cz") return;
    // The observed snippet is separate from the enclosing result's URL, query UI and
    // "Neobsahuje / Musí obsahovat" missing-word controls; those are not page evidence.
    const description = normalizeText(item.closest("[data-e-b-n]").find(".e69e8d").first().text()).slice(0, 1_200);
    hits.push({ url, reference: { provider: "seznam", indexUrl: document.url, locator: `html:h3:a[data-e-a=heading]:${index}`, query, title,
      description, discoveredAt: document.fetchedAt, indexPublishedRaw: null, copyright: null } });
  });
  if (!hits.length) throw new Error("Seznam result headings exposed no valid external public URLs.");
  return hits;
}

export async function searchIndex(provider: Provider, query: string, context?: ConnectorContext): Promise<{ access: SourceAccess; hits: SearchHit[]; indexUrl: string }> {
  if (provider === "duckduckgo-lite") {
    const result = await searchDuckDuckGoLite(query, context);
    return { access: result.access, indexUrl: result.indexUrl, hits: result.hits.map(hit => ({ url: hit.url, reference: {
      provider, indexUrl: result.indexUrl, locator: hit.locator, query, title: hit.title, description: hit.description,
      discoveredAt: result.document!.fetchedAt, indexPublishedRaw: null, copyright: null,
    } })) };
  }
  const url = new URL(provider === "bing-rss" ? "https://www.bing.com/search" : "https://search.seznam.cz/");
  url.search = new URLSearchParams(provider === "bing-rss" ? { format: "rss", q: query } : { q: query }).toString();
  const indexUrl = url.toString();
  try {
    const result = await (context?.http ?? defaultHttpClient).request(indexUrl, { allowedHosts: [url.hostname], signal: context?.signal,
      limits: { ...LIMITS, maxBytes: 3 * 1024 * 1024 }, acceptedMediaTypes: ["text/html", "application/xhtml+xml", "application/rss+xml", "application/xml", "text/xml"],
      headers: { "accept-language": "ru-RU,ru;q=0.9,kk;q=0.7,en;q=0.5" } });
    if (result.access.status !== "available" || !result.document) return { access: result.access.status === "available" ? sourceAccess("error", "Search transport returned no document.") : result.access, hits: [], indexUrl };
    const blocked = restriction(result.document);
    if (blocked) return { access: blocked, hits: [], indexUrl };
    return { access: result.access, hits: provider === "bing-rss" ? parseRss(result.document, query) : parseSeznam(result.document, query), indexUrl: result.document.url };
  } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Public index request failed."), hits: [], indexUrl }; }
}

function references(record: SourceRecord): SearchReference[] {
  const search = record.data?.webSearch;
  if (!object(search) || !Array.isArray(search.references)) return [];
  return search.references.filter((entry): entry is SearchReference => object(entry) && PUBLIC_WEB_SEARCH_PROVIDERS.some(provider => provider === entry.provider) &&
    ["indexUrl", "locator", "query", "title", "description", "discoveredAt"].every(key => typeof entry[key] === "string"));
}
function recordFor(url: string, target: SourceTarget | undefined, kind: "project" | "document", refs: SearchReference[] = [], extra: Record<string, unknown> = {}): SourceRecord {
  return { externalId: sha256(url), url, kind, title: refs[0]?.title, data: { ...(target ? { target } : {}), webSearch: { state: "candidate", references: refs }, ...extra } };
}
function pdfDocument(document: FetchedDocument): boolean {
  return document.contentType.includes("pdf") || new TextDecoder("ascii").decode(document.body.subarray(0, 5)) === "%PDF-";
}
function pageLinks(document: FetchedDocument): PageLink[] {
  if (!document.contentType.includes("html")) return [];
  const html = decodeText(document.body);
  const links = extractHtml(html, document.url).links;
  const $ = load(html);
  $("object[type='application/pdf'][data], embed[type='application/pdf'][src], iframe[src], a[download]").slice(0, 50).each((index, node) => {
    const element = $(node);
    const raw = element.attr("data") ?? element.attr("src") ?? element.attr("href");
    if (raw && (element.attr("type") === "application/pdf" || /\.pdf(?:$|[?#])/iu.test(raw) || /\.pdf$/iu.test(element.attr("download") ?? ""))) {
      links.push({ url: raw, text: element.attr("title") ?? element.attr("download") ?? "", locator: `html:document-embed:${index}` });
    }
  });
  const found = new Map<string, PageLink>();
  for (const link of links) {
    const url = safeUrl(link.url, document.url);
    if (!url || found.has(url)) continue;
    let path = new URL(url).pathname;
    try { path = decodeURIComponent(path); } catch { /* A malformed escape is not executed or used as a URL override. */ }
    const kind = /\.pdf(?:$|[?#])/iu.test(url) || DOCUMENT_HINTS.test(`${link.text} ${path}`) || link.locator.startsWith("html:document-embed:") ? "document" :
      /\/(?:projects?|zhk|residential|complex|новостройки|жилые-комплексы)(?:[/-]|$)/iu.test(path) ? "project" : undefined;
    if (kind) found.set(url, { url, text: link.text.slice(0, 500), locator: link.locator, kind });
    if (found.size >= 50) break;
  }
  return [...found.values()];
}
export async function acquire(url: string, context?: ConnectorContext): Promise<HttpResult> {
  const checked = validatePublicUrl(url, undefined, LIMITS.maxUrlLength).toString();
  const result = await (context?.http ?? defaultHttpClient).request(checked, { acceptedMediaTypes: DOCUMENT_TYPES, limits: LIMITS, signal: context?.signal });
  if (result.access.status !== "available" || !result.document) return result.access.status === "available" ? { access: sourceAccess("error", "Target transport returned no document.") } : result;
  validatePublicUrl(result.document.url, undefined, LIMITS.maxUrlLength);
  const blocked = restriction(result.document);
  return blocked ? { access: blocked } : result;
}

async function discover(id: AdapterId, input: DiscoveryInput, context?: ConnectorContext): Promise<DiscoveryResult> {
  try {
    const target = sourceTargetFromRecord({ externalId: "query", url: "https://www.bing.com/", data: { target: input.target } });
    if (input.target !== undefined && !target) return failedDiscovery(sourceAccess("needs_configuration", "Provide a valid project/company target."), coverage);
    let domain: string | undefined;
    if (input.domain !== undefined) {
      try {
        if (typeof input.domain !== "string" || input.domain.length > 253) throw new Error("Invalid domain");
        const selected = validatePublicUrl(`https://${input.domain.trim()}`);
        if (selected.pathname !== "/" || selected.search || selected.hash || selected.username || selected.password || selected.port) throw new Error("Expected a bare public hostname");
        domain = selected.hostname;
      } catch { return failedDiscovery(sourceAccess("needs_configuration", "Для ограничения поиска укажите публичный домен без пути и параметров."), coverage); }
    }
    const maximum = boundedSetting(context, "maxQueries", 8, 8);
    const inspectPages = id === "project-documents" ? boundedSetting(context, "maxLandingPages", 2, 3) : 0;
    const limit = Math.min(40, Math.max(1, Number.isFinite(input.limit) ? Math.floor(input.limit!) : 15));
    if (input.cursor !== undefined && (!/^\d+$/u.test(input.cursor) || Number(input.cursor) > 80)) return failedDiscovery(sourceAccess("error", "Invalid bounded-search offset cursor."), coverage);
    const offset = Number(input.cursor ?? 0);
    const records = new Map<string, SourceRecord>();
    const attempts: SearchAttempt[] = [];
    const landingFailures: string[] = [];
    const kind = id === "project-documents" ? "document" : "project";
    const add = (hit: SearchHit) => {
      const previous = records.get(hit.url);
      if (previous) {
        const refs = references(previous);
        // POST-backed indexes reuse their URL and locator across queries; retain each real discovery.
        if (!refs.some(ref => ref.indexUrl === hit.reference.indexUrl && ref.locator === hit.reference.locator && ref.query === hit.reference.query)) refs.push(hit.reference);
        previous.data!.webSearch = { state: "candidate", references: refs };
      } else if (records.size < 80) records.set(hit.url, recordFor(hit.url, target, /\.pdf(?:$|[?#])/iu.test(hit.url) ? "document" : kind, [hit.reference]));
    };
    if (input.url) {
      const result = await acquire(input.url, context);
      if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, coverage);
      const url = canonicalUrl(result.document.url);
      records.set(url, { ...recordFor(url, target, pdfDocument(result.document) ? "document" : kind), document: result.document });
    } else {
      if (input.query && input.query.length > 500) return failedDiscovery(sourceAccess("needs_configuration", "Public search query exceeds 500 characters."), coverage);
      const queries = searchQueries(input, target, id === "project-documents", maximum);
      if (!queries.length || queries.some(query => query.length > 1_200)) return failedDiscovery(sourceAccess("needs_configuration", "Provide a bounded query or a target with project, city/address and/or company identifiers."), coverage);
      const disabled = new Set<Provider>();
      for (const query of queries) {
        for (const provider of PUBLIC_WEB_SEARCH_PROVIDERS) {
          if (disabled.has(provider)) continue;
          const result = await searchIndex(provider, query, context);
          const hits = result.hits.filter(hit => !domain || new URL(hit.url).hostname === domain).map(hit => ({ hit, match: target ? matchSourceTarget(`${hit.reference.title}\n${hit.reference.description}`, target, hit.reference.indexUrl) : undefined }));
          const candidates = hits.filter(({ match }) => !match || match.status !== "unrelated");
          attempts.push({ provider, indexUrl: result.indexUrl, query, access: result.access, candidates: candidates.length });
          if (result.access.status !== "available") disabled.add(provider); // Never retry a CAPTCHA/rate limit within this discovery.
          for (const { hit } of candidates) add(hit);
          if (context?.signal?.aborted) break;
          if (candidates.some(({ match }) => !match || match.status !== "unrelated")) break;
        }
        if (context?.signal?.aborted || disabled.size === PUBLIC_WEB_SEARCH_PROVIDERS.length) break;
      }
    }
    // Inspect only a few actual landing pages, never search snippets, to find attachments not indexed as PDFs.
    const landingRecords = input.url ? [...records.values()] : [...records.values()].filter(record => !/\.pdf(?:$|[?#])/iu.test(record.url)).slice(0, inspectPages);
    for (const record of landingRecords) {
      const result = record.document ? { access: sourceAccess("available", "Previously fetched landing page."), document: record.document } : await acquire(record.url, context);
      record.data!.landingAccess = result.access;
      if (result.access.status !== "available" || !result.document) { landingFailures.push(`${record.url}: ${result.access.status} — ${result.access.message}`); continue; }
      record.document = result.document;
      if (pdfDocument(result.document)) record.kind = "document";
      for (const link of pageLinks(result.document)) {
        if (id === "project-documents" && link.kind !== "document" || records.has(link.url) || records.size >= 80) continue;
        records.set(link.url, recordFor(link.url, target, link.kind, references(record), { discoveredOn: result.document.url, linkLocator: link.locator, linkText: link.text }));
      }
    }
    const failures = attempts.filter(attempt => attempt.access.status !== "available");
    const resultCoverage = { ...coverage, limitations: [...coverage.limitations,
      ...failures.map(attempt => `${attempt.provider}: ${attempt.access.status} — ${attempt.access.message}`), ...landingFailures] };
    const selected = [...records.values()].sort((left, right) => Number(right.kind === "document" && /\.pdf(?:$|[?#])/iu.test(right.url)) - Number(left.kind === "document" && /\.pdf(?:$|[?#])/iu.test(left.url)));
    for (const record of selected) record.data!.searchAttempts = attempts;
    if (!selected.length) {
      const failed = failures[0]?.access;
      return failedDiscovery(failed ? { ...failed, message: `${failed.message} Поиск неполон; отсутствие страниц или разрешений не установлено.` } :
        sourceAccess("no_coverage", "Ограниченные поисковые запросы не дали подходящих кандидатов; отсутствие документов или разрешений не установлено."), resultCoverage);
    }
    const providers = unique(selected.flatMap(record => references(record).map(ref => ref.provider)));
    return { access: sourceAccess("available", `Найдены кандидаты${providers.length ? ` (${providers.join(", ")})` : " по исходному URL"}; принадлежность проверяется по полученному материалу.${failures.length || landingFailures.length ? " Часть запросов недоступна; состояния сохранены в coverage/searchAttempts." : ""}`),
      records: selected.slice(offset, offset + limit), coverage: resultCoverage, ...(offset + limit < selected.length ? { nextCursor: String(offset + limit) } : {}) };
  } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Public web discovery failed."), coverage); }
}

async function fetchPage(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
  try {
    validatePublicUrl(record.url, undefined, LIMITS.maxUrlLength);
    if (record.document && safeUrl(record.document.url) === safeUrl(record.url) && DOCUMENT_TYPES.includes(record.document.contentType.split(";")[0]!.trim().toLowerCase())) {
      const blocked = restriction(record.document);
      if (blocked) return { access: blocked, record };
      return { access: sourceAccess("available", "Целевая страница получена безопасным транспортом при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    }
    return { ...await acquire(record.url, context), record };
  } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Target page fetch failed."), record }; }
}

function phase(text: string): string | undefined {
  const after = /(?:очеред[ьи]|этап)\s*(?:№\s*)?(\d+|[IVX]+)(?![\p{L}\p{N}])/iu.exec(text);
  const before = /(\d+|[IVX]+)(?:\s*[-–]?\s*(?:я|й))?\s+(?:очеред[ьи]|этап)(?!\p{L})/iu.exec(text);
  return (after?.[1] ?? before?.[1])?.toUpperCase();
}
function documentIdentity(value: string, target: SourceTarget, url: string, sourceTitle = ""): SourceIdentityMatch {
  const identity = matchSourceTarget(value, target, url);
  if (identity.status !== "matched" || identity.subject?.type !== "project") return identity;
  const relation = String.raw`(?:near(?:by)?|next\s+to|close\s+to|beside|opposite|возле|около|вблизи|напротив|рядом\s+с|недалеко\s+от|поблизости\s+от)`;
  let qualifiedTitle = false;
  let qualifiedMention = false;
  let directText = value;
  for (const name of unique([target.projectName ?? "", ...(target.projectAliases ?? [])].map(projectSearchName))) {
    const words = name.match(/[\p{L}]+|\p{N}+/gu);
    if (!words?.length) continue;
    const phrase = words.join(String.raw`[\p{P}\p{Zs}\t]*`);
    const pattern = new RegExp(String.raw`(?<![\p{L}\p{N}])${relation}[\p{P}\p{Zs}\t]+(?:the[\p{Zs}\t]+)?(?:(?:М?ЖК|жилого[\p{Zs}\t]+комплекса|residential[\p{Zs}\t]+complex)[\p{P}\p{Zs}\t]*)?${phrase}(?![\p{L}\p{N}])`, "giu");
    qualifiedTitle ||= pattern.test(sourceTitle);
    pattern.lastIndex = 0;
    directText = directText.replace(pattern, mention => {
      qualifiedMention = true;
      return mention.replace(/[^\n]/g, " ");
    });
  }
  // A nearby landmark is a reference, not the listing's own project. Ignore qualified mentions
  // when looking for an independent subject statement; a nearby address alone cannot upgrade one.
  const direct = qualifiedMention && !qualifiedTitle ? matchSourceTarget(directText, { ...target, address: undefined }, url) : undefined;
  if (qualifiedTitle || qualifiedMention && (direct?.status !== "matched" || direct.subject?.type !== "project")) {
    return { ...identity, status: "ambiguous", subject: null,
      evidence: qualifiedTitle ? [...identity.evidence, { sourceUrl: url, locator: "document:title", quote: sourceTitle }] : identity.evidence,
      reasons: [...identity.reasons, "Source qualifies the target as a nearby landmark/reference, not as the subject of this project material."] };
  }
  const exactAddress = target.address ? matchSourceTarget(value, { ...target, projectName: undefined, projectAliases: [] }, url) : undefined;
  const expectedPhase = phase(target.projectName ?? "");
  if (exactAddress && (exactAddress.status !== "matched" || exactAddress.subject?.type !== "project") || expectedPhase && phase(value) !== expectedPhase) {
    return { ...identity, status: "ambiguous", subject: null, reasons: [...identity.reasons,
      "A known target street/house or named construction phase is not independently corroborated; a same-name/other-address/other-phase page remains a candidate."] };
  }
  return identity;
}

/** Only explicit target text spans can supply project facts; retain original UTF-16 offsets and page locators. */
function scopedProjectPages(normalized: NormalizedSourceRecord, target: SourceTarget): ExtractedPage[] {
  if (normalized.identity?.status !== "matched" || normalized.identity.subject?.type !== "project") return [];
  const spans = normalized.identity.evidence.flatMap(entry => {
    const local = entry.quote ? documentIdentity(entry.quote, target, normalized.url) : undefined;
    // A project heading plus another section's city is a document match, not a scoped construction fact.
    if (local?.status !== "matched" || local.subject?.type !== "project") return [];
    const match = /^text:offset:(\d+)-(\d+)$/u.exec(entry.locator);
    return match ? [{ start: Number(match[1]), end: Number(match[2]) }] : [];
  }).sort((left, right) => left.start - right.start);
  let cursor = 0;
  return normalized.pages.map(page => {
    const start = normalized.text.indexOf(page.text, cursor);
    if (start < 0) return { ...page, text: page.text.replace(/[^\n]/g, "\uFFFC") };
    cursor = start + page.text.length;
    let position = 0;
    let masked = "";
    for (const span of spans) {
      const from = Math.max(position, span.start - start, 0);
      const to = Math.min(span.end - start, page.text.length);
      if (to <= from) continue;
      // A non-whitespace mask prevents a parser from joining facts across two unrelated source spans.
      masked += page.text.slice(position, from).replace(/[^\n]/g, "\uFFFC") + page.text.slice(from, to);
      position = to;
    }
    return { ...page, text: masked + page.text.slice(position).replace(/[^\n]/g, "\uFFFC") };
  });
}
async function normalize(id: AdapterId, fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
  // An absent source title must never be filled with the search-index title for identity/fact extraction.
  const normalized = await normalizeFetchedDocument(id, { ...fetched, record: { ...fetched.record, title: undefined } }, fetched.record.kind ?? (id === "project-documents" ? "document" : "project"), context);
  const document = fetched.document!;
  normalized.url = canonicalUrl(document.url);
  if (pdfDocument(document)) normalized.kind = "document";
  const authors: string[] = [];
  const authorProvenance: Provenance[] = [];
  if (document.contentType.includes("html")) {
    const $ = load(decodeText(document.body));
    $("meta[name='author'], meta[property='article:author'], [rel='author'], [itemprop='author']").slice(0, 10).each((index, node) => {
      const element = $(node);
      const name = normalizeText(element.attr("content") ?? element.text()).slice(0, 200);
      if (name && !authors.includes(name)) { authors.push(name); authorProvenance.push({ sourceUrl: document.url, locator: `html:author:${index}`, quote: name }); }
    });
    $("time[datetime], time[pubdate], [itemprop='datePublished'], [itemprop='dateModified']").slice(0, 20).each((index, node) => {
      const element = $(node);
      const raw = element.attr("datetime") ?? element.attr("content") ?? element.text();
      const parsed = parseSourceDate(raw);
      if (parsed) normalized.dates.push({ ...parsed, kind: element.attr("itemprop") === "dateModified" ? "updated_at" :
        element.attr("itemprop") === "datePublished" || element.is("[pubdate]") ? "published_at" : "source_date",
        provenance: { sourceUrl: document.url, locator: `html:source-date:${index}`, quote: raw } });
    });
  }
  const target = sourceTargetFromRecord(fetched.record);
  if (target) normalized.identity = documentIdentity(normalized.text, target, document.url, normalized.title);
  const allDates = normalized.dates;
  const allParticipants = normalized.participants;
  let projectionText = target ? "" : normalized.text;
  if (target) {
    const scopedPages = scopedProjectPages(normalized, target);
    const scopedFacts = extractStructuredFacts({ text: "", pages: scopedPages, sourceUrl: document.url });
    // Explicit publication/modification metadata describe the source document, not its construction schedule.
    const sourceDates = allDates.filter(date => /^html:(?:meta:|source-date:)/u.test(date.provenance.locator) &&
      ["published_at", "updated_at", "source_modified_at"].includes(date.kind));
    normalized.dates = [...scopedFacts.dates, ...sourceDates];
    const originalParticipants = new Map(allParticipants.map(participant => [`${participant.provenance.page}:${participant.provenance.locator}`, participant]));
    normalized.participants = scopedFacts.participants.flatMap(participant => {
      const original = originalParticipants.get(`${participant.provenance.page}:${participant.provenance.locator}`);
      // Keep actual source quotations, not a quotation containing the temporary non-source mask.
      return original && original.name === participant.name && original.bin === participant.bin ? [{ ...original, role: participant.role }] : [];
    });
    if (normalized.identity?.status === "matched" && normalized.identity.subject?.type === "company") {
      const companyId = normalized.identity.subject.id;
      const bins = new Set([...(target.companies ?? []).filter(company => company.id === companyId).flatMap(company => company.bins),
        ...(target.companyId === companyId ? target.bins ?? [] : [])]);
      // A company match identifies the entity, never its role or the schedule of every project on its site.
      normalized.participants = allParticipants.filter(participant => participant.bin && bins.has(participant.bin)).map(participant => ({ ...participant, role: "mentioned" }));
    }
    projectionText = scopedPages.map(page => page.text).join("\n\f\n");
  }
  normalized.dates = normalized.dates.filter((date, index, all) => all.findIndex(candidate => candidate.kind === date.kind && candidate.value === date.value) === index);
  const links = pageLinks(document);
  const refs = references(fetched.record);
  let publication = publicFactualProjection({ sourceUrl: document.url, text: projectionText, dates: normalized.dates, participants: normalized.participants });
  if (id === "public-web-search" && target && normalized.identity?.status === "matched" && document.contentType.includes("html") && authors.length) {
    const projection = publication.publicProjection;
    const fields: unknown = object(projection) && typeof projection.text === "string" ? JSON.parse(projection.text) : null;
    // A modification timestamp alone must not hide an otherwise useful authored project article.
    if (!object(fields) || ![fields.participants, fields.commercial].some(values => Array.isArray(values) && values.length)) {
      const quotation = publicAttributedQuotation({ text: normalized.text, target, sourceUrl: document.url, title: normalized.title, authors });
      if (quotation) publication = { publicFactsPermitted: false, rawPublicDisplay: false, publicProjection: quotation };
    }
  }
  normalized.parserVersion = `${normalized.parserVersion}/${VERSION}`;
  normalized.metadata = { ...normalized.metadata, target: target ?? null, textOrigin: "fetched_document", searchReferences: refs,
    indexUrl: refs[0]?.indexUrl ?? null, indexTitle: refs[0]?.title ?? null, indexSnippetsAreEvidence: false,
    searchAttempts: fetched.record.data?.searchAttempts ?? [], discoveredOn: fetched.record.data?.discoveredOn ?? null,
    linkLocator: fetched.record.data?.linkLocator ?? null, linkText: fetched.record.data?.linkText ?? null,
    documentLinks: links.filter(link => link.kind === "document").map(link => ({ ...link, provenance: { sourceUrl: document.url, locator: link.locator, quote: link.text } })),
    projectLinks: links.filter(link => link.kind === "project").map(link => ({ ...link, provenance: { sourceUrl: document.url, locator: link.locator, quote: link.text } })),
    authors, authorProvenance, sourceDomainStatus: "not_verified_official", publisherRights: "not_confirmed", absenceEstablished: false,
    factScope: !target ? "unscoped_source" : normalized.identity?.status !== "matched" ? "unmatched_candidate" :
      normalized.identity.subject?.type === "project" ? "matched_project_text_spans" : "exact_company_identity_only",
    unscopedMentionedDates: allDates, unscopedMentionedParticipants: allParticipants,
    ...publication,
    rawPublicDisplay: false, aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true };
  Object.assign(normalized, contentHashes(document.body,
    { text: normalized.text, title: normalized.title, dates: normalized.dates, participants: normalized.participants, identity: normalized.identity ?? null },
    // Identity and target-scoped facts describe this query, not a change to the fetched source.
    { text: normalized.text, title: normalized.title, dates: allDates, participants: allParticipants, authors, links }));
  normalized.warnings.push(...coverage.limitations);
  return normalized;
}

function createAdapter(id: AdapterId): SourceAdapter {
  return { id, name: id === "public-web-search" ? "Публичный веб-поиск — страницы ЖК и компаний" : "Документы ЖК и застройщиков — публичный веб-поиск",
    capabilities: adapterCapabilities({ transports: ["http", "html", "pdf"], discovery: true, access: "public", coverage: coverage.description, limits: LIMITS,
      rights: { status: "not_confirmed", note: "Публичная доступность и поисковый сниппет не дают права перепубликовывать полный текст. Применяется существующая фактическая проекция; для авторской статьи — ограниченная точная цитата с атрибуцией при разрешённом публичном цитировании. Права сайтов и индексов не выдумываются." }, limitations: coverage.limitations }),
    discover(input = {}, context) { return discover(id, input, context); }, fetch: fetchPage,
    normalize(fetched, context) { return normalize(id, fetched, context); } };
}

/** Keyless DuckDuckGo Lite → Bing RSS → Seznam HTML; settings.maxQueries=1..8 bounds queries per index. No CAPTCHA/auth/TLS bypass. */
export const publicWebSearchAdapter: SourceAdapter = createAdapter("public-web-search");
/** Additionally inspects at most settings.maxLandingPages=1..3 actual pages (default 2) for document attachments. */
export const projectDocumentsAdapter: SourceAdapter = createAdapter("project-documents");
