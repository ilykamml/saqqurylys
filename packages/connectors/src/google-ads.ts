import { deflateRawSync, inflateRawSync } from "node:zlib";
import { collectGoogleAds, googleAdsInventorySchema } from "./google-ads-library.js";
import { load } from "cheerio";
import { z } from "zod";
import { defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "./common.js";
import { decodeText } from "./extraction.js";
import { parseSourceDate } from "./facts.js";
import { sha256 } from "./hash.js";
import { validatePublicUrl } from "./http.js";
import { recognizeAdvertisementImage } from "./advertising-ocr.js";
import type { BrowserAdvertisement, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchedDocument, SourceRecord } from "./types.js";

const ORIGIN = "https://adstransparency.google.com";
const LOOKUP_PATH = "/anji/_/rpc/LookupService/GetCreativeById";
const COUNTRY_ID = 2398;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const SOURCE_HOSTS = ["adstransparency.google.com"];
const IMAGE_HOSTS = ["tpc.googlesyndication.com"];
const IMAGE_MEDIA = ["image/png", "image/jpeg", "image/webp"];
const advertiserId = z.string().regex(/^AR\d{1,30}$/);
const creativeId = z.string().regex(/^CR\d{1,30}$/);
const lookupResponse = z.object({ "1": z.object({
  "1": advertiserId, "2": creativeId, "8": z.number().int().optional(),
  "5": z.array(z.object({ "3": z.object({ "2": z.string().max(MAX_BYTES) }).passthrough().optional() }).passthrough()).max(100).optional(),
  "17": z.array(z.object({ "1": z.number().int(), "5": z.number().int().optional() }).passthrough()).max(300),
  "22": z.object({ "1": z.string().max(500).optional() }).passthrough().optional(),
}).passthrough() }).passthrough();

export interface GoogleCreative {
  advertiserId: string;
  id: string;
  advertiserName?: string;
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
  return { advertiserId: ad["1"], id: ad["2"], advertiserName: ad["22"]?.["1"], nativeFormat: ad["8"], countryEntry: country, lastShownAt, responseSha256: sha256(document.body),
    markup: [...new Set((ad["5"] ?? []).flatMap(item => item["3"]?.["2"] ? [item["3"]["2"]] : []))].slice(0, 4) };
}

function domainName(value: string): string {
  const url = validatePublicUrl(`https://${value}`);
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("Нужен домен, а не произвольный URL.");
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

/** Published SearchSuggestions searches advertiser names/websites, not the full text of all advertisements. */
export async function discoverGoogleAdvertisements(input: DiscoveryInput, context: ConnectorContext): Promise<DiscoveryResult> {
  const coverage = sourceCoverage("Прочитанные нативные Google карточки с независимо проверенной статистикой KZ; поиск по именам рекламодателей/сайтам, не полнотекстовый поиск рекламы.", [
    "Подсказка имени или домена не подтверждает рекламодателя и принадлежность конкретному ЖК.",
    "Инвентарь ограничен 100 уникальными креативами, десятью запросами и десятью рекламодателями; остаток инвентаря передаётся курсором, всё сверх захвата не считается проверенным.",
    "Пустые подсказки не доказывают отсутствие объявлений, упоминающих проект.",
  ]);
  if (!context.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешён."), coverage);
  const signal = context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
  const http = context.http ?? defaultHttpClient;
  const limit = Math.max(1, Math.min(25, input.limit ?? 25));
  const evidence: { url: string; request: unknown; body: string; responseSha256: string; fetchedAt: string; status: number }[] = [];
  let requests = 0;
  let bytes = 0;
  const request = async (value: string): Promise<FetchedDocument> => {
    signal.throwIfAborted();
    if (++requests > 25 || bytes >= MAX_TOTAL_BYTES) throw new Error("Достигнут лимит изображений Google.");
    const url = validatePublicUrl(value, IMAGE_HOSTS);
    if (url.protocol !== "https:") throw new Error("Google image requires HTTPS.");
    const result = await http.request(url.toString(), { allowedHosts: IMAGE_HOSTS, acceptedMediaTypes: IMAGE_MEDIA,
      limits: { maxBytes: 2 * 1024 * 1024, maxRedirects: 0, timeoutMs: 20_000, minIntervalMs: 1200 }, signal });
    if (result.access.status !== "available" || !result.document || result.redirect) throw new Error(result.access.message);
    bytes += result.document.body.byteLength;
    return result.document;
  };
  try {
    const requestedDomain = input.domain ?? (input.externalIds?.domain === undefined ? undefined : String(input.externalIds.domain));
    const domains = [...new Set((requestedDomain ? [requestedDomain] : !input.query?.trim() && Array.isArray(context.settings?.targetDomains)
      ? z.array(z.string()).max(200).parse(context.settings.targetDomains) : []).map(domainName))].sort();
    if (domains.length) {
      const confirmed = new Set((context.confirmedDomains ?? []).map(domainName));
      if (domains.some(domain => !confirmed.has(domain))) return failedDiscovery(sourceAccess("needs_configuration", "Домен поиска не подтверждён независимым источником."), coverage);
    }
    const names = input.query?.trim() ? [input.query] : [input.target?.projectName, ...(input.target?.projectAliases ?? []),
      ...(input.target?.developerNames ?? []), ...(input.target?.companies ?? []).flatMap(company => company.names)];
    const queries = [...new Set(names.filter((value): value is string => !!value?.trim()).map(value => value
      .replace(/^(?:ЖК|жилой комплекс|тұрғын үй кешені)\s+/iu, "").trim()
      .replace(/^(?:"(.+)"|«(.+)»|“(.+)”)$/u, (match, straight: string | undefined, angle: string | undefined, curly: string | undefined) => straight ?? angle ?? curly ?? match).trim()))];
    if (!domains.length && !queries.length || queries.some(query => !query || query.length > 200 || /[\u0000-\u001f]/.test(query) || /^(?:AR|CR)\d+$/i.test(query))) return failedDiscovery(sourceAccess("needs_configuration", "Нужно обычное имя проекта/компании или автоматически подтверждённый домен, не ID объявления."), coverage);
    const scopeHash = sha256(JSON.stringify({ target: input.target ?? null, domains, queries, country: COUNTRY_ID }));
    let inventory: z.infer<typeof googleAdsInventorySchema> | undefined;
    if (input.cursor) {
      if (input.cursor.length > 4096 || !/^google-library-1\.[A-Za-z0-9_-]+$/.test(input.cursor))
        return failedDiscovery(sourceAccess("needs_configuration", "Нужен курсор google-library-1; старый google-native-2 несовместим."), coverage);
      const resumed = googleAdsInventorySchema.extend({ scopeHash: z.literal(scopeHash) }).parse(JSON.parse(
        inflateRawSync(Buffer.from(input.cursor.slice("google-library-1.".length), "base64url"), { maxOutputLength: 64 * 1024 }).toString("utf8")));
      if (resumed.pending.some(item => ![...domains, ...queries].includes(item.query))) throw new Error("Запрос курсора Google вне текущей цели.");
      inventory = resumed;
    }
    const collected = await collectGoogleAds([...domains, ...queries], limit, signal, inventory);
    const nextCursor = collected.pending.length ? `google-library-1.${deflateRawSync(Buffer.from(JSON.stringify({
      scopeHash, pending: collected.pending, inventoryLimited: collected.inventoryLimited }))).toString("base64url")}` : undefined;
    if (nextCursor && nextCursor.length > 4096) throw new Error("Остаток Google inventory не помещается в курсор 4096 байт.");
    evidence.push(...collected.evidence.map(proof => ({ ...proof, body: Buffer.from(proof.body, "base64").toString("utf8"),
      responseSha256: sha256(Buffer.from(proof.body, "base64")) })));
    const records: SourceRecord[] = [];
    const browserSettings = z.object({ ocr: z.boolean().optional(), ocrLanguages: z.string().optional(), ocrExecutablePath: z.string().optional() }).passthrough().parse(context.settings?.browser ?? {});
    for (const row of collected.rows) {
      const proof = row.document;
      const lookupDocument: FetchedDocument = { url: proof.url, requestedUrl: proof.url, body: Buffer.from(proof.body, "base64"),
        contentType: proof.contentType, fetchedAt: proof.fetchedAt, status: proof.status, headers: { "content-type": proof.contentType } };
      const creative = readGoogleCreative(lookupDocument, { advertiserId: row.advertiserId, id: row.id });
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
            const document = await request(imageUrl.toString());
            const ocr = await recognizeAdvertisementImage(document.body, { languages: browserSettings.ocrLanguages ?? "rus+kaz+eng", executablePath: browserSettings.ocrExecutablePath, signal });
            media.push({ url: imageUrl.toString(), responseSha256: sha256(document.body), contentType: document.contentType, ocr: !!ocr });
            if (ocr && !text.includes(ocr)) text.push(ocr);
          } catch (error) { signal.throwIfAborted(); limitations.push(`Нативное изображение/OCR не получены: ${error instanceof Error ? error.message : "ошибка креатива"}.`); }
        }
      }
      const creativeText = text.join("\n\n");
      if (creativeText.length > 200_000) throw new Error("Текст Google-креатива превысил предел извлечения.");
      const cardText = `${decodeText(lookupDocument.body)}${creativeText ? `\n\n${creativeText}` : ""}`;
      if (cardText.length > 200_000) throw new Error("Исходные поля Google-карточки превысили предел извлечения.");
      const advertisement: BrowserAdvertisement = { id: creative.id, advertiserId: creative.advertiserId, advertiserName: creative.advertiserName, url,
        text: cardText, ...(creativeText ? { creativeText } : {}), destinationUrls: [...destinations], lastShownAt: creative.lastShownAt,
        provenance: { sourceUrl: lookupDocument.url, locator: `json:1[id=${creative.id}]/native-creative${media.some(item => item.ocr) ? "/ocr:tesseract" : ""}`, quote: cardText } };
      records.push({ externalId: creative.id, url, title: `Google Ads Transparency — объявление ${creative.id}`, kind: "advertisement", document: lookupDocument,
        data: { advertisement, target: input.target, transport: "google-native-http", verifiedFilters: { country: "KZ", countryProof: "lookup:1.17[1=2398]" },
          googleNative: { lookupResponseSha256: creative.responseSha256, countryEntry: creative.countryEntry, nativeFormat: creative.nativeFormat, media, discovery: evidence,
            collector: "google-ads-transparency-mcp@0.3.0", query: row.query, detail: row.detail, inventoryLimited: collected.inventoryLimited },
          captureLimitations: [...limitations, ...(collected.inventoryLimited ? ["Достигнут предел инвентаря/запросов/кандидатов; непроверенный хвост не означает отсутствие рекламы."] : []),
            ...(!creativeText ? ["Текст самого креатива не получен; метаданные аккаунта не заменяют его."] : [])].join(" ") || null } });
    }
    const result = { access: sourceAccess("available", records.length ? "Прочитаны нативные Google-креативы; принадлежность ЖК проверяется по их собственному содержимому." :
      "Ограниченный поиск рекламодателей/сайтов не дал карточек; отсутствие рекламы, упоминающей проект, не установлено."), records, coverage, ...(nextCursor ? { nextCursor } : {}) };
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) throw new Error("Типизированный результат Google превысил 8 MiB; неполная выдача не подменяет результат.");
    return result;
  } catch (error) {
    return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Google OSS acquisition не выполнен."), coverage);
  }
}
