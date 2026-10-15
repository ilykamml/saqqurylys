import test from "node:test";
import assert from "node:assert/strict";
import { additionalOpenDataAdapters } from "./adapters/open-data.js";
import type { FetchedDocument, HttpClient, HttpResult, SourceTarget } from "./types.js";

const encoder = new TextEncoder();
const checkedAt = "2026-10-15T00:00:00Z";
const key = "test-open-data-private-key";
const taxDataset = "opendata-api-uri1776690670506";
const bankruptcyDataset = "darmensiz_boryshkerlerdin_tizi3";
const licenseDataset = "reestr_attestovannyh1";
const positiveBin = "150240031016";
const mercuryBin = "220740026935";
const positiveTarget: SourceTarget = { companyId: "alpha-company", bins: [positiveBin], companies: [{ id: "alpha-company", names: ["Alpha-bet"], bins: [positiveBin] }] };
const park: SourceTarget = { projectId: "park", projectName: "PARK LINE", city: "Оскемен", address: "Есенберлина 56", companies: [{ id: "mercury", names: ["Mercury Construction"], bins: [mercuryBin] }] };

function adapter(id: string) {
  const found = additionalOpenDataAdapters.find((item) => item.id === id);
  assert.ok(found, `Missing adapter ${id}`);
  return found;
}
function response(url: string, value: unknown, contentType = "application/json"): HttpResult {
  const document: FetchedDocument = { url, requestedUrl: url, body: encoder.encode(typeof value === "string" ? value : JSON.stringify(value)), contentType, fetchedAt: checkedAt, status: 200, headers: {} };
  return { access: { status: "available", message: "OK", checkedAt }, document };
}
function metadata(dataset: string, labels: Record<string, string>, descriptionRu = "", modifiedDate = "2026-10-13T12:02:15.733Z") {
  return { apiUri: dataset, descriptionRu, modifiedDate, fields: Object.fromEntries(Object.entries(labels).map(([field, labelRu]) => [field, { labelRu, type: "String" }])) };
}
const taxCurrentLabels = { "2": "БИН/ИИН/БСН/ЖСН", "4": "Наименование НП рус.", "12": "ИИН руководителя/ Басшының ЖСН", "13": "ФИО руководителя", "15": " Общая сумма налоговой задолженности/Салық берешегінің жалпы сомасы ", "16": " Сумма основного долга/бересінің сомасы ", "17": " Пеня/өсімпұл ", "18": " Штраф/айыппұл " };
const taxOldLabels = { "7": "БИН налогоплательщика", "5": "Наименование налогоплательщика", "9": "Фамилия, имя, отчество руководителя", "10": "Общая сумма налоговой задолженности", "11": "Сумма основного долга", "12": "Пеня", "13": "Штраф" };
const taxCurrent = metadata(taxDataset, taxCurrentLabels, "Налоговая задолженность сверх порога, не погашенная в течение 4 месяцев, по состоянию на 01.10.2026 года");
const taxOld = metadata(taxDataset, taxOldLabels, "Налоговая задолженность по состоянию на 01.04.2026 года", "2026-04-20T13:11:23.732Z");
const taxRow = { id: "42", "2": positiveBin, "4": 'ТОО "Alpha-bet"', "12": "750326350639", "13": "PRIVATE DIRECTOR", "15": "-101206765970", "16": "-101000000000", "17": "-206765970", "18": "0", email: "director@example.kz" };
const oldTaxRow = { id: "10007", "7": positiveBin, "5": 'ТОО "Alpha-bet"', "9": "PRIVATE DIRECTOR", "10": "-3831884.47", "11": "-3608176.24", "12": "-223708.23", "13": "0" };
interface Call { kind: "catalogue" | "metadata" | "probe" | "target"; version?: string; size?: number; source?: Record<string, unknown> }
interface FixtureInput {
  dataset: string;
  versions: string[];
  metadata: Record<string, unknown>;
  probes: Record<string, Record<string, unknown>[]>;
  target: (version: string, source: Record<string, unknown>) => unknown;
  secret?: string;
  decorate?: (result: HttpResult) => HttpResult;
}
function fixture(input: FixtureInput) {
  const calls: Call[] = [];
  const http: HttpClient = { async request(url, options) {
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://data.egov.kz");
    assert.deepEqual(options?.allowedHosts, ["data.egov.kz"]);
    assert.equal(options?.limits?.maxRedirects, 0);
    let result: HttpResult;
    if (parsed.pathname === "/datasets/view") {
      calls.push({ kind: "catalogue" });
      assert.equal(parsed.searchParams.get("index"), input.dataset);
      assert.equal(parsed.searchParams.has("apiKey"), false);
      result = response(url, `<html><body>${input.versions.map((version) => `<a class="version" type="${version}">${version}</a>`).join("")}</body></html>`, "text/html");
    } else if (parsed.pathname.startsWith("/meta/")) {
      const version = parsed.pathname.split("/").at(-1)!;
      calls.push({ kind: "metadata", version });
      assert.equal(parsed.searchParams.has("apiKey"), false);
      assert.ok(input.metadata[version], `Unexpected metadata ${version}`);
      result = response(url, input.metadata[version]);
    } else {
      const version = parsed.pathname.split("/").at(-1)!;
      assert.equal(parsed.pathname, `/api/v4/${input.dataset}/${version}`);
      assert.equal(parsed.searchParams.get("apiKey"), input.secret ?? key);
      const source = JSON.parse(parsed.searchParams.get("source")!) as Record<string, unknown>;
      const kind = source.query ? "target" : "probe";
      calls.push({ kind, version, size: Number(source.size), source });
      result = response(url, kind === "probe" ? input.probes[version] ?? [] : input.target(version, source));
    }
    return input.decorate ? input.decorate(result) : result;
  } };
  return { http, calls };
}
function currentTaxFixture(target: FixtureInput["target"], extra: Partial<FixtureInput> = {}) {
  return fixture({ dataset: taxDataset, versions: ["v1", "v23", "v24", "v25"], metadata: { v1: taxOld, v23: taxCurrent, v24: taxCurrent, v25: taxCurrent }, probes: { v1: [oldTaxRow], v23: [taxRow], v24: [], v25: [] }, target, ...extra });
}

function queriedBin(source: Record<string, unknown>, field: string): string {
  const query = source.query;
  assert.ok(query && typeof query === "object" && "match" in query);
  const match = query.match;
  assert.ok(match && typeof match === "object");
  const bin: unknown = Object.entries(match).find(([name]) => name === field)?.[1];
  assert.equal(typeof bin, "string");
  return String(bin);
}

// These fixtures preserve the actual official numeric column layouts; the older version is deliberately different.
test("additional adapters expose exactly the contracted sources and require a real key", async () => {
  assert.deepEqual(additionalOpenDataAdapters.map((item) => item.id), ["egov-tax-arrears", "egov-bankruptcies", "egov-liquidations", "egov-khc-history", "egov-license-history"]);
  for (const source of additionalOpenDataAdapters) {
    const result = await source.discover({ target: positiveTarget }, { http: { async request() { throw new Error("Unauthenticated requests are forbidden"); } } });
    assert.equal(result.access.status, "needs_authentication");
    assert.equal(result.access.action, "https://data.egov.kz/profile/apikeylist");
  }
});

test("tax availability selects v23 after globally empty v25/v24, preserving source signs, labels, dates and company identity", async () => {
  const source = adapter("egov-tax-arrears");
  const { http, calls } = currentTaxFixture((version, query) => {
    assert.equal(version, "v23");
    assert.deepEqual(query, { size: 2, query: { match: { "2": positiveBin } } });
    return [taxRow];
  });
  const discovery = await source.discover({ target: positiveTarget, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(discovery.access.status, "available");
  assert.deepEqual(calls.filter((call) => call.kind === "probe" || call.kind === "target").map((call) => `${call.kind}:${call.version}`), ["probe:v25", "probe:v24", "probe:v23", "target:v23"]);
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.metadata.selectedVersion, "v23");
  assert.equal(normalized.metadata.latestPublishedVersion, "v25");
  assert.equal(normalized.metadata.sourceAsOf, "2026-10-01");
  assert.equal(normalized.metadata.latestPublishedAsOf, "2026-10-01");
  assert.equal(normalized.metadata.staleSnapshot, true);
  assert.deepEqual(normalized.metadata.newerEmptyVersions, ["v25", "v24"]);
  assert.equal(normalized.identity?.subject?.type, "company");
  assert.equal(normalized.identity?.subject?.id, "alpha-company");
  assert.match(normalized.text, /Общая сумма налоговой задолженности\/Салық берешегінің жалпы сомасы: -101206765970/);
  const reported = normalized.metadata.sourceReported;
  assert.ok(reported && typeof reported === "object" && "15" in reported);
  assert.equal(reported["15"], "-101206765970");
  assert.ok(normalized.provenance.some((item) => item.locator.endsWith(".15") && item.quote === "-101206765970"));
  assert.ok(normalized.dates.some((item) => item.kind === "source_as_of" && item.value === "2026-10-01" && item.provenance.sourceUrl.endsWith("/v23")));
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE DIRECTOR|750326350639|director@example|ИИН руководителя|ФИО руководителя/);
});

test("a genuinely empty target never revives its older debt row and reuses source-wide resolution", async () => {
  const source = adapter("egov-tax-arrears");
  const { http, calls } = currentTaxFixture((version, query) => {
    assert.equal(version, "v23");
    const bin = queriedBin(query, "2");
    return bin === positiveBin ? [taxRow] : [];
  });
  const absent = await source.discover({ externalIds: { bin: mercuryBin }, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(absent.access.status, "no_coverage");
  assert.equal(absent.records.length, 0);
  assert.match(absent.access.message, /selectedVersion=v23.*targetResult=empty.*absenceInference=none/);
  assert.doesNotMatch(JSON.stringify(absent), /debt.?free|нет задолженности|отсутствует задолженность/iu);
  const positive = await source.discover({ externalIds: { bin: positiveBin }, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(positive.records.length, 1);
  assert.equal(calls.filter((call) => call.kind === "catalogue").length, 1);
  assert.equal(calls.filter((call) => call.kind === "probe").length, 3);
  assert.equal(calls.some((call) => call.version === "v1"), false);
});

test("an older globally available tax snapshot uses its own April schema instead of October numbering", async () => {
  const source = adapter("egov-tax-arrears");
  const { http } = currentTaxFixture((version, query) => {
    assert.equal(version, "v1");
    assert.deepEqual(query, { size: 2, query: { match: { "7": positiveBin } } });
    return [oldTaxRow];
  }, { probes: { v1: [oldTaxRow], v23: [], v24: [], v25: [] } });
  const discovery = await source.discover({ target: positiveTarget, limit: 2 }, { http, credentials: { apiKey: key } });
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.metadata.selectedVersion, "v1");
  assert.equal(normalized.metadata.sourceAsOf, "2026-04-01");
  assert.equal(normalized.metadata.latestPublishedAsOf, "2026-10-01");
  assert.equal(normalized.metadata.staleSnapshot, true);
  const reported = normalized.metadata.sourceReported;
  assert.ok(reported && typeof reported === "object" && "12" in reported);
  assert.equal(reported["12"], "-223708.23");
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE DIRECTOR/);
  assert.equal(normalized.metadata.currentStatusInference, "none");
});

test("populated numeric schema drift is an error, not an older-version lookup or a successful empty result", async () => {
  const source = adapter("egov-tax-arrears");
  for (const labels of [{ ...taxCurrentLabels, "2": "ИИН руководителя" }, { ...taxCurrentLabels, "15": "ФИО руководителя" }]) {
    const { http, calls } = currentTaxFixture(() => { throw new Error("Target queries must not run after unrecognized column semantics"); }, {
      metadata: { v25: metadata(taxDataset, labels), v1: taxOld }, probes: { v25: [taxRow], v1: [oldTaxRow] },
    });
    const result = await source.discover({ target: positiveTarget, limit: 2 }, { http, credentials: { apiKey: key } });
    assert.equal(result.access.status, "error");
    assert.equal(result.records.length, 0);
    assert.match(result.access.message, /column semantics/);
    assert.deepEqual(calls.filter((call) => call.version).map((call) => call.version), ["v25", "v25"]);
  }
});

test("exact corporate queries reject unrelated returned companies and never accept IIN targets", async () => {
  const source = adapter("egov-tax-arrears");
  const { http, calls } = currentTaxFixture(() => [{ ...taxRow, "2": mercuryBin }]);
  const mismatched = await source.discover({ target: positiveTarget }, { http, credentials: { apiKey: key } });
  assert.equal(mismatched.access.status, "error");
  assert.equal(mismatched.records.length, 0);
  assert.match(mismatched.access.message, /BIN differs/);
  const before = calls.length;
  const personal = await source.discover({ externalIds: { bin: "750326350639" } }, { http, credentials: { apiKey: key } });
  assert.equal(personal.access.status, "needs_configuration");
  assert.equal(calls.length, before);
});

test("credential redaction covers transport URLs, raw bytes, headers, metadata and JSON-escaped or encoded echoes", async () => {
  const source = adapter("egov-tax-arrears");
  const secret = 'sensitive +/%"\\Ω';
  const encoded = encodeURIComponent(secret);
  const formEncoded = new URLSearchParams({ apiKey: secret }).toString().slice(7);
  const { http } = currentTaxFixture(() => [{ ...taxRow, echoedKey: secret, echoedEncoded: encoded, echoedForm: formEncoded }], {
    secret,
    decorate(result) {
      return { ...result, access: { ...result.access, message: `OK ${secret}`, action: `https://data.egov.kz/?apiKey=${encoded}` }, document: result.document ? { ...result.document, filename: `response-${secret}.json`, headers: { etag: secret, "content-disposition": encoded, "set-cookie": `private=${secret}` } } : undefined };
    },
  });
  const discovery = await source.discover({ target: positiveTarget, limit: 2 }, { http, credentials: { apiKey: secret } });
  assert.equal(discovery.access.status, "available");
  const record = discovery.records[0]!;
  const normalized = await source.normalize(await source.fetch(record));
  for (const text of [JSON.stringify(discovery), new TextDecoder().decode(record.document!.body), JSON.stringify(record.document!.headers), JSON.stringify(normalized)]) {
    for (const variant of [secret, encoded, formEncoded, JSON.stringify(secret).slice(1, -1)]) assert.equal(text.includes(variant), false, "Credential variant escaped into a retained result");
  }
  assert.equal(new URL(record.url).searchParams.has("apiKey"), false);
  assert.equal(new URL(record.document!.requestedUrl).searchParams.has("apiKey"), false);
  assert.equal(record.document!.headers["set-cookie"], undefined);
  assert.match(new TextDecoder().decode(record.document!.body), /REDACTED/);
});

test("auth failures, thrown URL errors and JSON error bodies cannot become empty datasets or leak keys", async () => {
  const source = adapter("egov-tax-arrears");
  const failures: HttpClient[] = [
    { async request() { return { access: { status: "forbidden", httpStatus: 403, checkedAt, message: `Invalid apiKey=${key}`, action: `https://data.egov.kz/?apiKey=${key}` } }; } },
    { async request() { throw new Error(`Request failed https://data.egov.kz/?apiKey=${encodeURIComponent(key)}`); } },
  ];
  for (const http of failures) {
    const result = await source.discover({ target: positiveTarget }, { http, credentials: { apiKey: key } });
    assert.ok(result.access.status === "forbidden" || result.access.status === "error");
    assert.equal(result.records.length, 0);
    assert.equal(JSON.stringify(result).includes(key), false);
    if (result.access.httpStatus === 403) assert.equal(result.access.action, "https://data.egov.kz/profile/apikeylist");
  }
  const { http } = currentTaxFixture(() => [], { probes: { v25: [{ error: "API key invalid" }] } });
  const invalid = await source.discover({ target: positiveTarget }, { http, credentials: { apiKey: key } });
  assert.equal(invalid.access.status, "error");
  const actualError: HttpClient = { async request(url, options) {
    if (new URL(url).pathname.startsWith("/api/")) return response(url, { error: `invalid ${key}`, status: 403 });
    return http.request(url, options);
  } };
  const result = await source.discover({ target: positiveTarget }, { http: actualError, credentials: { apiKey: key } });
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /bounded array/);
  assert.equal(JSON.stringify(result).includes(key), false);
});

const originalBankruptcyLabels = { column_three: "БИН (ИИН)", column_two: "Наименование банкрота", column_eleven: "Дата решения суда о признании должника банкротом ", column_twelve: "Дата вступления в законную силу решения суда о признании должника банкротом " };
const currentBankruptcyLabels = { "2": "РНН/БИН", "3": " БИН/БСН", "4": "Наименование банкрота", "8": "Дата решения суда о признании должника банкротом/ Борышкерді банкрот деп жариялау туралы сот шешімінің күні", "9": "Дата вступления в законную силу решения суда о признании должника банкротом/ Борышкерді банкрот деп танылған сот шешімінің заңды күшіне енген күні" };

test("bankruptcy latest v152 uses its actual queried identifier and distinct court decision/effective dates", async () => {
  const source = adapter("egov-bankruptcies");
  const bin = "010640002069";
  const row = { id: "12", "2": bin, "3": "600700123456", "4": 'ТОО "Ашубасар Ltd"', "8": "28.09.2020", "9": "06.01.2021", "12": "PRIVATE DIRECTOR", "14": "PRIVATE FOUNDER" };
  const { http, calls } = fixture({ dataset: bankruptcyDataset, versions: ["v1", "v151", "v152"], metadata: { v152: metadata(bankruptcyDataset, currentBankruptcyLabels, "Список по состоянию на 30 июня 2026 года", "2026-08-07T11:32:45.557Z") }, probes: { v152: [row] }, target(version, query) {
    assert.equal(version, "v152");
    assert.deepEqual(query, { size: 2, query: { match: { "2": bin } } });
    return [row];
  } });
  const discovery = await source.discover({ externalIds: { bin }, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(discovery.access.status, "available");
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.metadata.sourceAsOf, "2026-06-30");
  assert.equal(normalized.metadata.selectedVersion, "v152");
  assert.equal(normalized.metadata.staleSnapshot, false);
  assert.ok(normalized.dates.some((date) => date.kind === "bankruptcy_court_decision_at" && date.value === "2020-09-28"));
  assert.ok(normalized.dates.some((date) => date.kind === "bankruptcy_decision_effective_at" && date.value === "2021-01-06"));
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE DIRECTOR|PRIVATE FOUNDER|600700123456/);
  assert.equal(calls.some((call) => call.version === "v1"), false);
});

test("bankruptcy v1 retains its true 2018 asOf rather than borrowing current-card 2026 metadata", async () => {
  const source = adapter("egov-bankruptcies");
  const row = { id: "2", column_three: "040140013389", column_two: 'ТОО "Зерендинское МТС"', column_eleven: "05.10.2012", column_twelve: "07.02.2013", column_six: "PRIVATE DIRECTOR", column_seven: "750326350639" };
  const { http } = fixture({ dataset: bankruptcyDataset, versions: ["v1", "v152"], metadata: { v152: metadata(bankruptcyDataset, currentBankruptcyLabels, "Список по состоянию на 30 июня 2026 года", "2026-08-07T11:32:45.557Z"), v1: metadata(bankruptcyDataset, originalBankruptcyLabels, "Список по состоянию на 1 апреля 2018 года", "2018-09-21T13:24:26.048Z") }, probes: { v152: [], v1: [row] }, target: () => [row] });
  const discovery = await source.discover({ externalIds: { bin: "040140013389" }, limit: 2 }, { http, credentials: { apiKey: key } });
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.metadata.selectedVersion, "v1");
  assert.equal(normalized.metadata.sourceAsOf, "2018-04-01");
  assert.equal(normalized.metadata.latestPublishedAsOf, "2026-06-30");
  assert.equal(normalized.metadata.staleSnapshot, true);
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE DIRECTOR|750326350639/);
});

test("liquidation records preserve source calendar dates and do not turn modifiedDate into asOf", async () => {
  const source = adapter("egov-liquidations");
  const dataset = "mu_9181";
  const row = { id: "91", bin: "020440001091", nameru: 'ТОО "ЛИД Мастер"', datereg: "Tue Apr 02 00:00:00 ALMST 2002", dataliq: "Fri Feb 24 00:00:00 ALMT 2023", regorgan: "Отдел регистрации", director: "PRIVATE DIRECTOR", addressru: "PRIVATE ADDRESS", phone: "+77001234567" };
  const { http } = fixture({ dataset, versions: ["v1", "v2"], metadata: { v2: metadata(dataset, { bin: "БИН", nameru: "Полное наименование", datereg: "Дата регистрации", dataliq: "Дата исключения из регистра", regorgan: "Наименование органа регистрации" }, "За последние 5 лет", "2025-07-09T03:21:04.087Z") }, probes: { v2: [{ bin: null, nameru: "Представительство без БИН", dataliq: "24.02.2023" }] }, target: () => [row] });
  const discovery = await source.discover({ externalIds: { bin: row.bin }, limit: 2 }, { http, credentials: { apiKey: key } });
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.metadata.sourceAsOf, null);
  assert.equal(normalized.metadata.sourceModifiedAt, "2025-07-09T03:21:04.087Z");
  assert.ok(normalized.dates.some((date) => date.kind === "company_registered_at" && date.value === "2002-04-02"));
  assert.ok(normalized.dates.some((date) => date.kind === "company_removed_from_register_at" && date.value === "2023-02-24"));
  assert.equal(normalized.dates.some((date) => date.kind === "source_as_of"), false);
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE DIRECTOR|PRIVATE ADDRESS|77001234567/);
});

test("a populated liquidation index that omits its declared BIN column is unsupported, not an empty corporate result", async () => {
  const source = adapter("egov-liquidations");
  const dataset = "mu_9181";
  const { http, calls } = fixture({ dataset, versions: ["v1", "v2"], metadata: { v2: metadata(dataset, { bin: "БИН", nameru: "Полное наименование", datereg: "Дата регистрации", dataliq: "Дата исключения из регистра", regorgan: "Наименование органа регистрации" }, "За последние 5 лет", "2025-07-09T03:21:04.087Z") },
    probes: { v2: [{ nameru: 'ТОО "ЛИД Мастер"', dataliq: "24.02.2023", id: "91" }] },
    target() { throw new Error("A source that omits the query identifier cannot establish a true empty target"); } });
  const result = await source.discover({ externalIds: { bin: "020440001091" }, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(result.access.status, "unsupported");
  assert.equal(result.records.length, 0);
  assert.match(result.access.message, /selectedVersion=v2.*missingSourceQueryColumn=bin.*targetQuery=not_executed/);
  assert.equal(result.access.action, "https://data.egov.kz/meta/mu_9181/v2");
  assert.equal(calls.some((call) => call.kind === "target" || call.version === "v1"), false);
});

const licenseLabels = { bin: "БИН", naimenovanie_aktualnyye: "Наименовани заявителя (актуальные данные)", id_licenzii: "Номер", vid_deyatelnosti: "Вид деятельности", podvidy_naimenovanie: "Подвиды (наименование)", data_vydachi: "Дата выдачи ", osobyye_usloviya: "Особые условия ", oblast: "Область" };
const licenseRow = { id: "200", bin: "090140006355", naimenovanie_aktualnyye: 'ТОО "EPC Project Management"', id_licenzii: "ГСЛ № 03433", vid_deyatelnosti: "Строительно-монтажные работы", podvidy_naimenovanie: "Монтаж инженерных сетей", data_vydachi: "27.04.2012", osobyye_usloviya: "I категория", oblast: "Алматы", iin: "750326350639", adres: "PRIVATE ADDRESS", status: "Действующая" };

test("license facts remain historical and missing latest-version targets do not resurrect earlier licenses", async () => {
  const source = adapter("egov-license-history");
  const { http, calls } = fixture({ dataset: licenseDataset, versions: ["v1", "v2"], metadata: { v2: metadata(licenseDataset, licenseLabels, "Содержит перечень лицензиатов", "2019-11-29T05:35:48.330Z") }, probes: { v2: [licenseRow] }, target(_version, query) {
    const bin = queriedBin(query, "bin");
    return bin === licenseRow.bin ? [licenseRow] : [];
  } });
  const absent = await source.discover({ externalIds: { bin: mercuryBin }, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(absent.access.status, "no_coverage");
  assert.match(absent.access.message, /selectedVersion=v2.*targetResult=empty.*absenceInference=none/);
  const positive = await source.discover({ externalIds: { bin: licenseRow.bin }, limit: 2 }, { http, credentials: { apiKey: key } });
  const normalized = await source.normalize(await source.fetch(positive.records[0]!));
  assert.equal(normalized.metadata.historicalOnly, true);
  assert.equal(normalized.metadata.currentStatusInference, "none");
  assert.equal(normalized.metadata.sourceAsOf, null);
  assert.ok(normalized.dates.some((date) => date.kind === "license_issued_at" && date.value === "2012-04-27"));
  assert.doesNotMatch(JSON.stringify(normalized), /750326350639|PRIVATE ADDRESS|Действующая|"statusCategory"/);
  assert.equal(calls.some((call) => call.version === "v1"), false);
});

test("KHC history requires a source-confirmed project, not the same developer or a raw name-only candidate", async () => {
  const source = adapter("egov-khc-history");
  const dataset = "kurylys_salushylardyn_sany25";
  const row = { id: "77", zasrus: 'ТОО "Mercury Construction"', ukrus: 'ТОО "Project Company"', project: "ЖК PARK LINE, г. Усть-Каменогорск, Есенберлина 56, очередь 1", zaskaz: "Құрылыс салушы", joba: "PARK LINE, Өскемен", ukkaz: "Уәкілетті компания" };
  const other = { ...row, id: "78", project: "ЖК OTHER, г. Алматы, Достык 9", joba: "OTHER" };
  const { http, calls } = fixture({ dataset, versions: ["v1"], metadata: { v1: metadata(dataset, { zasrus: "zasrus", ukrus: "ukrus", project: "project", zaskaz: "zaskaz", joba: "joba", ukkaz: "ukkaz" }, "Выданные гарантии", "2024-06-12T07:40:48.922Z") }, probes: { v1: [row] }, target: () => [other, row] });
  const companyOnly = await source.discover({ target: { companies: park.companies } }, { http, credentials: { apiKey: key } });
  assert.equal(companyOnly.access.status, "needs_configuration");
  assert.equal(calls.length, 0);
  const discovery = await source.discover({ target: park, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  assert.equal(discovery.records[0]!.externalId, "77");
  const targetCall = calls.find((call) => call.kind === "target")!;
  assert.match(JSON.stringify(targetCall.source), /match_phrase.*PARK LINE/);
  assert.doesNotMatch(JSON.stringify(targetCall.source), /Mercury Construction/);
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.identity?.subject?.type, "project");
  assert.equal(normalized.identity?.subject?.id, "park");
  assert.equal(normalized.metadata.historicalOnly, true);
  assert.equal(normalized.metadata.sourceAsOf, null);
  assert.equal(normalized.dates.some((date) => /issued|guarantee|source_as_of/.test(date.kind)), false);
  assert.deepEqual(normalized.participants.map((participant) => participant.role), ["developer", "authorized_company"]);
});

test("an all-empty source has no target query and version scanning is bounded to the latest 32 published versions", async () => {
  const source = adapter("egov-tax-arrears");
  const versions = Array.from({ length: 35 }, (_unused, index) => `v${index + 1}`);
  const { http, calls } = fixture({ dataset: taxDataset, versions, metadata: Object.fromEntries(versions.map((version) => [version, taxCurrent])), probes: {}, target() { throw new Error("No globally available source version permits a target query"); } });
  const result = await source.discover({ target: positiveTarget, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(result.access.status, "no_coverage");
  assert.equal(result.records.length, 0);
  assert.match(result.access.message, /selectedVersion=none.*latestPublishedVersion=v35.*targetQuery=not_executed/);
  const probes = calls.filter((call) => call.kind === "probe");
  assert.equal(probes.length, 32);
  assert.equal(probes[0]!.version, "v35");
  assert.equal(probes.at(-1)!.version, "v4");
  assert.ok(probes.every((call) => call.size === 1));
});

test("the published v10 license layout is normalized directly without borrowing an old license or metadata date", async () => {
  const source = adapter("egov-license-history");
  const bin = "081240008168";
  const labels = { naimenovanie_11: "ИИН/БИН", naimenovanie_10: "наименование организации", naimenovanie_4: "номер", naimenovanie_7: "вид деятельности", naimenovanie_5: "дата выдачи ", naimenovanie_8: "особые условия", naimenovanie_1: "область" };
  const row = { id: "503", naimenovanie_11: bin, naimenovanie_10: 'ТОО "AIBAS COMPANY"', naimenovanie_4: "ГСЛ № 000503", naimenovanie_7: "Строительно-монтажные работы", naimenovanie_5: "04.02.2014", naimenovanie_8: "II категория", naimenovanie_1: "Алматы", naimenovanie_9: "Действующая", naimenovanie_13: "PRIVATE ADDRESS" };
  const { http, calls } = fixture({ dataset: licenseDataset, versions: ["v1", "v2", "v10"], metadata: { v10: metadata(licenseDataset, labels, "Содержит перечень лицензиатов", "2025-01-24T10:37:48.632Z") }, probes: { v10: [row] },
    target(version, query) {
      assert.equal(version, "v10");
      assert.deepEqual(query, { size: 2, query: { match: { naimenovanie_11: bin } } });
      return [row];
    } });
  const discovery = await source.discover({ externalIds: { bin }, limit: 2 }, { http, credentials: { apiKey: key } });
  assert.equal(discovery.access.status, "available");
  const normalized = await source.normalize(await source.fetch(discovery.records[0]!));
  assert.equal(normalized.metadata.selectedVersion, "v10");
  assert.equal(normalized.metadata.sourceAsOf, null);
  assert.equal(normalized.metadata.sourceModifiedAt, "2025-01-24T10:37:48.632Z");
  assert.equal(normalized.metadata.historicalOnly, true);
  assert.ok(normalized.dates.some((date) => date.kind === "license_issued_at" && date.value === "2014-02-04"));
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE ADDRESS|Действующая/);
  assert.equal(calls.some((call) => call.version === "v1" || call.version === "v2"), false);
});
