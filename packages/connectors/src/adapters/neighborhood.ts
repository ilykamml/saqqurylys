import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { contentHashes, normalizeText, sha256 } from "../hash.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceRecord, SourceTarget } from "../types.js";
import { enrichInstitutionPhotos, publicInstitutionPhoto, type InstitutionPhoto } from "./institution-photos.js";

export type NeighborhoodCategory = "school" | "hospital" | "social_construction";
export interface NeighborhoodPlace {
  id: string;
  category: NeighborhoodCategory;
  name: string;
  address: string | null;
  point: [number, number] | null;
  distanceMeters: number | null;
  sourceUrl: string;
  sourceName: string;
  /** Publisher metadata modification, not an institution event or a current-state assertion. */
  sourceUpdatedAt: string | null;
  observedAt: string;
  details: Record<string, string | number>;
  /** Optional saved institution media, not a project gallery image or an institution existence assertion. */
  photo?: InstitutionPhoto;
}
export interface NeighborhoodGroup {
  category: NeighborhoodCategory;
  status: "available" | "not_collected" | "unavailable";
  /** Actual saved observation time, never the publisher's metadata date. */
  updatedAt: string | null;
  places: NeighborhoodPlace[];
}
export interface ProjectNeighborhood {
  projectId: string;
  center: [number, number] | null;
  radiusMeters: number;
  groups: NeighborhoodGroup[];
}
interface DatasetSnapshot {
  datasetId: string;
  sourceName: string;
  selectedVersion: string | null;
  latestPublishedVersion: string | null;
  metadataUrl: string | null;
  versionCatalogueUrl: string;
  sourceModifiedAt: string | null;
  sourceAsOf: null;
  staleSnapshot: false;
  status: "available" | "unavailable";
  accessStatus: SourceAccess["status"];
  message: string;
  returnedRows: number;
  relevantRows: number;
  missingCoordinates: number;
  truncated: boolean;
  queryUrls: string[];
}
export interface NeighborhoodCapture {
  schemaVersion: 1;
  relation: "project_surroundings";
  projectIdentityClaim: false;
  projectId: string;
  city: string;
  center: [number, number] | null;
  radiusMeters: number;
  category: NeighborhoodCategory;
  status: "available" | "unavailable";
  observedAt: string;
  places: NeighborhoodPlace[];
  datasets: DatasetSnapshot[];
  coverageComplete: false;
  limitations: string[];
}
interface Definition {
  dataset: string;
  category: NeighborhoodCategory;
  name: string;
  fields: Record<string, RegExp>;
  details: Record<string, string>;
}
interface Candidate { place: NeighborhoodPlace; dispatchDate: string | null; provenance: Provenance[]; photoSources: string[] }
interface Acquired { snapshot: DatasetSnapshot; candidates: Candidate[]; raw: unknown[] }
interface TargetArea { target: SourceTarget; center: [number, number] | null; radiusMeters: number; city: string; aliases: string[] }
const ORIGIN = "https://data.egov.kz";
export const NEIGHBORHOOD_DEFAULT_RADIUS_METERS = 2_000;
export const NEIGHBORHOOD_MAX_RADIUS_METERS = 5_000;
export const NEIGHBORHOOD_CATEGORIES: readonly NeighborhoodCategory[] = ["school", "hospital", "social_construction"];
const PAGE_SIZE = 100;
const MAX_ROWS_PER_DATASET = 300;
const DEADLINE_MS = 90_000;
const LIMITS = { maxBytes: 1024 * 1024, maxRedirects: 0, timeoutMs: 20_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
const COVERAGE = sourceCoverage("Официальные открытые наборы data.egov.kz об окружении заданного ЖК: государственные и частные школы, государственные больницы и социальное строительство.", [
  "Неполная историческая публикация, не инвентаризация всех учреждений и не заключение о риске ЖК; детские сады не проверены.",
  "Сначала ограниченный запрос города на сервере, затем точная проверка города и расстояния по сфере; это не пеший маршрут.",
  "Не более 300 строк каждого набора, 100 строк на страницу и 90 секунд на сбор. Отсутствие строки не означает отсутствие учреждения.",
  "Дата изменения метаданных не подтверждает актуальность учреждения; плановый срок соцобъекта не доказывает его ввод.",
  "Внешние изображения ищутся дополнительно: до 5 ближайших школ и 5 больниц, 32 запроса и 25 секунд. Проверяется город и точный адрес; неописанное изображение не публикуется, отсутствие фото ничего не говорит о наличии учреждения.",
]);
const schoolFields = { area_name: /^Наименование .*(?:города|населенного)/iu, address: /^Адрес /iu, lat: /^Широта/iu, long: /^Долгота/iu,
  education_: /^Тип /iu, student_co: /^Количество обучающихся/iu, establish_: /^Дата основания/iu };
const commonRegionalFields = { idrow: /^id БД$/iu, rep_period: /^Отчетный период$/iu, date_of_dispatch: /^Дата отправки$/iu, geoposition: /^Геопозиция$/iu };
const DEFINITIONS: readonly Definition[] = [
  { dataset: "state_schools", category: "school", name: "data.egov.kz — государственные школы", fields: schoolFields,
    details: { education_: "Профиль обучения", student_co: "Учащихся", establish_: "Дата основания (исходное значение)" } },
  { dataset: "private_schools", category: "school", name: "data.egov.kz — частные школы", fields: schoolFields,
    details: { education_: "Профиль обучения", student_co: "Учащихся", establish_: "Дата основания (исходное значение)" } },
  { dataset: "pgb_vko", category: "hospital", name: "data.egov.kz — государственные больницы ВКО", fields: { ...commonRegionalFields,
    name_ru: /^Наименование больницы на русском/iu, address_ru: /^Адрес месторасположения/iu, address_kz: /^Адрес месторасположения/iu,
    types_of_services_ru: /^Виды услуг/iu, number_of_beds: /^Количество койко-мест/iu, working_hours_ru: /^Режим работы/iu, travel_by_bus: /^Проезд автобусными/iu },
    details: { types_of_services_ru: "Медицинские услуги", number_of_beds: "Коек", working_hours_ru: "Режим работы", travel_by_bus: "Автобусные маршруты", rep_period: "Отчетный период", date_of_dispatch: "Дата публикации строки" } },
  { dataset: "dososn_vko", category: "social_construction", name: "data.egov.kz — социальное строительство ВКО", fields: { ...commonRegionalFields,
    // The publisher reverses the language labels; keep the actual named source fields, without claiming their language.
    name_ru: /^Наименование объекта на (?:казахском|русском)/iu, location_ru: /^Адрес месторасположения/iu,
    city_ru: /^Город\/район/iu, city_kz: /^Город\/район/iu, start_of_construction: /^Начало строительства$/iu,
    planned_date: /^Планируемая дата эксплуатации$/iu, construction_area: /^Площадь строительства$/iu,
    customer_ru: /^Заказчик на русском/iu, construction_company_ru: /^Строительная компания \(подрядная организация\)/iu },
    details: { customer_ru: "Заказчик", construction_company_ru: "Подрядчик", start_of_construction: "Начало строительства", planned_date: "Плановый срок", construction_area: "Площадь строительства", rep_period: "Отчетный период", date_of_dispatch: "Дата публикации строки" } },
];
const DETAIL_LABELS: Record<string, true> = Object.fromEntries([...DEFINITIONS.flatMap(definition => Object.values(definition.details)), "Тип школы", "Город", "Набор данных", "Версия набора", "Охват", "Ограничения", "Дата публикации строки (ISO)", "Повторные строки"].map(label => [label, true]));

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function scalar(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return normalizeText(value);
  return typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}
/** Institutional projections fail closed on embedded contacts, personal identifiers and private filesystem addresses. */
function institutionalText(value: unknown, maxLength = 1_500): string | null {
  const text = scalar(value);
  if (!text || text.length > maxLength || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)
    || /[\w.+-]+@[\w.-]+\.[a-z]{2,}|ИИН|\b(?:IIN|e-?mail|director|chairman)\b|ФИО|директор|руководител|телефон|тел\s*[:.]|(?:\d[ ()+.-]*){10,12}/iu.test(text)
    || /(?:file:\/\/|\/(?:home|tmp|storage|private)\/|[a-z]:\\)/iu.test(text)) return null;
  return text;
}
/** Only explicit finite GeoJSON-order coordinates are accepted; no geocoding or coordinate swapping. */
export function neighborhoodPoint(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(coordinate => typeof coordinate === "number" && Number.isFinite(coordinate))
    || Math.abs(value[0]) > 180 || Math.abs(value[1]) > 90) return null;
  return [value[0], value[1]];
}
/** Great-circle metres on the IUGG mean Earth radius; filtering uses the unrounded result. */
export function neighborhoodDistanceMeters(a: [number, number], b: [number, number]): number {
  const radians = Math.PI / 180;
  const latitude = (b[1] - a[1]) * radians;
  const longitude = (b[0] - a[0]) * radians;
  const haversine = Math.sin(latitude / 2) ** 2 + Math.cos(a[1] * radians) * Math.cos(b[1] * radians) * Math.sin(longitude / 2) ** 2;
  const bounded = Math.max(0, Math.min(1, haversine));
  return 6_371_008.8 * 2 * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded));
}
function canonicalCity(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/^(?:г|город)\s+/u, "").replace(/\s+(?:г а|қ ә|қ|қаласы|городская администрация)$/u, "").trim();
}
function cityMatches(value: unknown, aliases: string[], address = false): boolean {
  const text = scalar(value);
  if (!text) return false;
  const cities = new Set(aliases.map(canonicalCity));
  return (address ? text.split(",").slice(0, 3) : [text]).some(part => cities.has(canonicalCity(part)));
}
/** The dataset's labelled string coordinates use both decimal commas and dots. Unlabelled pairs are not guessed. */
function rowPoint(row: Record<string, unknown>, definition: Definition): [number, number] | null {
  if (definition.category === "school") {
    const latitude = scalar(row.lat);
    const longitude = scalar(row.long);
    if (!latitude || !longitude || !/^-?\d+(?:[.,]\d+)?$/.test(latitude) || !/^-?\d+(?:[.,]\d+)?$/.test(longitude)) return null;
    return neighborhoodPoint([Number(longitude.replace(",", ".")), Number(latitude.replace(",", "."))]);
  }
  const labelled = /^\s*широта\s*:\s*(-?\d+(?:[.,]\d+)?)\s+долгота\s*:\s*(-?\d+(?:[.,]\d+)?)\s*$/iu.exec(scalar(row.geoposition) ?? "");
  return labelled ? neighborhoodPoint([Number(labelled[2]!.replace(",", ".")), Number(labelled[1]!.replace(",", "."))]) : null;
}
function nativeDispatchDate(value: unknown): string | null {
  const text = scalar(value);
  if (!text) return null;
  // Audited v2 rows use US slashes (12/31/2025, 05/23/2022), while dotted dates are day-first.
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return parseSourceDate(slash ? `${slash[3]}-${slash[1]!.padStart(2, "0")}-${slash[2]!.padStart(2, "0")}` : text)?.value ?? null;
}
/** Read-time and normalize-time allowlist: persisted metadata never becomes an unchecked public JSON dump. */
export function publicNeighborhoodPlace(value: unknown, category: NeighborhoodCategory, center: [number, number] | null, radiusMeters: number, observedAt: string): NeighborhoodPlace | null {
  if (!object(value) || value.category !== category || typeof value.id !== "string" || !/^neighborhood-[a-z_]+-[a-f\d]{24}$/.test(value.id)) return null;
  const name = institutionalText(value.name, 800);
  const address = institutionalText(value.address, 800);
  let definition: Definition | undefined;
  try {
    const url = new URL(String(value.sourceUrl));
    definition = DEFINITIONS.find(item => item.dataset === url.searchParams.get("index") && item.category === category);
    if (!definition || url.origin !== ORIGIN || url.pathname !== "/datasets/view" || url.username || url.password || [...url.searchParams.keys()].some(key => key !== "index")) return null;
  } catch { return null; }
  if (!name) return null;
  const point = neighborhoodPoint(value.point);
  const distance = center && point ? neighborhoodDistanceMeters(center, point) : null;
  if (distance !== null && distance > radiusMeters || center && !point && category === "school" || !point && !address) return null;
  const details: Record<string, string | number> = {};
  if (object(value.details)) for (const [key, detail] of Object.entries(value.details)) {
    if (!Object.hasOwn(DETAIL_LABELS, key)) continue;
    const safe = institutionalText(detail);
    if (safe !== null) details[key] = typeof detail === "number" ? detail : safe;
  }
  const place: NeighborhoodPlace = { id: value.id, category, name, address, point, distanceMeters: distance === null ? null : Math.round(distance),
    sourceUrl: `${ORIGIN}/datasets/view?index=${definition.dataset}`, sourceName: definition.name,
    sourceUpdatedAt: typeof value.sourceUpdatedAt === "string" && parseSourceDate(value.sourceUpdatedAt)?.precision === "instant" ? value.sourceUpdatedAt : null,
    observedAt, details };
  const photo = publicInstitutionPhoto(value.photo, place);
  return photo ? { ...place, photo } : place;
}
function redactor(key: string): (value: string) => string {
  const encoded = new URLSearchParams({ apiKey: key }).toString().slice("apiKey=".length);
  const variants = [...new Set([key, encodeURIComponent(key), encoded, JSON.stringify(key).slice(1, -1)].flatMap(value => [value, value.replace(/%[A-F\d]{2}/g, part => part.toLowerCase())]))].filter(Boolean).sort((a, b) => b.length - a.length);
  return value => variants.reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), value);
}
class NeighborhoodFailure extends Error {
  constructor(readonly access: SourceAccess) { super(access.message); }
}
async function request(url: URL, context: ConnectorContext, authenticated = false, html = false): Promise<FetchedDocument> {
  const redact = redactor(context.credentials!.apiKey!.trim());
  const transport = new URL(url);
  if (authenticated) transport.searchParams.set("apiKey", context.credentials!.apiKey!.trim());
  let result: HttpResult;
  try {
    result = await (context.http ?? defaultHttpClient).request(transport.toString(), { allowedHosts: ["data.egov.kz"], acceptedMediaTypes: html ? ["text/html", "application/xhtml+xml"] : ["application/json"], limits: LIMITS, signal: context.signal });
  } catch (error) { throw new NeighborhoodFailure(sourceAccess("error", redact(error instanceof Error ? error.message : "Neighborhood request failed"))); }
  if (!result.document || result.access.status !== "available") throw new NeighborhoodFailure({ ...result.access, message: redact(result.access.message),
    ...(result.access.action ? { action: redact(result.access.action) } : {}), ...(result.access.status === "available" ? { status: "error" as const } : {}) });
  const document = result.document;
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "etag", "last-modified"]) if (document.headers[name]) headers[name] = redact(document.headers[name]!);
  return { ...document, body: new TextEncoder().encode(redact(decodeText(document.body))), url: url.toString(), requestedUrl: url.toString(), headers,
    contentType: redact(document.contentType), ...(document.filename ? { filename: redact(document.filename) } : {}) };
}
function parseJson(document: FetchedDocument): unknown {
  try { return JSON.parse(decodeText(document.body)); } catch { throw new Error("Neighborhood source returned malformed JSON"); }
}
function targetArea(input: DiscoveryInput, context: ConnectorContext): TargetArea {
  const target = sourceTargetFromRecord({ externalId: "target", url: ORIGIN, data: { target: input.target } });
  if (!target?.projectId || !target.city || target.city.length > 120) throw new Error("Нужны target.projectId и подтвержденный target.city; точка берется только из target.point или externalIds.geometry.");
  let center = neighborhoodPoint(target.point);
  const geometryValue = input.externalIds?.geometry;
  if (!center && geometryValue !== undefined) {
    const geometry: unknown = typeof geometryValue === "string" ? JSON.parse(geometryValue) : null;
    if (!object(geometry) || geometry.type !== "Point" || !(center = neighborhoodPoint(geometry.coordinates))) throw new Error("externalIds.geometry должен содержать действительную GeoJSON Point из источника.");
  }
  const radius = Number(input.externalIds?.radiusMeters ?? context.settings?.radiusMeters ?? NEIGHBORHOOD_DEFAULT_RADIUS_METERS);
  if (!Number.isFinite(radius) || radius < 100 || radius > NEIGHBORHOOD_MAX_RADIUS_METERS) throw new Error("Радиус окружения должен быть от 100 до 5000 метров.");
  return { target: { ...target, ...(center ? { point: center } : {}) }, center, radiusMeters: Math.trunc(radius), city: target.city, aliases: cityAliases(target.city) };
}
function queryFor(definition: Definition, city: string, aliases: string[]): Record<string, unknown> {
  // The regional city column rejects a multi-alias bool query with HTTP 500; its published Russian city uses this form.
  if (definition.category === "social_construction") return { match: { city_ru: `Г.${(aliases[0] ?? city).toUpperCase()}` } };
  const variants = [...new Set([...aliases, city])];
  const should = variants.map(alias => definition.category === "hospital" ? { match_phrase: { address_ru: alias } }
    : { match: { area_name: alias } });
  return { bool: { should, minimum_should_match: 1 } };
}
async function acquire(definition: Definition, area: TargetArea, context: ConnectorContext): Promise<Acquired> {
  const catalogueUrl = new URL(`${ORIGIN}/datasets/view`);
  catalogueUrl.searchParams.set("index", definition.dataset);
  const snapshot: DatasetSnapshot = { datasetId: definition.dataset, sourceName: definition.name, selectedVersion: null, latestPublishedVersion: null, metadataUrl: null,
    versionCatalogueUrl: catalogueUrl.toString(), sourceModifiedAt: null, sourceAsOf: null, staleSnapshot: false, status: "unavailable", accessStatus: "unavailable", message: "Сбор не завершен.", returnedRows: 0, relevantRows: 0, missingCoordinates: 0, truncated: false, queryUrls: [] };
  const raw: unknown[] = [];
  const candidates = new Map<string, Candidate>();
  try {
    context.signal?.throwIfAborted();
    const catalogue = await request(catalogueUrl, context, false, true);
    const $ = load(decodeText(catalogue.body));
    const versions = [...new Set($(".version[type]").toArray().map(node => $(node).attr("type")!).filter(version => /^v[1-9]\d{0,6}$/.test(version)))].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
    if (!versions.length || versions.length > 32) throw new Error("Источник не публикует ограниченный распознаваемый список версий.");
    // Always query the latest published version. A city's empty result never revives an older snapshot.
    snapshot.selectedVersion = snapshot.latestPublishedVersion = versions[0]!;
    const metadataUrl = new URL(`${ORIGIN}/meta/${definition.dataset}/${snapshot.selectedVersion}`);
    snapshot.metadataUrl = metadataUrl.toString();
    const metadataDocument = await request(metadataUrl, context);
    const metadata = parseJson(metadataDocument);
    raw.push({ url: metadataDocument.url, response: metadata });
    if (!object(metadata) || metadata.apiUri !== definition.dataset || !object(metadata.fields)) throw new Error("Метаданные относятся к другому набору или не содержат схему.");
    for (const [field, label] of Object.entries(definition.fields)) {
      const column = metadata.fields[field];
      if (!object(column) || typeof column.labelRu !== "string" || !label.test(normalizeText(column.labelRu)) || !/^(?:String|Int|Integer|Long|Double|Float|Number|Date)$/i.test(String(column.type))) throw new Error(`Не подтверждена институциональная семантика поля ${definition.dataset}.${field}.`);
    }
    const websiteFields = Object.entries(metadata.fields).flatMap(([field, column]) => object(column) && column.type === "String" && typeof column.labelRu === "string"
      && /^(?:Официальный сайт|Веб-сайт|Интернет-сайт|Сайт)(?: (?:организации|учреждения|школы|больницы))?$/iu.test(normalizeText(column.labelRu)) ? [field] : []).slice(0, 2);
    const modified = scalar(metadata.modifiedDate);
    if (modified && parseSourceDate(modified)?.precision !== "instant") throw new Error("Некорректная дата изменения метаданных.");
    snapshot.sourceModifiedAt = modified;
    const seenRows = new Set<string>();
    for (let from = 0; from < MAX_ROWS_PER_DATASET; from += PAGE_SIZE) {
      context.signal?.throwIfAborted();
      const url = new URL(`${ORIGIN}/api/v4/${definition.dataset}/${snapshot.selectedVersion}`);
      // Hospital id sorting returns HTTP 500 at the publisher; the bounded native order is retained there.
      url.searchParams.set("source", JSON.stringify({ size: PAGE_SIZE, from, ...(definition.category !== "hospital" ? { sort: [{ id: "asc" }] } : {}), query: queryFor(definition, area.city, area.aliases) }));
      const document = await request(url, context, true);
      const rows = parseJson(document);
      if (!Array.isArray(rows) || rows.length > PAGE_SIZE || rows.some(row => !object(row))) throw new Error("Источник должен вернуть ограниченный массив строк, а не ответ об ошибке.");
      snapshot.queryUrls.push(url.toString());
      raw.push({ url: document.url, response: rows });
      snapshot.returnedRows += rows.length;
      for (const row of rows as Record<string, unknown>[]) {
        const rowId = scalar(row.id);
        if (!rowId || !/^[\p{L}\p{N}_-]{1,80}$/u.test(rowId)) throw new Error("Строка источника не имеет допустимого идентификатора.");
        if (seenRows.has(rowId)) throw new Error("Пагинация источника повторяет строки; полнота ограниченной выборки не подтверждена.");
        seenRows.add(rowId);
        const address = institutionalText(row[definition.category === "school" ? "address" : definition.category === "hospital" ? "address_ru" : "location_ru"], 800);
        const inCity = definition.category === "school" ? cityMatches(row.area_name, area.aliases)
          : definition.category === "social_construction" ? cityMatches(row.city_ru, area.aliases) || cityMatches(row.city_kz, area.aliases)
            : cityMatches(row.address_ru, area.aliases, true) || cityMatches(row.address_kz, area.aliases, true);
        if (!inCity) continue;
        const point = rowPoint(row, definition);
        if (!point) { snapshot.missingCoordinates += 1; if (definition.category === "school" && area.center) continue; }
        const distance = area.center && point ? neighborhoodDistanceMeters(area.center, point) : null;
        const schoolType = definition.dataset === "private_schools" ? "Частная школа" : "Государственная школа";
        const name = definition.category === "school" ? schoolType : institutionalText(row.name_ru, 800) ?? (definition.category === "hospital" ? "Государственная больница" : "Социальное строительство");
        if (!point && !address) continue;
        const details: Record<string, string | number> = { "Город": area.city, "Набор данных": definition.dataset, "Версия набора": snapshot.selectedVersion! };
        if (!area.center || !point) details["Охват"] = "Городская выборка";
        for (const [field, label] of Object.entries(definition.details)) {
          const value = institutionalText(row[field]);
          if (value !== null) details[label] = /^(?:student_co|number_of_beds)$/.test(field) && /^\d{1,6}$/.test(value) ? Number(value) : value;
        }
        if (definition.category === "school") details["Тип школы"] = schoolType;
        const dispatchDate = definition.category === "school" ? null : nativeDispatchDate(row.date_of_dispatch);
        if (dispatchDate) details["Дата публикации строки (ISO)"] = dispatchDate;
        const institutionId = definition.category === "school" ? rowId : scalar(row.idrow);
        const stableKey = institutionId && /^[\p{L}\p{N}_-]{1,80}$/u.test(institutionId) ? institutionId : `${canonicalCity(name)}|${canonicalCity(address ?? "")}`;
        const id = `neighborhood-${definition.dataset}-${sha256(stableKey).slice(0, 24)}`;
        const provenance = Object.keys(definition.fields).flatMap(field => {
          const quote = point && /^(?:lat|long|geoposition)$/.test(field) ? scalar(row[field]) : institutionalText(row[field]);
          return quote ? [{ sourceUrl: document.url, locator: `json:$[id=${rowId}].${field}`, quote }] : [];
        });
        const photoSources = websiteFields.flatMap(field => { const value = scalar(row[field]); return value && value.length <= 2_048 ? [value] : []; });
        const candidate: Candidate = { dispatchDate, provenance, photoSources, place: { id, category: definition.category, name, address, point,
          distanceMeters: distance === null ? null : Math.round(distance), sourceUrl: catalogueUrl.toString(), sourceName: definition.name, sourceUpdatedAt: modified, observedAt: document.fetchedAt, details } };
        const previous = candidates.get(stableKey);
        if (previous) {
          const selected = dispatchDate && (!previous.dispatchDate || dispatchDate > previous.dispatchDate) ? candidate : previous;
          selected.place.details["Повторные строки"] = Number(previous.place.details["Повторные строки"] ?? 1) + 1;
          candidates.set(stableKey, selected);
        } else candidates.set(stableKey, candidate);
      }
      if (rows.length < PAGE_SIZE) break;
      if (from + PAGE_SIZE === MAX_ROWS_PER_DATASET) snapshot.truncated = true;
    }
    snapshot.status = "available";
    snapshot.accessStatus = "available";
    snapshot.message = snapshot.returnedRows ? "Получена ограниченная городом публикация; полнота и текущее состояние не устанавливаются." : "В последней версии нет строк по городскому запросу; отсутствие учреждений этим не установлено.";
  } catch (error) {
    const access = error instanceof NeighborhoodFailure ? error.access : sourceAccess("error", error instanceof Error ? error.message : "Сбор окружения не завершен.");
    snapshot.accessStatus = access.status;
    snapshot.message = redactor(context.credentials!.apiKey!.trim())(access.message);
    snapshot.truncated = snapshot.returnedRows > 0;
  }
  // Resolve repeated native institution IDs before radius filtering: an old nearby coordinate must not revive a relocated row.
  const relevant = [...candidates.values()].filter(candidate => !area.center || !candidate.place.point
    || neighborhoodDistanceMeters(area.center, candidate.place.point) <= area.radiusMeters);
  snapshot.relevantRows = relevant.length;
  return { snapshot, candidates: relevant, raw };
}

export const neighborhoodAdapter: SourceAdapter = {
  id: "neighborhood-data",
  name: "data.egov.kz — окружение ЖК",
  capabilities: adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: COVERAGE.description, limits: LIMITS,
    rights: { status: "official_documents", note: "Только фактическая институциональная проекция с атрибуцией; полные ответы приватны, контакты и персональные поля не публикуются. Изображения учреждений — отдельные внешние ссылки с происхождением, не лицензия на копирование и не изображения ЖК." }, limitations: COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context: ConnectorContext = {}): Promise<DiscoveryResult> {
    if (!context.credentials?.apiKey?.trim()) return failedDiscovery(sourceAccess("needs_authentication", "Нужен настроенный DATA_EGOV_API_KEY.", { action: `${ORIGIN}/profile/apikeylist` }), COVERAGE);
    let area: TargetArea;
    try { area = targetArea(input, context); }
    catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Не установлена география цели."), COVERAGE); }
    const deadline = AbortSignal.timeout(DEADLINE_MS);
    const scopedContext = { ...context, signal: context.signal ? AbortSignal.any([context.signal, deadline]) : deadline };
    const acquired: Acquired[] = [];
    for (const definition of DEFINITIONS) acquired.push(await acquire(definition, area, scopedContext));
    // Optional media uses its own small deadline after registry facts have been secured.
    // Any failure retains every institution and the original dataset/publication status.
    const photos = await enrichInstitutionPhotos(acquired.flatMap(result => result.candidates.map(candidate => candidate.photoSources.length
      ? { ...candidate.place, photoSources: candidate.photoSources } : candidate.place)), context).catch(() => new Map<string, InstitutionPhoto>());
    const observedAt = new Date().toISOString();
    const records = NEIGHBORHOOD_CATEGORIES.map(category => {
      const results = acquired.filter(result => DEFINITIONS.find(definition => definition.dataset === result.snapshot.datasetId)!.category === category);
      const limitations = [...COVERAGE.limitations, ...results.flatMap(result => [
        `${result.snapshot.datasetId}/${result.snapshot.selectedVersion ?? "unknown"}: метаданные ${result.snapshot.sourceModifiedAt ?? "без даты"}; ${result.snapshot.message}`,
        ...(result.snapshot.truncated ? [`${result.snapshot.datasetId}: выборка прервана или достигла лимита; охват частичный.`] : []),
        ...(result.snapshot.missingCoordinates ? [`${result.snapshot.datasetId}: ${result.snapshot.missingCoordinates} городских строк без проверяемых координат.`] : []),
      ])];
      const places = results.flatMap(result => result.candidates.map(candidate => ({ ...candidate.place, observedAt,
        ...(photos.has(candidate.place.id) ? { photo: photos.get(candidate.place.id)! } : {}) })))
        .sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.id.localeCompare(b.id));
      // Partial positive facts remain usable; an empty capture is valid only when every dataset succeeded.
      const capture: NeighborhoodCapture = { schemaVersion: 1, relation: "project_surroundings", projectIdentityClaim: false, projectId: area.target.projectId!, city: area.city,
        center: area.center, radiusMeters: area.radiusMeters, category, status: places.length || results.every(result => result.snapshot.status === "available") ? "available" : "unavailable",
        observedAt, places, datasets: results.map(result => result.snapshot), coverageComplete: false, limitations };
      const url = results[0]!.snapshot.versionCatalogueUrl;
      const document: FetchedDocument | undefined = capture.status === "available" ? { url, requestedUrl: url, contentType: "application/json", fetchedAt: observedAt, status: 200, headers: {},
        body: new TextEncoder().encode(JSON.stringify({ relation: "project_surroundings", category, responses: results.map(result => ({ datasetId: result.snapshot.datasetId, responses: result.raw, accessStatus: result.snapshot.accessStatus, message: result.snapshot.message })) })) } : undefined;
      return { externalId: `${area.target.projectId}:${category}`, url, title: `${category === "school" ? "Школы" : category === "hospital" ? "Больницы" : "Социальное строительство"}: окружение ЖК, ${area.city}`, kind: "official_notice" as const,
        ...(document ? { document } : {}), data: { target: area.target, neighborhoodCapture: capture, neighborhoodProvenance: results.flatMap(result => result.candidates.flatMap(candidate => candidate.provenance)) } };
    });
    const available = records.some(record => record.data.neighborhoodCapture.status === "available");
    return { access: sourceAccess(available ? "available" : "unavailable", "Сохранены результаты ограниченных запросов окружения; статусы каждого набора и неполнота сохранены отдельно, отсутствие учреждений не выводится."), records,
      coverage: sourceCoverage(COVERAGE.description, [...COVERAGE.limitations, ...acquired.filter(result => result.snapshot.status !== "available").map(result => `${result.snapshot.datasetId}: ${result.snapshot.message}`)]) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    const capture = record.data?.neighborhoodCapture as NeighborhoodCapture | undefined;
    if (capture?.status === "unavailable") {
      const failure = capture.datasets.find(dataset => dataset.status !== "available");
      return { access: sourceAccess(failure && failure.accessStatus !== "available" ? failure.accessStatus : "error",
        failure?.message ?? "Сбор окружения не завершен.", { checkedAt: capture.observedAt }), record };
    }
    if (record.document && record.data?.neighborhoodCapture) return { access: sourceAccess("available", "Сохранен результат ограниченного сбора окружения.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.neighborhoodCapture };
    const result = await this.discover({ target: sourceTargetFromRecord(record) }, context);
    const found = result.records.find(candidate => candidate.externalId === record.externalId);
    return found ? this.fetch(found, context) : { access: result.access, record };
  },
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize neighborhood access state ${fetched.access.status}`);
    const capture = fetched.payload ?? fetched.record.data?.neighborhoodCapture;
    const target = sourceTargetFromRecord(fetched.record);
    if (!object(capture) || capture.schemaVersion !== 1 || capture.relation !== "project_surroundings" || capture.projectIdentityClaim !== false
      || !target?.projectId || capture.projectId !== target.projectId || fetched.record.externalId !== `${target.projectId}:${capture.category}`
      || !NEIGHBORHOOD_CATEGORIES.includes(capture.category as NeighborhoodCategory) || !Array.isArray(capture.places) || capture.places.length > MAX_ROWS_PER_DATASET * 2
      || !Array.isArray(capture.datasets) || capture.datasets.length > 2 || !Array.isArray(capture.limitations) || capture.coverageComplete !== false
      || typeof capture.radiusMeters !== "number" || !Number.isFinite(capture.radiusMeters) || capture.radiusMeters < 100 || capture.radiusMeters > NEIGHBORHOOD_MAX_RADIUS_METERS
      || typeof capture.city !== "string" || capture.city !== target.city || typeof capture.observedAt !== "string" || !Number.isFinite(Date.parse(capture.observedAt))
      || capture.status !== "available") throw new Error("Нет проверенного снимка географического окружения цели.");
    const center = neighborhoodPoint(capture.center);
    if (capture.center !== null && !center || target.point && (!center || neighborhoodDistanceMeters(target.point, center) > 0.01)) throw new Error("Точка окружения не совпадает с исходной точкой ЖК.");
    const category = capture.category as NeighborhoodCategory;
    const places = capture.places.map(place => publicNeighborhoodPlace(place, category, center, capture.radiusMeters as number, capture.observedAt as string));
    if (places.some(place => !place)) throw new Error("Снимок содержит неподтвержденное или небезопасное учреждение.");
    const snapshots: DatasetSnapshot[] = capture.datasets.map(value => {
      if (!object(value)) throw new Error("Нет проверенных метаданных набора окружения.");
      const definition = DEFINITIONS.find(item => item.category === category && item.dataset === value.datasetId);
      if (!definition || value.selectedVersion !== null && (typeof value.selectedVersion !== "string" || !/^v[1-9]\d{0,6}$/.test(value.selectedVersion))
        || value.latestPublishedVersion !== value.selectedVersion || value.sourceAsOf !== null || value.staleSnapshot !== false
        || value.status !== "available" && value.status !== "unavailable"
        || typeof value.accessStatus !== "string" || !["available", "no_coverage", "needs_configuration", "needs_authentication", "needs_user_action", "permission_required", "forbidden", "rate_limited", "unavailable", "not_found", "unsupported", "error"].includes(value.accessStatus)
        || ![value.returnedRows, value.relevantRows, value.missingCoordinates].every(count => typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= MAX_ROWS_PER_DATASET)
        || typeof value.truncated !== "boolean" || !Array.isArray(value.queryUrls) || value.queryUrls.length > 3) throw new Error("Некорректная версия или границы набора окружения.");
      const catalogueUrl = `${ORIGIN}/datasets/view?index=${definition.dataset}`;
      const metadataUrl = value.selectedVersion ? `${ORIGIN}/meta/${definition.dataset}/${value.selectedVersion}` : null;
      if (value.versionCatalogueUrl !== catalogueUrl || value.metadataUrl !== metadataUrl
        || value.sourceModifiedAt !== null && (typeof value.sourceModifiedAt !== "string" || parseSourceDate(value.sourceModifiedAt)?.precision !== "instant")) throw new Error("Некорректное происхождение метаданных окружения.");
      const queryUrls = value.queryUrls.map((queryUrl, page) => {
        const expected = new URL(`${ORIGIN}/api/v4/${definition.dataset}/${value.selectedVersion}`);
        expected.searchParams.set("source", JSON.stringify({ size: PAGE_SIZE, from: page * PAGE_SIZE, ...(category !== "hospital" ? { sort: [{ id: "asc" }] } : {}), query: queryFor(definition, target.city!, cityAliases(target.city)) }));
        if (queryUrl !== expected.toString()) throw new Error("Запрос окружения не подтверждает ограниченную географию цели.");
        return expected.toString();
      });
      return { datasetId: definition.dataset, sourceName: definition.name, selectedVersion: value.selectedVersion as string | null, latestPublishedVersion: value.latestPublishedVersion as string | null,
        metadataUrl, versionCatalogueUrl: catalogueUrl, sourceModifiedAt: value.sourceModifiedAt as string | null, sourceAsOf: null, staleSnapshot: false,
        status: value.status, accessStatus: value.accessStatus as SourceAccess["status"], message: institutionalText(value.message) ?? "Источник недоступен.",
        returnedRows: value.returnedRows as number, relevantRows: value.relevantRows as number, missingCoordinates: value.missingCoordinates as number, truncated: value.truncated, queryUrls };
    });
    const neighborhood: NeighborhoodCapture = { schemaVersion: 1, relation: "project_surroundings", projectIdentityClaim: false, projectId: target.projectId,
      city: capture.city, center, radiusMeters: capture.radiusMeters, category, status: capture.status, observedAt: capture.observedAt,
      places: places as NeighborhoodPlace[], datasets: snapshots, coverageComplete: false,
      limitations: capture.limitations.flatMap(value => { const safe = institutionalText(value); return safe ? [safe] : []; }) };
    const hasFacts = neighborhood.places.length > 0;
    const text = hasFacts ? JSON.stringify({
      city: neighborhood.city, radiusMeters: neighborhood.radiusMeters,
      distanceMeasure: center ? "straight_line" : "not_computed", count: neighborhood.places.length,
      datasetVersions: neighborhood.datasets.filter(dataset => dataset.relevantRows > 0).map(dataset => ({
        datasetId: dataset.datasetId, version: dataset.selectedVersion, metadataModifiedAt: dataset.sourceModifiedAt,
      })),
      places: neighborhood.places.map(place => ({
        name: place.name, address: place.address, distanceMeters: place.distanceMeters,
        details: Object.fromEntries(Object.entries(place.details).filter(([label]) => !label.endsWith("(исходное значение)"))),
      })),
    }, null, 2) : "";
    const provenance = fetched.record.data?.neighborhoodProvenance as Provenance[] | undefined;
    const evidence: Provenance[] = hasFacts ? provenance ?? [] : [];
    const basis = `${neighborhood.datasets.map(dataset => dataset.metadataUrl ?? dataset.versionCatalogueUrl).join("; ")} — официальные институциональные факты об окружении, не идентичности или строительстве ЖК; статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`;
    const significant = { ...neighborhood, observedAt: undefined, places: neighborhood.places.map(({ observedAt: _observedAt, photo, ...place }) => ({
      ...place, ...(photo ? { photo: { ...photo, observedAt: undefined, identityEvidence: Object.fromEntries(Object.entries(photo.identityEvidence).map(([role, item]) => [role, { ...item, contentHash: undefined }])) } } : {}),
    })) };
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title: fetched.record.title!, kind: "official_notice", fetchedAt: fetched.document.fetchedAt,
      ...contentHashes(fetched.document.body, neighborhood, { ...significant, text }), parserVersion: "egov-project-surroundings-3", text,
      pages: hasFacts ? [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "neighborhood:institutional-facts" }] }] : [], extractionStatus: "ready",
      dates: [], participants: [], geometries: [], provenance: evidence,
      identity: hasFacts ? { status: "matched", subject: { type: "project", id: target.projectId }, method: "programmatic", evidence,
        reasons: ["Географическое наблюдение окружения явно заданного ЖК по его исходной точке/городу; это не утверждение, что школа, больница или соцобъект являются ЖК."] }
        : { status: "ambiguous", subject: null, method: "programmatic", evidence: [], reasons: ["В полученной выборке нет строк учреждений для связи с заданным окружением."] },
      metadata: { neighborhood, geographicRelation: { kind: "project_surroundings", projectId: target.projectId, projectIdentityClaim: false }, coverageComplete: false,
        absenceInference: "none", currentStatusInference: "none", attachments: [], imageCandidates: [], publicDisplayPermitted: false, rawPublicDisplay: false,
        publicFactsPermitted: hasFacts, aiUsePermitted: hasFacts, publicFactsBasis: basis,
        ...(hasFacts ? { publicProjection: { kind: "facts", text, basis } } : {}) },
      warnings: ["incomplete_neighborhood_coverage", ...(neighborhood.datasets.some(dataset => dataset.truncated || dataset.status !== "available") ? ["partial_neighborhood_capture"] : [])] };
  },
};
