import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { contentHashes, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAdapter, SourceDate, SourceParticipant, SourceRecord, SourceTarget } from "../types.js";

type CompanySourceId = "egov-legal" | "gov4c-legal" | "rsp" | "kgd" | "procurement-rnu" | "enforcement";
interface CompanyField { key: string; label: string; value: string; dateKind?: string }
interface CompanyEntry {
  externalId: string;
  bin: string;
  binConfirmed?: boolean;
  binFromQuery?: boolean;
  name: string;
  role: string;
  fields: CompanyField[];
  status?: string;
  statusCategory?: "active" | "revoked" | "unknown";
  participants?: SourceParticipant[];
}

const PROCUREMENT_ORIGIN = "https://procurement.gov.kz";
const PROCUREMENT_HOSTS = ["procurement.gov.kz"];
const ENFORCEMENT_ORIGIN = "https://aisoip.adilet.gov.kz";
const LIMITS = { maxBytes: 4 * 1024 * 1024, maxRedirects: 3, timeoutMs: 30_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
const CORPORATE_BIN = /^\d{4}[4-6]\d{7}$/;
const COMPANY_LIMITATIONS = [
  "Запрос ограничен указанными БИН; отсутствие записи не устанавливает отсутствие обязательств вне этого реестра.",
  "Даты источника не заменяются датой загрузки. Сведения о физических лицах и контактные данные не включаются в фактическую проекцию.",
];

function coverage(description: string) { return sourceCoverage(description, COMPANY_LIMITATIONS); }
function limitOf(input: DiscoveryInput): number { return Math.max(1, Math.min(5, Math.trunc(input.limit ?? 5) || 1)); }
function requestedBins(input: DiscoveryInput, maxBins = 5): string[] {
  const explicit = input.externalIds?.bin ?? input.externalIds?.BIN;
  const bins = explicit === undefined ? input.target?.bins ?? input.target?.companies?.flatMap((company) => company.bins) ?? [] : [String(explicit)];
  if (!bins.length || bins.some((bin) => !CORPORATE_BIN.test(bin))) throw new Error("Нужен точный 12-значный БИН юридического лица в target.bins или externalIds.bin; ИИН и поиск только по имени не подтверждают юридическое лицо.");
  return [...new Set(bins)].slice(0, maxBins);
}
function recordBin(record: SourceRecord): string {
  const bin = record.data?.bin;
  if (typeof bin !== "string" || !CORPORATE_BIN.test(bin)) throw new Error("Запись не содержит проверенный БИН юридического лица.");
  return bin;
}
function publicDocument(document: FetchedDocument, url = document.url): FetchedDocument {
  const headers: Record<string, string> = {};
  for (const key of ["content-type", "last-modified", "etag", "content-disposition"]) if (document.headers[key]) headers[key] = document.headers[key]!;
  return { ...document, url, requestedUrl: url, headers };
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function scalar(value: unknown): string | undefined {
  return typeof value === "string" ? normalizeText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}
function field(key: string, label: string, value: unknown, dateKind?: string): CompanyField[] {
  const text = scalar(value);
  return text ? [{ key, label, value: text, ...(dateKind ? { dateKind } : {}) }] : [];
}
function localDate(value: string) {
  return parseSourceDate(value) ?? (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(value) ? parseSourceDate(value.slice(0, 10)) : null);
}
function htmlAccess(document: FetchedDocument) {
  if (!document.contentType.includes("html")) return undefined;
  const $ = load(decodeText(document.body));
  if ($(".g-recaptcha, .h-captcha, input[name*='captcha' i], input[id*='captcha' i]").length) {
    return sourceAccess("needs_user_action", "Официальный сервис требует CAPTCHA; проверка не выполнена, отсутствие записи не установлено.", { action: document.url });
  }
  if ($("input[type='password']").length) return sourceAccess("needs_authentication", "Официальный сервис вернул форму входа, а не данные реестра.", { action: document.url });
  return undefined;
}
function jsonBody(document: FetchedDocument): unknown {
  const text = decodeText(document.body);
  if (!document.contentType.includes("json") && !/^[\s\n]*[\[{]/.test(text)) throw new Error("Официальный сервис не вернул ожидаемые JSON-данные.");
  return JSON.parse(text);
}
function recordFor(entry: CompanyEntry, url: string, document: FetchedDocument, target?: SourceTarget): SourceRecord {
  return { externalId: entry.externalId, url, title: entry.name || entry.bin, kind: "official_notice", data: { bin: entry.bin, ...(target ? { target } : {}) }, document };
}
function normalizeCompany(id: CompanySourceId, fetched: FetchResult, entry: CompanyEntry, basis: string): NormalizedSourceRecord {
  if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize source access state ${fetched.access.status}`);
  if (entry.bin !== recordBin(fetched.record) || fetched.record.externalId !== entry.externalId) throw new Error("БИН или ID ответа не совпадает с выбранной записью.");
  const url = fetched.record.url;
  const target = sourceTargetFromRecord(fetched.record);
  const fields = [
    ...(entry.binConfirmed === false ? [] : [{ key: "bin", label: entry.binFromQuery ? "БИН запроса" : "БИН", value: entry.bin }]),
    ...field("name", "Наименование", entry.name),
    ...entry.fields,
  ];
  const provenance = fields.map((item): Provenance => ({ sourceUrl: url, locator: item.key === "bin" && entry.binFromQuery ? "request:query:bin" : `${id}:field:${item.key}`, quote: item.value }));
  const dates: SourceDate[] = fields.flatMap((item, index): SourceDate[] => {
    if (!("dateKind" in item) || !item.dateKind) return [];
    const parsed = localDate(item.value);
    return parsed ? [{ ...parsed, kind: item.dateKind, provenance: provenance[index]! }] : [];
  });
  const text = fields.map((item) => `${item.label}: ${item.value}`).join("\n");
  const semantic = { bin: entry.binConfirmed === false ? null : entry.bin, name: entry.name, fields: entry.fields, status: entry.status ?? null, statusCategory: entry.statusCategory ?? null, participants: entry.participants ?? [] };
  return { sourceId: id, externalId: entry.externalId, url, title: entry.name || entry.bin, kind: "official_notice", fetchedAt: fetched.document.fetchedAt,
    ...contentHashes(fetched.document.body, semantic), parserVersion: "company-registers-1", text,
    pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: `${id}:company-fields` }] }], extractionStatus: "ready", dates,
    participants: [{ name: entry.name || null, bin: entry.binConfirmed === false ? null : entry.bin, role: entry.role, provenance: provenance[0]! }, ...(entry.participants ?? [])], geometries: [], provenance,
    ...(target ? { identity: matchSourceTarget(`${entry.binConfirmed === false ? "" : `БИН ${entry.bin}\n`}${entry.name}`, target, url) } : {}),
    metadata: { ...semantic, sourceUrl: url, publicFactsPermitted: true, publicFactsBasis: basis, coverageComplete: false },
    warnings: entry.fields.filter((item) => item.dateKind && !localDate(item.value)).map((item) => `Дата ${item.label} сохранена дословно, но не распознана.`) };
}

/** Reads only the corporate fields of a published RNU decision; managers, founders and phone fields remain private raw evidence. */
function procurementEntry(document: FetchedDocument, expectedBin: string): CompanyEntry {
  const $ = load(decodeText(document.body));
  const values = new Map<string, string>();
  $(".panel-body .row").each((_index, row) => {
    const cells = $(row).children("div");
    if (cells.length === 2) values.set(normalizeText(cells.eq(0).text()), normalizeText(cells.eq(1).text()));
  });
  const bin = values.get("БИН/ИИН поставщика");
  const name = values.get("Наименование поставщика на русском языке") ?? values.get("Наименование поставщика на государственном языке");
  if (bin !== expectedBin || !name) throw new Error("Решение РНУ не подтверждает запрошенный БИН поставщика.");
  const number = $(".application-number").map((_index, node) => normalizeText($(node).text())).get().find((value) => /^Заявка\s*№\s*\d+/.test(value))?.match(/№\s*(\d+)/)?.[1];
  const status = $(".application-number").map((_index, node) => normalizeText($(node).text())).get().find((value) => /^Статус\s/.test(value))?.replace(/^Статус\s+/, "");
  if (!number || !status) throw new Error("РНУ не вернул номер заявки и фактический статус решения.");
  const statusCategory = /исключ|отмен|отозван/i.test(status) ? "revoked" : /включен/i.test(status) ? "active" : "unknown";
  const specs: [string, string, string?][] = [
    ["name_kk", "Наименование поставщика на государственном языке"],
    ["reason", "Основание признания (потенциального) поставщика недобросовестным участником государственных закупок"],
    ["customer_bin", "БИН заказчика"], ["customer_name", "Наименование заказчика"],
    ["decision_authority", "Наименование суда/уполномоченного органа"], ["decision_number", "Номер решения суда/уполномоченного органа"],
    ["decision_date", "Дата решения суда/уполномоченного органа", "decision_at"],
    ["effective_date", "Дата вступления в законную силу решения суда/уполномоченного органа", "effective_at"],
    ["planned_exclusion", "Планируемая дата исключения из реестра", "planned_exclusion_at"],
    ["exclusion_date", "Дата исключения из реестра", "excluded_at"],
    ["procurement_number", "Номер объявления на портале"], ["contract_number", "Номер записи в реестре договоров"],
    ["contract_date", "Дата заключения неисполненного или ненадлежащим образом исполненного гос. договора", "contract_signed_at"],
    ["contract_amount", "Сумма договора"],
  ];
  const customerBin = values.get("БИН заказчика");
  const customerName = values.get("Наименование заказчика");
  return { externalId: `1-${number}`, bin, name, role: "supplier", status, statusCategory,
    fields: [...field("status", "Статус", status), ...specs.flatMap(([key, label, dateKind]) => field(key, label, values.get(label), dateKind))],
    participants: customerBin && /^\d{12}$/.test(customerBin) && customerName ? [{ name: customerName, bin: customerBin, role: "customer", provenance: { sourceUrl: document.url, locator: "procurement-rnu:field:customer_bin", quote: customerBin } }] : [] };
}

interface RnuPosition { bin: number; offset: number }
function rnuPosition(raw: string | undefined, bins: string[]): RnuPosition {
  if (!raw) return { bin: 0, offset: 0 };
  if (raw.length > 300 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("Некорректный курсор РНУ.");
  const position = object(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  if (!position || position.version !== 1 || position.scope !== sha256(`procurement-rnu:${bins.join(",")}`) ||
    !nonnegativeInteger(position.bin) || position.bin >= bins.length || !nonnegativeInteger(position.offset)) throw new Error("Курсор РНУ не соответствует запросу БИН.");
  return { bin: position.bin, offset: position.offset };
}
function rnuCursor(position: RnuPosition, bins: string[]): string {
  return Buffer.from(JSON.stringify({ ...position, version: 1, scope: sha256(`procurement-rnu:${bins.join(",")}`) })).toString("base64url");
}

const rnuCoverage = coverage("Опубликованные решения РНУ портала государственных закупок по точному БИН поставщика, с фактическим статусом заявки и датами решения.");
export const procurementRnuAdapter: SourceAdapter = {
  id: "procurement-rnu", name: "Государственные закупки, реестр недобросовестных участников",
  capabilities: adapterCapabilities({ transports: ["html", "http"], discovery: true, access: "public", coverage: rnuCoverage.description,
    rights: { status: "official_documents", note: "Официальные институциональные факты; персональные поля исключены из проекции." }, limits: LIMITS, limitations: rnuCoverage.limitations }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    let bins: string[];
    let position: RnuPosition;
    try { bins = requestedBins(input, Number.POSITIVE_INFINITY); position = rnuPosition(input.cursor, bins); }
    catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен БИН."), rnuCoverage); }
    const records: SourceRecord[] = [];
    for (let requests = 0; requests < 5 && position.bin < bins.length && records.length < limitOf(input); requests += 1) {
      const bin = bins[position.bin]!;
      const url = new URL("/ru/registry/rnu", PROCUREMENT_ORIGIN);
      url.searchParams.set("filter[biin]", bin);
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: PROCUREMENT_HOSTS, signal: context?.signal, limits: LIMITS });
      if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
      const gated = htmlAccess(result.document);
      if (gated) return { ...failedDiscovery(gated, rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
      const $ = load(decodeText(result.document.body));
      if ($("input[name='filter[biin]']").val() !== bin) return { ...failedDiscovery(sourceAccess("error", "РНУ не подтвердил применение фильтра БИН."), rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
      const details = $("a[href]").map((_index, node) => $(node).attr("href") ?? "").get().map((href) => new URL(href, result.document!.url))
        .filter((href) => PROCUREMENT_HOSTS.includes(href.hostname) && href.pathname === `/ru/registry/rnu/1/${bin}`);
      if (!details.length) {
        if (!/Показано\s+[cс]\s+\d+\s+по\s+0\s+из\s+0\s+записей/i.test(normalizeText($.text()))) return { ...failedDiscovery(sourceAccess("error", "РНУ не вернул ни запись по БИН, ни явный нулевой результат."), rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
        position = { bin: position.bin + 1, offset: 0 };
        continue;
      }
      const detail = await (context?.http ?? defaultHttpClient).request(details[0]!.toString(), { allowedHosts: PROCUREMENT_HOSTS, signal: context?.signal, limits: LIMITS });
      if (detail.access.status !== "available" || !detail.document) return { ...failedDiscovery(detail.access, rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
      const detailGate = htmlAccess(detail.document);
      if (detailGate) return { ...failedDiscovery(detailGate, rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
      const page = load(decodeText(detail.document.body));
      const entries: SourceRecord[] = [];
      page("table tbody tr").each((_index, row) => {
        const cells = page(row).children("td");
        const id = normalizeText(cells.eq(0).text());
        if (normalizeText(cells.eq(4).text()) !== bin || !/^1-\d+$/.test(id)) return;
        const href = cells.eq(3).find("a").attr("href");
        if (!href) return;
        const link = validatePublicUrl(new URL(href, detail.document!.url).toString(), PROCUREMENT_HOSTS);
        if (link.pathname !== `/ru/registry/show_application/1/${id.slice(2)}`) return;
        entries.push({ externalId: id, url: link.toString(), title: normalizeText(cells.eq(3).text()), kind: "official_notice", data: { bin, ...(input.target ? { target: input.target } : {}) } });
      });
      if (!entries.length || position.offset >= entries.length) return { ...failedDiscovery(sourceAccess("error", "Список решений РНУ пуст или изменился и не соответствует курсору; начните поиск заново."), rnuCoverage), records, nextCursor: rnuCursor(position, bins) };
      const selected = entries.slice(position.offset, position.offset + limitOf(input) - records.length);
      records.push(...selected);
      const offset = position.offset + selected.length;
      position = offset < entries.length ? { ...position, offset } : { bin: position.bin + 1, offset: 0 };
    }
    return { access: sourceAccess("available", records.length ? "Получена ограниченная выборка опубликованных решений РНУ по точным БИН." : "В обработанной части запроса РНУ явно вернул нулевой результат."),
      records, ...(position.bin < bins.length ? { nextCursor: rnuCursor(position, bins) } : {}), coverage: rnuCoverage };
  },
  async fetch(record, context): Promise<FetchResult> {
    try {
      const bin = recordBin(record);
      const url = validatePublicUrl(record.url, PROCUREMENT_HOSTS);
      if (!/^1-\d+$/.test(record.externalId) || url.pathname !== `/ru/registry/show_application/1/${record.externalId.slice(2)}`) throw new Error("Нужна конкретная опубликованная заявка РНУ, не главная страница.");
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: PROCUREMENT_HOSTS, signal: context?.signal, limits: LIMITS });
      if (result.access.status !== "available" || !result.document) return { access: result.access, record };
      const gated = htmlAccess(result.document);
      if (gated) return { access: gated, record };
      const document = publicDocument(result.document);
      const entry = procurementEntry(document, bin);
      if (entry.externalId !== record.externalId) throw new Error("РНУ вернул другую заявку.");
      return { access: result.access, record, document };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось прочитать решение РНУ."), record }; }
  },
  async normalize(fetched) {
    if (!fetched.document) throw new Error("Решение РНУ недоступно.");
    return normalizeCompany("procurement-rnu", fetched, procurementEntry(fetched.document, recordBin(fetched.record)), "https://procurement.gov.kz/ru/registry/rnu — опубликованные решения государственного реестра; проекция содержит только юридические лица, статусы и реквизиты решений.");
  },
};

const enforcementCoverage = coverage("Публичный реестр исполнительных производств АИС ОИП: точный поиск юридического лица по БИН (searchType=1), не поиск физических лиц. Выдача постраничная; продолжение ограниченной выборки передается nextCursor.");
const ENFORCEMENT_PAGE_SIZE = 5;
const ENFORCEMENT_CAPTURE_FORMAT = "aisoip-enforcement-responses-1";
interface EnforcementEntry extends CompanyEntry {
  rowId: string;
  typeData?: string;
  uid?: string;
  provenance: Record<string, Provenance>;
}
interface EnforcementPosition { bin: number; page: number; offset: number }
function enforcementDate(value: string) {
  const date = /^(\d{2}\.\d{2}\.\d{4})(?: (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/.exec(value);
  return date ? parseSourceDate(date[1]!) : null;
}
function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function enforcementNumber(value: unknown): string | undefined {
  const text = scalar(value);
  return text && /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? text : undefined;
}
function enforcementDocument(document: FetchedDocument, path: string): FetchedDocument {
  for (const value of [document.url, document.requestedUrl]) {
    const url = validatePublicUrl(value, ["aisoip.adilet.gov.kz"], LIMITS.maxUrlLength);
    if (url.origin !== ENFORCEMENT_ORIGIN || url.pathname !== path) throw new Error("Ответ АИС ОИП получен не с ожидаемого официального адреса.");
  }
  return { ...publicDocument(document), requestedUrl: document.requestedUrl };
}
function enforcementFacts(row: Record<string, unknown>, document: FetchedDocument, root: string, specs: [string, string, string[], string?][]) {
  const fields: CompanyField[] = [];
  const provenance: Record<string, Provenance> = {};
  const response = new URL(document.url).pathname.endsWith("/detail") ? "detail" : "summary";
  for (const [key, label, sourceKeys, dateKind] of specs) {
    const sourceKey = sourceKeys.find((candidate) => scalar(row[candidate]));
    if (!sourceKey) continue;
    const value = scalar(row[sourceKey])!;
    fields.push({ key, label, value, ...(dateKind ? { dateKind } : {}) });
    provenance[key] = { sourceUrl: `${ENFORCEMENT_ORIGIN}/debtors`, locator: `enforcement:${response}:json:${root}.${sourceKey}`, quote: value };
  }
  return { fields, provenance };
}
function enforcementEntries(document: FetchedDocument, bin: string) {
  enforcementDocument(document, "/rest/debtor/findErd");
  const response = object(jsonBody(document));
  const pagination = object(response?.pagination);
  const total = pagination?.totalElements;
  const page = pagination?.pageNumber;
  const pageSize = pagination?.pageSize;
  const totalPages = pagination?.totalPages;
  if (!response || !Array.isArray(response.content) || !pagination || !nonnegativeInteger(total) || !nonnegativeInteger(page) ||
    !nonnegativeInteger(pageSize) || pageSize < 1 || pageSize > ENFORCEMENT_PAGE_SIZE || !nonnegativeInteger(totalPages) ||
    totalPages !== Math.ceil(total / pageSize) || pagination.first !== (page === 0) || pagination.empty !== (response.content.length === 0) ||
    (total === 0 ? page !== 0 || pagination.last !== true : page >= totalPages || pagination.last !== (page === totalPages - 1)) ||
    response.content.length !== Math.min(pageSize, Math.max(0, total - page * pageSize))) {
    throw new Error("АИС ОИП не вернула подтвержденную структуру страницы реестра и количество записей.");
  }
  const entries = response.content.map((value, index): EnforcementEntry => {
    const row = object(value);
    if (!row) throw new Error("Некорректная запись реестра АИС ОИП.");
    const id = enforcementNumber(row.id);
    const typeData = enforcementNumber(row.typeData);
    const name = scalar(row.debtorFullName);
    const returnedBin = scalar(row.debtorIinBin);
    if (!id || id === "0" || !name) throw new Error("АИС ОИП не вернула идентификатор и наименование должника.");
    if (returnedBin && returnedBin !== bin) throw new Error("БИН должника АИС ОИП не совпадает с запросом.");
    const root = `$.content[${index}]`;
    const facts = enforcementFacts(row, document, root, [
      ["ip_start_date", "Дата возбуждения исполнительного производства", ["ipStartDate"], "enforcement_started_at"],
      ["authority", "Орган, выдавший исполнительный документ", ["ilOrgan_ru", "ilOrgan_kk"]],
      ["department", "Орган исполнительного производства", ["disaDepartmentName_ru", "disaDepartmentName_kk"]],
    ]);
    return { externalId: `${bin}:${typeData ?? "erd"}:${id}`, bin, binConfirmed: returnedBin === bin, name, role: "debtor",
      rowId: id, typeData, uid: scalar(row.uid), fields: facts.fields, provenance: {
        ...facts.provenance,
        ...(returnedBin ? { bin: { sourceUrl: `${ENFORCEMENT_ORIGIN}/debtors`, locator: `enforcement:summary:json:${root}.debtorIinBin`, quote: returnedBin } } : {}),
        name: { sourceUrl: `${ENFORCEMENT_ORIGIN}/debtors`, locator: `enforcement:summary:json:${root}.debtorFullName`, quote: name },
      } };
  });
  return { entries, total, page, pageSize, totalPages, last: pagination.last === true, searchId: scalar(pagination.searchId) };
}
function enforcementPosition(raw: string | undefined, bins: string[]): EnforcementPosition {
  if (!raw) return { bin: 0, page: 0, offset: 0 };
  if (raw.length > 300 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("Некорректный курсор АИС ОИП.");
  const position = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<EnforcementPosition> & { version?: number; bins?: string };
  if (!position || position.version !== 1 || position.bins !== bins.join(",") || !nonnegativeInteger(position.bin) || position.bin >= bins.length ||
    !nonnegativeInteger(position.page) || !nonnegativeInteger(position.offset) || position.offset >= ENFORCEMENT_PAGE_SIZE) throw new Error("Курсор АИС ОИП не соответствует запросу БИН.");
  return { bin: position.bin, page: position.page, offset: position.offset };
}
function enforcementCursor(position: EnforcementPosition, bins: string[]): string {
  return Buffer.from(JSON.stringify({ ...position, version: 1, bins: bins.join(",") })).toString("base64url");
}
function enforcementResponse(result: HttpResult, path: string): HttpResult {
  if (result.access.httpStatus === 405) return { ...result, access: sourceAccess("needs_user_action", "АИС ОИП отклонила запрос HTTP 405; данные этого запроса не получены. Проверьте доступ вручную, обход не выполняется.", { httpStatus: 405, action: `${ENFORCEMENT_ORIGIN}/debtors` }) };
  if (!result.document || result.access.status !== "available") return result;
  const document = enforcementDocument(result.document, path);
  return { access: htmlAccess(document) ?? result.access, document };
}
async function queryEnforcement(bin: string, page: number, context?: ConnectorContext): Promise<HttpResult> {
  context?.signal?.throwIfAborted();
  const url = new URL("/rest/debtor/findErd", ENFORCEMENT_ORIGIN);
  url.search = new URLSearchParams({ page: String(page), size: String(ENFORCEMENT_PAGE_SIZE) }).toString();
  return enforcementResponse(await (context?.http ?? defaultHttpClient).request(url.toString(), { method: "POST", json: { bin, searchType: 1, action: "findErd" },
    headers: { origin: ENFORCEMENT_ORIGIN, referer: `${ENFORCEMENT_ORIGIN}/debtors` }, allowedHosts: ["aisoip.adilet.gov.kz"], signal: context?.signal, limits: LIMITS }), url.pathname);
}
function enforcementBundle(summary: FetchedDocument, detailAccess: HttpResult["access"], detail: FetchedDocument): FetchedDocument {
  // This is an explicitly labelled archive of exact response bytes, not an invented official document.
  return { ...summary, contentType: "application/json", fetchedAt: detail.fetchedAt, headers: { "content-type": "application/json" },
    filename: "aisoip-enforcement-responses.json", body: new TextEncoder().encode(JSON.stringify({
      format: ENFORCEMENT_CAPTURE_FORMAT, summary: { ...summary, body: Buffer.from(summary.body).toString("base64") },
      detail: { ...detail, body: Buffer.from(detail.body).toString("base64") }, detailAccess,
    })) };
}
function enforcementCapture(document: FetchedDocument, payload: unknown) {
  const capture = object(jsonBody(document));
  if (capture?.format !== ENFORCEMENT_CAPTURE_FORMAT) return { summary: enforcementDocument(document, "/rest/debtor/findErd"), detail: undefined,
    detailAccess: object(payload)?.detailAccess as HttpResult["access"] | undefined ?? sourceAccess("no_coverage", "Сохранена только сводка; детальная карточка не получена.") };
  const original = (value: unknown, path: string): FetchedDocument => {
    const saved = object(value);
    const savedHeaders = object(saved?.headers);
    if (!saved || typeof saved.body !== "string" || typeof saved.url !== "string" || typeof saved.requestedUrl !== "string" ||
      typeof saved.contentType !== "string" || typeof saved.fetchedAt !== "string" || typeof saved.status !== "number" || !savedHeaders) throw new Error("Некорректный архив ответа АИС ОИП.");
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(savedHeaders)) {
      if (typeof value !== "string") throw new Error("Некорректные заголовки исходного ответа АИС ОИП.");
      headers[name] = value;
    }
    return enforcementDocument({ url: saved.url, requestedUrl: saved.requestedUrl, contentType: saved.contentType,
      fetchedAt: saved.fetchedAt, status: saved.status, headers, body: Buffer.from(saved.body, "base64"),
      ...(typeof saved.filename === "string" ? { filename: saved.filename } : {}) }, path);
  };
  const detailAccess = capture.detailAccess as HttpResult["access"] | undefined;
  if (!detailAccess || typeof detailAccess.status !== "string" || typeof detailAccess.message !== "string") throw new Error("Отсутствует состояние доступа к деталям АИС ОИП.");
  return { summary: original(capture.summary, "/rest/debtor/findErd"),
    detail: original(capture.detail, "/rest/debtor/findErd/detail"), detailAccess };
}
function enforcementDetail(entry: EnforcementEntry, document: FetchedDocument): boolean {
  const info = object(object(jsonBody(document))?.detailInfo);
  if (!info || !scalar(info.debtorFullName)) return false;
  const returnedBin = scalar(info.debtorIinBin);
  const returnedName = scalar(info.debtorFullName);
  if ((returnedBin && returnedBin !== entry.bin) || (returnedName && returnedName.toLowerCase() !== entry.name.toLowerCase())) throw new Error("Детальная карточка АИС ОИП не совпадает с выбранным должником.");
  const facts = enforcementFacts(info, document, "$.detailInfo", [
    ["proceeding_number", "Номер исполнительного производства", ["execProcNum"]],
    ["status", "Ход производства", ["status_ru", "status_kk"]],
    ["amount", "Сумма взыскания, KZT", ["recoveryAmount"]],
    ["ip_start_date", "Дата возбуждения исполнительного производства", ["ipStartDate"], "enforcement_started_at"],
    ["authority", "Орган, выдавший исполнительный документ", ["ilOrgan_ru", "ilOrgan_kk"]],
    ["department", "Орган исполнительного производства", ["disaDepartmentName_ru", "disaDepartmentName_kk"]],
  ]);
  for (const item of facts.fields) {
    if (item.key === "amount" && (typeof info.recoveryAmount !== "number" || !Number.isFinite(info.recoveryAmount) || info.recoveryAmount < 0)) continue;
    const index = entry.fields.findIndex((existing) => existing.key === item.key);
    if (item.key === "ip_start_date" && index !== -1) continue;
    if (index === -1) entry.fields.push(item); else entry.fields[index] = item;
    entry.provenance[item.key] = facts.provenance[item.key]!;
    if (item.key === "status") entry.status = item.value;
  }
  return true;
}
export const enforcementAdapter: SourceAdapter = {
  id: "enforcement", name: "АИС ОИП, реестр должников — юридические лица",
  capabilities: adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: enforcementCoverage.description,
    rights: { status: "official_documents", note: "Публичный реестр Министерства юстиции. ИИН, персональные контакты и банковские реквизиты не проецируются." }, limits: LIMITS, limitations: [...enforcementCoverage.limitations, "Сервис может потребовать reCAPTCHA; она не обходится и не решается автоматически. Детальная карточка запрашивается не более одного раза на выбранную строку; ее недоступность не отменяет прочитанную сводку."] }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    let bins: string[];
    let position: EnforcementPosition;
    try { bins = requestedBins(input); position = enforcementPosition(input.cursor, bins); }
    catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен БИН."), enforcementCoverage); }
    const records: SourceRecord[] = [];
    try {
      for (let requests = 0; requests < 5 && position.bin < bins.length && records.length < limitOf(input); requests += 1) {
        const bin = bins[position.bin]!;
        const result = await queryEnforcement(bin, position.page, context);
        if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, enforcementCoverage), records, nextCursor: enforcementCursor(position, bins) };
        const parsed = enforcementEntries(result.document, bin);
        if (parsed.page !== position.page || parsed.pageSize !== ENFORCEMENT_PAGE_SIZE || position.offset > parsed.entries.length) throw new Error("Страница АИС ОИП изменилась или не соответствует курсору; начните поиск заново.");
        const selected = parsed.entries.slice(position.offset, position.offset + limitOf(input) - records.length);
        for (const entry of selected) records.push({ ...recordFor(entry, `${ENFORCEMENT_ORIGIN}/debtors`, result.document, input.target),
          data: { bin, ...(input.target ? { target: input.target } : {}), enforcementPage: parsed.page } });
        const offset = position.offset + selected.length;
        position = offset < parsed.entries.length ? { ...position, offset } : !parsed.last ? { ...position, page: position.page + 1, offset: 0 } : { bin: position.bin + 1, page: 0, offset: 0 };
      }
      return { access: sourceAccess("available", records.length ? "Получена ограниченная страница реестра АИС ОИП по точному БИН; полнота реестра не устанавливается." : "Реестр АИС ОИП явно вернул 0 записей по указанным БИН в этом запросе; это не подтверждает отсутствие иных долгов."),
        records, ...(position.bin < bins.length ? { nextCursor: enforcementCursor(position, bins) } : {}), coverage: enforcementCoverage };
    } catch (error) { return { ...failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "АИС ОИП вернула неподдерживаемый ответ."), enforcementCoverage), records, nextCursor: enforcementCursor(position, bins) }; }
  },
  async fetch(record, context): Promise<FetchResult> {
    try {
      context?.signal?.throwIfAborted();
      const bin = recordBin(record);
      const page = record.data?.enforcementPage;
      const result = record.document ? { access: sourceAccess("available", "Ответ реестра АИС ОИП сохранен при поиске.", { checkedAt: record.document.fetchedAt }), document: enforcementDocument(record.document, "/rest/debtor/findErd") } : await queryEnforcement(bin, nonnegativeInteger(page) ? page : 0, context);
      if (!result.document || result.access.status !== "available") return { access: result.access, record };
      const parsed = enforcementEntries(result.document, bin);
      const entry = parsed.entries.find((candidate) => candidate.externalId === record.externalId);
      if (!entry) return { access: sourceAccess("not_found", "Выбранное исполнительное производство отсутствует в прочитанной странице реестра."), record };
      let detailAccess = sourceAccess("no_coverage", "Сводка прочитана; источник не вернул все id/typeData/uid/searchId для запроса детальной карточки.");
      let detail: FetchedDocument | undefined;
      if (entry.binConfirmed && entry.typeData !== undefined && entry.uid && parsed.searchId) {
        context?.signal?.throwIfAborted();
        const url = new URL("/rest/debtor/findErd/detail", ENFORCEMENT_ORIGIN);
        url.search = new URLSearchParams({ id: entry.rowId, typedata: entry.typeData, uuid: entry.uid, searchid: parsed.searchId }).toString();
        const response = enforcementResponse(await (context?.http ?? defaultHttpClient).request(url.toString(), {
          headers: { origin: ENFORCEMENT_ORIGIN, referer: `${ENFORCEMENT_ORIGIN}/debtors` }, allowedHosts: ["aisoip.adilet.gov.kz"], signal: context?.signal, limits: LIMITS,
        }), url.pathname);
        context?.signal?.throwIfAborted();
        detailAccess = response.access;
        detail = response.document;
        if (detail && detailAccess.status === "available") {
          if (detail.url !== url.toString() || detail.requestedUrl !== url.toString()) throw new Error("АИС ОИП вернула детальную карточку по другим идентификаторам.");
          let detailInfo: Record<string, unknown> | undefined;
          try { detailInfo = object(object(jsonBody(detail))?.detailInfo); } catch { /* An invalid optional response cannot replace the summary original. */ }
          if (!detailInfo || !scalar(detailInfo.debtorFullName)) detailAccess = sourceAccess("error", "Ответ детальной карточки АИС ОИП не содержит ожидаемую структуру detailInfo.", { checkedAt: detail.fetchedAt });
          else enforcementDetail(entry, detail);
        } else if (detailAccess.status === "available") detailAccess = sourceAccess("error", "Ответ детальной карточки АИС ОИП не получен.");
      } else if (!entry.binConfirmed) detailAccess = sourceAccess("no_coverage", "БИН отсутствует в строке ответа; детальная карточка неподтвержденного юридического лица не запрашивается.");
      return { access: sourceAccess("available", detailAccess.status === "available" ? "Сводка и детальная карточка АИС ОИП прочитаны." : `Сводка АИС ОИП прочитана; детальная карточка: ${detailAccess.status}.`, { checkedAt: result.document.fetchedAt }),
        record, document: detail && detailAccess.status === "available" ? enforcementBundle(result.document, detailAccess, detail) : result.document, payload: { detailAccess } };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось прочитать АИС ОИП."), record }; }
  },
  async normalize(fetched) {
    if (!fetched.document) throw new Error("Ответ АИС ОИП недоступен.");
    const capture = enforcementCapture(fetched.document, fetched.payload);
    const parsed = enforcementEntries(capture.summary, recordBin(fetched.record));
    const entry = parsed.entries.find((candidate) => candidate.externalId === fetched.record.externalId);
    if (!entry) throw new Error("Выбранная запись АИС ОИП отсутствует в ответе.");
    if (capture.detail && capture.detailAccess.status === "available") {
      if (!entry.binConfirmed || entry.typeData === undefined || !entry.uid || !parsed.searchId) throw new Error("Сводка АИС ОИП не подтверждает идентификаторы детальной карточки.");
      const expected = { id: entry.rowId, typedata: entry.typeData, uuid: entry.uid, searchid: parsed.searchId };
      for (const value of [capture.detail.url, capture.detail.requestedUrl]) {
        const url = new URL(value);
        if (Object.entries(expected).some(([key, identifier]) => url.searchParams.get(key) !== identifier)) throw new Error("Детальная карточка АИС ОИП не соответствует идентификаторам строки сводки.");
      }
      if (!enforcementDetail(entry, capture.detail)) throw new Error("Детальная карточка АИС ОИП не содержит detailInfo.");
    }
    const normalized = normalizeCompany("enforcement", fetched, entry, "https://aisoip.adilet.gov.kz/debtors — публичный реестр Министерства юстиции, точный поиск юридического лица по БИН; персональные сведения не проецируются.");
    normalized.parserVersion = "enforcement-register-2";
    normalized.provenance = [...(entry.provenance.bin ? [entry.provenance.bin] : []), entry.provenance.name!, ...entry.fields.map((item) => entry.provenance[item.key]!)];
    normalized.participants[0]!.provenance = entry.provenance.bin ?? entry.provenance.name!;
    normalized.dates = entry.fields.flatMap((item): SourceDate[] => {
      const date = item.dateKind ? enforcementDate(item.value) : null;
      return date ? [{ ...date, kind: item.dateKind!, provenance: entry.provenance[item.key]! }] : [];
    });
    normalized.warnings = entry.fields.filter((item) => item.dateKind && !enforcementDate(item.value)).map((item) => `Дата ${item.label} сохранена дословно, но не распознана.`);
    if (capture.detailAccess.status !== "available") normalized.warnings.push(`Детальная карточка АИС ОИП: ${capture.detailAccess.status}; номер, сумма и ход производства из недоступной карточки не устанавливаются.`);
    normalized.metadata = { ...normalized.metadata, rawPublicDisplay: false, originalRepresentation: capture.detail ? ENFORCEMENT_CAPTURE_FORMAT : "official-summary-response",
      summaryOriginal: { fetchedAt: capture.summary.fetchedAt, rawHash: sha256(capture.summary.body) },
      detailOriginal: capture.detail ? { fetchedAt: capture.detail.fetchedAt, rawHash: sha256(capture.detail.body) } : null,
      detailAccess: capture.detailAccess, ...(entry.fields.some((item) => item.key === "amount") ? { amountCurrency: "KZT" } : {}),
      pagination: { totalElements: parsed.total, totalPages: parsed.totalPages, pageNumber: parsed.page, pageSize: parsed.pageSize, last: parsed.last, returnedRows: parsed.entries.length } };
    // A query filter is not a returned identifier and must not trigger participant-BIN resolution.
    if (!entry.binConfirmed) {
      normalized.identity = { status: "ambiguous", subject: null, method: "programmatic", evidence: [{ sourceUrl: `${ENFORCEMENT_ORIGIN}/debtors`, locator: "request:json:bin", quote: entry.bin }], reasons: ["БИН применен как фильтр searchType=1, но отсутствует в строке ответа; совпадение имени не используется для подтверждения личности."] };
    } else if (normalized.identity) normalized.identity.evidence = [entry.provenance.bin!];
    return normalized;
  },
};

const RSP_ORIGIN = "https://rsp.gov.kz";
const rspCoverage = coverage("Реестр субъектов предпринимательства: наименование, ОКЭД, численность и категория предприятия из точного публичного поиска по БИН.");
function rspEntries(document: FetchedDocument, expectedBin: string): CompanyEntry[] {
  const $ = load(decodeText(document.body));
  // The portal itself hides inserted digits with an inline CSS class. Remove only elements its CSS actually declares invisible.
  $("style").each((_index, node) => {
    for (const rule of $(node).text().matchAll(/\.([A-Za-z_][\w-]*)\s*\{\s*display\s*:\s*none\s*;?\s*\}/g)) $(`.${rule[1]}`).remove();
  });
  $("[hidden], [aria-hidden='true']").remove();
  const table = $("table").filter((_index, node) => /БИН\/ИИН/.test($(node).find("thead").text()) && /Категория/.test($(node).find("thead").text())).first();
  if (!table.length) throw new Error("РСП не вернул распознанную таблицу субъектов предпринимательства.");
  const entries: CompanyEntry[] = [];
  table.find("tbody tr").each((_index, node) => {
    const cells = $(node).children("td");
    const bin = normalizeText(cells.eq(1).text());
    if (bin !== expectedBin) return;
    const name = normalizeText(cells.eq(2).text());
    const registerId = normalizeText(cells.eq(0).text());
    if (!name || !/^\d+$/.test(registerId)) throw new Error("РСП не вернул наименование и номер записи юридического лица.");
    entries.push({ externalId: expectedBin, bin, name, role: "registered_company", fields: [
      ...field("registry_id", "Номер записи РСП", registerId),
      ...field("oked", "Вид деятельности (ОКЭД)", normalizeText(cells.eq(3).text())),
      ...field("employees", "Сотрудники", normalizeText(cells.eq(4).text())),
      ...field("category", "Категория", normalizeText(cells.eq(5).text())),
    ] });
  });
  const total = normalizeText($.text()).match(/Всего:\s*(\d+)/)?.[1];
  if (!entries.length && total !== "0") throw new Error("РСП не подтвердил точное совпадение БИН; одноименная организация или нераспознанный ответ не считаются совпадением.");
  if (entries.length > 1) throw new Error("РСП вернул несколько записей с одним БИН; актуальная запись неоднозначна.");
  return entries;
}
async function queryRsp(bin: string, context?: ConnectorContext): Promise<HttpResult> {
  const url = `${RSP_ORIGIN}/ru/rsp/search?q=${bin}`;
  const result = await (context?.http ?? defaultHttpClient).request(url, { allowedHosts: ["rsp.gov.kz"], signal: context?.signal, limits: LIMITS });
  if (result.access.status !== "available" || !result.document) return result;
  const $ = load(decodeText(result.document.body));
  // The results page also contains a hidden account modal; it is not an authentication gate.
  if (!$("table thead").text().includes("БИН/ИИН")) {
    const gated = htmlAccess(result.document);
    if (gated) return { access: gated };
  }
  return { access: result.access, document: publicDocument(result.document) };
}
export const rspAdapter: SourceAdapter = {
  id: "rsp", name: "Реестр субъектов предпринимательства",
  capabilities: adapterCapabilities({ transports: ["http", "html"], discovery: true, access: "public", coverage: rspCoverage.description,
    rights: { status: "official_documents", note: "Институциональные сведения публичного РСП; категория предприятия не означает статус государственной регистрации." }, limits: LIMITS, limitations: rspCoverage.limitations }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    let bins: string[];
    try { bins = requestedBins(input); } catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен БИН."), rspCoverage); }
    const records: SourceRecord[] = [];
    for (const bin of bins) {
      const result = await queryRsp(bin, context);
      if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, rspCoverage), records };
      try {
        for (const entry of rspEntries(result.document, bin)) records.push(recordFor(entry, result.document.url, result.document, input.target));
      } catch (error) { return { ...failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Не удалось разобрать РСП."), rspCoverage), records }; }
      if (records.length >= limitOf(input)) break;
    }
    return { access: sourceAccess("available", records.length ? "Точные записи РСП по БИН прочитаны." : "РСП явно вернул 0 записей для указанных БИН."), records, coverage: rspCoverage };
  },
  async fetch(record, context): Promise<FetchResult> {
    try {
      const bin = recordBin(record);
      const result = record.document ? { access: sourceAccess("available", "Ответ РСП сохранен при поиске.", { checkedAt: record.document.fetchedAt }), document: record.document } : await queryRsp(bin, context);
      if (!result.document || result.access.status !== "available") return { access: result.access, record };
      if (!rspEntries(result.document, bin).length) return { access: sourceAccess("not_found", "РСП явно вернул 0 записей для выбранного БИН."), record };
      return { ...result, record };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось прочитать РСП."), record }; }
  },
  async normalize(fetched) {
    if (!fetched.document) throw new Error("Ответ РСП недоступен.");
    const entry = rspEntries(fetched.document, recordBin(fetched.record))[0];
    if (!entry) throw new Error("Точная запись РСП по БИН не найдена.");
    return normalizeCompany("rsp", fetched, entry, "https://rsp.gov.kz/ru/rsp — официальный публичный реестр субъектов предпринимательства, точное совпадение отображаемого БИН; личные поля не проецируются.");
  },
};

const EGOV_DATASET = "https://data.egov.kz/datasets/view?index=gbd_ul";
const EGOV_ENDPOINT = "https://data.egov.kz/api/v4/gbd_ul/v1";
const EGOV_API_KEYS = "https://data.egov.kz/profile/apikeylist";
const egovCoverage = coverage("Регистрационные сведения юридических лиц ГБД ЮЛ Министерства юстиции из официального Open Data API v4, с датой регистрации и статусом субъекта.");
function egovEntries(document: FetchedDocument, expectedBin: string): CompanyEntry[] {
  const response = jsonBody(document);
  if (!Array.isArray(response)) throw new Error("eGov не вернул массив регистрационных записей ГБД ЮЛ.");
  const entries: CompanyEntry[] = [];
  for (const value of response) {
    const row = object(value);
    if (!row) throw new Error("eGov вернул некорректную регистрационную запись.");
    if (scalar(row.bin) !== expectedBin) throw new Error("БИН ответа eGov не совпадает с точным БИН запроса; совпадение названия не используется.");
    const name = scalar(row.nameru) ?? scalar(row.namekz);
    const id = scalar(row.id);
    if (!name || !id) throw new Error("eGov не вернул наименование и ID регистрационной записи.");
    const status = scalar(row.statusru) ?? scalar(row.statuskz);
    const statusCategory = status && /^(?:действующий|действующее|зарегистрирован|зарегистрировано|активный)$/i.test(status) ? "active" :
      status && /^(?:ликвидирован|ликвидировано|прекратил деятельность|снят с регистрации|регистрация отменена)$/i.test(status) ? "revoked" : "unknown";
    entries.push({ externalId: `${expectedBin}:${id}`, bin: expectedBin, name, role: "registered_company", ...(status ? { status } : {}), statusCategory, fields: [
      ...field("id", "ID субъекта", row.id), ...field("namekz", "Наименование на казахском языке", row.namekz),
      ...field("datereg", "Дата регистрации", row.datereg, "registered_at"),
      ...field("statusru", "Статус субъекта", row.statusru), ...field("statuskz", "Статус субъекта на казахском языке", row.statuskz),
      ...field("addressru", "Юридический адрес", row.addressru), ...field("addresskz", "Юридический адрес на казахском языке", row.addresskz),
      ...field("okedru", "Основной вид деятельности", row.okedru), ...field("okedkz", "Основной вид деятельности на казахском языке", row.okedkz),
    ] });
  }
  return entries;
}
async function queryEgov(bin: string, context?: ConnectorContext): Promise<HttpResult> {
  const apiKey = context?.credentials?.apiKey;
  if (!apiKey) return { access: sourceAccess("needs_authentication", "Open Data API eGov требует действующий API-ключ; регистрационная страница не принимается за сведения юридического лица.", {
    action: `Войти через eGov и получить ключ: ${EGOV_API_KEYS}. Регистрация: https://idp.egov.kz/idp/register.jsp. Передать приватный ключ через ConnectorContext.credentials.apiKey.`,
  }) };
  const url = new URL(EGOV_ENDPOINT);
  url.searchParams.set("source", JSON.stringify({ query: { match: { bin } }, size: 5 }));
  const publicUrl = url.toString();
  // The official v4 contract supports apiKey in the query. Never retain that request URL or response cookies.
  url.searchParams.set("apiKey", apiKey);
  const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["data.egov.kz"], signal: context?.signal, limits: LIMITS });
  if (result.access.status !== "available" || !result.document) {
    const status = result.access.httpStatus === 401 || result.access.httpStatus === 403 ? "needs_authentication" : result.access.status;
    return { access: sourceAccess(status, status === "needs_authentication" ? "eGov отклонил API-ключ; данные ГБД ЮЛ не получены." : "Open Data API eGov недоступен; данные ГБД ЮЛ не получены.", {
      ...(result.access.httpStatus ? { httpStatus: result.access.httpStatus } : {}), ...(status === "needs_authentication" ? { action: EGOV_API_KEYS } : {}),
      ...(result.access.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.access.retryAfterSeconds }),
    }) };
  }
  const document = publicDocument(result.document, publicUrl);
  const gated = htmlAccess(document);
  if (gated) return { access: gated };
  return { access: result.access, document };
}
export const egovLegalAdapter: SourceAdapter = {
  id: "egov-legal", name: "eGov Open Data, регистрационные данные ГБД ЮЛ",
  capabilities: adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: egovCoverage.description,
    rights: { status: "official_documents", note: "Открытые регистрационные сведения Министерства юстиции; ФИО руководителя и персональные поля не проецируются." }, limits: LIMITS,
    limitations: [...egovCoverage.limitations, "API-ключ выдается в кабинете разработчика eGov. Актуальность записи ограничена обновлением набора, не датой HTTP-загрузки."] }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    let bins: string[];
    try { bins = requestedBins(input); } catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен БИН."), egovCoverage); }
    const records: SourceRecord[] = [];
    for (const bin of bins) {
      const result = await queryEgov(bin, context);
      if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, egovCoverage), records };
      try {
        for (const entry of egovEntries(result.document, bin).slice(0, limitOf(input) - records.length)) records.push(recordFor(entry, result.document.url, result.document, input.target));
      } catch (error) { return { ...failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Не удалось разобрать ГБД ЮЛ."), egovCoverage), records }; }
      if (records.length >= limitOf(input)) break;
    }
    return { access: sourceAccess("available", records.length ? "Регистрационные записи ГБД ЮЛ по БИН прочитаны." : "API ГБД ЮЛ явно вернул пустой массив для указанных БИН."), records, coverage: egovCoverage };
  },
  async fetch(record, context): Promise<FetchResult> {
    try {
      const bin = recordBin(record);
      const result = record.document ? { access: sourceAccess("available", "Ответ ГБД ЮЛ сохранен при поиске.", { checkedAt: record.document.fetchedAt }), document: publicDocument(record.document) } : await queryEgov(bin, context);
      if (!result.document || result.access.status !== "available") return { access: result.access, record };
      if (!egovEntries(result.document, bin).some((entry) => entry.externalId === record.externalId)) return { access: sourceAccess("not_found", "Регистрационная запись отсутствует в прочитанном ответе ГБД ЮЛ."), record };
      return { ...result, record };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось прочитать ГБД ЮЛ."), record }; }
  },
  async normalize(fetched) {
    if (!fetched.document) throw new Error("Ответ ГБД ЮЛ недоступен.");
    const entry = egovEntries(fetched.document, recordBin(fetched.record)).find((entry) => entry.externalId === fetched.record.externalId);
    if (!entry) throw new Error("Регистрационная запись ГБД ЮЛ отсутствует в ответе.");
    const normalized = normalizeCompany("egov-legal", fetched, entry, `${EGOV_DATASET} — регистрационные сведения Министерства юстиции; директор и персональные поля исключены.`);
    normalized.metadata.datasetUrl = EGOV_DATASET;
    return normalized;
  },
};

const KGD_ORIGIN = "https://portal.kgd.gov.kz";
const KGD_SERVICE = `${KGD_ORIGIN}/ru/pages/info-services/info-absence-tax-debt`;
const kgdCoverage = coverage("Сведения КГД об отсутствии/наличии налоговой задолженности по БИН: агрегированные суммы, разбивка по ОГД и КБК, даты расчета источника.");
const DEBT_TOTALS: [string, string][] = [
  ["totalArrear", "Агрегированная сумма задолженности"],
  ["totalTaxArrear", "Задолженность по налогам без ОПВ, СО и ОСМС"],
  ["pensionContributionArrear", "Задолженность по обязательным пенсионным взносам"],
  ["socialContributionArrear", "Задолженность по социальным отчислениям"],
  ["socialHealthInsuranceArrear", "Задолженность по отчислениям и взносам ОСМС"],
];
const DEBT_PARTS: [string, string][] = [
  ["taxArrear", "Задолженность по налогу"], ["poenaArrear", "Задолженность по пене"], ["percentArrear", "Задолженность по процентам"],
  ["fineArrear", "Задолженность по штрафам"], ["totalArrear", "Общая задолженность"],
];
function debtFields(row: Record<string, unknown>, specs: [string, string][], prefix = ""): CompanyField[] {
  return specs.flatMap(([key, label]) => {
    if (row[key] === undefined || row[key] === null) return [];
    const value = scalar(row[key]);
    if (!value || !/^-?\d+(?:[.,]\d+)?$/.test(value.replace(/[\s\u00a0\u202f]/g, ""))) throw new Error(`КГД не вернул числовое значение ${key}; отсутствие долга не устанавливается.`);
    return [{ key: `${prefix}${key}`, label, value }];
  });
}
function kgdEntry(document: FetchedDocument, bin: string): CompanyEntry {
  const response = object(jsonBody(document));
  if (!response || scalar(response.iinBin) !== bin) throw new Error("БИН ответа КГД не совпадает с БИН запроса.");
  if (response.totalArrear === undefined || !Array.isArray(response.taxOrgInfos)) throw new Error("КГД не вернул документированные суммы задолженности и разбивку по ОГД; поиск налогоплательщика не заменяет проверку долга.");
  const fields = debtFields(response, DEBT_TOTALS);
  let name = "";
  response.taxOrgInfos.forEach((value, index) => {
    const org = object(value);
    if (!org) throw new Error("КГД вернул некорректную разбивку задолженности по ОГД.");
    const prefix = `taxOrgInfos.${index}.`;
    fields.push(...field(`${prefix}charCode`, "Код ОГД", org.charCode), ...field(`${prefix}nameRu`, "Наименование ОГД", org.nameRu),
      ...field(`${prefix}reportAcrualDate`, "Дата расчета задолженности", org.reportAcrualDate, "debt_as_of"), ...debtFields(org, DEBT_TOTALS, prefix));
    const taxpayer = object(org.taxpayerInfo);
    if (!taxpayer) return;
    const taxpayerBin = scalar(taxpayer.iinBin);
    if (!taxpayerBin || !CORPORATE_BIN.test(taxpayerBin)) throw new Error("КГД не вернул БИН юридического лица или его структурного подразделения; личный ИИН не проецируется.");
    if (taxpayerBin === bin) name ||= scalar(taxpayer.nameRu) ?? scalar(taxpayer.nameKz) ?? "";
    fields.push(...field(`${prefix}taxpayerInfo.iinBin`, "БИН налогоплательщика/структурного подразделения", taxpayerBin),
      ...field(`${prefix}taxpayerInfo.nameRu`, "Наименование налогоплательщика/структурного подразделения", taxpayer.nameRu),
      ...debtFields(taxpayer, DEBT_PARTS, `${prefix}taxpayerInfo.`));
    if (taxpayer.bccArrearsInfos === undefined) return;
    if (!Array.isArray(taxpayer.bccArrearsInfos)) throw new Error("КГД вернул некорректную разбивку задолженности по КБК.");
    taxpayer.bccArrearsInfos.forEach((bccValue, bccIndex) => {
      const bcc = object(bccValue);
      if (!bcc) throw new Error("КГД вернул некорректную строку задолженности по КБК.");
      const bccPrefix = `${prefix}taxpayerInfo.bccArrearsInfos.${bccIndex}.`;
      fields.push(...field(`${bccPrefix}bcc`, "КБК", bcc.bcc), ...field(`${bccPrefix}bccNameRu`, "Наименование КБК", bcc.bccNameRu), ...debtFields(bcc, DEBT_PARTS, bccPrefix));
    });
  });
  return { externalId: bin, bin, name, role: "taxpayer", fields };
}
async function queryKgd(bin: string, context?: ConnectorContext): Promise<HttpResult> {
  const portalToken = context?.credentials?.apiKey;
  const personalAccountToken = context?.credentials?.bearerToken;
  if (!portalToken || !personalAccountToken) return { access: sourceAccess("needs_authentication", "Документированный API налоговой задолженности КГД требует X-Portal-Token и personalAccountToken (токен ЛС); данные долга не получены.", {
    action: `Открыть «Ссылка на API», затем «Создать обращение» и запросить X-Portal-Token и personalAccountToken: ${KGD_SERVICE}. Уточнить право получать сведения по БИН исследуемых компаний. Ключи настроить на сервере как credentials.apiKey и credentials.bearerToken; не отправлять в переписку.`,
  }) };
  const url = new URL("/services/isnaportalsync/public/tax-debt-info", KGD_ORIGIN);
  url.searchParams.set("taxpayerCode", bin);
  const publicUrl = url.toString();
  url.searchParams.set("personalAccountToken", personalAccountToken);
  const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["portal.kgd.gov.kz"], authentication: { origin: KGD_ORIGIN, headers: { "x-portal-token": portalToken } }, signal: context?.signal, limits: LIMITS });
  if (result.access.status !== "available" || !result.document) {
    // The official API documents 404 as access denied, not an absent company or zero debt.
    const status = result.access.httpStatus === 404 ? "forbidden" : result.access.httpStatus === 401 || result.access.httpStatus === 403 ? "needs_authentication" : result.access.status;
    return { access: sourceAccess(status, "API КГД не предоставил сведения о задолженности; отсутствие долга не установлено.", { ...(result.access.httpStatus ? { httpStatus: result.access.httpStatus } : {}), ...(status === "needs_authentication" || status === "forbidden" ? { action: KGD_SERVICE } : {}) }) };
  }
  const document = publicDocument(result.document, publicUrl);
  const gated = htmlAccess(document);
  return gated ? { access: gated } : { access: result.access, document };
}
export const kgdDebtAdapter: SourceAdapter = {
  id: "kgd", name: "КГД, сведения о налоговой задолженности юридических лиц",
  capabilities: adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: kgdCoverage.description,
    rights: { status: "official_documents", note: "Институциональные сведения КГД по юридическому лицу. Токены, ИИН, контакты и банковские реквизиты не входят в проекцию." }, limits: LIMITS,
    limitations: [...kgdCoverage.limitations, "Документированный API требует токен КГД и токен ЛС; CAPTCHA публичной формы не обходится.", "Суммы и знак сохраняются как в API; данные справочные, не сертификат отсутствия долга."] }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    let bins: string[];
    try { bins = requestedBins(input); } catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен БИН."), kgdCoverage); }
    const records: SourceRecord[] = [];
    for (const bin of bins) {
      const result = await queryKgd(bin, context);
      if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, kgdCoverage), records };
      try { records.push(recordFor(kgdEntry(result.document, bin), result.document.url, result.document, input.target)); }
      catch (error) { return { ...failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Не удалось разобрать сведения о долге КГД."), kgdCoverage), records }; }
      if (records.length >= limitOf(input)) break;
    }
    return { access: sourceAccess("available", "Суммы задолженности КГД по точному БИН прочитаны."), records, coverage: kgdCoverage };
  },
  async fetch(record, context): Promise<FetchResult> {
    try {
      const bin = recordBin(record);
      const result = record.document ? { access: sourceAccess("available", "Ответ API КГД сохранен при поиске.", { checkedAt: record.document.fetchedAt }), document: record.document } : await queryKgd(bin, context);
      if (!result.document || result.access.status !== "available") return { access: result.access, record };
      kgdEntry(result.document, bin);
      return { ...result, record };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось прочитать сведения о долге КГД."), record }; }
  },
  async normalize(fetched) {
    if (!fetched.document) throw new Error("Ответ API налоговой задолженности КГД недоступен.");
    const normalized = normalizeCompany("kgd", fetched, kgdEntry(fetched.document, recordBin(fetched.record)), `${KGD_SERVICE} — официальный сервис КГД об отсутствии/наличии налоговой задолженности юридического лица, не сервис регистрации налогоплательщика.`);
    normalized.metadata.serviceUrl = KGD_SERVICE;
    return normalized;
  },
};

const GOV4C_ORIGIN = "https://map.gov4c.kz";
const GOV4C_LEGAL_PATH = "/egkn/rest/cabinet/checkUl";
const gov4cCoverage = coverage("Публичная точная проверка наименования юридического лица по БИН в сервисе Правительства для граждан; не набор полных регистрационных сведений ГБД ЮЛ.");
function gov4cEntry(document: FetchedDocument, expectedBin: string): CompanyEntry | null {
  const url = validatePublicUrl(document.url, ["map.gov4c.kz"]);
  if (url.pathname !== GOV4C_LEGAL_PATH || url.searchParams.get("bin") !== expectedBin) throw new Error("Gov4C не подтвердил точный БИН и маршрут выполненного запроса.");
  const response = object(jsonBody(document));
  if (!response) throw new Error("Gov4C не вернул JSON-результат проверки юридического лица.");
  if (response.resultCode === "00001") return null;
  if (response.resultCode !== "1") throw new Error("Gov4C не подтвердил успешную проверку БИН; неизвестный код результата не является отсутствием юридического лица.");
  const name = scalar(response.organization);
  if (!name) throw new Error("Успешный ответ Gov4C не содержит наименование юридического лица.");
  return { externalId: expectedBin, bin: expectedBin, binFromQuery: true, name, role: "legal_entity", fields: [
    ...field("organizationKz", "Наименование на казахском языке", response.organizationKz),
  ] };
}
async function queryGov4c(bin: string, context?: ConnectorContext): Promise<HttpResult> {
  const url = new URL(GOV4C_LEGAL_PATH, GOV4C_ORIGIN);
  url.searchParams.set("bin", bin);
  const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["map.gov4c.kz"], signal: context?.signal, limits: LIMITS });
  if (result.access.status !== "available" || !result.document) return result;
  const gated = htmlAccess(result.document);
  return gated ? { access: gated } : { access: result.access, document: publicDocument(result.document) };
}
export const gov4cLegalAdapter: SourceAdapter = {
  id: "gov4c-legal", name: "Правительство для граждан, проверка наименования ЮЛ по БИН",
  capabilities: adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: gov4cCoverage.description,
    rights: { status: "official_documents", note: "Только институциональный факт точной проверки БИН и возвращенные наименования юридического лица." }, limits: LIMITS,
    limitations: [...gov4cCoverage.limitations, "Ответ не содержит даты регистрации, текущего регистрационного статуса или полного набора сведений eGov.", "БИН подтверждается успешной точной проверкой параметра запроса; сервис не повторяет его отдельным полем ответа."] }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    let bins: string[];
    try { bins = requestedBins(input); } catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Нужен БИН."), gov4cCoverage); }
    const records: SourceRecord[] = [];
    for (const bin of bins) {
      const result = await queryGov4c(bin, context);
      if (result.access.status !== "available" || !result.document) return { ...failedDiscovery(result.access, gov4cCoverage), records };
      try {
        const entry = gov4cEntry(result.document, bin);
        if (entry) records.push(recordFor(entry, result.document.url, result.document, input.target));
      } catch (error) { return { ...failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Не удалось разобрать проверку БИН Gov4C."), gov4cCoverage), records }; }
      if (records.length >= limitOf(input)) break;
    }
    return { access: sourceAccess("available", records.length ? "Gov4C вернул наименования ЮЛ по точному БИН." : "Gov4C явно сообщил, что юридические лица по указанным БИН не найдены (00001)."), records, coverage: gov4cCoverage };
  },
  async fetch(record, context): Promise<FetchResult> {
    try {
      const bin = recordBin(record);
      const result = record.document ? { access: sourceAccess("available", "Ответ Gov4C сохранен при проверке БИН.", { checkedAt: record.document.fetchedAt }), document: record.document } : await queryGov4c(bin, context);
      if (!result.document || result.access.status !== "available") return { access: result.access, record };
      if (!gov4cEntry(result.document, bin)) return { access: sourceAccess("not_found", "Gov4C явно сообщил, что юридическое лицо по БИН не найдено (00001)."), record };
      return { ...result, record };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось прочитать проверку БИН Gov4C."), record }; }
  },
  async normalize(fetched) {
    if (!fetched.document) throw new Error("Ответ проверки БИН Gov4C недоступен.");
    const entry = gov4cEntry(fetched.document, recordBin(fetched.record));
    if (!entry) throw new Error("Gov4C не подтвердил юридическое лицо по выбранному БИН.");
    const normalized = normalizeCompany("gov4c-legal", fetched, entry, `${GOV4C_ORIGIN}${GOV4C_LEGAL_PATH} — официальный сервис Правительства для граждан, успешная точная проверка БИН и возвращенные наименования ЮЛ; не сведения о дате или статусе регистрации.`);
    normalized.parserVersion = "gov4c-legal-2";
    normalized.metadata.identityBasis = "exact_official_bin_lookup";
    normalized.metadata.returnedBinPresent = false;
    if (normalized.identity?.status === "matched") {
      normalized.identity.evidence = normalized.provenance.filter((item) => item.locator === "request:query:bin" || item.locator.endsWith(":field:name"));
    }
    return normalized;
  },
};

export const companyAdapters: SourceAdapter[] = [egovLegalAdapter, gov4cLegalAdapter, rspAdapter, kgdDebtAdapter, procurementRnuAdapter, enforcementAdapter];
