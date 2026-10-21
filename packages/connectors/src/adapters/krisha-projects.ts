import { findDirectPaymentOffer } from "../../../analysis-contracts/src/offer-factors.js";
import { load, type CheerioAPI } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { parseSourceDate } from "../facts.js";
import { decodeText, type HtmlExtraction } from "../extraction.js";
import { canonicalJson, canonicalUrl, contentHashes, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { createImageCandidate } from "../image-candidates.js";
import { publicFactualProjection } from "./page.js";
import { cardReading, windowData } from "./krisha-data.js";
import { normalizeKrishaApartmentSale } from "./google-news.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAdapter, SourceImageCandidate, SourceRecord, SourceTarget } from "../types.js";

const ORIGIN = "https://krisha.kz";
const HOSTS = ["krisha.kz", "www.krisha.kz"];
const LIMITS = { maxBytes: 2 * 1024 * 1024, maxRedirects: 2, timeoutMs: 30_000, minIntervalMs: 1_000, maxUrlLength: 2_048 };
const MAX_CITIES = 1_000;
const MAX_COMPLEXES = 5_000;
const MAX_CARDS = 100;
const MAX_PHOTOS = 500;
const MAX_IMAGE_CANDIDATES = 100;
const PARAMETER_ROOT = ".offer__content > .complex-parameters#parameters";
const SIDEBAR_ROOT = ".offer__sidebar .complex__short-description";
const DESCRIPTION_ROOT = ".offer__content > .offer__description > .text";
const PARAMETER_KEYS: Record<string, true> = { housingClass: true, "count.of.floors": true, "ceilings.height": true, "home.type": true, "facing.type": true, "count.of.apartments": true, parking: true, heating: true, lifts: true };
const COVERAGE = sourceCoverage("Публичный каталог ЖК Krisha и отдельные объявления продажи квартир: нативные идентификаторы, ссылки источника и ограниченные запросы по установленному положению.", [
  "Региональный проход проверяет до пяти записей каталога. Целевой проход сначала получает карточку ЖК, затем отдельным курсором перечисляет primary-объявления всех категорий продавцов; хвост каждой страницы сохраняется.",
  "Рекламные сведения и отметка документов отражают заявления Krisha, а не самостоятельную юридическую проверку.",
  "Координаты — сообщенная площадкой точка ЖК, не граница или подтверждение кадастрового участка.",
  "Публичный доступ не предоставляет лицензию на фотографии или перепубликацию исходной карточки; блокировки не обходятся.",
]);

type NativeObject = Record<string, unknown>;
interface NativeCity extends NativeObject { id: number | string; alias: string; name: string; type: "city"; hasComplexes: boolean }
interface NativeComplex extends NativeObject { key: number | string; value: string; id: number | string }
interface NativeDiscovery {
  city: NativeCity;
  complex: NativeComplex;
  cityUrl: string;
  listUrl: string;
  searchUrl: string;
  cardUrl: string;
  provenance: Provenance[];
}
interface DocumentsBlock { title: string | null; text: string | null; items: string[] }
interface DomFact { label: string; value: string; provenance: Provenance[] }
interface NativeParameter extends DomFact { key: string }
interface NativeCard {
  complex: NativeObject;
  documents: DocumentsBlock;
  parameters: NativeParameter[];
  completion?: DomFact;
  developer?: DomFact;
  description?: { text: string; provenance: Provenance };
  paymentOffer?: { quote: string; provenance: Provenance };
  reading: HtmlExtraction;
  canonicalUrl: string | null;
}
interface DiscoveredRecord { discovery: NativeDiscovery; target: SourceTarget }

class NativeMatchError extends Error {
  constructor(readonly status: "not_found" | "needs_user_action", message: string) { super(message); }
}

function object(value: unknown): NativeObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Krisha: ожидался нативный JSON-объект.");
  return value as NativeObject;
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeText(value) : null;
}
function nativeId(value: unknown): string {
  if (typeof value !== "number" && typeof value !== "string" || !/^[1-9]\d{0,11}$/u.test(String(value))) throw new Error("Krisha: отсутствует корректный нативный идентификатор.");
  return String(value);
}
function nameKey(value: string): string {
  return projectSearchName(normalizeText(value)).normalize("NFKC").toLowerCase().replace(/ё/gu, "е").replace(/[^\p{L}\p{N}]/gu, "");
}
function cityName(value: string): string {
  return normalizeText(value).replace(/^(?:город\s+|г\.\s*)/iu, "");
}
function sameCity(actual: string, expected: string): boolean {
  const key = nameKey(cityName(actual));
  return cityAliases(cityName(expected)).some(alias => nameKey(alias) === key);
}
function targetNames(target: SourceTarget): Set<string> {
  return new Set([target.projectName ?? "", ...(target.projectAliases ?? [])].map(nameKey).filter(Boolean));
}
function failure(error: unknown): HttpResult["access"] {
  return sourceAccess(error instanceof NativeMatchError ? error.status : "error", error instanceof Error ? error.message : "Krisha: ошибка нативной структуры.");
}
function requireDocument(result: HttpResult): FetchedDocument {
  if (!result.document) throw new Error("Krisha: доступ разрешен, но тело ответа отсутствует.");
  if (result.document.body.length > LIMITS.maxBytes) throw new Error("Krisha: ответ превышает ограничение размера.");
  return result.document;
}
function jsonRows(document: FetchedDocument, maximum: number): NativeObject[] {
  const value: unknown = JSON.parse(decodeText(document.body));
  if (!Array.isArray(value) || value.length > maximum) throw new Error("Krisha: неожиданный формат или превышен предел записей каталога.");
  return value.map(object);
}
function nativeCity(row: NativeObject): NativeCity {
  nativeId(row.id);
  if (row.type !== "city" || typeof row.hasComplexes !== "boolean" || !text(row.name) || typeof row.alias !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(row.alias) || row.alias.length > 100) {
    throw new Error("Krisha: изменилась структура города в autocomplete.");
  }
  return row as NativeCity;
}
function nativeComplex(row: NativeObject): NativeComplex {
  nativeId(row.id);
  nativeId(row.key);
  if (!text(row.value)) throw new Error("Krisha: запись каталога не содержит названия ЖК.");
  return row as NativeComplex;
}
function cardUrl(value: string, base = ORIGIN): string {
  const url = validatePublicUrl(new URL(value, base).toString(), HOSTS, LIMITS.maxUrlLength);
  if (url.protocol !== "https:" || !/^\/complex\/show\/[^/]+\/[^/]+\/?$/u.test(url.pathname)) throw new Error("Krisha: ссылка выдачи не является публичной карточкой ЖК.");
  return canonicalUrl(url.toString());
}
function sameCardUrl(left: string, right: string): boolean {
  const a = new URL(cardUrl(left));
  const b = new URL(cardUrl(right));
  return a.origin === b.origin && a.pathname.replace(/\/$/u, "") === b.pathname.replace(/\/$/u, "") && a.search === b.search;
}


function searchCard(document: FetchedDocument, city: NativeCity, complex: NativeComplex): { url: string; provenance: Provenance[] } {
  const $ = load(decodeText(document.body));
  const search = object(windowData($).search);
  if (!Array.isArray(search.ids) || search.ids.length > MAX_CARDS) throw new Error("Krisha: отсутствует ограниченный нативный список search.ids.");
  const ids = search.ids.map(nativeId);
  const cards = $(".complex-cards--search .complex-card").toArray();
  if (cards.length > MAX_CARDS) throw new Error("Krisha: превышен предел карточек выдачи.");
  const matching = cards.filter(node => nativeId($(node).attr("data-complex-id")) === nativeId(complex.id));
  if (!cards.length && ids.length) throw new Error("Krisha: search.ids не соответствует структуре HTML-карточек.");
  if (!matching.length || !ids.includes(nativeId(complex.id))) throw new NativeMatchError("not_found", "Krisha: выбранный нативный ID отсутствует в возвращенной выдаче.");
  if (matching.length !== 1) throw new NativeMatchError("needs_user_action", "Krisha: выдача содержит неоднозначные карточки одного ID; объект не подтвержден.");
  const card = $(matching[0]!);
  const links = card.find("a.complex-card__main-block");
  if (links.length !== 1 || nativeId(links.attr("data-complex-id")) !== nativeId(complex.id) || !links.attr("href")) throw new Error("Krisha: карточка выдачи не содержит единственную ссылку с тем же нативным ID.");
  const name = text(card.attr("data-name"));
  const region = text(card.attr("data-complex-region"));
  if (!name || !region) throw new Error("Krisha: в карточке выдачи отсутствуют нативные имя или город.");
  if (nameKey(name) !== nameKey(complex.value) || !sameCity(region, city.name)) throw new NativeMatchError("not_found", "Krisha: имя или город возвращенной карточки не совпадают с каталогом.");
  const url = cardUrl(links.attr("href")!, document.url);
  // Legacy native card paths omit city-alias hyphens; never generate or rewrite the returned URL.
  if (new URL(url).pathname.split("/")[3]?.replaceAll("-", "") !== city.alias.replaceAll("-", "")) throw new NativeMatchError("not_found", "Krisha: ссылка карточки принадлежит другому regionAlias.");
  return { url, provenance: [
    { sourceUrl: document.url, locator: "json:window.data.search.ids", quote: canonicalJson(search.ids) },
    { sourceUrl: document.url, locator: `html:.complex-cards--search .complex-card[data-complex-id="${nativeId(complex.id)}"] a.complex-card__main-block`, quote: links.attr("href")! },
    { sourceUrl: document.url, locator: `html:.complex-card[data-complex-id="${nativeId(complex.id)}"]@data-name,data-complex-region`, quote: canonicalJson({ name, region }) },
  ] };
}

function structuralFacts($: CheerioAPI, sourceUrl: string): { parameters: NativeParameter[]; completion?: DomFact; developer?: DomFact } {
  const parameters: NativeParameter[] = [];
  const root = $(PARAMETER_ROOT);
  if (root.length === 1) {
    const blocks = root.find("dl.complex-parameters__block").toArray();
    if (blocks.length > 100) throw new Error("Krisha: превышен предел параметров карточки.");
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const node of blocks) {
      const block = $(node);
      const titles = block.children("dt[data-name]");
      const values = block.children("dd.complex-parameters__block-text");
      const key = titles.attr("data-name");
      if (!key || !Object.hasOwn(PARAMETER_KEYS, key)) continue;
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
      const label = text(titles.text());
      const value = text(values.text());
      if (titles.length !== 1 || values.length !== 1 || !label || !value || !titles.next().is(values)) continue;
      const locator = `${PARAMETER_ROOT} dl.complex-parameters__block dt[data-name="${key}"]`;
      parameters.push({ key, label, value, provenance: [
        { sourceUrl, locator: `html:${locator}`, quote: label },
        { sourceUrl, locator: `html:${locator} + dd.complex-parameters__block-text`, quote: value },
      ] });
    }
    for (let index = parameters.length - 1; index >= 0; index -= 1) if (duplicates.has(parameters[index]!.key)) parameters.splice(index, 1);
  }
  const sidebar = $(SIDEBAR_ROOT);
  if (sidebar.length !== 1) return { parameters };
  const blocks = sidebar.find(".complex__sidebar-info").toArray();
  if (blocks.length > 100) throw new Error("Krisha: превышен предел полей боковой панели.");
  const sidebarFact = (expectedLabel: string): DomFact | undefined => {
    const matches = blocks.filter(node => text($(node).children(".complex__sidebar-info-label").find(".complex__sidebar-info-title").text()) === expectedLabel);
    if (matches.length !== 1) return;
    const block = $(matches[0]!);
    const titles = block.children(".complex__sidebar-info-label").find(".complex__sidebar-info-title");
    const values = block.children(".complex__sidebar-info-text");
    const label = text(titles.text());
    const visible = values.clone();
    visible.find("br").replaceWith("\n");
    const value = text(visible.text());
    if (titles.length !== 1 || values.length !== 1 || !label || !value) return;
    const locator = `${SIDEBAR_ROOT} .complex__sidebar-info:nth-child(${block.index() + 1})`;
    return { label, value, provenance: [
      { sourceUrl, locator: `html:${locator} .complex__sidebar-info-title`, quote: label },
      { sourceUrl, locator: `html:${locator} .complex__sidebar-info-text`, quote: value },
    ] };
  };
  const completion = sidebarFact("Срок сдачи"), developer = sidebarFact("Застройщик");
  return { parameters, ...(completion ? { completion } : {}), ...(developer ? { developer } : {}) };
}

/** Only observed numeric native fields; bounds cite their actual rows, not rendered templates or adverts. */
function layoutSummary(complex: NativeObject, sourceUrl: string) {
  if (!Array.isArray(complex.layouts) || !complex.layouts.length) return undefined;
  const rows = complex.layouts;
  const range = (key: "square" | "rooms" | "price", unit: string) => {
    const values = rows.flatMap((entry: unknown, index: number) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const value = object(entry)[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || key === "rooms" && !Number.isSafeInteger(value)) return [];
      return [{ value, index }];
    });
    if (!values.length) return undefined;
    const minimum = values.reduce((left, right) => left.value <= right.value ? left : right);
    const maximum = values.reduce((left, right) => left.value >= right.value ? left : right);
    return { min: minimum.value, max: maximum.value, unit, sampleCount: values.length,
      provenance: (minimum.index === maximum.index ? [minimum] : [minimum, maximum]).map(entry => ({
        sourceUrl, locator: `json:window.data.complex.layouts[${entry.index}].${key}`, quote: String(entry.value),
      })) };
  };
  const square = range("square", "m2");
  const rooms = range("rooms", "room");
  const price = range("price", "KZT");
  return square || rooms || price ? { sourceRowCount: rows.length, ...(square ? { square } : {}), ...(rooms ? { rooms } : {}), ...(price ? { price } : {}) } : undefined;
}

function parseCard(document: FetchedDocument): NativeCard {
  const $ = load(decodeText(document.body));
  const complex = object(windowData($).complex);
  nativeId(complex.id);
  if (!text(complex.name) || !text(complex.region)) throw new Error("Krisha: нативная карточка не содержит имени или города.");
  for (const field of ["photos", "layoutsPhotos", "layouts"] as const) {
    const entries = complex[field];
    if (field !== "photos" && entries === undefined) continue;
    if (!Array.isArray(entries) || entries.length > MAX_PHOTOS) throw new Error(`Krisha: изменилась структура или превышен предел ${field}.`);
    if (field !== "layouts" && entries.some(entry => !text(object(entry).src))) throw new Error(`Krisha: ${field} не содержит нативный src.`);
  }
  const blocks = $(".complex-docs");
  if (blocks.length > 1) throw new Error("Krisha: неоднозначный блок документов карточки.");
  const title = text(blocks.find(".complex-docs__title").text());
  if (blocks.length && !title) throw new Error("Krisha: изменилась структура заголовка документов.");
  const items = blocks.find(".complex-docs__list-item").toArray();
  if (items.length > 100) throw new Error("Krisha: превышен предел реквизитов документов.");
  const canonical = $("link[rel='canonical']");
  if (canonical.length > 1 || canonical.length && !canonical.attr("href")) throw new Error("Krisha: неоднозначный canonical карточки.");
  // Only this card's own description, not nearby/secondary listings or arbitrary native JSON.
  const descriptions = $(DESCRIPTION_ROOT);
  let description: NativeCard["description"];
  let paymentOffer: NativeCard["paymentOffer"];
  if (descriptions.length === 1) {
    const visible = descriptions.clone();
    visible.find("script,style,noscript,template,[hidden],[aria-hidden='true']").remove();
    visible.find("p,li,h1,h2,h3,h4,br").before("\n");
    const value = text(visible.text());
    if (value) {
      description = { text: value, provenance: { sourceUrl: document.url, locator: `html:${DESCRIPTION_ROOT}`, quote: value } };
      // The native publication and sales flags must explicitly admit a current offer.
      const offer = complex.isPublished === true && complex.isSalesCompleted === false ? findDirectPaymentOffer(value) : undefined;
      if (offer) paymentOffer = { quote: offer.quote, provenance: { sourceUrl: document.url,
        locator: `html:${DESCRIPTION_ROOT}/text:offset:${offer.start}-${offer.end}`, quote: offer.quote } };
    }
  }
  return { complex, documents: { title, text: text(blocks.find(".complex-docs__text").text()), items: items.map(item => normalizeText($(item).text())).filter(Boolean) },
    ...structuralFacts($, document.url), ...(description ? { description } : {}), ...(paymentOffer ? { paymentOffer } : {}),
    reading: cardReading($, document.url, complex),
    canonicalUrl: canonical.length ? cardUrl(canonical.attr("href")!, document.url) : null };
}

function recordDiscovery(record: SourceRecord): DiscoveredRecord {
  const data = object(record.data?.krishaDiscovery);
  const city = nativeCity(object(data.city));
  const complex = nativeComplex(object(data.complex));
  const target = sourceTargetFromRecord(record);
  if (!target?.city || !targetNames(target).size) throw new Error("Krisha: запись не содержит корректного контекста имени и города.");
  if (!targetNames(target).has(nameKey(complex.value)) || !sameCity(city.name, target.city)) throw new NativeMatchError("not_found", "Krisha: нативное обнаружение не соответствует текущим имени и городу.");
  const urls = ["cityUrl", "listUrl", "searchUrl", "cardUrl"] as const;
  for (const key of urls) {
    if (typeof data[key] !== "string") throw new Error("Krisha: отсутствует происхождение нативного обнаружения.");
    validatePublicUrl(data[key], HOSTS, LIMITS.maxUrlLength);
  }
  if (!Array.isArray(data.provenance) || data.provenance.length > 20) throw new Error("Krisha: отсутствует происхождение нативного обнаружения.");
  if (nativeId(record.externalId) !== nativeId(complex.id) || !sameCardUrl(record.url, data.cardUrl as string)) throw new NativeMatchError("not_found", "Krisha: ID или URL записи изменился после обнаружения.");
  return { discovery: { ...data, city, complex } as unknown as NativeDiscovery, target };
}
function verifyCard(card: NativeCard, document: FetchedDocument, record: SourceRecord, discovery: NativeDiscovery, target: SourceTarget): void {
  if (nativeId(card.complex.id) !== nativeId(discovery.complex.id) || nameKey(String(card.complex.name)) !== nameKey(discovery.complex.value) ||
    !targetNames(target).has(nameKey(String(card.complex.name))) || !sameCity(String(card.complex.region), discovery.city.name) || !sameCity(String(card.complex.region), target.city!)) {
    throw new NativeMatchError("not_found", "Krisha: возвращенные ID, имя или город карточки не подтверждают обнаруженный объект.");
  }
  if (!sameCardUrl(document.url, record.url) || card.canonicalUrl && !sameCardUrl(card.canonicalUrl, discovery.cardUrl)) throw new NativeMatchError("not_found", "Krisha: переход или canonical ведет не на обнаруженную карточку.");
}
function dimension(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100_000 ? value : undefined;
}
function gallery(complex: NativeObject, sourceUrl: string): SourceImageCandidate[] {
  const layouts = new Set((Array.isArray(complex.layoutsPhotos) ? complex.layoutsPhotos : []).flatMap(value => {
    const candidate = createImageCandidate(object(value).src, sourceUrl, { placement: "unknown", provenance: { sourceUrl, locator: "json:window.data.complex.layoutsPhotos" } });
    return candidate ? [candidate.url] : [];
  }));
  const candidates: SourceImageCandidate[] = [];
  const seen = new Set<string>();
  for (const [index, value] of (complex.photos as NativeObject[]).entries()) {
    if (candidates.length >= MAX_IMAGE_CANDIDATES) break;
    const photo = object(value);
    const candidate = createImageCandidate(photo.src, sourceUrl, { placement: "project_gallery",
      ...(dimension(photo.w) ? { width: dimension(photo.w) } : {}), ...(dimension(photo.h) ? { height: dimension(photo.h) } : {}),
      provenance: { sourceUrl, locator: `json:window.data.complex.photos[${index}].src`, quote: String(photo.src) } });
    if (candidate && !layouts.has(candidate.url) && !seen.has(candidate.url)) { candidates.push(candidate); seen.add(candidate.url); }
  }
  return candidates;
}

interface SaleState {
  version: 1;
  scope: string;
  start?: SourceRecord;
  queryUrl?: string;
  pending: SourceRecord[];
  seen: string[];
  visited: string[];
  complexId?: string;
  queryProvenance: Provenance[];
  radiusBound?: boolean;
  verifiedTarget?: SourceTarget;
  verifiedProjectId?: string;
  verifiedTargetHash?: string;
  verifiedCardUrl?: string;
  verifiedComplexId?: string;
}
const trustedSalesStates = new WeakSet<object>();
const SALE_CURSOR = "krisha-sales:";
function saleScope(input: DiscoveryInput): string { return sha256(canonicalJson({ target: input.target ?? null, query: input.query ?? null, bbox: input.bbox ?? null })); }
function scrubUntrustedRecord(value: unknown, target: SourceTarget | undefined, project: boolean): SourceRecord {
  const record = object(value);
  const data = record.data && typeof record.data === "object" && !Array.isArray(record.data) ? { ...record.data as NativeObject } : {};
  if (target) data.target = target;
  else delete data.target;
  delete data.krishaDiscovery;
  if (project) {
    const discovery = object(record.data && typeof record.data === "object" ? (record.data as NativeObject).krishaDiscovery : undefined);
    data.krishaDiscovery = { ...discovery, provenance: [] };
    return { externalId: nativeId(record.externalId), url: cardUrl(String(record.url)), kind: "project", data };
  }
  if (record.kind !== "advertisement") throw new Error("Krisha: invalid pending sale record.");
  const sale = record.data && typeof record.data === "object" ? (record.data as NativeObject).krishaSaleDiscovery : undefined;
  if (sale && typeof sale === "object" && !Array.isArray(sale)) {
    const proof = { ...sale as NativeObject };
    for (const key of ["complexId", "queryProvenance", "verifiedProjectId", "verifiedTargetHash", "verifiedCardUrl", "verifiedComplexId"]) delete proof[key];
    data.krishaSaleDiscovery = proof;
  } else delete data.krishaSaleDiscovery;
  return { externalId: nativeId(record.externalId), url: saleListingUrl(String(record.url), ORIGIN), kind: "advertisement", data };
}
function sanitizeUntrustedSalesState(state: SaleState, target?: SourceTarget): void {
  if (state.start) state.start = scrubUntrustedRecord(state.start, target, true);
  state.pending = state.pending.map(record => scrubUntrustedRecord(record, target, false));
  state.queryProvenance = [];
  delete state.complexId;
  delete state.verifiedTarget;
  delete state.verifiedProjectId;
  delete state.verifiedTargetHash;
  delete state.verifiedCardUrl;
  delete state.verifiedComplexId;
}
async function encodeSales(state: SaleState, context: ConnectorContext | undefined, target?: SourceTarget): Promise<string> {
  if (!trustedSalesStates.has(state)) sanitizeUntrustedSalesState(state, target);
  const envelope = context?.saveDiscoveryContinuation ? { version: 1, scope: state.scope, key: await context.saveDiscoveryContinuation(state) } : state;
  const encoded = Buffer.from(JSON.stringify(envelope)).toString("base64url");
  if (encoded.length > 1_000_000) throw new Error("Krisha: sale continuation exceeds bounded storage.");
  return SALE_CURSOR + encoded;
}
function saleUrl(value: string, base = ORIGIN): string {
  const url = validatePublicUrl(new URL(value, base).toString(), HOSTS, LIMITS.maxUrlLength);
  if (url.protocol !== "https:" || !/^\/prodazha\/kvartiry\/[a-z0-9-]+\/?$/u.test(url.pathname) ||
    [...url.searchParams.keys()].some(key => !["das[map.complex]", "bounds", "page"].includes(key))) throw new Error("Krisha: expected an unrestricted native apartment-sale query.");
  if (!url.searchParams.has("das[map.complex]") && !url.searchParams.has("bounds")) throw new Error("Krisha: apartment query has no native complex or bounded location.");
  return url.toString();
}
function saleListingUrl(value: string, base: string): string {
  const url = validatePublicUrl(new URL(value, base).toString(), HOSTS, LIMITS.maxUrlLength);
  const match = /^\/(?:kz\/)?a\/show\/([1-9]\d{0,11})\/?$/u.exec(url.pathname);
  if (url.protocol !== "https:" || !match || url.search) throw new Error("Krisha: invalid native advert link.");
  url.pathname = `/a/show/${match[1]}`;
  return canonicalUrl(url.toString());
}
function validateStoredSalesBinding(state: SaleState): void {
  const fields = [state.verifiedTarget, state.verifiedProjectId, state.verifiedTargetHash, state.verifiedCardUrl, state.verifiedComplexId];
  if (!fields.some(value => value !== undefined)) return;
  let target: SourceTarget | undefined;
  try {
    if (state.verifiedTarget && typeof state.verifiedTarget === "object" && !Array.isArray(state.verifiedTarget)) {
      target = sourceTargetFromRecord({ externalId: "1", url: ORIGIN, kind: "advertisement", data: { target: state.verifiedTarget } });
    }
    if (!target || !target.projectId || target.projectId !== state.verifiedProjectId ||
      sha256(canonicalJson(target)) !== state.verifiedTargetHash || !state.verifiedComplexId ||
      state.verifiedComplexId !== state.complexId || !state.verifiedCardUrl || cardUrl(state.verifiedCardUrl) !== state.verifiedCardUrl) target = undefined;
  } catch { target = undefined; }
  if (target) {
    state.verifiedTarget = target;
    return;
  }
  delete state.verifiedTarget;
  delete state.verifiedProjectId;
  delete state.verifiedTargetHash;
  delete state.verifiedCardUrl;
  delete state.verifiedComplexId;
  delete state.complexId;
  state.queryProvenance = [];
}
async function discoverSales(input: DiscoveryInput, state: SaleState, context?: ConnectorContext): Promise<DiscoveryResult> {
  const http = context?.http ?? defaultHttpClient;
  const request = (url: string) => http.request(url, { allowedHosts: HOSTS, acceptedMediaTypes: ["text/html", "application/xhtml+xml"], limits: LIMITS, signal: context?.signal });
  if (state.start) {
    const record = state.start;
    const discovered = recordDiscovery(record);
    const result = await request(record.url);
    if (result.access.status !== "available") return failedDiscovery(result.access, COVERAGE);
    const document = requireDocument(result);
    const card = parseCard(document);
    verifyCard(card, document, record, discovered.discovery, discovered.target);
    const secondary = card.complex.secondary ? object(card.complex.secondary) : undefined;
    const sell = secondary?.sell ? object(secondary.sell) : undefined;
    const secondaryLink = sell ? text(sell.link) : null;
    const link = secondaryLink ?? text(card.complex.link);
    if (!link) throw new NativeMatchError("needs_user_action", "Krisha: native card exposes no apartment-sale link.");
    const query = new URL(link, document.url);
    // The observed primary link adds this developer-only checkbox; all seller roles are required.
    query.searchParams.delete("das[novostroiki]");
    const trusted = trustedSalesStates.has(state);
    state.queryUrl = saleUrl(query.toString());
    if (trusted) {
      state.complexId = nativeId(card.complex.id);
      state.queryProvenance = [...discovered.discovery.provenance,
        { sourceUrl: document.url, locator: "json:window.data.complex.id", quote: state.complexId },
        { sourceUrl: document.url, locator: secondaryLink ? "json:window.data.complex.secondary.sell.link" : "json:window.data.complex.link", quote: link }];
      if (discovered.target.projectId) {
        state.verifiedTarget = discovered.target;
        state.verifiedProjectId = discovered.target.projectId;
        state.verifiedTargetHash = sha256(canonicalJson(discovered.target));
        state.verifiedCardUrl = cardUrl(document.url);
        state.verifiedComplexId = state.complexId;
      }
    }
    delete state.start;
  }
  if (!state.pending.length && state.queryUrl) {
    const queryUrl = saleUrl(state.queryUrl);
    if (state.visited.includes(queryUrl) || state.visited.length >= 500) throw new Error("Krisha: repeated or bounded-out sale page; query not exhausted.");
    const result = await request(queryUrl);
    if (result.access.status !== "available") return failedDiscovery(result.access, COVERAGE);
    const document = requireDocument(result);
    if (saleUrl(document.url) !== queryUrl) throw new Error("Krisha: sale query redirected to another scope.");
    const $ = load(decodeText(document.body));
    const data = windowData($);
    const search = object(data.search);
    const parameters = object(search.parameters);
    if (parameters.section !== "prodazha" || parameters.category !== "kvartiry" || !Array.isArray(search.ids) || search.ids.length > MAX_CARDS) throw new Error("Krisha: missing native apartment-sale primary IDs.");
    const url = new URL(queryUrl);
    for (const key of ["das[map.complex]", "bounds"]) if (url.searchParams.has(key) && String(parameters[key]) !== url.searchParams.get(key)) throw new Error("Krisha: returned search filter differs from requested scope.");
    const ids = [...new Set(search.ids.map(nativeId))];
    const total = Number(String(search.nbTotal).replace(/\s/gu, ""));
    if (!Number.isSafeInteger(total) || total < 0) throw new Error("Krisha: missing native sale-query total.");
    const requestedPageValues = url.searchParams.getAll("page");
    if (requestedPageValues.length > 1 || requestedPageValues.some(value => !/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new Error("Krisha: invalid requested sale page.");
    }
    const requestedPage = requestedPageValues.length ? Number(requestedPageValues[0]) : 1;
    const pageValue = search.currentPage;
    // Krisha uses currentPage 0 for a truly empty result set, not as a page index.
    const emptySearchSentinel = pageValue === 0 && ids.length === 0 && total === 0 && requestedPage === 1;
    const page = pageValue === undefined || emptySearchSentinel ? requestedPage
      : typeof pageValue === "number" && Number.isSafeInteger(pageValue) && pageValue > 0 ? pageValue
        : typeof pageValue === "string" && /^[1-9]\d*$/u.test(pageValue) && Number.isSafeInteger(Number(pageValue)) ? Number(pageValue) : NaN;
    if (!Number.isSafeInteger(page) || page < 1 || page !== requestedPage) throw new Error("Krisha: missing or conflicting native page number.");
    const nextLinks = $("a[rel='next'], .paginator a[href], .pagination a[href]").toArray().flatMap(node => {
      const href = $(node).attr("href");
      if (!href) return [];
      const candidate = new URL(href, queryUrl);
      const nextPages = candidate.searchParams.getAll("page");
      const nextPage = nextPages.length === 1 && /^[1-9]\d*$/u.test(nextPages[0]!) && Number.isSafeInteger(Number(nextPages[0]))
        ? Number(nextPages[0]) : NaN;
      return nextPage === page + 1 ? [saleUrl(candidate.toString())] : [];
    });
    const next = [...new Set(nextLinks)];
    if (next.length > 1) throw new Error("Krisha: ambiguous next sale page.");
    if (next[0]) {
      const a = new URL(queryUrl); const b = new URL(next[0]);
      a.searchParams.delete("page"); b.searchParams.delete("page");
      a.searchParams.sort(); b.searchParams.sort();
      if (a.toString() !== b.toString()) throw new Error("Krisha: next page changes sale-query filters.");
    }
    const found: SourceRecord[] = [];
    for (const id of ids) {
      const cards = $(`.a-search-list .a-card[data-id="${id}"]`);
      if (!cards.length) throw new Error("Krisha: native primary ID has no owning search card.");
      const card = cards.first();
      const hrefs = [...new Set(card.find("a[href]").toArray().flatMap(node => {
        const href = $(node).attr("href")!;
        const pathname = new URL(href, document.url).pathname.replace(/\/$/u, "");
        return pathname === `/a/show/${id}` || pathname === `/kz/a/show/${id}` ? [saleListingUrl(href, document.url)] : [];
      }))];
      if (hrefs.length !== 1) throw new Error("Krisha: primary card has no unique matching advert URL.");
      if (state.seen.includes(id)) continue;
      const sellerRole = card.find(".user-complex").length ? "developer" : card.find(".user-specialist").length ? "specialist" : card.find(".user-owner").length ? "owner" : "unknown";
      const trusted = trustedSalesStates.has(state);
      const verifiedTarget = trusted ? state.verifiedTarget : undefined;
      const queryProvenance = trusted ? [...state.queryProvenance,
        { sourceUrl: document.url, locator: "json:window.data.search.ids", quote: canonicalJson(search.ids) },
        { sourceUrl: document.url, locator: `html:.a-search-list .a-card[data-id="${id}"] a@href`, quote: hrefs[0]! }] : [];
      found.push({ externalId: id, url: hrefs[0]!, kind: "advertisement", data: { target: verifiedTarget ?? input.target,
        krishaSaleDiscovery: { queryUrl, queryProvenance,
          ...(trusted && state.complexId ? { complexId: state.complexId } : {}), sellerRole,
          ...(trusted && state.verifiedProjectId ? { verifiedProjectId: state.verifiedProjectId } : {}),
          ...(trusted && state.verifiedTargetHash ? { verifiedTargetHash: state.verifiedTargetHash } : {}),
          ...(trusted && state.verifiedCardUrl ? { verifiedCardUrl: state.verifiedCardUrl } : {}),
          ...(trusted && state.verifiedComplexId ? { verifiedComplexId: state.verifiedComplexId } : {}),
          storage: card.hasClass("a-storage-live") ? "live" : card.hasClass("a-storage-archive") ? "archive" : "unknown",
          queryPage: page, nativeTotal: total, radiusBound: state.radiusBound === true } } });
    }
    state.seen.push(...found.map(record => record.externalId));
    if (state.seen.length > 50_000) throw new Error("Krisha: bounded query inventory exceeded; query not exhausted.");
    if (!next.length && state.seen.length < total) throw new Error("Krisha: native total exceeds observed IDs but no next-page link is available; query not exhausted.");
    state.visited.push(queryUrl);
    state.pending = found;
    state.queryUrl = next[0];
  }
  const records = state.pending.splice(0, Math.min(input.limit ?? 4, MAX_CARDS));
  const continuing = !!state.queryUrl || state.pending.length > 0;
  return { access: sourceAccess("available", continuing ? "Native apartment-sale query continues; page tail retained." : "All primary IDs reported by this bounded native query were enumerated; this is not all-market coverage."),
    records, coverage: sourceCoverage(`Krisha apartment sales: ${state.seen.length} distinct primary IDs observed; ${state.visited.length} native pages; ${continuing ? "continuation retained" : "native query exhausted"}.`, [
      ...(state.radiusBound ? ["Location viewport is a candidate boundary, not project identity or all-market completeness."] : []),
      "Seller roles and live/archive markers are source-reported; each advert requires its own exact house/native complex proof.",
    ]), ...(continuing ? { nextCursor: await encodeSales(state, context, input.target) } : {}) };
}

export const krishaProjectsAdapter: SourceAdapter = {
  id: "krisha-projects",
  name: "Krisha, каталог жилых комплексов",
  capabilities: adapterCapabilities({ transports: ["http", "json", "html", "browser"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "not_confirmed", note: "Только фактическая проекция с атрибуцией. Права на исходный HTML, рекламные тексты и фотографии не подтверждены." },
    limits: LIMITS, limitations: COVERAGE.limitations }),

  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    if (input.cursor?.startsWith(SALE_CURSOR)) {
      try {
        if (input.cursor.length > 1_000_100 || input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1)) throw new Error("Krisha: invalid sale cursor or limit.");
        const envelope = object(JSON.parse(Buffer.from(input.cursor.slice(SALE_CURSOR.length), "base64url").toString()));
        const protectedState = typeof envelope.key === "string";
        if (protectedState && envelope.version !== 1) throw new Error("Krisha: invalid protected sale continuation envelope.");
        const saved = protectedState ? await context?.loadDiscoveryContinuation?.(envelope.key as string) : envelope;
        if (protectedState && saved === undefined) throw new Error("Krisha: protected sale continuation is unavailable.");
        const state = object(saved);
        if (state.version !== 1 || state.scope !== saleScope(input) || envelope.scope !== state.scope ||
          !Array.isArray(state.pending) || state.pending.length > MAX_CARDS || !Array.isArray(state.seen) || state.seen.length > 50_000 ||
          !state.seen.every(id => typeof id === "string" && /^[1-9]\d{0,11}$/u.test(id)) ||
          !Array.isArray(state.visited) || state.visited.length > 500 || !state.visited.every(url => typeof url === "string") ||
          !Array.isArray(state.queryProvenance) || state.queryProvenance.length > 100 ||
          state.queryUrl !== undefined && typeof state.queryUrl !== "string") throw new Error("Krisha: invalid or foreign sale continuation.");
        const typedState = state as unknown as SaleState;
        if (protectedState) {
          validateStoredSalesBinding(typedState);
          trustedSalesStates.add(typedState);
        } else sanitizeUntrustedSalesState(typedState, input.target);
        return await discoverSales(input, typedState, context);
      } catch (error) { return failedDiscovery(failure(error), COVERAGE); }
    }
    const name = input.target?.projectName ?? input.query;
    const city = input.target?.city ?? input.region?.name;
    const regional = !name?.trim() && !input.target && !input.url;
    const location = input.bbox ?? (input.target?.point ? [input.target.point[0] - .002, input.target.point[1] - .002, input.target.point[0] + .002, input.target.point[1] + .002] : undefined);
    if (!city?.trim() || !regional && !name?.trim() && !location) return failedDiscovery(sourceAccess("needs_configuration", "Для Krisha требуется город и название ЖК либо установленное положение; URL заранее не нужен."), COVERAGE);
    if ((name?.length ?? 0) > 2_000 || city.length > 200 || (input.target?.projectAliases?.length ?? 0) > 100 || !regional && input.cursor !== undefined || input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1)) {
      return failedDiscovery(sourceAccess("error", "Krisha: некорректный или превышающий ограничения запрос."), COVERAGE);
    }
    const target: SourceTarget = { ...input.target, ...(name?.trim() ? { projectName: name.trim() } : {}), city: cityName(city) };
    const names = targetNames(target);
    if (!regional && !names.size && !location) return failedDiscovery(sourceAccess("needs_configuration", "Krisha: требуется название или установленное положение."), COVERAGE);
    const http = context?.http ?? defaultHttpClient;
    const options = { allowedHosts: HOSTS, limits: LIMITS, signal: context?.signal };
    const cityUrl = new URL("/region/ajaxAutocomplete", ORIGIN);
    cityUrl.searchParams.set("query", cityAliases(target.city)[0] ?? target.city!);
    const records: SourceRecord[] = [];
    try {
      const cities = await http.request(cityUrl.toString(), { ...options, acceptedMediaTypes: ["application/json"], headers: { "x-requested-with": "XMLHttpRequest" } });
      if (cities.access.status !== "available") return failedDiscovery(cities.access, COVERAGE);
      const cityDocument = requireDocument(cities);
      const cityRows = jsonRows(cityDocument, MAX_CITIES);
      if (cityRows.some(row => !text(row.name) || typeof row.type !== "string")) throw new Error("Krisha: изменилась структура autocomplete.");
      const matchingCities = cityRows.filter(row => row.type === "city" && sameCity(String(row.name), target.city!)).map(nativeCity).filter(row => row.hasComplexes || !!location);
      if (!matchingCities.length) throw new NativeMatchError("not_found", "Krisha: точный город с каталогом новостроек не найден.");
      if (matchingCities.length !== 1) throw new NativeMatchError("needs_user_action", "Krisha: несколько точных городов; regionAlias не выбирается произвольно.");
      const nativeRegion = matchingCities[0]!;
      const listUrl = new URL("/complex/ajaxGetComplexesList", ORIGIN);
      listUrl.searchParams.set("regionAlias", nativeRegion.alias);
      const list = await http.request(listUrl.toString(), { ...options, acceptedMediaTypes: ["application/json"], headers: { "x-requested-with": "XMLHttpRequest" } });
      if (list.access.status !== "available") return failedDiscovery(list.access, COVERAGE);
      const listDocument = requireDocument(list);
      const rows = jsonRows(listDocument, MAX_COMPLEXES).map(nativeComplex);
      if (new Set(rows.map(row => nativeId(row.id))).size !== rows.length) throw new Error("Krisha: индекс содержит повторяющиеся нативные ID.");
      const indexed = rows.map((row, index) => ({ row, index }));
      let matches = indexed.filter(({ row }) => names.has(nameKey(row.value)));
      if (regional) {
        const cursor = input.cursor?.match(/^krisha:([1-9]\d{0,11}):([1-9]\d{0,11})$/u);
        if (input.cursor && (!cursor || cursor[1] !== nativeId(nativeRegion.id))) throw new Error("Krisha: курсор не принадлежит выбранному городу.");
        matches = indexed.sort((a, b) => Number(a.row.id) - Number(b.row.id)).filter(({ row }) => !cursor || Number(row.id) > Number(cursor[2]));
      } else {
        if (!matches.length && location) {
          const [west, south, east, north] = location;
          if (location.length !== 4 || !location.every(Number.isFinite) || west! < -180 || east! > 180 || south! < -90 || north! > 90 || west! >= east! || south! >= north!) throw new Error("Krisha: invalid location viewport.");
          const query = new URL(`/prodazha/kvartiry/${nativeRegion.alias}/`, ORIGIN);
          // Native map/list form uses north,west,south,east, not GeoJSON bbox order.
          query.searchParams.set("bounds", [north, west, south, east].join(","));
          return await discoverSales(input, { version: 1, scope: saleScope(input), queryUrl: query.toString(), pending: [], seen: [], visited: [],
            queryProvenance: [{ sourceUrl: cityDocument.url, locator: `json:$[${cityRows.indexOf(nativeRegion)}].alias`, quote: nativeRegion.alias }], radiusBound: true }, context);
        }
        if (!matches.length) throw new NativeMatchError("not_found", "Krisha: точное название ЖК в выбранном городе не найдено; другие очереди не подменяют объект.");
        if (matches.length !== 1) throw new NativeMatchError("needs_user_action", "Krisha: название совпадает с несколькими нативными записями; объект не подтвержден.");
      }
      const selected = matches.slice(0, regional ? Math.min(input.limit ?? 2, 5) : 1);
      for (const { row: complex, index } of selected) {
        const searchUrl = new URL("/complex/search", ORIGIN);
        searchUrl.searchParams.set("regionAlias", nativeRegion.alias);
        searchUrl.searchParams.set("mapComplexId", nativeId(complex.key));
        const search = await http.request(searchUrl.toString(), { ...options, acceptedMediaTypes: ["text/html", "application/xhtml+xml"] });
        if (search.access.status !== "available") return { ...failedDiscovery(search.access, COVERAGE), records };
        const found = searchCard(requireDocument(search), nativeRegion, complex);
        const discovery: NativeDiscovery = { city: nativeRegion, complex, cityUrl: cityDocument.url, listUrl: listDocument.url, searchUrl: search.document!.url, cardUrl: found.url,
          provenance: [
            { sourceUrl: cityDocument.url, locator: `json:$[${cityRows.indexOf(nativeRegion)}]`, quote: canonicalJson(nativeRegion) },
            { sourceUrl: listDocument.url, locator: `json:$[${index}]`, quote: canonicalJson(complex) },
            ...found.provenance,
          ] };
        const recordTarget = regional ? { projectName: complex.value, city: target.city } : target;
        records.push({ externalId: nativeId(complex.id), url: found.url, title: complex.value, kind: "project",
          data: { target: recordTarget, krishaDiscovery: discovery, ...(regional ? { regionalDiscovery: true } : {}) } });
      }
      const saleState: SaleState | undefined = !regional && records[0] ? { version: 1, scope: saleScope(input), start: records[0], pending: [], seen: [], visited: [], queryProvenance: [] } : undefined;
      if (saleState) trustedSalesStates.add(saleState);
      const saleCursor = saleState ? await encodeSales(saleState, context, input.target) : undefined;
      return { access: sourceAccess("available", "Проверены нативный индекс города и ссылки карточек ЖК."), records, coverage: COVERAGE,
        ...(regional && matches.length > selected.length && selected.length ? { nextCursor: `krisha:${nativeId(nativeRegion.id)}:${nativeId(selected[selected.length - 1]!.row.id)}` } :
          saleCursor ? { nextCursor: saleCursor } : {}) };
    } catch (error) { return { ...failedDiscovery(failure(error), COVERAGE), records }; }
  },

  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (record.data?.krishaSaleDiscovery) {
      try {
        const url = saleListingUrl(record.url, ORIGIN);
        let result = record.document ? { access: sourceAccess("available", "Retained native sale advert.", { checkedAt: record.document.fetchedAt }), document: record.document } :
          await (context?.http ?? defaultHttpClient).request(url, { allowedHosts: HOSTS, acceptedMediaTypes: ["text/html", "application/xhtml+xml"], limits: LIMITS, signal: context?.signal });
        if (result.access.status !== "available" && result.access.httpStatus === 468) {
          if (!context?.browser) return { ...result, record };
          if (context.browser.securityPolicy !== "public-network-only") return { access: sourceAccess("error", "Krisha: браузерный мост не ограничен публичной сетью.", { httpStatus: 468 }), record };
          const capture = await context.browser.capture({ url, purpose: "official_document", maxBytes: LIMITS.maxBytes, timeoutMs: LIMITS.timeoutMs, signal: context.signal });
          if (capture.access.status !== "available") return { access: capture.access, record };
          if (capture.access.httpStatus === undefined) {
            return { access: sourceAccess("error", "Krisha: браузер не сообщил HTTP-статус исходной страницы; снимок не принят как объявление."), record };
          }
          if (saleListingUrl(capture.finalUrl, ORIGIN) !== url) return { access: sourceAccess("not_found", "Krisha: браузерный переход изменил нативную ссылку объявления.", { httpStatus: capture.access.httpStatus }), record };
          const body = Buffer.from(capture.html, "utf8");
          if (body.length > LIMITS.maxBytes) return { access: sourceAccess("error", "Krisha: браузерный снимок объявления превышает лимит.", { httpStatus: capture.access.httpStatus }), record };
          const document: FetchedDocument = { body, url, requestedUrl: url, contentType: "text/html; charset=utf-8", fetchedAt: capture.capturedAt,
            status: capture.access.httpStatus, headers: {} };
          result = { access: capture.access, document };
          record = { ...record, data: { ...record.data, fetchTransport: "browser", captureUrl: capture.finalUrl, capturedAt: capture.capturedAt } };
        }
        if (saleListingUrl(requireDocument(result).url, ORIGIN) !== url) throw new Error("Krisha: advert redirect changed native identity.");
        const advert = object(windowData(load(decodeText(requireDocument(result).body))).advert);
        if (nativeId(advert.id) !== record.externalId || advert.sectionAlias !== "prodazha" || advert.categoryAlias !== "kvartiry") return { ...result, record, access: sourceAccess("not_found", "Native record is not the discovered apartment-sale advert; rental/commercial entries are not current sales.") };
        return { ...result, record };
      } catch (error) { return { record, access: failure(error) }; }
    }
    if (!record.data?.krishaDiscovery) return { access: sourceAccess("needs_configuration", "Krisha: сначала требуется обнаружение имени и города через нативный каталог, а не угадывание URL."), record };
    let discovered: DiscoveredRecord;
    try { discovered = recordDiscovery(record); }
    catch (error) { return { access: failure(error), record }; }
    const result = record.document ? { access: sourceAccess("available", "Сохранена исходная карточка Krisha.", { checkedAt: record.document.fetchedAt }), document: record.document } :
      await (context?.http ?? defaultHttpClient).request(record.url, { allowedHosts: HOSTS, acceptedMediaTypes: ["text/html", "application/xhtml+xml"], limits: LIMITS, signal: context?.signal });
    if (result.access.status !== "available") return { ...result, record };
    try {
      const document = requireDocument(result);
      const card = parseCard(document);
      verifyCard(card, document, record, discovered.discovery, discovered.target);
      return { ...result, record, payload: card.complex };
    } catch (error) { return { ...result, record, access: failure(error) }; }
  },

  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (fetched.access.status !== "available") throw new Error(`Cannot normalize source access state ${fetched.access.status}`);
    const document = requireDocument(fetched);
    if (fetched.record.data?.krishaSaleDiscovery) {
      const sale = normalizeKrishaApartmentSale(fetched, "krisha-projects");
      if (!sale) throw new Error("Krisha: fetched record is not a native apartment-sale advert.");
      return sale;
    }
    const { discovery, target } = recordDiscovery(fetched.record);
    const card = parseCard(document);
    verifyCard(card, document, fetched.record, discovery, target);
    const complex = card.complex;
    const name = text(complex.name)!;
    const region = text(complex.region)!;
    const address = text(complex.address);
    const state = text(complex.stateText);
    const stage = state === "Строящийся" ? "construction" : state === "Сдан в эксплуатацию" ? "commissioned" : "unknown";
    const provenance: Provenance[] = [...discovery.provenance];
    const field = (key: string, value: unknown): Provenance => {
      const entry = { sourceUrl: document.url, locator: `json:window.data.complex.${key}`, quote: typeof value === "string" ? value : canonicalJson(value) };
      provenance.push(entry);
      return entry;
    };
    for (const key of ["id", "name", "region", "address", "stateText", "priceSquareFrom", "isPublished", "isSalesCompleted"] as const) if (complex[key] !== undefined && complex[key] !== null) field(key, complex[key]);
    const map = complex.map && typeof complex.map === "object" && !Array.isArray(complex.map) ? complex.map as NativeObject : {};
    const latitude = typeof map.lat === "number" ? map.lat : NaN;
    const longitude = typeof map.lon === "number" ? map.lon : NaN;
    const validPoint = Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
    const geometries: NormalizedSourceRecord["geometries"] = validPoint ? [{ kind: "project_point", geometry: { type: "Point", coordinates: [longitude, latitude] },
      crs: "EPSG:4326", originalCrs: "EPSG:4326", accuracy: "source_reported", validation: "valid", warnings: ["Точка из карточки Krisha не определяет кадастровый участок."], provenance: field("map", complex.map) }] : [];
    const documentsProvenance: Provenance[] = [];
    for (const [selector, values] of [[".complex-docs__title", card.documents.title ? [card.documents.title] : []], [".complex-docs__text", card.documents.text ? [card.documents.text] : []], [".complex-docs__list-item", card.documents.items]] as const) {
      values.forEach((quote, index) => documentsProvenance.push({ sourceUrl: document.url, locator: `html:.complex-docs ${selector}:${index}`, quote }));
    }
    provenance.push(...documentsProvenance);
    const layouts = layoutSummary(complex, document.url);
    provenance.push(...card.parameters.flatMap(parameter => parameter.provenance), ...(card.completion?.provenance ?? []), ...(card.developer?.provenance ?? []),
      ...(layouts?.square?.provenance ?? []), ...(layouts?.rooms?.provenance ?? []), ...(layouts?.price?.provenance ?? []),
      ...(card.paymentOffer ? [card.paymentOffer.provenance] : []));
    // The shared parser recognizes a quarter substring; require a single complete source quarter before using it.
    const completionDate = card.completion && /^(?:IV|III|II|I|[1-4])\s*(?:квартал|кв\.?|тоқсан)\s*\d{4}\s*(?:г\.?|года|год|жыл)?$/iu.test(card.completion.value) ? parseSourceDate(card.completion.value) : null;
    const dates: NormalizedSourceRecord["dates"] = completionDate && card.completion ? [
      { kind: "planned_completion", ...completionDate, provenance: card.completion.provenance[1]! },
    ] : [];
    const imageCandidates = gallery(complex, document.url);
    const price = typeof complex.priceSquareFrom === "number" && Number.isFinite(complex.priceSquareFrom) && complex.priceSquareFrom >= 0 ? complex.priceSquareFrom : null;
    const textLines = [`Наименование по Krisha: ${name}`, `Город по Krisha: ${region}`,
      ...(address ? [`Адрес по Krisha: ${address}`] : []), ...(state ? [`Статус строительства по Krisha: ${state}`] : []),
      ...(card.developer ? [`${card.developer.label} по Krisha: ${card.developer.value}`] : []),
      ...(price !== null ? [`Заявленная Krisha минимальная цена за м²: ${price} ₸/м²`] : []),
      ...(validPoint ? [`Точка по Krisha (не кадастровый участок): ${longitude}, ${latitude}`] : []),
      ...card.parameters.map(parameter => `${parameter.label} по Krisha: ${parameter.value}`),
      ...(card.completion ? [`${card.completion.label} по Krisha: ${card.completion.value}`] : []),
      ...(layouts?.square ? [`Площадь планировок по Krisha: ${layouts.square.min}–${layouts.square.max} м²`] : []),
      ...(layouts?.rooms ? [`Комнат в планировках по Krisha: ${layouts.rooms.min}–${layouts.rooms.max}`] : []),
      ...(layouts?.price ? [`Цены планировок по Krisha: ${layouts.price.min}–${layouts.price.max} ₸`] : []),
      ...(card.documents.title ? [`Отметка Krisha о документах: ${card.documents.title}`] : []),
      ...card.documents.items.map(item => `Реквизиты по Krisha: ${item}`),
      ...(card.paymentOffer ? [card.paymentOffer.quote] : [])];
    const factualText = textLines.join("\n");
    const sourceReported = { ...complex, documents: card.documents, ...(card.parameters.length ? { parameters: card.parameters } : {}), ...(card.completion ? { completion: card.completion } : {}), ...(card.developer ? { developer: card.developer } : {}),
      ...(card.description ? { advertisingDescription: card.description } : {}) };
    const factual = { nativeId: complex.id, name, region, address, stateText: state, priceSquareFrom: price,
      point: validPoint ? { longitude, latitude, accuracy: "source_reported", kind: "project_point" } : null,
      ...(card.parameters.length ? { parameters: card.parameters } : {}), ...(card.completion ? { completion: card.completion } : {}),
      ...(layouts ? { layouts } : {}),
      ...(card.developer ? { developer: card.developer } : {}),
      ...(card.paymentOffer ? { paymentOffer: card.paymentOffer } : {}),
      documents: { sourceBadge: card.documents.title, sourceItems: card.documents.items } };
    const participants: NormalizedSourceRecord["participants"] = card.developer ? [{ name: card.developer.value, bin: null, role: "developer", provenance: card.developer.provenance[1]! }] : [];
    const publication = publicFactualProjection({ sourceUrl: document.url, text: factualText, dates, participants, fields: factual });
    object(publication.publicProjection).provenance = provenance.filter(entry => entry.sourceUrl === document.url && !entry.locator.includes("complex-docs__text"));
    const readingText = `${factualText}\n\n${card.reading.text}`;
    const readingOffset = factualText.length + 2;
    return { sourceId: "krisha-projects", externalId: nativeId(complex.id), url: fetched.record.url, title: name, kind: "project", fetchedAt: document.fetchedAt,
      ...contentHashes(document.body, { ...sourceReported, readingText },
        { ...factual, photos: complex.photos, layoutsPhotos: complex.layoutsPhotos ?? null, layouts: complex.layouts ?? null, readingText }),
      parserVersion: "krisha-projects-native-5", text: readingText,
      pages: [{ number: 1, text: readingText, fragments: [
        { text: factualText, start: 0, end: factualText.length, locator: `json:window.data.complex;html:.complex-docs;html:${PARAMETER_ROOT};html:${SIDEBAR_ROOT}` },
        ...card.reading.pages[0]!.fragments.map(fragment => ({ ...fragment, start: fragment.start + readingOffset, end: fragment.end + readingOffset })),
      ] }],
      extractionStatus: card.reading.status, dates, participants, geometries, imageCandidates, provenance,
      project: { name, address, stage, externalCityId: nativeId(discovery.city.id), parts: [] },
      identity: { status: target.projectId ? "matched" : "ambiguous", subject: target.projectId ? { type: "project", id: target.projectId } : null, method: "programmatic",
        evidence: provenance.filter(entry => discovery.provenance.includes(entry) || /\.complex\.(?:id|name|region)$/u.test(entry.locator)),
        reasons: ["Имя и город совпадают точно; нативный ID из каталога совпал с ID ссылки выдачи и загруженной карточки. URL получен из выдачи, не из целевого запроса.",
          ...(!target.projectId ? ["Внутренний projectId не задан; нативная карточка не связывается с произвольным внутренним объектом."] : [])] },
      metadata: { sourceReported, namedParticipants: participants, nativeDiscovery: discovery, nativeIdentityVerified: true, sourceDomainStatus: "aggregator_not_official",
        documentsProvenance, contentType: document.contentType, requestedUrl: document.requestedUrl, finalUrl: document.url,
        ...publication, rawPublicDisplay: false },
      warnings: ["Сведения и отметка документов Krisha не являются независимым подтверждением разрешений или законности строительства.",
        "Галерея источника может содержать рендеры; планировки сохранены отдельно и не используются как фотографии фасадов.",
        ...card.reading.warnings,
        ...(!validPoint ? ["В карточке отсутствует допустимая числовая пара map.lat/map.lon; геометрия не выдумывается."] : []),
        ...(!card.documents.title ? ["Блок документов не опубликован; отсутствие блока не означает отсутствие документов."] : [])] };
  },
};
