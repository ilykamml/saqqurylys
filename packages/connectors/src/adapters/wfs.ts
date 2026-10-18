import { load } from "cheerio";
import { z } from "zod";
import proj4 from "proj4";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText } from "../extraction.js";
import { canonicalJson, contentHashes } from "../hash.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, GeoJsonGeometry, GeometryKind, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceGeometry, SourceIdentityMatch, SourceRecord, SourceTarget } from "../types.js";

export interface WfsLayer {
  typeName: string;
  kind: GeometryKind;
  title: string;
  cadastralProperty?: string;
  addressProperty?: string;
  streetProperty?: string;
  houseProperty?: string;
  geometryProperty?: string;
}
export interface WfsAdapterOptions { endpoint?: string; layers?: WfsLayer[] }
export interface WfsFeatureType { name: string; title: string; defaultCrs: string | null; abstract?: string }
const layerSchema = z.object({
  typeName: z.string().regex(/^[\w.-]+:[\w.-]+$/), title: z.string().min(1),
  kind: z.enum(["project_point", "land_parcel", "building_footprint", "cadastral_quarter", "planning_element", "inferred_construction_zone"]),
  cadastralProperty: z.string().regex(/^[\w.-]+$/).optional(),
  addressProperty: z.string().regex(/^[\w.-]+$/).optional(),
  streetProperty: z.string().regex(/^[\w.-]+$/).optional(),
  houseProperty: z.string().regex(/^[\w.-]+$/).optional(),
  geometryProperty: z.string().regex(/^[\w.-]+$/).optional(),
});
const DEFAULT_LAYERS: WfsLayer[] = [
  { typeName: "egkn:u_view", kind: "land_parcel", title: "Земельные участки ЕГКН", cadastralProperty: "kad_nomer", addressProperty: "address_ru", geometryProperty: "geom" },
  { typeName: "egkn:uk_05_085", kind: "cadastral_quarter", title: "Кадастровые кварталы, проверенный слой ЕГКН" },
  { typeName: "egkn:pdp_05_085", kind: "planning_element", title: "Элементы ПДП, проверенный слой ЕГКН" },
  { typeName: "egkn:ned_05_085", kind: "building_footprint", title: "Недвижимость, Оскемен", cadastralProperty: "kad_n", streetProperty: "name_ulic", houseProperty: "nomer_dom" },
];
const PARCEL_TYPE = "egkn:u_view";
const DISTRICTS_PATH = "/egkn/rest/map/districts?lang=ru";
const WFS_PARAMETERS = ["service", "version", "request", "typeNames", "count", "startIndex", "outputFormat", "srsName", "bbox", "filter", "viewparams", "sortBy"];
const XML_MEDIA_TYPES = ["application/xml", "text/xml", "application/gml+xml"];
const EPSG_CRS = /^(?:EPSG:|urn:ogc:def:crs:EPSG:(?:[^:]*:)?|https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/0\/)(\d+)$/i;
const xml = (value: string) => value.replace(/[<>&"']/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character]!);

const districtSchema = z.object({
  id: z.number().int().positive(), regionCode: z.string().regex(/^\d{2}$/), code: z.string().regex(/^\d{3}$/),
  srs: z.number().int().positive().nullish(),
});
type ParcelDistrict = z.infer<typeof districtSchema>;
const districtsSchema = z.array(z.object({ code: z.string().regex(/^\d{2}$/), districts: z.array(districtSchema).max(1_000) })).max(50);
const cadastralSchema = z.array(z.string().trim().regex(/^[\d:./ -]{3,80}$/)).max(10);
const provenanceSchema = z.object({ sourceUrl: z.url(), locator: z.string(), quote: z.string().optional() });

function cadastralKey(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  return /^[\d:./ -]{3,80}$/.test(text) ? text.replace(/[:./ -]/g, "") : undefined;
}

function cadastralPredicate(values: string[], property: string): string {
  const exact = values.map(value => `<fes:PropertyIsEqualTo><fes:ValueReference>${xml(property)}</fes:ValueReference><fes:Literal>${xml(value)}</fes:Literal></fes:PropertyIsEqualTo>`);
  return exact.length === 1 ? exact[0]! : `<fes:Or>${exact.join("")}</fes:Or>`;
}

function fesFilter(predicates: string[]): string {
  return `<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2">${predicates.length > 1 ? `<fes:And>${predicates.join("")}</fes:And>` : predicates[0]}</fes:Filter>`;
}

interface HomeportalCadastre {
  checked: boolean; numbers: string[]; evidence: Provenance[]; captures: Record<string, unknown>[]; access?: SourceAccess;
}

/** Re-read an existing primary-source link; a caller's query ID is not project evidence. */
async function homeportalCadastre(target: SourceTarget | undefined, context?: ConnectorContext): Promise<HomeportalCadastre> {
  const ids = new Set<string>();
  for (const value of target?.sourceUrls ?? []) {
    if (!URL.canParse(value)) continue;
    const url = new URL(value);
    const match = url.origin === "https://api.homeportal.kz" ? /^\/api\/v1\/objects-detail\/(\d{1,10})\/?$/.exec(url.pathname) :
      /^https:\/\/(?:www\.)?homeportal\.kz$/.test(url.origin) ? /^\/(?:ru\/|kk\/|kz\/)?projects\/(\d{1,10})\/?$/.exec(url.pathname) : null;
    if (match) ids.add(match[1]!);
  }
  const result: HomeportalCadastre = { checked: ids.size > 0, numbers: [], evidence: [], captures: [] };
  if (!ids.size || !target?.projectId) return result;
  if (ids.size > 5) return { ...result, access: sourceAccess("needs_configuration", "Для точного кадастрового запроса выберите не более пяти первичных карточек Homeportal.") };
  let matched = false;
  for (const id of ids) {
    const sourceUrl = `https://api.homeportal.kz/api/v1/objects-detail/${id}`;
    const fetched = await (context?.http ?? defaultHttpClient).request(sourceUrl, { allowedHosts: ["api.homeportal.kz"],
      acceptedMediaTypes: ["application/json"], limits: { maxBytes: 2 * 1024 * 1024 }, signal: context?.signal });
    if (fetched.access.status !== "available" || !fetched.document) return { ...result, access: fetched.access.status === "available" ?
      sourceAccess("error", "Homeportal не вернул необходимую текущую карточку объекта.") : fetched.access };
    try {
      const { data } = z.object({ data: z.object({ basicData: z.record(z.string(), z.unknown()), locationData: z.record(z.string(), z.unknown()) }) }).parse(JSON.parse(decodeText(fetched.document.body)));
      const sourceFields = Object.entries(data.basicData).filter(([key, value]) => ["name", "address"].includes(key) && typeof value === "string");
      const city = z.object({ name: z.string() }).safeParse(data.basicData.city);
      const sourceText = [...sourceFields.map(([, value]) => String(value)), ...(city.success ? [city.data.name] : [])].join("\n");
      const identity = matchSourceTarget(sourceText, target, fetched.document.url);
      const namedIdentity = matchSourceTarget(sourceText, { ...target, address: undefined }, fetched.document.url);
      if (identity.status !== "matched" || identity.subject?.type !== "project" || identity.subject.id !== target.projectId ||
        namedIdentity.status !== "matched" || namedIdentity.subject?.type !== "project" || namedIdentity.subject.id !== target.projectId) continue;
      matched = true;
      const raw = data.locationData.cadastral_number;
      if (raw === null || raw === undefined || raw === "") continue;
      const number = cadastralSchema.parse([raw])[0]!;
      if (!/^\d{9,14}$/.test(cadastralKey(number) ?? "")) throw new Error("Homeportal вернул некорректный полный кадастровый номер участка.");
      result.numbers.push(number);
      const evidence = [{ sourceUrl: fetched.document.url, locator: "json:$.data.locationData.cadastral_number", quote: number },
        ...sourceFields.map(([field, value]) => ({ sourceUrl: fetched.document!.url, locator: `json:$.data.basicData.${field}`, quote: String(value) }))];
      result.evidence.push(...evidence);
      result.captures.push({ sourceUrl: fetched.document.url, fetchedAt: fetched.document.fetchedAt,
        rawHash: contentHashes(fetched.document.body, { number }).rawHash, projectId: target.projectId, cadastralNumber: number, evidence });
    } catch (error) {
      return { ...result, access: sourceAccess("error", error instanceof Error ? error.message : "Некорректная первичная карточка Homeportal.") };
    }
  }
  if (!matched) return { ...result, access: sourceAccess("no_coverage", "Текущие карточки Homeportal не подтверждают идентичность целевого проекта; их кадастровые номера не использованы.") };
  result.numbers = [...new Set(result.numbers)];
  return result;
}

function publicProperties(properties: Record<string, unknown>, layer: WfsLayer): Record<string, unknown> {
  const fields = [layer.cadastralProperty, layer.addressProperty, layer.streetProperty, layer.houseProperty,
    ...(layer.typeName === PARCEL_TYPE ? ["gid", "district_id", "rka", "address_kz", "tsn_ru", "tsn_kz", "squ", "shape_area", "shape_length"] : [])];
  return Object.fromEntries(fields.flatMap(field => field && (typeof properties[field] === "string" || typeof properties[field] === "number") ? [[field, properties[field]]] : []));
}

function geographicCrs(crs: string): boolean {
  return /^(?:EPSG:4326|urn:ogc:def:crs:EPSG:(?:[^:]*:)?4326|https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/0\/4326|(?:urn:ogc:def:crs:OGC:[^:]*:)?CRS84)$/i.test(crs);
}

/** Native UTM zone/hemisphere come from the current official district registry, never the project city. */
function utmGeometry(geometry: GeoJsonGeometry, epsg: number): GeoJsonGeometry {
  const zone = epsg % 100;
  if (!(epsg >= 32601 && epsg <= 32660 || epsg >= 32701 && epsg <= 32760)) throw new Error(`Неподдержанная нативная проекция участка EPSG:${epsg}.`);
  const transformer = proj4(`+proj=utm +zone=${zone}${epsg >= 32701 ? " +south" : ""} +datum=WGS84 +units=m +no_defs`, "EPSG:4326");
  const visit = (value: unknown): unknown => {
    if (!Array.isArray(value)) throw new Error("Некорректные координаты UTM.");
    if (typeof value[0] !== "number") return value.map(visit);
    if (value.length < 2 || !value.every(item => typeof item === "number" && Number.isFinite(item)) ||
      value[0] < 100_000 || value[0] > 900_000 || value[1] < 0 || value[1] > 10_000_000) throw new Error("Координаты не соответствуют нативной UTM-проекции участка.");
    return transformer.forward(value);
  };
  return { type: geometry.type, coordinates: visit(geometry.coordinates) };
}

function sourceGeometry(geometry: GeoJsonGeometry, record: SourceRecord, layer: WfsLayer, declaredCrs: string | undefined): {
  geometry: GeoJsonGeometry; originalCrs: string; warnings: string[]; transformed: boolean;
} {
  let geographic = false; let projected = false; let positions = 0;
  const visit = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] !== "number") { value.forEach(visit); return; }
    if (++positions > 50_000) throw new Error("Геометрия превышает предел 50 000 координат.");
    if (typeof value[1] === "number" && Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90) geographic = true;
    else projected = true;
  };
  visit(geometry.coordinates);
  if (!projected) {
    if (declaredCrs && !geographicCrs(declaredCrs)) throw new Error("WFS returned an unexpected CRS; coordinates were not transformed");
    return { geometry, originalCrs: declaredCrs ?? "requested EPSG:4326", warnings: [], transformed: false };
  }
  if (geographic) throw new Error("WFS вернул смешанные географические и проекционные координаты.");
  const district = districtSchema.safeParse(record.data?.district);
  if (layer.typeName !== PARCEL_TYPE || new URL(record.url).origin !== "https://map.gov4c.kz" ||
    !district.success || !district.data.srs || record.data?.districtsUrl !== new URL(DISTRICTS_PATH, record.url).toString()) {
    throw new Error("WFS координаты не являются EPSG:4326; подтвержденная нативная проекция района отсутствует.");
  }
  const nativeCrs = `EPSG:${district.data.srs}`;
  const declaredEpsg = declaredCrs?.match(EPSG_CRS)?.[1];
  const advertised = record.data?.advertisedType;
  const advertisedCrs = advertised && typeof advertised === "object" && "defaultCrs" in advertised ? advertised.defaultCrs : undefined;
  const engineeringPlaceholder = declaredEpsg === "404000" && typeof advertisedCrs === "string" && advertisedCrs.match(EPSG_CRS)?.[1] === "404000";
  if (declaredCrs && !geographicCrs(declaredCrs) && !engineeringPlaceholder && declaredEpsg !== String(district.data.srs)) {
    throw new Error("Объявленная WFS проекция противоречит официальному справочнику районов.");
  }
  return { geometry: utmGeometry(geometry, district.data.srs), originalCrs: nativeCrs, transformed: true,
    warnings: [`Координаты пересчитаны из ${nativeCrs} по справочнику районов в EPSG:4326; объявленная сервером CRS ${declaredCrs ?? "не указана"} сохранена отдельно.`] };
}

function parcelDescription(type: WfsFeatureType): boolean {
  const description = `${type.title} ${type.abstract ?? ""}`;
  return /земельн[\p{L}]*\s+участ|land\s+parcel|cadastral\s+parcel|жер\s+учас/iu.test(description) &&
    !/квартал|планиров|пдп|quarter|planning/iu.test(description);
}

function validBbox(value: unknown): value is [number, number, number, number] {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) && value[0] < value[2] && value[1] < value[3] &&
    value[0] >= -180 && value[2] <= 180 && value[1] >= -90 && value[3] <= 90 && (value[2] - value[0]) * (value[3] - value[1]) <= 1;
}

function geometryBounds(value: unknown): [number, number, number, number] | undefined {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || !("type" in parsed) || !("coordinates" in parsed) || typeof parsed.type !== "string") throw new Error("Укажите GeoJSON geometry с координатами EPSG:4326.");
  const geometry: GeoJsonGeometry = { type: parsed.type, coordinates: parsed.coordinates };
  if (!validateGeometry(geometry).valid) throw new Error("Переданная геометрия не прошла проверку EPSG:4326.");
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  const visit = (coordinates: unknown): void => {
    if (!Array.isArray(coordinates)) return;
    if (typeof coordinates[0] === "number" && typeof coordinates[1] === "number") {
      minX = Math.min(minX, coordinates[0]); maxX = Math.max(maxX, coordinates[0]);
      minY = Math.min(minY, coordinates[1]); maxY = Math.max(maxY, coordinates[1]);
    } else coordinates.forEach(visit);
  };
  visit(geometry.coordinates);
  // A point must still produce a bounded, non-zero WFS envelope.
  const bounds: [number, number, number, number] = [minX - 0.00001, minY - 0.00001, maxX + 0.00001, maxY + 0.00001];
  if (!validBbox(bounds)) throw new Error("Геометрия превышает предел ограниченной пространственной выборки WFS.");
  return bounds;
}

function featureIdentity(properties: Record<string, unknown>, layer: WfsLayer, record: SourceRecord, sourceUrl: string, index: number): SourceIdentityMatch | undefined {
  const target = sourceTargetFromRecord(record);
  if (!target) return undefined;
  const requested = z.array(z.string()).safeParse(record.data?.cadastralNumbers ??
    (typeof record.data?.cadastralNumber === "string" ? [record.data.cadastralNumber] : []));
  const actual = layer.cadastralProperty ? properties[layer.cadastralProperty] : undefined;
  if (requested.success && requested.data.length && (typeof actual === "string" || typeof actual === "number") &&
    (layer.kind === "land_parcel" || layer.kind === "building_footprint")) {
    const key = cadastralKey(actual);
    const equal = Boolean(key && requested.data.some(value => cadastralKey(value) === key));
    const proof = z.array(provenanceSchema).safeParse(record.data?.cadastralEvidence ?? []);
    const currentProof = record.data?.cadastralProjectId === target.projectId && proof.success &&
      proof.data.some(value => value.locator === "json:$.data.locationData.cadastral_number" && cadastralKey(value.quote) === key);
    const storedProof = record.data?.cadastralSourceChecked !== true && target.cadastralNumbers?.some(value => cadastralKey(value) === key);
    const addressIdentity = matchSourceTarget(Object.entries(properties).map(([name, value]) => `${name}: ${String(value)}`).join("\n"), target, sourceUrl);
    const addressProof = record.data?.cadastralSourceChecked !== true && !target.cadastralNumbers?.length &&
      addressIdentity.status === "matched" && addressIdentity.subject?.type === "project";
    const projectProof = Boolean(target.projectId && (currentProof || storedProof || addressProof));
    return { status: equal && projectProof ? "matched" : equal && !target.cadastralNumbers?.length && record.data?.cadastralSourceChecked !== true ? "ambiguous" : "unrelated",
      subject: equal && projectProof ? { type: "project", id: target.projectId! } : null, method: "programmatic",
      evidence: [{ sourceUrl, locator: `geojson:$.features[${index}].properties.${layer.cadastralProperty}`, quote: String(actual) },
        ...(currentProof && proof.success ? proof.data : addressProof ? addressIdentity.evidence : [])],
      reasons: [equal && projectProof ? "Полный кадастровый номер официального объекта совпадает с номером целевого проекта из первичной карточки/сохраненных сведений либо подтвержден его собственным адресом; права на землю не устанавливались." :
        equal ? "Запрошенный номер найден, но само условие запроса не доказывает принадлежность участка целевому проекту." :
          "Кадастровый номер результата отличается от номера точного запроса."] };
  }
  const address = layer.streetProperty && layer.houseProperty ? `${String(properties[layer.streetProperty] ?? "")} ${String(properties[layer.houseProperty] ?? "")}` : "";
  const identity = matchSourceTarget([Object.entries(properties).map(([key, value]) => `${key}: ${typeof value === "object" ? canonicalJson(value) : String(value ?? "")}`).join("\n"), address].filter(Boolean).join("\n"), target, sourceUrl);
  if (record.data?.queryKind === "cadastral_number" && layer.kind === "land_parcel" && !cadastralKey(actual) &&
    identity.status === "matched" && identity.subject?.type === "project") {
    return { ...identity, status: "ambiguous", subject: null,
      reasons: [...identity.reasons, "В результате точного запроса отсутствует полный кадастровый номер; совпадение адреса оставляет участок кандидатом."] };
  }
  if (record.data?.queryKind === "spatial_bbox" && identity.status === "unrelated" && !identity.evidence.length) {
    return { ...identity, status: "ambiguous", reasons: ["Результат попал в ограниченную пространственную область; без кадастрового или адресного подтверждения связь с проектом остается кандидатом."] };
  }
  if (layer.kind !== "land_parcel" && layer.kind !== "building_footprint" && identity.status === "matched" && identity.subject?.type === "project") {
    return { ...identity, status: "ambiguous", subject: null, reasons: [...identity.reasons, "Тип официального слоя не является участком или строением; совпадение не связывает геометрию с объектом проекта."] };
  }
  return identity;
}

const featureCollectionSchema = z.object({
  type: z.literal("FeatureCollection"),
  features: z.array(z.object({
    type: z.literal("Feature"), id: z.union([z.string(), z.number()]).optional(),
    geometry: z.object({ type: z.string().min(1), coordinates: z.unknown().optional() }).passthrough().nullable(),
    properties: z.record(z.string(), z.unknown()).nullable().optional(),
  })).max(25),
  crs: z.object({ properties: z.object({ name: z.string() }) }).nullish(),
  numberMatched: z.union([z.number(), z.string()]).optional(),
});

export function validateGeometry(geometry: GeoJsonGeometry, maxPositions = 50_000): { valid: boolean; warnings: string[] } {
  const warnings: string[] = [];
  let positions = 0;
  const position = (value: unknown): boolean => {
    positions += 1;
    return positions <= maxPositions && Array.isArray(value) && value.length >= 2 && value.every((number) => typeof number === "number" && Number.isFinite(number)) &&
      Math.abs(value[0] as number) <= 180 && Math.abs(value[1] as number) <= 90;
  };
  const ring = (value: unknown): boolean => {
    if (!Array.isArray(value) || value.length < 4 || !value.every(position)) return false;
    const first = value[0] as number[];
    const last = value[value.length - 1] as number[];
    if (first[0] !== last[0] || first[1] !== last[1]) return false;
    for (let index = 1; index < value.length; index += 1) {
      if (canonicalJson(value[index]) === canonicalJson(value[index - 1])) { warnings.push("Повтор соседних точек сохранен без автоматического исправления."); break; }
    }
    return true;
  };
  const polygon = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every(ring);
  let valid = false;
  if (geometry.type === "Point") valid = position(geometry.coordinates);
  else if (geometry.type === "MultiPoint" || geometry.type === "LineString") valid = Array.isArray(geometry.coordinates) && geometry.coordinates.length > 0 && geometry.coordinates.every(position);
  else if (geometry.type === "MultiLineString") valid = Array.isArray(geometry.coordinates) && geometry.coordinates.length > 0 &&
    geometry.coordinates.every((line) => Array.isArray(line) && line.length >= 2 && line.every(position));
  else if (geometry.type === "Polygon") valid = polygon(geometry.coordinates);
  else if (geometry.type === "MultiPolygon") valid = Array.isArray(geometry.coordinates) && geometry.coordinates.length > 0 && geometry.coordinates.every(polygon);
  else warnings.push(`Неподдержанный тип геометрии: ${geometry.type}`);
  if (!valid) warnings.push("Геометрия не прошла структурную проверку координат или колец; оригинал сохранен.");
  warnings.push("Проверены координаты и замыкание колец; полная топологическая проверка выполняется базой данных.");
  return { valid, warnings };
}

export function createWfsAdapter(options: WfsAdapterOptions = {}): SourceAdapter {
  const endpoint = options.endpoint ?? "https://map.gov4c.kz/geoserver/wfs";
  const host = new URL(endpoint).hostname;
  const configuredLayers = options.layers ?? DEFAULT_LAYERS;
  const coverage = sourceCoverage("Ограниченные WFS-запросы по кадастровому номеру, адресу или пространственной области; тип и поля сверяются с GetCapabilities/DescribeFeatureType.", [
    "Квартал и элемент ПДП не являются земельным участком ЖК.", "Пространственный bbox дает кандидатов, а не доказательство принадлежности участка проекту.",
    "Совпадение кадастрового номера или адреса не подтверждает права компании на землю.", "Полнота выдачи и права перепубликации кадастровых данных не подтверждены.",
  ]);
  const adapter: SourceAdapter = {
    id: "egkn", name: "ЕГКН, адресные и кадастровые запросы WFS",
    capabilities: adapterCapabilities({ transports: ["wfs", "json", "http"], discovery: true, access: "public", coverage: coverage.description,
      rights: { status: "not_confirmed", note: "Публичный WFS не является лицензией на массовую перепубликацию кадастровых данных." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      const url = new URL(endpoint);
      url.search = new URLSearchParams({ service: "WFS", version: "2.0.0", request: "GetCapabilities" }).toString();
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: [host], acceptedMediaTypes: XML_MEDIA_TYPES,
        limits: { maxBytes: 8 * 1024 * 1024 }, signal: context?.signal });
      if (!result.document || result.access.status !== "available") return failedDiscovery(result.access, coverage);
      const $ = load(decodeText(result.document.body), { xmlMode: true });
      if ($("*").toArray().some((node) => node.type === "tag" && /(?:ExceptionReport|ServiceExceptionReport)$/.test(node.name))) {
        return failedDiscovery(sourceAccess("error", "WFS вернул XML ошибки, а не описание возможностей."), coverage);
      }
      const available: WfsFeatureType[] = [];
      $("*").each((_index, node) => {
        if (node.type !== "tag" || node.name.split(":").pop() !== "FeatureType") return;
        const fields: Record<string, string> = {};
        $(node).children().each((_childIndex, child) => { if (child.type === "tag") fields[child.name.split(":").pop()!] = $(child).text().trim(); });
        if (fields.Name) available.push({ name: fields.Name, title: fields.Title ?? fields.Name, defaultCrs: fields.DefaultCRS ?? fields.DefaultSRS ?? null,
          ...(fields.Abstract ? { abstract: fields.Abstract } : {}) });
      });
      if (!available.length) return failedDiscovery(sourceAccess("error", "WFS GetCapabilities не содержит ожидаемых FeatureType."), coverage);
      const primaryCadastre = await homeportalCadastre(input.target, context);
      if (primaryCadastre.access) return failedDiscovery(primaryCadastre.access, coverage);
      let layers: WfsLayer[];
      let bbox: [number, number, number, number] | undefined;
      let cadastralNumbers: string[];
      let geometryBasis: string | undefined;
      const address = input.externalIds?.address === undefined ? input.target?.address ?? (typeof context?.settings?.address === "string" ? context.settings.address : undefined) : String(input.externalIds.address);
      try {
        layers = context?.settings?.layers === undefined ? configuredLayers : z.array(layerSchema).max(20).parse(context.settings.layers);
        const cadastralValue = input.externalIds?.cadastralNumber ?? input.externalIds?.cadnum ?? context?.settings?.cadastralNumber;
        cadastralNumbers = [...new Set(cadastralSchema.parse(cadastralValue === undefined ?
          primaryCadastre.checked ? primaryCadastre.numbers : input.target?.cadastralNumbers ?? context?.settings?.cadastralNumbers ?? [] : [String(cadastralValue)]))];
        const geometry = input.externalIds?.geometry ?? context?.settings?.geometry;
        bbox = input.bbox ?? (geometry === undefined ? undefined : geometryBounds(geometry));
        geometryBasis = input.bbox ? "input_bbox" : geometry === undefined ? undefined : "supplied_geometry";
        // A source marker is only a fallback search hint; it must not clip an independently supplied address.
        if (!bbox && !cadastralNumbers.length && !address?.trim() && input.target?.point) {
          geometryBounds({ type: "Point", coordinates: input.target.point });
          const [longitude, latitude] = input.target.point;
          // A small search envelope, not a parcel or a positional-accuracy assertion.
          bbox = [longitude - 0.0005, latitude - 0.0005, longitude + 0.0005, latitude + 0.0005];
          geometryBasis = "target_point";
        }
        if (bbox && !validBbox(bbox)) throw new Error("WFS bbox должен быть корректным и не превышать один квадратный градус.");
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Некорректная конфигурация WFS."), coverage); }
      const typeName = input.typeName ?? input.externalIds?.typeName ?? input.region?.externalIds?.typeName ?? context?.settings?.typeName;
      const targeted = Boolean(input.target || cadastralNumbers.length || address || bbox);
      const city = input.target?.city ?? input.region?.name;
      const knownCityRegion = city && /^(?:Оскемен|Өскемен|Усть[- ]Каменогорск|Oskemen|Ust Kamenogorsk)$/iu.test(city) ? "05_085" : "";
      const regionCode = String(input.externalIds?.regionCode ?? input.region?.externalIds?.regionCode ?? context?.settings?.regionCode ??
        cadastralKey(cadastralNumbers[0])?.slice(0, 5).replace(/^(\d{2})(\d{3})$/, "$1_$2") ?? knownCityRegion);
      const parcelTypes = available.filter((type) => parcelDescription(type) && (!typeName || type.name === typeName) &&
        (!regionCode || type.name.endsWith(`_${regionCode.replace(/[:-]/g, "_")}`)));
      const selected: WfsLayer[] = [
        ...layers.filter((layer) => (!typeName || layer.typeName === typeName) && available.some((item) => item.name === layer.typeName)),
        ...parcelTypes.filter((type) => !layers.some((layer) => layer.typeName === type.name)).map((type): WfsLayer => ({ typeName: type.name, kind: "land_parcel", title: type.title })),
      ].filter(layer => (layer.typeName !== PARCEL_TYPE || cadastralNumbers.length > 0) &&
        (!targeted || Boolean(typeName) || layer.kind === "land_parcel" || layer.kind === "building_footprint") &&
        (!targeted || Boolean(typeName) || layer.typeName === PARCEL_TYPE || Boolean(regionCode) && layer.typeName.endsWith(`_${regionCode.replace(/[:-]/g, "_")}`) ||
          Boolean(bbox) && (layer.kind === "land_parcel" || layer.kind === "building_footprint")));
      if (typeName && typeof typeName !== "string") return failedDiscovery(sourceAccess("error", "WFS typeName должен быть строкой."), coverage);
      if (typeName === PARCEL_TYPE && !cadastralNumbers.length) return failedDiscovery(sourceAccess("needs_configuration", "Параметризованный слой участков требует полный кадастровый номер из первичного источника; ближайшая точка не определяет район или принадлежность участка."), coverage);
      if (!selected.length) return failedDiscovery(sourceAccess("no_coverage", "Подходящий опубликованный слой участков не найден. Передайте проверенный typeName/regionCode; ned, кварталы и ПДП не переименовываются в участки."), coverage);
      if (selected.length > 5) return failedDiscovery(sourceAccess("needs_configuration", "Уточните регион или typeName: запрос затрагивает более пяти WFS-слоев."), coverage);
      if (targeted && !cadastralNumbers.length && !address && !bbox) return failedDiscovery(sourceAccess("needs_configuration", "Для адресного WFS-запроса нужны cadastralNumbers, cadastralNumber, address, bbox, target.point или GeoJSON geometry."), coverage);
      const startIndex = input.cursor ? Number(input.cursor) : 0;
      if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > 100_000) return failedDiscovery(sourceAccess("error", "Некорректный WFS startIndex."), coverage);
      if (input.limit !== undefined && (!Number.isFinite(input.limit) || input.limit < 1)) return failedDiscovery(sourceAccess("error", "WFS limit должен быть положительным числом."), coverage);
      const count = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 2)));
      const records: SourceRecord[] = [];
      const unavailable: string[] = [];
      const queries: { layer: WfsLayer; numbers: string[]; district?: ParcelDistrict }[] = [];
      const districtsUrl = new URL(DISTRICTS_PATH, endpoint).toString();
      let districts: z.infer<typeof districtsSchema> = [];
      if (selected.some(layer => layer.typeName === PARCEL_TYPE)) {
        const lookup = await (context?.http ?? defaultHttpClient).request(districtsUrl, { allowedHosts: [host], acceptedMediaTypes: ["application/json"],
          limits: { maxBytes: 2 * 1024 * 1024 }, signal: context?.signal });
        if (lookup.access.status !== "available" || !lookup.document) return failedDiscovery(lookup.access, coverage);
        try { districts = districtsSchema.parse(JSON.parse(decodeText(lookup.document.body))); }
        catch { return failedDiscovery(sourceAccess("error", "Официальный справочник кадастровых районов имеет неподдержанную структуру."), coverage); }
      }
      for (const layer of selected) {
        if (layer.typeName !== PARCEL_TYPE) { queries.push({ layer, numbers: cadastralNumbers }); continue; }
        const groups = new Map<number, { layer: WfsLayer; numbers: string[]; district: ParcelDistrict }>();
        for (const value of cadastralNumbers) {
          const number = cadastralKey(value);
          if (!number || !/^\d{9,14}$/.test(number)) return failedDiscovery(sourceAccess("error", "Точный запрос участка требует полного кадастрового номера, а не квартала или произвольного идентификатора."), coverage);
          const matching = districts.flatMap(region => region.districts.filter(district =>
            region.code === number.slice(0, 2) && district.regionCode === region.code && district.code === number.slice(2, 5)));
          if (matching.length !== 1) return failedDiscovery(sourceAccess("no_coverage", `Для кадастрового префикса ${number.slice(0, 5)} не найден единственный официальный district_id; район не угадан по названию города.`), coverage);
          const district = matching[0]!;
          const group = groups.get(district.id) ?? { layer, numbers: [], district };
          if (!group.numbers.includes(number)) group.numbers.push(number);
          groups.set(district.id, group);
        }
        queries.push(...groups.values());
      }
      if (queries.length > 5) return failedDiscovery(sourceAccess("needs_configuration", "Точный запрос затрагивает более пяти комбинаций WFS-слоя и района."), coverage);
      for (const query of queries) {
        let layer = query.layer;
        const layerNumbers = query.numbers;
        const queryBbox = layer.typeName === PARCEL_TYPE ? undefined : bbox;
        const advertisedType = available.find((type) => type.name === layer.typeName)!;
        if (layer.kind === "land_parcel" && /квартал|планиров|пдп|quarter|planning/iu.test(`${advertisedType.title} ${advertisedType.abstract ?? ""}`)) {
          return failedDiscovery(sourceAccess("error", `Официальное описание ${layer.typeName} не является слоем участков; измените kind, а не семантику источника.`), coverage);
        }
        const schemaUrl = new URL(endpoint);
        schemaUrl.search = new URLSearchParams({ service: "WFS", version: "2.0.0", request: "DescribeFeatureType", typeNames: layer.typeName }).toString();
        const schema = await (context?.http ?? defaultHttpClient).request(schemaUrl.toString(), { allowedHosts: [host], acceptedMediaTypes: XML_MEDIA_TYPES,
          limits: { maxBytes: 1024 * 1024 }, signal: context?.signal });
        if (schema.access.status !== "available" || !schema.document) return failedDiscovery(schema.access, coverage);
        const description = load(decodeText(schema.document.body), { xmlMode: true });
        if (description("*").toArray().some((node) => node.type === "tag" && /(?:ExceptionReport|ServiceExceptionReport)$/.test(node.name))) {
          return failedDiscovery(sourceAccess("error", `DescribeFeatureType вернул ошибку для ${layer.typeName}.`), coverage);
        }
        const fields: { name: string; type: string }[] = [];
        description("*").each((_index, node) => {
          if (node.type !== "tag" || node.name.split(":").pop() !== "element") return;
          const name = description(node).attr("name"); const type = description(node).attr("type");
          if (name && type && /^[\w.-]+$/.test(name)) fields.push({ name, type });
        });
        const cadastralProperty = layer.cadastralProperty ?? fields.find((field) => /^(?:cad(?:astral)?(?:number|num|no)|cadnumb|kadastr(?:number|num|no)?|kadnomer|kadnom|kadnum|kadn|cadastralnumber|кадастровыйномер)$/u.test(field.name.toLowerCase().replace(/[^a-zа-я0-9]/gu, "")))?.name;
        const addressProperty = layer.addressProperty ?? fields.find((field) => /^(?:address|addr|adres|адрес|addressru|locationaddress)$/u.test(field.name.toLowerCase().replace(/[^a-zа-я0-9]/gu, "")))?.name;
        const streetProperty = layer.streetProperty ?? fields.find((field) => /^(?:nameulic|streetname|street)$/u.test(field.name.toLowerCase().replace(/[^a-zа-я0-9]/gu, "")))?.name;
        const houseProperty = layer.houseProperty ?? fields.find((field) => /^(?:nomerdom|housenumber|housenum)$/u.test(field.name.toLowerCase().replace(/[^a-zа-я0-9]/gu, "")))?.name;
        const geometryProperty = layer.geometryProperty ?? fields.find((field) => /(?:Geometry|Surface|Polygon|Point|Curve|LineString|Multi)/i.test(field.type))?.name;
        if ([cadastralProperty, addressProperty, streetProperty, houseProperty, geometryProperty].some((field) => field && !fields.some((availableField) => availableField.name === field))) {
          return failedDiscovery(sourceAccess("error", `Настроенное поле отсутствует в DescribeFeatureType ${layer.typeName}.`), coverage);
        }
        layer = { ...layer, title: advertisedType.title, ...(cadastralProperty ? { cadastralProperty } : {}), ...(addressProperty ? { addressProperty } : {}),
          ...(streetProperty ? { streetProperty } : {}), ...(houseProperty ? { houseProperty } : {}), ...(geometryProperty ? { geometryProperty } : {}) };
        const predicates: string[] = [];
        if (layerNumbers.length && cadastralProperty) predicates.push(cadastralPredicate(layerNumbers, cadastralProperty));
        else if (address) {
          const tokens = address.replace(/(?:проспект|пр-т|пр\.|улица|ул\.|дом|д\.|микрорайон|мкр\.?)/giu, " ").match(/[\p{L}]+|\d+(?:\/\d+)?/gu)?.filter((token) => token.length >= 2) ?? [];
          if (addressProperty && tokens.length) {
            const pattern = `*${tokens.map((token) => token.replace(/[!*?]/g, "!$&")).join("*")}*`;
            predicates.push(`<fes:PropertyIsLike wildCard="*" singleChar="?" escapeChar="!" matchCase="false"><fes:ValueReference>${xml(addressProperty)}</fes:ValueReference><fes:Literal>${xml(pattern)}</fes:Literal></fes:PropertyIsLike>`);
          } else if (streetProperty && houseProperty) {
            const house = /(\d+[а-яa-z]?(?:\/\d+[а-яa-z]?)?)\s*$/iu.exec(address);
            const street = house ? address.slice(0, house.index).match(/[\p{L}]{2,}/gu)?.at(-1) : undefined;
            if (street && house) {
              predicates.push(`<fes:PropertyIsLike wildCard="*" singleChar="?" escapeChar="!" matchCase="false"><fes:ValueReference>${xml(streetProperty)}</fes:ValueReference><fes:Literal>*${xml(street)}*</fes:Literal></fes:PropertyIsLike>`);
              predicates.push(`<fes:PropertyIsEqualTo><fes:ValueReference>${xml(houseProperty)}</fes:ValueReference><fes:Literal>${xml(house[1]!)}</fes:Literal></fes:PropertyIsEqualTo>`);
            }
          }
        }
        if (targeted && !predicates.length && !queryBbox) { unavailable.push(`${layer.typeName}: в XSD нет поля для переданного ${layerNumbers.length ? "кадастрового номера" : "адреса"}`); continue; }
        const targetUrl = new URL(endpoint);
        // Keep the parcel view in native district coordinates; its advertised engineering CRS is not a geographic projection.
        const parameters: Record<string, string> = { service: "WFS", version: "2.0.0", request: "GetFeature", typeNames: layer.typeName,
          count: String(count), startIndex: String(startIndex), outputFormat: "application/json",
          ...(query.district ? {} : { srsName: "EPSG:4326" }) };
        if (query.district) { parameters.viewparams = `district_id:${query.district.id}`; parameters.sortBy = "gid"; }
        if (queryBbox && predicates.length) {
          if (!geometryProperty) return failedDiscovery(sourceAccess("error", `В XSD ${layer.typeName} нет поля геометрии для совмещенного адресного и пространственного фильтра.`), coverage);
          predicates.push(`<fes:BBOX><fes:ValueReference>${xml(geometryProperty)}</fes:ValueReference><gml:Envelope srsName="urn:ogc:def:crs:OGC:1.3:CRS84"><gml:lowerCorner>${queryBbox[0]} ${queryBbox[1]}</gml:lowerCorner><gml:upperCorner>${queryBbox[2]} ${queryBbox[3]}</gml:upperCorner></gml:Envelope></fes:BBOX>`);
        } else if (queryBbox) parameters.bbox = `${queryBbox.join(",")},EPSG:4326`;
        if (predicates.length) parameters.filter = fesFilter(predicates);
        targetUrl.search = new URLSearchParams(parameters).toString();
        records.push({ externalId: `${layer.typeName}:${layerNumbers.length ? layerNumbers.join(",") : address ?? queryBbox?.join(",") ?? "sample"}:${startIndex}:${count}`,
          url: targetUrl.toString(), title: layer.title, kind: "geometry",
          data: { layer, count, startIndex, capabilitiesUrl: result.document!.url, schemaUrl: schema.document.url,
            sourceCrs: query.district?.srs ? `EPSG:${query.district.srs}` : "EPSG:4326", bbox: queryBbox ?? null,
            cadastralNumber: layerNumbers.length === 1 ? layerNumbers[0] : null, cadastralNumbers: layerNumbers, queriedAddress: address ?? null, target: input.target ?? null, geometryBasis: geometryBasis ?? null,
            cadastralSourceChecked: primaryCadastre.checked, cadastralProjectId: primaryCadastre.checked ? input.target?.projectId : null,
            cadastralEvidence: primaryCadastre.evidence, cadastralCaptures: primaryCadastre.captures,
            nativeCrs: query.district?.srs ? `EPSG:${query.district.srs}` : advertisedType.defaultCrs,
            ...(query.district ? { district: query.district, districtsUrl } : {}),
            queryKind: predicates.length ? layerNumbers.length && cadastralProperty ? "cadastral_number" : "address" : queryBbox ? "spatial_bbox" : "bounded_sample",
            advertisedType } });
      }
      if (!records.length) return failedDiscovery(sourceAccess("no_coverage", unavailable.join("; ") || "Проверенные слои не поддерживают переданный адресный запрос."), coverage);
      return { access: result.access, records, coverage: { ...coverage, limitations: [...coverage.limitations, ...unavailable] } };
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      const url = new URL(record.url);
      const typeName = url.searchParams.get("typeNames");
      const parsedLayer = layerSchema.safeParse(record.data?.layer);
      const layer = parsedLayer.success ? parsedLayer.data : undefined;
      const count = Number(url.searchParams.get("count"));
      const startIndex = Number(url.searchParams.get("startIndex"));
      if (url.origin !== new URL(endpoint).origin || url.pathname !== new URL(endpoint).pathname || !layer || layer.typeName !== typeName ||
        url.searchParams.get("request") !== "GetFeature" || (typeName === PARCEL_TYPE ? url.searchParams.has("srsName") : url.searchParams.get("srsName") !== "EPSG:4326") || !Number.isInteger(count) || count < 1 || count > 25 ||
        !Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > 100_000 || (url.searchParams.get("filter")?.length ?? 0) > 4_000 ||
        (url.searchParams.has("bbox") && !validBbox(url.searchParams.get("bbox")!.split(",").slice(0, 4).map(Number))) ||
        [...url.searchParams.keys()].some(key => !WFS_PARAMETERS.includes(key) || url.searchParams.getAll(key).length !== 1)) {
        return { access: sourceAccess("error", "WFS запрос не соответствует ограниченной конфигурации адаптера."), record };
      }
      if (typeName === PARCEL_TYPE) {
        const district = districtSchema.safeParse(record.data?.district);
        const numbers = z.array(z.string().regex(/^\d{9,14}$/)).min(1).max(10).safeParse(record.data?.cadastralNumbers);
        if (!district.success || !numbers.success || layer.kind !== "land_parcel" || layer.cadastralProperty !== "kad_nomer" ||
          record.data?.queryKind !== "cadastral_number" || url.searchParams.get("viewparams") !== `district_id:${district.data.id}` || url.searchParams.get("sortBy") !== "gid" ||
          numbers.data.some(number => !number.startsWith(`${district.data.regionCode}${district.data.code}`)) ||
          url.searchParams.has("bbox") || url.searchParams.get("filter") !== fesFilter([cadastralPredicate(numbers.data, "kad_nomer")])) {
          return { access: sourceAccess("error", "Точный WFS-запрос участка требует проверенный district_id и безопасный фильтр полного кадастрового номера."), record };
        }
      } else if (url.searchParams.has("viewparams") || url.searchParams.has("sortBy")) {
        return { access: sourceAccess("error", "viewparams и sortBy разрешены только для проверенного параметризованного слоя участков."), record };
      }
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: [host], acceptedMediaTypes: ["application/json", "application/geo+json", ...XML_MEDIA_TYPES],
        limits: { maxBytes: 4 * 1024 * 1024 }, signal: context?.signal });
      if (result.document && /(?:ExceptionReport|ServiceExceptionReport)/.test(decodeText(result.document.body).slice(0, 8_192))) {
        const description = load(decodeText(result.document.body), { xmlMode: true }).text().replace(/\s+/g, " ").trim().slice(0, 1_000);
        return { access: sourceAccess("error", `WFS GetFeature: ${description}`, { httpStatus: result.document.status }), record };
      }
      return { ...result, record: { ...record, data: { ...record.data, layer } } };
    },
    async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
      if (fetched.access.status !== "available" || !fetched.document) throw new Error("WFS source content is unavailable");
      const collection = featureCollectionSchema.parse(JSON.parse(decodeText(fetched.document.body)));
      const crs = collection.crs?.properties?.name;
      const parsedLayer = layerSchema.safeParse(fetched.record.data?.layer);
      const layer = parsedLayer.success ? parsedLayer.data : undefined;
      if (!layer) throw new Error("WFS layer semantics are not configured");
      const geometries: SourceGeometry[] = [];
      const publicFeatures: Record<string, unknown>[] = [];
      const publicProvenance: Provenance[] = [];
      const features = collection.features.map((feature, index) => {
        const properties = publicProperties(feature.properties ?? {}, layer);
        const id = layer.typeName === PARCEL_TYPE && (typeof properties.gid === "string" || typeof properties.gid === "number") ? properties.gid : feature.id ?? null;
        const identity = featureIdentity(properties, layer, fetched.record, fetched.document!.url, index) ?? null;
        let publicGeometry: GeoJsonGeometry | undefined;
        let normalizedGeometry: GeoJsonGeometry | null = null;
        let nativeGeometry: GeoJsonGeometry | undefined;
        if (feature.geometry) {
          if (layer.typeName === PARCEL_TYPE) {
            const district = districtSchema.safeParse(fetched.record.data?.district);
            if (!district.success || Number(properties.district_id) !== district.data.id) throw new Error("Район возвращенного участка не совпадает с точным WFS-запросом.");
          }
          const projected = sourceGeometry(feature.geometry, fetched.record, layer, crs);
          normalizedGeometry = projected.geometry;
          if (projected.transformed) nativeGeometry = feature.geometry;
          const validation = validateGeometry(projected.geometry);
          geometries.push({ kind: layer.kind, geometry: projected.geometry, crs: "EPSG:4326", originalCrs: projected.originalCrs,
            ...(nativeGeometry ? { originalGeometry: nativeGeometry } : {}), accuracy: "official",
            relation: validation.valid && /^(?:Multi)?Polygon$/.test(projected.geometry.type) && layer.kind === "land_parcel" && fetched.record.data?.queryKind === "cadastral_number" &&
              identity?.status === "matched" && identity.subject?.type === "project" ? "confirmed" : "candidate",
            validation: validation.valid ? "valid" : "invalid", warnings: [...projected.warnings, ...validation.warnings],
            provenance: { sourceUrl: fetched.document!.url, locator: `geojson:$.features[${index}].geometry`, quote: String(feature.id ?? index) } });
          if (validation.valid) publicGeometry = projected.geometry;
        }
        const cadastralId = layer.cadastralProperty ? properties[layer.cadastralProperty] : undefined;
        const directAddress = layer.addressProperty ? properties[layer.addressProperty] : undefined;
        const street = layer.streetProperty ? properties[layer.streetProperty] : undefined;
        const house = layer.houseProperty ? properties[layer.houseProperty] : undefined;
        const address = typeof directAddress === "string" ? directAddress :
          typeof street === "string" && (typeof house === "string" || typeof house === "number") ? `${street} ${house}` : undefined;
        if (publicGeometry || address || typeof cadastralId === "string" || typeof cadastralId === "number") {
          publicFeatures.push({ layerRole: layer.kind,
            ...(typeof cadastralId === "string" || typeof cadastralId === "number" ? { cadastralId } : {}),
            ...(address ? { address } : {}), ...(publicGeometry ? { geometry: publicGeometry, crs: "EPSG:4326" } : {}),
            ...(layer.typeName === PARCEL_TYPE ? {
              ...(typeof properties.squ === "number" ? { statedAreaM2: properties.squ } : {}),
              ...(typeof properties.shape_area === "number" ? { polygonAreaM2: properties.shape_area } : {}),
              ...(typeof properties.tsn_ru === "string" ? { purpose: properties.tsn_ru } : {}),
              ...(typeof properties.tsn_kz === "string" ? { purposeKk: properties.tsn_kz } : {}),
            } : {}) });
          publicProvenance.push({ sourceUrl: fetched.document!.url, locator: `geojson:$.features[${index}]` },
            ...Object.keys(properties).map(field => ({ sourceUrl: fetched.document!.url, locator: `geojson:$.features[${index}].properties.${field}`, quote: String(properties[field]) })));
        }
        return { id, sourceFeatureId: feature.id ?? null, properties, geometry: normalizedGeometry, ...(nativeGeometry ? { originalGeometry: nativeGeometry } : {}), identity };
      });
      const semantic = { layer: layer.typeName, kind: layer.kind, features: features.map(({ id, properties, geometry }) => ({ id, properties, geometry }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id))) };
      const text = `${layer.title}\n${features.map((feature) => canonicalJson({ id: feature.id, properties: feature.properties })).join("\n")}`;
      const identities = features.flatMap((feature) => feature.identity ? [feature.identity] : []);
      const identity: SourceIdentityMatch | undefined = sourceTargetFromRecord(fetched.record) ? identities.length && identities.length === features.length &&
        identities.every(value => value.status === identities[0]!.status && canonicalJson(value.subject) === canonicalJson(identities[0]!.subject)) ? identities[0] :
        { status: "ambiguous", subject: null, method: "programmatic", evidence: identities.flatMap((value) => value.evidence),
          reasons: ["Результаты ограниченного запроса не дают единой подтвержденной связи всех геометрий с целью.", ...identities.flatMap((value) => value.reasons)] } : undefined;
      const publicFactsBasis = `${fetched.document.url} — опубликованные ЕГКН кадастровый идентификатор, адрес, заявленная площадь (м²), площадь полигона (м²), целевое назначение, роль слоя и геометрия, без правообладателей и персональных полей. Фактические сведения, статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`;
      const publicProjection = publicFeatures.length && new URL(fetched.document.url).origin === "https://map.gov4c.kz" &&
        new URL(endpoint).origin === "https://map.gov4c.kz" ? { kind: "facts", text: canonicalJson({ features: publicFeatures }), basis: publicFactsBasis,
          sourceUrl: fetched.document.url, provenance: publicProvenance } : undefined;
      return { sourceId: "egkn", externalId: fetched.record.externalId, url: fetched.record.url, title: fetched.record.title ?? layer.title, kind: "geometry",
        fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "wfs-targeted-geojson-4", text,
        pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "geojson:$.features" }] }], extractionStatus: "ready", dates: [], participants: [], geometries,
        ...(identity ? { identity } : {}), provenance: publicProvenance.length ? publicProvenance : [{ sourceUrl: fetched.document.url, locator: "geojson:$.features" }],
        metadata: { layer, features, numberMatched: collection.numberMatched ?? null, numberReturned: features.length,
          capabilitiesUrl: fetched.record.data?.capabilitiesUrl, schemaUrl: fetched.record.data?.schemaUrl, advertisedType: fetched.record.data?.advertisedType,
          target: fetched.record.data?.target, queryKind: fetched.record.data?.queryKind, queriedAddress: fetched.record.data?.queriedAddress,
          cadastralNumber: fetched.record.data?.cadastralNumber, cadastralNumbers: fetched.record.data?.cadastralNumbers,
          cadastralEvidence: fetched.record.data?.cadastralEvidence, cadastralCaptures: fetched.record.data?.cadastralCaptures,
          district: fetched.record.data?.district, districtsUrl: fetched.record.data?.districtsUrl,
          nativeCrs: fetched.record.data?.nativeCrs ?? null, declaredCrs: crs ?? null, requestedCrs: new URL(fetched.record.url).searchParams.get("srsName"),
          bbox: fetched.record.data?.bbox, geometryBasis: fetched.record.data?.geometryBasis, completeness: "bounded_query",
          geometryIsNotProjectLand: layer.kind !== "land_parcel", rightsConfirmed: false, ownershipEstablished: false,
          rawPublicDisplay: false, ...(publicProjection ? { publicProjection, publicFactsPermitted: true, publicFactsBasis } : {}),
          ...(typeof collection.numberMatched === "number" && Number(fetched.record.data?.startIndex ?? 0) + features.length < collection.numberMatched ?
            { nextCursor: String(Number(fetched.record.data?.startIndex ?? 0) + features.length) } : {}) },
        warnings: [...coverage.limitations, ...new Set(geometries.flatMap(geometry => geometry.warnings.filter(warning => /пересчитаны/u.test(warning))))] };
    },
  };
  return adapter;
}
