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
const googleDiscoveryEvidenceSchema = z.object({
  url: z.string().url(), request: z.string().nullable(), body: z.string().max(MAX_BYTES).optional(),
  bodyBase64: z.string().max(Math.ceil(MAX_BYTES / 3) * 4).optional(),
  responseSha256: z.string().regex(/^[a-f0-9]{64}$/), fetchedAt: z.string().max(100), status: z.literal(200),
  bodyRecordId: creativeId.optional(),
}).strict().superRefine((proof, issue) => {
  if (Number(proof.body !== undefined) + Number(proof.bodyBase64 !== undefined) + Number(proof.bodyRecordId !== undefined) !== 1)
    issue.addIssue({ code: "custom", message: "Google proof body must be inline or linked to one captured record" });
});
const googleDiscoveryArchiveSchema = z.object({ version: z.literal(1), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  evidence: z.array(googleDiscoveryEvidenceSchema).max(64) }).strict();
const googlePrivateStorageKey = z.string().regex(/^private\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
const googleDiscoveryReferenceSchema = z.object({ version: z.literal(1), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  key: googlePrivateStorageKey, digest: z.string().regex(/^[a-f0-9]{64}$/), count: z.number().int().min(0).max(64) }).strict();
const googleSavedRecordSchema = z.object({
  externalId: creativeId, url: z.string().url(), title: z.string().optional(), kind: z.literal("advertisement"),
  data: z.record(z.string(), z.unknown()),
  document: z.object({ url: z.string().url(), requestedUrl: z.string().url(), body: z.string().max(12 * 1024 * 1024),
    contentType: z.string().max(200), filename: z.string().optional(), fetchedAt: z.string().max(100), status: z.number().int(),
    headers: z.record(z.string(), z.string()), setCookieHeaders: z.array(z.string()).max(100).optional() }).passthrough(),
}).strict();
const googleTailStateSchema = z.object({ version: z.literal(2), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  records: z.array(googleSavedRecordSchema).min(1).max(25), pending: googleAdsInventorySchema.shape.pending, inventoryLimited: z.boolean() }).strict();
const googleTailCursorSchema = z.object({ scopeHash: z.string().regex(/^[a-f0-9]{64}$/), key: googlePrivateStorageKey }).strict();
type GooglePending = z.infer<typeof googleAdsInventorySchema>["pending"];
const GOOGLE_CURSOR_PREFIX = "google-library-1.";
const GOOGLE_TAIL_CURSOR_PREFIX = "google-library-2.";

function googleRecordJsonBytes(record: SourceRecord): number {
  const body = record.document?.body;
  if (!Buffer.isBuffer(body) || !record.document) return Buffer.byteLength(JSON.stringify(record));
  const withoutBody = Buffer.byteLength(JSON.stringify({ ...record, document: { ...record.document, body: "" } })) - 2;
  const bufferPrefixBytes = Buffer.byteLength('{"type":"Buffer","data":[');
  let bufferJsonBytes = bufferPrefixBytes + 2;
  let index = 0;
  for (const byte of body) bufferJsonBytes += String(byte).length + (index++ ? 1 : 0);
  return withoutBody + bufferJsonBytes;
}

function saveGoogleRecord(record: SourceRecord): z.infer<typeof googleSavedRecordSchema> {
  if (!record.document) throw new Error("Captured Google record has no source document.");
  const body = Buffer.isBuffer(record.document.body) ? record.document.body : Buffer.from(record.document.body);
  return googleSavedRecordSchema.parse({ ...record, document: { ...record.document, body: body.toString("base64") } });
}

function restoreGoogleRecord(record: z.infer<typeof googleSavedRecordSchema>): SourceRecord {
  return { ...record, document: { ...record.document, body: Buffer.from(record.document.body, "base64") } };
}

async function saveGoogleTailCursor(records: SourceRecord[], pending: GooglePending, inventoryLimited: boolean,
  scopeHash: string, context: ConnectorContext): Promise<string> {
  if (!context.saveDiscoveryContinuation || !context.loadDiscoveryContinuation) throw new Error("Google captured result tail requires the existing private continuation store.");
  const state = googleTailStateSchema.parse({ version: 2, scopeHash, records: records.map(saveGoogleRecord), pending, inventoryLimited });
  const key = googlePrivateStorageKey.parse(await context.saveDiscoveryContinuation(state));
  const cursor = `${GOOGLE_TAIL_CURSOR_PREFIX}${deflateRawSync(Buffer.from(JSON.stringify({ scopeHash, key }))).toString("base64url")}`;
  if (cursor.length > 4096) throw new Error("Google captured result tail cursor exceeds 4096 bytes.");
  return cursor;
}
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
export async function discoverGoogleAdvertisements(input: DiscoveryInput, context: ConnectorContext, collector: typeof collectGoogleAds = collectGoogleAds): Promise<DiscoveryResult> {
  const coverage = sourceCoverage("Прочитанные нативные Google карточки с независимо проверенной статистикой KZ; поиск по именам рекламодателей/сайтам, не полнотекстовый поиск рекламы.", [
    "Подсказка имени или домена не подтверждает рекламодателя и принадлежность конкретному ЖК.",
    "Инвентарь ограничен 100 уникальными креативами, десятью запросами и десятью рекламодателями; остаток инвентаря передаётся курсором, всё сверх захвата не считается проверенным.",
    "Пустые подсказки не доказывают отсутствие объявлений, упоминающих проект.",
  ]);
  if (!context.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешён."), coverage);
  const signal = context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
  const http = context.http ?? defaultHttpClient;
  const limit = Math.max(1, Math.min(25, input.limit ?? 25));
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
    let records: SourceRecord[] = [];
    let pending: GooglePending = [];
    let inventoryLimited = false;
    if (input.cursor?.startsWith(GOOGLE_TAIL_CURSOR_PREFIX)) {
      if (input.cursor.length > 4096 || !/^google-library-2\.[A-Za-z0-9_-]+$/.test(input.cursor) || !context.loadDiscoveryContinuation)
        throw new Error("Google captured result tail cursor is invalid or private continuation storage is unavailable.");
      const cursor = googleTailCursorSchema.parse(JSON.parse(inflateRawSync(Buffer.from(input.cursor.slice(GOOGLE_TAIL_CURSOR_PREFIX.length), "base64url"),
        { maxOutputLength: 64 * 1024 }).toString("utf8")));
      if (cursor.scopeHash !== scopeHash) throw new Error("Google captured result tail belongs to another target scope.");
      const tail = googleTailStateSchema.parse(await context.loadDiscoveryContinuation(cursor.key));
      if (tail.scopeHash !== scopeHash || tail.pending.some(item => ![...domains, ...queries].includes(item.query)))
        throw new Error("Google captured result tail does not match the current target scope.");
      records = tail.records.map(restoreGoogleRecord);
      pending = tail.pending;
      inventoryLimited = tail.inventoryLimited;
    } else {
      let inventory: z.infer<typeof googleAdsInventorySchema> | undefined;
      if (input.cursor) {
        if (input.cursor.length > 4096 || !/^google-library-1\.[A-Za-z0-9_-]+$/.test(input.cursor))
          throw new Error("Нужен курсор google-library-1/2; старый google-native-2 несовместим.");
        const resumed = googleAdsInventorySchema.extend({ scopeHash: z.literal(scopeHash) }).parse(JSON.parse(
          inflateRawSync(Buffer.from(input.cursor.slice(GOOGLE_CURSOR_PREFIX.length), "base64url"), { maxOutputLength: 64 * 1024 }).toString("utf8")));
        if (resumed.pending.some(item => ![...domains, ...queries].includes(item.query))) throw new Error("Запрос курсора Google вне текущей цели.");
        inventory = resumed;
      }
      const collected = await collector([...domains, ...queries], limit, signal, inventory);
      pending = collected.pending;
      inventoryLimited = collected.inventoryLimited;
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
        const advertisement: BrowserAdvertisement = { id: creative.id, advertiserId: creative.advertiserId, advertiserName: creative.advertiserName, url,
          text: creativeText, ...(creativeText ? { creativeText } : {}), destinationUrls: [...destinations], lastShownAt: creative.lastShownAt,
          provenance: { sourceUrl: lookupDocument.url, locator: `json:1[id=${creative.id}]/native-creative${media.some(item => item.ocr) ? "/ocr:tesseract" : ""}`,
            ...(creativeText ? { quote: creativeText } : {}) } };
        records.push({ externalId: creative.id, url, title: `Google Ads Transparency — объявление ${creative.id}`, kind: "advertisement", document: lookupDocument,
          data: { advertisement, target: input.target, transport: "google-native-http", verifiedFilters: { country: "KZ", countryProof: "lookup:1.17[1=2398]" },
            googleNative: { scopeHash, lookupResponseSha256: creative.responseSha256, countryEntry: creative.countryEntry, nativeFormat: creative.nativeFormat, media,
              collector: "google-ads-transparency-mcp@0.3.0", query: row.query, inventoryLimited },
            captureLimitations: [...limitations, ...(inventoryLimited ? ["Достигнут предел инвентаря/запросов/кандидатов; непроверенный хвост не означает отсутствие рекламы."] : []),
              ...(!creativeText ? ["Текст самого креатива не получен; метаданные аккаунта не заменяют его."] : [])].join(" ") || null } });
      }
      if (records.length) {
        const lookupByHash = new Map<string, string>();
        for (const row of collected.rows) {
          const bodyHash = sha256(Buffer.from(row.document.body, "base64"));
          lookupByHash.set(`${row.document.url}\0${bodyHash}`, row.id);
        }
        const discoveryEvidence = collected.evidence.map(proof => {
          const response = Buffer.from(proof.body, "base64");
          const responseSha256 = sha256(response);
          const url = validatePublicUrl(proof.url, SOURCE_HOSTS);
          const bodyRecordId = url.origin === ORIGIN && url.pathname === LOOKUP_PATH ? lookupByHash.get(`${proof.url}\0${responseSha256}`) : undefined;
          if (url.origin === ORIGIN && url.pathname === LOOKUP_PATH && !bodyRecordId)
            throw new Error("Google Lookup proof is not linked to a captured creative document.");
          return googleDiscoveryEvidenceSchema.parse({ url: proof.url, request: proof.request,
            ...(bodyRecordId ? { bodyRecordId } : { bodyBase64: response.toString("base64") }), responseSha256, fetchedAt: proof.fetchedAt, status: proof.status });
        });
        if (!context.saveDiscoveryContinuation || !context.loadDiscoveryContinuation)
          throw new Error("Google discovery evidence archive requires the existing private continuation store.");
        const archive = googleDiscoveryArchiveSchema.parse({ version: 1, scopeHash, evidence: discoveryEvidence });
        const key = googlePrivateStorageKey.parse(await context.saveDiscoveryContinuation(archive));
        const reference = googleDiscoveryReferenceSchema.parse({ version: 1, scopeHash, key, digest: sha256(JSON.stringify(archive)), count: discoveryEvidence.length });
        for (const record of records) {
          const recordData = record.data!;
          const nativeData = recordData.googleNative as Record<string, unknown>;
          record.data = { ...recordData, googleNative: { ...nativeData, discovery: reference } };
        }
      }
    }
    const resultAccess = sourceAccess("available", records.length ? "Прочитаны нативные Google-креативы; принадлежность ЖК проверяется по их собственному содержимому." :
      "Ограниченный поиск рекламодателей/сайтов не дал карточек; отсутствие рекламы, упоминающей проект, не установлено.");
    const baseResult = { access: resultAccess, records: [] as SourceRecord[], coverage };
    const bytesWithoutCursor = Buffer.byteLength(JSON.stringify(baseResult));
    const bytesWithCursor = Buffer.byteLength(JSON.stringify({ ...baseResult, nextCursor: "x".repeat(4096) }));
    const recordBytes = records.map(googleRecordJsonBytes);
    let pageCount = 0;
    let pageRecordBytes = 0;
    for (let index = 0; index < records.length && pageCount < limit; index += 1) {
      const hasMore = index + 1 < records.length || pending.length > 0;
      const candidateBytes = (hasMore ? bytesWithCursor : bytesWithoutCursor) + pageRecordBytes + (pageCount ? 1 : 0) + recordBytes[index]!;
      if (candidateBytes > MAX_BYTES) {
        if (!pageCount) throw new Error("A captured Google creative exceeds the 8 MiB result limit; no creative was silently discarded.");
        break;
      }
      pageRecordBytes += (pageCount ? 1 : 0) + recordBytes[index]!;
      pageCount += 1;
    }
    let nextCursor: string | undefined;
    if (pageCount < records.length) nextCursor = await saveGoogleTailCursor(records.slice(pageCount), pending, inventoryLimited, scopeHash, context);
    else if (pending.length) {
      nextCursor = `${GOOGLE_CURSOR_PREFIX}${deflateRawSync(Buffer.from(JSON.stringify({ scopeHash, pending, inventoryLimited }))).toString("base64url")}`;
      if (nextCursor.length > 4096) throw new Error("Остаток Google inventory не помещается в курсор 4096 байт.");
    }
    const result = { access: resultAccess, records: records.slice(0, pageCount), coverage, ...(nextCursor ? { nextCursor } : {}) };
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) throw new Error("Типизированный результат Google превысил 8 MiB; неполная выдача не подменяет результат.");
    return result;
  } catch (error) {
    return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Google OSS acquisition не выполнен."), coverage);
  }
}
