import { HomeportalAdapter } from "./adapters/homeportal.js";
import { khcGuaranteeAdapter } from "./adapters/khc.js";
import { createPageAdapter, documentImportAdapter } from "./adapters/page.js";
import { createWfsAdapter } from "./adapters/wfs.js";
import { telegramPreviewAdapter } from "./adapters/telegram.js";
import { courtAdapter, createAdvertisingAdapter } from "./adapters/browser.js";
import type { SourceAdapter } from "./types.js";

const adapters = new Map<string, SourceAdapter>();

/** Registry stores executable adapters, not an imported research catalogue. */
export function registerAdapter(adapter: SourceAdapter, options: { replace?: boolean } = {}): void {
  if (!/^[a-z][a-z0-9-]{1,79}$/.test(adapter.id)) throw new Error("Adapter id must be a stable lowercase identifier");
  if (adapters.has(adapter.id) && !options.replace) throw new Error(`Source adapter already registered: ${adapter.id}`);
  adapters.set(adapter.id, adapter);
}

export function getAdapter(id: string): SourceAdapter {
  const adapter = adapters.get(id);
  if (!adapter) throw new Error(`No executable source adapter registered: ${id}`);
  return adapter;
}

export function listAdapters(): SourceAdapter[] {
  return [...adapters.values()];
}

for (const id of ["homeportal-search", "homeportal-detail", "homeportal-flagged"] as const) registerAdapter(new HomeportalAdapter(id));
registerAdapter(khcGuaranteeAdapter);
registerAdapter(documentImportAdapter);
registerAdapter(createWfsAdapter());
registerAdapter(telegramPreviewAdapter);
registerAdapter(createAdvertisingAdapter("meta-ads"));
registerAdapter(createAdvertisingAdapter("google-ads"));
registerAdapter(courtAdapter);
registerAdapter(createPageAdapter({ id: "official-page", name: "Официальная страница или PDF", domains: ["gov.kz", "www.gov.kz", "api.gov.kz", "khc.kz", "www.khc.kz", "adilet.zan.kz"],
  kind: "official_notice", rights: { status: "official_documents", note: "Указывать официальный источник и редакцию; персональные данные и право показа файла проверяются отдельно." } }));
registerAdapter(createPageAdapter({ id: "developer-page", name: "Страница подтвержденного сайта застройщика", domains: ["bi.group", "bazis.kz", "ramsqz.com", "sensata.kz"], kind: "news" }));
for (const site of [
  { id: "developer-bi", name: "BI Group", domains: ["bi.group"], seedUrls: ["https://bi.group/ru"] },
  { id: "developer-bazis", name: "BAZIS-A", domains: ["bazis.kz", "www.bazis.kz"], seedUrls: ["https://bazis.kz/"] },
  { id: "developer-rams", name: "RAMS Qazaqstan", domains: ["ramsqz.com", "www.ramsqz.com"], seedUrls: ["https://ramsqz.com/"] },
  { id: "developer-sensata", name: "SENSATA", domains: ["sensata.kz", "www.sensata.kz"], seedUrls: ["https://sensata.kz/"] },
]) registerAdapter(createPageAdapter({ ...site, kind: "news" }));
for (const page of [
  { id: "khc-progress", name: "КЖК, страницы и доступные PDF отчетов", seedUrls: ["https://khc.kz/ru/engineering-otchet/"] },
  { id: "khc-guarantee-cases", name: "КЖК, опубликованные гарантийные случаи", seedUrls: ["https://khc.kz/ru/equity/uslugi/358/3263/"] },
]) registerAdapter(createPageAdapter({ ...page, domains: ["khc.kz", "www.khc.kz"], kind: "official_notice",
  rights: { status: "official_documents", note: "Только прочитанная страница и найденные PDF, не полный архив отчетов. Фотографии требуют отдельного права показа." } }));
