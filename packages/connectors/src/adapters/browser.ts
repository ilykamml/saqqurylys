import { z } from "zod";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { contentHashes, sha256 } from "../hash.js";
import { extractStructuredFacts, parseSourceDate } from "../facts.js";
import { validatePublicUrl } from "../http.js";
import { decodeText } from "../extraction.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { publicFactualProjection } from "./page.js";
import { extractAdvertisementImageCandidates } from "../image-candidates.js";
import { findDirectPaymentOffer } from "../../../analysis-contracts/src/offer-factors.js";
import type { BrowserAdvertisement, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, NormalizedSourceRecord, SourceAdapter, SourceDate, SourceRecord } from "../types.js";
import { advertisementCreativeImageIdentity } from "../advertising-image-identity.js";
import { discoverGoogleAdvertisements, readGoogleCreative } from "../google-ads.js";
import type { GoogleCreative } from "../google-ads.js";
import { createMetaAdsAdapter } from "../meta-ads.js";
import type { GoogleAdsCollector } from "../google-ads-library.js";
import type { MetaAdsCollector } from "../meta-ads.js";

const advertisementSchema: z.ZodType<BrowserAdvertisement> = z.object({
  id: z.string().min(1).max(200), url: z.string().url(), text: z.string().max(200_000), creativeText: z.string().max(200_000).optional(),
  advertiserId: z.string().max(200), advertiserName: z.string().max(500).optional(), destinationUrls: z.array(z.string().url()).max(100),
  firstShownAt: z.string().optional(), lastShownAt: z.string().optional(),
  provenance: z.object({ sourceUrl: z.string().url(), locator: z.string().max(2_048), quote: z.string().max(200_000).optional(),
    page: z.number().int().positive().optional(), bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional() }),
});
const kzFiltersSchema = z.object({ country: z.literal("KZ") });
const advertiserSearchSchema = z.object({ query: z.string().min(1).max(200), candidateCount: z.number().int().min(0).max(10),
  selectedAdvertiserId: z.string().regex(/^AR\d{1,30}$/).optional() });
const googleDiscoveryEvidenceSchema = z.object({
  url: z.string().url(), request: z.string().nullable(), body: z.string().max(8 * 1024 * 1024).optional(),
  bodyBase64: z.string().max(Math.ceil((8 * 1024 * 1024) / 3) * 4).optional(),
  responseSha256: z.string().regex(/^[a-f0-9]{64}$/), fetchedAt: z.string().max(100), status: z.literal(200),
  bodyRecordId: z.string().regex(/^CR\d{1,30}$/).optional(),
}).strict().superRefine((proof, issue) => {
  if (Number(proof.body !== undefined) + Number(proof.bodyBase64 !== undefined) + Number(proof.bodyRecordId !== undefined) !== 1)
    issue.addIssue({ code: "custom", message: "Google proof body must be inline or linked to one captured record" });
});
const googleDiscoveryArchiveSchema = z.object({ version: z.literal(1), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  evidence: z.array(googleDiscoveryEvidenceSchema).max(64) }).strict();
const googlePrivateStorageKey = z.string().regex(/^private\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
const googleDiscoveryReferenceSchema = z.object({ version: z.literal(1), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  key: googlePrivateStorageKey, digest: z.string().regex(/^[a-f0-9]{64}$/), count: z.number().int().min(0).max(64) }).strict();
const googleNativeProofSchema = z.object({ scopeHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), lookupResponseSha256: z.string().regex(/^[a-f0-9]{64}$/),
  discovery: z.union([z.array(googleDiscoveryEvidenceSchema).max(64), googleDiscoveryReferenceSchema]).optional() }).passthrough();
const metaContinuationSchema = z.object({ version: z.literal("meta-native-1"), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  captureRawHash: z.string().regex(/^[a-f0-9]{64}$/), seen: z.array(z.string().regex(/^\d{1,30}$/)).max(100) }).strict();
const MONTH_ABBREVIATIONS: Record<string, string> = { янв: "января", февр: "февраля", мар: "марта", апр: "апреля", июн: "июня", июл: "июля", авг: "августа", сен: "сентября", сент: "сентября", окт: "октября", нояб: "ноября", дек: "декабря" };
const ENGLISH_AD_MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

function parseAdvertisingDate(value: string) {
  const normalized = value.replace(/\s/gu, " ").replace(/(^|\s)([а-яё]+)\.?(?=\s+\d{4})/giu,
    (match: string, prefix: string, month: string) => MONTH_ABBREVIATIONS[month.toLowerCase()] ? `${prefix}${MONTH_ABBREVIATIONS[month.toLowerCase()]}` : match)
    .replace(/^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.? (\d{1,2}),? (\d{4})$/i,
      (_match: string, month: string, day: string, year: string) => `${year}-${ENGLISH_AD_MONTHS[month.slice(0, 3).toLowerCase()]}-${day.padStart(2, "0")}`);
  return parseSourceDate(normalized);
}

const META_API_REFERENCE = "https://developers.facebook.com/docs/graph-api/reference/ads_archive/";
const META_API_SIGNUP = "https://www.facebook.com/ads/library/api/";
const META_API_LIMITATION = "Meta Ads Library API не возвращает обычную рекламу, показанную только вне ЕС: для KZ доступны политические/общественные объявления и коммерческие объявления, также достигшие ЕС. Пустой ответ API не означает отсутствие коммерческой рекламы в Казахстане.";
const metaArchiveAdSchema = z.object({
  id: z.string().regex(/^\d{1,200}$/), page_id: z.string().regex(/^\d{1,200}$/), page_name: z.string().max(500).optional(),
  ad_creative_bodies: z.array(z.string().max(200_000)).max(100).optional(),
  ad_creative_link_titles: z.array(z.string().max(10_000)).max(100).optional(),
  ad_creative_link_descriptions: z.array(z.string().max(20_000)).max(100).optional(),
  ad_creative_link_captions: z.array(z.string().max(10_000)).max(100).optional(),
  ad_creation_time: z.string().max(100).optional(), ad_delivery_start_time: z.string().max(100).optional(), ad_delivery_stop_time: z.string().max(100).optional(),
});
const metaArchiveResponseSchema = z.object({ data: z.array(metaArchiveAdSchema).max(100),
  paging: z.object({ cursors: z.object({ after: z.string().max(1_024).optional() }).optional(), next: z.string().max(16_384).optional() }).optional() });

async function discoverMetaApi(input: DiscoveryInput, context: ConnectorContext): Promise<DiscoveryResult> {
  const coverage = sourceCoverage("Только результаты официального Ads Library API с ad_reached_countries=[KZ] в пределах доступной API категории и выбранного поиска.", [META_API_LIMITATION, "Page ID и поисковое совпадение не подтверждают связь объявления с компанией или проектом."]);
  if (!context.credentials?.bearerToken) return failedDiscovery(sourceAccess("needs_authentication", "Не настроен разрешенный служебный токен Meta Ads Library API.",
    { action: `Пройти Ads Library API onboarding ${META_API_SIGNUP}; зарегистрировать разработчика https://developers.facebook.com/docs/development/register и приложение https://developers.facebook.com/docs/development/create-an-app, получить токен с доступом к ads_archive. Передать через credentialsEnv.bearerToken; личные cookie не используются. ${META_API_LIMITATION}` }), coverage);
  try {
    const selectedAdvertiser = input.advertiserId ?? (input.externalIds?.advertiserId !== undefined ? String(input.externalIds.advertiserId) : undefined);
    const query = input.query?.trim();
    if (input.url || input.domain) return failedDiscovery(sourceAccess("needs_configuration", "Meta API принимает query или advertiserId, а не браузерный URL/domain."), coverage);
    if (selectedAdvertiser && !/^\d{1,200}$/.test(selectedAdvertiser)) throw new Error("Meta API требует числовой Facebook Page ID.");
    if (query && (query.length > 100 || /[\u0000-\u001f]/.test(query))) throw new Error("Meta API принимает поисковую строку длиной до 100 символов.");
    if (!selectedAdvertiser && !query) return failedDiscovery(sourceAccess("needs_configuration", "Для Meta API нужен конкретный query или advertiserId; глобальный обход не выполняется."), coverage);
    const adType = context.settings?.adType ?? "ALL";
    if (!["ALL", "HOUSING_ADS", "POLITICAL_AND_ISSUE_ADS", "EMPLOYMENT_ADS", "FINANCIAL_PRODUCTS_AND_SERVICES_ADS"].includes(String(adType))) throw new Error("Неизвестный adType Meta API.");
    const version = context.settings?.apiVersion ?? "v26.0";
    if (typeof version !== "string" || !/^v\d{1,2}\.0$/.test(version)) throw new Error("Нужна явная версия Graph API вида v26.0.");
    const scope = sha256(JSON.stringify({ selectedAdvertiser, query, adType, version }));
    let after: string | undefined;
    if (input.cursor) {
      if (input.cursor.length > 2_048) throw new Error("Курсор Meta API превышает лимит.");
      const cursor = z.object({ scope: z.string(), after: z.string().min(1).max(1_024) }).parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
      if (cursor.scope !== scope) throw new Error("Курсор Meta API относится к другому поиску.");
      after = cursor.after;
    }
    const url = new URL(`https://graph.facebook.com/${version}/ads_archive`);
    url.search = new URLSearchParams({ ad_reached_countries: JSON.stringify(["KZ"]), ad_type: String(adType), ad_active_status: "ALL",
      fields: "id,page_id,page_name,ad_creative_bodies,ad_creative_link_titles,ad_creative_link_descriptions,ad_creative_link_captions,ad_creation_time,ad_delivery_start_time,ad_delivery_stop_time",
      limit: String(Math.max(1, Math.min(100, input.limit ?? 25))), ...(query ? { search_terms: query, search_type: "KEYWORD_UNORDERED" } : {}),
      ...(selectedAdvertiser ? { search_page_ids: JSON.stringify([selectedAdvertiser]) } : {}), ...(after ? { after } : {}) }).toString();
    const response = await (context.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["graph.facebook.com"], acceptedMediaTypes: ["application/json"],
      authentication: { origin: url.origin, headers: { authorization: `Bearer ${context.credentials.bearerToken}` } },
      limits: { maxBytes: 8 * 1024 * 1024, maxUrlLength: 4_096 }, signal: context.signal });
    if (response.access.status !== "available" || !response.document) return failedDiscovery({ ...response.access, action: response.access.action ?? `Проверить доступ токена по ${META_API_SIGNUP}. ${META_API_LIMITATION}` }, coverage);
    const parsed: unknown = JSON.parse(decodeText(response.document.body));
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const error = z.object({ error: z.object({ code: z.number().optional() }) }).parse(parsed).error;
      return failedDiscovery(sourceAccess(error.code === 190 ? "needs_authentication" : error.code === 613 || error.code === 4 ? "rate_limited" : error.code === 10 || error.code === 200 ? "permission_required" : "error",
        `Meta Ads Library API отклонил запрос (код ${error.code ?? "не указан"}).`, { action: `Проверить разрешение ads_archive и токен через ${META_API_SIGNUP}; ${META_API_REFERENCE}` }), coverage);
    }
    const payload = metaArchiveResponseSchema.parse(parsed);
    if (selectedAdvertiser && payload.data.some((ad) => ad.page_id !== selectedAdvertiser)) throw new Error("Meta API вернул другой Page ID.");
    // Never retain paging.next or ad_snapshot_url: Meta may embed an access token there.
    const sanitizedDocument: FetchedDocument = { ...response.document, url: url.toString(), requestedUrl: url.toString(),
      body: new TextEncoder().encode(JSON.stringify({ data: payload.data, paging: { hasNext: Boolean(payload.paging?.next) } })), headers: {} };
    const records = payload.data.map((ad): SourceRecord => {
      const text = [ad.ad_creative_bodies, ad.ad_creative_link_titles, ad.ad_creative_link_descriptions, ad.ad_creative_link_captions].flatMap((values) => values ?? []).join("\n\n");
      const destinationUrls = [...new Set((ad.ad_creative_link_captions ?? []).flatMap((caption) => {
        try { return [validatePublicUrl(caption.trim()).toString()]; } catch { return []; }
      }))];
      const advertisement: BrowserAdvertisement = { id: ad.id, url: `https://www.facebook.com/ads/library/?id=${ad.id}`, text, ...(text ? { creativeText: text } : {}),
        advertiserId: ad.page_id, ...(ad.page_name ? { advertiserName: ad.page_name } : {}), destinationUrls,
        provenance: { sourceUrl: url.toString(), locator: `json:data[id=${ad.id}]`, quote: text } };
      return { externalId: ad.id, url: advertisement.url, title: ad.ad_creative_link_titles?.[0] ?? (text.slice(0, 120) || ad.id), kind: "advertisement",
        data: { advertisement, apiAd: ad, target: input.target, transport: "meta-library-api", verifiedFilters: { country: "KZ", apiEligibility: "EU-reached-or-political" } }, document: sanitizedDocument };
    });
    const cursor = payload.paging?.next ? payload.paging.cursors?.after : undefined;
    if (payload.paging?.next && !cursor) throw new Error("Meta API сообщил продолжение, но не предоставил безопасный курсор after.");
    return { access: sourceAccess("available", records.length ? "Прочитаны доступные API карточки; охват KZ коммерческой рекламы ограничен правилами Meta." : "API вернул пустую доступную категорию; отсутствие коммерческой рекламы KZ не установлено.",
      { checkedAt: sanitizedDocument.fetchedAt }), records, coverage, ...(cursor ? { nextCursor: Buffer.from(JSON.stringify({ scope, after: cursor })).toString("base64url") } : {}) };
  } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка Ads Library API."), coverage); }
}

export function createAdvertisingAdapter(id: "meta-ads" | "google-ads", options: { googleAdsCollector?: GoogleAdsCollector; metaAdsCollector?: MetaAdsCollector } = {}): SourceAdapter {
  const meta = id === "meta-ads";
  const hosts = meta ? ["www.facebook.com", "facebook.com"] : ["adstransparency.google.com"];
  let googleDiscoveryArchiveCache: { key: string; digest: string; archive: Promise<z.infer<typeof googleDiscoveryArchiveSchema>> } | undefined;
  const accessInstructions = meta ? `Публичная библиотека не предоставила доступ: обход 403, CAPTCHA и входа не выполняется. Для официального API пройти ${META_API_SIGNUP}; ${META_API_LIMITATION} Документация: ${META_API_REFERENCE}` :
    "Публичная KZ-выдача не прочитана. Официальный API Google доступен для объявлений EEA; доступ к данным вне EEA Google может предоставить регуляторам/саморегулируемым организациям, но обычная регистрация Google Ads не дает API чужой KZ-рекламы: https://support.google.com/adspolicy/answer/13733850?hl=en . Нужен разрешенный доступ к конкретной публичной выдаче/креативу либо отдельный договорный доступ Google; обход проверки и личные cookie не используются.";
  const coverage = sourceCoverage("Только реально прочитанные рекламные карточки выбранного поиска при проверенном фильтре Казахстана. Принадлежность рекламодателя подтверждается отдельно.", [
    "Полный автоматический доступ к рекламному архиву Казахстана не подтвержден.", "Совпадение общего поискового слова не подтверждает принадлежность объявления проекту.",
    "Отсутствие объявления в выдаче не доказывает отсутствие рекламы.", "Визуальный креатив без доступного текста требует отдельного разрешенного разбора.",
  ]);
  const countryUrl = (value: string): URL => {
    const url = validatePublicUrl(value, hosts);
    const country = meta ? "country" : "region";
    if ((meta && url.pathname !== "/ads/library/") || url.searchParams.getAll(country).length !== 1 || url.searchParams.get(country) !== "KZ") {
      throw new Error(meta ? "Meta URL должен задавать библиотеку рекламы и country=KZ." : "Google URL должен задавать region=KZ.");
    }
    return url;
  };
  const advertiserDomain = (value: string): string => {
    const url = validatePublicUrl(`https://${value}`);
    if (url.pathname !== "/" || url.search || url.hash) throw new Error("Нужен только домен рекламодателя.");
    return url.hostname.toLowerCase().replace(/\.$/, "");
  };
  const readAdvertisement = (value: unknown): BrowserAdvertisement => {
    const advertisement = advertisementSchema.parse(value);
    const url = validatePublicUrl(advertisement.url, hosts);
    validatePublicUrl(advertisement.provenance.sourceUrl, meta ? [...hosts, "graph.facebook.com"] : hosts, 4_096);
    for (const destination of advertisement.destinationUrls) validatePublicUrl(destination);
    if (advertisement.creativeText && !advertisement.text.includes(advertisement.creativeText)) throw new Error("Текст креатива отсутствует в прочитанном содержимом карточки.");
    const google = url.pathname.match(/^\/advertiser\/([^/]+)\/creative\/([^/]+)\/?$/);
    if (meta ? url.pathname !== "/ads/library/" || url.searchParams.get("id") !== advertisement.id :
      google?.[2] !== advertisement.id || google?.[1] !== advertisement.advertiserId) throw new Error("ID рекламы или рекламодателя не совпадает с URL карточки.");
    return advertisement;
  };
  const readGoogleSnapshot = (record: SourceRecord, document: FetchedDocument, advertisement: BrowserAdvertisement) => {
    if (meta) throw new Error("Google native capture is not a Meta source");
    const creative = readGoogleCreative(document, { advertiserId: advertisement.advertiserId, id: advertisement.id });
    if (googleNativeProofSchema.parse(record.data?.googleNative).lookupResponseSha256 !== creative.responseSha256 ||
      advertisement.provenance.sourceUrl !== document.url) throw new Error("Google native response hash or provenance does not match its original");
    return creative;
  };
  const loadGoogleDiscoveryArchive = async (reference: z.infer<typeof googleDiscoveryReferenceSchema>, context: ConnectorContext) => {
    const cached = googleDiscoveryArchiveCache;
    if (cached?.key === reference.key && cached.digest === reference.digest) return cached.archive;
    const archive = (async () => {
      const parsed = googleDiscoveryArchiveSchema.parse(await context.loadDiscoveryContinuation!(reference.key));
      if (sha256(JSON.stringify(parsed)) !== reference.digest)
        throw new Error("Google discovery evidence archive reference failed digest validation.");
      return parsed;
    })();
    const entry = { key: reference.key, digest: reference.digest, archive };
    googleDiscoveryArchiveCache = entry;
    try { return await archive; } catch (error) {
      if (googleDiscoveryArchiveCache === entry) googleDiscoveryArchiveCache = undefined;
      throw error;
    }
  };
  const validateGoogleDiscovery = async (record: SourceRecord, document: FetchedDocument, advertisement: BrowserAdvertisement,
    creative: GoogleCreative, context?: ConnectorContext) => {
    const native = googleNativeProofSchema.parse(record.data?.googleNative);
    const discovery = native.discovery;
    if (!discovery) return;
    let evidence: z.infer<typeof googleDiscoveryEvidenceSchema>[];
    if (Array.isArray(discovery)) evidence = discovery;
    else {
      if (!context?.loadDiscoveryContinuation) throw new Error("Google discovery evidence archive is unavailable.");
      const reference = googleDiscoveryReferenceSchema.parse(discovery);
      if (native.scopeHash !== reference.scopeHash) throw new Error("Google discovery archive scope does not match this captured creative.");
      const archive = await loadGoogleDiscoveryArchive(reference, context);
      if (archive.scopeHash !== reference.scopeHash || archive.evidence.length !== reference.count)
        throw new Error("Google discovery evidence archive reference failed scope or count validation.");
      evidence = archive.evidence;
    }
    let matchingLookup = false;
    for (const proof of evidence) {
      const proofUrl = validatePublicUrl(proof.url, hosts);
      const body = proof.bodyBase64 !== undefined ? Buffer.from(proof.bodyBase64, "base64") :
        proof.body !== undefined ? Buffer.from(proof.body, "utf8") : undefined;
      if (proof.bodyBase64 !== undefined && (!body || body.toString("base64") !== proof.bodyBase64))
        throw new Error("Google discovery response body is not canonical base64.");
      if (body && sha256(body) !== proof.responseSha256)
        throw new Error("Google discovery response body does not match its captured hash.");
      if (proof.bodyRecordId !== undefined && (proof.body !== undefined || proof.bodyBase64 !== undefined ||
        proofUrl.origin !== "https://adstransparency.google.com" || proofUrl.pathname !== "/anji/_/rpc/LookupService/GetCreativeById"))
        throw new Error("Google lookup proof is not linked to a native lookup record.");
      if (proof.url === document.url && proof.responseSha256 === creative.responseSha256 &&
        (proof.bodyRecordId === undefined || proof.bodyRecordId === advertisement.id)) matchingLookup = true;
    }
    if (!matchingLookup) throw new Error("Google discovery archive does not contain this creative's original lookup proof.");
    if (advertisement.provenance.quote && !advertisement.text.includes(advertisement.provenance.quote))
      throw new Error("Google creative provenance quote is not present in the visible advertisement text.");
  };
  const adapter: SourceAdapter = {
    id, name: meta ? "Meta, разрешенный браузерный сбор" : "Google, нативный публичный коннектор",
    capabilities: adapterCapabilities({ transports: ["browser", "http", "json", "import"], discovery: true, access: meta ? "configured_browser" : "public", coverage: coverage.description,
      rights: { status: "permission_required", note: "Настроить применимое разрешение; Meta требует отдельного служебного браузера. Права на креативы проверяются отдельно." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешен в настройках источника."), coverage);
      if (context.settings?.transport === "meta-library-api") return meta ? discoverMetaApi(input, context) :
        failedDiscovery(sourceAccess("unsupported", "Meta Ads Library API неприменим к Google; используйте нативный Google HTTP-коннектор.", { action: accessInstructions }), coverage);
      if (!meta && !context.http && !context.browser?.withGoogleAdsHttp && !input.url && !input.domain && !input.advertiserId && !input.query?.trim() &&
        input.externalIds?.domain === undefined && input.externalIds?.advertiserId === undefined &&
        Array.isArray(context.settings?.targetDomains) && context.settings.targetDomains.length) {
        try {
          const domains = [...new Set(z.array(z.string()).max(200).parse(context.settings.targetDomains).map(advertiserDomain))].sort();
          const scope = sha256(JSON.stringify({ projectId: input.target?.projectId ?? null, companyId: input.target?.companyId ?? null }));
          const domainSet = sha256(JSON.stringify(domains));
          let index = 0;
          if (input.cursor) {
            if (input.cursor.length > 512) throw new Error("Курсор сайтов превышает лимит.");
            const cursor = z.object({ scope: z.string().length(64), domainSet: z.string().length(64), index: z.number().int().min(0).max(199) })
              .strict().parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
            if (cursor.scope !== scope) throw new Error("Курсор сайтов относится к другому ЖК или компании.");
            if (cursor.domainSet === domainSet) index = cursor.index;
          }
          if (index >= domains.length) throw new Error("Курсор сайтов выходит за пределы подтверждённого списка.");
          const result = await this.discover({ ...input, domain: domains[index], cursor: undefined }, context);
          return { ...result, ...(result.access.status === "available" && index + 1 < domains.length ?
            { nextCursor: Buffer.from(JSON.stringify({ scope, domainSet, index: index + 1 })).toString("base64url") } : {}) };
        } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка подтверждённых сайтов."), coverage); }
      }
      let url: URL;
      let advertiserQuery: string | undefined;
      try {
        const selectedAdvertiser = input.advertiserId ?? (input.externalIds?.advertiserId !== undefined ? String(input.externalIds.advertiserId) : undefined);
        const domain = input.domain ?? (input.externalIds?.domain !== undefined ? String(input.externalIds.domain) : undefined);
        if (selectedAdvertiser && !context.confirmedAdvertiserIds?.includes(selectedAdvertiser)) {
          return failedDiscovery(sourceAccess("needs_configuration", "Выбранный ID рекламодателя отсутствует в confirmedAdvertiserIds."), coverage);
        }
        if (input.url) url = countryUrl(input.url);
        else if (selectedAdvertiser) {
          if (!/^[A-Za-z0-9_-]{1,200}$/.test(selectedAdvertiser)) throw new Error("Недопустимый ID рекламодателя.");
          url = new URL(meta ? "https://www.facebook.com/ads/library/" : `https://adstransparency.google.com/advertiser/${selectedAdvertiser}`);
          url.search = meta ? new URLSearchParams({ active_status: "active", ad_type: "all", country: "KZ", view_all_page_id: selectedAdvertiser }).toString() : new URLSearchParams({ region: "KZ" }).toString();
        } else if (meta && input.query?.trim()) {
          url = new URL("https://www.facebook.com/ads/library/");
          url.search = new URLSearchParams({ active_status: "active", ad_type: "all", country: "KZ", q: input.query.trim(), search_type: "keyword_unordered" }).toString();
        } else if (!meta && (domain || !input.query?.trim() && context.confirmedDomains?.length === 1)) {
          url = new URL("https://adstransparency.google.com/");
          url.search = new URLSearchParams({ region: "KZ", domain: advertiserDomain(domain ?? context.confirmedDomains![0]!) }).toString();
        } else if (!meta && (input.query?.trim() || input.target?.developerNames?.[0]?.trim() || input.target?.projectName?.trim())) {
          advertiserQuery = (input.query ?? input.target?.projectName ?? input.target?.developerNames?.[0])!.trim();
          if (!advertiserQuery || advertiserQuery.length > 200 || /[\u0000-\u001f]/.test(advertiserQuery)) throw new Error("Нужно имя рекламодателя длиной до 200 символов.");
          url = new URL("https://adstransparency.google.com/?region=KZ");
        } else return failedDiscovery(sourceAccess("needs_configuration", meta ? "Укажите поисковую фразу, подтвержденный ID рекламодателя или проверенный URL Meta." : "Укажите название, подтвержденный домен, ID рекламодателя или URL Google."), coverage);
        countryUrl(url.toString());
        const urlAdvertiser = meta ? url.searchParams.get("view_all_page_id") : url.pathname.match(/^\/advertiser\/([^/]+)(?:\/|$)/)?.[1];
        const urlDomain = !meta ? url.searchParams.get("domain") : null;
        if (urlAdvertiser && !context.confirmedAdvertiserIds?.includes(urlAdvertiser)) return failedDiscovery(sourceAccess("needs_configuration", "ID в URL не подтвержден в confirmedAdvertiserIds."), coverage);
        if (urlDomain && !context.confirmedDomains?.some((confirmed) => advertiserDomain(confirmed) === advertiserDomain(urlDomain))) {
          return failedDiscovery(sourceAccess("needs_configuration", "Домен поиска не подтвержден в confirmedDomains."), coverage);
        }
        // A native creative URL refresh is not a keyword search; inherited target keywords do not add a missing q filter.
        if ((selectedAdvertiser && urlAdvertiser !== selectedAdvertiser) || (domain && advertiserDomain(urlDomain ?? "") !== advertiserDomain(domain)) || (meta && input.query !== undefined && (!url.searchParams.has("id") || url.searchParams.has("q")) && url.searchParams.get("q") !== input.query.trim())) throw new Error("URL не совпадает с выбранным поиском, рекламодателем или доменом.");
        if (meta ? !urlAdvertiser && !url.searchParams.get("q")?.trim() && !url.searchParams.get("id") : !urlAdvertiser && !urlDomain && !advertiserQuery) {
          return failedDiscovery(sourceAccess("needs_configuration", "Нужен конкретный поиск, домен или рекламодатель, а не общая страница библиотеки."), coverage);
        }
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимый рекламный URL."), coverage); }
      if (!meta && url.pathname === "/") {
        return discoverGoogleAdvertisements({ ...input, domain: url.searchParams.get("domain") ?? undefined }, context, options.googleAdsCollector);
      }
      if (!context.browser) return failedDiscovery(sourceAccess("needs_configuration", "Не настроен отдельный разрешенный браузер.", { action: `Установить отдельный Chromium и подключить createPlaywrightBrowserBridge; для диагностической команды задать CONNECTOR_BROWSER=true. ${accessInstructions}` }), coverage);
      if (context.browser.securityPolicy !== "public-network-only") return failedDiscovery(sourceAccess("error", "Браузерный мост не объявляет ограничение публичной сети."), coverage);
      try {
        const continuationScope = sha256(JSON.stringify({ sourceId: id, target: input.target ?? null, country: "KZ", url: url.toString() }));
        let seen = new Set<string>();
        if (meta && input.cursor) {
          if (input.cursor.length > 4096) throw new Error("Курсор Meta превышает ограничение.");
          const cursor = metaContinuationSchema.parse(JSON.parse(input.cursor));
          if (cursor.scopeHash === continuationScope) seen = new Set(cursor.seen);
        }
        const capture = await context.browser.capture({ url: url.toString(), purpose: "advertisement", maxBytes: 8 * 1024 * 1024, timeoutMs: 45_000, signal: context.signal,
          ...(advertiserQuery ? { advertiserQuery } : {}) });
        if (capture.access.status !== "available") return failedDiscovery({ ...capture.access,
          message: `${meta ? "Meta Ads Library" : "Google Ads Transparency"}: ${capture.access.message} Автоматическая выдача KZ не прочитана; количество и принадлежность объявлений не установлены.`,
          action: capture.access.action ?? accessInstructions }, coverage);
        const finalUrl = countryUrl(capture.finalUrl);
        const advertiserSearch = advertiserQuery ? advertiserSearchSchema.parse(capture.advertiserSearch) : undefined;
        if (advertiserSearch && (advertiserSearch.query !== advertiserQuery ||
          (advertiserSearch.selectedAdvertiserId ? finalUrl.pathname !== `/advertiser/${advertiserSearch.selectedAdvertiserId}` && finalUrl.pathname !== `/advertiser/${advertiserSearch.selectedAdvertiserId}/` :
            advertiserSearch.candidateCount !== 0 || finalUrl.pathname !== "/" || !capture.emptyResultsVerified) ||
          advertiserSearch.candidateCount === 0 && !!advertiserSearch.selectedAdvertiserId)) throw new Error("Источник не подтвердил выбранный поиск рекламодателя.");
        for (const key of meta ? ["q", "view_all_page_id", "id"] : ["domain"]) {
          if (url.searchParams.has(key) && finalUrl.searchParams.get(key) !== url.searchParams.get(key)) throw new Error("Источник изменил выбранный поиск; выдача не подтверждена.");
        }
        if (!meta && url.pathname !== "/" && finalUrl.pathname !== url.pathname) throw new Error("Источник изменил выбранного рекламодателя.");
        if (Buffer.byteLength(capture.html) > 8 * 1024 * 1024) return failedDiscovery(sourceAccess("error", "Браузерный снимок превышает лимит."), coverage);
        if (capture.verifiedFilters.country !== "KZ") return failedDiscovery(sourceAccess("needs_user_action", "Браузер не подтвердил фактически выбранный фильтр Казахстана.", { action: accessInstructions }), coverage);
        if (!capture.records?.length && !capture.emptyResultsVerified) return failedDiscovery(sourceAccess("needs_user_action", "Страница открыта, но ни карточки, ни явное сообщение об отсутствии результатов не распознаны. Доступ к рекламной выдаче не подтвержден.", { action: accessInstructions }), coverage);
        const document: FetchedDocument = { body: new TextEncoder().encode(capture.html), url: capture.finalUrl, requestedUrl: url.toString(),
          contentType: "text/html", fetchedAt: capture.capturedAt, status: capture.access.httpStatus ?? 200, headers: {} };
        const selectedAdvertiser = meta ? url.searchParams.get("view_all_page_id") : finalUrl.pathname.match(/^\/advertiser\/([^/]+)(?:\/|$)/)?.[1];
        const advertisements = (capture.records ?? []).map(readAdvertisement);
        if (selectedAdvertiser && advertisements.some((advertisement) => advertisement.advertiserId !== selectedAdvertiser)) throw new Error("Карточки не подтверждают выбранного рекламодателя.");
        const selectedAd = meta ? url.searchParams.get("id") : url.pathname.match(/\/creative\/([^/]+)\/?$/)?.[1];
        if (selectedAd && advertisements.some((advertisement) => advertisement.id !== selectedAd)) throw new Error("Источник показал другую рекламную карточку.");
        if (meta && advertisements.length > 100) throw new Error("Видимая выдача Meta превышает предел продолжения; она не объявляется полной.");
        const pending = meta ? advertisements.filter(advertisement => !seen.has(advertisement.id)) : advertisements;
        const selected = pending.slice(0, Math.max(1, Math.min(100, input.limit ?? 25)));
        let nextCursor: string | undefined;
        if (meta && pending.length > selected.length) {
          const current = new Set(advertisements.map(advertisement => advertisement.id));
          seen = new Set([...seen].filter(value => current.has(value)));
          for (const advertisement of selected) seen.add(advertisement.id);
          nextCursor = JSON.stringify({ version: "meta-native-1", scopeHash: continuationScope, captureRawHash: sha256(document.body), seen: [...seen] });
          if (nextCursor.length > 4096) throw new Error("Нативное продолжение Meta не помещается в ограниченный курсор коллектора.");
        }
        // Continuation tracks native IDs, not DOM offsets; every selected card keeps this fresh capture's own original/proof.
        const records = selected.map((advertisement): SourceRecord => {
          return { externalId: advertisement.id, url: advertisement.url, kind: "advertisement", title: `${meta ? "Meta Ads Library" : "Google Ads Transparency"} — объявление ${advertisement.id}`,
            data: { advertisement, target: input.target, transport: "browser", captureLimitations: capture.access.action ?? null, verifiedFilters: capture.verifiedFilters,
              ...(advertiserSearch ? { advertiserSearch } : {}) }, document };
        });
        if (!meta && !selectedAd && context.settings?.fetchCreativeDetails !== false) {
          for (let index = 0; index < records.length; index += 1) {
            const record = records[index]!;
            const detail = await this.fetch({ ...record, document: undefined }, context);
            if (detail.access.status === "available" && detail.document) records[index] = detail.record;
            else record.data = { ...record.data, creativeDetailAccess: detail.access };
          }
        }
        const resultCoverage = advertiserSearch ? { ...coverage, limitations: [...coverage.limitations,
          `Поиск по имени проверяет только первый аккаунт из ${advertiserSearch.candidateCount} кандидатов; остальные аккаунты и принадлежность компании не подтверждены.`] } : coverage;
        return { access: sourceAccess("available", records.length ? "Доступные карточки рекламы прочитаны." :
          meta && advertisements.length ? "Все карточки этой ограниченной видимой выдачи уже прочитаны; полнота рекламного архива не установлена." :
          advertiserSearch && !advertiserSearch.selectedAdvertiserId ? "Источник явно сообщил, что рекламодатели по выбранному имени не найдены; отсутствие рекламы не установлено." :
            "Источник явно сообщил об отсутствии результатов для выбранного поиска; отсутствие рекламы вне этой выдачи не установлено.", { checkedAt: capture.capturedAt }), records, coverage: resultCoverage, ...(nextCursor ? { nextCursor } : {}) };
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка браузерного доступа."), coverage); }
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "Не подтверждено разрешение на рекламный сбор."), record };
      if (record.document && record.data?.advertisement) {
        try {
          const advertisement = readAdvertisement(record.data.advertisement);
          if (record.data.transport === "meta-library-api") {
            const url = validatePublicUrl(record.document.url, ["graph.facebook.com"], 4_096);
            if (!meta || !/^\/v\d{1,2}\.0\/ads_archive$/.test(url.pathname) || url.searchParams.get("ad_reached_countries") !== '["KZ"]' || url.searchParams.has("access_token")) throw new Error("Не подтвержден безопасный Meta API запрос KZ.");
            const apiAd = metaArchiveAdSchema.parse(record.data.apiAd);
            if (apiAd.id !== record.externalId) throw new Error("Meta API ad ID не совпадает с записью.");
          } else if (record.data.transport === "google-native-http") readGoogleSnapshot(record, record.document, advertisement);
          else countryUrl(record.document.url);
          if (kzFiltersSchema.safeParse(record.data.verifiedFilters).success && record.externalId === advertisement.id && record.url === advertisement.url) {
            return { access: sourceAccess("available", "Сохранена конкретная прочитанная рекламная карточка.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: advertisement };
          }
          throw new Error("В сохраненной карточке не подтверждены Казахстан и исходный ID.");
        } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Недопустимая рекламная карточка."), record }; }
      }
      if (!context.browser) return { access: sourceAccess("needs_configuration", "Для загрузки конкретного креатива нужен отдельный разрешенный браузер.", { action: accessInstructions }), record };
      if (context.browser.securityPolicy !== "public-network-only") return { access: sourceAccess("error", "Браузер не ограничен публичной сетью."), record };
      try {
        const url = validatePublicUrl(record.url, hosts);
        const adId = meta ? url.searchParams.get("id") : url.pathname.match(/\/creative\/([^/]+)\/?$/)?.[1];
        if (adId !== record.externalId) throw new Error("URL не задает исходный ID рекламного креатива.");
        url.searchParams.set(meta ? "country" : "region", "KZ");
        countryUrl(url.toString());
        const capture = await context.browser.capture({ url: url.toString(), purpose: "advertisement", maxBytes: 8 * 1024 * 1024, timeoutMs: 45_000, signal: context.signal });
        if (capture.access.status !== "available") return { access: { ...capture.access, action: capture.access.action ?? accessInstructions }, record };
        const finalUrl = countryUrl(capture.finalUrl);
        if (meta ? finalUrl.searchParams.get("id") !== adId : finalUrl.pathname !== url.pathname) throw new Error("Источник изменил выбранный креатив.");
        if (capture.verifiedFilters.country !== "KZ") return { access: sourceAccess("needs_user_action", "На странице креатива не подтвержден фактический фильтр KZ.", { action: accessInstructions }), record };
        const advertisement = capture.records?.map(readAdvertisement).find((ad) => ad.id === record.externalId);
        if (!advertisement) return { access: sourceAccess("needs_user_action", "Страница креатива открыта, но исходная карточка не извлечена; отсутствие объявления не установлено.", { action: accessInstructions }), record };
        if (Buffer.byteLength(capture.html) > 8 * 1024 * 1024) throw new Error("Снимок креатива превышает лимит.");
        const document: FetchedDocument = { body: new TextEncoder().encode(capture.html), url: capture.finalUrl, requestedUrl: url.toString(), contentType: "text/html",
          fetchedAt: capture.capturedAt, status: capture.access.httpStatus ?? 200, headers: {} };
        const capturedRecord = { ...record, url: advertisement.url, data: { ...record.data, advertisement, transport: "browser", detailAcquired: true, captureLimitations: capture.access.action ?? null, verifiedFilters: capture.verifiedFilters }, document };
        return { access: capture.access, record: capturedRecord, document, payload: advertisement };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Ошибка загрузки креатива."), record }; }
    },
    async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
      if (!context?.permissions?.automatedCollection || fetched.access.status !== "available" || !fetched.document || !kzFiltersSchema.safeParse(fetched.record.data?.verifiedFilters).success) throw new Error("Advertisement capture is unavailable or not permitted");
      const advertisement = readAdvertisement(fetched.record.data?.advertisement);
      const apiAd = fetched.record.data?.transport === "meta-library-api" ? metaArchiveAdSchema.parse(fetched.record.data.apiAd) : undefined;
      const googleCreative = fetched.record.data?.transport === "google-native-http" ? readGoogleSnapshot(fetched.record, fetched.document, advertisement) : undefined;
      if (googleCreative) await validateGoogleDiscovery(fetched.record, fetched.document, advertisement, googleCreative, context);
      if (apiAd) {
        const url = validatePublicUrl(fetched.document.url, ["graph.facebook.com"], 4_096);
        if (!meta || !/^\/v\d{1,2}\.0\/ads_archive$/.test(url.pathname) || url.searchParams.get("ad_reached_countries") !== '["KZ"]' || url.searchParams.has("access_token") || apiAd.id !== advertisement.id) throw new Error("Meta API capture is not a safe KZ response");
      } else if (!googleCreative) countryUrl(fetched.document.url);
      if (fetched.record.externalId !== advertisement.id || fetched.record.url !== advertisement.url) throw new Error("Advertisement record identity does not match its capture");
      const identityConfirmed = advertisement.advertiserId.length > 0 && context?.confirmedAdvertiserIds?.includes(advertisement.advertiserId) === true;
      const dates: SourceDate[] = [];
      for (const [kind, value] of [["first_shown_at", advertisement.firstShownAt], ["last_shown_at", advertisement.lastShownAt]] as const) {
        const parsed = value ? parseAdvertisingDate(value) : null;
        if (parsed) dates.push({ ...parsed, kind, provenance: advertisement.provenance });
      }
      if (apiAd) {
        for (const [field, kind] of [["ad_creation_time", "ad_created_at"], ["ad_delivery_start_time", "advertiser_delivery_start_at"], ["ad_delivery_stop_time", "advertiser_delivery_stop_at"]] as const) {
          const raw = apiAd[field];
          const parsed = raw ? parseSourceDate(raw.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) : null;
          if (parsed) dates.push({ ...parsed, kind, provenance: { sourceUrl: fetched.document.url, locator: `json:data[id=${apiAd.id}].${field}`, quote: raw! } });
        }
      }
      const cardText = advertisement.text;
      const text = advertisement.creativeText?.trim() ?? "";
      const extractedFacts = extractStructuredFacts({ text, sourceUrl: advertisement.url });
      dates.push(...extractedFacts.dates.filter((date) => !dates.some((existing) => existing.kind === date.kind && existing.value === date.value)));
      const format = cardText.match(/(?:^|\n)(?:Формат|Format)\s*:\s*([^\n]+)/i)?.[1] ?? null;
      const publicName = advertisement.advertiserName && /(?:Товарищество с ограниченной ответственностью|(?:^|[\s"«])(?:ТОО|ЖШС|НАО|АО|АҚ|LLP|JSC)(?:\s|["»]))/iu.test(advertisement.advertiserName) ? advertisement.advertiserName : null;
      const paymentOffer = findDirectPaymentOffer(text);
      const frameText = advertisement.provenance.locator.includes("/frame-dom");
      const ocrText = advertisement.provenance.locator.includes("/ocr:tesseract");
      const payloadText = advertisement.provenance.locator.includes("/preview-payload");
      const metadataOnly = !text;
      const creativeTextStatus = metadataOnly ? "not_extracted" : ocrText ? "ocr_frame_text" : payloadText ? "preview_payload_text" : frameText ? "frame_dom_text" : "source_text";
      const imageCandidates = apiAd ? [] : extractAdvertisementImageCandidates(googleCreative ?? decodeText(fetched.document.body), fetched.document.url, advertisement);
      const imageIdentities = new Set<string>();
      for (const candidate of imageCandidates) imageIdentities.add(advertisementCreativeImageIdentity(id, candidate.url));
      const creativeImageIdentities = [...imageIdentities].sort();
      const creativeImageStatus = imageCandidates.length ? "source_candidates" : "not_extracted";
      const publicFacts = publicFactualProjection({ sourceUrl: advertisement.url, text, dates, participants: extractedFacts.participants,
        fields: { creativeId: advertisement.id, advertiserId: advertisement.advertiserId, advertiserName: publicName, country: "KZ", format,
          identityVerification: identityConfirmed ? "confirmed_account" : "candidate", creativeTextStatus, creativeImageStatus,
          ...(paymentOffer ? { paymentOffer: { quote: paymentOffer.quote, provenance: { sourceUrl: advertisement.url,
            locator: `${advertisement.provenance.locator}/text:offset:${paymentOffer.start}-${paymentOffer.end}`, quote: paymentOffer.quote } } } : {}),
          destinations: advertisement.destinationUrls.map((value) => { const url = new URL(value); return `${url.origin}${url.pathname}`; }).filter((value) => !/(?:\d[\s()-]*){10,}/.test(value)) } });
      const captureLimitations = typeof fetched.record.data?.captureLimitations === "string" ? fetched.record.data.captureLimitations : null;
      const detailAccess = z.object({ status: z.string(), message: z.string() }).safeParse(fetched.record.data?.creativeDetailAccess);
      const semantic = { id: advertisement.id, text, advertiserId: advertisement.advertiserId, advertiserName: advertisement.advertiserName ?? null,
        destinations: [...advertisement.destinationUrls].sort(), firstShownAt: advertisement.firstShownAt ?? null, lastShownAt: advertisement.lastShownAt ?? null,
        dates: dates.map(({ kind, value, precision }) => ({ kind, value, precision })), creativeImageIdentities, ...(apiAd ? { apiFields: apiAd } : {}) };
      const target = sourceTargetFromRecord(fetched.record);
      const hashes = contentHashes(fetched.document.body, semantic);
      const nativeCreativeTextProof = text && !apiAd && (meta || googleCreative) ? {
        version: "native-creative-text-1", platform: id, nativeId: advertisement.id, advertiserId: advertisement.advertiserId, country: "KZ",
        countryProof: googleCreative ? "lookup:1.17[1=2398]" : "visible-native-country-filter",
        transport: googleCreative ? "google-native-http" : "browser", sourceUrl: advertisement.url, captureUrl: fetched.document.url,
        captureRawHash: hashes.rawHash, copyTextHash: sha256(text), locator: advertisement.provenance.locator, mode: creativeTextStatus,
      } : null;
      return { sourceId: id, externalId: advertisement.id, url: advertisement.url, title: `${meta ? "Meta Ads Library" : "Google Ads Transparency"} — объявление ${advertisement.id}`,
        kind: "advertisement", fetchedAt: fetched.document.fetchedAt, ...hashes, parserVersion: "advertising-8", text,
        pages: [{ number: 1, text, fragments: text ? [{ text, start: 0, end: text.length, locator: advertisement.provenance.locator }] : [] }],
        extractionStatus: text ? "ready" : "partial", dates, participants: extractedFacts.participants, geometries: [], provenance: [advertisement.provenance],
        imageCandidates,
        ...(target ? { identity: text ? matchSourceTarget(text, target, advertisement.url, "publication") :
          { status: "ambiguous" as const, subject: null, method: "programmatic" as const, evidence: [], reasons: ["Текст креатива недоступен; имя и местонахождение рекламного аккаунта не подтверждают связь с ЖК."] } } : {}),
        metadata: { ...semantic, ...publicFacts, cardText, sourceUrl: fetched.document.url, adUrl: advertisement.url, format, identityVerification: identityConfirmed ? "confirmed_account" : "candidate", verifiedFilters: fetched.record.data?.verifiedFilters,
          target: target ?? null, transport: apiAd ? "meta-library-api" : googleCreative ? "google-native-http" : "browser", destinationStatus: advertisement.destinationUrls.length ? "disclosed" : "not_disclosed",
          ...(googleCreative ? { googleNative: fetched.record.data!.googleNative } : {}),
          ...(fetched.record.data?.advertiserSearch ? { advertiserSearch: advertiserSearchSchema.parse(fetched.record.data.advertiserSearch) } : {}),
          creativeTextStatus, creativeImageStatus, nativeCreativeTextProof,
          ...(!meta ? { videoTranscript: false } : {}), ...(ocrText ? { ocrEngine: "tesseract" } : {}), creativeDetailAccess: detailAccess.success ? detailAccess.data : null, captureLimitations,
          aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true, fullArchive: false },
        warnings: [...coverage.limitations, ...(apiAd ? [META_API_LIMITATION] : []), ...(!identityConfirmed ? ["ID рекламодателя не подтвержден: его имя и ID сами по себе не подтверждают связь с компанией или ЖК. Текстовая привязка материала проверяется отдельно."] : []),
          ...(metadataOnly ? ["Извлечены только поля рекламной библиотеки; текст самого креатива не получен. Метаданные не считаются полным содержимым объявления."] : []),
          ...(!imageCandidates.length ? [apiAd ? "Выбранные поля Meta Ads Library API не содержат изображения креатива." : "Прямое изображение или постер выбранного креатива не извлечены; наличие карточки не подтверждает получение медиа."] :
            ["Найдены исходные URL изображения или постера; загрузка, связь с ЖК и право показа проверяются отдельно существующим сборщиком изображений."]),
          ...(ocrText ? ["OCR относится только к видимому кадру/постеру креатива; полное видео и звук не расшифрованы."] : []),
          ...(captureLimitations ? [captureLimitations] : []),
          ...(fetched.record.data?.advertiserSearch ? ["Поиск по имени ограничен первым найденным аккаунтом и не устанавливает принадлежность остальных аккаунтов."] : []),
          ...(detailAccess.success ? [`Детальная карточка недоступна (${detailAccess.data.status}): ${detailAccess.data.message}`] : []),
          ...([advertisement.firstShownAt, advertisement.lastShownAt].some((value) => value && !parseAdvertisingDate(value)) ? ["Дата показа сохранена дословно, но не распознана; дата получения ее не заменяет."] : []),
          ...(!text ? ["Текст креатива недоступен; содержание изображения не выдумывается."] : [])] };
    },
  };
  if (!meta) return adapter;
  const ready = createMetaAdsAdapter(options.metaAdsCollector);
  return {
    ...ready,
    discover: (input, context) => context?.settings?.transport === "meta-library-api"
      ? discoverMetaApi(input ?? {}, context) : ready.discover(input, context),
    fetch: (record, context) => record.data?.transport === "meta-library-api"
      ? adapter.fetch(record, context) : ready.fetch(record, context),
    normalize: (fetched, context) => fetched.record.data?.transport === "meta-library-api"
      ? adapter.normalize(fetched, context) : ready.normalize(fetched, context),
  };
}

