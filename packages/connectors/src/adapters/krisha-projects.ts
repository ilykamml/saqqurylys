import { load, type CheerioAPI } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText } from "../extraction.js";
import { canonicalJson, canonicalUrl, contentHashes, normalizeText } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { createImageCandidate } from "../image-candidates.js";
import { publicFactualProjection } from "./page.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAdapter, SourceImageCandidate, SourceRecord, SourceTarget } from "../types.js";

const ORIGIN = "https://krisha.kz";
const HOSTS = ["krisha.kz", "www.krisha.kz"];
const LIMITS = { maxBytes: 2 * 1024 * 1024, maxRedirects: 2, timeoutMs: 30_000, minIntervalMs: 1_000, maxUrlLength: 2_048 };
const MAX_CITIES = 1_000;
const MAX_COMPLEXES = 5_000;
const MAX_CARDS = 100;
const MAX_PHOTOS = 500;
const MAX_IMAGE_CANDIDATES = 100;
const COVERAGE = sourceCoverage("Публичный каталог новостроек Krisha: точное название и город, нативные идентификаторы и карточка из выдачи, без угадывания URL.", [
  "Не более одной однозначно совпавшей записи, трех запросов обнаружения и одного запроса карточки; не полный реестр недвижимости.",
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
interface NativeCard { complex: NativeObject; documents: DocumentsBlock; canonicalUrl: string | null }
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

/** Read only a JSON object literal; publisher JavaScript is never evaluated. */
function windowData($: CheerioAPI): NativeObject {
  const scripts = $("script").toArray();
  if (scripts.length > 256) throw new Error("Krisha: превышен предел script-элементов.");
  let result: NativeObject | undefined;
  for (const script of scripts) {
    const source = $(script).text();
    const assignments = /(?:^|[;\r\n])\s*window\.data\s*=\s*/gu;
    for (const match of source.matchAll(assignments)) {
      if (result) throw new Error("Krisha: неоднозначное присваивание window.data.");
      const start = match.index + match[0].length;
      if (source[start] !== "{") throw new Error("Krisha: window.data должен содержать JSON, а не исполняемое выражение.");
      let depth = 0;
      let quoted = false;
      let escaped = false;
      let end = start;
      for (; end < source.length; end += 1) {
        const character = source[end];
        if (quoted) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') quoted = false;
        } else if (character === '"') quoted = true;
        else if (character === "{") depth += 1;
        else if (character === "}" && --depth === 0) { end += 1; break; }
      }
      if (depth !== 0 || quoted || end === start || source.slice(end).trimStart() && !source.slice(end).trimStart().startsWith(";")) throw new Error("Krisha: незавершенный или не-JSON объект window.data.");
      result = object(JSON.parse(source.slice(start, end)));
    }
  }
  if (!result) throw new Error("Krisha: нативный window.data не найден; отсутствие структуры не является пустой выдачей.");
  return result;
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
  if (new URL(url).pathname.split("/")[3] !== city.alias) throw new NativeMatchError("not_found", "Krisha: ссылка карточки принадлежит другому regionAlias.");
  return { url, provenance: [
    { sourceUrl: document.url, locator: "json:window.data.search.ids", quote: canonicalJson(search.ids) },
    { sourceUrl: document.url, locator: `html:.complex-cards--search .complex-card[data-complex-id="${nativeId(complex.id)}"] a.complex-card__main-block`, quote: links.attr("href")! },
    { sourceUrl: document.url, locator: `html:.complex-card[data-complex-id="${nativeId(complex.id)}"]@data-name,data-complex-region`, quote: canonicalJson({ name, region }) },
  ] };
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
  return { complex, documents: { title, text: text(blocks.find(".complex-docs__text").text()), items: items.map(item => normalizeText($(item).text())).filter(Boolean) },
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

export const krishaProjectsAdapter: SourceAdapter = {
  id: "krisha-projects",
  name: "Krisha, каталог жилых комплексов",
  capabilities: adapterCapabilities({ transports: ["http", "json", "html"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "not_confirmed", note: "Только фактическая проекция с атрибуцией. Права на исходный HTML, рекламные тексты и фотографии не подтверждены." },
    limits: LIMITS, limitations: COVERAGE.limitations }),

  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const name = input.target?.projectName ?? input.query;
    const city = input.target?.city ?? input.region?.name;
    if (!name?.trim() || !city?.trim()) return failedDiscovery(sourceAccess("needs_configuration", "Для Krisha требуются название ЖК и город; заранее известный URL не нужен."), COVERAGE);
    if (name.length > 2_000 || city.length > 200 || (input.target?.projectAliases?.length ?? 0) > 100 || input.cursor !== undefined || input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1)) {
      return failedDiscovery(sourceAccess("error", "Krisha: некорректный или превышающий ограничения запрос; постраничный перебор не поддерживается."), COVERAGE);
    }
    const target: SourceTarget = { ...input.target, projectName: name.trim(), city: cityName(city) };
    const names = targetNames(target);
    if (!names.size) return failedDiscovery(sourceAccess("needs_configuration", "Krisha: требуется собственное название ЖК, а не только обозначение «ЖК»."), COVERAGE);
    const http = context?.http ?? defaultHttpClient;
    const options = { allowedHosts: HOSTS, limits: LIMITS, signal: context?.signal };
    const cityUrl = new URL("/region/ajaxAutocomplete", ORIGIN);
    cityUrl.searchParams.set("query", cityAliases(target.city)[0] ?? target.city!);
    try {
      const cities = await http.request(cityUrl.toString(), { ...options, acceptedMediaTypes: ["application/json"], headers: { "x-requested-with": "XMLHttpRequest" } });
      if (cities.access.status !== "available") return failedDiscovery(cities.access, COVERAGE);
      const cityDocument = requireDocument(cities);
      const cityRows = jsonRows(cityDocument, MAX_CITIES);
      if (cityRows.some(row => !text(row.name) || typeof row.type !== "string")) throw new Error("Krisha: изменилась структура autocomplete.");
      const matchingCities = cityRows.filter(row => row.type === "city" && sameCity(String(row.name), target.city!)).map(nativeCity).filter(row => row.hasComplexes);
      if (!matchingCities.length) throw new NativeMatchError("not_found", "Krisha: точный город с каталогом новостроек не найден.");
      if (matchingCities.length !== 1) throw new NativeMatchError("needs_user_action", "Krisha: несколько точных городов; regionAlias не выбирается произвольно.");
      const nativeRegion = matchingCities[0]!;
      const listUrl = new URL("/complex/ajaxGetComplexesList", ORIGIN);
      listUrl.searchParams.set("regionAlias", nativeRegion.alias);
      const list = await http.request(listUrl.toString(), { ...options, acceptedMediaTypes: ["application/json"], headers: { "x-requested-with": "XMLHttpRequest" } });
      if (list.access.status !== "available") return failedDiscovery(list.access, COVERAGE);
      const listDocument = requireDocument(list);
      const rows = jsonRows(listDocument, MAX_COMPLEXES).map(nativeComplex);
      const matches = rows.map((row, index) => ({ row, index })).filter(({ row }) => names.has(nameKey(row.value)));
      if (!matches.length) throw new NativeMatchError("not_found", "Krisha: точное название ЖК в выбранном городе не найдено; другие очереди не подменяют объект.");
      if (matches.length !== 1) throw new NativeMatchError("needs_user_action", "Krisha: название совпадает с несколькими нативными записями; объект не подтвержден.");
      const { row: complex, index } = matches[0]!;
      const searchUrl = new URL("/complex/search", ORIGIN);
      searchUrl.searchParams.set("regionAlias", nativeRegion.alias);
      searchUrl.searchParams.set("mapComplexId", nativeId(complex.key));
      const search = await http.request(searchUrl.toString(), { ...options, acceptedMediaTypes: ["text/html", "application/xhtml+xml"] });
      if (search.access.status !== "available") return failedDiscovery(search.access, COVERAGE);
      const found = searchCard(requireDocument(search), nativeRegion, complex);
      const discovery: NativeDiscovery = { city: nativeRegion, complex, cityUrl: cityDocument.url, listUrl: listDocument.url, searchUrl: search.document!.url, cardUrl: found.url,
        provenance: [
          { sourceUrl: cityDocument.url, locator: `json:$[${cityRows.indexOf(nativeRegion)}]`, quote: canonicalJson(nativeRegion) },
          { sourceUrl: listDocument.url, locator: `json:$[${index}]`, quote: canonicalJson(complex) },
          ...found.provenance,
        ] };
      return { access: search.access, records: [{ externalId: nativeId(complex.id), url: found.url, title: complex.value, kind: "project", data: { target, krishaDiscovery: discovery } }], coverage: COVERAGE };
    } catch (error) { return failedDiscovery(failure(error), COVERAGE); }
  },

  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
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
    for (const key of ["id", "name", "region", "address", "stateText", "priceSquareFrom"] as const) if (complex[key] !== undefined && complex[key] !== null) field(key, complex[key]);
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
    const imageCandidates = gallery(complex, document.url);
    const price = typeof complex.priceSquareFrom === "number" && Number.isFinite(complex.priceSquareFrom) && complex.priceSquareFrom >= 0 ? complex.priceSquareFrom : null;
    const textLines = [`Наименование по Krisha: ${name}`, `Город по Krisha: ${region}`,
      ...(address ? [`Адрес по Krisha: ${address}`] : []), ...(state ? [`Статус строительства по Krisha: ${state}`] : []),
      ...(price !== null ? [`Заявленная Krisha минимальная цена за м²: ${price} ₸/м²`] : []),
      ...(validPoint ? [`Точка по Krisha (не кадастровый участок): ${longitude}, ${latitude}`] : []),
      ...(card.documents.title ? [`Отметка Krisha о документах (не самостоятельная юридическая проверка): ${card.documents.title}`] : []),
      ...card.documents.items.map(item => `Реквизиты по Krisha (не самостоятельная юридическая проверка): ${item}`)];
    const factualText = textLines.join("\n");
    const sourceReported = { ...complex, documents: card.documents };
    const factual = { nativeId: complex.id, name, region, address, stateText: state, priceSquareFrom: price,
      point: validPoint ? { longitude, latitude, accuracy: "source_reported", kind: "project_point" } : null,
      documents: { sourceBadge: card.documents.title, sourceItems: card.documents.items, independentLegalVerification: false } };
    const publication = publicFactualProjection({ sourceUrl: document.url, text: factualText, dates: [], participants: [], fields: factual });
    object(publication.publicProjection).provenance = provenance.filter(entry => entry.sourceUrl === document.url && !entry.locator.includes("complex-docs__text"));
    return { sourceId: "krisha-projects", externalId: nativeId(complex.id), url: fetched.record.url, title: name, kind: "project", fetchedAt: document.fetchedAt,
      ...contentHashes(document.body, sourceReported, { ...factual, photos: complex.photos, layoutsPhotos: complex.layoutsPhotos ?? null, layouts: complex.layouts ?? null }),
      parserVersion: "krisha-projects-native-1", text: factualText,
      pages: [{ number: 1, text: factualText, fragments: [{ text: factualText, start: 0, end: factualText.length, locator: "json:window.data.complex;html:.complex-docs" }] }],
      extractionStatus: "ready", dates: [], participants: [], geometries, imageCandidates, provenance,
      project: { name, address, stage, externalCityId: nativeId(discovery.city.id), parts: [] },
      identity: { status: target.projectId ? "matched" : "ambiguous", subject: target.projectId ? { type: "project", id: target.projectId } : null, method: "programmatic",
        evidence: provenance.filter(entry => discovery.provenance.includes(entry) || /\.complex\.(?:id|name|region)$/u.test(entry.locator)),
        reasons: ["Имя и город совпадают точно; нативный ID из каталога совпал с ID ссылки выдачи и загруженной карточки. URL получен из выдачи, не из целевого запроса.",
          ...(!target.projectId ? ["Внутренний projectId не задан; нативная карточка не связывается с произвольным внутренним объектом."] : [])] },
      metadata: { sourceReported, nativeDiscovery: discovery, nativeIdentityVerified: true, sourceDomainStatus: "aggregator_not_official", independentLegalVerification: false,
        documentsProvenance, contentType: document.contentType, requestedUrl: document.requestedUrl, finalUrl: document.url,
        ...publication, rawPublicDisplay: false },
      warnings: ["Сведения и отметка документов Krisha не являются независимым подтверждением разрешений или законности строительства.",
        "Галерея источника может содержать рендеры; планировки сохранены отдельно и не используются как фотографии фасадов.",
        ...(!validPoint ? ["В карточке отсутствует допустимая числовая пара map.lat/map.lon; геометрия не выдумывается."] : []),
        ...(!card.documents.title ? ["Блок документов не опубликован; отсутствие блока не означает отсутствие документов."] : [])] };
  },
};
