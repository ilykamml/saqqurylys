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
  const coverage = sourceCoverage("Только реально прочитанные рекламные карточки при проверенных фильтрах Казахстана и подтвержденном рекламодателе.", [
    "Полный автоматический доступ к рекламному архиву Казахстана не подтвержден.", "Совпадение общего поискового слова не подтверждает принадлежность объявления проекту.",
    "Отсутствие объявления в выдаче не доказывает отсутствие рекламы.", "Визуальный креатив без доступного текста требует отдельного разрешенного разбора.",
  ]);
  const adapter: SourceAdapter = {
    id, name: meta ? "Meta, разрешенный браузерный сбор" : "Google, разрешенный браузерный сбор",
    capabilities: adapterCapabilities({ transports: ["browser", "import"], discovery: true, access: "configured_browser", coverage: coverage.description,
      rights: { status: "permission_required", note: "Настроить применимое разрешение, отдельный служебный браузер и права на креативы." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешен в настройках источника."), coverage);
      if (!context.browser) return failedDiscovery(sourceAccess("needs_configuration", "Не настроен отдельный разрешенный BrowserBridge.", { action: "Настроить createPlaywrightBrowserBridge, браузер и при необходимости отдельную служебную сессию." }), coverage);
      if (context.browser.securityPolicy !== "public-network-only") return failedDiscovery(sourceAccess("error", "Браузерный мост не объявляет ограничение публичной сети."), coverage);
      let url: URL;
      try {
        if (input.url) url = validatePublicUrl(input.url, hosts);
        else if (meta && input.query) {
          url = new URL("https://www.facebook.com/ads/library/");
          url.search = new URLSearchParams({ active_status: "active", ad_type: "all", country: "KZ", q: input.query, search_type: "keyword_unordered" }).toString();
        } else if (!meta && (input.externalIds?.domain || context.confirmedDomains?.[0])) {
          const domain = String(input.externalIds?.domain ?? context.confirmedDomains![0]);
          const confirmed = validatePublicUrl(`https://${domain}`);
          if (confirmed.pathname !== "/" || confirmed.search || confirmed.hash) throw new Error("Нужен только домен рекламодателя.");
          url = new URL("https://adstransparency.google.com/");
          url.search = new URLSearchParams({ region: "KZ", domain: confirmed.hostname }).toString();
        } else return failedDiscovery(sourceAccess("needs_configuration", meta ? "Укажите поисковую фразу или проверенный URL Meta." : "Укажите подтвержденный домен рекламодателя или URL Google."), coverage);
        if (meta && (url.pathname !== "/ads/library/" || url.searchParams.get("country") !== "KZ")) throw new Error("Meta URL должен задавать библиотеку рекламы и country=KZ.");
        if (!meta && url.searchParams.get("region") !== "KZ") throw new Error("Google URL должен задавать region=KZ.");
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимый рекламный URL."), coverage); }
      try {
        const capture = await context.browser.capture({ url: url.toString(), purpose: "advertisement", maxBytes: 8 * 1024 * 1024, timeoutMs: 45_000, signal: context.signal });
        if (capture.access && capture.access.status !== "available") return failedDiscovery(capture.access, coverage);
        validatePublicUrl(capture.finalUrl, hosts);
        if (Buffer.byteLength(capture.html) > 8 * 1024 * 1024) return failedDiscovery(sourceAccess("error", "Браузерный снимок превышает лимит."), coverage);
        if (capture.verifiedFilters.country !== "KZ") return failedDiscovery(sourceAccess("needs_user_action", "Браузер не подтвердил фактически выбранный фильтр Казахстана."), coverage);
        const document: FetchedDocument = { body: new TextEncoder().encode(capture.html), url: capture.finalUrl, requestedUrl: url.toString(),
          contentType: "text/html", fetchedAt: capture.capturedAt, status: capture.access?.httpStatus ?? 0, headers: {} };
        const records = (capture.records ?? []).slice(0, Math.min(100, input.limit ?? 25)).map((advertisement): SourceRecord => {
          validatePublicUrl(advertisement.url, hosts);
          return { externalId: advertisement.id, url: advertisement.url, kind: "advertisement", title: advertisement.text.slice(0, 120) || `${advertisement.advertiserName ?? "Рекламодатель"}, ${advertisement.id}`,
            data: { advertisement, verifiedFilters: capture.verifiedFilters }, document };
        });
        return { access: sourceAccess("available", records.length ? "Доступные карточки рекламы прочитаны." : "Страница доступна, но распознанных карточек нет; полнота не подтверждена.", { checkedAt: capture.capturedAt }), records, coverage };
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка браузерного доступа."), coverage); }
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "Не подтверждено разрешение на рекламный сбор."), record };
      if (record.document && record.data?.advertisement) return { access: sourceAccess("available", "Сохранена конкретная прочитанная рекламная карточка.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.advertisement };
      return { access: sourceAccess("needs_user_action", "Нужна новая браузерная выдача с конкретной карточкой либо разрешенный импорт. Самостоятельный поиск по ID не подтвержден."), record };
    },
    async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
      if (fetched.access.status !== "available" || !fetched.document || !fetched.record.data?.advertisement) throw new Error("Advertisement capture is unavailable");
      const advertisement = advertisementSchema.parse(fetched.record.data.advertisement);
      validatePublicUrl(advertisement.url, hosts);
      const identityConfirmed = context?.confirmedAdvertiserIds?.includes(advertisement.advertiserId) === true;
      const dates: SourceDate[] = [];
      for (const [kind, value] of [["first_shown_at", advertisement.firstShownAt], ["last_shown_at", advertisement.lastShownAt]] as const) {
        const parsed = value ? parseSourceDate(value) : null;
        if (parsed) dates.push({ ...parsed, kind, provenance: advertisement.provenance });
      }
      const text = advertisement.text;
      const semantic = { id: advertisement.id, text, advertiserId: advertisement.advertiserId, advertiserName: advertisement.advertiserName ?? null,
        destinations: [...advertisement.destinationUrls].sort(), dates: dates.map(({ kind, value, precision }) => ({ kind, value, precision })) };
      return { sourceId: id, externalId: advertisement.id, url: advertisement.url, title: fetched.record.title ?? advertisement.id,
        kind: "advertisement", fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "advertising-browser-1", text,
        pages: [{ number: 1, text, fragments: text ? [{ text, start: 0, end: text.length, locator: advertisement.provenance.locator }] : [] }],
        extractionStatus: text ? "ready" : "partial", dates, participants: [], geometries: [], provenance: [advertisement.provenance],
        metadata: { ...semantic, identityVerification: identityConfirmed ? "confirmed_account" : "candidate", verifiedFilters: fetched.record.data.verifiedFilters,
          aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true, fullArchive: false },
        warnings: [...coverage.limitations, ...(!identityConfirmed ? ["Рекламодатель не совпоставлен с подтвержденным ID; автоматическая привязка к компании или ЖК запрещена."] : []),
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
