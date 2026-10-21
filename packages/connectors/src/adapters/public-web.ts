import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, hasExplicitConflictingCity, matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { isProjectMediaOnly, matchProjectLocation, type ProjectLocationWitness } from '../project-location.js';
import { decodeText, extractHtml } from "../extraction.js";
import { extractStructuredFacts } from "../facts.js";
import { canonicalUrl, contentHashes, normalizeText, sha256 } from "../hash.js";
import { legalNameKey } from "../legal-identity.js";
import { validatePublicUrl } from "../http.js";
import { DOCUMENT_CAPTURE_TIMEOUT_MS, googleDriveDownloadUrl, isPdfDocument, MAX_DOCUMENT_BYTES } from "../documents.js";
import { capturePublicDocumentPermission } from "../public-documents.js";
import { publicAttributedQuotation } from "../quotations.js";
import { extractProgressMeasurements } from "../progress-facts.js";
import { publicFactualProjection } from "./page.js";
import { searchDuckDuckGoLite } from "./duckduckgo-lite.js";
import { searchGoogleWeb } from "./google-search.js";
import { extractNativeHousingCatalogue, extractNamedProjectParticipants, extractProjectPageFacts, extractProjectPageParticipants, extractProjectPageStatus, housingCatalogueProvider, isDedicatedProjectPage } from "./project-page-facts.js";
import { capturedDocument, isDocumentFileLink, isServiceNavigationLink, namesProject, pageLinks, projectWebsitePresence, PUBLIC_WEB_DOCUMENT_TYPES, reviewedPageLinks, safeUrl } from "./public-web-links.js";
import { acquireInstagramPost, instagramInventoryDocuments, isInstagramPost } from "../instagram-post.js";
import { acquireInstagramInventory, isInstagramInventoryUrl } from "../instagram-gallery.js";
import { INSTAGRAM_POST_TYPE } from "../../../analysis-contracts/src/structured-facts.js";
import { FACEBOOK_PHOTO_TYPE, facebookGallery, facebookInventoryDocuments, isFacebookAlbumUrl, normalizeFacebookPhoto } from "../facebook-gallery.js";
import { normalizeKrishaApartmentSale } from "./google-news.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, ExtractedPage, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceIdentityMatch, SourceParticipant, SourceRecord, SourceTarget } from "../types.js";

const VERSION = "public-web-17";
const LIMITS = { maxBytes: 16 * 1024 * 1024, maxRedirects: 5, timeoutMs: 25_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
const coverage = sourceCoverage("Ограниченный программный поиск страниц ЖК, компаний и документов: прямой настроенный SearXNG JSON API; при его отказе или пустой выдаче — необязательный reserve через заданные WARP engine names, затем готовый DDGS. Без SearXNG остаются DuckDuckGo Lite, Bing RSS, Seznam и Google с необязательным native web_search.", [
  "Индексные заголовки и сниппеты — только кандидаты. Факты и привязка извлекаются отдельно из действительно полученной страницы/PDF.",
  "Поиск неполон: пустая выдача, старый материал и недоступный источник не доказывают отсутствие разрешения на другую дату, адрес или очередь.",
  "Найденный домен не признаётся официальным сайтом застройщика; права первичного сайта и поискового индекса проверяются отдельно.",
  "Не обходятся CAPTCHA, TLS, авторизация и ограничения частоты; нераспознанная выдача не считается пустой.",
  "Native web_search возвращает только URL с фактическим поисковым вызовом и ссылочными аннотациями/источниками инструмента; текст модели не является материалом источника.",
]);
type AdapterId = "public-web-search" | "project-documents";
export const PUBLIC_WEB_SEARCH_PROVIDERS = ["duckduckgo-lite", "bing-rss", "seznam", "google-web"] as const;
type Provider = typeof PUBLIC_WEB_SEARCH_PROVIDERS[number] | "searxng" | "searxng-warp" | "ddgs";
interface SearchReference {
  provider: Provider | "native-web-search";
  indexUrl: string | null;
  locator: string;
  query: string;
  title: string;
  description: string;
  discoveredAt: string;
  indexPublishedRaw: string | null;
  copyright: string | null;
  discoveredHref?: string;
  destinationResolution?: "href" | "http-redirect";
}
interface SearchHit { url: string; reference: SearchReference; document?: FetchedDocument }
interface SearchAttempt { provider: SearchReference["provider"]; indexUrl: string | null; query: string; access: SourceAccess; returned?: number; candidates: number; limitations?: string[] }
interface IndexResult { access: SourceAccess; hits: SearchHit[]; indexUrl: string; limitations?: string[] }
interface PublisherIdentification { name: string; bin: string | null; provenance: Provenance; rawHash: string; fetchedAt: string; requestedUrl: string }

/** The corporate hop's publisher statement is separate from the project's developer anchor. */
function publisherIdentification(document: FetchedDocument): PublisherIdentification | undefined {
  if (!document.contentType.includes("html")) return undefined;
  const $ = load(decodeText(document.body));
  const elements = new Map($("*").toArray().map((node, index) => [node, index]));
  $("script,style,noscript,template,svg,nav,header,aside,form,[hidden],[aria-hidden='true']").remove();
  const identificationPage = /^(?:о\s+компании|о\s+нас|наша\s+компания|реквизиты|about(?:\s+us|\s+company)|company(?:\s+details)?)$/iu.test(normalizeText($("h1").first().text()));
  const candidates: PublisherIdentification[] = [];
  let rawHash: string | undefined;
  const excludedContext = /(?:обработк[\p{L}]*\s+персональн|персональн[\p{L}]*\s+данн|конфиденциальност|privacy|data\s+(?:processor|controller)|партн[её]р|наши\s+клиенты|портфолио|сайт\s+(?:создан|разработан)|разработчик\s+сайта|powered\s+by|payment\s+(?:operator|recipient)|получатель\s+платеж|(?:офис|отдел|агентство)\s+продаж|sales\s+(?:office|agency|agent)|контакты|contact(?:s|\s+details))/iu;
  $("p,li,address,small,div,[itemprop='legalName']").filter((_index, node) => !$(node).find("p,li,address,small,div,[itemprop='legalName']").length).each((_index, node) => {
    const element = $(node);
    if (element.closest("article,[itemprop='articleBody'],.project-card,[data-project-id],[data-layout]").length) return;
    const owner = element.is("p,li,address,small,div") ? element : element.closest("p,li,address,small,div");
    const contextElement = (owner.length ? owner : element).clone();
    contextElement.find("a[href],nav").remove();
    const context = normalizeText(contextElement.text());
    if (!context || context.length > 1_200 || excludedContext.test(context)) return;
    // A separate label can own a nested value. Inspect that local label, not all
    // footer text: unrelated privacy navigation must not veto the real publisher.
    let branch = owner.length ? owner : element;
    while (branch.length && !branch.is("footer,[role='contentinfo'],main,body,html")) {
      const directText = normalizeText(branch.contents().filter((_index, child) => child.type === "text").text());
      if (excludedContext.test(directText)) return;
      const previous = branch.prev();
      if (previous.length && !previous.is("a,nav")) {
        const label = previous.clone();
        label.find("a,nav").remove();
        const labelText = normalizeText(label.text());
        // A different company's statement is not the label for this value.
        if (excludedContext.test(labelText) &&
          !extractStructuredFacts({ text: labelText, sourceUrl: document.url }).participants.some(participant => participant.name)) return;
      }
      branch = branch.parent();
    }
    const value = normalizeText(element.text());
    const participants = extractStructuredFacts({ text: value, sourceUrl: document.url }).participants.filter(participant => participant.name);
    if (participants.length !== 1) return;
    const participant = participants[0]!;
    const start = Number(participant.provenance.locator.split(":").at(-1));
    const sectionHeading = normalizeText(element.closest("section").find("h1,h2,h3").first().text() || element.prevAll("h1,h2,h3").first().text());
    if (/(?:наши\s+проекты|our\s+projects|портфолио|portfolio|партн[её]ры|наши\s+клиенты|конфиденциальност|персональн[\p{L}]*\s+данн|privacy)/iu.test(sectionHeading) ||
      /(?:М?ЖК|жил(?:ой|ого|ом)\s+комплекс[ае]?|residential\s+complex)(?!\p{L})/iu.test(context.replace(participant.name!, ""))) return;
    const legalItem = element.is("[itemprop='legalName']") && element.closest("[itemprop='publisher'],[itemtype$='/Organization']").length > 0;
    const explicit = /(?:юридическ[\p{L}]*\s+(?:наименован|лицо)|полное\s+наименование|наименование\s+компании|реквизиты|©|copyright|all\s+rights|все\s+права|барлық\s+құқық)/iu.test(context);
    const footer = element.closest("footer,[role='contentinfo'],[class*='copyright'],[id*='copyright'],[class*='requisite'],[id*='requisite']").length > 0;
    const bare = (identificationPage || footer) && start === 0 &&
      /^(?:[\s,.;—–-]*(?:БИН|BIN|БСН)\s*[:№-]?\s*\d{12})?[\s,.;—–-]*$/iu.test(value.slice(start + participant.name!.length));
    if (!legalItem && !explicit && !bare) return;
    candidates.push({ name: participant.name!, bin: participant.bin && /^\d{4}[4-6]\d{7}$/u.test(participant.bin) ? participant.bin : null,
      provenance: { sourceUrl: document.url, locator: `html:element:${elements.get(node)}:text:offset:${start}-${start + participant.name!.length}`, quote: value.slice(start, start + participant.name!.length) },
      rawHash: rawHash ??= sha256(document.body), fetchedAt: document.fetchedAt, requestedUrl: document.requestedUrl });
  });
  if (new Set(candidates.map(candidate => legalNameKey(candidate.name))).size !== 1 || new Set(candidates.flatMap(candidate => candidate.bin ? [candidate.bin] : [])).size > 1) return undefined;
  return candidates.find(candidate => candidate.bin) ?? candidates[0];
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown): string { return typeof value === "string" ? normalizeText(value) : ""; }
function unique(values: string[]): string[] { return [...new Set(values.filter(Boolean))]; }
function boundedSetting(context: ConnectorContext | undefined, name: string, fallback: number, maximum: number, minimum = 1): number {
  const value = context?.settings?.[name] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  return value;
}

function searchQueries(input: DiscoveryInput, target: SourceTarget | undefined, documents: boolean, identifiers: string[], legacyDeveloperOrder = false): string[] {
  const quote = (value: string) => `"${value.replace(/["«»“”\r\n]/gu, " ").replace(/\s+/gu, " ").trim()}"`;
  const cityName = target?.city ? cityAliases(target.city)[0] ?? target.city : "";
  const city = cityName ? ` ${cityName}` : "";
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
  const clues = identifiers.map(quote);
  if (!documents) {
    const familyQueries = (name: string, terms: string[]) => terms.flatMap(term => {
      const query = `${quote(name)} ${term}`;
      return city ? [`${query}${city}`, query] : [query];
    });
    const projectQueries = names[0] ? familyQueries(names[0], ["инстаграм", "сайт", "новости", "застройщик"]) : [];
    const developerQueries = companies.flatMap(name => familyQueries(name, ["инстаграм", "сайт", "новости"]));
    const catalogueQueries = names[0] && city ? ["korter.kz", "kn.kz"].map(domain => `site:${domain} ${quote(names[0])}${city}`) : [];
    return unique(legacyDeveloperOrder
      ? [...distinct.slice(0, 1), ...projectQueries.slice(0, 2), ...catalogueQueries, ...projectQueries.slice(2),
        ...developerQueries, ...clues, ...distinct.slice(1)]
      : [...distinct.slice(0, 1), ...projectQueries.slice(0, 2), ...developerQueries,
        ...catalogueQueries, ...projectQueries.slice(2), ...clues, ...distinct.slice(1)]);
  }
  if (!distinct.length) return unique(clues);
  const documentsQuery = '(документы OR презентация OR договор OR декларация OR лицензия OR экспертиза OR разрешение)';
  // Identifiers are search keys, never source facts; include brochures and text attachments as well as permits.
  return unique([...clues, `${distinct[0]} filetype:pdf`, `${distinct[0]} ${documentsQuery}`,
    `${distinct[0]} (filetype:txt OR filetype:csv OR filetype:md)`, ...distinct.slice(1).map(query => `${query} ${documentsQuery}`)]);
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

/** Only the operator's service bypasses public-publisher transport; destinations never do. */
async function searchSearxng(query: string, context: ConnectorContext, engines?: readonly string[]): Promise<IndexResult> {
  let indexUrl = "";
  try {
    const base = new URL(context.searxngUrl!);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      return { access: sourceAccess("needs_configuration", "SEARXNG_URL must be an HTTP(S) service base URL without credentials, query or fragment."), hits: [], indexUrl };
    }
    const url = new URL(`${base.pathname.replace(/\/$/u, "")}/search`, base.origin);
    const parameters = new URLSearchParams({ q: query, format: "json", pageno: "1" });
    if (engines?.length) parameters.set("engines", engines.join(","));
    url.search = parameters.toString();
    indexUrl = url.toString();
    const deadline = AbortSignal.timeout(15_000);
    const response = await fetch(indexUrl, { redirect: "error", signal: context.signal ? AbortSignal.any([context.signal, deadline]) : deadline,
      headers: { accept: "application/json" } });
    if (!response.ok) {
      await response.body?.cancel();
      return { access: sourceAccess(response.status === 429 ? "rate_limited" : "error", `SearXNG HTTP ${response.status}; search is incomplete.`, { httpStatus: response.status }), hits: [], indexUrl };
    }
    if (!response.headers.get("content-type")?.includes("application/json") || !response.body) {
      await response.body?.cancel();
      throw new Error("SearXNG did not return JSON.");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 2 * 1024 * 1024) throw new Error("SearXNG JSON exceeds 2 MiB.");
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!object(payload) || !Array.isArray(payload.results)) throw new Error("SearXNG JSON has no results array; empty coverage is not confirmed.");
    const upstream = [
      ...(Array.isArray(payload.unresponsive_engines) ? payload.unresponsive_engines : []),
      ...(Array.isArray(payload.errors) ? payload.errors : payload.errors ? [payload.errors] : []),
      ...(payload.error ? [payload.error] : []),
    ];
    const limitations = upstream.length ? [`SearXNG upstream failures: ${JSON.stringify(upstream).slice(0, 2_000)}; search is incomplete.`] : [];
    const hits: SearchHit[] = [];
    for (const [index, result] of payload.results.entries()) {
      if (!object(result) || typeof result.url !== "string") continue;
      const destination = safeUrl(result.url);
      if (!destination) continue;
      hits.push({ url: destination, reference: { provider: engines?.length ? "searxng-warp" : "searxng", indexUrl, locator: `results[${index}]`, query,
        title: typeof result.title === "string" ? normalizeText(result.title).slice(0, 600) : "",
        description: typeof result.content === "string" ? normalizeText(result.content).slice(0, 1_200) : "",
        discoveredAt: new Date().toISOString(), indexPublishedRaw: null, copyright: null } });
    }
    return { access: sourceAccess(!hits.length && (upstream.length || payload.results.length) ? "error" : "available",
      `SearXNG returned ${hits.length} public URL candidates.${limitations.length ? ` ${limitations.join(" ")}` : ""}`),
      hits, indexUrl, limitations };
  } catch (error) {
    return { access: sourceAccess(context.signal?.aborted ? "unavailable" : "error",
      `SearXNG search failed: ${error instanceof Error ? error.message : "unknown transport error"}; empty coverage is not confirmed.`), hits: [], indexUrl };
  }
}

/** Ready search library only: original pages still use the ordinary guarded transport. */
async function searchDdgs(query: string, context?: ConnectorContext): Promise<IndexResult> {
  try {
    const root = process.env.SAQ_ROOT_DIR || process.cwd();
    const { stdout } = await promisify(execFile)(
      process.env.DDGS_PYTHON_EXECUTABLE || process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
      ["-I", "-B", resolve(root, "packages/connectors/ddgs_search.py"), query],
      { encoding: "utf8", timeout: 20_000, maxBuffer: 512 * 1024, signal: context?.signal,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    const payload: unknown = JSON.parse(stdout);
    if (!object(payload) || !Array.isArray(payload.results)) throw new Error("Invalid DDGS response");
    if (payload.status !== "available") return { access: sourceAccess(payload.status === "needs_configuration" ? "needs_configuration" : "error",
      `DDGS: ${typeof payload.error === "string" ? payload.error.slice(0, 300) : "search unavailable"}; empty coverage is not confirmed.`), hits: [], indexUrl: "" };
    const hits: SearchHit[] = [];
    const discoveredAt = new Date().toISOString();
    for (const [index, result] of payload.results.entries()) {
      if (!object(result)) continue;
      const url = safeUrl(typeof result.href === "string" ? result.href : typeof result.url === "string" ? result.url : "");
      if (!url) continue;
      hits.push({ url, reference: { provider: "ddgs", indexUrl: null, locator: `ddgs.text[${index}]`, query,
        title: typeof result.title === "string" ? normalizeText(result.title).slice(0, 600) : "",
        description: typeof result.body === "string" ? normalizeText(result.body).slice(0, 1_200) : "",
        discoveredAt, indexPublishedRaw: null, copyright: null } });
    }
    return { access: sourceAccess(!hits.length && payload.results.length ? "error" : "available", `DDGS returned ${hits.length} public URL candidates; search is incomplete.`),
      hits, indexUrl: "", limitations: ["DDGS uses a bounded search of up to 20 results; its snippets are not publisher evidence."] };
  } catch {
    return { access: sourceAccess(context?.signal?.aborted ? "unavailable" : "error", "DDGS search did not complete; empty coverage is not confirmed."), hits: [], indexUrl: "" };
  }
}

export async function searchIndex(provider: Provider, query: string, context?: ConnectorContext): Promise<IndexResult> {
  if (provider === "ddgs") return searchDdgs(query, context);
  if (provider === "searxng" || provider === "searxng-warp") return context?.searxngUrl
    ? searchSearxng(query, context, provider === "searxng-warp" ? context.searxngWarpEngines : undefined)
    : { access: sourceAccess("needs_configuration", "Configure the operator-controlled SEARXNG_URL."), hits: [], indexUrl: "" };
  if (provider === "duckduckgo-lite") {
    const result = await searchDuckDuckGoLite(query, context);
    return { access: result.access, indexUrl: result.indexUrl, hits: result.hits.map(hit => ({ url: hit.url, reference: {
      provider, indexUrl: result.indexUrl, locator: hit.locator, query, title: hit.title, description: hit.description,
      discoveredAt: result.document!.fetchedAt, indexPublishedRaw: null, copyright: null,
    } })) };
  }
  if (provider === "google-web") {
    const result = await searchGoogleWeb(query, context);
    return { access: result.access, indexUrl: result.indexUrl, hits: result.hits.map(hit => ({ url: hit.url, ...(hit.document ? { document: hit.document } : {}), reference: {
      provider, indexUrl: result.indexUrl, locator: hit.locator, query, title: hit.title, description: hit.description,
      discoveredAt: result.fetchedAt, indexPublishedRaw: null, copyright: null, discoveredHref: hit.href, destinationResolution: hit.resolution,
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
  return search.references.filter((entry): entry is SearchReference => object(entry) &&
    (PUBLIC_WEB_SEARCH_PROVIDERS.some(provider => provider === entry.provider) || entry.provider === "searxng" ||
      entry.provider === "searxng-warp" || entry.provider === "ddgs" || entry.provider === "native-web-search") &&
    (typeof entry.indexUrl === "string" || ["native-web-search", "ddgs"].includes(String(entry.provider)) && entry.indexUrl === null) &&
    ["locator", "query", "title", "description", "discoveredAt"].every(key => typeof entry[key] === "string"));
}
function recordFor(url: string, target: SourceTarget | undefined, kind: "project" | "document", refs: SearchReference[] = [], extra: Record<string, unknown> = {}): SourceRecord {
  return { externalId: sha256(url), url, kind, title: refs[0]?.title, data: { ...(target ? { target } : {}), webSearch: { state: "candidate", references: refs }, ...extra } };
}
export async function acquire(url: string, context?: ConnectorContext, documentCapture = false): Promise<HttpResult> {
  const checked = validatePublicUrl(url, undefined, LIMITS.maxUrlLength).toString();
  if (isInstagramPost(checked)) return acquireInstagramPost(checked, context?.signal);
  const download = googleDriveDownloadUrl(checked);
  const requiresPdf = Boolean(download || /\.pdf(?:$|[?#])/iu.test(checked));
  const result = await (context?.http ?? defaultHttpClient).request(download ?? checked, { acceptedMediaTypes: PUBLIC_WEB_DOCUMENT_TYPES,
    limits: { ...LIMITS, ...(documentCapture || requiresPdf ? { timeoutMs: DOCUMENT_CAPTURE_TIMEOUT_MS } : {}) }, signal: context?.signal,
    // Opaque attachments keep the ordinary byte cap, not the strict PDF-only stream validator.
    ...(requiresPdf ? { documentMaxBytes: MAX_DOCUMENT_BYTES } : {}) });
  if (result.access.status !== "available" || !result.document) return result.access.status === "available" ? { access: sourceAccess("error", "Target transport returned no document.") } : result;
  validatePublicUrl(result.document.url, undefined, LIMITS.maxUrlLength);
  const blocked = restriction(result.document);
  if (blocked) return { access: blocked };
  const pdf = isPdfDocument(result.document);
  if (requiresPdf && !pdf) return { access: sourceAccess(download ? "needs_user_action" : "unsupported",
    "Источник не вернул публичный PDF: HTML viewer, вход и проверки доступа не считаются полученным документом и не обходятся.") };
  if (result.document.contentType === "application/pdf" && !pdf) return { access: sourceAccess("error", "PDF response has no PDF signature.") };
  return { ...result, document: { ...result.document, requestedUrl: checked, ...(pdf ? { contentType: "application/pdf" } : {}) } };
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
    const inspectPages = boundedSetting(context, "maxLandingPages", target ? 2 : 0, 3, 0);
    const inspectLinkedPages = boundedSetting(context, "maxLinkedPages", target ? 4 : 0, 8, 0);
    const maxLinkDepth = boundedSetting(context, "maxLinkDepth", 3, 4, 0);
    const limit = Math.min(40, Math.max(1, Number.isFinite(input.limit) ? Math.floor(input.limit!) : 15));
    const scope = sha256(JSON.stringify({ id, target, url: input.url, query: input.query, domain }));
    if (input.url && isFacebookAlbumUrl(input.url)) {
      if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Facebook album collection is not permitted."), coverage);
      let nativeCursor: unknown;
      if (input.cursor) {
        if (!input.cursor.startsWith("facebook-album-1.") || input.cursor.length > 8192) throw new Error("Invalid Facebook album continuation");
        const saved: unknown = JSON.parse(Buffer.from(input.cursor.slice("facebook-album-1.".length), "base64url").toString("utf8"));
        if (!object(saved) || saved.scope !== scope || !object(saved.nativeCursor)) throw new Error("Facebook album continuation belongs to another source/target");
        nativeCursor = saved.nativeCursor;
      }
      const acquired = await facebookGallery.acquire(input.url, { cursor: nativeCursor, limit: Math.min(limit, 10), signal: context.signal });
      const albumCoverage = { ...coverage, limitations: [...coverage.limitations, "Facebook album photos only; wall posts, reels, complete history and outbound links not acquired."] };
      if (!acquired.inventory) return failedDiscovery(acquired.access, albumCoverage);
      const inventory = acquired.inventory;
      const documents = facebookInventoryDocuments(inventory, acquired.access.checkedAt);
      return { access: acquired.access, coverage: albumCoverage, records: documents.map((document, index) => ({
        ...recordFor(document.url, target, "document", [], {
          discoveredOn: inventory.sourceUrl, linkRelation: "facebook_album_photo",
          profileInventory: { sourceUrl: inventory.sourceUrl, tool: inventory.tool, toolVersion: inventory.toolVersion, complete: false, scope: inventory.scope, sourceOrder: index },
        }), document,
      })), ...(inventory.nextCursor ? { nextCursor: `facebook-album-1.${Buffer.from(JSON.stringify({ scope, nativeCursor: inventory.nextCursor })).toString("base64url")}` } : {}) };
    }
    if (input.url && isInstagramInventoryUrl(input.url) && !isInstagramPost(input.url) &&
      (process.env.INSTAGRAM_COOKIES_FILE || /\/(?:posts(?:\/|$)|stories\/)/u.test(new URL(input.url).pathname))) {
      if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Instagram collection is not permitted."), coverage);
      let nativeCursor: string | undefined;
      if (input.cursor) {
        if (!input.cursor.startsWith("instagram-gallery-1.") || input.cursor.length > 16384) throw new Error("Invalid Instagram native continuation");
        const saved: unknown = JSON.parse(Buffer.from(input.cursor.slice("instagram-gallery-1.".length), "base64url").toString("utf8"));
        if (!object(saved) || saved.scope !== scope || typeof saved.nativeCursor !== "string") throw new Error("Instagram continuation belongs to another source/target");
        nativeCursor = saved.nativeCursor;
      }
      const acquired = await acquireInstagramInventory(input.url, { cursor: nativeCursor, signal: context.signal });
      if (!acquired.inventory) return failedDiscovery(acquired.access, coverage);
      const inventory = acquired.inventory;
      const documents = instagramInventoryDocuments(inventory, acquired.access.checkedAt);
      const stories = new URL(inventory.sourceUrl).pathname.startsWith("/stories/");
      const relation = stories ? "instagram_story" : "instagram_post";
      const locatorKind = stories ? "stories" : "posts";
      return { access: acquired.access, coverage, records: documents.map((document, index) => ({
        ...recordFor(document.url, target, "document", [], {
          discoveredOn: inventory.sourceUrl, linkRelation: relation,
          profileInventory: { sourceUrl: inventory.sourceUrl, tool: inventory.tool, toolVersion: inventory.toolVersion,
            complete: false, pagination: inventory.nextCursor ? "native_cursor" : "not_confirmed", sourceOrder: index },
          discoveryChain: [{ sourceUrl: inventory.sourceUrl, locator: `tool:gallery-dl:${locatorKind}:${index}`,
            quote: inventory.posts[index]!.caption, url: document.url, relation, status: "candidate" }],
        }), document,
      })), ...(inventory.nextCursor ? { nextCursor: `instagram-gallery-1.${Buffer.from(JSON.stringify({
        scope, nativeCursor: inventory.nextCursor })).toString("base64url")}` } : {}) };
    }
    const records = new Map<string, SourceRecord>();
    let attempts: SearchAttempt[] = [];
    let queryIndex = 0;
    let providerIndex = 0;
    let savedDisabledProviders: Provider[] = [];
    let useWarpSearxng = false;
    let corroboratedIndexHit = false;
    let nativeFallbackDone = false;
    const visited = new Set<string>();
    const emitted = new Set<string>();
    let legacyQueryPlan = false;
    if (input.cursor !== undefined) {
      if (input.cursor.length > 2_000_000) throw new Error("Public-search continuation exceeds its bounded snapshot.");
      const envelope: unknown = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
      if (!object(envelope) || envelope.scope !== scope) throw new Error("Public-search continuation belongs to another target.");
      const saved: unknown = typeof envelope.key === "string"
        ? await context?.loadDiscoveryContinuation?.(envelope.key) : envelope;
      if (!object(saved) || saved.version !== 1 && saved.version !== 2 && saved.version !== 3 || saved.scope !== scope || !Array.isArray(saved.records) || saved.records.length > 80 ||
        !Array.isArray(saved.visited) || !Array.isArray(saved.emitted) || !Array.isArray(saved.attempts)) throw new Error("Invalid public-search continuation or target scope.");
      for (const value of saved.records) {
        if (!object(value) || typeof value.url !== "string" || typeof value.externalId !== "string" || !object(value.data) || value.document !== undefined ||
          value.kind !== "project" && value.kind !== "document") throw new Error("Invalid public-search candidate snapshot.");
        validatePublicUrl(value.url, undefined, LIMITS.maxUrlLength);
        records.set(value.url, value as unknown as SourceRecord);
      }
      for (const value of saved.visited) {
        if (typeof value !== "string" || !records.has(value)) throw new Error("Invalid public-search visited candidate.");
        visited.add(value);
      }
      for (const value of saved.emitted) {
        if (typeof value !== "string" || !records.has(value)) throw new Error("Invalid public-search emitted candidate.");
        emitted.add(value);
      }
      for (const value of saved.attempts) {
        if (!object(value) || !object(value.access) || typeof value.access.status !== "string" || typeof value.access.message !== "string" ||
          typeof value.query !== "string" || typeof value.provider !== "string") throw new Error("Invalid saved search access.");
      }
      attempts = saved.attempts as SearchAttempt[];
      legacyQueryPlan = saved.version !== 3;
      if (saved.version >= 2) {
        if (typeof saved.queryIndex !== "number" || !Number.isSafeInteger(saved.queryIndex) || saved.queryIndex < 0 || saved.queryIndex > 2_000 ||
          typeof saved.providerIndex !== "number" || !Number.isSafeInteger(saved.providerIndex) || saved.providerIndex < 0 || saved.providerIndex > 10 ||
          !Array.isArray(saved.disabledProviders) || !saved.disabledProviders.every(provider =>
            ["duckduckgo-lite", "bing-rss", "seznam", "google-web", "searxng", "searxng-warp", "ddgs"].includes(String(provider))) ||
          typeof saved.useWarpSearxng !== "boolean" || typeof saved.corroboratedIndexHit !== "boolean" || typeof saved.nativeFallbackDone !== "boolean") {
          throw new Error("Invalid public-search intent continuation.");
        }
        queryIndex = saved.queryIndex;
        providerIndex = saved.providerIndex;
        savedDisabledProviders = saved.disabledProviders as Provider[];
        useWarpSearxng = saved.useWarpSearxng;
        corroboratedIndexHit = saved.corroboratedIndexHit;
        nativeFallbackDone = saved.nativeFallbackDone;
      } else {
        savedDisabledProviders = attempts.filter(attempt => attempt.access.status !== "available")
          .map(attempt => attempt.provider).filter((provider): provider is Provider => provider !== "native-web-search");
        useWarpSearxng = attempts.some(attempt => attempt.provider === "searxng" &&
          (attempt.access.status !== "available" || attempt.returned === 0));
        nativeFallbackDone = attempts.some(attempt => attempt.provider === "native-web-search");
      }
    }
    const landingFailures: string[] = [];
    const fallbackLimitations: string[] = [];
    const kind = id === "project-documents" ? "document" : "project";
    const add = (hit: SearchHit) => {
      if (isServiceNavigationLink(hit.url, hit.reference.title)) return;
      const previous = records.get(hit.url);
      if (previous) {
        const refs = references(previous);
        // POST-backed indexes reuse their URL and locator across queries; retain each real discovery.
        if (!refs.some(ref => ref.indexUrl === hit.reference.indexUrl && ref.locator === hit.reference.locator && ref.query === hit.reference.query)) refs.push(hit.reference);
        previous.data!.webSearch = { state: "candidate", references: refs };
        if (!previous.document && hit.document) previous.document = hit.document;
      } else if (records.size < 80) records.set(hit.url, { ...recordFor(hit.url, target, /\.pdf(?:$|[?#])/iu.test(hit.url) ? "document" : kind, [hit.reference]),
        ...(hit.document ? { document: hit.document } : {}) });
    };
    const identifiers = Array.isArray(context?.settings?.targetDocumentIdentifiers) ? unique(context.settings.targetDocumentIdentifiers
      .filter((value): value is string => typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N}./-]{2,199}$/u.test(value.trim())).map(value => value.trim())).slice(0, 3) : [];
    if (!input.cursor && !input.url && target && Array.isArray(context?.settings?.targetWebsiteUrls)) {
      for (const value of context.settings.targetWebsiteUrls.slice(0, 5)) {
        const url = typeof value === "string" ? safeUrl(value) : null;
        if (url && (!domain || new URL(url).hostname === domain)) records.set(url, recordFor(url, target, "project", [], { knownTargetWebsite: true }));
      }
    }
    if (!input.cursor && !input.url && target && Array.isArray(context?.settings?.targetWebsiteCandidates)) {
      for (const value of context.settings.targetWebsiteCandidates.slice(0, 5)) {
        if (!object(value) || typeof value.url !== "string" || !object(value.provenance)) continue;
        const url = safeUrl(value.url);
        const origin = value.provenance;
        if (!url || domain && new URL(url).hostname !== domain || typeof origin.sourceUrl !== "string" || !safeUrl(origin.sourceUrl) ||
          typeof origin.locator !== "string" || typeof origin.quote !== "string" || records.has(url)) continue;
        records.set(url, recordFor(url, target, "project", [], {
          discoveryChain: [{ sourceId: value.sourceId, sourceVersionId: value.sourceVersionId, rawHash: value.rawHash,
            sourceUrl: origin.sourceUrl, locator: origin.locator, quote: origin.quote, url, relation: "source_reported_website", status: "candidate" }],
        }));
      }
    }
    let queries: string[] = [];
    let providers: Provider[] = [];
    let queryBudgetStopped = false;
    let deferSearchForPendingCandidates = false;
    if (input.url) {
      if (!input.cursor) {
        const result = await acquire(input.url, context, id === "project-documents");
        if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, coverage);
        const url = canonicalUrl(googleDriveDownloadUrl(input.url) ? input.url : result.document.url);
        records.set(url, { ...recordFor(url, target, isPdfDocument(result.document) ? "document" : kind), document: result.document });
      }
    } else {
      if (input.query && input.query.length > 500) return failedDiscovery(sourceAccess("needs_configuration", "Public search query exceeds 500 characters."), coverage);
      queries = searchQueries(input, target, id === "project-documents", identifiers, legacyQueryPlan);
      if (!queries.length || queries.some(query => query.length > 1_200)) return failedDiscovery(sourceAccess("needs_configuration", "Provide a bounded query or a target with project, city/address and/or company identifiers."), coverage);
      deferSearchForPendingCandidates = input.cursor !== undefined && [...records.values()].some(record => !emitted.has(record.url));
      const warpEngines = context?.searxngWarpEngines?.filter(engine => engine.length > 0) ?? [];
      providers = context?.searxngUrl ? ["searxng", ...(warpEngines.length ? ["searxng-warp" as const] : []), "ddgs"] :
        PUBLIC_WEB_SEARCH_PROVIDERS.filter(provider => provider !== "google-web" || context?.browser);
      if (queryIndex > queries.length || providerIndex > providers.length) throw new Error("Public-search continuation no longer matches its provider plan.");
      const disabled = new Set(savedDisabledProviders.filter(provider => providers.includes(provider)));
      const nativeFallbackPendingAtStart = !context?.searxngUrl && !corroboratedIndexHit && !nativeFallbackDone;
      const nativeFallbackDue = nativeFallbackPendingAtStart && queryIndex > 0;
      let searchedQueries = 0;
      while (!deferSearchForPendingCandidates && !nativeFallbackDue && queryIndex < queries.length && searchedQueries < maximum &&
        (!nativeFallbackPendingAtStart || corroboratedIndexHit || searchedQueries === 0)) {
        const query = queries[queryIndex]!;
        while (providerIndex < providers.length) {
          const provider = providers[providerIndex]!;
          if (context?.signal?.aborted) break;
          if (disabled.has(provider) || provider === "searxng-warp" && !useWarpSearxng) { providerIndex += 1; continue; }
          if (context?.requestBudgetExhausted?.()) { queryBudgetStopped = true; break; }
          if (["searxng", "searxng-warp", "ddgs"].includes(provider) && context?.consumeSearchRequest && !context.consumeSearchRequest()) {
            queryBudgetStopped = true;
            break;
          }
          const result = await searchIndex(provider, query, context);
          providerIndex += 1;
          if (provider === "searxng") useWarpSearxng = Boolean(warpEngines.length &&
            (result.access.status === "available" ? result.hits.length === 0 : result.access.status !== "needs_configuration"));
          const hits = result.hits.filter(hit => !domain || new URL(hit.url).hostname === domain).map(hit => ({ hit, match: target ? matchSourceTarget(`${hit.reference.title}\n\n${hit.reference.description}`, target, hit.reference.indexUrl ?? hit.url, "publication") : undefined }));
          const candidates = hits.filter(({ hit, match }) => !match || match.status !== "unrelated" ||
            housingCatalogueProvider(hit.url) && match.reasons.some(reason =>
              reason.startsWith("No target project name, exact street/house, company name or BIN occurs")) &&
              !hasExplicitConflictingCity(`${hit.reference.title}\n${hit.reference.description}`, target?.city) ||
            isInstagramInventoryUrl(hit.url) && /^\/[A-Za-z0-9_.]+\/?$/u.test(new URL(hit.url).pathname) &&
              match.reasons.some(reason => reason.startsWith("No target project name, exact street/house, company name or BIN occurs")));
          const corroborated = candidates.some(({ match }) => !match || match.status === "matched");
          corroboratedIndexHit ||= corroborated;
          const excess = records.size + new Set(candidates.map(({ hit }) => hit.url).filter(url => !records.has(url))).size - 80;
          if (excess > 0) result.limitations = [...(result.limitations ?? []),
            `Discovery inventory limit (80 candidates) reached: ${excess} additional URLs from this query were not retained; search is incomplete.`];
          attempts.push({ provider, indexUrl: result.indexUrl, query, access: result.access, returned: result.hits.length, candidates: candidates.length,
            ...(result.limitations?.length ? { limitations: result.limitations } : {}) });
          if (result.access.status !== "available") disabled.add(provider); // Never retry a CAPTCHA/rate limit within this discovery.
          for (const { hit, match } of candidates) {
            const profileCandidate = isInstagramInventoryUrl(hit.url)
              && /^\/[A-Za-z0-9_.]+\/?$/u.test(new URL(hit.url).pathname);
            add(hit);
            const candidate = records.get(hit.url);
            if (candidate && profileCandidate) candidate.data!.instagramProfileCandidate = true;
            if (candidate && match?.status === "unrelated" && profileCandidate) {
              candidate.data!.unverifiedInstagramProfileCandidate = true;
            }
          }
        }
        if (context?.signal?.aborted || queryBudgetStopped) break;
        if (providerIndex >= providers.length) {
          queryIndex += 1;
          providerIndex = 0;
          searchedQueries += 1;
        }
      }
      savedDisabledProviders = [...disabled];
      const nativeFallbackPending = !context?.searxngUrl && !corroboratedIndexHit && !nativeFallbackDone;
      const directBatchComplete = !queryBudgetStopped && queryIndex > 0;
      if (nativeFallbackPending && directBatchComplete && !context?.signal?.aborted) {
        if (context?.requestBudgetExhausted?.()) queryBudgetStopped = true;
        else if (context?.permissions?.aiUse === false) {
          fallbackLimitations.push("native-web-search: permission_required — AI-поиск запрещён эффективными разрешениями контекста; он не выполнялся, отсутствие источников не установлено.");
          nativeFallbackDone = true;
        } else if (!context?.searchUrlCandidates) {
          fallbackLimitations.push("native-web-search: needs_configuration — необязательный поиск URL отключён или не настроен; он не выполнялся, отсутствие источников не установлено.");
          nativeFallbackDone = true;
        } else if (context.consumeSearchRequest && !context.consumeSearchRequest()) queryBudgetStopped = true;
        else {
          const query = domain ? `${queries[0]!} site:${domain}` : queries[0]!;
          let access: SourceAccess;
          let candidates = 0;
          try {
            const result = await context.searchUrlCandidates({ query, signal: context.signal });
            access = context.signal?.aborted ? sourceAccess("unavailable", "Native web_search остановлен по сигналу.") : result.access;
            if (access.status === "available" && !result.completedSearch) access = sourceAccess("error", "Native web_search не подтвердил завершённый поисковый вызов; текст модели не принят.");
            if (access.status === "available") {
              for (const candidate of result.candidates.slice(0, 12)) {
                if (!["url_citation", "tool_source"].includes(candidate.evidence)) continue;
                const url = safeUrl(candidate.url);
                if (!url || domain && new URL(url).hostname !== domain) continue;
                add({ url, reference: { provider: "native-web-search", indexUrl: null, locator: candidate.locator.slice(0, 300), query,
                  title: "", description: "", discoveredAt: access.checkedAt, indexPublishedRaw: null, copyright: null } });
                candidates += 1;
              }
              if (!candidates) access = sourceAccess("no_coverage", "Завершённый native web_search не дал допустимых публичных URL; отсутствие источников не установлено.");
            }
          } catch {
            access = sourceAccess(context.signal?.aborted ? "unavailable" : "error", "Native web_search остановлен или недоступен; текст модели не принят.");
          }
          attempts.push({ provider: "native-web-search", indexUrl: null, query, access, candidates });
          nativeFallbackDone = true;
        }
      }
    }
    const orderedRecords = [...records.values()].sort((left, right) =>
      Number(right.data?.knownTargetWebsite === true) - Number(left.data?.knownTargetWebsite === true) ||
      Number(right.data?.unverifiedInstagramProfileCandidate === true) - Number(left.data?.unverifiedInstagramProfileCandidate === true) ||
      Number(references(right).some(ref => ref.provider === "native-web-search")) - Number(references(left).some(ref => ref.provider === "native-web-search")));
    const roots = orderedRecords.filter(record => !record.data?.linkRelation && !record.data?.projectTraversal &&
      !(isInstagramInventoryUrl(record.url) && /^\/[A-Za-z0-9_.]+\/?$/u.test(new URL(record.url).pathname)) &&
      !isDocumentFileLink(record.url));
    const landingRecords = roots.filter(record => !visited.has(record.url)).slice(0, input.url ? Math.max(1, inspectPages) : inspectPages);
    const inspect = async (record: SourceRecord): Promise<FetchedDocument | undefined> => {
      const result = record.document ? { access: sourceAccess("available", "Previously fetched landing page."), document: record.document } :
        await acquire(record.url, context, record.kind === "document").catch(error => ({ access: sourceAccess("error", error instanceof Error ? error.message : "Landing page request failed."), document: undefined }));
      const access = result.document ? restriction(result.document) ?? result.access : result.access;
      // A pass-local budget stop has not contacted this URL and must not poison its saved candidate.
      if (access.status !== "no_coverage") record.data!.landingAccess = access;
      else delete record.data!.landingAccess;
      if (access.status !== "no_coverage") visited.add(record.url);
      if (access.status !== "available" || !result.document) {
        delete record.document;
        landingFailures.push(`${record.url}: ${access.status} — ${access.message}`);
        return undefined;
      }
      record.document = result.document;
      record.kind = capturedDocument(result.document) ? "document" : "project";
      return result.document;
    };
    let developerInspected = false;
    let linkedPages = 0;
    const pending = [
      ...landingRecords.map(record => ({ record, depth: 0 })),
      ...orderedRecords.filter(record => record.data?.projectTraversal === true && !visited.has(record.url))
        .slice(0, inspectLinkedPages).map(record => ({ record, depth: Number(record.data?.traversalDepth ?? 1) })),
    ];
    linkedPages = pending.length - landingRecords.length;
    const queued = new Set(pending.map(({ record }) => record.url));
    const expanded = new Set<string>();
    for (let index = 0; index < pending.length && !context?.signal?.aborted; index += 1) {
      const { record, depth } = pending[index]!;
      if (record.data?.linkRelation === "developer") continue;
      const document = await inspect(record);
      if (!document || expanded.has(document.url)) continue;
      expanded.add(document.url);
      const html = document.contentType.includes("html") ? decodeText(document.body) : undefined;
      const extracted = html !== undefined ? extractHtml(html, document.url) : undefined;
      // An observed profile grid is only a partial URL inventory, not a complete
      // feed or evidence that every post concerns the project being researched.
      const profileUrl = new URL(document.url);
      const profile = ["www.instagram.com", "instagram.com"].includes(profileUrl.hostname)
        ? /^\/([A-Za-z0-9_.]+)\/?$/u.exec(profileUrl.pathname)?.[1] : undefined;
      if (profile && extracted) {
        let observedPosts = 0;
        const chain = Array.isArray(record.data?.discoveryChain) ? record.data.discoveryChain : [];
        for (const link of extracted.links) {
          const linked = safeUrl(link.url, document.url);
          if (!linked) continue;
          const url = new URL(linked);
          if (!["www.instagram.com", "instagram.com"].includes(url.hostname)) continue;
          const post = /^\/(?:([A-Za-z0-9_.]+)\/)?(p|reel)\/([A-Za-z0-9_-]{5,64})\/?$/u.exec(url.pathname);
          if (!post || post[1] && post[1].toLowerCase() !== profile.toLowerCase()) continue;
          const canonical = `https://www.instagram.com/${post[2]}/${post[3]}/`;
          if (records.has(canonical) || records.size >= 80) continue;
          observedPosts++;
          records.set(canonical, recordFor(canonical, target, "document", references(record), {
            discoveredOn: document.url, linkLocator: link.locator, linkText: link.text, linkRelation: "instagram_post",
            profileInventory: { sourceUrl: document.url, rawHash: sha256(document.body), complete: false, pagination: "not_acquired", stories: "not_acquired" },
            discoveryChain: [...chain, { sourceUrl: document.url, locator: link.locator, quote: link.text,
              url: canonical, relation: "instagram_post", status: "candidate" }],
          }));
        }
        record.data!.profileInventory = { sourceUrl: document.url, rawHash: sha256(document.body),
          observedPosts, complete: false, pagination: "not_acquired", stories: "not_acquired" };
        continue;
      }
      if (isServiceNavigationLink(document.url, extracted?.title)) {
        record.data!.serviceNavigation = true;
        continue;
      }
      const identity = target && extracted ? documentIdentity(extracted.text, target, document.url, extracted.title,
        context?.settings?.targetProjectLocationWitnesses as ProjectLocationWitness[] | undefined, extracted.metadata.description) : undefined;
      const dedicated = !!(target && html !== undefined && isDedicatedProjectPage({ html, sourceUrl: document.url, target, identity }));
      const reviewed = await reviewedPageLinks({ document, target, identity, context, linkedProjectPage: record.data?.projectTraversal === true, previous: record.data?.pageReview });
      const links = reviewed.links;
      if (reviewed.review) record.data!.pageReview = reviewed.review;
      const chain = Array.isArray(record.data?.discoveryChain) ? record.data.discoveryChain : [];
      for (const link of links) {
        if (link.kind === "developer" || link.kind === "project" && (!dedicated || !target || !link.projectWebsite && !namesProject(link, target)) ||
          link.kind === "document" && target && !dedicated && record.data?.projectTraversal !== true &&
            identity?.status !== "matched" && !namesProject(link, target)) continue;
        let candidate = records.get(link.url);
        if (!candidate) {
          if (records.size >= 80) continue;
          candidate = recordFor(link.url, target, link.kind, references(record), {
            discoveredOn: document.url, linkLocator: link.locator, linkText: link.text, linkRelation: link.kind,
            discoveryChain: [...chain, { sourceUrl: document.url, locator: link.locator, quote: link.text, url: link.url, relation: link.kind, status: "candidate" }],
          });
          records.set(link.url, candidate);
        }
        if (link.kind === "document" && dedicated && context?.confirmedDomains?.includes(new URL(document.url).hostname)) {
          Object.assign(candidate.data!, { discoveredOn: document.url, linkLocator: link.locator, linkText: link.text, linkRelation: link.kind });
        }
        if (link.projectWebsite && dedicated) {
          record.data!.websiteLinkOrigin = true;
          candidate.data!.projectWebsiteOrigin = { provenance: { sourceUrl: document.url, locator: link.locator, quote: link.text }, originRawHash: sha256(document.body),
            ...(link.selection ? { selection: link.selection } : {}) };
        }
        const documentIndex = link.documentIndex && new URL(link.url).origin === new URL(document.url).origin &&
          (dedicated || record.data?.projectTraversal === true || identity?.status === "matched" && identity.subject?.type === "project");
        if ((link.kind !== "project" && !documentIndex) || depth >= maxLinkDepth || inspectLinkedPages === 0 || visited.has(link.url)) continue;
        candidate.data!.projectTraversal = true;
        candidate.data!.traversalDepth = depth + 1;
        if (linkedPages >= inspectLinkedPages || queued.has(link.url)) continue;
        queued.add(link.url);
        linkedPages += 1;
        pending.push({ record: candidate, depth: depth + 1 });
      }
      if (developerInspected || !target || !dedicated || records.size >= 80 || context?.signal?.aborted) continue;
      const developer = links.find(link => link.kind === "developer" && link.text && safeUrl(link.url) !== safeUrl(document.url));
      if (!developer) continue;
      developerInspected = true;
      const evidence = { sourceUrl: document.url, locator: developer.locator, quote: developer.text, url: developer.url, relation: "developer", status: "candidate" };
      const developerLink = { url: developer.url, relation: "developer", status: "candidate",
        provenance: { sourceUrl: document.url, locator: developer.locator, quote: developer.text } };
      record.data!.developerLinks = [developerLink];
      const corporate = records.get(developer.url) ?? recordFor(developer.url, target, "project", references(record));
      corporate.data = { ...corporate.data, target: undefined, publisherIdentificationOnly: true, discoveredOn: document.url, linkLocator: developer.locator, linkText: developer.text,
        linkRelation: "developer", discoveryChain: [...chain, evidence] };
      records.set(developer.url, corporate);
      const companyDocument = await inspect(corporate);
      if (!companyDocument) continue;
      const selfIdentification = publisherIdentification(companyDocument);
      if (selfIdentification) {
        record.data!.developerLinks = [{ ...developerLink, selfIdentification }];
        corporate.data.selfIdentification = selfIdentification;
      }
      // Attachment identity is resolved from its own fetched content, never from this link or the parent match.
      const companyReview = await reviewedPageLinks({ document: companyDocument, target, context, linkedProjectPage: true, previous: corporate.data.pageReview });
      if (companyReview.review) corporate.data.pageReview = companyReview.review;
      for (const link of companyReview.links) {
        if (link.kind !== "document" || records.has(link.url) || records.size >= 80) continue;
        records.set(link.url, recordFor(link.url, target, "document", references(record), {
          discoveredOn: companyDocument.url, linkLocator: link.locator, linkText: link.text, linkRelation: "document",
          discoveryChain: [...chain, evidence, { sourceUrl: companyDocument.url, locator: link.locator, quote: link.text, url: link.url, relation: "document", status: "candidate" }],
        }));
      }
    }
    const failures = attempts.filter(attempt => attempt.access.status !== "available");
    const resultCoverage = { ...coverage, limitations: [...coverage.limitations,
      ...attempts.map(attempt => `${attempt.provider}: ${attempt.access.status}; ${attempt.returned === 0 ? "empty result" :
        attempt.returned === undefined ? `${attempt.candidates} target candidates retained` :
          `${attempt.returned} URLs returned, ${attempt.candidates} target candidates retained`}.`),
      ...attempts.flatMap(attempt => attempt.limitations ?? []),
      ...failures.map(attempt => `${attempt.provider}: ${attempt.access.status} — ${attempt.access.message}`), ...fallbackLimitations, ...landingFailures] };
    const selected = [...records.values()].filter(record => record.data?.serviceNavigation !== true &&
      !isServiceNavigationLink(record.url, record.title)).sort((left, right) =>
      Number(references(right).some(ref => ref.provider === "native-web-search")) - Number(references(left).some(ref => ref.provider === "native-web-search")));
    const publisherCaptures = new Set<string>();
    for (const record of selected) {
      if (record.document && record.data?.projectWebsiteOrigin) {
        publisherCaptures.add(record.document.url);
        const origin = record.data.projectWebsiteOrigin;
        if (object(origin) && object(origin.provenance) && typeof origin.provenance.sourceUrl === "string") publisherCaptures.add(origin.provenance.sourceUrl);
      }
      if (record.document && record.data?.publisherIdentificationOnly === true && record.data.selfIdentification) {
        publisherCaptures.add(record.document.url);
        if (typeof record.data.discoveredOn === "string") publisherCaptures.add(record.data.discoveredOn);
      }
    }
    // Keep both already-fetched observation origins in the bounded intake, not just
    // a parent name whose separate corporate capture was sliced behind attachments.
    if (publisherCaptures.size || id === "project-documents") selected.sort((left, right) =>
      Number(publisherCaptures.has(right.document?.url ?? right.url)) - Number(publisherCaptures.has(left.document?.url ?? left.url)) ||
      (id === "project-documents" ? Number(right.kind === "document" && isDocumentFileLink(right.url)) - Number(left.kind === "document" && isDocumentFileLink(left.url)) : 0));
    for (const record of selected) record.data!.searchAttempts = attempts;
    const queryPlanIncomplete = !input.url && queryIndex < queries.length;
    const nativeFallbackPending = !input.url && !context?.searxngUrl && !corroboratedIndexHit && !nativeFallbackDone;
    const continuationPending = queryPlanIncomplete || nativeFallbackPending;
    if (!selected.length && context?.signal?.aborted) return failedDiscovery(sourceAccess("unavailable", "Публичный поиск остановлен по сигналу; отсутствие источников не установлено."), resultCoverage);
    const noCandidateAccess = () => {
      const firstFailure = failures[0];
      if (!firstFailure) return sourceAccess("no_coverage", "Ограниченные поисковые запросы пока не дали подходящих кандидатов; поиск не завершён.");
      const outcomes = [...new Set(attempts.map(attempt => {
        const returned = attempt.returned === undefined ? "returned URL count unknown" : `${attempt.returned} URLs returned`;
        const detail = attempt === firstFailure ? "" : ` — ${attempt.access.message
          .replaceAll(attempt.query, "[query omitted]").replaceAll(encodeURIComponent(attempt.query), "[query omitted]")
          .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*["']?\s*[:=]\s*["']?)[^"',\s}]+/giu, "$1[redacted]")
          .slice(0, 300)}`;
        return `${attempt.provider}: ${attempt.access.status} (${returned}, ${attempt.candidates} target candidates retained)${detail}`;
      }))].join("; ").slice(0, 1_200);
      return { ...firstFailure.access, message: `${firstFailure.access.message} Provider outcomes: ${outcomes}. Поиск неполон; отсутствие страниц или разрешений не установлено.` };
    };
    if (!selected.length && !continuationPending) return failedDiscovery(noCandidateAccess(), resultCoverage);
    const selectedProviders = unique(selected.flatMap(record => references(record).map(ref => ref.provider)));
    // Never publish an uninspected landing candidate ahead of its saved traversal:
    // the durable collector deduplicates external IDs, so a later enriched replay
    // would otherwise be discarded together with its newly found attachments.
    const ready = selected.filter(record => !emitted.has(record.url) &&
      (visited.has(record.url) || isInstagramInventoryUrl(record.url) && /^\/[A-Za-z0-9_.]+\/?$/u.test(new URL(record.url).pathname) ||
        record.data?.linkRelation === "developer" || isDocumentFileLink(record.url) ||
        record.data?.linkRelation !== undefined && !record.data?.projectTraversal ||
        inspectPages === 0 && !input.url && !record.data?.projectTraversal));
    ready.sort((left, right) => Number(Boolean(right.document)) - Number(Boolean(left.document)));
    const page = ready.slice(0, limit);
    for (const record of page) emitted.add(record.url);
    const unfinished = selected.some(record => !emitted.has(record.url)) || queryPlanIncomplete || nativeFallbackPending;
    const retainedUrls = unfinished ? new Set(selected.map(record => record.url)) : undefined;
    const snapshot = unfinished ? { version: 3, scope, queryIndex, providerIndex, disabledProviders: savedDisabledProviders,
      useWarpSearxng, corroboratedIndexHit, nativeFallbackDone,
      records: selected.map(({ document: _document, ...record }) => record),
      attempts, visited: [...visited].filter(url => retainedUrls!.has(url)), emitted: [...emitted].filter(url => retainedUrls!.has(url)) } : undefined;
    const nextCursor = snapshot ? Buffer.from(JSON.stringify(context?.saveDiscoveryContinuation
      ? { version: 3, scope, key: await context.saveDiscoveryContinuation(snapshot) } : snapshot)).toString("base64url") : undefined;
    if (nextCursor && nextCursor.length > 2_000_000) throw new Error("Public-search continuation exceeds its bounded snapshot.");
    const collectionMessage = page.length ? `Найдены кандидаты${selectedProviders.length ? ` (${selectedProviders.join(", ")})` : " по исходному URL"}; принадлежность проверяется по полученному материалу.` :
      "Поиск продолжается ограниченными шагами; подходящие кандидаты пока не получены.";
    const hasCompletedCandidates = page.length > 0 || selected.length > 0 && !continuationPending;
    const access = hasCompletedCandidates
      ? sourceAccess("available", `${collectionMessage}${failures.length || landingFailures.length ? " Часть запросов недоступна; состояния сохранены в coverage/searchAttempts." : ""}`)
      : noCandidateAccess();
    return { access, records: page, coverage: resultCoverage, ...(nextCursor ? { nextCursor } : {}) };
  } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Public web discovery failed."), coverage); }
}

async function fetchPage(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
  try {
    validatePublicUrl(record.url, undefined, LIMITS.maxUrlLength);
    if (record.document && (safeUrl(record.document.url) === safeUrl(record.url) ||
      googleDriveDownloadUrl(record.url) && safeUrl(record.document.requestedUrl) === safeUrl(record.url)) &&
      (record.document.contentType === INSTAGRAM_POST_TYPE || record.document.contentType === FACEBOOK_PHOTO_TYPE ||
        PUBLIC_WEB_DOCUMENT_TYPES.includes(record.document.contentType.split(";")[0]!.trim().toLowerCase()))) {
      validatePublicUrl(record.document.url, undefined, LIMITS.maxUrlLength);
      const blocked = restriction(record.document);
      if (blocked) return { access: blocked, record };
      if (googleDriveDownloadUrl(record.url) && !isPdfDocument(record.document)) return { access: sourceAccess("needs_user_action", "Drive viewer or access page is not a captured PDF."), record };
      if (record.document.contentType === "application/pdf" && !isPdfDocument(record.document)) return { access: sourceAccess("error", "PDF response has no PDF signature."), record };
      return { access: sourceAccess("available", "Целевая страница получена безопасным транспортом при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    }
    const landingAccess = record.data?.landingAccess as SourceAccess | undefined;
    // Preserve real source blocks, not a previous pass's local budget stop.
    if (landingAccess && landingAccess.status !== "available" && landingAccess.status !== "no_coverage") return { access: landingAccess, record };
    return { ...await acquire(record.url, context, record.kind === "document"), record };
  } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Target page fetch failed."), record }; }
}

function phase(text: string): string | undefined {
  const after = /(?:очеред[ьи]|этап)\s*(?:№\s*)?(\d+|[IVX]+)(?![\p{L}\p{N}])/iu.exec(text);
  const before = /(\d+|[IVX]+)(?:\s*[-–]?\s*(?:я|й))?\s+(?:очеред[ьи]|этап)(?!\p{L})/iu.exec(text);
  return (after?.[1] ?? before?.[1])?.toUpperCase();
}
function documentIdentity(value: string, target: SourceTarget, url: string, sourceTitle = "", witnesses: ProjectLocationWitness[] = [], sourceDescription = ""): SourceIdentityMatch {
  let identity = matchProjectLocation(value, target, url, witnesses);
  // Main-content extraction can omit the card's own name/developer description.
  // Keep acquired fields paragraph-separated: SEO title prose is not a developer declaration.
  if (identity.status === "ambiguous" && witnesses.length && sourceDescription) {
    const prefix = `${sourceDescription}\n\n`;
    const contextual = matchProjectLocation(`${prefix}${value}`, target, url, witnesses);
    if (isProjectMediaOnly(contextual)) {
      let grounded = true;
      const evidence = contextual.evidence.map(proof => {
        const span = proof.sourceUrl === url && /^text:offset:(\d+)-(\d+)$/u.exec(proof.locator);
        if (!span) return proof;
        const start = Number(span[1]), end = Number(span[2]);
        if (end <= sourceDescription.length) return { ...proof, locator: 'html:meta[name="description"]' };
        if (start >= prefix.length) return { ...proof, locator: `text:offset:${start - prefix.length}-${end - prefix.length}` };
        grounded = false;
        return proof;
      });
      if (grounded) identity = { ...contextual, evidence: [...evidence,
        { sourceUrl: url, locator: 'html:meta[name="description"]', quote: sourceDescription }] };
    }
  }
  if (identity.status === "unrelated" || identity.status === "matched" && identity.subject?.type !== "project") return identity;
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
  const direct = qualifiedMention && !qualifiedTitle ? matchSourceTarget(directText, { ...target, address: undefined }, url, "publication") : undefined;
  if (qualifiedTitle || qualifiedMention && (direct?.status !== "matched" || direct.subject?.type !== "project")) {
    return { ...identity, status: "ambiguous", subject: null,
      evidence: qualifiedTitle ? [...identity.evidence, { sourceUrl: url, locator: "document:title", quote: sourceTitle }] : identity.evidence,
      reasons: [...identity.reasons, "Source qualifies the target as a nearby landmark/reference, not as the subject of this project material."] };
  }
  const expectedPhase = phase(target.projectName ?? "");
  if (expectedPhase && phase(value) !== expectedPhase) {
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
  const sale = normalizeKrishaApartmentSale(fetched, id);
  if (sale) return sale;
  const facebook = normalizeFacebookPhoto(id, fetched, context);
  if (facebook) return facebook;
  // An absent source title must never be filled with the search-index title for identity/fact extraction.
  const normalized = await normalizeFetchedDocument(id, { ...fetched, record: { ...fetched.record, title: undefined } },
    fetched.document && capturedDocument(fetched.document) ? "document" : "project", context);
  const document = fetched.document!;
  const html = document.contentType.includes("html") ? decodeText(document.body) : undefined;
  normalized.url = canonicalUrl(document.url);
  normalized.kind = capturedDocument(document) ? "document" : "project";
  const authors: string[] = [];
  const authorProvenance: Provenance[] = [];
  let sourceDescription = "";
  if (html !== undefined) {
    const $ = load(html);
    sourceDescription = normalizeText($("meta[name='description']").first().attr("content") ?? "");
    $("meta[name='author'], meta[property='article:author'], [rel='author'], [itemprop='author']").slice(0, 10).each((index, node) => {
      const element = $(node);
      const name = normalizeText(element.attr("content") ?? element.text()).slice(0, 200);
      if (name && !authors.includes(name)) { authors.push(name); authorProvenance.push({ sourceUrl: document.url, locator: `html:author:${index}`, quote: name }); }
    });
  }
  const publisherIdentificationOnly = fetched.record.data?.publisherIdentificationOnly === true;
  const selfIdentification = publisherIdentificationOnly ? publisherIdentification(document) : undefined;
  const target = publisherIdentificationOnly ? undefined : sourceTargetFromRecord(fetched.record);
  if (target) normalized.identity = !normalized.text.trim() && capturedDocument(document) && ["unsupported", "needs_ocr", "partial"].includes(normalized.extractionStatus) ?
    { status: "ambiguous", method: "programmatic", subject: null, evidence: [], reasons: ["Получен оригинал вложения, но текст пока не извлечён; принадлежность цели требует извлечения или OCR."] } :
    documentIdentity(normalized.text, target, document.url, normalized.title,
      context?.settings?.targetProjectLocationWitnesses as ProjectLocationWitness[] | undefined, sourceDescription);
  if (fetched.record.data?.instagramProfileCandidate === true && isInstagramInventoryUrl(document.url)
    && /^\/[A-Za-z0-9_.]+\/?$/u.test(new URL(document.url).pathname)) normalized.metadata.instagramProfileCandidate = true;
  const projectMediaOnly = isProjectMediaOnly(normalized.identity);
  if (projectMediaOnly) {
    normalized.metadata.projectLocationScope = 'project_media_only';
    normalized.metadata.projectLocationWitnesses = context?.settings?.targetProjectLocationWitnesses ?? [];
  }
  const allDates = normalized.dates;
  const allParticipants = normalized.participants;
  let projectionText = target ? "" : normalized.text;
  if (target) {
    const scopedPages = scopedProjectPages(normalized, target);
    const scopedFacts = extractStructuredFacts({ text: "", pages: scopedPages, sourceUrl: document.url });
    // Explicit publication/modification metadata describe the source document, not its construction schedule.
    const sourceDates = allDates.filter(date => date.provenance.locator.startsWith("html:source-date:") &&
      ["published_at", "source_modified_at"].includes(date.kind));
    normalized.dates = [...sourceDates, ...scopedFacts.dates.map(date => date.kind === "published_at" ? { ...date, kind: "mentioned_at" } : date)];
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
  if (publisherIdentificationOnly) {
    normalized.participants = [];
    normalized.dates = [];
    projectionText = "";
  }
  normalized.dates = normalized.dates.filter((date, index, all) => all.findIndex(candidate => candidate.kind === date.kind && candidate.value === date.value) === index);
  const reviewed = await reviewedPageLinks({ document, target, identity: normalized.identity, context,
    linkedProjectPage: fetched.record.data?.projectTraversal === true, previous: fetched.record.data?.pageReview });
  const links = reviewed.links;
  const retainedReview = fetched.record.data?.pageReview;
  const pageReview = reviewed.review ?? (publisherIdentificationOnly && object(retainedReview) && retainedReview.sourceUrl === document.url &&
    retainedReview.rawHash === normalized.rawHash ? retainedReview : undefined);
  const refs = references(fetched.record);
  const projectPage = target && html !== undefined && !projectMediaOnly ? { html, sourceUrl: document.url, target, identity: normalized.identity } : undefined;
  const websitePresence = target && !projectMediaOnly ? projectWebsitePresence(document, target, normalized.identity, fetched.record.data?.projectWebsiteOrigin) : undefined;
  const projectFacts = projectPage ? extractProjectPageFacts(projectPage) : [];
  const projectStatus = projectPage && !publisherIdentificationOnly ? extractProjectPageStatus(projectPage) : undefined;
  const namedParticipants: SourceParticipant[] = projectPage ? extractNamedProjectParticipants(projectPage) :
    target && html === undefined && normalized.identity?.status === "matched" && normalized.identity.subject?.type === "project" ?
      normalized.participants.filter((participant): participant is SourceParticipant & { name: string } => Boolean(participant.name))
        .map(participant => ({ ...participant, provenance: { ...participant.provenance, quote: participant.name } })) : [];
  const savedDeveloperLinks = Array.isArray(fetched.record.data?.developerLinks) ? fetched.record.data.developerLinks : [];
  const developerLinks = links.filter(link => link.kind === "developer").map(link => {
    const saved = savedDeveloperLinks.find(entry => object(entry) && entry.url === link.url && object(entry.provenance) &&
      entry.provenance.sourceUrl === document.url && entry.provenance.locator === link.locator && entry.provenance.quote === link.text);
    const identification = object(saved) && object(saved.selfIdentification) ? saved.selfIdentification : undefined;
    return { url: link.url, relation: "developer", status: "candidate",
      provenance: { sourceUrl: document.url, locator: link.locator, quote: link.text },
      ...(identification && typeof identification.name === "string" && object(identification.provenance) && identification.provenance.quote === identification.name ?
        { selfIdentification: identification } : {}) };
  });
  if (projectPage) {
    const participantKeys = new Set(normalized.participants.map(participant => `${participant.name}|${participant.bin}|${participant.role}`));
    for (const participant of [...namedParticipants, ...extractProjectPageParticipants(projectPage)]) {
      const key = `${participant.name}|${participant.bin}|${participant.role}`;
      if (!participantKeys.has(key)) { participantKeys.add(key); normalized.participants.push(participant); }
    }
  }
  // A complete, bounded statement must name just this project; do not feed the factual mask to the literal extractor.
  const progressPages = !projectMediaOnly && !publisherIdentificationOnly && (!target || normalized.identity?.status === "matched" && normalized.identity.subject?.type === "project") ? normalized.pages : [];
  const sourceOwnProjectPage = Boolean(websitePresence || fetched.record.data?.knownTargetWebsite === true && projectPage && isDedicatedProjectPage(projectPage));
  const progressNames = target ? [target.projectName ?? "", ...(target.projectAliases ?? [])].map(name => projectSearchName(name).toLowerCase()).filter(Boolean) : [];
  const progressMeasurements = extractProgressMeasurements({
    sourceUrl: document.url, pages: progressPages, role: sourceOwnProjectPage ? "developer_statement" : "unattributed_statement",
  }).filter(measurement => !target || progressNames.includes(projectSearchName(measurement.objectLabel).toLowerCase()));
  const nativeCatalogue = html === undefined ? undefined : extractNativeHousingCatalogue(html, document.url);
  if (nativeCatalogue) normalized.imageCandidates = [...(normalized.imageCandidates ?? []), ...nativeCatalogue.images]
    .filter((image, index, all) => all.findIndex(other => other.url === image.url) === index);
  let publication = publicFactualProjection({ sourceUrl: document.url, text: projectionText, dates: normalized.dates, participants: normalized.participants, progressMeasurements,
    ...((projectFacts.length || projectStatus || nativeCatalogue) ? { fields: { ...(projectFacts.length ? { projectFacts } : {}), ...(projectStatus ? { stateText: projectStatus.value } : {}), ...(nativeCatalogue ? { nativeCatalogue } : {}) } } : {}) });
  const factualProjection = publication.publicProjection;
  if (object(factualProjection) && Array.isArray(factualProjection.provenance)) {
    factualProjection.provenance.push(...projectFacts.flatMap(fact => [fact.provenance, ...(fact.contextProvenance ?? [])]));
    if (projectStatus) factualProjection.provenance.push(projectStatus.provenance, ...projectStatus.contextProvenance);
  }
  if (!projectMediaOnly && id === "public-web-search" && target && normalized.identity?.status === "matched" && document.contentType.includes("html") && authors.length) {
    const projection = publication.publicProjection;
    const fields: unknown = object(projection) && typeof projection.text === "string" ? JSON.parse(projection.text) : null;
    // A modification timestamp alone must not hide an otherwise useful authored project article.
    if (!object(fields) || !(typeof fields.stateText === "string" && fields.stateText.trim()) &&
      ![fields.participants, fields.commercial, fields.projectFacts, fields.progressMeasurements].some(values => Array.isArray(values) && values.length)) {
      const quotation = publicAttributedQuotation({ text: normalized.text, target, sourceUrl: document.url, title: normalized.title, authors,
        evidence: normalized.identity.subject?.type === "project" ? normalized.identity.evidence : undefined });
      if (quotation) publication = { publicFactsPermitted: false, rawPublicDisplay: false, publicProjection: quotation };
    }
  }
  normalized.parserVersion = `${normalized.parserVersion}/${VERSION}`;
  normalized.metadata = { ...normalized.metadata, target: target ?? null, textOrigin: document.contentType === INSTAGRAM_POST_TYPE
    ? /\/(?:machine_transcription|ready_subtitle):/u.test(normalized.parserVersion) ? "tool_extracted_post_with_transcript" : "tool_extracted_post_caption" : "fetched_document", searchReferences: refs,
    indexUrl: refs[0]?.indexUrl ?? null, indexTitle: refs[0]?.title ?? null, indexSnippetsAreEvidence: false,
    searchAttempts: fetched.record.data?.searchAttempts ?? [], discoveredOn: fetched.record.data?.discoveredOn ?? null,
    linkLocator: fetched.record.data?.linkLocator ?? null, linkText: fetched.record.data?.linkText ?? null,
    linkRelation: fetched.record.data?.linkRelation ?? null, discoveryChain: fetched.record.data?.discoveryChain ?? [],
    ...(fetched.record.data?.linkedSocialProfile ? { linkedSocialProfile: fetched.record.data.linkedSocialProfile } : {}),
    ...(fetched.record.data?.profileInventory ? { profileInventory: fetched.record.data.profileInventory } : {}),
    ...(publisherIdentificationOnly ? { publisherIdentificationOnly: true, ...(selfIdentification ? { selfIdentification } : {}) } : {}),
    ...(websitePresence ? { websitePresence } : {}),
    ...(pageReview ? { pageReview } : {}),
    ...(fetched.record.data?.websiteLinkOrigin === true ? { websiteLinkOrigin: true } : {}),
    documentCapture: { status: capturedDocument(document) ? "obtained" : html !== undefined ? "html_candidate" : "unsupported",
      contentType: document.contentType, sourceUrl: document.url, requestedUrl: document.requestedUrl, rawHash: normalized.rawHash, extractionStatus: normalized.extractionStatus },
    namedParticipants,
    documentLinks: links.filter(link => link.kind === "document").map(link => ({ ...link, provenance: { sourceUrl: document.url, locator: link.locator, quote: link.text } })),
    projectLinks: links.filter(link => link.kind === "project").map(link => ({ ...link, provenance: { sourceUrl: document.url, locator: link.locator, quote: link.text } })),
    developerLinks,
    progressMeasurements, ...(projectFacts.length ? { projectFacts } : {}),
    ...(nativeCatalogue ? { nativeCatalogue } : {}),
    authors, authorProvenance, sourceDomainStatus: "not_verified_official", publisherRights: "not_confirmed", absenceEstablished: false,
    factScope: publisherIdentificationOnly ? "corporate_publisher_identification_only" : !target ? "unscoped_source" : normalized.identity?.status !== "matched" ? "unmatched_candidate" :
      normalized.identity.subject?.type === "project" ? projectFacts.length ? "matched_project_text_spans_and_dedicated_groups" : "matched_project_text_spans" : "exact_company_identity_only",
    unscopedMentionedDates: publisherIdentificationOnly ? [] : allDates, unscopedMentionedParticipants: publisherIdentificationOnly ? [] : allParticipants,
    ...publication,
    rawPublicDisplay: false, aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true };
  const permission = capturePublicDocumentPermission(normalized, document, context,
    typeof normalized.metadata.discoveredOn === "string" && typeof normalized.metadata.linkLocator === "string" ?
      { sourceUrl: normalized.metadata.discoveredOn, locator: normalized.metadata.linkLocator,
        ...(typeof normalized.metadata.linkText === "string" ? { quote: normalized.metadata.linkText } : {}) } : undefined);
  if (permission) normalized.metadata.publicDocument = permission;
  Object.assign(normalized, contentHashes(document.body,
    { text: normalized.text, title: normalized.title, dates: normalized.dates, participants: normalized.participants, projectFacts, namedParticipants, developerLinks, progressMeasurements,
      ...(nativeCatalogue ? { nativeCatalogue } : {}),
      ...(normalized.metadata.socialProfiles ? { socialProfiles: normalized.metadata.socialProfiles } : {}),
      ...(websitePresence ? { websitePresence } : {}),
      ...(publisherIdentificationOnly ? { selfIdentification: selfIdentification ?? null } : {}), identity: normalized.identity ?? null },
    // Identity and target-scoped facts describe this query, not a change to the fetched source.
    // Website and publisher witnesses, plus files without readable extraction,
    // require an exact immutable original; empty text cannot identify binary revisions.
    // Fetch time, query scope and model-selected links never become source-change evidence.
    publisherIdentificationOnly || websitePresence || fetched.record.data?.websiteLinkOrigin === true || capturedDocument(document) && !normalized.text.trim() ? { rawHash: normalized.rawHash } :
      { text: normalized.text, title: normalized.title, dates: allDates, participants: allParticipants, authors, links: pageLinks(document),
        ...(nativeCatalogue ? { nativeCatalogue } : {}),
        ...(normalized.metadata.socialProfiles ? { socialProfiles: normalized.metadata.socialProfiles } : {}) }));
  normalized.warnings.push(...coverage.limitations);
  return normalized;
}

function createAdapter(id: AdapterId): SourceAdapter {
  return { id, name: id === "public-web-search" ? "Публичный веб-поиск — страницы ЖК и компаний" : "Документы ЖК и застройщиков — публичный веб-поиск",
    capabilities: adapterCapabilities({ transports: ["http", "html", "pdf", "browser"], discovery: true, access: "public", coverage: coverage.description, limits: LIMITS,
      rights: { status: "not_confirmed", note: "Публичная доступность и поисковый сниппет не дают права перепубликовывать полный текст. Применяется существующая фактическая проекция; для авторской статьи — ограниченная точная цитата с атрибуцией при разрешённом публичном цитировании. Права сайтов и индексов не выдумываются." }, limitations: coverage.limitations }),
    discover(input = {}, context) { return discover(id, input, context); }, fetch: fetchPage,
    normalize(fetched, context) { return normalize(id, fetched, context); } };
}

/** Direct search first, optional URL-only native fallback; bounded real landings and one source-backed developer hop. */
export const publicWebSearchAdapter: SourceAdapter = createAdapter("public-web-search");
/** Uses the same bounded landing/developer inspection to discover actual document attachments; never crawls a portfolio. */
export const projectDocumentsAdapter: SourceAdapter = createAdapter("project-documents");
