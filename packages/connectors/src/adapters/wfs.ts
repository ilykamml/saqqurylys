import { load } from "cheerio";
import { z } from "zod";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText } from "../extraction.js";
import { canonicalJson, contentHashes } from "../hash.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, GeoJsonGeometry, GeometryKind, NormalizedSourceRecord, Provenance, SourceAdapter, SourceGeometry, SourceIdentityMatch, SourceRecord } from "../types.js";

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
  { typeName: "egkn:uk_05_085", kind: "cadastral_quarter", title: "Кадастровые кварталы, проверенный слой ЕГКН" },
  { typeName: "egkn:pdp_05_085", kind: "planning_element", title: "Элементы ПДП, проверенный слой ЕГКН" },
  { typeName: "egkn:ned_05_085", kind: "building_footprint", title: "Недвижимость, Оскемен", cadastralProperty: "kad_n", streetProperty: "name_ulic", houseProperty: "nomer_dom" },
];
const WFS_PARAMETERS = ["service", "version", "request", "typeNames", "count", "startIndex", "outputFormat", "srsName", "bbox", "filter"];
const XML_MEDIA_TYPES = ["application/xml", "text/xml", "application/gml+xml"];
const xml = (value: string) => value.replace(/[<>&"']/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character]!);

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
    const equal = requested.data.some((value) => String(actual).trim() === value.trim());
    return { status: equal && target.projectId ? "matched" : equal ? "ambiguous" : "unrelated",
      subject: equal && target.projectId ? { type: "project", id: target.projectId } : null, method: "programmatic",
      evidence: [{ sourceUrl, locator: `geojson:$.features[${index}].properties.${layer.cadastralProperty}`, quote: String(actual) }],
      reasons: [equal ? "Кадастровый номер в официальном слое точно совпадает с номером, переданным для цели; тип объекта сохранен, права на землю не устанавливались." :
        "Кадастровый номер результата отличается от номера, переданного для цели."] };
  }
  const address = layer.streetProperty && layer.houseProperty ? `${String(properties[layer.streetProperty] ?? "")} ${String(properties[layer.houseProperty] ?? "")}` : "";
  const identity = matchSourceTarget([Object.entries(properties).map(([key, value]) => `${key}: ${typeof value === "object" ? canonicalJson(value) : String(value ?? "")}`).join("\n"), address].filter(Boolean).join("\n"), target, sourceUrl);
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
      let layers: WfsLayer[];
      let bbox: [number, number, number, number] | undefined;
      let cadastralNumbers: string[];
      let geometryBasis: string | undefined;
      try {
        layers = context?.settings?.layers === undefined ? configuredLayers : z.array(layerSchema).max(20).parse(context.settings.layers);
        const cadastralValue = input.externalIds?.cadastralNumber ?? input.externalIds?.cadnum ?? context?.settings?.cadastralNumber;
        cadastralNumbers = [...new Set(z.array(z.string().trim().regex(/^[\d:./ -]{3,80}$/)).max(10).parse(cadastralValue === undefined ?
          input.target?.cadastralNumbers ?? context?.settings?.cadastralNumbers ?? [] : [String(cadastralValue)]))];
        const geometry = input.externalIds?.geometry ?? context?.settings?.geometry;
        bbox = input.bbox ?? (geometry === undefined ? undefined : geometryBounds(geometry));
        geometryBasis = input.bbox ? "input_bbox" : geometry === undefined ? undefined : "supplied_geometry";
        if (!bbox && !cadastralNumbers.length && input.target?.point) {
          geometryBounds({ type: "Point", coordinates: input.target.point });
          const [longitude, latitude] = input.target.point;
          // A small search envelope, not a parcel or a positional-accuracy assertion.
          bbox = [longitude - 0.0005, latitude - 0.0005, longitude + 0.0005, latitude + 0.0005];
          geometryBasis = "target_point";
        }
        if (bbox && !validBbox(bbox)) throw new Error("WFS bbox должен быть корректным и не превышать один квадратный градус.");
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Некорректная конфигурация WFS."), coverage); }
      const typeName = input.typeName ?? input.externalIds?.typeName ?? input.region?.externalIds?.typeName ?? context?.settings?.typeName;
      const cadastralNumber = cadastralNumbers.length === 1 ? cadastralNumbers[0] : undefined;
      const address = input.externalIds?.address === undefined ? input.target?.address ?? (typeof context?.settings?.address === "string" ? context.settings.address : undefined) : String(input.externalIds.address);
      const targeted = Boolean(input.target || cadastralNumbers.length || address || bbox);
      const city = input.target?.city ?? input.region?.name;
      const knownCityRegion = city && /^(?:Оскемен|Өскемен|Усть[- ]Каменогорск|Oskemen|Ust Kamenogorsk)$/iu.test(city) ? "05_085" : "";
      const regionCode = String(input.externalIds?.regionCode ?? input.region?.externalIds?.regionCode ?? context?.settings?.regionCode ??
        cadastralNumbers[0]?.match(/^(\d{2})[:.-](\d{3})/)?.slice(1).join("_") ?? knownCityRegion);
      const parcelTypes = available.filter((type) => parcelDescription(type) && (!typeName || type.name === typeName) &&
        (!regionCode || type.name.endsWith(`_${regionCode.replace(/[:-]/g, "_")}`)));
      const selected: WfsLayer[] = [
        ...layers.filter((layer) => (!typeName || layer.typeName === typeName) && available.some((item) => item.name === layer.typeName)),
        ...parcelTypes.filter((type) => !layers.some((layer) => layer.typeName === type.name)).map((type): WfsLayer => ({ typeName: type.name, kind: "land_parcel", title: type.title })),
      ].filter((layer) => (!targeted || Boolean(typeName) || layer.kind === "land_parcel" || layer.kind === "building_footprint") &&
        (!targeted || Boolean(typeName) || Boolean(regionCode) && layer.typeName.endsWith(`_${regionCode.replace(/[:-]/g, "_")}`) ||
          Boolean(bbox) && (layer.kind === "land_parcel" || layer.kind === "building_footprint")));
      if (typeName && typeof typeName !== "string") return failedDiscovery(sourceAccess("error", "WFS typeName должен быть строкой."), coverage);
      if (!selected.length) return failedDiscovery(sourceAccess("no_coverage", "Подходящий опубликованный слой участков не найден. Передайте проверенный typeName/regionCode; ned, кварталы и ПДП не переименовываются в участки."), coverage);
      if (selected.length > 5) return failedDiscovery(sourceAccess("needs_configuration", "Уточните регион или typeName: запрос затрагивает более пяти WFS-слоев."), coverage);
      if (targeted && !cadastralNumbers.length && !address && !bbox) return failedDiscovery(sourceAccess("needs_configuration", "Для адресного WFS-запроса нужны cadastralNumbers, cadastralNumber, address, bbox, target.point или GeoJSON geometry."), coverage);
      const startIndex = input.cursor ? Number(input.cursor) : 0;
      if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > 100_000) return failedDiscovery(sourceAccess("error", "Некорректный WFS startIndex."), coverage);
      if (input.limit !== undefined && (!Number.isFinite(input.limit) || input.limit < 1)) return failedDiscovery(sourceAccess("error", "WFS limit должен быть положительным числом."), coverage);
      const count = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 2)));
      const records: SourceRecord[] = [];
      const unavailable: string[] = [];
      for (let layer of selected) {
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
        const cadastralProperty = layer.cadastralProperty ?? fields.find((field) => /^(?:cad(?:astral)?(?:number|num|no)|cadnumb|kadastr(?:number|num|no)?|kadnom|kadnum|kadn|cadastralnumber|кадастровыйномер)$/u.test(field.name.toLowerCase().replace(/[^a-zа-я0-9]/gu, "")))?.name;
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
        if (cadastralNumbers.length && cadastralProperty) {
          const exact = cadastralNumbers.map((value) => `<fes:PropertyIsEqualTo><fes:ValueReference>${xml(cadastralProperty)}</fes:ValueReference><fes:Literal>${xml(value)}</fes:Literal></fes:PropertyIsEqualTo>`);
          predicates.push(exact.length === 1 ? exact[0]! : `<fes:Or>${exact.join("")}</fes:Or>`);
        }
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
        if (targeted && !predicates.length && !bbox) { unavailable.push(`${layer.typeName}: в XSD нет поля для переданного ${cadastralNumbers.length ? "кадастрового номера" : "адреса"}`); continue; }
        const targetUrl = new URL(endpoint);
        const parameters: Record<string, string> = { service: "WFS", version: "2.0.0", request: "GetFeature", typeNames: layer.typeName,
          count: String(count), startIndex: String(startIndex), outputFormat: "application/json", srsName: "EPSG:4326" };
        if (bbox && predicates.length) {
          if (!geometryProperty) return failedDiscovery(sourceAccess("error", `В XSD ${layer.typeName} нет поля геометрии для совмещенного адресного и пространственного фильтра.`), coverage);
          predicates.push(`<fes:BBOX><fes:ValueReference>${xml(geometryProperty)}</fes:ValueReference><gml:Envelope srsName="urn:ogc:def:crs:OGC:1.3:CRS84"><gml:lowerCorner>${bbox[0]} ${bbox[1]}</gml:lowerCorner><gml:upperCorner>${bbox[2]} ${bbox[3]}</gml:upperCorner></gml:Envelope></fes:BBOX>`);
        } else if (bbox) parameters.bbox = `${bbox.join(",")},EPSG:4326`;
        if (predicates.length) parameters.filter = `<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2">${predicates.length > 1 ? `<fes:And>${predicates.join("")}</fes:And>` : predicates[0]}</fes:Filter>`;
        targetUrl.search = new URLSearchParams(parameters).toString();
        records.push({ externalId: `${layer.typeName}:${cadastralNumbers.length ? cadastralNumbers.join(",") : address ?? bbox?.join(",") ?? "sample"}:${startIndex}:${count}`,
          url: targetUrl.toString(), title: layer.title, kind: "geometry",
          data: { layer, count, startIndex, capabilitiesUrl: result.document!.url, schemaUrl: schema.document.url, sourceCrs: "EPSG:4326", bbox: bbox ?? null,
            cadastralNumber: cadastralNumber ?? null, cadastralNumbers, queriedAddress: address ?? null, target: input.target ?? null, geometryBasis: geometryBasis ?? null,
            queryKind: predicates.length ? cadastralNumbers.length && cadastralProperty ? "cadastral_number" : "address" : bbox ? "spatial_bbox" : "bounded_sample",
            advertisedType: available.find((item) => item.name === layer.typeName) } });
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
        url.searchParams.get("request") !== "GetFeature" || url.searchParams.get("srsName") !== "EPSG:4326" || !Number.isInteger(count) || count < 1 || count > 25 ||
        !Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > 100_000 || (url.searchParams.get("filter")?.length ?? 0) > 4_000 ||
        (url.searchParams.has("bbox") && !validBbox(url.searchParams.get("bbox")!.split(",").slice(0, 4).map(Number))) ||
        [...url.searchParams.keys()].some((key) => !WFS_PARAMETERS.includes(key))) {
        return { access: sourceAccess("error", "WFS запрос не соответствует ограниченной конфигурации адаптера."), record };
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
      if (crs && !/(?:4326|CRS84)$/i.test(crs)) throw new Error("WFS returned an unexpected CRS; coordinates were not transformed");
      const parsedLayer = layerSchema.safeParse(fetched.record.data?.layer);
      const layer = parsedLayer.success ? parsedLayer.data : undefined;
      if (!layer) throw new Error("WFS layer semantics are not configured");
      const geometries: SourceGeometry[] = [];
      const publicFeatures: Record<string, unknown>[] = [];
      const publicProvenance: Provenance[] = [];
      const features = collection.features.map((feature, index) => {
        let publicGeometry: GeoJsonGeometry | undefined;
        if (feature.geometry) {
          const validation = validateGeometry(feature.geometry);
          geometries.push({ kind: layer.kind, geometry: feature.geometry, crs: "EPSG:4326", originalCrs: crs ?? "requested EPSG:4326", accuracy: "official",
            validation: validation.valid ? "valid" : "invalid", warnings: validation.warnings,
            provenance: { sourceUrl: fetched.document!.url, locator: `geojson:$.features[${index}]`, quote: String(feature.id ?? index) } });
          if (validation.valid) publicGeometry = { type: feature.geometry.type, coordinates: feature.geometry.coordinates };
        }
        const properties = feature.properties ?? {};
        const cadastralId = layer.cadastralProperty ? properties[layer.cadastralProperty] : undefined;
        const directAddress = layer.addressProperty ? properties[layer.addressProperty] : undefined;
        const street = layer.streetProperty ? properties[layer.streetProperty] : undefined;
        const house = layer.houseProperty ? properties[layer.houseProperty] : undefined;
        const address = typeof directAddress === "string" ? directAddress :
          typeof street === "string" && (typeof house === "string" || typeof house === "number") ? `${street} ${house}` : undefined;
        if (publicGeometry || address || typeof cadastralId === "string" || typeof cadastralId === "number") {
          publicFeatures.push({ layerRole: layer.kind,
            ...(typeof cadastralId === "string" || typeof cadastralId === "number" ? { cadastralId } : {}),
            ...(address ? { address } : {}), ...(publicGeometry ? { geometry: publicGeometry } : {}) });
          publicProvenance.push({ sourceUrl: fetched.document!.url, locator: `geojson:$.features[${index}]` });
        }
        return { id: feature.id ?? null, properties, geometry: feature.geometry ?? null,
          identity: featureIdentity(properties, layer, fetched.record, fetched.document!.url, index) ?? null };
      });
      const semantic = { layer: layer.typeName, kind: layer.kind, features: [...features].sort((a, b) => String(a.id).localeCompare(String(b.id))) };
      const text = `${layer.title}\n${features.map((feature) => canonicalJson({ id: feature.id, properties: feature.properties })).join("\n")}`;
      const identities = features.flatMap((feature) => feature.identity ? [feature.identity] : []);
      const identity: SourceIdentityMatch | undefined = sourceTargetFromRecord(fetched.record) ? identities.length && identities.length === features.length &&
        identities.every((value) => value.status === "matched" && canonicalJson(value.subject) === canonicalJson(identities[0]!.subject)) ? identities[0] :
        { status: "ambiguous", subject: null, method: "programmatic", evidence: identities.flatMap((value) => value.evidence),
          reasons: ["Результаты ограниченного запроса не дают единой подтвержденной связи всех геометрий с целью.", ...identities.flatMap((value) => value.reasons)] } : undefined;
      const publicFactsBasis = `${fetched.document.url} — опубликованные ЕГКН кадастровый идентификатор, адрес, роль слоя и исходная геометрия, без правообладателей и персональных полей. Фактические сведения, статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`;
      const publicProjection = publicFeatures.length && new URL(fetched.document.url).origin === "https://map.gov4c.kz" &&
        new URL(endpoint).origin === "https://map.gov4c.kz" ? { kind: "facts", text: canonicalJson({ features: publicFeatures }), basis: publicFactsBasis,
          sourceUrl: fetched.document.url, provenance: publicProvenance } : undefined;
      return { sourceId: "egkn", externalId: fetched.record.externalId, url: fetched.record.url, title: fetched.record.title ?? layer.title, kind: "geometry",
        fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "wfs-targeted-geojson-2", text,
        pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "geojson:$.features" }] }], extractionStatus: "ready", dates: [], participants: [], geometries,
        ...(identity ? { identity } : {}), provenance: [{ sourceUrl: fetched.document.url, locator: "geojson:$.features" }],
        metadata: { layer, features, numberMatched: collection.numberMatched ?? null, numberReturned: features.length,
          capabilitiesUrl: fetched.record.data?.capabilitiesUrl, schemaUrl: fetched.record.data?.schemaUrl, advertisedType: fetched.record.data?.advertisedType,
          target: fetched.record.data?.target, queryKind: fetched.record.data?.queryKind, queriedAddress: fetched.record.data?.queriedAddress,
          cadastralNumber: fetched.record.data?.cadastralNumber, cadastralNumbers: fetched.record.data?.cadastralNumbers,
          bbox: fetched.record.data?.bbox, geometryBasis: fetched.record.data?.geometryBasis, completeness: "bounded_query",
          geometryIsNotProjectLand: layer.kind !== "land_parcel", rightsConfirmed: false, ownershipEstablished: false,
          rawPublicDisplay: false, ...(publicProjection ? { publicProjection, publicFactsPermitted: true, publicFactsBasis } : {}),
          ...(typeof collection.numberMatched === "number" && Number(fetched.record.data?.startIndex ?? 0) + features.length < collection.numberMatched ?
            { nextCursor: String(Number(fetched.record.data?.startIndex ?? 0) + features.length) } : {}) }, warnings: coverage.limitations };
    },
  };
  return adapter;
}
