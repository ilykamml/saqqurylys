import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, parseJsonDocument, sourceAccess, sourceCoverage } from "../common.js";
import { canonicalJson, contentHashes, normalizeText } from "../hash.js";
import { parseSourceDate } from "../facts.js";
import { matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { validatePublicUrl } from "../http.js";
import { extractHomeportalImageCandidates } from "../image-candidates.js";
import { homeportalLookup } from "../homeportal-registry.js";
import { projectContactHash } from "../project-contact.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, NormalizedSourceRecord, Provenance, SourceAdapter, SourceDate, SourceParticipant, SourceRecord } from "../types.js";

const API = "https://api.homeportal.kz/api/v1";
const HOSTS = ["api.homeportal.kz"];
const JSON_TYPES = ["application/json", "application/problem+json"];
const COVERAGE = sourceCoverage("Опубликованные записи Homeportal, включая завершенные объекты. География определяется внешними кодами источника.", [
  "Отсутствие записи не доказывает отсутствие разрешения или объекта.",
  "Ноль construction_progress не интерпретируется как измеренная готовность.",
]);
const cachedLists = new Map<string, { expires: number; pending: Promise<{ document?: FetchedDocument; access: FetchResult["access"]; rows: Record<string, unknown>[]; lastPage?: number }> }>();

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

function rawString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

/** The portal's route label and the identifier's document family are independent source facts. */
function legalBasisMetadata(basic: Record<string, unknown>) {
  const rawNumber = rawString(basic.warranty_number);
  const rawAuthorityLabel = rawString(object(basic.authority).name);
  const number = rawNumber?.trim() ?? "";
  const label = rawAuthorityLabel?.trim() ?? "";
  const documentKind = /^KZ\d{2}VWE\d{8}$/iu.test(number) ? "construction_notification" :
    /^KZ\d{2}PDD\d{8}$/iu.test(number) ? "equity_fundraising_permit" : "unknown";
  const sourceReportedRoute = /^(?:Гарантия(?:\s+АО)?(?:\s*[«"]?(?:КЖК|Казахстанская жилищная компания)[»"]?)?|КЖК|Кепілдік)$/iu.test(label) ? "khc_guarantee" :
    /^Разрешение МИО$/iu.test(label) ? "mio_unspecified" : /^Участие БВУ$/iu.test(label) ? "bank_participation" : "unknown";
  const bank = object(basic.name_of_stb);
  return { documentKind, sourceReportedRoute, rawNumber, rawAuthorityLabel, rawIssueDate: rawString(basic.issue_date),
    bankNameRu: rawString(bank.name_ru), bankNameKz: rawString(bank.name_kz) };
}

type HomeportalCompletionCard = {
  /** basicData dates describe the object card; apartmentData labels do not establish per-part dates. */
  scope: "object_card";
  partNames: string[];
  planned: { raw: string | null; value: string | null; precision: SourceDate["precision"] | null; provenance: Provenance };
  actualCompletion: { state: "absent" | "present" | "unavailable"; raw: string | null; value: string | null; precision: SourceDate["precision"] | null; provenance: Provenance };
};

/** A card-wide deadline must consume the whole field; prose can describe different parts and dates. */
function parseCardPlannedDate(raw: string) {
  const parsed = parseSourceDate(raw);
  if (parsed?.precision !== "quarter") return parsed;
  const quarter = raw.trim().match(/^(?:IV|III|II|I|[1-4])\s*(?:(?:квартал|тоқсан)[\p{L}]*|кв\.?)\s*(\d{4})(?:\s*(?:года?|г\.?|жыл(?:ғы)?))?$/iu);
  return quarter && Number(quarter[1]) > 0 ? parsed : null;
}

function completionCardMetadata(basic: Record<string, unknown>, partNames: string[], sourceUrl: string): HomeportalCompletionCard {
  const plannedRaw = typeof basic.commissioning_date === "string" ? basic.commissioning_date : null;
  const actualRaw = typeof basic.act_date === "string" ? basic.act_date : null;
  const planned = plannedRaw ? parseCardPlannedDate(plannedRaw) : null;
  const actual = actualRaw ? parseSourceDate(actualRaw) : null;
  const explicitlyAbsent = Object.hasOwn(basic, "act_date") && (basic.act_date === null || typeof basic.act_date === "string" && !basic.act_date.trim());
  return { scope: "object_card", partNames,
    planned: { raw: plannedRaw, value: planned?.value ?? null, precision: planned?.precision ?? null,
      provenance: { sourceUrl, locator: "json:$.data.basicData.commissioning_date", ...(Object.hasOwn(basic, "commissioning_date") ? { quote: plannedRaw ?? canonicalJson(basic.commissioning_date) } : {}) } },
    actualCompletion: { state: explicitlyAbsent ? "absent" : actual ? "present" : "unavailable", raw: actualRaw,
      value: actual?.value ?? null, precision: actual?.precision ?? null,
      provenance: { sourceUrl, locator: "json:$.data.basicData.act_date", ...(Object.hasOwn(basic, "act_date") ? { quote: actualRaw ?? canonicalJson(basic.act_date) } : {}) } } };
}

function attachmentRecords(data: unknown, project: SourceRecord, sourceUrl: string): SourceRecord[] {
  if (!Array.isArray(data)) throw new Error("Homeportal report files response must contain a data array");
  const attachments: SourceRecord[] = [];
  for (const [groupIndex, value] of data.entries()) {
    const group = object(value);
    if (!Array.isArray(group.files)) throw new Error("Homeportal report file group is missing files");
    for (const [index, value] of group.files.entries()) {
      const file = object(value);
      const url = string(file.file_url);
      if (!url || !string(file.id)) throw new Error("Homeportal report attachment is missing id or file_url");
      const documentUrl = validatePublicUrl(new URL(url, API).toString(), ["api.homeportal.kz", "homeportal.kz", "khc.kz", "www.khc.kz"]).toString();
      attachments.push({ externalId: `${project.externalId}:report-file:${file.id}`, url: documentUrl, kind: "document",
        title: string(file.file_name) ?? undefined, data: { homeportalAttachment: true, parentObjectId: project.externalId,
          target: project.data?.target, parentFacts: project.data?.parentFacts, reportYear: group.report_year ?? null,
          provenance: { sourceUrl, locator: `json:$.data[${groupIndex}].files[${index}].file_url`, quote: url } } });
    }
  }
  return attachments;
}

export class HomeportalAdapter implements SourceAdapter {
  readonly name: string;
  readonly capabilities = adapterCapabilities({ transports: ["json", "http", "pdf", "html"], discovery: true, access: "public",
    coverage: COVERAGE.description, rights: { status: "not_confirmed", note: "Публичный доступ не является открытой лицензией на массовую перепубликацию; нужны ссылка и дата." }, limitations: COVERAGE.limitations });
  constructor(readonly id: "homeportal-search" | "homeportal-detail" | "homeportal-flagged") {
    this.name = id === "homeportal-flagged" ? "Homeportal, отдельный реестр замечаний" : id === "homeportal-detail" ? "Homeportal, карточка объекта" : "Homeportal, обнаружение объектов";
  }

  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const result = await this.discoverRecords(input, context);
    if (this.id === "homeportal-search" && input.target?.projectId && !result.homeportalLookup) {
      result.homeportalLookup = homeportalLookup(input, result.access);
    }
    return result;
  }

  private async discoverRecords(input: DiscoveryInput, context?: ConnectorContext): Promise<DiscoveryResult> {
    const ids = { ...input.region?.externalIds, ...input.externalIds };
    if (this.id === "homeportal-detail" || this.id !== "homeportal-flagged" && (ids.objectId !== undefined || input.url?.match(/(?:objects-detail|projects)\/\d+/))) {
      const id = String(ids.objectId ?? input.url?.match(/(?:objects-detail|projects)\/(\d+)/)?.[1] ?? "");
      if (!/^\d{1,10}$/.test(id)) return failedDiscovery(sourceAccess("needs_configuration", "Для карточки нужен externalIds.objectId или URL Homeportal."), COVERAGE);
      const fetched = await this.fetch({ externalId: id, url: `https://homeportal.kz/ru/projects/${id}`, kind: "project", data: { target: input.target } }, context);
      if (!fetched.document || fetched.access.status !== "available") return failedDiscovery(fetched.access, COVERAGE);
      const attachments = fetched.record.data?.attachments as SourceRecord[] | undefined;
      return { access: fetched.access, records: [{ ...fetched.record, document: fetched.document }, ...(attachments ?? [])], coverage: COVERAGE };
    }
    const cityId = ids.cityId ?? ids.city_id;
    if (this.id !== "homeportal-flagged" && input.region && cityId === undefined) {
      return failedDiscovery(sourceAccess("no_coverage", "Для региона не задан внешний cityId Homeportal."), COVERAGE);
    }
    if (cityId !== undefined && !/^\d{1,8}$/.test(String(cityId))) return failedDiscovery(sourceAccess("error", "Некорректный cityId Homeportal."), COVERAGE);
    const flagged = this.id === "homeportal-flagged";
    const requestedQuery = input.query?.trim() || input.target?.projectName || (input.target?.bins?.length === 1 ? input.target.bins[0] : undefined);
    const lookupQuery = requestedQuery ? projectSearchName(requestedQuery) : undefined;
    const [pageText, offsetText] = input.cursor?.split(":") ?? ["1", "0"];
    const page = Number(pageText);
    const offset = Number(offsetText);
    if (!Number.isSafeInteger(page) || page < 1 || page > 500 || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) return failedDiscovery(sourceAccess("error", "Некорректный курсор Homeportal."), COVERAGE);
    const endpoint = `${API}/${flagged ? "illegal-objects" : "getobjects"}`;
    const key = `${endpoint}:${flagged ? "all" : cityId ?? "all"}:${lookupQuery ?? ""}:${page}`;
    const client = context?.http ?? defaultHttpClient;
    let cache = context?.http ? undefined : cachedLists.get(key);
    if (!cache || cache.expires < Date.now()) {
      const pending = (async () => {
        const result = await client.request(flagged ? endpoint : `${endpoint}?page=${page}`, { method: "POST",
          json: flagged ? {} : { ...(cityId === undefined ? {} : { city_id: Number(cityId) }), ...(lookupQuery ? { search: lookupQuery } : {}), is_paginate: 1 },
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
          const lastPage = Number(object(objects).last_page ?? 1);
          if (!Number.isSafeInteger(lastPage) || lastPage < page || lastPage > 500 ||
            object(objects).current_page !== undefined && Number(object(objects).current_page) !== page) throw new Error("Unexpected Homeportal pagination metadata");
          return { ...result, rows: rows as Record<string, unknown>[], lastPage };
        } catch (error) { return { ...result, access: sourceAccess("error", error instanceof Error ? error.message : "Homeportal JSON parse failure", { checkedAt: result.document.fetchedAt }), rows: [] }; }
      })();
      cache = { expires: Date.now() + 120_000, pending };
      if (!context?.http) cachedLists.set(key, cache);
    }
    const result = await cache.pending;
    if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, COVERAGE),
      ...(flagged ? {} : { homeportalLookup: homeportalLookup(input, result.access, result.document) }) };
    const needle = lookupQuery?.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const candidates = result.rows.filter((row) => {
      if (!needle) return true;
      if (/^\d{12}$/.test(lookupQuery!)) return [row.bin, row.authorizedBin, row.developer_bin, row.authorized_bin].some((bin) => String(bin ?? "") === lookupQuery);
      return [row.name, row.residential_complex, row.developerName, row.authorizedName, row.developer_name, row.address].some((value) =>
        typeof value === "string" && value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().includes(needle));
    });
    const limit = Math.min(100, Math.max(1, input.limit ?? 20));
    const rows = candidates.slice(offset, offset + limit);
    return { access: result.access, records: rows.map((row) => ({ externalId: String(row.id),
      url: flagged ? `https://homeportal.kz/ru/illegal-objects#${row.id}` : `https://homeportal.kz/ru/projects/${row.id}`,
      title: string(row.name ?? row.residential_complex) ?? undefined, kind: "project", data: { homeportalRow: row, cityId: cityId ?? null, flagged, target: input.target, lookupQuery: lookupQuery ?? null },
      ...(flagged ? { document: result.document } : {}) })),
      ...(offset + rows.length < candidates.length ? { nextCursor: `${page}:${offset + rows.length}` } : page < (result.lastPage ?? 1) ? { nextCursor: `${page + 1}:0` } : {}),
      ...(flagged ? {} : { homeportalLookup: homeportalLookup(input, result.access, result.document) }),
      coverage: flagged ? sourceCoverage("Отдельный опубликованный реестр замечаний Homeportal без подтвержденного фильтра по городу.", [...COVERAGE.limitations, "Запись отражает формулировку источника, а не самостоятельный вывод о правонарушении."]) : COVERAGE };
  }

  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (record.data?.homeportalAttachment === true) {
      const result = await (context?.http ?? defaultHttpClient).request(record.url, { allowedHosts: ["api.homeportal.kz", "homeportal.kz", "khc.kz", "www.khc.kz"],
        acceptedMediaTypes: ["application/pdf", "application/octet-stream", "text/html"], signal: context?.signal });
      return { ...result, record };
    }
    if (!/^\d{1,10}$/.test(record.externalId)) return { access: sourceAccess("error", "Некорректный идентификатор Homeportal."), record };
    if (this.id === "homeportal-flagged") {
      if (record.document && record.data?.homeportalRow) return { access: sourceAccess("available", "Запись получена из отдельного реестра замечаний.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.homeportalRow };
      let cursor: string | undefined;
      do {
        const result = await this.discover({ cursor, target: sourceTargetFromRecord(record) }, context);
        if (result.access.status !== "available") return { access: result.access, record };
        const found = result.records.find((candidate) => candidate.externalId === record.externalId);
        if (found) return this.fetch(found, context);
        cursor = result.nextCursor;
      } while (cursor);
      return { access: sourceAccess("not_found", "Запись не найдена в текущей выдаче реестра; прежние версии сохраняются."), record };
    }
    if (record.document) return { access: sourceAccess("available", "Карточка получена при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    const client = context?.http ?? defaultHttpClient;
    const result = await client.request(`${API}/objects-detail/${record.externalId}`, { allowedHosts: HOSTS, acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
    if (!result.document || result.access.status !== "available") return { ...result, record };
    try {
      const response = parseJsonDocument({ ...result, record });
      const data = object(response.data);
      const basic = object(data.basicData);
      if (!Object.keys(basic).length) throw new Error("Homeportal detail has no basicData");
      const parentFacts = [basic.name, basic.address, ...Object.values(object(data.companyData)).flatMap((value) => {
        const company = object(value);
        return [company.name, company.bin];
      })].map(string).filter(Boolean).join("\n");
      const enriched = { ...record, title: string(basic.name) ?? record.title, data: { ...record.data, parentFacts } };
      const endpoint = `${API}/public/objects/${record.externalId}/reports/files`;
      const files = await client.request(endpoint, { allowedHosts: HOSTS, acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
      let attachments: SourceRecord[] = [];
      let attachmentsAccess = files.access;
      if (files.document && files.access.status === "available") {
        try { attachments = attachmentRecords(parseJsonDocument({ ...files, record }).data, enriched, endpoint); }
        catch (error) { attachmentsAccess = sourceAccess("error", error instanceof Error ? error.message : "Homeportal report files parse failure"); }
      }
      const reportUrl = string(basic.link_to_report);
      if (reportUrl) {
        try {
          const url = validatePublicUrl(new URL(reportUrl, API).toString(), ["api.homeportal.kz", "homeportal.kz", "khc.kz", "www.khc.kz"]).toString();
          if (!attachments.some((attachment) => attachment.url === url)) attachments.push({
            externalId: `${record.externalId}:report-link`, url, kind: "document", title: "link_to_report",
            data: { homeportalAttachment: true, parentObjectId: record.externalId, target: record.data?.target, parentFacts,
              provenance: { sourceUrl: result.document.url, locator: "json:$.data.basicData.link_to_report", quote: reportUrl } },
          });
        } catch (error) { attachmentsAccess = sourceAccess("error", error instanceof Error ? error.message : "Homeportal report URL is invalid"); }
      }
      return { ...result, record: { ...enriched, data: { ...enriched.data, attachments, attachmentsAccess } } };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Homeportal detail parse failure"), record }; }
  }

  async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
    if (fetched.record.data?.homeportalAttachment === true) {
      const normalized = await normalizeFetchedDocument(this.id, fetched, "document", context);
      const target = sourceTargetFromRecord(fetched.record);
      if (target) normalized.identity = matchSourceTarget(String(fetched.record.data.parentFacts ?? ""), target, `${API}/objects-detail/${fetched.record.data.parentObjectId}`);
      normalized.metadata = { ...normalized.metadata, parentObjectId: fetched.record.data.parentObjectId, reportYear: fetched.record.data.reportYear, rawPublicDisplay: false };
      const provenance = fetched.record.data.provenance as Provenance | undefined;
      if (provenance) normalized.provenance.push(provenance);
      return normalized;
    }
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
    const fieldProvenance: Provenance[] = [];
    const addField = (field: string, value: unknown, exact = false) => {
      const text = exact ? rawString(value) : string(value);
      if (text !== null) fieldProvenance.push({ sourceUrl: fetched.document!.url,
        locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}].${field.replace(/^basicData\./, "")}` : `json:$.data.${field}`, quote: text });
    };
    for (const field of ["name", "address", "warranty_number", "act_registration_number"]) addField(`basicData.${field}`, basic[field]);
    addField("basicData.act_number", basic.act_number, true);
    addField("basicData.commissioning_date", basic.commissioning_date, true);
    addField("basicData.authority.name", object(basic.authority).name);
    for (const language of ["name_ru", "name_kz"]) addField(`basicData.name_of_stb.${language}`, object(basic.name_of_stb)[language], true);
    addField("locationData.cadastral_number", object(data.locationData).cadastral_number);
    for (const [field, value] of Object.entries(object(data.objectData))) {
      if (!/website|percent|is_orda/i.test(field)) addField(`objectData.${field}`, value);
    }
    for (const [index, value] of (Array.isArray(data.apartmentData) ? data.apartmentData : []).entries()) {
      for (const [field, scalar] of Object.entries(object(value))) addField(`apartmentData[${index}].${field}`, scalar);
    }
    if (flagged) for (const field of ["remark", "reason", "description"]) addField(field, data[field]);
    const dates: SourceDate[] = [];
    const dateFields: Record<string, string> = { issue_date: "issued_at", start_date: "source_reported_start", commissioning_date: "planned_completion", act_date: "commissioning_act_date", act_registration_date: "act_registered_at" };
    for (const [field, kind] of Object.entries(dateFields)) {
      const raw = field === "act_date" || field === "commissioning_date" ? rawString(basic[field]) : string(basic[field]);
      const parsed = raw ? field === "commissioning_date" ? parseCardPlannedDate(raw) : parseSourceDate(raw) : null;
      if (parsed) dates.push({ ...parsed, kind, provenance: { sourceUrl: fetched.document!.url, locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}].${field}` : `json:$.data.basicData.${field}`, quote: raw! } });
    }
    const location = flagged ? basic : object(data.locationData);
    const latitude = location.latitude === null || location.latitude === "" || location.latitude === undefined ? NaN : Number(location.latitude);
    const longitude = location.longitude === null || location.longitude === "" || location.longitude === undefined ? NaN : Number(location.longitude);
    const geometries: NormalizedSourceRecord["geometries"] = Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? [{
      kind: "project_point", geometry: { type: "Point", coordinates: [longitude, latitude] }, crs: "EPSG:4326", originalCrs: "EPSG:4326", accuracy: "source_reported", validation: "valid", warnings: [],
      provenance: { sourceUrl: fetched.document!.url, locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}]` : "json:$.data.locationData", quote: canonicalJson({ latitude: location.latitude, longitude: location.longitude }) },
    }] : [];
    const parts = (Array.isArray(data.apartmentData) ? data.apartmentData : []).map((part) => object(part)).filter((part) => string(part.spot_number)).map((part) => ({ name: string(part.spot_number)! }));
    // Keep the complex identity unchanged while distinguishing native object cards in the material list.
    const titleKey = title.toLocaleLowerCase("ru");
    const partNames = [...new Set(parts.map(part => part.name))].filter(name => !titleKey.includes(name.toLocaleLowerCase("ru")));
    const materialTitle = partNames.length ? `${title} — ${partNames.join(", ")}` : title;
    const attachments = fetched.record.data?.attachments as SourceRecord[] | undefined;
    const legalBasis = legalBasisMetadata(basic);
    const completionCard = flagged ? null : completionCardMetadata(basic, parts.map(part => part.name), fetched.document!.url);
    const houses = object(data.objectData).no_of_houses;
    // Native basicData acts have object-card scope, not per-part scope. Without an explicit all-parts
    // attestation in this representation, a multi-house/multi-part card cannot establish whole-project completion.
    const apartmentRows = data.apartmentData;
    const wholeCard = (apartmentRows === undefined || apartmentRows === null || Array.isArray(apartmentRows) && apartmentRows.length <= 1) &&
      (houses === undefined || houses === null || houses === "" || Number(houses) === 1);
    let stage: "commissioned" | "unknown" = "unknown";
    if (!flagged && fetched.document!.url === `${API}/objects-detail/${fetched.record.externalId}` &&
        rawString(basic.act_number)?.trim() && completionCard?.actualCompletion.precision === "day" && wholeCard) {
      const capturedDate = new Date(fetched.document!.fetchedAt);
      if (Number.isFinite(capturedDate.getTime())) {
        const capturedDay = new Intl.DateTimeFormat("en-CA",
          { timeZone: "Asia/Almaty", year: "numeric", month: "2-digit", day: "2-digit" }).format(capturedDate);
        if (completionCard.actualCompletion.value! <= capturedDay) stage = "commissioned";
      }
    }
    const nativeProjectContacts = flagged ? [] : [
      [object(basic.developerData).phone,"json:$.data.basicData.developerData.phone"],
      [object(companies.developerData).phone,"json:$.data.companyData.developerData.phone"],
    ].flatMap(([value,locator]) => {
      const hash = projectContactHash(value);
      return hash ? [{ hash,locator: String(locator) }] : [];
    });
    let nativeProjectWebsite: { url: string; provenance: Provenance } | undefined;
    const reportedWebsite = flagged ? null : rawString(basic.website_of_residential_complex);
    if (reportedWebsite) {
      try {
        nativeProjectWebsite = { url: validatePublicUrl(reportedWebsite.trim()).toString(),
          provenance: { sourceUrl: fetched.document!.url, locator: "json:$.data.basicData.website_of_residential_complex", quote: reportedWebsite } };
      } catch { /* Retain the reported value below, but never traverse an unsafe URL. */ }
    }
    const significant = { parser: "homeportal-json-7", title, address: string(basic.address), authority: basic.authority ?? null, warrantyNumber: basic.warranty_number ?? null,
      legalBasis, completionCard, stage, dates: dates.map(({ kind, value, precision }) => ({ kind, value, precision })), participants: participants.map(({ name, bin, role }) => ({ name, bin, role })),
      coordinates: geometries.map((geometry) => geometry.geometry), cadastralNumber: location.cadastral_number ?? null, parts,
      flagged, sourceRemark: data.remark ?? data.reason ?? data.description ?? null, constructionProgressUninterpreted: basic.construction_progress ?? null,
      objectData: data.objectData ?? null, apartmentData: data.apartmentData ?? null,
      actNumber: basic.act_number ?? null, reportUrl: basic.link_to_report ?? null, websiteUrl: reportedWebsite,
      attachments: (attachments ?? []).map(({ externalId, url }) => ({ externalId, url })) };
    const factualFields = [
      ...fieldProvenance.map((field) => `${field.locator.replace("json:$.data.", "")}: ${field.quote}`),
      ...participants.map((participant) => `${participant.role}: ${participant.name ?? ""}${participant.bin ? `, БИН ${participant.bin}` : ""}`),
      ...dates.map((date) => `${date.kind}: ${date.provenance.quote}`),
    ];
    const text = [title, ...factualFields].join("\n");
    const target = sourceTargetFromRecord(fetched.record);
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title: materialTitle, kind: "project", fetchedAt: fetched.document!.fetchedAt,
      ...contentHashes(fetched.document!.body, { ...significant,nativeProjectContacts }), parserVersion: "homeportal-json-7", text,
      pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: flagged ? `json:$.data.objects[id=${fetched.record.externalId}]` : "json:$.data" }] }],
      extractionStatus: "ready", dates, participants, geometries, provenance: [...fieldProvenance, ...participants.map((participant) => participant.provenance), ...dates.map((date) => date.provenance),
        ...(nativeProjectWebsite ? [nativeProjectWebsite.provenance] : [])],
      imageCandidates: flagged ? [] : extractHomeportalImageCandidates(data, fetched.document!.url),
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document!.url) } : {}),
      project: { name: title, address: string(basic.address), stage, parts,
        ...(object(basic.region).id !== undefined ? { externalRegionId: String(object(basic.region).id) } : {}),
        ...(object(basic.city).id !== undefined || fetched.record.data?.cityId ? { externalCityId: String(object(basic.city).id ?? fetched.record.data?.cityId) } : {}) },
      metadata: { sourceReported: significant, legalBasis, completionCard, sourceFlagged: flagged, flagIsNotLegalFinding: flagged, constructionProgressInterpretation: "not_established",
        sourceRegion: basic.region ?? null, sourceCity: basic.city ?? null, nativeProjectContacts, ...(nativeProjectWebsite ? { nativeProjectWebsite } : {}), attachments: fetched.record.data?.attachments ?? [],
        attachmentsAccess: fetched.record.data?.attachmentsAccess ?? null,
        permitDocumentAccess: sourceAccess("no_coverage", "Карточка Homeportal сообщает номер основания; отдельный файл разрешения/гарантии в objects-detail не опубликован."),
        publicFactsPermitted: !flagged, publicFactsBasis: !flagged ? `${fetched.document!.url} — опубликованные КЖК институциональные поля карточки объекта (наименование, адрес, БИН, основание, даты, кадастровый номер и параметры здания), без контактов, изображений или оформления. Статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_` : null,
        rawPublicDisplay: false },
      warnings: [...(basic.construction_progress === "0" || basic.construction_progress === 0 ? ["Ноль в construction_progress не имеет подтвержденной интерпретации готовности."] : []),
        ...(flagged ? ["Замечание источника не переносится на другие проекты или весь бренд."] : [])] };
  }
}
