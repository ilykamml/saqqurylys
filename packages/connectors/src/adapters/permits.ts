import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, parseJsonDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { contentHashes, normalizeText, sha256 } from "../hash.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { validatePublicUrl } from "../http.js";
import { legalNameKey } from "../legal-identity.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceDate, SourceParticipant, SourceRecord } from "../types.js";

const MIO_DATASET_ID = "magda-ds-b80110e9-218a-42ba-b8c8-01fa5e4c82c8";
const MIO_DATASET_PAGE = `https://ashyq.data.gov.kz/dataset/${MIO_DATASET_ID}`;
const MIO_METADATA_URL = `https://ashyq.data.gov.kz/api/v0/registry/records/${MIO_DATASET_ID}?aspect=dataset-distributions&dereference=true`;
// Follow the official distribution URL. A 200 HTML SPA shell on the portal domain is not a CSV proxy.
const MIO_CSV_URL = `https://magda-minio-web.data.gov.kz/magda-datasets/miir_kazreestr_du_objects/${encodeURIComponent("Объекты с долевым участием в жилищном строительстве.csv")}`;
const MIO_FIELDS = ["id", "object_name", "builder_name", "auth_org_name", "address_name", "date_start", "date_end", "number", "time_modif", "sdu_load_date"] as const;
const MIO_COVERAGE = sourceCoverage("Официальный открытый срез Казреестра «Долевое участие в жилищном строительстве» в Ashyq Data; не транзакционная база личного кабинета.", [
  "Срез содержит опубликованные разрешения/гарантии; дата sdu_load_date не является датой проверки действительности разрешения.",
  "Отсутствие объекта в срезе не устанавливает отсутствие разрешения; БИН и файлы разрешений в этой публикации не представлены.",
]);
const EQ_API = "https://registry.m10s.equrylys.app";
const EQ_COVERAGE = sourceCoverage("Институциональные карточки организаций публичного реестра eQurylys по точному БИН.", [
  "Наличие организации в реестре не заменяет проверку строительной лицензии или разрешения конкретного объекта.",
  "Персональные данные инженерного персонала, сертификаты сотрудников и XML-подписи не собираются.",
]);
const ELICENSE_SEARCH = "https://elicense.kz/LicensingContent/SimpleSearchLicense?lang=ru";
const ELICENSE_LOGIN = "https://elicense.kz/Account/LogOn";
const ELICENSE_REGISTER = "https://elicense.kz/Account/Register";
const ELICENSE_COVERAGE = sourceCoverage("Официальные документы E-License по опубликованной прямой ссылке; публичный поиск защищен CAPTCHA.", [
  "Автономный поиск по БИН/номеру требует официального интеграционного доступа; CAPTCHA не обходится и cookie не считается разрешением на обход.",
]);
const JSON_TYPES = ["application/json", "application/problem+json"];

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}
function folded(value: string): string { return value.normalize("NFKC").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function offset(input: DiscoveryInput): number {
  const value = Number(input.cursor ?? 0);
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000) throw new Error("Некорректный курсор источника.");
  return value;
}
function boundedLimit(input: DiscoveryInput): number { return Math.min(100, Math.max(1, input.limit ?? 5)); }

/** RFC 4180, including embedded commas/newlines and doubled quotes. Malformed rows fail closed. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  const source = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 1; }
        else { quoted = false; closed = true; }
      } else field += character;
      continue;
    }
    if (character === '"') {
      if (field || closed) throw new Error("MIO CSV contains an unexpected quote");
      quoted = true;
    } else if (character === ",") { row.push(field); field = ""; closed = false; }
    else if (character === "\r" || character === "\n") {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = []; field = ""; closed = false;
      if (rows.length > 100_000) throw new Error("MIO CSV exceeds the 100,000-row bound");
    } else {
      if (closed) throw new Error("MIO CSV contains data after a closing quote");
      field += character;
    }
  }
  if (quoted) throw new Error("MIO CSV contains an unterminated quoted field");
  if (field || row.length || closed) { row.push(field); if (row.some((cell) => cell.trim())) rows.push(row); }
  return rows;
}

interface MioRow { fields: Record<string, string>; line: number }
function parseMio(document: FetchedDocument): MioRow[] {
  const [header, ...rows] = csvRows(decodeText(document.body));
  if (!header || header.length !== MIO_FIELDS.length || MIO_FIELDS.some((field, index) => header[index] !== field)) throw new Error("MIO CSV schema differs from the verified Kazreestr publication");
  const seen = new Set<string>();
  return rows.map((values, index) => {
    if (values.length !== header.length) throw new Error(`MIO CSV record ${index + 2} has ${values.length} columns, expected ${header.length}`);
    const fields = Object.fromEntries(header.map((field, index) => [field, normalizeText(values[index]!)]));
    if (!/^\d+$/.test(fields.id!) || !fields.object_name || seen.has(fields.id!)) throw new Error(`MIO CSV record ${index + 2} has no unique object identity`);
    seen.add(fields.id!);
    return { fields, line: index + 2 };
  });
}
function mioText(row: MioRow): string { return MIO_FIELDS.filter((field) => row.fields[field]).map((field) => `${field}: ${row.fields[field]}`).join("\n"); }

class MioAdapter implements SourceAdapter {
  readonly name: string;
  readonly capabilities = adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: MIO_COVERAGE.description,
    rights: { status: "official_documents", note: "Официальная публикация Казреестра в Ashyq; атрибуция, дата среза и первичный URL сохраняются, исходный CSV остается приватным." }, limitations: MIO_COVERAGE.limitations });
  constructor(readonly id: "ashyq-mio" | "qazreestr") { this.name = id === "qazreestr" ? "Казреестр, официальная открытая проекция МИО" : "Ashyq Data, долевое строительство МИО"; }

  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const selectedId = string(input.externalIds?.mioObjectId);
    const number = string(input.externalIds?.permitNumber ?? input.externalIds?.warrantyNumber);
    const query = string(input.query);
    const target = sourceTargetFromRecord({ externalId: "query", url: MIO_METADATA_URL, data: { target: input.target } });
    const targetHasIdentifiers = Boolean(target?.projectName || target?.projectAliases?.length || target?.address || target?.bins?.length || target?.developerNames?.length || target?.companies?.length);
    if (!targetHasIdentifiers && !query && !input.region?.name && !selectedId && !number) return failedDiscovery(sourceAccess("needs_configuration", "Нужен target с идентификаторами, query, region.name, mioObjectId или permitNumber для ограниченной выборки среза.", { action: MIO_DATASET_PAGE }), MIO_COVERAGE);
    const client = context?.http ?? defaultHttpClient;
    const metadata = await client.request(MIO_METADATA_URL, { allowedHosts: ["ashyq.data.gov.kz"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
    if (!metadata.document || metadata.access.status !== "available") return failedDiscovery(metadata.access, MIO_COVERAGE);
    try {
      const response = parseJsonDocument({ ...metadata, record: { externalId: MIO_DATASET_ID, url: MIO_METADATA_URL } });
      const distributions = object(object(response.aspects)["dataset-distributions"]).distributions;
      if (!Array.isArray(distributions)) throw new Error("MIO dataset metadata has no distribution list");
      const distribution = distributions.map((value) => object(object(object(value).aspects)["dcat-distribution-strings"])).find((distribution) =>
        typeof distribution.downloadURL === "string" && new URL(distribution.downloadURL).href === MIO_CSV_URL);
      if (!distribution) throw new Error("Verified MIO distribution is no longer listed by the official dataset metadata");
      const downloadUrl = validatePublicUrl(new URL(String(distribution.downloadURL)).toString(), ["magda-minio-web.data.gov.kz"]).toString();
      const result = await client.request(downloadUrl, { allowedHosts: ["magda-minio-web.data.gov.kz"], acceptedMediaTypes: ["text/csv", "application/csv", "application/octet-stream", "text/plain"], limits: { maxBytes: 8 * 1024 * 1024 }, signal: context?.signal });
      if (!result.document || result.access.status !== "available") {
        const tlsFailure = /certificate|cert\b|TLS/i.test(result.access.message);
        return failedDiscovery({
          ...result.access, status: tlsFailure ? "unavailable" : result.access.status,
          message: `Не загружена официальная CSV-дистрибуция МИО: ${result.access.message}`,
          action: tlsFailure ? `${MIO_METADATA_URL} — допускается только закреплённый сертификат точной CSV-дистрибуции; замена или истечение сертификата требуют проверки и обновления привязки.` : downloadUrl,
        }, MIO_COVERAGE);
      }
      const rows = parseMio(result.document).filter((row) => {
        if (selectedId && row.fields.id !== selectedId || number && folded(row.fields.number!) !== folded(number)) return false;
        const text = mioText(row);
        if (query && !folded(text).includes(folded(query))) return false;
        if (input.region?.name && (!targetHasIdentifiers || !target?.city) && !folded(text).includes(folded(input.region.name))) return false;
        return !targetHasIdentifiers || matchSourceTarget(text, target!, downloadUrl).status !== "unrelated";
      });
      const start = offset(input);
      const limit = boundedLimit(input);
      const selected = rows.slice(start, start + limit);
      const coverage = this.id === "qazreestr" ? sourceCoverage(MIO_COVERAGE.description, [...MIO_COVERAGE.limitations,
        "Транзакционный https://qazreestr.kz/login.rddu.html требует eGov SSO/ЭЦП; здесь собирается только его отдельно опубликованный открытый срез."]) : MIO_COVERAGE;
      return { access: rows.length ? result.access : sourceAccess("no_coverage", "В опубликованном срезе нет кандидатов по заданным идентификаторам; отсутствие разрешения этим не установлено."),
        records: selected.map((row) => ({ externalId: row.fields.id!, url: `${MIO_DATASET_PAGE}#object-${row.fields.id}`, title: row.fields.object_name, kind: "project",
          document: result.document, data: { mioRow: row, target, datasetId: MIO_DATASET_ID, metadataUrl: MIO_METADATA_URL, csvUrl: downloadUrl, datasetLicense: string(distribution.license) } })),
        ...(start + selected.length < rows.length ? { nextCursor: String(start + selected.length) } : {}), coverage };
    } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "MIO parsing failed"), MIO_COVERAGE); }
  }
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (record.document && record.data?.mioRow) return { access: sourceAccess("available", "Запись выделена из опубликованного CSV.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.mioRow };
    const result = await this.discover({ externalIds: { mioObjectId: record.externalId }, target: sourceTargetFromRecord(record), limit: 1 }, context);
    const found = result.records.find((candidate) => candidate.externalId === record.externalId);
    return found ? this.fetch(found, context) : { access: result.access.status === "available" ? sourceAccess("not_found", "Запись отсутствует в текущем срезе МИО.") : result.access, record };
  }
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize MIO access state ${fetched.access.status}`);
    const payload = object(fetched.payload ?? fetched.record.data?.mioRow);
    const fields = object(payload.fields);
    if (string(fields.id) !== fetched.record.externalId || !string(fields.object_name)) throw new Error("MIO row identity differs from the requested object");
    const row: MioRow = { fields: Object.fromEntries(MIO_FIELDS.map((field) => [field, string(fields[field]) ?? ""])), line: Number(payload.line) };
    const text = mioText(row);
    const provenance = (field: string): Provenance => ({ sourceUrl: fetched.document!.url, locator: `csv:record:${row.line}:field:${field}`, quote: row.fields[field] ?? "" });
    const dates: SourceDate[] = [];
    const dateFields: Record<string, string> = { date_start: "source_reported_start", date_end: "planned_completion", time_modif: "source_modified_at", sdu_load_date: "dataset_loaded_at" };
    for (const [field, kind] of Object.entries(dateFields)) {
      const value = row.fields[field]!;
      const parsed = parseSourceDate(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.slice(0, 10) : value);
      if (parsed) dates.push({ ...parsed, kind, provenance: provenance(field) });
    }
    const participants: SourceParticipant[] = [{ role: "developer", name: row.fields.builder_name || null, bin: null, provenance: provenance("builder_name") },
      { role: "authorized_company", name: row.fields.auth_org_name || null, bin: null, provenance: provenance("auth_org_name") }].filter((participant) => participant.name);
    const target = sourceTargetFromRecord(fetched.record);
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title: row.fields.object_name!, kind: "project", fetchedAt: fetched.document.fetchedAt,
      ...contentHashes(fetched.document.body, row.fields), parserVersion: "kazreestr-mio-csv-1", text,
      pages: [{ number: 1, text, fragments: MIO_FIELDS.filter((field) => row.fields[field]).map((field) => ({ text: `${field}: ${row.fields[field]}`, start: text.indexOf(`${field}:`), end: text.indexOf(`${field}:`) + field.length + 2 + row.fields[field]!.length, locator: provenance(field).locator })) }],
      extractionStatus: "ready", dates, participants, geometries: [], provenance: MIO_FIELDS.filter((field) => row.fields[field]).map(provenance),
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document.url) } : {}),
      project: { name: row.fields.object_name!, address: row.fields.address_name || null, stage: "unknown", parts: [] },
      metadata: { sourceReported: row.fields, datasetId: MIO_DATASET_ID, metadataUrl: MIO_METADATA_URL, datasetLicense: fetched.record.data?.datasetLicense ?? null, attachments: [],
        publicFactsPermitted: true, publicFactsBasis: `${MIO_METADATA_URL} — официальная публикация институциональных полей Казреестра; фактическая проекция одной выбранной записи с атрибуцией (статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_). Лицензия дистрибуции сохраняется отдельно из актуальных метаданных.`,
        rawPublicDisplay: false, ...(this.id === "qazreestr" ? { publicProjectionOf: "https://qazreestr.kz/", transactionalAccess: "eGov SSO/ЭЦП" } : {}) }, warnings: [] };
  }
}

export const ashyqMioAdapter: SourceAdapter = new MioAdapter("ashyq-mio");
export const qazreestrAdapter: SourceAdapter = new MioAdapter("qazreestr");

export const equrylysAdapter: SourceAdapter = {
  id: "equrylys", name: "eQurylys, организации по БИН",
  capabilities: adapterCapabilities({ transports: ["json", "http"], discovery: true, access: "public", coverage: EQ_COVERAGE.description,
    rights: { status: "official_documents", note: "Публикуются только институциональные поля организации; личные данные сотрудников не запрашиваются." }, limitations: EQ_COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const explicit = string(input.externalIds?.bin) ?? (/^\d{12}$/.test(input.query ?? "") ? input.query! : null);
    const bins = [...new Set(explicit ? [explicit] : [...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap((company) => company.bins)])];
    if (!bins.length || bins.length > 5 || bins.some((bin) => !/^\d{12}$/.test(bin))) return failedDiscovery(sourceAccess("needs_configuration", "Для eQurylys нужны от одного до пяти точных 12-значных БИН в target или externalIds.bin.", { action: "https://reestr.equrylys.kz/organizations" }), EQ_COVERAGE);
    const records: SourceRecord[] = [];
    const limitations: string[] = [];
    const failures: SourceAccess[] = [];
    for (const bin of bins) {
      try {
        const indexUrl = new URL(`${EQ_API}/organizations`);
        indexUrl.searchParams.set("page", "0");
        indexUrl.searchParams.set("searchStr", bin);
        const index = await (context?.http ?? defaultHttpClient).request(indexUrl.toString(), { allowedHosts: ["registry.m10s.equrylys.app"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
        if (!index.document || index.access.status !== "available") {
          failures.push({ ...index.access, message: `БИН ${bin}: ${index.access.message}` });
          if (["needs_authentication", "forbidden", "rate_limited"].includes(index.access.status)) break;
          continue;
        }
        const listing = object(JSON.parse(decodeText(index.document.body)));
        if (!Array.isArray(listing.data) || listing.data.length > 100 || !Number.isSafeInteger(listing.total) || Number(listing.total) < listing.data.length) throw new Error("eQurylys returned an unrecognized organization search response");
        const match = listing.data.map(object).find(row => string(row.bin) === bin);
        if (!match) {
          if (Number(listing.total) > listing.data.length) throw new Error("eQurylys organization search is incomplete; the exact BIN was not established");
          limitations.push(`БИН ${bin}: в полученной выдаче реестра запись не найдена.`);
          continue;
        }
        const record: SourceRecord = { externalId: bin, url: `${EQ_API}/organizations/${bin}`, kind: "official_notice",
          data: { target: input.target, equrylysDiscovery: { indexUrl: indexUrl.toString(), fetchedAt: index.document.fetchedAt, bin } } };
        const result = await this.fetch(record, context);
        if (!result.document || result.access.status !== "available") {
          failures.push({ ...result.access, message: `БИН ${bin}: ${result.access.message}` });
          if (["needs_authentication", "forbidden", "rate_limited"].includes(result.access.status)) break;
          continue;
        }
        const row = parseJsonDocument(result);
        if (string(row.bin) !== bin || !string(row.name)) throw new Error("eQurylys organization response differs from the exact requested BIN");
        records.push({ ...record, title: string(row.name)!, document: result.document });
      } catch (error) { failures.push(sourceAccess("error", `БИН ${bin}: ${error instanceof Error ? error.message : "eQurylys parse failed"}`)); }
    }
    return { access: failures[0] ?? sourceAccess(records.length ? "available" : "no_coverage", records.length ? "Институциональные карточки получены по точным БИН." : "В реестре eQurylys не найдены запрошенные организации; наличие строительных лицензий этим не проверено."),
      records, coverage: sourceCoverage(EQ_COVERAGE.description, [...EQ_COVERAGE.limitations, ...limitations, ...failures.map(failure => failure.message)]) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!/^\d{12}$/.test(record.externalId)) return { access: sourceAccess("error", "Некорректный БИН eQurylys."), record };
    if (record.document) return { access: sourceAccess("available", "Карточка организации получена при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    const result = await (context?.http ?? defaultHttpClient).request(`${EQ_API}/organizations/${record.externalId}`, { allowedHosts: ["registry.m10s.equrylys.app"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
    return { ...result, record };
  },
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    const row = parseJsonDocument(fetched);
    const bin = string(row.bin);
    const name = string(row.name);
    if (bin !== fetched.record.externalId || !name) throw new Error("eQurylys organization identity differs from the exact requested BIN");
    const fields = { bin, name, address: string(row.address) };
    const text = Object.entries(fields).filter(([_field, value]) => value !== null).map(([field, value]) => `${field}: ${value}`).join("\n");
    const provenance = Object.entries(fields).filter(([_field, value]) => value !== null).map(([field, value]): Provenance => ({ sourceUrl: fetched.document!.url, locator: `json:$.${field}`, quote: value! }));
    const target = sourceTargetFromRecord(fetched.record);
    return { sourceId: this.id, externalId: bin, url: fetched.record.url, title: name, kind: "official_notice", fetchedAt: fetched.document!.fetchedAt,
      ...contentHashes(fetched.document!.body, fields), parserVersion: "equrylys-organization-2", text,
      pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "json:$" }] }], extractionStatus: "ready", dates: [], geometries: [], provenance,
      participants: [{ name, bin, role: "registered_organization", provenance: provenance[0]! }],
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document!.url) } : {}),
      metadata: { sourceReported: fields, nativeDiscovery: fetched.record.data?.equrylysDiscovery, publicFactsPermitted: true, publicFactsBasis: `${EQ_API}/organizations/${bin} — официальная публичная институциональная карточка eQurylys: только БИН, наименование и адрес организации; статьи 6(4), 8(4) https://adilet.zan.kz/rus/docs/Z960000006_`, rawPublicDisplay: false }, warnings: [] };
  },
};

export const elicenseAdapter: SourceAdapter = {
  id: "elicense", name: "E-License, официальные разрешительные документы",
  capabilities: adapterCapabilities({ transports: ["html", "pdf", "http"], discovery: true, access: "public", coverage: ELICENSE_COVERAGE.description,
    rights: { status: "not_confirmed", note: "Доступность документа не устанавливает право публикации его полного текста или персональных данных." }, limitations: ELICENSE_COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    if (input.url && !/^https:\/\/(?:www\.)?elicense\.kz\/LicensingContent\/SimpleSearchLicense(?:[?#]|$)/i.test(input.url)) {
      try {
        const url = validatePublicUrl(input.url, ["elicense.kz", "www.elicense.kz"]);
        if (!/\.pdf$/i.test(url.pathname)) return failedDiscovery(sourceAccess("needs_configuration", "Для прямой загрузки E-License нужна опубликованная ссылка PDF документа, не страница поиска/регистрации.", { action: ELICENSE_SEARCH }), ELICENSE_COVERAGE);
        const record: SourceRecord = { externalId: sha256(url.toString()), url: url.toString(), kind: "document", data: { target: input.target } };
        const result = await this.fetch(record, context);
        return result.document && result.access.status === "available" ? { access: result.access, records: [{ ...record, document: result.document }], coverage: ELICENSE_COVERAGE } : failedDiscovery(result.access, ELICENSE_COVERAGE);
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Invalid E-License document URL"), ELICENSE_COVERAGE); }
    }
    const result = await (context?.http ?? defaultHttpClient).request(ELICENSE_SEARCH, { allowedHosts: ["elicense.kz", "www.elicense.kz"], acceptedMediaTypes: ["text/html"], signal: context?.signal,
      ...(context?.credentials?.cookie ? { authentication: { origin: "https://elicense.kz", headers: { cookie: context.credentials.cookie } } } : {}) });
    if (!result.document || result.access.status !== "available") return failedDiscovery(result.access, ELICENSE_COVERAGE);
    const html = decodeText(result.document.body);
    if (/BotDetectCaptcha|LBD_VCID_|name=["']Captcha["']/i.test(html)) return failedDiscovery(sourceAccess("needs_user_action", "Публичный поиск E-License требует BotDetect CAPTCHA; автономный API-ответ по БИН/номеру не получен. Для автономного поиска необходим официальный машинный интеграционный доступ, а не только обычная учетная запись.", { action: `${ELICENSE_SEARCH} — вход: ${ELICENSE_LOGIN}; регистрация: ${ELICENSE_REGISTER} (ЭЦП НУЦ РК)` }), ELICENSE_COVERAGE);
    return failedDiscovery(sourceAccess("needs_authentication", "E-License не предоставил проверенный машинный результат поиска; нужен официальный интеграционный доступ либо опубликованная прямая ссылка PDF.", { action: `${ELICENSE_LOGIN}; регистрация: ${ELICENSE_REGISTER} (ЭЦП НУЦ РК)` }), ELICENSE_COVERAGE);
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    let url: URL;
    try { url = validatePublicUrl(record.url, ["elicense.kz", "www.elicense.kz"]); }
    catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Invalid E-License URL"), record }; }
    if (!/\.pdf$/i.test(url.pathname)) return { access: sourceAccess("needs_user_action", "Страница поиска E-License не является разрешительным документом.", { action: ELICENSE_SEARCH }), record };
    if (record.document) return { access: sourceAccess("available", "Документ E-License получен при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["elicense.kz", "www.elicense.kz"], acceptedMediaTypes: ["application/pdf", "application/octet-stream"], signal: context?.signal,
      ...(context?.credentials?.cookie ? { authentication: { origin: url.origin, headers: { cookie: context.credentials.cookie } } } : {}) });
    return { ...result, record };
  },
  async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
    const normalized = await normalizeFetchedDocument(this.id, fetched, "document", context);
    const target = sourceTargetFromRecord(fetched.record);
    if (target) normalized.identity = matchSourceTarget(normalized.text, target, fetched.document!.url, "publication");
    normalized.metadata = { ...normalized.metadata, rawPublicDisplay: false };
    return normalized;
  },
};

const EGOV_DATASET = "gbd_ul";
const EGOV_VERSION = "v1";
const EGOV_METADATA = `https://data.egov.kz/meta/${EGOV_DATASET}/${EGOV_VERSION}`;
const EGOV_KEYS = "https://data.egov.kz/profile/apikeylist";
const EGOV_FIELDS = ["bin", "nameru", "namekz", "datereg", "okedru", "okedkz", "statusru", "statuskz", "id"] as const;
type EgovFields = Record<(typeof EGOV_FIELDS)[number], string | null>;
interface EgovEntry { fields: EgovFields; rowVersion: string; sourceRowIndices: number[] }
const EGOV_COVERAGE = sourceCoverage("Конкретный набор data.egov.kz gbd_ul/v1: институциональные поля ГБД «Юридические лица» по точному БИН.", [
  "Регистрация юридического лица не подтверждает право привлечения средств дольщиков или строительную лицензию.",
  "ФИО руководителя и иные персональные поля исключены из нормализованной проекции; полный ответ остается приватным.",
]);

/** Query-only API credentials must never escape into persisted URLs, raw JSON or diagnostics. */
function redactEgovResult(result: HttpResult, key: string, publicUrl: string): HttpResult {
  const variants = [...new Set([key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)])];
  const redact = (value: string) => variants.reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), value);
  const access = { ...result.access, message: redact(result.access.message), ...(result.access.action ? { action: redact(result.access.action) } : {}) };
  if (!result.document) return { access };
  const raw = decodeText(result.document.body);
  const redacted = redact(raw);
  return { access, document: { ...result.document, url: publicUrl, requestedUrl: publicUrl,
    body: redacted === raw ? result.document.body : new TextEncoder().encode(redacted),
    headers: Object.fromEntries(Object.entries(result.document.headers).map(([name, value]) => [name, redact(value)])) } };
}

function egovEntries(document: FetchedDocument): { entries: Map<string, EgovEntry[]>; returnedRows: number } {
  const response: unknown = JSON.parse(decodeText(document.body));
  if (!Array.isArray(response) || response.length > 5 || response.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("gbd_ul/v1 must return a bounded JSON array, not an error or login page");
  const entries = new Map<string, EgovEntry[]>();
  for (const [index, row] of response.entries()) {
    const fields = Object.fromEntries(EGOV_FIELDS.map((field) => [field, string(object(row)[field])])) as EgovFields;
    if (!fields.bin || !/^\d{12}$/.test(fields.bin)) throw new Error("gbd_ul/v1 legal entity has no valid BIN");
    if (!fields.nameru && !fields.namekz) throw new Error("gbd_ul/v1 legal entity has no source name");
    const variants = entries.get(fields.bin) ?? [];
    // The publisher can repeat an ID with different institutional facts. Neither ID nor BIN selects a current row.
    const rowVersion = sha256(JSON.stringify(fields));
    const duplicate = variants.find((entry) => entry.rowVersion === rowVersion);
    if (duplicate) duplicate.sourceRowIndices.push(index);
    else variants.push({ fields, rowVersion, sourceRowIndices: [index] });
    entries.set(fields.bin, variants);
  }
  for (const variants of entries.values()) variants.sort((a, b) => a.rowVersion.localeCompare(b.rowVersion));
  return { entries, returnedRows: response.length };
}

function egovTitle(bin: string, entries: EgovEntry[]): string {
  const names = [...new Set(entries.map(({ fields }) => (fields.nameru || fields.namekz)!))];
  return names.length === 1 ? names[0]! : `ГБД ЮЛ: БИН ${bin}`;
}

export const dataEgovAdapter: SourceAdapter = {
  id: "data-egov", name: "data.egov.kz, юридические лица ГБД ЮЛ",
  capabilities: adapterCapabilities({ transports: ["json", "http"], discovery: true, access: "public", coverage: EGOV_COVERAGE.description,
    rights: { status: "official_documents", note: "Только институциональные поля конкретного набора gbd_ul/v1; API-ключ и персональные поля не публикуются." }, limitations: EGOV_COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const key = context?.credentials?.apiKey?.trim();
    if (!key) return failedDiscovery(sourceAccess("needs_authentication", "Для data.egov.kz gbd_ul/v1 нужен личный API-ключ разработчика (DATA_EGOV_API_KEY), передаваемый официальным API в параметре apiKey.", { action: `${EGOV_KEYS} — вход eGov SSO: https://data.egov.kz/security/login` }), EGOV_COVERAGE);
    const explicit = string(input.externalIds?.bin) ?? (/^\d{12}$/.test(input.query ?? "") ? input.query! : null);
    const bins = [...new Set(explicit ? [explicit] : [...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap((company) => company.bins)])];
    const name = !bins.length ? string(input.query) : null;
    const nameSearch = name ? legalNameKey(name) : null;
    if (bins.length > 5 || bins.some((bin) => !/^\d{12}$/.test(bin)) || !bins.length && (!name || name.length < 3 || name.length > 120 || !nameSearch)) return failedDiscovery(sourceAccess("needs_configuration", "Для gbd_ul/v1 нужны от одного до пяти точных БИН или название компании от 3 до 120 символов.", { action: EGOV_METADATA }), EGOV_COVERAGE);
    const records: SourceRecord[] = [];
    const failures: SourceAccess[] = [];
    const conflicts: string[] = [];
    const client = context?.http ?? defaultHttpClient;
    for (const bin of bins.length ? bins : [null]) {
      const publicUrl = new URL(`https://data.egov.kz/api/v4/${EGOV_DATASET}/${EGOV_VERSION}`);
      const query = bin ? { match: { bin } } : { bool: { should: [{ match_phrase: { nameru: nameSearch } }, { match_phrase: { namekz: nameSearch } }], minimum_should_match: 1 } };
      publicUrl.searchParams.set("source", JSON.stringify({ size: 5, query }));
      const requestUrl = new URL(publicUrl);
      requestUrl.searchParams.set("apiKey", key);
      const result = redactEgovResult(await client.request(requestUrl.toString(), { allowedHosts: ["data.egov.kz"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal }), key, publicUrl.toString());
      if (!result.document || result.access.status !== "available") {
        failures.push({ ...result.access, message: `${bin ? `БИН ${bin}` : "Название компании"}: ${result.access.message}`,
          ...(result.access.httpStatus === 401 || result.access.httpStatus === 403 ? { action: EGOV_KEYS } : {}) });
        if (["needs_authentication", "forbidden", "rate_limited"].includes(result.access.status)) break;
        continue;
      }
      try {
        const { entries, returnedRows } = egovEntries(result.document);
        if (bin && [...entries.keys()].some((returnedBin) => returnedBin !== bin)) throw new Error("gbd_ul/v1 returned a row without the requested exact BIN");
        for (const [returnedBin, variants] of entries) {
          if (variants.length > 1) conflicts.push(`БИН ${returnedBin}: источник содержит ${variants.length} различающихся регистрационных строк; актуальная строка не определена.`);
          records.push({ externalId: returnedBin, url: publicUrl.toString(), title: egovTitle(returnedBin, variants), kind: "official_notice", document: result.document,
            data: { target: input.target, metadataUrl: EGOV_METADATA, ...(name ? { nameLookup: { query: name, returnedRows } } : {}) } });
        }
      } catch (error) { failures.push(sourceAccess("error", `${bin ? `БИН ${bin}` : "Название компании"}: ${error instanceof Error ? error.message : "gbd_ul/v1 parsing failed"}`)); }
    }
    return { access: failures[0] ?? sourceAccess(records.length ? "available" : "no_coverage", records.length ? `ГБД ЮЛ: получены регистрационные записи компаний.${conflicts.length ? ` ${conflicts.join(" ")}` : ""}` : "В текущем ответе gbd_ul/v1 подходящие записи не найдены."),
      records, coverage: sourceCoverage(EGOV_COVERAGE.description, [...EGOV_COVERAGE.limitations, ...conflicts, ...failures.map(failure => failure.message)]) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!/^\d{12}$/.test(record.externalId)) return { access: sourceAccess("error", "Некорректный БИН ГБД ЮЛ."), record };
    if (record.document) {
      try {
        if (!egovEntries(record.document).entries.has(record.externalId)) throw new Error("ГБД ЮЛ: ответ не содержит точный БИН записи");
        return { access: sourceAccess("available", "Записи ГБД ЮЛ получены при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось разобрать ГБД ЮЛ."), record }; }
    }
    const result = await this.discover({ externalIds: { bin: record.externalId }, target: sourceTargetFromRecord(record) }, context);
    const found = result.records.find((candidate) => candidate.externalId === record.externalId);
    return found ? this.fetch(found, context) : { access: result.access.status === "available" ? sourceAccess("not_found", "БИН не найден в ГБД ЮЛ.") : result.access, record };
  },
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (!fetched.document || fetched.access.status !== "available") throw new Error(`Cannot normalize data.egov access state ${fetched.access.status}`);
    const response = egovEntries(fetched.document);
    const entries = response.entries.get(fetched.record.externalId);
    if (!entries?.length) throw new Error("ГБД ЮЛ: БИН записи не совпадает с точным запрошенным БИН");
    const conflictingFields = EGOV_FIELDS.filter((field) => new Set(entries.map(({ fields }) => fields[field])).size > 1);
    const sourceReported = Object.fromEntries(EGOV_FIELDS.filter((field) => !conflictingFields.includes(field)).map((field) => [field, entries[0]!.fields[field]]));
    const title = egovTitle(fetched.record.externalId, entries);
    const provenance: Provenance[] = [];
    const dates: SourceDate[] = [];
    const participants: SourceParticipant[] = [];
    const fragments: { text: string; start: number; end: number; locator: string }[] = [];
    const blocks: string[] = [];
    let start = 0;
    for (const entry of entries) {
      const fields = Object.entries(entry.fields).filter(([_field, value]) => value !== null);
      const text = `${entries.length > 1 ? `Запись ГБД ЮЛ ${entry.rowVersion}:\n` : ""}${fields.map(([field, value]) => `${field}: ${value}`).join("\n")}`;
      blocks.push(text);
      fragments.push({ text, start, end: start + text.length, locator: `json:$[${entry.sourceRowIndices[0]}]` });
      start += text.length + 2;
      for (const index of entry.sourceRowIndices) {
        provenance.push(...fields.map(([field, value]): Provenance => ({ sourceUrl: fetched.document!.url, locator: `json:$[${index}].${field}`, quote: value! })));
      }
      const locator = `json:$[${entry.sourceRowIndices[0]}]`;
      const registration = entry.fields.datereg;
      // XML Schema dates carry a calendar day and optional timezone, not a fabricated midnight instant.
      const zonedDate = registration?.match(/^(\d{4}-\d{2}-\d{2})(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/);
      const parsed = registration ? parseSourceDate(zonedDate?.[1] ?? registration) : null;
      if (parsed) dates.push({ ...parsed, timeZone: zonedDate ? zonedDate[2] === "Z" ? "UTC" : zonedDate[2]! : parsed.timeZone, kind: "company_registered_at",
        provenance: provenance.find((item) => item.locator === `${locator}.datereg`)! });
      const name = (entry.fields.nameru || entry.fields.namekz)!;
      if (!participants.some((participant) => participant.name === name)) participants.push({ name, bin: entry.fields.bin, role: "legal_entity",
        provenance: provenance.find((item) => item.locator === `${locator}.bin`)! });
    }
    const text = blocks.join("\n\n");
    const target = sourceTargetFromRecord(fetched.record);
    const nameLookup = object(fetched.record.data?.nameLookup);
    const nameQuery = typeof nameLookup.query === "string" ? nameLookup.query : null;
    // A name lookup's completeness/uniqueness belongs to its entire preserved response,
    // not merely to one BIN's fields. Exact-BIN captures keep their existing semantics.
    const registration = entries.map(({ fields }) => fields);
    const normalizedContent = nameQuery ? { registration, nameLookup: { queryKey: legalNameKey(nameQuery), returnedRows: response.returnedRows },
      responseRows: [...response.entries].sort(([left], [right]) => left.localeCompare(right)) } : registration;
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title, kind: "official_notice", fetchedAt: fetched.document.fetchedAt,
      ...contentHashes(fetched.document.body, normalizedContent), parserVersion: "data-egov-gbd-ul-3", text,
      pages: [{ number: 1, text, fragments }], extractionStatus: "ready", dates, participants, geometries: [], provenance,
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document.url) } : {}),
      metadata: { datasetId: EGOV_DATASET, datasetVersion: EGOV_VERSION, metadataUrl: EGOV_METADATA, sourceReported,
        sourceReportedRows: entries, conflictingFields, currentStatusInference: "none", attachments: [],
        ...(nameQuery ? { nameLookup: { query: nameQuery, returnedRows: response.returnedRows } } : {}),
        publicFactsPermitted: true, publicFactsBasis: `${EGOV_METADATA} — официальный набор ГБД ЮЛ; публикуется только фактическая проекция БИН, наименования, даты регистрации, ОКЭД и статуса, без ФИО руководителя и адреса. Статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`, rawPublicDisplay: false },
      warnings: conflictingFields.length ? ["conflicting_source_rows"] : [] };
  },
};

export const permitAdapters: SourceAdapter[] = [ashyqMioAdapter, elicenseAdapter, equrylysAdapter, qazreestrAdapter, dataEgovAdapter];
