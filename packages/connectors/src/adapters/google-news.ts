import { load, type CheerioAPI } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText, detectLanguage, extractHtml, extractReadableHtml } from "../extraction.js";
import { extractStructuredFacts, parseSourceDate } from "../facts.js";
import { extractHtmlSourceDates } from "../source-dates.js";
import { canonicalJson, canonicalUrl, contentHashes, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { createImageCandidate, extractHtmlImageCandidates } from "../image-candidates.js";
import { publicAttributedQuotation } from "../quotations.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, DocumentExtraction, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAdapter, SourceDate, SourceIdentityMatch, SourceImageCandidate, SourceRecord, SourceTarget } from "../types.js";
import { windowData } from "./krisha-data.js";

const VERSION = "programmatic-news-5";
const SIGNUP = "https://serpapi.com/users/sign_up";
const RSS_TERMS = "Google News RSS permits personal, non-commercial feed-reader use only; other uses require an appropriate grant. Publisher rights are separate.";
const ARTICLE_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];
const LIMITS = { maxBytes: 5 * 1024 * 1024, maxRedirects: 5, timeoutMs: 30_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
type Provider = "rss" | "serpapi" | "gdelt";
interface NewsItem {
  provider: Provider;
  indexUrl: string;
  indexLocator: string;
  query: string;
  guid: string;
  title: string;
  link: string;
  publisher: string;
  publisherUrl: string | null;
  authors: string[];
  publishedRaw: string | null;
  dateKind: "published_at" | "index_seen_at";
  description: string;
  copyright: string | null;
  storyId: string | null;
  language: string | null;
  sourceCountry: string | null;
}
interface ArticlePayload {
  transport: "publisher" | "index";
  publisherAccess: HttpResult["access"];
  resolutionMethod: string;
  retainedCapture?: { sourceVersionId: string; metadata: Record<string, unknown> };
}
interface ArticleExtraction {
  extraction: DocumentExtraction;
  title: string;
  authors: string[];
  sourceDates: SourceDate[];
  canonical: string;
  provenance: Provenance[];
  saleListing?: SaleListingExtraction;
}
interface SaleListingExtraction {
  metadata: { sourceUrl: string; price?: { amount: number; currency: string }; description?: string; provenance: Provenance[] };
  imageCandidates: SourceImageCandidate[];
  native: { id: string; category: string; storage: string; complexId?: string };
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown): string { return typeof value === "string" ? normalizeText(value) : ""; }

function safeUrl(value: unknown, base?: string): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try { return canonicalUrl(validatePublicUrl(new URL(value, base).toString(), undefined, LIMITS.maxUrlLength).toString()); }
  catch { return null; }
}
function krishaComplexUrl(value: string, base?: string): string | undefined {
  try {
    const url = validatePublicUrl(new URL(value, base).toString(), ["krisha.kz", "www.krisha.kz"], LIMITS.maxUrlLength);
    if (url.protocol !== "https:" || !/^\/complex\/show\/[^/]+\/[^/]+\/?$/u.test(url.pathname)) return;
    return canonicalUrl(url.toString());
  } catch { return; }
}

function buildQuery(input: DiscoveryInput, target: SourceTarget | undefined, provider: Provider): string {
  if (input.query?.trim()) return input.query.trim();
  const quote = (value: string) => `"${value.replace(/["\r\n]/g, " ").trim()}"`;
  // Registry labels (МЖК "Name") are not exact publisher phrases. Relax only discovery, never identity evidence.
  const projectNames = [...new Set([target?.projectName, ...(target?.projectAliases ?? [])]
    .filter((name): name is string => Boolean(name))
    .map(projectSearchName)
    .filter(Boolean))];
  // Compound OR queries do not reliably expand locality aliases (Оскемен / Усть-Каменогорск).
  const cities = cityAliases(target?.city).map(quote);
  const citySuffix = cities.length ? ` ${cities.length === 1 ? cities[0] : `(${cities.join(" OR ")})`}` : "";
  const companyNames = [...new Set([...(target?.developerNames ?? []), ...(target?.companies ?? []).flatMap((company) => company.names)])];
  const bins = [...new Set([...(target?.bins ?? []), ...(target?.companies ?? []).flatMap((company) => company.bins)])];
  const clauses = provider === "gdelt" ? [...projectNames, ...companyNames, ...bins].slice(0, 12).map(quote) : [
    ...projectNames.slice(0, 6).map((name) => `${quote(name)}${citySuffix}`),
    ...(target?.address ? [`${quote(target.address)}${citySuffix}`] : []),
    ...companyNames.slice(0, 4).map(quote), ...bins.slice(0, 4).map(quote),
  ];
  if (!clauses.length) return "";
  const query = clauses.length === 1 ? clauses[0]! : `(${clauses.join(" OR ")})`;
  return provider === "gdelt" ? `${query} sourcecountry:kazakhstan` : query;
}

function itemFromRecord(record: SourceRecord): NewsItem {
  const item = record.data?.news;
  if (!object(item) || !["rss", "serpapi", "gdelt"].includes(String(item.provider)) ||
    !["indexUrl", "indexLocator", "query", "guid", "title", "link", "publisher", "description"].every((key) => typeof item[key] === "string") ||
    !["publisherUrl", "publishedRaw", "copyright", "storyId", "language", "sourceCountry"].every((key) => item[key] === null || typeof item[key] === "string") ||
    !Array.isArray(item.authors) || !item.authors.every((author: unknown) => typeof author === "string") ||
    item.dateKind !== "published_at" && item.dateKind !== "index_seen_at") throw new TypeError("News record lacks a valid index item");
  return {
    provider: item.provider as Provider, indexUrl: String(item.indexUrl), indexLocator: String(item.indexLocator), query: String(item.query),
    guid: String(item.guid), title: String(item.title), link: String(item.link), publisher: String(item.publisher), publisherUrl: item.publisherUrl as string | null,
    authors: item.authors, publishedRaw: item.publishedRaw as string | null, dateKind: item.dateKind,
    description: String(item.description), copyright: item.copyright as string | null, storyId: item.storyId as string | null,
    language: item.language as string | null, sourceCountry: item.sourceCountry as string | null,
  };
}
/** Reparse stored publisher bytes with their original index attribution, never a later search snippet. */
function itemFromCapture(record: SourceRecord, metadata: Record<string, unknown>): NewsItem {
  const current = itemFromRecord(record);
  return itemFromRecord({ ...record, data: { news: {
    ...current, provider: metadata.provider, indexUrl: metadata.indexUrl, indexLocator: metadata.indexLocator, query: metadata.query,
    title: metadata.indexTitle, description: metadata.indexDescription, publisher: metadata.publisher, publisherUrl: metadata.publisherUrl,
    link: metadata.googleNewsUrl ?? metadata.publisherArticleUrl ?? record.url, authors: metadata.indexAuthors,
    publishedRaw: metadata.indexPublishedRaw, dateKind: metadata.dateKind, copyright: metadata.copyright,
    storyId: metadata.storyId, language: metadata.language, sourceCountry: metadata.sourceCountry,
  } } });
}


function indexDocument(item: NewsItem, fetchedAt: string): FetchedDocument {
  return { body: new TextEncoder().encode(JSON.stringify(item)), url: item.indexUrl, requestedUrl: item.indexUrl,
    contentType: "application/json", fetchedAt, status: 200, headers: {} };
}

function recordFromItem(item: NewsItem, fetchedAt: string, target: SourceTarget | undefined): SourceRecord {
  return { externalId: sha256(`${item.provider}:${item.guid || item.link}`), url: item.link, title: item.title, kind: "news",
    data: { news: item, ...(target ? { target } : {}) }, document: indexDocument(item, fetchedAt) };
}

function parseRss(document: FetchedDocument, query: string): NewsItem[] {
  const $ = load(decodeText(document.body), { xml: true });
  const channel = $("rss > channel");
  if (channel.length !== 1) throw new Error("Expected Google News RSS channel, not an HTML consent, challenge or error page");
  const copyright = text(channel.children("copyright").text()) || null;
  const items: NewsItem[] = [];
  channel.children("item").each((index, node) => {
    const row = $(node);
    const link = safeUrl(row.children("link").text());
    const title = text(row.children("title").text());
    if (!link || !title) throw new Error(`RSS item ${index} has no valid article URL/title`);
    const source = row.children("source");
    const author = row.children("author").text() || row.children("dc\\:creator").text();
    const description = normalizeText(load(row.children("description").text()).text());
    items.push({ provider: "rss", indexUrl: document.url, indexLocator: `rss:channel:item:${index}`, query,
      guid: text(row.children("guid").text()) || link, title, link, publisher: text(source.text()), publisherUrl: safeUrl(source.attr("url")),
      authors: author ? [text(author)] : [], publishedRaw: text(row.children("pubDate").text()) || null, dateKind: "published_at",
      description, copyright, storyId: null, language: text(channel.children("language").text()) || null, sourceCountry: null });
  });
  return items;
}

function parseSerpApi(value: unknown, indexUrl: string, query: string): NewsItem[] {
  if (!object(value)) throw new Error("Expected SerpAPI response object");
  if (value.error) throw new Error(`SerpAPI: ${text(value.error) || "unsuccessful search"}`);
  if (!Array.isArray(value.news_results)) {
    if (object(value.search_information) && /no results/i.test(text(value.search_information.news_results_state))) return [];
    throw new Error("SerpAPI response has no news_results array or explicit empty-result state");
  }
  const items: NewsItem[] = [];
  const visit = (rows: unknown[], locator: string, inheritedStory: string | null, depth: number) => {
    if (depth > 3 || items.length >= 250) return;
    rows.forEach((row: unknown, index: number) => {
      if (!object(row)) throw new Error("SerpAPI news result is not an object");
      const path = `${locator}[${index}]`;
      const storyId = text(row.story_token) || inheritedStory;
      if (Array.isArray(row.stories)) visit(row.stories, `${path}.stories`, storyId, depth + 1);
      const link = safeUrl(row.link);
      if (!link && Array.isArray(row.stories)) return;
      const title = text(row.title);
      if (!link || !title) throw new Error(`SerpAPI ${path} has no valid publisher article URL/title`);
      const source = object(row.source) ? row.source : {};
      const authors = Array.isArray(source.authors) ? source.authors.filter((author: unknown): author is string => typeof author === "string").map((author) => text(author)) : [];
      items.push({ provider: "serpapi", indexUrl, indexLocator: `json:${path}`, query, guid: link, title, link,
        publisher: text(source.name) || new URL(link).hostname, publisherUrl: safeUrl(source.link), authors,
        publishedRaw: text(row.iso_date) || text(row.date) || null, dateKind: "published_at", description: text(row.snippet),
        copyright: null, storyId, language: null, sourceCountry: null });
    });
  };
  visit(value.news_results, "news_results", null, 0);
  return items;
}

function parseGdelt(value: unknown, indexUrl: string, query: string): NewsItem[] {
  if (!object(value) || !Array.isArray(value.articles)) throw new Error("GDELT did not return an articles array; text/HTML errors are not empty results");
  return value.articles.map((row: unknown, index: number) => {
    if (!object(row)) throw new Error("GDELT article is not an object");
    const link = safeUrl(row.url);
    const title = text(row.title);
    if (!link || !title) throw new Error(`GDELT article ${index} has no valid URL/title`);
    return { provider: "gdelt", indexUrl, indexLocator: `json:articles[${index}]`, query, guid: link, title, link,
      publisher: text(row.domain) || new URL(link).hostname, publisherUrl: new URL(link).origin, authors: [],
      publishedRaw: text(row.seendate) || null, dateKind: "index_seen_at", description: "", copyright: null, storyId: null,
      language: text(row.language) || null, sourceCountry: text(row.sourcecountry) || null };
  });
}

async function discoverNews(sourceId: "google-news" | "gdelt-news", input: DiscoveryInput, context?: ConnectorContext): Promise<DiscoveryResult> {
  const coverage = sourceCoverage("Bounded news-index search and independently fetched original publisher articles; never a complete archive.", [
    "A search hit is a candidate, not proof of project/company identity. Index descriptions are not article full text.",
    "Syndicated articles keep separate publisher identities; a shared title is only a story candidate, not independent corroboration.",
    "Google may replace requested KZ/ru locale; the effective index URL is retained. GDELT searches an English-translated rolling 3-month index.",
    "Index/API access grants no automatic publisher full-text republication, AI or personal-data rights.",
  ]);
  const configuredProvider = context?.settings?.provider;
  if (sourceId === "google-news" && configuredProvider !== undefined && configuredProvider !== "rss" && configuredProvider !== "serpapi") return failedDiscovery(sourceAccess("needs_configuration", "Google News provider must be rss or serpapi."), coverage);
  const provider: Provider = sourceId === "gdelt-news" ? "gdelt" : configuredProvider === "serpapi" ? "serpapi" : "rss";
  if (provider === "rss" && context?.settings?.rssCollectionPermitted !== true) return failedDiscovery(sourceAccess("permission_required", RSS_TERMS, {
    action: `Use a suitable RSS grant via settings.rssCollectionPermitted=true, keyless gdelt-news, or optional SerpAPI Free (250 searches/month): ${SIGNUP}`,
  }), { ...coverage, limitations: [...coverage.limitations, RSS_TERMS] });
  const apiKey = context?.credentials?.apiKey;
  if (provider === "serpapi" && !apiKey) return failedDiscovery(sourceAccess("needs_configuration", "SerpAPI google_news requires a private API key; no request was made.", { action: `Free account: ${SIGNUP}; resolve the key into context.credentials.apiKey.` }), coverage);
  const target = sourceTargetFromRecord({ externalId: "query", url: "https://news.google.com/", data: { target: input.target } });
  const query = buildQuery(input, target, provider);
  if (!query || query.length > 1_500) return failedDiscovery(sourceAccess("needs_configuration", "Provide a bounded news query or a valid target with project/company identifiers."), coverage);
  if (input.cursor !== undefined && (!/^\d+$/.test(input.cursor) || Number(input.cursor) > 250)) return failedDiscovery(sourceAccess("error", "Invalid news-index offset cursor."), coverage);
  const limit = Math.min(100, Math.max(1, Number.isFinite(input.limit) ? Math.floor(input.limit!) : 10));
  const indexUrl = new URL(provider === "rss" ? "https://news.google.com/rss/search" : provider === "serpapi" ? "https://serpapi.com/search.json" : "https://api.gdeltproject.org/api/v2/doc/doc");
  if (provider === "gdelt") {
    indexUrl.search = new URLSearchParams({ query, mode: "artlist", format: "json", maxrecords: String(Math.min(250, limit + Number(input.cursor ?? 0))), timespan: "3m", sort: "datedesc" }).toString();
  } else {
    indexUrl.search = new URLSearchParams({ q: query, hl: "ru", gl: provider === "rss" ? "KZ" : "kz", ...(provider === "rss" ? { ceid: "KZ:ru" } : { engine: "google_news" }) }).toString();
  }
  const publicIndexUrl = indexUrl.toString();
  if (provider === "serpapi") indexUrl.searchParams.set("api_key", apiKey!); // Official API contract is query-key only; never retain this URL.
  const result = await (context?.http ?? defaultHttpClient).request(indexUrl.toString(), {
    allowedHosts: [indexUrl.hostname], signal: context?.signal, limits: { ...LIMITS, ...(provider === "gdelt" ? { minIntervalMs: 6_000 } : {}) },
    acceptedMediaTypes: provider === "rss" ? ["application/xml", "text/xml", "application/rss+xml"] : ["application/json", "text/json", "text/plain"],
    headers: { "accept-language": "ru-RU,ru;q=0.9,kk;q=0.7", accept: provider === "rss" ? "application/rss+xml,application/xml,text/xml" : "application/json" },
  });
  const redact = (message: string) => apiKey ? message.replaceAll(apiKey, "[REDACTED]").replaceAll(encodeURIComponent(apiKey), "[REDACTED]") : message;
  if (result.access.status !== "available" || !result.document) return failedDiscovery({ ...result.access, message: redact(result.access.message) }, coverage);
  try {
    const document = result.document;
    const effectiveUrl = provider === "serpapi" ? publicIndexUrl : document.url;
    const items = provider === "rss" ? parseRss(document, query) : provider === "serpapi" ? parseSerpApi(JSON.parse(redact(decodeText(document.body))), publicIndexUrl, query) : parseGdelt(JSON.parse(decodeText(document.body)), effectiveUrl, query);
    const unique = new Map<string, NewsItem>();
    for (const item of items) unique.set(`${item.guid}:${item.publisher}`, item);
    const selected = [...unique.values()];
    const offset = Number(input.cursor ?? 0);
    const limitations = [...coverage.limitations, ...(provider === "rss" ? [RSS_TERMS] : []),
      ...(provider === "rss" && new URL(effectiveUrl).searchParams.get("gl") !== "KZ" ? [`Google replaced requested gl=KZ with ${new URL(effectiveUrl).searchParams.get("gl") ?? "unspecified"}; country restriction is not guaranteed.`] : [])];
    return { access: { ...result.access, message: redact(result.access.message) }, records: selected.slice(offset, offset + limit).map((item) => recordFromItem(item, document.fetchedAt, target)),
      coverage: { ...coverage, limitations }, ...(offset + limit < selected.length ? { nextCursor: String(offset + limit) } : {}) };
  } catch (error) { return failedDiscovery(sourceAccess("error", redact(error instanceof Error ? error.message : "News index parsing failed")), coverage); }
}

function googleEncodedUrl(link: string): string | null {
  const id = new URL(link).pathname.match(/\/(?:articles|read)\/([\w-]+)$/)?.[1];
  if (!id) return null;
  const bytes = Buffer.from(id, "base64url");
  let position = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 35 && position < bytes.length; shift += 7) {
      const byte = bytes[position++]!; value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
    }
    throw new Error("Invalid Google article envelope");
  };
  try {
    while (position < bytes.length) {
      const wire = varint() & 7;
      if (wire === 0) { varint(); continue; }
      if (wire !== 2) return null;
      const length = varint();
      if (length > bytes.length - position) return null;
      const candidate = bytes.subarray(position, position + length).toString("utf8");
      position += length;
      if (/^https?:\/\//.test(candidate)) return safeUrl(candidate);
    }
  } catch { return null; }
  return null;
}

function rpcPublisherUrl(body: string): string | null {
  for (const line of body.split("\n")) {
    if (!line.trim().startsWith("[")) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(parsed)) continue;
    for (const row of parsed) {
      if (!Array.isArray(row) || row[0] !== "wrb.fr" || row[1] !== "Fbv4je" || typeof row[2] !== "string") continue;
      const decoded: unknown = JSON.parse(row[2]);
      if (Array.isArray(decoded) && decoded[0] === "garturlres") return safeUrl(decoded[1]);
    }
  }
  return null;
}

async function publisherDocument(item: NewsItem, context?: ConnectorContext): Promise<{ result: HttpResult; method: string }> {
  const http = context?.http ?? defaultHttpClient;
  const request = async (url: string): Promise<HttpResult> => {
    const result = await http.request(url, { acceptedMediaTypes: ARTICLE_TYPES, limits: LIMITS, signal: context?.signal });
    if (result.access.status === "available" && result.document?.contentType.includes("html")) {
      const $ = load(decodeText(result.document.body));
      if ($("#challenge-form, .g-recaptcha, #captcha-form").length || /^(?:just a moment|access denied|captcha)/i.test($("title").text().trim())) {
        return { access: sourceAccess("needs_user_action", "Source returned an access challenge instead of an article; no bypass attempted.", { httpStatus: result.document.status }) };
      }
    }
    return result;
  };
  const initial = validatePublicUrl(item.link, undefined, LIMITS.maxUrlLength);
  if (initial.hostname !== "news.google.com") return { result: await request(initial.toString()), method: "index_publisher_url" };
  const legacy = googleEncodedUrl(initial.toString());
  if (legacy && new URL(legacy).hostname !== "news.google.com") return { result: await request(legacy), method: "google_embedded_publisher_url" };
  initial.searchParams.set("hl", "ru"); initial.searchParams.set("gl", "KZ"); initial.searchParams.set("ceid", "KZ:ru");
  const wrapper = await request(initial.toString());
  if (wrapper.access.status !== "available" || !wrapper.document) return { result: wrapper, method: "google_article_redirect" };
  const wrapperUrl = validatePublicUrl(wrapper.document.url, undefined, LIMITS.maxUrlLength);
  if (wrapperUrl.hostname !== "news.google.com") {
    if (/(?:^|\.)(?:google\.com|googleusercontent\.com)$/.test(wrapperUrl.hostname)) return { result: { access: sourceAccess("needs_user_action", "Google returned a consent/challenge page, not a publisher article.") }, method: "google_article_redirect" };
    return { result: wrapper, method: "google_http_redirect" };
  }
  const $ = load(decodeText(wrapper.document.body));
  const fields = $("[data-n-a-id][data-n-a-ts][data-n-a-sg]").first();
  const id = fields.attr("data-n-a-id");
  const timestamp = fields.attr("data-n-a-ts");
  const signature = fields.attr("data-n-a-sg");
  const expectedId = initial.pathname.split("/").at(-1);
  if (!id || id !== expectedId || !timestamp || !/^\d{1,13}$/.test(timestamp) || !signature || !/^[\w-]{1,300}$/.test(signature)) return { result: { access: sourceAccess("unsupported", "Google wrapper did not expose its public article-resolution fields; index item retained without full text.") }, method: "google_public_article_rpc" };
  const locale = wrapperUrl.searchParams.get("gl") ?? "RU";
  const argument = ["garturlreq", [["ru", locale, ["FINANCE_TOP_INDICES", "WEB_TEST_1_0_0"], null, null, 1, 1, `${locale}:ru`, null, 1, null, null, null, null, null, 0, null, null, [1608992183, 723341000]], "ru", locale, 1, [2, 3, 4, 8], 1, 0, "655000234", 0, 0, null, 0], id, Number(timestamp), signature];
  const rpc = await http.request("https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je", {
    method: "POST", allowedHosts: ["news.google.com"], headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ "f.req": JSON.stringify([[["Fbv4je", JSON.stringify(argument), null, "generic"]]]) }).toString(),
    acceptedMediaTypes: ["application/json", "text/plain"], limits: LIMITS, signal: context?.signal,
  });
  if (rpc.access.status !== "available" || !rpc.document) return { result: rpc, method: "google_public_article_rpc" };
  const publisherUrl = rpcPublisherUrl(decodeText(rpc.document.body));
  if (!publisherUrl || new URL(publisherUrl).hostname === "news.google.com") return { result: { access: sourceAccess("unsupported", "Google article resolution returned no publisher URL; index item retained without full text.") }, method: "google_public_article_rpc" };
  return { result: await request(publisherUrl), method: "google_public_article_rpc" };
}
/** Krisha's Kazakh route is the same native advert; keep source bytes but canonicalize identity. */
function krishaSaleRoute(value: string): { id: string; url: string } | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return; }
  const id = /^\/(?:kz\/)?a\/show\/([1-9]\d{0,11})\/?$/u.exec(url.pathname)?.[1];
  if (!["krisha.kz", "www.krisha.kz"].includes(url.hostname) || url.protocol !== "https:" || !id) return;
  url.pathname = `/a/show/${id}`;
  return { id, url: canonicalUrl(url.toString()) };
}

/** A native sale advert is positive listing evidence; article price mentions are not. */
function extractSaleListing($: CheerioAPI, document: FetchedDocument): SaleListingExtraction | undefined {
  const route = krishaSaleRoute(document.url);
  if (!route) return;
  const id = route.id;
  let data: Record<string, unknown>;
  try { data = windowData($); } catch { return; } // Optional native data is never executed or guessed.
  const advert = data.advert;
  if (!object(advert) || String(advert.id) !== id || advert.sectionAlias !== "prodazha" || !text(advert.categoryAlias)) return;
  const sourceUrl = document.url;
  const provenance: Provenance[] = [
    { sourceUrl, locator: "json:window.data.advert.id", quote: String(advert.id) },
    { sourceUrl, locator: "json:window.data.advert.sectionAlias", quote: advert.sectionAlias },
    { sourceUrl, locator: "json:window.data.advert.categoryAlias", quote: String(advert.categoryAlias) },
  ];
  const metadata: SaleListingExtraction["metadata"] = { sourceUrl, provenance };
  const priceText = text($(".offer__price").first().text());
  const priceMatch = /^(\d[\d\s]*(?:[.,]\d{1,2})?)\s*(₸|KZT|тенге|USD|\$|EUR|€|RUB|₽)$/iu.exec(priceText);
  if (priceMatch) {
    const amount = Number(priceMatch[1]!.replace(/\s/g, "").replace(",", "."));
    const symbol = priceMatch[2]!.toUpperCase();
    const currency = ["₸", "KZT", "ТЕНГЕ"].includes(symbol) ? "KZT" : ["$", "USD"].includes(symbol) ? "USD" : ["€", "EUR"].includes(symbol) ? "EUR" : "RUB";
    // Both independently captured fields must agree; no per-m² amount or nearby recommendation price.
    if (Number.isFinite(amount) && amount > 0 && advert.hasPrice === true && advert.price === amount) {
      metadata.price = { amount, currency };
      provenance.push({ sourceUrl, locator: "json:window.data.advert.price", quote: String(advert.price) },
        { sourceUrl, locator: "html:.offer__price:0", quote: priceText });
    }
  }
  const descriptionHeadings = $(".offer__bio-title").filter((_, node) => text($(node).text()) === "Описание");
  const descriptionCandidates = descriptionHeadings.length === 1 ? descriptionHeadings.next(".text").find(".js-description") : $();
  const descriptions = descriptionCandidates.toArray().filter(node => !$(node).closest("[hidden],[aria-hidden='true'],.hidden").length);
  const descriptionNode = descriptions.length === 1 ? descriptions[0] : undefined;
  const description = descriptionNode ? text($(descriptionNode).text()) : "";
  if (description) {
    metadata.description = description;
    provenance.push({ sourceUrl, locator: 'html:.offer__bio-title:contains("Описание") + .text > .js-description:0', quote: description });
  }
  const imageCandidates: SourceImageCandidate[] = [];
  const seen = new Set<string>();
  for (const [index, value] of (Array.isArray(advert.photos) ? advert.photos.slice(0, 100) : []).entries()) {
    if (!object(value)) continue;
    const width = typeof value.w === "number" && Number.isFinite(value.w) && value.w > 0 && value.w <= 100_000 ? value.w : undefined;
    const height = typeof value.h === "number" && Number.isFinite(value.h) && value.h > 0 && value.h <= 100_000 ? value.h : undefined;
    const candidate = createImageCandidate(value.src, sourceUrl, { placement: "advertisement",
      ...(text(value.alt) ? { alt: text(value.alt) } : {}), ...(text(value.title) ? { caption: text(value.title) } : {}),
      ...(width ? { width } : {}), ...(height ? { height } : {}),
      provenance: { sourceUrl, locator: `json:window.data.advert.photos[${index}].src`, quote: typeof value.src === "string" ? value.src : undefined } });
    // Keep interiors AND exteriors for the existing visual relevance/type gate, never pre-approve a project cover.
    if (candidate && !seen.has(candidate.url)) { imageCandidates.push(candidate); seen.add(candidate.url); }
  }
  return { metadata, imageCandidates, native: { id, category: String(advert.categoryAlias),
    storage: text(advert.storage) || "unknown",
    ...(typeof advert.complexId === "number" && Number.isSafeInteger(advert.complexId) && advert.complexId > 0 ? { complexId: String(advert.complexId) } : {}) } };
}

/** Native apartment-sale capture shared by catalogue discovery and direct public-web records. */
export function normalizeKrishaApartmentSale(fetched: FetchResult, sourceId: string): NormalizedSourceRecord | undefined {
  const document = fetched.document;
  if (fetched.access.status !== "available" || !document || !document.contentType.includes("html")) return;
  const route = krishaSaleRoute(document.url);
  if (!route) return;
  const $ = load(decodeText(document.body));
  const sale = extractSaleListing($, document);
  if (!sale || sale.native.category !== "kvartiry") return;
  const recordRoute = sourceId === "krisha-projects" ? krishaSaleRoute(fetched.record.url) : undefined;
  const nativeRecordId = fetched.record.externalId === sale.native.id;
  const canonicalUrlHash = !!recordRoute && fetched.record.externalId === sha256(canonicalUrl(fetched.record.url));
  if (sourceId === "krisha-projects" && (!recordRoute || recordRoute.id !== sale.native.id || (!nativeRecordId && !canonicalUrlHash))) {
    throw new Error("Krisha: native advert ID differs from discovered record.");
  }
  const fields = [
    { text: text($("h1").first().text()), locator: "html:h1:0" },
    { text: text($(".offer__short-description").first().text()), locator: "html:.offer__short-description:0" },
    ...(sale.metadata.description ? [{ text: sale.metadata.description, locator: 'html:.offer__bio-title:contains("Описание") + .text > .js-description:0' }] : []),
    ...(sale.metadata.price ? [{ text: text($(".offer__price").first().text()), locator: "html:.offer__price:0" }] : []),
  ].filter(field => field.text);
  const value = fields.map(field => field.text).join("\n\n");
  let offset = 0;
  const fragments = fields.map(field => { const start = offset; offset += field.text.length + 2; return { ...field, start, end: start + field.text.length }; });
  const target = sourceTargetFromRecord(fetched.record);
  // A same-name/city advert is not an exact house binding. Never use its map point as identity.
  let identity = target ? matchSourceTarget(value, { ...target, projectName: undefined, projectAliases: [] }, document.url) : undefined;
  const discovery = object(fetched.record.data?.krishaSaleDiscovery) ? fetched.record.data.krishaSaleDiscovery : undefined;
  const queryProvenance = Array.isArray(discovery?.queryProvenance) ? discovery.queryProvenance.filter((entry): entry is Provenance =>
    object(entry) && typeof entry.sourceUrl === "string" && typeof entry.locator === "string" &&
    (entry.quote === undefined || typeof entry.quote === "string")) as Provenance[] : [];
  const nativeComplexId = sale.native.complexId;
  const verifiedComplexId = typeof discovery?.verifiedComplexId === "string" ? discovery.verifiedComplexId : undefined;
  const verifiedCardUrl = typeof discovery?.verifiedCardUrl === "string" ? krishaComplexUrl(discovery.verifiedCardUrl) : undefined;
  const detailAnchors = $(".offer__advert-short-info a[href]").toArray().flatMap(node => {
    const href = $(node).attr("href");
    const url = href ? krishaComplexUrl(href, document.url) : undefined;
    return href && url ? [{ href, url }] : [];
  });
  const cardIdProofs = queryProvenance.filter(proof => proof.locator === "json:window.data.complex.id" &&
    proof.quote === verifiedComplexId && krishaComplexUrl(proof.sourceUrl) === verifiedCardUrl);
  const catalogueLinkLocator = verifiedComplexId
    ? `html:.complex-cards--search .complex-card[data-complex-id="${verifiedComplexId}"] a.complex-card__main-block` : "";
  const catalogueLinkProofs = queryProvenance.filter(proof => proof.locator === catalogueLinkLocator &&
    typeof proof.quote === "string" && krishaComplexUrl(proof.quote, proof.sourceUrl) === verifiedCardUrl);
  const targetBindingMatches = sourceId === "krisha-projects" && !!target?.projectId &&
    discovery?.verifiedProjectId === target.projectId &&
    discovery?.verifiedTargetHash === sha256(canonicalJson(target));
  const nativeIdentityVerified = targetBindingMatches && discovery?.radiusBound !== true &&
    !!nativeComplexId && discovery?.complexId === nativeComplexId && verifiedComplexId === nativeComplexId &&
    !!verifiedCardUrl && cardIdProofs.length === 1 && catalogueLinkProofs.length === 1 &&
    detailAnchors.length === 1 && detailAnchors[0]!.url === verifiedCardUrl;
  if (nativeIdentityVerified && target?.projectId) {
    identity = { status: "matched", method: "programmatic", subject: { type: "project", id: target.projectId },
      evidence: [catalogueLinkProofs[0]!, cardIdProofs[0]!,
        { sourceUrl: document.url, locator: "html:.offer__advert-short-info a[href]", quote: detailAnchors[0]!.href },
        { sourceUrl: document.url, locator: "json:window.data.advert.complexId", quote: nativeComplexId! }],
      reasons: ["The native advert complex ID and unique complex link agree with the verified catalogue card bound to this exact target."] };
  }
  if (identity?.status === "matched" && identity.subject?.type === "project") {
    // The generic matcher compares house/slash/letter suffixes; keep explicit corpus/building scope too.
    const [expectedParts, actualParts] = [target?.address ?? "", fields.slice(0, 2).map(field => field.text).join("\n")].map(location =>
      [...new Set([...location.matchAll(/(?:^|[^\p{L}])(корпус|корп\.?|строение|стр\.?|блок)\s*[:№-]?\s*([\dа-яa-z/-]+)/giu)]
        .map(match => `${/^корп/iu.test(match[1]!) ? "корпус" : /^блок/iu.test(match[1]!) ? "блок" : "строение"}:${match[2]!.toLowerCase()}`))].sort());
    if (JSON.stringify(expectedParts) !== JSON.stringify(actualParts)) {
      identity.status = "ambiguous";
      identity.subject = null;
      identity.reasons.push("Explicit corpus/building/block differs or is absent on one side; whole-complex identity does not confirm an individual building.");
    }
  }
  const provenance = [...sale.metadata.provenance, ...fields.map(field => ({ sourceUrl: document.url, locator: field.locator, quote: field.text }))];
  const basis = `${document.url} — independently captured sale listing: source URL and advertised price/currency only; factual information, Article 6(4): https://adilet.zan.kz/rus/docs/Z960000006_. No description, images or original HTML republication grant.`;
  const krishaSale = { nativeId: sale.native.id, section: "prodazha", category: sale.native.category,
    storage: sale.native.storage, active: sale.native.storage === "live",
    sellerRole: typeof discovery?.sellerRole === "string" ? discovery.sellerRole : "unknown",
    ...(sale.native.complexId ? { complexId: sale.native.complexId } : {}),
    ...(typeof discovery?.queryUrl === "string" ? { queryUrl: discovery.queryUrl } : {}), queryProvenance };
  return { sourceId, externalId: sourceId === "krisha-projects" ? sale.native.id : fetched.record.externalId, url: route.url, title: fields[0]?.text || sale.native.id,
    kind: "advertisement", fetchedAt: document.fetchedAt,
    ...contentHashes(document.body, { value, sale: sale.metadata, krishaSale }, { value, sale: sale.metadata, krishaSale, images: sale.imageCandidates.map(image => image.url) }),
    parserVersion: "krisha-apartment-sale-2", text: value, pages: [{ number: 1, text: value, fragments }],
    extractionStatus: value ? "ready" : "partial", dates: extractHtmlSourceDates($, document.url), participants: [], geometries: [],
    imageCandidates: sale.imageCandidates, provenance, ...(identity ? { identity } : {}),
    metadata: { ...(nativeIdentityVerified ? { nativeIdentityVerified: true } : {}),
      saleListing: sale.metadata, krishaSale, sourceDomainStatus: "aggregator_not_official",
      contentType: document.contentType, requestedUrl: document.requestedUrl, finalUrl: document.url,
      publicFactsPermitted: true, publicFactsBasis: basis, rawPublicDisplay: false,
      publicProjection: { kind: "facts", sourceUrl: document.url, basis,
        text: JSON.stringify({ sourceUrl: document.url, ...(sale.metadata.price ? { price: sale.metadata.price } : {}) }),
        provenance: sale.metadata.provenance.filter(entry => entry.locator === "json:window.data.advert.price" || entry.locator === "html:.offer__price:0") } },
    warnings: ["Seller category is source-reported, not a receipt of payment or proof of developer ownership.",
      ...(!krishaSale.active ? ["The captured apartment-sale advert is not verified live; do not count it as a current offer."] : [])] };
}

async function extractArticle(document: FetchedDocument): Promise<ArticleExtraction> {
  const sourceUrl = document.url;
  if (document.contentType === "text/plain") {
    const value = normalizeText(decodeText(document.body));
    return { extraction: { status: value ? "ready" : "partial", text: value, pages: [{ number: 1, text: value, fragments: value ? [{ text: value, start: 0, end: value.length, locator: "text:0" }] : [] }],
      needsOcrPages: [], language: detectLanguage(value), parserVersion: VERSION, warnings: [] }, title: "", authors: [], sourceDates: [], canonical: canonicalUrl(sourceUrl),
      provenance: value ? [{ sourceUrl, locator: "text:0", quote: value }] : [] };
  }
  const $ = load(decodeText(document.body));
  const saleListing = extractSaleListing($, document);
  const declaredCanonical = safeUrl($("link[rel='canonical']").first().attr("href"), sourceUrl);
  const publisherHost = (url: string) => new URL(url).hostname.replace(/^(?:www|amp)\./, "");
  const canonical = declaredCanonical && publisherHost(declaredCanonical) === publisherHost(sourceUrl) ? declaredCanonical : canonicalUrl(sourceUrl);
  let title = text($("meta[property='og:title']").attr("content")) || text($("h1").first().text()) || text($("title").text());
  const authors = new Set<string>();
  for (const node of $("meta[name='author'], meta[property='article:author'], [rel='author'], [itemprop='author']").toArray()) {
    const author = text($(node).attr("content") ?? $(node).text());
    if (author && !/^https?:/.test(author)) authors.add(author);
  }
  const sourceDates = extractHtmlSourceDates($, sourceUrl);
  const structuredBodies: { text: string; locator: string }[] = [];
  const visit = (value: unknown, path: string, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(value)) { value.forEach((entry: unknown, index: number) => visit(entry, `${path}[${index}]`, depth + 1)); return; }
    if (!object(value)) return;
    const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
    if (types.some((type: unknown) => typeof type === "string" && /^(?:NewsArticle|Article|ReportageNewsArticle|BlogPosting)$/.test(type))) {
      if (!title) title = text(value.headline);
      const authorRows = Array.isArray(value.author) ? value.author : [value.author];
      for (const author of authorRows) { const name = typeof author === "string" ? text(author) : object(author) ? text(author.name) : ""; if (name) authors.add(name); }
      if (typeof value.articleBody === "string" && value.articleBody.trim()) structuredBodies.push({ text: normalizeText(value.articleBody), locator: `${path}.articleBody` });
    }
    if (value["@graph"] !== undefined) visit(value["@graph"], `${path}.@graph`, depth + 1);
  };
  $("script[type='application/ld+json']").each((index, node) => { try { visit(JSON.parse($(node).text()), `html:script:ld+json:${index}`, 0); } catch { /* A malformed optional JSON-LD block is not article text. */ } });
  const structuredBody = structuredBodies.sort((a, b) => b.text.length - a.text.length)[0];
  if (structuredBody) {
    const body = structuredBody;
    const extraction: DocumentExtraction = { status: "ready", text: body.text, pages: [{ number: 1, text: body.text, fragments: [{ text: body.text, start: 0, end: body.text.length, locator: body.locator }] }],
      needsOcrPages: [], language: detectLanguage(body.text), parserVersion: VERSION, warnings: [] };
    return { extraction, title, authors: [...authors], sourceDates, canonical, saleListing, provenance: [{ sourceUrl, locator: body.locator, quote: body.text }] };
  }
  $("script, style, nav, header, footer, aside, form, [hidden], [aria-hidden='true'], .related, .related-news, .recommendations, .share, .share-buttons, .social-share, .socials, .comments, .comments_box, .subscribe, .subscription, .cookie-banner").remove();
  const selectors = ["[itemprop='articleBody']", ".article__body", ".article-body", ".article-text", ".article-content", ".article_content", ".news-text", ".news-content", ".newscont .text", ".entry-content", ".post-content", ".content_text", "article", "main"];
  let best: { extraction: DocumentExtraction; locator?: string } | undefined;
  for (const selector of selectors) {
    for (const [index, node] of $(selector).toArray().entries()) {
      const extraction = extractHtml(`<article>${$.html(node)}</article>`, sourceUrl, 500_000);
      if (!extraction.text || (selector === "main" || selector === "article") && !$(node).find("p, blockquote").length) continue;
      if (!best || extraction.text.length > best.extraction.text.length) best = { extraction, locator: `html:${selector}:${index}` };
    }
    if (best) break; // Prefer explicit article-body markup over a larger page/main containing unrelated cards.
  }
  if (!best) {
    // The shared reader reveals only confirmed streamed segments; use captured bytes, not the DOM stripped above.
    const extraction = await extractReadableHtml(document.body, sourceUrl, 500_000);
    // Library baseline rescue can return a shell's heading alone; that is metadata, not an article body.
    const headings = new Set($("h1, h2, h3, h4, h5, h6").toArray().map(node => text($(node).text())));
    const hasBody = extraction.pages.some(page => page.fragments.some(fragment => {
      const value = text(fragment.text);
      return value && !headings.has(value);
    }));
    if (extraction.text && hasBody) best = { extraction };
  }
  if (!best) return { extraction: { status: "partial", text: "", pages: [], needsOcrPages: [], language: "unknown", parserVersion: VERSION, warnings: ["Publisher HTML exposed no identifiable article body; index text remains separate."] }, title, authors: [...authors], sourceDates, canonical, saleListing, provenance: [] };
  const extracted: { extraction: DocumentExtraction; locator?: string } = best;
  if (saleListing) {
    // A listing's location/project fields are one source record, not unrelated article paragraphs.
    // Keep its title/address beside them so a different building is not hidden by a name/city match.
    const detailsNode = $(".offer__short-description").first().get(0);
    const details = detailsNode ? extractHtml($.html(detailsNode), sourceUrl, 100_000).text.replace(/\s+/gu, " ") : "";
    const page = extracted.extraction.pages.at(-1);
    if (details && page) {
      const fields = [{ text: text($("h1").first().text()), locator: "html:h1:0" },
        { text: details, locator: "html:.offer__short-description:0" }].filter(field => field.text);
      const appendix = fields.map(field => field.text).join("\n");
      let start = page.text.length + 2;
      page.text += `\n\n${appendix}`;
      extracted.extraction.text += `\n\n${appendix}`;
      for (const field of fields) {
        page.fragments.push({ ...field, start, end: start + field.text.length });
        start += field.text.length + 1;
      }
    }
  }
  return { extraction: { ...extracted.extraction, parserVersion: VERSION }, title, authors: [...authors], sourceDates, canonical, saleListing,
    provenance: extracted.extraction.pages.flatMap((page) => page.fragments.map((fragment) => ({ sourceUrl, locator: extracted.locator ? `${extracted.locator}:${fragment.locator ?? `page:${page.number}:text:${fragment.start}-${fragment.end}`}` : fragment.locator ?? `page:${page.number}:text:${fragment.start}-${fragment.end}`, quote: fragment.text, page: page.number }))) };
}

async function fetchNews(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
  try {
    const item = itemFromRecord(record);
    const { result, method } = await publisherDocument(item, context);
    const publisher = result.access.status === "available" && result.document;
    const payload: ArticlePayload = { transport: publisher ? "publisher" : "index", publisherAccess: result.access, resolutionMethod: method };
    return { access: sourceAccess("available", publisher ? "Publisher article received independently of the news index." : `News-index item retained; publisher ${result.access.status}: ${result.access.message}`),
      record: { ...record, ...(publisher ? { url: result.document!.url } : {}) }, document: publisher ? result.document : record.document ?? indexDocument(item, new Date().toISOString()), payload };
  } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "News fetch failed"), record }; }
}

async function normalizeNews(sourceId: string, fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
  if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize news access state ${fetched.access.status}`);
  const currentItem = itemFromRecord(fetched.record);
  const payload = fetched.payload;
  if (!object(payload) || payload.transport !== "publisher" && payload.transport !== "index" || !object(payload.publisherAccess)) throw new Error("News fetch lacks publisher/index transport provenance");
  const retained = object(payload.retainedCapture) && typeof payload.retainedCapture.sourceVersionId === "string" && object(payload.retainedCapture.metadata)
    ? { sourceVersionId: payload.retainedCapture.sourceVersionId, metadata: payload.retainedCapture.metadata } : undefined;
  const item = retained ? itemFromCapture(fetched.record, retained.metadata) : currentItem;
  const document = fetched.document;
  const article = payload.transport === "publisher" ? await extractArticle(document) : undefined;
  const hasArticle = Boolean(article?.extraction.text);
  const publisherAccess = !hasArticle && payload.transport === "publisher"
    ? sourceAccess("unsupported", "Publisher response exposed no readable article body; index metadata is not an updated publisher article.",
      { checkedAt: String(payload.publisherAccess.checkedAt), httpStatus: document.status })
    : payload.publisherAccess;
  const indexFields = [{ field: "title", value: item.title }, ...(item.description && item.description !== item.title ? [{ field: "description", value: item.description }] : [])];
  const indexText = indexFields.map(({ value }) => value).join("\n\n");
  const value = hasArticle ? article!.extraction.text : indexText;
  let offset = 0;
  const indexFragments = indexFields.map(({ field, value: entry }) => { const start = offset; offset += entry.length + 2; return { text: entry, start, end: start + entry.length, locator: `${item.indexLocator}:${field}` }; });
  const pages = hasArticle ? article!.extraction.pages : [{ number: 1, text: indexText, fragments: indexFragments }];
  const url = article?.canonical ?? item.link;
  const provenance: Provenance[] = hasArticle ? article!.provenance : indexFields.map(({ field, value: entry }) => ({ sourceUrl: item.indexUrl, locator: `${item.indexLocator}:${field}`, quote: entry }));
  const target = sourceTargetFromRecord(fetched.record);
  let identity: SourceIdentityMatch | undefined;
  let companyIdentity: SourceIdentityMatch | undefined;
  if (target) {
    identity = matchSourceTarget(value, target, hasArticle ? document.url : item.indexUrl, "publication");
    if (target.companyId || target.companies?.length) companyIdentity = matchSourceTarget(value, { companyId: target.companyId, companies: target.companies, developerNames: target.developerNames, bins: target.bins }, hasArticle ? document.url : item.indexUrl, "publication");
    if (!hasArticle) {
      for (const match of [identity, companyIdentity]) {
        if (match?.status !== "matched") continue;
        match.status = "ambiguous";
        match.subject = null;
        match.reasons.push("News-index metadata is only a candidate; publisher article text is unavailable.");
      }
    }
  }
  const sourceUrl = hasArticle ? document.url : item.indexUrl;
  const allFacts = extractStructuredFacts({ text: value, sourceUrl, pages });
  const factEvidence = identity?.status === "matched" ? identity.evidence.filter((entry) => entry.quote && entry.sourceUrl === sourceUrl) : [];
  const facts = target ? extractStructuredFacts({ text: factEvidence.map((entry) => entry.quote).join("\n\n"), sourceUrl,
    pages: factEvidence.map((entry) => ({ number: 1, text: entry.quote!, fragments: [{ text: entry.quote!, start: 0, end: entry.quote!.length, locator: entry.locator }] })) }) : allFacts;
  const dates = [...(article?.sourceDates ?? []), ...facts.dates.map(date => date.kind === "published_at" ? { ...date, kind: "mentioned_at" } : date)];
  for (const date of [{ raw: item.publishedRaw, kind: item.dateKind === "published_at" ? "index_published_at" : item.dateKind, sourceUrl: item.indexUrl, locator: `${item.indexLocator}:${item.dateKind}` }]) {
    if (!date.raw) continue;
    const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date.raw);
    const parsed = parseSourceDate(compact ? `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}Z` : date.raw) ?? (Number.isFinite(Date.parse(date.raw)) ? { value: new Date(date.raw).toISOString(), precision: "instant" as const, timeZone: "UTC" } : null);
    if (parsed) dates.push({ ...parsed, kind: date.kind, provenance: { sourceUrl: date.sourceUrl, locator: date.locator, quote: date.raw } });
  }
  const title = article?.title || item.title;
  const contentFingerprint = hasArticle ? sha256(normalizeText(value).replace(/\s+/g, " ")) : null;
  const storyTitle = item.publisher && item.title.endsWith(` - ${item.publisher}`) ? item.title.slice(0, -item.publisher.length - 3) : item.title;
  const saleListing = article?.saleListing;
  const saleFactsPermitted = !!saleListing && retained?.metadata.publicFactsPermitted !== false;
  const saleFactsBasis = saleListing ? `${document.url} — independently captured sale listing: source URL and advertised price/currency only; factual information, Article 6(4): https://adilet.zan.kz/rus/docs/Z960000006_. No description, images or original HTML republication grant.` : null;
  const publicProjection = !saleListing && hasArticle && target && identity?.status === "matched" && article!.authors.length
    ? publicAttributedQuotation({ text: value, target, sourceUrl: document.url, title, authors: article!.authors,
      evidence: identity.subject?.type === "project" ? identity.evidence : undefined }) : undefined;
  const publication = saleListing ? saleFactsPermitted ? {
    kind: "facts", sourceUrl: saleListing.metadata.sourceUrl, basis: saleFactsBasis,
    text: JSON.stringify({ sourceUrl: saleListing.metadata.sourceUrl, ...(saleListing.metadata.price ? { price: saleListing.metadata.price } : {}) }),
    provenance: saleListing.metadata.provenance.filter(entry => entry.locator === "json:window.data.advert.price" || entry.locator === "html:.offer__price:0"),
  } : undefined : publicProjection ?? (!target ? retained?.metadata.publicProjection : undefined);
  const saleSemantic = saleListing ? { saleListing: saleListing.metadata, saleListingImages: saleListing.imageCandidates.map(image => image.url) } : {};
  return { sourceId, externalId: fetched.record.externalId, url: canonicalUrl(url), title, kind: saleListing ? "advertisement" : "news", fetchedAt: document.fetchedAt,
    ...contentHashes(document.body, { text: value, title, dates, publisher: item.publisher, url, ...saleSemantic }, { text: value, title, publisher: item.publisher, url, ...saleSemantic }),
    parserVersion: VERSION, text: value, pages, extractionStatus: hasArticle ? article!.extraction.status : "partial", dates, participants: facts.participants,
    geometries: [], provenance, ...(identity ? { identity } : {}),
    imageCandidates: article?.saleListing?.imageCandidates ?? (payload.transport === "publisher" && document.contentType.includes("html") ? extractHtmlImageCandidates(decodeText(document.body), document.url) : []),
    metadata: { provider: item.provider, portal: item.publisher, publisher: item.publisher, publisherUrl: item.publisherUrl, publisherArticleUrl: payload.transport === "publisher" ? document.url : null,
      ...(saleListing ? { saleListing: saleListing.metadata, publicFactsPermitted: saleFactsPermitted, publicFactsBasis: saleFactsBasis, rawPublicDisplay: false }
        : hasArticle ? { saleListing: null, publicFactsPermitted: false, publicFactsBasis: null } : {}),
      googleNewsUrl: new URL(item.link).hostname === "news.google.com" ? item.link : null, indexUrl: item.indexUrl, indexLocator: item.indexLocator, query: item.query,
      indexTitle: item.title, indexDescription: item.description, indexPublishedRaw: item.publishedRaw, dateKind: item.dateKind,
      authors: [...new Set([...item.authors, ...(article?.authors ?? [])])], indexAuthors: item.authors, publisherAuthors: article?.authors ?? [],
      articleTextAvailable: hasArticle, textOrigin: hasArticle ? "publisher_article" : "news_index", publisherAccess, resolutionMethod: payload.resolutionMethod,
      retainedPublisherCapture: retained ? { sourceVersionId: retained.sourceVersionId, fetchedAt: document.fetchedAt,
        publisherAccess: retained.metadata.publisherAccess, resolutionMethod: retained.metadata.resolutionMethod } : null,
      latestIndexObservation: retained ? { observedAt: publisherAccess.checkedAt, indexUrl: currentItem.indexUrl, query: currentItem.query,
        title: currentItem.title, description: currentItem.description } : null,
      ...(retained?.metadata.aiUsePermitted === false ? { aiUsePermitted: false } : context?.permissions?.aiUse !== undefined ? { aiUsePermitted: context.permissions.aiUse } : {}),
      ...(retained?.metadata.publicDisplayPermitted === false ? { publicDisplayPermitted: false } : {}),
      storyId: item.storyId, storyCandidateKey: sha256(storyTitle.toLowerCase().replace(/\s+/g, " ")), storyCandidateBasis: "normalized_index_title_not_confirmed_syndication",
      exactArticleTextHash: contentFingerprint, duplicateIdentity: canonicalUrl(url), separatePublisherRecord: true,
      language: hasArticle ? article!.extraction.language : item.language ?? detectLanguage(indexText), sourceCountry: item.sourceCountry,
      copyright: item.copyright, publisherRights: "not_confirmed", publicDisplayPermission: false,
      factScope: target ? "matched_identity_evidence_only" : "unscoped_source", unscopedMentionedDates: allFacts.dates, unscopedMentionedParticipants: allFacts.participants,
      ...(companyIdentity ? { companyIdentity } : {}), ...(publication ? { publicProjection: publication } : saleListing ? { publicProjection: null } : {}) },
    warnings: [...(article?.extraction.warnings ?? []),
      ...(publisherAccess.status !== "available" ? [`Publisher ${publisherAccess.status}: ${publisherAccess.message}`] : []),
      ...(retained ? [`Reused publisher capture from ${document.fetchedAt}; no fresh publisher article was downloaded.`] : [])] };
}

function createNewsAdapter(id: "google-news" | "gdelt-news"): SourceAdapter {
  return { id, name: id === "google-news" ? "Google News — Казахстан, русский поиск" : "GDELT DOC2 — бесплатный индекс новостей",
    capabilities: adapterCapabilities({ transports: ["http", "html", "json"], discovery: true, access: "public", limits: LIMITS,
      coverage: "Targeted index candidates plus independently extracted publisher articles; incomplete and identity-checked.",
      rights: { status: "not_confirmed", note: id === "google-news" ? `${RSS_TERMS} Optional SerpAPI API integration does not grant publisher rights: https://serpapi.com/legal` : "GDELT is free/open index data; original publisher copyright and personal-data rights remain separate: https://gdeltproject.org/" },
      limitations: ["No LLM parsing. Index snippets never become manufactured full text.", "Blocked/unsupported publishers remain explicit partial index records; CAPTCHA and access blocks are not bypassed."] }),
    discover(input = {}, context) { return discoverNews(id, input, context); }, fetch: fetchNews,
    normalize(fetched, context) { return normalizeNews(id, fetched, context); },
  };
}

/** settings.provider: rss|serpapi. RSS requires a real configured grant (rssCollectionPermitted); SerpAPI can use its free quota. */
export const googleNewsAdapter: SourceAdapter = createNewsAdapter("google-news");
/** Keyless alternative; does not pretend to be Google News and surfaces actual GDELT outages/rate limits. */
export const gdeltNewsAdapter: SourceAdapter = createNewsAdapter("gdelt-news");
export const newsAdapters: SourceAdapter[] = [googleNewsAdapter, gdeltNewsAdapter];
