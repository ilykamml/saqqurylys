import { z } from "zod";
import { adapterCapabilities, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { contentHashes } from "../hash.js";
import { parseSourceDate } from "../facts.js";
import { validatePublicUrl } from "../http.js";
import type { BrowserAdvertisement, ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, NormalizedSourceRecord, SourceAdapter, SourceDate, SourceRecord } from "../types.js";

const advertisementSchema: z.ZodType<BrowserAdvertisement> = z.object({
  id: z.string().min(1).max(200), url: z.string().url(), text: z.string().max(200_000),
  advertiserId: z.string().max(200), advertiserName: z.string().max(500).optional(), destinationUrls: z.array(z.string().url()).max(100),
  firstShownAt: z.string().optional(), lastShownAt: z.string().optional(),
  provenance: z.object({ sourceUrl: z.string().url(), locator: z.string().max(2_048), quote: z.string().max(200_000).optional(),
    page: z.number().int().positive().optional(), bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional() }),
});

export function createAdvertisingAdapter(id: "meta-ads" | "google-ads"): SourceAdapter {
  const meta = id === "meta-ads";
  const hosts = meta ? ["www.facebook.com", "facebook.com"] : ["adstransparency.google.com"];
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
    validatePublicUrl(advertisement.provenance.sourceUrl, hosts);
    for (const destination of advertisement.destinationUrls) validatePublicUrl(destination);
    const google = url.pathname.match(/^\/advertiser\/([^/]+)\/creative\/([^/]+)\/?$/);
    if (meta ? url.pathname !== "/ads/library/" || url.searchParams.get("id") !== advertisement.id :
      google?.[2] !== advertisement.id || google?.[1] !== advertisement.advertiserId) throw new Error("ID рекламы или рекламодателя не совпадает с URL карточки.");
    return advertisement;
  };
  const adapter: SourceAdapter = {
    id, name: meta ? "Meta, разрешенный браузерный сбор" : "Google, разрешенный браузерный сбор",
    capabilities: adapterCapabilities({ transports: ["browser", "import"], discovery: true, access: "configured_browser", coverage: coverage.description,
      rights: { status: "permission_required", note: "Настроить применимое разрешение, отдельный служебный браузер и права на креативы." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешен в настройках источника."), coverage);
      if (!context.browser) return failedDiscovery(sourceAccess("needs_configuration", "Не настроен отдельный разрешенный браузер.", { action: "Установить отдельный Chromium и подключить createPlaywrightBrowserBridge; для диагностической команды задать CONNECTOR_BROWSER=true. Личные профили и закрытые сессии не подключаются." }), coverage);
      if (context.browser.securityPolicy !== "public-network-only") return failedDiscovery(sourceAccess("error", "Браузерный мост не объявляет ограничение публичной сети."), coverage);
      let url: URL;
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
        } else if (!meta && (domain || context.confirmedDomains?.length === 1)) {
          url = new URL("https://adstransparency.google.com/");
          url.search = new URLSearchParams({ region: "KZ", domain: advertiserDomain(domain ?? context.confirmedDomains![0]!) }).toString();
        } else return failedDiscovery(sourceAccess("needs_configuration", meta ? "Укажите поисковую фразу, подтвержденный ID рекламодателя или проверенный URL Meta." : "Укажите подтвержденный домен, ID рекламодателя или URL Google."), coverage);
        countryUrl(url.toString());
        const urlAdvertiser = meta ? url.searchParams.get("view_all_page_id") : url.pathname.match(/^\/advertiser\/([^/]+)(?:\/|$)/)?.[1];
        const urlDomain = !meta ? url.searchParams.get("domain") : null;
        if (urlAdvertiser && !context.confirmedAdvertiserIds?.includes(urlAdvertiser)) return failedDiscovery(sourceAccess("needs_configuration", "ID в URL не подтвержден в confirmedAdvertiserIds."), coverage);
        if (urlDomain && !context.confirmedDomains?.some((confirmed) => advertiserDomain(confirmed) === advertiserDomain(urlDomain))) {
          return failedDiscovery(sourceAccess("needs_configuration", "Домен поиска не подтвержден в confirmedDomains."), coverage);
        }
        if ((selectedAdvertiser && urlAdvertiser !== selectedAdvertiser) || (domain && advertiserDomain(urlDomain ?? "") !== advertiserDomain(domain)) || (meta && input.query !== undefined && url.searchParams.get("q") !== input.query.trim())) throw new Error("URL не совпадает с выбранным поиском, рекламодателем или доменом.");
        if (meta ? !urlAdvertiser && !url.searchParams.get("q")?.trim() && !url.searchParams.get("id") : !urlAdvertiser && !urlDomain) {
          return failedDiscovery(sourceAccess("needs_configuration", "Нужен конкретный поиск, домен или рекламодатель, а не общая страница библиотеки."), coverage);
        }
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимый рекламный URL."), coverage); }
      try {
        const capture = await context.browser.capture({ url: url.toString(), purpose: "advertisement", maxBytes: 8 * 1024 * 1024, timeoutMs: 45_000, signal: context.signal });
        if (capture.access.status !== "available") return failedDiscovery(capture.access, coverage);
        const finalUrl = countryUrl(capture.finalUrl);
        for (const key of meta ? ["q", "view_all_page_id", "id"] : ["domain"]) {
          if (url.searchParams.has(key) && finalUrl.searchParams.get(key) !== url.searchParams.get(key)) throw new Error("Источник изменил выбранный поиск; выдача не подтверждена.");
        }
        if (!meta && url.pathname !== "/" && finalUrl.pathname !== url.pathname) throw new Error("Источник изменил выбранного рекламодателя.");
        if (Buffer.byteLength(capture.html) > 8 * 1024 * 1024) return failedDiscovery(sourceAccess("error", "Браузерный снимок превышает лимит."), coverage);
        if (capture.verifiedFilters.country !== "KZ") return failedDiscovery(sourceAccess("needs_user_action", "Браузер не подтвердил фактически выбранный фильтр Казахстана."), coverage);
        if (!capture.records?.length && !capture.emptyResultsVerified) return failedDiscovery(sourceAccess("needs_user_action", "Страница открыта, но ни карточки, ни явное сообщение об отсутствии результатов не распознаны. Доступ к рекламной выдаче не подтвержден."), coverage);
        const document: FetchedDocument = { body: new TextEncoder().encode(capture.html), url: capture.finalUrl, requestedUrl: url.toString(),
          contentType: "text/html", fetchedAt: capture.capturedAt, status: capture.access.httpStatus ?? 200, headers: {} };
        const selectedAdvertiser = meta ? url.searchParams.get("view_all_page_id") : url.pathname.match(/^\/advertiser\/([^/]+)(?:\/|$)/)?.[1];
        const advertisements = (capture.records ?? []).map(readAdvertisement);
        if (selectedAdvertiser && advertisements.some((advertisement) => advertisement.advertiserId !== selectedAdvertiser)) throw new Error("Карточки не подтверждают выбранного рекламодателя.");
        const selectedAd = meta ? url.searchParams.get("id") : url.pathname.match(/\/creative\/([^/]+)\/?$/)?.[1];
        if (selectedAd && advertisements.some((advertisement) => advertisement.id !== selectedAd)) throw new Error("Источник показал другую рекламную карточку.");
        const records = advertisements.slice(0, Math.max(1, Math.min(100, input.limit ?? 25))).map((advertisement): SourceRecord => {
          return { externalId: advertisement.id, url: advertisement.url, kind: "advertisement", title: advertisement.text.slice(0, 120) || `${advertisement.advertiserName ?? "Рекламодатель"}, ${advertisement.id}`,
            data: { advertisement, verifiedFilters: capture.verifiedFilters }, document };
        });
        return { access: sourceAccess("available", records.length ? "Доступные карточки рекламы прочитаны." : "Источник явно сообщил об отсутствии результатов для выбранного поиска; отсутствие рекламы вне этой выдачи не установлено.", { checkedAt: capture.capturedAt }), records, coverage };
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка браузерного доступа."), coverage); }
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "Не подтверждено разрешение на рекламный сбор."), record };
      if (record.document && record.data?.advertisement) {
        try {
          countryUrl(record.document.url);
          const advertisement = readAdvertisement(record.data.advertisement);
          if (record.data.verifiedFilters && (record.data.verifiedFilters as Record<string, unknown>).country === "KZ" && record.externalId === advertisement.id && record.url === advertisement.url) {
            return { access: sourceAccess("available", "Сохранена конкретная прочитанная рекламная карточка.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: advertisement };
          }
          throw new Error("В сохраненной карточке не подтверждены Казахстан и исходный ID.");
        } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Недопустимая рекламная карточка."), record }; }
      }
      return { access: sourceAccess("needs_user_action", "Нужна новая браузерная выдача с конкретной карточкой либо разрешенный импорт. Самостоятельный поиск по ID не подтвержден."), record };
    },
    async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
      if (!context?.permissions?.automatedCollection || fetched.access.status !== "available" || !fetched.document || (fetched.record.data?.verifiedFilters as Record<string, unknown> | undefined)?.country !== "KZ") throw new Error("Advertisement capture is unavailable or not permitted");
      const advertisement = readAdvertisement(fetched.record.data?.advertisement);
      countryUrl(fetched.document.url);
      if (fetched.record.externalId !== advertisement.id || fetched.record.url !== advertisement.url) throw new Error("Advertisement record identity does not match its capture");
      const identityConfirmed = advertisement.advertiserId.length > 0 && context?.confirmedAdvertiserIds?.includes(advertisement.advertiserId) === true;
      const dates: SourceDate[] = [];
      for (const [kind, value] of [["first_shown_at", advertisement.firstShownAt], ["last_shown_at", advertisement.lastShownAt]] as const) {
        const parsed = value ? parseSourceDate(value) : null;
        if (parsed) dates.push({ ...parsed, kind, provenance: advertisement.provenance });
      }
      const text = advertisement.text;
      const semantic = { id: advertisement.id, text, advertiserId: advertisement.advertiserId, advertiserName: advertisement.advertiserName ?? null,
        destinations: [...advertisement.destinationUrls].sort(), firstShownAt: advertisement.firstShownAt ?? null, lastShownAt: advertisement.lastShownAt ?? null,
        dates: dates.map(({ kind, value, precision }) => ({ kind, value, precision })) };
      return { sourceId: id, externalId: advertisement.id, url: advertisement.url, title: fetched.record.title ?? advertisement.id,
        kind: "advertisement", fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "advertising-browser-2", text,
        pages: [{ number: 1, text, fragments: text ? [{ text, start: 0, end: text.length, locator: advertisement.provenance.locator }] : [] }],
        extractionStatus: text ? "ready" : "partial", dates, participants: [], geometries: [], provenance: [advertisement.provenance],
        metadata: { ...semantic, sourceUrl: fetched.document.url, adUrl: advertisement.url, identityVerification: identityConfirmed ? "confirmed_account" : "candidate", verifiedFilters: fetched.record.data?.verifiedFilters,
          aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true, fullArchive: false },
        warnings: [...coverage.limitations, ...(!identityConfirmed ? ["Рекламодатель не сопоставлен с подтвержденным ID; автоматическая привязка к компании или ЖК запрещена."] : []),
          ...([advertisement.firstShownAt, advertisement.lastShownAt].some((value) => value && !parseSourceDate(value)) ? ["Дата показа сохранена дословно, но не распознана; дата получения ее не заменяет."] : []),
          ...(!text ? ["Текст креатива недоступен; содержание изображения не выдумывается."] : [])] };
    },
  };
  return adapter;
}

export const courtAdapter: SourceAdapter = {
  id: "court", name: "Судебные акты, явное ожидание доступа",
  capabilities: adapterCapabilities({ transports: ["browser", "import"], discovery: false, access: "manual_import",
    coverage: "Публичный интерфейс заявляет акты с 2009 года; конкретный поиск и получение акта не подтверждены.",
    rights: { status: "not_confirmed", note: "Проверять права на хранение, персональные сведения и публичный показ каждого акта." },
    limitations: ["Не подтвержден полный судебный архив, запрос по БИН и материалы всех дел.", "История принимается через импорт официального PDF или HTML с ролью участника и исходом."] }),
  async discover() {
    return failedDiscovery(sourceAccess("needs_user_action", "Поиск office.sud.kz содержит CAPTCHA; рабочий поиск по компании и получение акта не подтверждены.",
      { action: "Оператор выполняет разрешенный поиск в https://office.sud.kz/courtActs/site/documentList.xhtml и импортирует конкретный официальный акт. При необходимости настраивает отдельную учетную запись или ЭЦП." }),
      sourceCoverage("Проверена только публичная страница, не отсутствие судебных дел."));
  },
  async fetch(record) {
    return { access: sourceAccess("needs_user_action", "Автоматическая загрузка судебного акта этим источником не подтверждена; используйте document-import с конкретным официальным документом."), record };
  },
  async normalize() { throw new Error("Court discovery has no acquired record; import the actual official court document"); },
};
