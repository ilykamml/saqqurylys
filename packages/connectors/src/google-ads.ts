import { load } from "cheerio";
import { parseCookie } from "undici";
import { z } from "zod";
import { defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "./common.js";
import { decodeText } from "./extraction.js";
import { parseSourceDate } from "./facts.js";
import { sha256 } from "./hash.js";
import { validatePublicUrl } from "./http.js";
import { recognizeAdvertisementImage } from "./advertising-ocr.js";
import type { BrowserAdvertisement, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchedDocument, SourceAccess, SourceRecord } from "./types.js";

const ORIGIN = "https://adstransparency.google.com";
const LOOKUP_PATH = "/anji/_/rpc/LookupService/GetCreativeById";
const COUNTRY_ID = 2398;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const SOURCE_HOSTS = ["adstransparency.google.com"];
const REDIRECT_HOSTS = [...SOURCE_HOSTS, "www.google.com", "accounts.google.com", "consent.google.com"];
const IMAGE_HOSTS = ["tpc.googlesyndication.com"];
const SOURCE_MEDIA = ["application/json", "text/html"];
const IMAGE_MEDIA = ["image/png", "image/jpeg", "image/webp"];
const advertiserId = z.string().regex(/^AR\d{1,30}$/);
const creativeId = z.string().regex(/^CR\d{1,30}$/);
const searchRow = z.object({ "1": advertiserId, "2": creativeId, "12": z.string().max(500).optional(), "14": z.string().max(253).optional() }).passthrough();
const searchResponse = z.object({ "1": z.array(searchRow).max(100).optional(), "2": z.string().max(4096).optional(), "4": z.string().optional(), "5": z.string().optional() }).passthrough();
const suggestionResponse = z.object({ "1": z.array(z.object({
  "1": z.object({ "1": z.string().max(500), "2": advertiserId }).passthrough().optional(),
  "2": z.object({ "1": z.string().max(253) }).passthrough().optional(),
}).passthrough()).max(10).optional() }).passthrough();
const lookupResponse = z.object({ "1": z.object({
  "1": advertiserId, "2": creativeId, "8": z.number().int().optional(),
  "5": z.array(z.object({ "3": z.object({ "2": z.string().max(MAX_BYTES) }).passthrough().optional() }).passthrough()).max(100).optional(),
  "17": z.array(z.object({ "1": z.number().int(), "5": z.number().int().optional() }).passthrough()).max(300),
}).passthrough() }).passthrough();

export interface GoogleCreative {
  advertiserId: string;
  id: string;
  nativeFormat?: number;
  countryEntry: Record<string, unknown>;
  lastShownAt?: string;
  markup: string[];
  responseSha256: string;
}

/** Country is proved by the source's per-region creative statistics, never by the submitted search filter. */
export function readGoogleCreative(document: FetchedDocument, expected?: { advertiserId: string; id: string }): GoogleCreative {
  const url = validatePublicUrl(document.url, SOURCE_HOSTS);
  if (url.origin !== ORIGIN || url.pathname !== LOOKUP_PATH || url.search !== "?authuser=0" || document.status !== 200 || document.contentType !== "application/json" || document.body.byteLength > MAX_BYTES) throw new Error("Не подтверждён исходный Google Lookup JSON.");
  const ad = lookupResponse.parse(JSON.parse(decodeText(document.body)))["1"];
  if (expected && (ad["1"] !== expected.advertiserId || ad["2"] !== expected.id)) throw new Error("Google Lookup вернул другой advertiser/creative ID.");
  const countries = ad["17"].filter(entry => entry["1"] === COUNTRY_ID);
  if (countries.length !== 1) throw new Error("Google Lookup не подтвердил единственную нативную запись страны Казахстан (2398).");
  const country = countries[0]!;
  let lastShownAt: string | undefined;
  if (country["5"] !== undefined) {
    const day = String(country["5"]);
    const formatted = day.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    const parsed = /^\d{8}$/.test(day) ? parseSourceDate(formatted) : null;
    if (!parsed || parsed.precision !== "day" || parsed.value !== formatted) throw new Error("Нативная дата показа Google для KZ не распознана.");
    lastShownAt = formatted;
  }
  return { advertiserId: ad["1"], id: ad["2"], nativeFormat: ad["8"], countryEntry: country, lastShownAt, responseSha256: sha256(document.body),
    markup: [...new Set((ad["5"] ?? []).flatMap(item => item["3"]?.["2"] ? [item["3"]["2"]] : []))].slice(0, 4) };
}

function domainName(value: string): string {
  const url = validatePublicUrl(`https://${value}`);
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("Нужен домен, а не произвольный URL.");
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

function recognizedRows(payload: unknown) {
  const parsed = searchResponse.parse(payload);
  if (!parsed["1"] && Object.keys(parsed).length && !(parsed["4"] === "0" && parsed["5"] === "0")) throw new Error("Google SearchCreatives не вернул распознаваемые карточки или нативное пустое состояние.");
  return parsed["1"] ?? [];
}

/** Published SearchSuggestions searches advertiser names/websites, not the full text of all advertisements. */
export async function discoverGoogleAdvertisements(input: DiscoveryInput, context: ConnectorContext): Promise<DiscoveryResult> {
  const coverage = sourceCoverage("Прочитанные нативные Google карточки с независимо проверенной статистикой KZ; поиск по именам рекламодателей/сайтам, не полнотекстовый поиск рекламы.", [
    "Подсказка имени или домена не подтверждает рекламодателя и принадлежность конкретному ЖК.",
    "Проверяются не более десяти обычных имён проекта/компаний, десяти нативных кандидатов и двадцати пяти креативов за ограниченный захват; это не полный архив.",
    "Пустые подсказки не доказывают отсутствие объявлений, упоминающих проект.",
  ]);
  if (!context.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешён."), coverage);
  const signal = context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
  const http = context.http ?? defaultHttpClient;
  const limit = Math.max(1, Math.min(25, input.limit ?? 25));
  const cookies = new Map<string, { name: string; value: string; path: string; expires?: number }>();
  const evidence: { url: string; request: unknown; body: string; responseSha256: string; fetchedAt: string; status: number }[] = [];
  let requests = 0;
  let bytes = 0;
  let accessFailure: SourceAccess | undefined;
  const cookieHeader = (path: string) => [...cookies.values()].filter(cookie => (!cookie.expires || cookie.expires > Date.now()) &&
    (path === cookie.path || path.startsWith(cookie.path.endsWith("/") ? cookie.path : `${cookie.path}/`))).map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
  const request = async (value: string, options: { payload?: unknown; image?: boolean } = {}): Promise<FetchedDocument> => {
    signal.throwIfAborted();
    if (++requests > 64 || bytes >= MAX_TOTAL_BYTES) throw new Error("Достигнут общий лимит Google-захвата (64 запроса/32 MiB).");
    const url = validatePublicUrl(value, options.image ? IMAGE_HOSTS : SOURCE_HOSTS);
    if (url.protocol !== "https:" || (!options.image && url.origin !== ORIGIN)) throw new Error("Google acquisition допускает только фиксированный HTTPS origin.");
    const cookie = !options.image ? cookieHeader(url.pathname) : "";
    const result = await http.request(url.toString(), { method: options.payload === undefined ? "GET" : "POST",
      ...(options.payload === undefined ? {} : { body: new URLSearchParams({ "f.req": JSON.stringify(options.payload) }).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }),
      browser: { origin: url.origin, ...(cookie ? { cookie } : {}) },
      // These redirect destinations are inspected, never requested or executed by this fixed-origin client.
      allowedHosts: options.image ? IMAGE_HOSTS : REDIRECT_HOSTS,
      acceptedMediaTypes: options.image ? IMAGE_MEDIA : SOURCE_MEDIA,
      limits: { maxBytes: Math.min(options.image ? 2 * 1024 * 1024 : MAX_BYTES, MAX_TOTAL_BYTES - bytes), maxRedirects: 3, timeoutMs: 20_000, minIntervalMs: 1200 }, signal });
    if (result.redirect) {
      const destination = validatePublicUrl(result.redirect.url, options.image ? IMAGE_HOSTS : REDIRECT_HOSTS);
      if (destination.protocol !== "https:") throw new Error("Google redirect не является допустимым публичным HTTPS URL.");
      const login = destination.hostname === "accounts.google.com" && /^\/(?:ServiceLogin|v\d+\/signin|signin)(?:\/|$)/.test(destination.pathname);
      const knownGate = login || destination.hostname === "consent.google.com" || destination.hostname === "www.google.com" && /^\/sorry(?:\/|$)/.test(destination.pathname);
      const access = sourceAccess(login ? "needs_authentication" : "needs_user_action",
        `Google перенаправил запрос на ${destination.hostname}${destination.pathname}; ${knownGate ? "проверка человека, вход и согласие автоматически не выполняются" : "причина перехода не подтверждена; необходимость аккаунта не установлена"}.`, { httpStatus: result.access.httpStatus });
      if (!options.image) accessFailure = access;
      throw new Error(access.message);
    }
    if (result.access.status !== "available") { if (!options.image) accessFailure = result.access; throw new Error(result.access.message); }
    if (!result.document) throw new Error("Google HTTP client сообщил об успехе без исходного документа; выдача не подтверждена.");
    const document = result.document;
    bytes += document.body.byteLength;
    if (bytes > MAX_TOTAL_BYTES) throw new Error("Google-захват превысил 32 MiB.");
    if (!options.image) for (const header of document.setCookieHeaders ?? []) {
      const parsed = parseCookie(header);
      if (!parsed) continue;
      const domain = parsed.domain?.toLowerCase().replace(/^\./, "");
      if (domain && domain !== "google.com" && domain !== "adstransparency.google.com") continue;
      if (parsed.unparsed?.some(attribute => /^partitioned(?:=|$)/i.test(attribute))) continue;
      const path = parsed.path?.startsWith("/") ? parsed.path : url.pathname.slice(0, url.pathname.lastIndexOf("/")) || "/";
      if (parsed.name.startsWith("__Secure-") && !parsed.secure || parsed.name.startsWith("__Host-") && (!parsed.secure || parsed.domain !== undefined || path !== "/") || parsed.sameSite === "None" && !parsed.secure) continue;
      const key = `${parsed.name}:${path}`;
      const expires = parsed.maxAge === undefined ? typeof parsed.expires === "number" ? parsed.expires : parsed.expires?.getTime() : Date.now() + parsed.maxAge * 1000;
      if (expires !== undefined && expires <= Date.now()) cookies.delete(key);
      else cookies.set(key, { name: parsed.name, value: parsed.value, path, expires });
      if (cookies.size > 32 || cookieHeader(url.pathname).length > 8192) throw new Error("Анонимные source-owned cookie превысили ограничение.");
    }
    // No session cookies become source records, stored headers or public metadata.
    return { ...document, headers: { "content-type": document.contentType }, setCookieHeaders: undefined };
  };
  const rpc = async (method: "SearchService/SearchSuggestions" | "SearchService/SearchCreatives" | "LookupService/GetCreativeById", payload: unknown) => {
    const document = await request(`${ORIGIN}/anji/_/rpc/${method}?authuser=0`, { payload });
    if (document.contentType !== "application/json" || document.status !== 200) throw new Error("Google RPC вернул не нативный JSON; объявления не подтверждены.");
    const body = decodeText(document.body);
    const data: unknown = JSON.parse(body);
    return { document, data, proof: { url: document.url, request: payload, body, responseSha256: sha256(document.body), fetchedAt: document.fetchedAt, status: document.status } };
  };
  try {
    const requestedDomain = input.domain ?? (input.externalIds?.domain === undefined ? undefined : String(input.externalIds.domain));
    const domain = requestedDomain ? domainName(requestedDomain) : undefined;
    if (domain && !context.confirmedDomains?.some(value => domainName(value) === domain)) return failedDiscovery(sourceAccess("needs_configuration", "Домен поиска не подтверждён независимым источником."), coverage);
    const names = input.query?.trim() ? [input.query] : [input.target?.projectName, ...(input.target?.projectAliases ?? []),
      ...(input.target?.developerNames ?? []), ...(input.target?.companies ?? []).flatMap(company => company.names)];
    const queries = [...new Set(names.filter((value): value is string => !!value?.trim()).map(value => value
      .replace(/^(?:ЖК|жилой комплекс|тұрғын үй кешені)\s+/iu, "").trim()
      .replace(/^(?:"(.+)"|«(.+)»|“(.+)”)$/u, (match, straight: string | undefined, angle: string | undefined, curly: string | undefined) => straight ?? angle ?? curly ?? match).trim()))].slice(0, 10);
    if (!domain && !queries.length || queries.some(query => !query || query.length > 200 || /[\u0000-\u001f]/.test(query) || /^(?:AR|CR)\d+$/i.test(query))) return failedDiscovery(sourceAccess("needs_configuration", "Нужно обычное имя проекта/компании или автоматически подтверждённый домен, не ID объявления."), coverage);
    await request(`${ORIGIN}/?${new URLSearchParams({ region: "KZ", ...(domain ? { domain } : {}) })}`);
    const accounts = new Map<string, string | undefined>();
    const domains = new Set<string>(domain ? [domain] : []);
    const searchedDomains = new Set<string>();
    const searchedAccounts = new Set<string>();
    const rows = new Map<string, z.infer<typeof searchRow>>();
    const collectRows = async () => {
      for (const selected of domains) {
        if (searchedDomains.has(selected)) continue;
        searchedDomains.add(selected);
        const found = await rpc("SearchService/SearchCreatives", { "1": selected, "2": 1, "3": { "12": { "1": selected } }, "7": { "1": 1 } });
        evidence.push(found.proof);
        for (const row of recognizedRows(found.data)) {
          if (!row["14"] || domainName(row["14"]) !== selected) throw new Error("Google не подтвердил домен выбранной нативной подсказки.");
          if (accounts.size < 10 || accounts.has(row["1"])) accounts.set(row["1"], row["12"]);
        }
      }
      for (const account of accounts.keys()) {
        if (searchedAccounts.has(account) || rows.size >= limit) continue;
        searchedAccounts.add(account);
        const found = await rpc("SearchService/SearchCreatives", { "2": limit, "3": { "12": { "1": "", "2": true }, "13": { "1": [account] }, "8": [COUNTRY_ID] }, "7": { "1": 1 } });
        evidence.push(found.proof);
        for (const row of recognizedRows(found.data)) {
          if (row["1"] !== account) throw new Error("Google изменил рекламодателя при поиске креативов.");
          if (rows.size < limit) rows.set(`${row["1"]}:${row["2"]}`, row);
        }
      }
    };
    await collectRows();
    for (const query of queries) {
      if (rows.size >= limit || accounts.size + domains.size >= 10) break;
      const suggestions = await rpc("SearchService/SearchSuggestions", { "1": query, "2": 10, "3": 10 });
      const parsed = suggestionResponse.parse(suggestions.data);
      if (!parsed["1"] && Object.keys(parsed).length) throw new Error("Google не вернул распознаваемые подсказки или нативное пустое состояние.");
      evidence.push(suggestions.proof);
      for (const suggestion of parsed["1"] ?? []) {
        if (accounts.size + domains.size >= 10) break;
        if (suggestion["1"]) accounts.set(suggestion["1"]["2"], suggestion["1"]["1"]);
        else if (suggestion["2"]) domains.add(domainName(suggestion["2"]["1"]));
        else throw new Error("Нативная подсказка Google не содержит рекламодателя или сайта.");
      }
      await collectRows();
    }
    const records: SourceRecord[] = [];
    const browserSettings = z.object({ ocr: z.boolean().optional(), ocrLanguages: z.string().optional(), ocrExecutablePath: z.string().optional() }).passthrough().parse(context.settings?.browser ?? {});
    for (const row of rows.values()) {
      const lookup = await rpc("LookupService/GetCreativeById", { "1": row["1"], "2": row["2"], "5": { "1": 1 } });
      const creative = readGoogleCreative(lookup.document, { advertiserId: row["1"], id: row["2"] });
      const url = `${ORIGIN}/advertiser/${creative.advertiserId}/creative/${creative.id}?region=KZ`;
      const text: string[] = [];
      const destinations = new Set<string>();
      const media: { url: string; responseSha256: string; contentType: string; ocr: boolean }[] = [];
      const limitations: string[] = [];
      for (const markup of creative.markup) {
        const $ = load(markup);
        $("script,style,noscript,template").remove();
        const visible = $("body").text().trim();
        if (visible && !text.includes(visible)) text.push(visible);
        for (const anchor of $("a[href]").toArray()) {
          try { const link = new URL($(anchor).attr("href")!, url); destinations.add(validatePublicUrl(link.searchParams.get("adurl") ?? link.toString()).toString()); } catch { /* Only actual public destinations are retained. */ }
        }
        if ($("iframe").length) limitations.push("Нативный preview представлен iframe: его DOM/видео не исполнены HTTP-клиентом; полученные поля не считаются полным креативом.");
        if (browserSettings.ocr) for (const image of $("img[src]").toArray()) {
          try {
            const imageUrl = validatePublicUrl($(image).attr("src")!, ["tpc.googlesyndication.com"]);
            if (imageUrl.protocol !== "https:" || !/^\/(?:archive\/)?simgad\/\d+$/.test(imageUrl.pathname)) throw new Error("Нативный image URL вне подтверждённого Google simgad пути.");
            if (media.some(item => item.url === imageUrl.toString())) continue;
            const document = await request(imageUrl.toString(), { image: true });
            const ocr = await recognizeAdvertisementImage(document.body, { languages: browserSettings.ocrLanguages ?? "rus+kaz+eng", executablePath: browserSettings.ocrExecutablePath, signal });
            media.push({ url: imageUrl.toString(), responseSha256: sha256(document.body), contentType: document.contentType, ocr: !!ocr });
            if (ocr && !text.includes(ocr)) text.push(ocr);
          } catch (error) { signal.throwIfAborted(); limitations.push(`Нативное изображение/OCR не получены: ${error instanceof Error ? error.message : "ошибка креатива"}.`); }
        }
      }
      const creativeText = text.join("\n\n");
      if (creativeText.length > 200_000) throw new Error("Текст Google-креатива превысил предел извлечения.");
      const cardText = `${decodeText(lookup.document.body)}${creativeText ? `\n\n${creativeText}` : ""}`;
      if (cardText.length > 200_000) throw new Error("Исходные поля Google-карточки превысили предел извлечения.");
      const advertisement: BrowserAdvertisement = { id: creative.id, advertiserId: creative.advertiserId, advertiserName: row["12"] ?? accounts.get(creative.advertiserId), url,
        text: cardText, ...(creativeText ? { creativeText } : {}), destinationUrls: [...destinations], lastShownAt: creative.lastShownAt,
        provenance: { sourceUrl: lookup.document.url, locator: `json:1[id=${creative.id}]/native-creative${media.some(item => item.ocr) ? "/ocr:tesseract" : ""}`, quote: cardText } };
      records.push({ externalId: creative.id, url, title: `Google Ads Transparency — объявление ${creative.id}`, kind: "advertisement", document: lookup.document,
        data: { advertisement, target: input.target, transport: "google-native-http", verifiedFilters: { country: "KZ", countryProof: "lookup:1.17[1=2398]" },
          googleNative: { lookupResponseSha256: lookup.proof.responseSha256, countryEntry: creative.countryEntry, nativeFormat: creative.nativeFormat, media, discovery: evidence },
          captureLimitations: [...limitations, ...(!creativeText ? ["Текст самого креатива не получен; метаданные аккаунта не заменяют его."] : [])].join(" ") || null } });
    }
    const result = { access: sourceAccess("available", records.length ? "Прочитаны нативные Google-креативы; принадлежность ЖК проверяется по их собственному содержимому." :
      "Нативный поиск рекламодателей/сайтов вернул пустую доступную выдачу; отсутствие рекламы, упоминающей проект, не установлено."), records, coverage };
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) throw new Error("Типизированный результат Google превысил 8 MiB; неполная выдача не подменяет результат.");
    return result;
  } catch (error) {
    return failedDiscovery(accessFailure ?? sourceAccess("error", error instanceof Error ? error.message : "Google native acquisition не выполнен."), coverage);
  }
}
