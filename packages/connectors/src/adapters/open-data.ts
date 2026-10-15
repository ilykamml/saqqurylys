import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { contentHashes, normalizeText, sha256 } from "../hash.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpClient, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceCoverage, SourceDate, SourceParticipant, SourceRecord } from "../types.js";

const ORIGIN = "https://data.egov.kz";
const API_KEYS = `${ORIGIN}/profile/apikeylist`;
const CORPORATE_BIN = /^\d{4}[4-6]\d{7}$/;
const LIMITS = { maxBytes: 2 * 1024 * 1024, maxRedirects: 0, timeoutMs: 30_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
const MAX_VERSIONS = 32;
const CACHE_MS = 5 * 60_000;

type SourceId = "egov-tax-arrears" | "egov-bankruptcies" | "egov-liquidations" | "egov-khc-history" | "egov-license-history";
interface Column {
  key: string;
  sourceField: string;
  label: RegExp;
  optional?: boolean;
  valueRequired?: boolean;
  dateKind?: string;
}
interface Profile { id: string; columns: Column[] }
interface Definition { id: SourceId; dataset: string; name: string; coverage: SourceCoverage; profiles: Profile[]; historical?: boolean; project?: boolean }
interface MetadataDate { value: string; precision: SourceDate["precision"]; timeZone: string | null; quote: string; locator: string }
interface VersionMetadata { version: string; url: string; modifiedAt: string | null; asOf: MetadataDate | null; fields: Record<string, unknown>; description: string }
interface Snapshot {
  datasetId: string;
  selectedVersion: string;
  metadataUrl: string;
  sourceAsOf: MetadataDate | null;
  sourceModifiedAt: string | null;
  latestPublishedVersion: string;
  latestPublishedMetadataUrl: string;
  latestPublishedAsOf: MetadataDate | null;
  latestPublishedModifiedAt: string | null;
  versionCatalogueUrl: string;
  newerEmptyVersions: string[];
  staleSnapshot: boolean;
  profileId: string;
}
interface InstitutionalField { key: string; sourceField: string; label: string; value: string; dateKind?: string }
interface Entry { rowId: string; bin: string | null; fields: InstitutionalField[]; snapshot: Snapshot }
interface Resolution { latest: VersionMetadata; selected?: { metadata: VersionMetadata; profile: Profile; labels: Record<string, string> }; emptyVersions: string[]; catalogueUrl: string }
class OpenDataFailure extends Error {
  constructor(readonly access: SourceAccess) { super(access.message); }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function scalar(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? normalizeText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}
function column(key: string, sourceField: string, label: RegExp, extra: Omit<Column, "key" | "sourceField" | "label"> = {}): Column {
  return { key, sourceField, label, ...extra };
}
const binLabel = /^БИН(?:\s|$|[/(])/iu;
const taxTotal = /^Общая сумма налоговой задолженности(?:\s|$|\/)/iu;
const taxPrincipal = /^Сумма основного долга(?:\s|$|\/)/iu;
const taxPenalty = /^Пеня(?:\s|$|\/)/iu;
const taxFine = /^Штраф(?:\s|$|\/)/iu;
const bankruptcyDecision = /^Дата решения суда о признании должника банкротом(?:\s|$|\/)/iu;
const bankruptcyEffective = /^Дата вступления в законную силу решения суда о признании должника банкротом(?:\s|$|\/)/iu;
const licenseName = /^Наименовани[ея]? заявителя\s*\(актуальные данные\)$/iu;
const definitions: Definition[] = [
  {
    id: "egov-tax-arrears", dataset: "opendata-api-uri1776690670506", name: "eGov Open Data, опубликованный срез налоговой задолженности",
    coverage: sourceCoverage("Опубликованный перечень налоговой задолженности сверх установленного порога, не погашенной не менее четырех месяцев, по точному корпоративному БИН.", [
      "Отсутствие БИН в выбранном срезе не означает отсутствие текущей налоговой задолженности.",
      "Дата среза берется из метаданных выбранной версии; знак и подписи сумм сохраняются как у источника.",
    ]),
    profiles: [
      { id: "tax-current", columns: [column("bin", "2", binLabel, { valueRequired: true }), column("name", "4", /^Наименование НП рус\.?$/iu, { valueRequired: true }),
        column("totalDebt", "15", taxTotal, { valueRequired: true }), column("principal", "16", taxPrincipal), column("penalty", "17", taxPenalty), column("fine", "18", taxFine)] },
      { id: "tax-original", columns: [column("bin", "7", /^БИН налогоплательщика$/iu, { valueRequired: true }), column("name", "5", /^Наименование налогоплательщика$/iu, { valueRequired: true }),
        column("totalDebt", "10", taxTotal, { valueRequired: true }), column("principal", "11", taxPrincipal), column("penalty", "12", taxPenalty), column("fine", "13", taxFine)] },
    ],
  },
  {
    id: "egov-bankruptcies", dataset: "darmensiz_boryshkerlerdin_tizi3", name: "eGov Open Data, опубликованный реестр банкротов",
    coverage: sourceCoverage("Опубликованные сведения о признании юридических лиц банкротами по точному корпоративному БИН и с датами судебного решения из выбранной версии.", [
      "Отсутствие записи не устанавливает отсутствие банкротства вне опубликованного среза.",
      "Метаданные текущей карточки не подменяют дату старой версии реестра; руководители, учредители и их ИИН не проецируются.",
    ]),
    profiles: [
      { id: "bankruptcy-original", columns: [column("bin", "column_three", binLabel, { valueRequired: true }), column("name", "column_two", /^Наименование банкрота$/iu, { valueRequired: true }),
        column("courtDecisionAt", "column_eleven", bankruptcyDecision, { dateKind: "bankruptcy_court_decision_at" }), column("decisionEffectiveAt", "column_twelve", bankruptcyEffective, { dateKind: "bankruptcy_decision_effective_at" })] },
      { id: "bankruptcy-numeric", columns: [column("bin", "2", /^РНН\s*\/\s*БИН$/iu, { valueRequired: true }), column("name", "4", /^Наименование банкрота$/iu, { valueRequired: true }),
        column("courtDecisionAt", "8", bankruptcyDecision, { dateKind: "bankruptcy_court_decision_at" }), column("decisionEffectiveAt", "9", bankruptcyEffective, { dateKind: "bankruptcy_decision_effective_at" })] },
    ],
  },
  {
    id: "egov-liquidations", dataset: "mu_9181", name: "eGov Open Data, прекращение деятельности юридических лиц",
    coverage: sourceCoverage("Опубликованный реестр прекращения деятельности юридических лиц и снятия с учета филиалов за период, указанный источником, по точному БИН.", [
      "Отсутствие записи в ограниченном по периоду срезе не подтверждает текущий действующий статус компании.",
      "Дата изменения метаданных не считается датой актуальности сведений; директор и контактные поля не проецируются.",
    ]),
    profiles: [{ id: "liquidations", columns: [column("bin", "bin", /^БИН$/iu, { valueRequired: true }), column("name", "nameru", /^Полное наименование$/iu, { valueRequired: true }),
      column("registeredAt", "datereg", /^Дата регистрации$/iu, { dateKind: "company_registered_at" }), column("removedAt", "dataliq", /^Дата исключения из регистра$/iu, { dateKind: "company_removed_from_register_at" }),
      column("registrationAuthority", "regorgan", /^Наименование органа регистрации$/iu)] }],
  },
  {
    id: "egov-khc-history", dataset: "kurylys_salushylardyn_sany25", name: "eGov Open Data, исторический перечень проектов КЖК", historical: true, project: true,
    coverage: sourceCoverage("Историческая открытая публикация КЖК «Выданные гарантии»: проект, застройщик и уполномоченная компания только при подтвержденном совпадении конкретного ЖК.", [
      "В строках нет даты и номера гарантии; изменение метаданных не означает дату действия гарантии.",
      "Исторический перечень не заменяет актуальный реестр КЖК; одно совпадение компании не подтверждает конкретный ЖК.",
    ]),
    profiles: [{ id: "khc-history", columns: [column("developer", "zasrus", /^zasrus$/u), column("authorizedCompany", "ukrus", /^ukrus$/u), column("project", "project", /^project$/u, { valueRequired: true }),
      column("developerKk", "zaskaz", /^zaskaz$/u), column("projectKk", "joba", /^joba$/u), column("authorizedCompanyKk", "ukkaz", /^ukkaz$/u)] }],
  },
  {
    id: "egov-license-history", dataset: "reestr_attestovannyh1", name: "eGov Open Data, исторические строительные лицензии", historical: true,
    coverage: sourceCoverage("Архив опубликованных строительных лицензий по точному корпоративному БИН: номер, выдача, виды деятельности, условия и регион из выбранной версии.", [
      "Наличие старой лицензии и отсутствие строки не устанавливают текущую действительность лицензии.",
      "Дата изменения метаданных не заменяет дату выдачи; ИИН, адреса и персональные сведения не проецируются.",
    ]),
    profiles: [
      { id: "license-original", columns: [column("bin", "bin", /^БИН$/iu, { valueRequired: true }), column("name", "naimenovanie_aktualnyye", licenseName, { valueRequired: true }),
        column("licenseNumber", "id_licenzii", /^Номер$/iu, { valueRequired: true }), column("activity", "vid_deyatelnosti", /^Вид деятельности$/iu),
        column("subactivities", "podvidy_naimenovanie", /^Подвиды\s*\(\s*наименование\s*\)$/iu), column("issuedAt", "data_vydachi", /^Дата выдачи$/iu, { dateKind: "license_issued_at" }),
        column("conditions", "osobyye_usloviya", /^Особые условия$/iu, { optional: true }), column("region", "oblast", /^Область$/iu)] },
      { id: "license-named-columns", columns: [column("bin", "naimenovanie_11", /^ИИН\s*\/\s*БИН$/iu, { valueRequired: true }), column("name", "naimenovanie_10", /^Наименование организации$/iu, { valueRequired: true }),
        column("licenseNumber", "naimenovanie_4", /^Номер$/iu, { valueRequired: true }), column("activity", "naimenovanie_7", /^Вид деятельности$/iu),
        column("issuedAt", "naimenovanie_5", /^Дата выдачи$/iu, { dateKind: "license_issued_at" }), column("conditions", "naimenovanie_8", /^Особые условия$/iu), column("region", "naimenovanie_1", /^Область$/iu)] },
    ],
  },
];

/** Query credentials are transport-only, including when the publisher echoes them in errors or JSON. */
function redactor(key: string): (value: string) => string {
  const formEncoded = new URLSearchParams({ apiKey: key }).toString().slice("apiKey=".length);
  const variants = [...new Set([key, encodeURIComponent(key), formEncoded, JSON.stringify(key).slice(1, -1)].flatMap((value) => [value, value.replace(/%[A-F\d]{2}/g, (part) => part.toLowerCase())]))].filter(Boolean).sort((a, b) => b.length - a.length);
  return (value) => variants.reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), value);
}
function redactResult(result: HttpResult, publicUrl: string, redact: (value: string) => string): HttpResult {
  const access = { ...result.access, message: redact(result.access.message), checkedAt: redact(result.access.checkedAt), ...(result.access.action ? { action: redact(result.access.action) } : {}) };
  if (!result.document) return { access };
  const raw = decodeText(result.document.body);
  const safe = redact(raw);
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "last-modified", "etag", "content-disposition"]) if (result.document.headers[name]) headers[name] = redact(result.document.headers[name]!);
  return { access, document: { url: publicUrl, requestedUrl: publicUrl, body: safe === raw ? result.document.body : new TextEncoder().encode(safe), headers,
    contentType: redact(result.document.contentType), fetchedAt: redact(result.document.fetchedAt), status: result.document.status,
    ...(result.document.filename ? { filename: redact(result.document.filename) } : {}) } };
}
async function request(url: URL, context: ConnectorContext, authenticated: boolean, mediaTypes = ["application/json"]): Promise<FetchedDocument> {
  const key = context.credentials!.apiKey!.trim();
  const redact = redactor(key);
  const publicUrl = url.toString();
  const transportUrl = new URL(url);
  if (authenticated) transportUrl.searchParams.set("apiKey", key);
  let result: HttpResult;
  try {
    result = redactResult(await (context.http ?? defaultHttpClient).request(transportUrl.toString(), { allowedHosts: ["data.egov.kz"], acceptedMediaTypes: mediaTypes, limits: LIMITS, signal: context.signal }), publicUrl, redact);
  } catch (error) {
    throw new OpenDataFailure(sourceAccess("error", redact(error instanceof Error ? error.message : "Open Data request failed")));
  }
  if (result.access.status !== "available" || !result.document) throw new OpenDataFailure({ ...result.access,
    ...(result.access.httpStatus === 401 || result.access.httpStatus === 403 ? { action: API_KEYS } : {}),
    ...(result.access.status === "available" ? { status: "error" as const, message: "Open Data returned no response document" } : {}) });
  return result.document;
}
function json(document: FetchedDocument): unknown {
  try { return JSON.parse(decodeText(document.body)); } catch { throw new Error("Open Data returned malformed JSON instead of registry data"); }
}
async function rows(definition: Definition, version: string, query: Record<string, unknown>, size: number, context: ConnectorContext): Promise<{ document: FetchedDocument; rows: Record<string, unknown>[] }> {
  const url = new URL(`${ORIGIN}/api/v4/${definition.dataset}/${version}`);
  url.searchParams.set("source", JSON.stringify({ size, ...query }));
  const document = await request(url, context, true);
  const body = json(document);
  if (!Array.isArray(body) || body.length > size || body.some((row) => !object(row))) throw new Error("Open Data must return a bounded array of registry records, not an error or authentication response");
  return { document, rows: body as Record<string, unknown>[] };
}
function asOf(metadata: Record<string, unknown>): MetadataDate | null {
  const description = scalar(metadata.descriptionRu);
  if (!description) return null;
  const raw = /по состоянию на\s+(\d{1,2}[./]\d{1,2}[./]\d{4}|\d{1,2}\s+[а-яё]+\s+\d{4})/iu.exec(description)?.[1];
  const parsed = raw ? parseSourceDate(raw) : null;
  return parsed ? { ...parsed, quote: raw!, locator: "json:$.descriptionRu" } : null;
}
async function metadata(definition: Definition, version: string, context: ConnectorContext): Promise<VersionMetadata> {
  const url = new URL(`${ORIGIN}/meta/${definition.dataset}/${version}`);
  const body = object(json(await request(url, context, false)));
  const fields = object(body?.fields);
  if (!body || body.apiUri !== definition.dataset || !fields || !Object.keys(fields).length) throw new Error("Published Open Data version has invalid or unrelated field metadata");
  const modified = scalar(body.modifiedDate);
  if (modified && !parseSourceDate(modified)) throw new Error("Published Open Data metadata has an invalid modification date");
  return { version, url: url.toString(), modifiedAt: modified ?? null, asOf: asOf(body), fields, description: scalar(body.descriptionRu) ?? "" };
}
function selectedProfile(definition: Definition, selected: VersionMetadata): { profile: Profile; labels: Record<string, string> } {
  if (definition.project && !/^Выданные гарантии$/iu.test(selected.description)) throw new Error("KHC historical dataset no longer describes issued guarantees");
  for (const profile of definition.profiles) {
    const labels: Record<string, string> = {};
    const valid = profile.columns.every((item) => {
      const metadata = object(selected.fields[item.sourceField]);
      if (!metadata) return Boolean(item.optional);
      const label = scalar(metadata.labelRu);
      const type = scalar(metadata.type);
      if (!label || !item.label.test(label) || !type || !/^(?:string|date|int|integer|long|float|double|number)$/i.test(type)) return false;
      labels[item.sourceField] = label;
      return true;
    });
    if (valid) return { profile, labels };
  }
  throw new Error(`Unrecognized institutional column semantics for ${definition.dataset}/${selected.version}`);
}
function projectFields(row: Record<string, unknown>, profile: Profile, labels: Record<string, string>): InstitutionalField[] {
  return profile.columns.flatMap((item): InstitutionalField[] => {
    if (!labels[item.sourceField]) return [];
    const value = scalar(row[item.sourceField]);
    if (!value && item.valueRequired) throw new Error(`Published registry row has no required ${item.key} field`);
    if (row[item.sourceField] !== undefined && row[item.sourceField] !== null && typeof row[item.sourceField] !== "string" && typeof row[item.sourceField] !== "number") throw new Error(`Published registry row has an invalid ${item.key} value`);
    return value ? [{ key: item.key, sourceField: item.sourceField, label: labels[item.sourceField]!, value, ...(item.dateKind ? { dateKind: item.dateKind } : {}) }] : [];
  });
}
function value(fields: InstitutionalField[], key: string): string | undefined { return fields.find((field) => field.key === key)?.value; }
function projectText(fields: InstitutionalField[]): string { return fields.filter((field) => field.key === "project" || field.key === "projectKk").map((field) => field.value).join("\n"); }
function sourceRowId(row: Record<string, unknown>, fields: InstitutionalField[]): string {
  const id = scalar(row.id);
  return id && /^[\p{L}\p{N}_-]{1,128}$/u.test(id) ? id : sha256(JSON.stringify(fields)).slice(0, 24);
}
function externalId(entry: Entry): string { return entry.bin ? `${entry.bin}:${entry.rowId}` : entry.rowId; }
function resolutionDescription(resolution: Resolution): string {
  return `selectedVersion=${resolution.selected?.metadata.version ?? "none"}; sourceAsOf=${resolution.selected?.metadata.asOf?.value ?? "unknown"}; latestPublishedVersion=${resolution.latest.version}; latestPublishedAsOf=${resolution.latest.asOf?.value ?? "unknown"}; newerEmptyVersions=${resolution.emptyVersions.join(",") || "none"}; staleSnapshot=${Boolean(resolution.selected && resolution.selected.metadata.version !== resolution.latest.version)}`;
}
function snapshot(definition: Definition, resolution: Resolution): Snapshot {
  const selected = resolution.selected!;
  return { datasetId: definition.dataset, selectedVersion: selected.metadata.version, metadataUrl: selected.metadata.url, sourceAsOf: selected.metadata.asOf, sourceModifiedAt: selected.metadata.modifiedAt,
    latestPublishedVersion: resolution.latest.version, latestPublishedMetadataUrl: resolution.latest.url, latestPublishedAsOf: resolution.latest.asOf, latestPublishedModifiedAt: resolution.latest.modifiedAt,
    versionCatalogueUrl: resolution.catalogueUrl, newerEmptyVersions: resolution.emptyVersions, staleSnapshot: selected.metadata.version !== resolution.latest.version, profileId: selected.profile.id };
}
function requestedBins(input: DiscoveryInput): string[] {
  const explicit = input.externalIds?.bin ?? (/^\d{12}$/.test(input.query ?? "") ? input.query : undefined);
  const bins = [...new Set(explicit === undefined ? [...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap((company) => company.bins)] : [String(explicit)])];
  if (!bins.length || bins.length > 5 || bins.some((bin) => !CORPORATE_BIN.test(bin))) throw new Error("Нужны от одного до пяти точных корпоративных БИН в target.companies, target.bins или externalIds.bin; ИИН не запрашиваются.");
  return bins;
}

class AdditionalOpenDataAdapter implements SourceAdapter {
  readonly id: SourceId;
  readonly name: string;
  readonly capabilities: SourceAdapter["capabilities"];
  private readonly resolutions = new WeakMap<HttpClient, Map<string, { expiresAt: number; pending: Promise<Resolution> }>>();
  constructor(private readonly definition: Definition) {
    this.id = definition.id;
    this.name = definition.name;
    this.capabilities = adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: definition.coverage.description, limits: LIMITS,
      rights: { status: "official_documents", note: "Выбранные институциональные поля официального набора, с версией и первичным URL; исходный ответ приватный, персональные поля не проецируются." }, limitations: definition.coverage.limitations });
  }
  private async resolve(context: ConnectorContext): Promise<Resolution> {
    const client = context.http ?? defaultHttpClient;
    let cache = this.resolutions.get(client);
    if (!cache) { cache = new Map(); this.resolutions.set(client, cache); }
    const key = sha256(context.credentials!.apiKey!.trim());
    const previous = cache.get(key);
    if (previous && previous.expiresAt > Date.now()) return previous.pending;
    const pending = this.resolvePublished(context);
    cache.set(key, { expiresAt: Date.now() + CACHE_MS, pending });
    try { return await pending; } catch (error) { cache.delete(key); throw error; }
  }
  private async resolvePublished(context: ConnectorContext): Promise<Resolution> {
    const catalogueUrl = new URL(`${ORIGIN}/datasets/view`);
    catalogueUrl.searchParams.set("index", this.definition.dataset);
    // The portal's actual version selector is authoritative even where the documented /mapping route returns 404.
    const catalogue = await request(catalogueUrl, context, false, ["text/html", "application/xhtml+xml"]);
    const $ = load(decodeText(catalogue.body));
    const versions = [...new Set($(".version[type]").toArray().map((element) => $(element).attr("type")!).filter((version) => /^v[1-9]\d{0,6}$/.test(version)))].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1))).slice(0, MAX_VERSIONS);
    if (!versions.length) throw new Error("Official Open Data catalogue no longer publishes a recognizable version list");
    let latest: VersionMetadata | undefined;
    const emptyVersions: string[] = [];
    for (const version of versions) {
      const candidate = await metadata(this.definition, version, context);
      latest ??= candidate;
      // Availability is source-wide, never chosen by the requested company's presence in an older list.
      const probe = await rows(this.definition, version, {}, 1, context);
      if (!probe.rows.length) { emptyVersions.push(version); continue; }
      const schema = selectedProfile(this.definition, candidate);
      const resolution: Resolution = { latest, selected: { metadata: candidate, ...schema }, emptyVersions, catalogueUrl: catalogueUrl.toString() };
      const sample = probe.rows[0]!;
      if (!schema.profile.columns.some((field) => Object.hasOwn(sample, field.sourceField))) throw new Error("Published registry rows do not contain the selected metadata columns");
      const identifierColumn = schema.profile.columns.find((field) => field.key === "bin");
      if (identifierColumn && !Object.hasOwn(sample, identifierColumn.sourceField)) throw new OpenDataFailure(sourceAccess("unsupported",
        `${resolutionDescription(resolution)}; sourceModifiedAt=${candidate.modifiedAt ?? "unknown"}; missingSourceQueryColumn=${identifierColumn.sourceField}; targetQuery=not_executed; absenceInference=none`, { action: candidate.url }));
      const sampleIdentifier = identifierColumn ? scalar(sample[identifierColumn.sourceField]) : undefined;
      if (sampleIdentifier && !/^\d{12}$/.test(sampleIdentifier)) throw new Error("Published registry identifier column does not contain a 12-digit BIN/IIN");
      // An unrelated branch's empty BIN does not make a populated dataset unavailable; target rows are validated separately.
      return resolution;
    }
    return { latest: latest!, emptyVersions, catalogueUrl: catalogueUrl.toString() };
  }
  async discover(input: DiscoveryInput = {}, context: ConnectorContext = {}): Promise<DiscoveryResult> {
    if (!context.credentials?.apiKey?.trim()) return failedDiscovery(sourceAccess("needs_authentication", "Нужен API-ключ data.egov.kz из DATA_EGOV_API_KEY.", { action: API_KEYS }), this.definition.coverage);
    let bins: string[] = [];
    const target = sourceTargetFromRecord({ externalId: "query", url: ORIGIN, data: { target: input.target } });
    let phrases: string[] = [];
    try {
      if (this.definition.project) {
        phrases = [...new Set([target?.projectName, ...(target?.projectAliases ?? []), target?.address].filter((phrase): phrase is string => Boolean(phrase)))];
        if (!target?.projectId || !phrases.length || phrases.length > 8 || phrases.some((phrase) => phrase.length > 240)) throw new Error("Нужен target.projectId с именем/псевдонимами или адресом конкретного ЖК; названия компании недостаточно.");
      } else bins = requestedBins(input);
    } catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен точный target."), this.definition.coverage); }
    try {
      const resolution = await this.resolve(context);
      const details = resolutionDescription(resolution);
      const coverage = sourceCoverage(this.definition.coverage.description, [...this.definition.coverage.limitations, details]);
      if (!resolution.selected) return failedDiscovery(sourceAccess("no_coverage", `${details}; sourceWideResult=empty_within_latest_${MAX_VERSIONS}_published_versions; targetQuery=not_executed`), coverage);
      const selected = resolution.selected;
      const selectedSnapshot = snapshot(this.definition, resolution);
      const limit = Math.max(1, Math.min(5, Math.trunc(input.limit ?? 5) || 1));
      const queries = this.definition.project ? [{ query: { bool: { should: phrases.flatMap((phrase) => ["project", "joba"].filter((field) => selected.labels[field]).map((field) => ({ match_phrase: { [field]: phrase } }))), minimum_should_match: 1 } } }] : bins.map((bin) => ({ query: { match: { [selected.profile.columns.find((field) => field.key === "bin")!.sourceField]: bin } } }));
      const records: SourceRecord[] = [];
      for (let index = 0; index < queries.length && records.length < limit; index += 1) {
        const result = await rows(this.definition, selected.metadata.version, queries[index]!, limit - records.length, context);
        for (const row of result.rows) {
          const fields = projectFields(row, selected.profile, selected.labels);
          const bin = value(fields, "bin") ?? null;
          if (!this.definition.project && (bin !== bins[index] || !CORPORATE_BIN.test(bin!))) throw new Error("Open Data response BIN differs from the exact requested corporate BIN");
          if (this.definition.project) {
            const identity = matchSourceTarget(projectText(fields), target!, result.document.url);
            if (identity.status !== "matched" || identity.subject?.type !== "project") continue;
          }
          const entry: Entry = { rowId: sourceRowId(row, fields), bin, fields, snapshot: selectedSnapshot };
          if (records.some((record) => record.externalId === externalId(entry))) continue;
          records.push({ externalId: externalId(entry), url: result.document.url, title: value(fields, this.definition.project ? "project" : "name"), kind: this.definition.project ? "project" : "official_notice",
            document: result.document, data: { bin, target, openDataEntry: entry } });
        }
      }
      return { access: sourceAccess(records.length ? "available" : "no_coverage", `${details}; targetResult=${records.length ? "matched" : "empty"}; absenceInference=none`), records, coverage };
    } catch (error) {
      const access = error instanceof OpenDataFailure ? error.access : sourceAccess("error", error instanceof Error ? error.message : "Open Data parsing failed");
      return failedDiscovery({ ...access, message: redactor(context.credentials.apiKey.trim())(access.message), ...(access.action ? { action: redactor(context.credentials.apiKey.trim())(access.action) } : {}) }, this.definition.coverage);
    }
  }
  private checkedEntry(record: SourceRecord, payload: unknown = record.data?.openDataEntry): Entry {
    const entry = payload as Entry | undefined;
    const profile = this.definition.profiles.find((candidate) => candidate.id === entry?.snapshot?.profileId);
    if (!entry || !profile || entry.snapshot.datasetId !== this.definition.dataset || !/^v[1-9]\d*$/.test(entry.snapshot.selectedVersion) || !Array.isArray(entry.fields) || entry.rowId === undefined || externalId(entry) !== record.externalId) throw new Error("Open Data record has no validated institutional snapshot identity");
    const seen = new Set<string>();
    for (const field of entry.fields) {
      const spec = profile.columns.find((candidate) => candidate.key === field.key && candidate.sourceField === field.sourceField);
      if (!spec || typeof field.value !== "string" || !field.value || !spec.label.test(field.label) || spec.dateKind !== field.dateKind || seen.has(field.key)) throw new Error("Open Data record contains unvalidated projected fields");
      seen.add(field.key);
    }
    if (profile.columns.some((field) => field.valueRequired && !seen.has(field.key)) || !this.definition.project && (!entry.bin || !CORPORATE_BIN.test(entry.bin) || value(entry.fields, "bin") !== entry.bin || record.data?.bin !== entry.bin)) throw new Error("Open Data record does not confirm the requested corporate BIN or required fields");
    return entry;
  }
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (record.document && record.data?.openDataEntry) {
      try { return { access: sourceAccess("available", "Selected Open Data record retained from bounded discovery.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: this.checkedEntry(record) }; }
      catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Invalid Open Data record"), record }; }
    }
    const result = await this.discover({ externalIds: record.data?.bin ? { bin: String(record.data.bin) } : undefined, target: sourceTargetFromRecord(record) }, context);
    const found = result.records.find((candidate) => candidate.externalId === record.externalId);
    return found ? this.fetch(found, context) : { access: result.access.status === "available" ? sourceAccess("not_found", "Selected record is absent from the selected source-wide snapshot; older versions were not queried for this target.") : result.access, record };
  }
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize Open Data access state ${fetched.access.status}`);
    const entry = this.checkedEntry(fetched.record, fetched.payload ?? fetched.record.data?.openDataEntry);
    const target = sourceTargetFromRecord(fetched.record);
    const project = projectText(entry.fields);
    const identity = target ? matchSourceTarget(this.definition.project ? project : `БИН: ${entry.bin}\n${value(entry.fields, "name")}`, target, fetched.document.url) : undefined;
    if (this.definition.project && (identity?.status !== "matched" || identity.subject?.type !== "project")) throw new Error("KHC history record does not establish the target project");
    const provenance = entry.fields.map((field): Provenance => ({ sourceUrl: fetched.document!.url, locator: `json:$[${entry.bin ? `BIN=${entry.bin},` : ""}record=${entry.rowId}].${field.sourceField}`, quote: field.value }));
    const dates: SourceDate[] = [];
    entry.fields.forEach((field, index) => {
      if (!field.dateKind) return;
      const parsed = sourceDate(field.value);
      if (parsed) dates.push({ ...parsed, kind: field.dateKind, provenance: provenance[index]! });
    });
    const selected = entry.snapshot;
    if (selected.sourceAsOf) {
      const { quote, locator, ...date } = selected.sourceAsOf;
      const evidence = { sourceUrl: selected.metadataUrl, locator, quote };
      dates.push({ ...date, kind: "source_as_of", provenance: evidence });
      provenance.push(evidence);
    }
    if (selected.sourceModifiedAt) {
      const parsed = parseSourceDate(selected.sourceModifiedAt);
      const evidence = { sourceUrl: selected.metadataUrl, locator: "json:$.modifiedDate", quote: selected.sourceModifiedAt };
      if (parsed) dates.push({ ...parsed, kind: "source_metadata_modified_at", provenance: evidence });
      provenance.push(evidence);
    }
    provenance.push({ sourceUrl: selected.versionCatalogueUrl, locator: `html:.version[type="${selected.selectedVersion}"]`, quote: selected.selectedVersion });
    const participants: SourceParticipant[] = this.definition.project ? entry.fields.flatMap((field, index): SourceParticipant[] => field.key === "developer" || field.key === "authorizedCompany" ? [{ name: field.value, bin: null, role: field.key === "developer" ? "developer" : "authorized_company", provenance: provenance[index]! }] : []) :
      [{ name: value(entry.fields, "name")!, bin: entry.bin, role: "legal_entity", provenance: provenance[entry.fields.findIndex((field) => field.key === "bin")]! }];
    const text = entry.fields.map((field) => `${field.label}: ${field.value}`).join("\n");
    let start = 0;
    const fragments = entry.fields.map((field, index) => {
      const line = `${field.label}: ${field.value}`;
      const fragment = { text: line, start, end: start + line.length, locator: provenance[index]!.locator };
      start += line.length + 1;
      return fragment;
    });
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title: value(entry.fields, this.definition.project ? "project" : "name")!, kind: this.definition.project ? "project" : "official_notice", fetchedAt: fetched.document.fetchedAt,
      ...contentHashes(fetched.document.body, { fields: entry.fields, snapshot: selected }), parserVersion: "egov-institutional-snapshots-1", text,
      pages: [{ number: 1, text, fragments }], extractionStatus: "ready", dates, participants, geometries: [], provenance, ...(identity ? { identity } : {}),
      ...(this.definition.project ? { project: { name: value(entry.fields, "project")!, address: null, stage: "unknown" as const, parts: [] } } : {}),
      metadata: { datasetId: selected.datasetId, datasetVersion: selected.selectedVersion, selectedVersion: selected.selectedVersion, metadataUrl: selected.metadataUrl, versionCatalogueUrl: selected.versionCatalogueUrl,
        sourceAsOf: selected.sourceAsOf?.value ?? null, sourceModifiedAt: selected.sourceModifiedAt, latestPublishedVersion: selected.latestPublishedVersion,
        latestPublishedAsOf: selected.latestPublishedAsOf?.value ?? null, latestPublishedModifiedAt: selected.latestPublishedModifiedAt, latestPublishedMetadataUrl: selected.latestPublishedMetadataUrl,
        newerEmptyVersions: selected.newerEmptyVersions, staleSnapshot: selected.staleSnapshot, historicalOnly: Boolean(this.definition.historical),
        sourceReported: Object.fromEntries(entry.fields.map((field) => [field.sourceField, field.value])), fields: entry.fields, coverageComplete: false, absenceInference: "none", currentStatusInference: "none", attachments: [],
        publicFactsPermitted: true, publicFactsBasis: `${selected.metadataUrl}; official institutional factual-data projection; Article 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`, rawPublicDisplay: false },
      warnings: [...(selected.staleSnapshot ? ["stale_snapshot"] : []), ...(this.definition.historical ? ["historical_snapshot"] : [])] };
  }
}

function sourceDate(value: string) {
  const parsed = parseSourceDate(value);
  if (parsed) return parsed;
  // The Justice Ministry publishes Java Date.toString values; retain the source's calendar day, not the host timezone.
  const java = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}) \d{2}:\d{2}:\d{2} (?:ALMT|ALMST|[A-Z]{2,6}|[+-]\d{4}) (\d{4})$/.exec(value);
  if (!java) return null;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return parseSourceDate(`${java[3]}-${String(months.indexOf(java[1]!) + 1).padStart(2, "0")}-${java[2]!.padStart(2, "0")}`);
}

export const additionalOpenDataAdapters: SourceAdapter[] = definitions.map((definition) => new AdditionalOpenDataAdapter(definition));
