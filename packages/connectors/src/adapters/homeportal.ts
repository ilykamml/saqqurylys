import { adapterCapabilities, defaultHttpClient, failedDiscovery, parseJsonDocument, sourceAccess, sourceCoverage } from "../common.js";
import { canonicalJson, contentHashes, normalizeText } from "../hash.js";
import { parseSourceDate } from "../facts.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, NormalizedSourceRecord, SourceAdapter, SourceDate, SourceParticipant, SourceRecord } from "../types.js";

const API = "https://api.homeportal.kz/api/v1";
const HOSTS = ["api.homeportal.kz"];
const JSON_TYPES = ["application/json", "application/problem+json"];
const COVERAGE = sourceCoverage("Опубликованные записи Homeportal, включая завершенные объекты. География определяется внешними кодами источника.", [
  "Отсутствие записи не доказывает отсутствие разрешения или объекта.",
  "Ноль construction_progress не интерпретируется как измеренная готовность.",
]);
const cachedLists = new Map<string, { expires: number; pending: Promise<{ document?: FetchedDocument; access: FetchResult["access"]; rows: Record<string, unknown>[] }> }>();

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

export class HomeportalAdapter implements SourceAdapter {
  readonly name: string;
  readonly capabilities = adapterCapabilities({ transports: ["json", "http"], discovery: true, access: "public",
    coverage: COVERAGE.description, rights: { status: "not_confirmed", note: "Публичный доступ не является открытой лицензией на массовую перепубликацию; нужны ссылка и дата." }, limitations: COVERAGE.limitations });
  constructor(readonly id: "homeportal-search" | "homeportal-detail" | "homeportal-flagged") {
    this.name = id === "homeportal-flagged" ? "Homeportal, отдельный реестр замечаний" : id === "homeportal-detail" ? "Homeportal, карточка объекта" : "Homeportal, обнаружение объектов";
  }

  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const ids = { ...input.region?.externalIds, ...input.externalIds };
    if (this.id === "homeportal-detail") {
      const id = String(ids.objectId ?? input.url?.match(/(?:objects-detail|projects)\/(\d+)/)?.[1] ?? "");
      if (!/^\d{1,10}$/.test(id)) return failedDiscovery(sourceAccess("needs_configuration", "Для карточки нужен externalIds.objectId или URL Homeportal."), COVERAGE);
      return { access: sourceAccess("available", "Идентификатор карточки задан"), records: [{ externalId: id, url: `https://homeportal.kz/ru/projects/${id}`, kind: "project" }], coverage: COVERAGE };
    }
    const cityId = ids.cityId ?? ids.city_id;
    if (this.id !== "homeportal-flagged" && input.region && cityId === undefined) {
      return failedDiscovery(sourceAccess("no_coverage", "Для региона не задан внешний cityId Homeportal."), COVERAGE);
    }
    if (cityId !== undefined && !/^\d{1,8}$/.test(String(cityId))) return failedDiscovery(sourceAccess("error", "Некорректный cityId Homeportal."), COVERAGE);
    const flagged = this.id === "homeportal-flagged";
    const endpoint = `${API}/${flagged ? "illegal-objects" : "getobjects"}`;
    const key = `${endpoint}:${flagged ? "all" : cityId ?? "all"}`;
    const client = context?.http ?? defaultHttpClient;
    let cache = context?.http ? undefined : cachedLists.get(key);
    if (!cache || cache.expires < Date.now()) {
      const pending = (async () => {
        const result = await client.request(endpoint, { method: "POST", json: flagged || cityId === undefined ? {} : { city_id: Number(cityId) },
          allowedHosts: HOSTS, acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
        if (!result.document || result.access.status !== "available") return { ...result, rows: [] };
        try {
          const response = parseJsonDocument({ ...result, record: { externalId: "registry", url: endpoint } });
          const data = object(response.data);
          const objects = data.objects;
          const rows = Array.isArray(objects) ? objects : object(objects).data;
          if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("Unexpected Homeportal registry structure");
          if (rows.length > 10_000) throw new Error("Homeportal registry exceeds 10,000-record bound");
          if (rows.some((row) => !/^\d{1,10}$/.test(String(object(row).id)))) throw new Error("Homeportal registry contains a record without stable id");
          return { ...result, rows: rows as Record<string, unknown>[] };
        } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Homeportal JSON parse failure"), rows: [] }; }
      })();
      cache = { expires: Date.now() + 120_000, pending };
      if (!context?.http) cachedLists.set(key, cache);
    }
    const result = await cache.pending;
    if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, COVERAGE);
    const offset = input.cursor ? Number(input.cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) return failedDiscovery(sourceAccess("error", "Некорректный курсор Homeportal."), COVERAGE);
    const limit = Math.min(5_000, Math.max(1, input.limit ?? 2_000));
    const rows = result.rows.slice(offset, offset + limit);
    return { access: result.access, records: rows.map((row) => ({ externalId: String(row.id),
      url: flagged ? `https://homeportal.kz/ru/illegal-objects#${row.id}` : `https://homeportal.kz/ru/projects/${row.id}`,
      title: string(row.name ?? row.residential_complex) ?? undefined, kind: "project", data: { homeportalRow: row, cityId: cityId ?? null, flagged },
      ...(flagged ? { document: result.document } : {}) })),
      ...(offset + rows.length < result.rows.length ? { nextCursor: String(offset + rows.length) } : {}),
      coverage: flagged ? sourceCoverage("Отдельный опубликованный реестр замечаний Homeportal без подтвержденного фильтра по городу.", [...COVERAGE.limitations, "Запись отражает формулировку источника, а не самостоятельный вывод о правонарушении."]) : COVERAGE };
  }

  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!/^\d{1,10}$/.test(record.externalId)) return { access: sourceAccess("error", "Некорректный идентификатор Homeportal."), record };
    if (this.id === "homeportal-flagged") {
      if (record.document && record.data?.homeportalRow) return { access: sourceAccess("available", "Запись получена из отдельного реестра замечаний.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.homeportalRow };
      let cursor: string | undefined;
      do {
        const result = await this.discover({ cursor }, context);
        if (result.access.status !== "available") return { access: result.access, record };
        const found = result.records.find((candidate) => candidate.externalId === record.externalId);
        if (found) return this.fetch(found, context);
        cursor = result.nextCursor;
      } while (cursor);
      return { access: sourceAccess("not_found", "Запись не найдена в текущей выдаче реестра; прежние версии сохраняются."), record };
    }
    const result = await (context?.http ?? defaultHttpClient).request(`${API}/objects-detail/${record.externalId}`, { allowedHosts: HOSTS, acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
    return { ...result, record };
  }

  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    const response = parseJsonDocument(fetched);
    const flagged = this.id === "homeportal-flagged";
    const data = flagged ? object(fetched.payload ?? fetched.record.data?.homeportalRow) : object(response.data);
    if (flagged && !data.id || !flagged && !Object.keys(object(data.basicData)).length) throw new Error("Homeportal record payload is missing");
    const basic = flagged ? data : object(data.basicData);
    const companies = object(data.companyData);
    const participants: SourceParticipant[] = [];
    const roleFields: Record<string, string> = { developerData: "developer", authorizedData: "authorized_company", supervisingData: "designer_supervisor", technicalSupervisingData: "technical_supervisor" };
    if (flagged) {
      const bin = string(data.developer_bin);
      participants.push({ name: string(data.developer_name), bin: bin && /^\d{12}$/.test(bin) ? bin : null, role: "developer",
        provenance: { sourceUrl: fetched.document!.url, locator: `json:$.data.objects[id=${fetched.record.externalId}].developer_name`, quote: String(data.developer_name ?? "") } });
    } else for (const [field, role] of Object.entries(roleFields)) {
      const participant = object(companies[field] ?? (field === "developerData" ? basic.developerData : undefined));
      if (!Object.keys(participant).length) continue;
      const bin = string(participant.bin);
      participants.push({ name: string(participant.name), bin: bin && /^\d{12}$/.test(bin) ? bin : null, role,
        provenance: { sourceUrl: fetched.document!.url, locator: `json:$.data.companyData.${field}`, quote: canonicalJson({ name: participant.name, bin: participant.bin }) } });
    }
    const title = string(basic.name ?? basic.residential_complex) ?? fetched.record.title ?? fetched.record.externalId;
    const dates: SourceDate[] = [];
    const dateFields: Record<string, string> = { issue_date: "issued_at", start_date: "source_reported_start", commissioning_date: "planned_completion", act_date: "commissioning_act_date", act_registration_date: "act_registered_at" };
    for (const [field, kind] of Object.entries(dateFields)) {
      const raw = string(basic[field]);
      const parsed = raw ? parseSourceDate(raw) : null;
      if (parsed) dates.push({ ...parsed, kind, provenance: { sourceUrl: fetched.document!.url, locator: `json:$.data.basicData.${field}`, quote: raw! } });
    }
    const location = flagged ? basic : object(data.locationData);
    const latitude = location.latitude === null || location.latitude === "" || location.latitude === undefined ? NaN : Number(location.latitude);
    const longitude = location.longitude === null || location.longitude === "" || location.longitude === undefined ? NaN : Number(location.longitude);
    const geometries: NormalizedSourceRecord["geometries"] = Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? [{
      kind: "project_point", geometry: { type: "Point", coordinates: [longitude, latitude] }, crs: "EPSG:4326", originalCrs: "EPSG:4326", accuracy: "source_reported", validation: "valid", warnings: [],
      provenance: { sourceUrl: fetched.document!.url, locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}]` : "json:$.data.locationData", quote: canonicalJson({ latitude: location.latitude, longitude: location.longitude }) },
    }] : [];
    const parts = (Array.isArray(data.apartmentData) ? data.apartmentData : []).map((part) => object(part)).filter((part) => string(part.spot_number)).map((part) => ({ name: string(part.spot_number)! }));
    const significant = { title, address: string(basic.address), authority: basic.authority ?? null, warrantyNumber: basic.warranty_number ?? null,
      dates: dates.map(({ kind, value, precision }) => ({ kind, value, precision })), participants: participants.map(({ name, bin, role }) => ({ name, bin, role })),
      coordinates: geometries.map((geometry) => geometry.geometry), cadastralNumber: location.cadastral_number ?? null, parts,
      flagged, sourceRemark: data.remark ?? data.reason ?? data.description ?? null, constructionProgressUninterpreted: basic.construction_progress ?? null,
      objectData: data.objectData ?? null, apartmentData: data.apartmentData ?? null,
      actNumber: basic.act_number ?? null, reportUrl: basic.link_to_report ?? null };
    const text = [title, string(basic.address), ...participants.map((participant) => `${participant.role}: ${participant.name ?? ""}${participant.bin ? `, БИН ${participant.bin}` : ""}`),
      ...dates.map((date) => `${date.kind}: ${date.provenance.quote}`), flagged ? "Запись в отдельном реестре замечаний Homeportal. Правовая оценка не установлена этим адаптером." : null].filter(Boolean).join("\n");
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title, kind: "project", fetchedAt: fetched.document!.fetchedAt,
      ...contentHashes(fetched.document!.body, significant), parserVersion: "homeportal-json-1", text,
      pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}]` : "json:$.data" }] }],
      extractionStatus: "ready", dates, participants, geometries, provenance: [{ sourceUrl: fetched.document!.url, locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}]` : "json:$.data" }],
      project: { name: title, address: string(basic.address), stage: "unknown", parts,
        ...(object(basic.region).id !== undefined ? { externalRegionId: String(object(basic.region).id) } : {}),
        ...(object(basic.city).id !== undefined || fetched.record.data?.cityId ? { externalCityId: String(object(basic.city).id ?? fetched.record.data?.cityId) } : {}) },
      metadata: { sourceReported: significant, sourceFlagged: flagged, flagIsNotLegalFinding: flagged, constructionProgressInterpretation: "not_established",
        sourceRegion: basic.region ?? null, sourceCity: basic.city ?? null },
      warnings: [...(basic.construction_progress === "0" || basic.construction_progress === 0 ? ["Ноль в construction_progress не имеет подтвержденной интерпретации готовности."] : []),
        ...(flagged ? ["Замечание источника не переносится на другие проекты или весь бренд."] : [])] };
  }
}
