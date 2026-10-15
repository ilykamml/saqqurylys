import { load } from "cheerio";
import { z } from "zod";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText } from "../extraction.js";
import { canonicalJson, contentHashes } from "../hash.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, GeoJsonGeometry, GeometryKind, NormalizedSourceRecord, SourceAdapter, SourceGeometry, SourceRecord } from "../types.js";

export interface WfsLayer { typeName: string; kind: GeometryKind; title: string }
export interface WfsAdapterOptions { endpoint?: string; layers?: WfsLayer[] }
export interface WfsFeatureType { name: string; title: string; defaultCrs: string | null }
const DEFAULT_LAYERS: WfsLayer[] = [
  { typeName: "egkn:uk_05_085", kind: "cadastral_quarter", title: "Кадастровые кварталы, проверенный слой ЕГКН" },
  { typeName: "egkn:pdp_05_085", kind: "planning_element", title: "Элементы ПДП, проверенный слой ЕГКН" },
];

const featureCollectionSchema = z.object({
  type: z.literal("FeatureCollection"),
  features: z.array(z.object({
    type: z.literal("Feature"), id: z.union([z.string(), z.number()]).optional(),
    geometry: z.object({ type: z.string().min(1), coordinates: z.unknown().optional() }).passthrough().nullable(),
    properties: z.record(z.string(), z.unknown()).nullable().optional(),
  })).max(25),
  crs: z.object({ properties: z.object({ name: z.string() }) }).optional(),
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
  const layers = options.layers ?? DEFAULT_LAYERS;
  const coverage = sourceCoverage("Только настроенные и отдельно проверенные типы WFS, малые выборки WGS84.", [
    "Квартал и элемент ПДП не являются земельным участком ЖК.", "Границы участков отдельных ЖК и массовая выдача страны не подтверждены.",
    "Пространственное пересечение не подтверждает права компании на землю.",
  ]);
  const adapter: SourceAdapter = {
    id: "egkn", name: "ЕГКН, ограниченные геометрии WFS",
    capabilities: adapterCapabilities({ transports: ["wfs", "json", "http"], discovery: true, access: "public", coverage: coverage.description,
      rights: { status: "not_confirmed", note: "Публичный WFS не является лицензией на массовую перепубликацию кадастровых данных." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      const url = new URL(endpoint);
      url.search = new URLSearchParams({ service: "WFS", version: "2.0.0", request: "GetCapabilities" }).toString();
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: [host], acceptedMediaTypes: ["application/xml", "text/xml"],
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
        if (fields.Name) available.push({ name: fields.Name, title: fields.Title ?? fields.Name, defaultCrs: fields.DefaultCRS ?? fields.DefaultSRS ?? null });
      });
      if (!available.length) return failedDiscovery(sourceAccess("error", "WFS GetCapabilities не содержит ожидаемых FeatureType."), coverage);
      const typeName = input.typeName ?? input.externalIds?.typeName ?? input.region?.externalIds?.typeName;
      if (input.region && !typeName) return failedDiscovery(sourceAccess("no_coverage", "Для региона не настроен проверенный WFS typeName."), coverage);
      const selected = layers.filter((layer) => (!typeName || layer.typeName === typeName) && available.some((item) => item.name === layer.typeName));
      if (!selected.length) return failedDiscovery(sourceAccess("no_coverage", "Слой не настроен как проверенный или отсутствует в текущем GetCapabilities."), coverage);
      if (input.bbox && (input.bbox.length !== 4 || !input.bbox.every(Number.isFinite) || input.bbox[0] >= input.bbox[2] || input.bbox[1] >= input.bbox[3] ||
        input.bbox[0] < -180 || input.bbox[2] > 180 || input.bbox[1] < -90 || input.bbox[3] > 90 || (input.bbox[2] - input.bbox[0]) * (input.bbox[3] - input.bbox[1]) > 1)) {
        return failedDiscovery(sourceAccess("error", "WFS bbox должен быть корректным и не превышать один квадратный градус."), coverage);
      }
      const startIndex = input.cursor ? Number(input.cursor) : 0;
      if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > 100_000) return failedDiscovery(sourceAccess("error", "Некорректный WFS startIndex."), coverage);
      const count = Math.min(25, Math.max(1, input.limit ?? 2));
      const records = selected.map((layer): SourceRecord => {
        const target = new URL(endpoint);
        const parameters: Record<string, string> = { service: "WFS", version: "2.0.0", request: "GetFeature", typeNames: layer.typeName,
          count: String(count), startIndex: String(startIndex), outputFormat: "application/json", srsName: "EPSG:4326" };
        if (input.bbox) parameters.bbox = `${input.bbox.join(",")},EPSG:4326`;
        target.search = new URLSearchParams(parameters).toString();
        return { externalId: `${layer.typeName}:${input.bbox?.join(",") ?? "sample"}:${startIndex}:${count}`, url: target.toString(), title: layer.title, kind: "geometry",
          data: { layer, count, startIndex, capabilitiesUrl: result.document!.url, sourceCrs: "EPSG:4326", bbox: input.bbox ?? null,
            advertisedType: available.find((item) => item.name === layer.typeName) } };
      });
      return { access: result.access, records, coverage };
    },
    async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
      const url = new URL(record.url);
      const typeName = url.searchParams.get("typeNames");
      const layer = layers.find((candidate) => candidate.typeName === typeName);
      const count = Number(url.searchParams.get("count"));
      if (url.origin !== new URL(endpoint).origin || url.pathname !== new URL(endpoint).pathname || !layer ||
        url.searchParams.get("request") !== "GetFeature" || url.searchParams.get("srsName") !== "EPSG:4326" || !Number.isInteger(count) || count < 1 || count > 25 ||
        [...url.searchParams.keys()].some((key) => !["service", "version", "request", "typeNames", "count", "startIndex", "outputFormat", "srsName", "bbox"].includes(key))) {
        return { access: sourceAccess("error", "WFS запрос не соответствует ограниченной конфигурации адаптера."), record };
      }
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: [host], acceptedMediaTypes: ["application/json", "application/geo+json"],
        limits: { maxBytes: 4 * 1024 * 1024 }, signal: context?.signal });
      return { ...result, record: { ...record, data: { ...record.data, layer } } };
    },
    async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
      if (fetched.access.status !== "available" || !fetched.document) throw new Error("WFS source content is unavailable");
      const collection = featureCollectionSchema.parse(JSON.parse(decodeText(fetched.document.body)));
      const crs = collection.crs?.properties?.name;
      if (crs && !/(?:4326|CRS84)$/i.test(crs)) throw new Error("WFS returned an unexpected CRS; coordinates were not transformed");
      const layerValue = fetched.record.data?.layer;
      const layer = layerValue && typeof layerValue === "object" && "typeName" in layerValue ? layers.find((candidate) => candidate.typeName === layerValue.typeName) : undefined;
      if (!layer) throw new Error("WFS layer semantics are not configured");
      const geometries: SourceGeometry[] = [];
      const features = collection.features.map((feature, index) => {
        if (feature.geometry) {
          const validation = validateGeometry(feature.geometry);
          geometries.push({ kind: layer.kind, geometry: feature.geometry, crs: "EPSG:4326", originalCrs: crs ?? "requested EPSG:4326", accuracy: "official",
            validation: validation.valid ? "valid" : "invalid", warnings: validation.warnings,
            provenance: { sourceUrl: fetched.document!.url, locator: `geojson:$.features[${index}]`, quote: String(feature.id ?? index) } });
        }
        return { id: feature.id ?? null, properties: feature.properties ?? {}, geometry: feature.geometry ?? null };
      });
      const semantic = { layer: layer.typeName, kind: layer.kind, features: [...features].sort((a, b) => String(a.id).localeCompare(String(b.id))) };
      const text = `${layer.title}\n${features.map((feature) => canonicalJson({ id: feature.id, properties: feature.properties })).join("\n")}`;
      return { sourceId: "egkn", externalId: fetched.record.externalId, url: fetched.record.url, title: fetched.record.title ?? layer.title, kind: "geometry",
        fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "wfs-geojson-1", text,
        pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "geojson:$.features" }] }], extractionStatus: "ready", dates: [], participants: [], geometries,
        provenance: [{ sourceUrl: fetched.document.url, locator: "geojson:$.features" }],
        metadata: { layer, features, numberMatched: collection.numberMatched ?? null, numberReturned: features.length,
          completeness: "bounded_sample", geometryIsNotProjectLand: layer.kind !== "land_parcel", rightsConfirmed: false,
          ...(typeof collection.numberMatched === "number" && Number(fetched.record.data?.startIndex ?? 0) + features.length < collection.numberMatched ?
            { nextCursor: String(Number(fetched.record.data?.startIndex ?? 0) + features.length) } : {}) }, warnings: coverage.limitations };
    },
  };
  return adapter;
}
