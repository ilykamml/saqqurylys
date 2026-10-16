import test from "node:test";
import assert from "node:assert/strict";
import { ashyqMioAdapter, qazreestrAdapter, equrylysAdapter, elicenseAdapter, dataEgovAdapter } from "./adapters/permits.js";
import { HomeportalAdapter } from "./adapters/homeportal.js";
import { createSources } from "../../domain/src/sources.js";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { discoveryDefaults } from "../../../apps/collector/src/targets.js";
import type { FetchedDocument, HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";

const bytes = new TextEncoder();
const checkedAt = "2026-10-15T00:00:00Z";
const park: SourceTarget = { projectId: "project-park", projectName: "PARK LINE", city: "Оскемен", address: "пр. И. Есенберлина56",
  bins: ["220740026935", "190740008285"], companies: [{ id: "company-mercury", names: ["Mercury Construction"], bins: ["220740026935"] },
    { id: "company-elit", names: ["Elit Stroy group"], bins: ["190740008285"] }] };

function response(url: string, value: unknown, contentType = "application/json"): HttpResult {
  const document: FetchedDocument = { url, requestedUrl: url, body: bytes.encode(typeof value === "string" ? value : JSON.stringify(value)), contentType,
    fetchedAt: checkedAt, status: 200, headers: {} };
  return { access: { status: "available", message: "OK", checkedAt }, document };
}

// Exact records from the official Kazreestr open-data snapshot loaded 2026-06-15.
const mioCsv = `id,object_name,builder_name,auth_org_name,address_name,date_start,date_end,number,time_modif,sdu_load_date\r\n4828,"ЖК ""Жаным"", Блок А","ТОО ""Biryuza Development""","Товарищество с ограниченной ответственностью ""УК Шанырак Строй""","Усть-Каменогорск, проспект Илияса Есенберлина, 92",2024-06-19,2025-06-19,ДПГ-23-16-068/155,,2026-06-15 17:35:09\r\n4989,"Золотой квадрат, Пятно 1","Товарищество с ограниченной ответственностью ""НАУАН Корп""",Товарищество с ограниченной ответственностью «SA-Инжиниринг»,"Восточно-Казахстанская область, г.Усть-Каменогорск, улица Кайсенова, участок 55/1",2025-06-01,2026-07-31,ДПГ-25-16-078/194,,2026-06-15 17:35:09\r\n`;
function mioHttp(csv = mioCsv): HttpClient {
  return { async request(url) {
    if (url.includes("/api/v0/registry/records/")) return response(url, { aspects: { "dataset-distributions": { distributions: [{ aspects: { "dcat-distribution-strings": {
      downloadURL: `https://magda-minio-web.data.gov.kz/magda-datasets/miir_kazreestr_du_objects/${encodeURIComponent("Объекты с долевым участием в жилищном строительстве.csv")}`,
      license: "Creative Commons Attribution 3.0 New Zealand",
    } } }] } } });
    assert.equal(new URL(url).host, "magda-minio-web.data.gov.kz");
    assert.match(new URL(url).pathname, /^\/magda-datasets\/miir_kazreestr_du_objects\//);
    return response(url, csv, "text/csv");
  } };
}

test("MIO CSV returns exact scoped institutional facts, source dates and per-field evidence", async () => {
  const target: SourceTarget = { projectId: "project-gold", projectName: "Золотой квадрат", city: "Оскемен", address: "Кайсенова 55/1" };
  const discovery = await ashyqMioAdapter.discover({ target, limit: 2 }, { http: mioHttp() });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  assert.equal(discovery.records[0]!.externalId, "4989");
  const normalized = await ashyqMioAdapter.normalize(await ashyqMioAdapter.fetch(discovery.records[0]!));
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "project-gold" });
  assert.equal(normalized.project?.address, "Восточно-Казахстанская область, г.Усть-Каменогорск, улица Кайсенова, участок 55/1");
  assert.equal(normalized.dates.find((date) => date.kind === "planned_completion")?.value, "2026-07-31");
  assert.deepEqual(normalized.dates.find((date) => date.kind === "dataset_loaded_at")?.precision, "day");
  assert.equal(normalized.dates.find((date) => date.kind === "dataset_loaded_at")?.timeZone, null);
  assert.equal(normalized.participants.every((participant) => participant.bin === null), true);
  assert.ok(normalized.provenance.some((field) => field.locator === "csv:record:3:field:number" && field.quote === "ДПГ-25-16-078/194"));
  assert.deepEqual(normalized.metadata.attachments, []);
});

test("MIO preserves quoted commas and never equates an older absent row with no permit", async () => {
  const jan = await ashyqMioAdapter.discover({ externalIds: { mioObjectId: 4828 }, limit: 1 }, { http: mioHttp() });
  const normalized = await ashyqMioAdapter.normalize(await ashyqMioAdapter.fetch(jan.records[0]!));
  assert.equal(normalized.project?.name, 'ЖК "Жаным", Блок А');
  const absent = await ashyqMioAdapter.discover({ target: park, limit: 2 }, { http: mioHttp() });
  assert.equal(absent.access.status, "no_coverage");
  assert.equal(absent.records.length, 0);
});

test("MIO rejects malformed/changed source layout rather than yielding empty success", async () => {
  const result = await ashyqMioAdapter.discover({ query: "Жаным" }, { http: mioHttp('id,object_name\n1,"unterminated') });
  assert.equal(result.access.status, "error");
  assert.equal(result.records.length, 0);
});

test("Qazreestr exposes its actual separately published dataset, not its registration shell", async () => {
  const discovery = await qazreestrAdapter.discover({ externalIds: { permitNumber: "ДПГ-25-16-078/194" } }, { http: mioHttp() });
  const normalized = await qazreestrAdapter.normalize(await qazreestrAdapter.fetch(discovery.records[0]!));
  assert.equal(normalized.sourceId, "qazreestr");
  assert.equal(normalized.metadata.publicProjectionOf, "https://qazreestr.kz/");
  assert.match(String(normalized.metadata.metadataUrl), /ashyq\.data\.gov\.kz\/api\/v0\/registry/);
  assert.ok(discovery.coverage.limitations.some((limitation) => limitation.includes("SSO/ЭЦП")));
  assert.ok(normalized.text.includes("ДПГ-25-16-078/194"));
});

test("eQurylys proves the exact company registry entry, not a project contractor role", async () => {
  const http: HttpClient = { async request(url) {
    const row = { bin: "220740026935", name: "Товарищество с ограниченной ответственностью «Меркурий Констракшн» ", address: null };
    return response(url, new URL(url).searchParams.has("searchStr") ? { page: 0, pageSize: 20, total: 1, data: [row] } : row);
  } };
  const discovery = await equrylysAdapter.discover({ externalIds: { bin: "220740026935" }, target: park }, { http });
  const normalized = await equrylysAdapter.normalize(await equrylysAdapter.fetch(discovery.records[0]!));
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "company-mercury" });
  assert.equal(normalized.project, undefined);
  assert.equal(normalized.participants[0]!.role, "registered_organization");
  assert.doesNotMatch(normalized.text, /генеральн|подрядчик|engineer|iin/);
  assert.ok(normalized.provenance.some((field) => field.locator === "json:$.bin" && field.quote === "220740026935"));
});

test("eQurylys refuses an exact-BIN mismatch", async () => {
  const result = await equrylysAdapter.discover({ externalIds: { bin: "220740026935" } }, { http: { async request(url) {
    return response(url, new URL(url).searchParams.has("searchStr") ? { page: 0, pageSize: 20, total: 1, data: [{ bin: "220740026935", name: "Expected organization" }] } : { bin: "190740008285", name: "Other organization" });
  } } });
  assert.equal(result.access.status, "error");
  assert.equal(result.records.length, 0);
});

test("eQurylys empty native search does not invent an organization from a placeholder detail endpoint", async () => {
  const bin = "000940006645";
  const result = await equrylysAdapter.discover({ externalIds: { bin } }, { http: { async request(url) {
    return response(url, new URL(url).searchParams.has("searchStr") ? { page: 0, pageSize: 20, total: 0, data: [] } : { bin, name: bin, address: null });
  } } });
  assert.equal(result.access.status, "no_coverage");
  assert.deepEqual(result.records, []);
});

test("eQurylys malformed or incomplete index responses cannot become successful empty registries", async () => {
  for (const listing of [{ total: 25, data: [{ bin: "190740008285", name: "Neighbor" }] }, { total: 0, data: {} }]) {
    const result = await equrylysAdapter.discover({ externalIds: { bin: "220740026935" } }, { http: { async request(url) { return response(url, listing); } } });
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.records, []);
  }
});

test("data.egov reports the real key prerequisite instead of issuing an empty unauthenticated query", async () => {
  const result = await dataEgovAdapter.discover({ target: park });
  assert.equal(result.access.status, "needs_authentication");
  assert.match(result.access.action!, /https:\/\/data\.egov\.kz\/profile\/apikeylist/);
});

test("configured data.egov exact-BIN API lookup redacts query credentials and excludes personal fields", async () => {
  const key = "test-private-api-key";
  const http: HttpClient = { async request(url) {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/api/v4/gbd_ul/v1");
    assert.equal(parsed.searchParams.get("apiKey"), key);
    assert.deepEqual(JSON.parse(parsed.searchParams.get("source")!), { size: 5, query: { match: { bin: "220740026935" } } });
    return response(url, [{ bin: "220740026935", nameru: "ТОО Меркурий Констракшн", namekz: "Меркурий Констракшн ЖШС", datereg: "20.07.2022", okedru: "Строительство жилых зданий", statusru: "Зарегистрирован", id: 42,
      director: "Личные данные руководителя", echoedApiKey: key }]);
  } };
  const discovery = await dataEgovAdapter.discover({ externalIds: { bin: "220740026935" }, target: park }, { http, credentials: { apiKey: key } });
  assert.equal(discovery.access.status, "available");
  assert.doesNotMatch(JSON.stringify(discovery), new RegExp(key));
  assert.doesNotMatch(new TextDecoder().decode(discovery.records[0]!.document!.body), new RegExp(key));
  const normalized = await dataEgovAdapter.normalize(await dataEgovAdapter.fetch(discovery.records[0]!));
  assert.equal(normalized.identity?.subject?.id, "company-mercury");
  assert.equal(normalized.dates[0]!.value, "2022-07-20");
  assert.doesNotMatch(JSON.stringify(normalized), /Личные данные|director|test-private-api-key/);
  assert.ok(normalized.provenance.some((field) => field.locator.endsWith(".statusru") && field.quote === "Зарегистрирован"));
});

test("data.egov collapses identical institutional duplicates without losing source-row evidence or exposing private differences", async () => {
  const bin = "220740026935";
  const row = { bin, id: "42", nameru: "ТОО Меркурий Констракшн", datereg: "20.07.2022", statusru: "Зарегистрирован" };
  const collect = async (rows: unknown[]) => {
    const discovery = await dataEgovAdapter.discover({ externalIds: { bin }, target: park }, {
      credentials: { apiKey: "private-fixture" }, http: { async request(url) { return response(url, rows); } },
    });
    assert.equal(discovery.access.status, "available");
    assert.equal(discovery.records.length, 1);
    assert.equal(discovery.records[0]!.externalId, bin);
    return dataEgovAdapter.normalize(await dataEgovAdapter.fetch(discovery.records[0]!));
  };
  const original = await collect([row]);
  const duplicate = await collect([row, row, { ...row, director: "PRIVATE DIRECTOR" }]);
  const variants = duplicate.metadata.sourceReportedRows as { sourceRowIndices: number[] }[];
  assert.equal(variants.length, 1);
  assert.deepEqual(variants[0]!.sourceRowIndices, [0, 1, 2]);
  assert.deepEqual(duplicate.metadata.conflictingFields, []);
  assert.deepEqual(duplicate.warnings, []);
  assert.equal(duplicate.participants.length, 1);
  assert.equal(duplicate.participants[0]!.bin, bin);
  assert.deepEqual(duplicate.identity?.subject, { type: "company", id: "company-mercury" });
  assert.deepEqual(duplicate.provenance.filter(field => field.locator.endsWith(".bin")).map(field => field.locator), ["json:$[0].bin", "json:$[1].bin", "json:$[2].bin"]);
  assert.equal(duplicate.normalizedHash, original.normalizedHash);
  assert.equal(duplicate.significantHash, original.significantHash);
  assert.notEqual(duplicate.rawHash, original.rawHash);
  assert.doesNotMatch(JSON.stringify(duplicate), /PRIVATE DIRECTOR|director|private-fixture/);
});

test("data.egov preserves the live same-ID Taxion variants and does not select an arbitrary current OKED", async () => {
  const bin = "101040015239";
  const common = { bin, id: "15747282", nameru: 'Товарищество с ограниченной ответственностью "Taxion"',
    namekz: '"Taxion" жауапкершілігі шектеулі серіктестік', statusru: "Зарегистрирован", statuskz: "Тіркелді" };
  // Sanitized institutional fields from the actual gbd_ul/v1 response; both rows publish the same ID.
  const rows = [
    { ...common, datereg: "2010-10-25", okedru: "УСЛУГИ ПО РАЗМЕЩЕНИЮ И ПЕРЕРАБОТКЕ ДАННЫХ И ДРУГИЕ УСЛУГИ",
      okedkz: "ДЕРЕКТЕРДІ ҚАЙТА ӨҢДЕУ ЖӘНЕ ОРНАЛАСТЫРУ ҚЫЗМЕТТЕРІ ЖӘНЕ БАСҚА ҚЫЗМЕТТЕР" },
    { ...common, datereg: "2010-10-25+05:00", okedru: "ДЕЯТЕЛЬНОСТЬ В ОБЛАСТИ АРХИТЕКТУРЫ, ЗА ИСКЛЮЧЕНИЕМ ОБЪЕКТОВ АТОМНОЙ ПРОМЫШЛЕННОСТИ И АТОМНОЙ ЭНЕРГЕТИКИ  ",
      okedkz: "АТОМ ӨНЕРКӘСІБІ ЖӘНЕ АТОМ ЭНЕРГЕТИКАСЫ ОБЪЕКТІЛЕРІН ҚОСПАҒАНДА, СӘУЛЕТ САЛАСЫНДАҒЫ ҚЫЗМЕТ" },
  ];
  const collect = async (values: unknown[]) => {
    const discovery = await dataEgovAdapter.discover({ externalIds: { bin },
      target: { projectId: "project-satti", projectName: "Satti City", bins: [bin], companies: [{ id: "company-taxion", names: ["Taxion"], bins: [bin] }] } },
    { credentials: { apiKey: "private-fixture" }, http: { async request(url) { return response(url, values); } } });
    assert.equal(discovery.access.status, "available");
    assert.match(discovery.access.message, /актуальная строка не определена/);
    assert.equal(discovery.records.length, 1);
    return dataEgovAdapter.normalize(await dataEgovAdapter.fetch(discovery.records[0]!));
  };
  const normalized = await collect(rows);
  assert.equal(normalized.externalId, bin);
  assert.equal(normalized.title, common.nameru);
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "company-taxion" });
  assert.equal(normalized.project, undefined);
  assert.deepEqual(normalized.participants.map(participant => ({ name: participant.name, bin: participant.bin, role: participant.role })),
    [{ name: common.nameru, bin, role: "legal_entity" }]);
  assert.deepEqual(normalized.metadata.conflictingFields, ["datereg", "okedru", "okedkz"]);
  const consensus = normalized.metadata.sourceReported as Record<string, unknown>;
  assert.equal(consensus.id, common.id);
  assert.equal(consensus.statusru, common.statusru);
  assert.equal(consensus.okedru, undefined);
  assert.equal(consensus.datereg, undefined);
  assert.equal((normalized.metadata.sourceReportedRows as unknown[]).length, 2);
  assert.equal(normalized.metadata.currentStatusInference, "none");
  assert.deepEqual(normalized.warnings, ["conflicting_source_rows"]);
  for (const [index, row] of rows.entries()) {
    assert.ok(normalized.provenance.some(field => field.locator === `json:$[${index}].okedru` && field.quote === row.okedru.trim()));
    const date = normalized.dates.find(date => date.provenance.locator === `json:$[${index}].datereg`);
    assert.equal(date?.value, "2010-10-25");
    assert.equal(date?.precision, "day");
    assert.equal(date?.timeZone, index ? "+05:00" : null);
    assert.equal(date?.provenance.quote, row.datereg);
  }
  assert.equal(normalized.metadata.datasetId, "gbd_ul");
  assert.equal(normalized.metadata.datasetVersion, "v1");
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.doesNotMatch(JSON.stringify(normalized), /private-fixture/);
  const reordered = await collect([...rows].reverse());
  assert.equal(reordered.normalizedHash, normalized.normalizedHash);
  assert.equal(reordered.significantHash, normalized.significantHash);
});

test("data.egov keeps conflicting names, registration dates and statuses source-specific rather than choosing the first row", async () => {
  const bin = "220740026935";
  const rows = [
    { bin, id: "42", nameru: "ТОО Прежнее наименование", datereg: "20.07.2022", statusru: "Ликвидирован" },
    { bin, id: "42", nameru: "ТОО Измененное наименование", datereg: "21.07.2022", statusru: "Зарегистрирован" },
  ];
  const discovery = await dataEgovAdapter.discover({ externalIds: { bin }, target: park }, {
    credentials: { apiKey: "private-fixture" }, http: { async request(url) { return response(url, rows); } },
  });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 1);
  const normalized = await dataEgovAdapter.normalize(await dataEgovAdapter.fetch(discovery.records[0]!));
  assert.equal(normalized.title, `ГБД ЮЛ: БИН ${bin}`);
  const consensus = normalized.metadata.sourceReported as Record<string, unknown>;
  assert.equal(consensus.nameru, undefined);
  assert.equal(consensus.statusru, undefined);
  assert.equal(consensus.datereg, undefined);
  assert.deepEqual(normalized.metadata.conflictingFields, ["nameru", "datereg", "statusru"]);
  assert.deepEqual(normalized.participants.map(participant => participant.name).sort(), rows.map(row => row.nameru).sort());
  assert.ok(normalized.participants.every(participant => participant.bin === bin && participant.role === "legal_entity"));
  assert.deepEqual(normalized.dates.map(date => date.value).sort(), ["2022-07-20", "2022-07-21"]);
  assert.match(normalized.text, /Ликвидирован/);
  assert.match(normalized.text, /Зарегистрирован/);
  assert.deepEqual(normalized.warnings, ["conflicting_source_rows"]);
});

test("company-name discovery keeps distinct legal entities and does not attach them to a same-named project", async () => {
  const discovery = await dataEgovAdapter.discover({ query: "Mercury Construction", target: { projectId: "same-name-project", projectName: "Mercury Construction", city: "Оскемен" } },
    { credentials: { apiKey: "private-fixture" }, http: { async request(url) { return response(url, [
      { bin: "220740026935", nameru: 'ТОО "Mercury Construction"' },
      { bin: "190740008285", nameru: 'ТОО "Mercury Construction Group"' },
    ]); } } });
  assert.equal(discovery.access.status, "available");
  const normalized = await Promise.all(discovery.records.map(async record => dataEgovAdapter.normalize(await dataEgovAdapter.fetch(record))));
  assert.deepEqual(normalized.flatMap(record => record.participants.map(participant => participant.bin)), ["220740026935", "190740008285"]);
  assert.ok(normalized.every(record => record.identity?.status !== "matched"));
});

test("data.egov source error and forbidden access are never successful empty registries", async () => {
  const malformed = await dataEgovAdapter.discover({ externalIds: { bin: "220740026935" } }, { credentials: { apiKey: "private" }, http: { async request(url) { return response(url, { error: "invalid API key" }); } } });
  assert.equal(malformed.access.status, "error");
  const forbidden = await dataEgovAdapter.discover({ externalIds: { bin: "220740026935" } }, { credentials: { apiKey: "private" }, http: { async request() { return { access: { status: "forbidden", message: "HTTP 403 private", checkedAt, httpStatus: 403 } }; } } });
  assert.equal(forbidden.access.status, "forbidden");
  assert.doesNotMatch(forbidden.access.message, /private/);
  assert.match(forbidden.access.action!, /apikeylist/);
});

test("data.egov distinguishes genuinely empty exact lookup from missing or contradictory BIN fields", async () => {
  for (const rows of [[{ nameru: "Changed schema" }], [{ error: "publisher failure" }], [{ bin: "190740008285", nameru: "Different company" }],
    [{ bin: "220740026935", nameru: "Exact company" }, { bin: "190740008285", nameru: "Different company" }]]) {
    const result = await dataEgovAdapter.discover({ externalIds: { bin: "220740026935" } }, { credentials: { apiKey: "private-fixture" }, http: { async request(url) { return response(url, rows); } } });
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.records, []);
  }
  const empty = await dataEgovAdapter.discover({ externalIds: { bin: "220740026935" } }, { credentials: { apiKey: "private-fixture" }, http: { async request(url) { return response(url, []); } } });
  assert.equal(empty.access.status, "no_coverage");
  assert.deepEqual(empty.records, []);
});

test("company registry batches keep every BIN through collector defaults and normalize valid records around a provider failure", async () => {
  const bins = ["220740026935", "190740008285", "190640018576"];
  const target: SourceTarget = { companyId: "registry-group", bins, developerNames: ["Institutional group"],
    companies: [{ id: "registry-group", names: ["Institutional group"], bins }] };
  for (const adapter of [dataEgovAdapter, equrylysAdapter]) {
    const source = createSources().find(source => source.id === adapter.id)!;
    const http: HttpClient = { async request(url) {
      const parsed = new URL(url);
      const bin: string = adapter.id === "data-egov" ? JSON.parse(parsed.searchParams.get("source")!).query.match.bin : parsed.searchParams.get("searchStr") ?? parsed.pathname.split("/").at(-1)!;
      if (bin === bins[1]) return { access: { status: "error", message: "Fixture provider failure", httpStatus: 500, checkedAt } };
      const row = { bin, nameru: `Institutional company ${bin}`, name: `Institutional company ${bin}` };
      return response(url, adapter.id === "data-egov" ? [row] : parsed.searchParams.has("searchStr") ? { page: 0, pageSize: 20, total: 1, data: [row] } : row);
    } };
    const result = await adapter.discover(discoveryDefaults(source, { target }), { http, credentials: { apiKey: "private-fixture" } });
    assert.equal(result.access.status, "error");
    assert.equal(result.access.httpStatus, 500);
    assert.deepEqual(result.records.map(record => record.externalId), [bins[0], bins[2]]);
    for (const record of result.records) {
      const normalized = await adapter.normalize(await adapter.fetch(record, { http }));
      assert.equal(normalized.participants[0]!.bin, record.externalId);
      assert.match(normalized.text, new RegExp(`bin: ${record.externalId}`));
      assert.deepEqual(normalized.identity?.subject, { type: "company", id: "registry-group" });
      assert.ok(normalized.provenance.some(field => field.quote === record.externalId));
      assert.doesNotMatch(JSON.stringify(normalized), /private-fixture/);
    }
  }
});

test("company registry collector defaults preserve configured and explicitly requested BIN query priority", async () => {
  const bins = ["220740026935", "190740008285", "190640018576"];
  const target: SourceTarget = { companyId: "registry-group", bins,
    companies: [{ id: "registry-group", names: ["Institutional group"], bins }] };
  for (const adapter of [dataEgovAdapter, equrylysAdapter]) {
    const source = createSources().find(source => source.id === adapter.id)!;
    source.config.query = bins[1];
    for (const query of [undefined, bins[2]]) {
      const expected = query ?? bins[1]!;
      const http: HttpClient = { async request(url) {
        const parsed = new URL(url);
        const bin: string = adapter.id === "data-egov" ? JSON.parse(parsed.searchParams.get("source")!).query.match.bin : parsed.searchParams.get("searchStr") ?? parsed.pathname.split("/").at(-1)!;
        const row = { bin, nameru: `Institutional company ${bin}`, name: `Institutional company ${bin}` };
        return response(url, adapter.id === "data-egov" ? [row] : parsed.searchParams.has("searchStr") ? { page: 0, pageSize: 20, total: 1, data: [row] } : row);
      } };
      const result = await adapter.discover(discoveryDefaults(source, { target, query }), { http, credentials: { apiKey: "private-fixture" } });
      assert.equal(result.access.status, "available");
      assert.equal(result.records.length, 1);
      const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, { http }));
      assert.equal(normalized.participants[0]!.bin, expected);
      assert.match(normalized.text, new RegExp(`bin: ${expected}`));
      assert.deepEqual(normalized.identity?.subject, { type: "company", id: "registry-group" });
    }
  }
});

test("E-License checks the official search contract and preserves CAPTCHA even with configured cookie", async () => {
  const http: HttpClient = { async request(url, options) {
    assert.equal(url, "https://elicense.kz/LicensingContent/SimpleSearchLicense?lang=ru");
    assert.deepEqual(options?.authentication, { origin: "https://elicense.kz", headers: { cookie: "session=private" } });
    assert.equal(options?.method, undefined);
    return response(url, '<form><input name="Captcha"><input name="LBD_VCID_ExampleCaptcha"></form>', "text/html");
  } };
  const result = await elicenseAdapter.discover({ target: park }, { http, credentials: { cookie: "session=private" } });
  assert.equal(result.access.status, "needs_user_action");
  assert.equal(result.records.length, 0);
  assert.match(result.access.action!, /Account\/LogOn/);
  const homepage = await elicenseAdapter.discover({ url: "https://elicense.kz/" });
  assert.equal(homepage.access.status, "needs_configuration");
});

const homeportalDetails = { success: true, data: { basicData: { name: 'МЖК "PARK LINE"', authority: { id: 1, name: "Разрешение МИО" }, warranty_number: "KZ25PDD00004205", issue_date: "07.10.2026", start_date: "18.09.2026", commissioning_date: "18.11.2027",
  construction_progress: "0", address: "г. Усть-Каменогорск, пр. И. Есенберлина, д. 56", region: { id: 16 }, city: { id: 73 }, link_to_report: null },
  companyData: { developerData: { bin: "220740026935", name: 'ТОО "Mercury Construction"', email: "private@example.org", phone: "+7(700)111-22-33" }, authorizedData: { bin: "190740008285", name: 'TOO "Elit Stroy group"' } },
  locationData: { cadastral_number: "05-085-091-1463", latitude: "49.917561", longitude: "82.619097" }, objectData: { no_of_houses: "1", no_of_floors: "9" }, apartmentData: [{ spot_number: "Очередь поз.117", no_of_apartments: 112 }] } };

test("Homeportal normalizes actual permit, scope and institutional facts without republishing contact data", async () => {
  const http: HttpClient = { async request(url) { return response(url, url.includes("/reports/files") ? { success: 1, data: [] } : homeportalDetails); } };
  const adapter = new HomeportalAdapter("homeportal-detail");
  const discovery = await adapter.discover({ externalIds: { objectId: 1505 }, target: park }, { http });
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "project-park" }, JSON.stringify(normalized.identity));
  assert.match(normalized.text, /KZ25PDD00004205/);
  assert.match(normalized.text, /Разрешение МИО/);
  assert.match(normalized.text, /Очередь поз\.117/);
  assert.match(normalized.text, /no_of_floors: 9/);
  assert.equal(normalized.dates.find((date) => date.kind === "issued_at")?.value, "2026-10-07");
  assert.deepEqual(normalized.geometries[0]!.geometry.coordinates, [82.619097, 49.917561]);
  assert.doesNotMatch(JSON.stringify(normalized), /private@example|111-22-33/);
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.match(String(normalized.metadata.publicFactsBasis), /adilet\.zan\.kz/);
  assert.ok(normalized.provenance.some((field) => field.locator === "json:$.data.basicData.warranty_number" && field.quote === "KZ25PDD00004205"));
  assert.ok(normalized.provenance.some((field) => field.locator === "json:$.data.objectData.no_of_floors" && field.quote === "9"));
  const source = createSources().find((item) => item.id === adapter.id)!;
  const publication = prepareSourcePublication({ ...source, config: { ...source.config, publicDisplay: true } }, normalized);
  assert.equal(publication?.textOnly, true, "Enabling the public gallery must not publish the raw API response containing contacts");
  assert.match(publication!.text, /KZ25PDD00004205/);
  assert.doesNotMatch(publication!.text, /private@example|111-22-33/);
});

test("Homeportal returns real attachment records with parent target and exact source field provenance", async () => {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, options) {
    requests.push({ url, options });
    return response(url, url.includes("/reports/files") ? { success: 1, data: [{ report_year: 2026, files: [{ id: 77, file_name: "Отчет.pdf", file_url: "https://api.homeportal.kz/storage/reports/Отчет 77.pdf", order: 1 }] }] } : homeportalDetails);
  } };
  const adapter = new HomeportalAdapter("homeportal-detail");
  const discovery = await adapter.discover({ externalIds: { objectId: 1505 }, target: park }, { http });
  assert.equal(discovery.records.length, 2);
  const document = discovery.records.find((record) => record.kind === "document")!;
  assert.equal(document.externalId, "1505:report-file:77");
  assert.equal(document.data?.parentObjectId, "1505");
  assert.deepEqual(document.data?.target, park);
  assert.match(document.url, /%2077\.pdf$/);
  assert.deepEqual(document.data?.provenance, { sourceUrl: "https://api.homeportal.kz/api/v1/public/objects/1505/reports/files", locator: "json:$.data[0].files[0].file_url", quote: "https://api.homeportal.kz/storage/reports/Отчет 77.pdf" });
  assert.equal(requests.length, 2);
});

test("Homeportal applies verified name/BIN search before the record limit and preserves native pagination", async () => {
  const http: HttpClient = { async request(url, options) {
    const query = options?.json as { search: string; city_id: number; is_paginate: number };
    assert.equal(query.city_id, 73);
    assert.equal(query.is_paginate, 1);
    assert.ok(query.search === "PARK LINE" || query.search === "220740026935");
    const page = Number(new URL(url).searchParams.get("page"));
    const rows = query.search === "220740026935" ? [
      { id: 11, name: "Unrelated project", bin: "111111111111" },
      { id: 1505, name: 'МЖК "PARK LINE"', bin: "220740026935", authorizedBin: "190740008285" },
    ] : page === 1 ? [{ id: 11, name: "Other project" }, { id: 1505, name: 'МЖК "PARK LINE"' }] : [{ id: 1506, name: "PARK LINE, очередь 2" }];
    return response(url, { suceess: 1, data: { objects: { current_page: page, last_page: query.search === "220740026935" ? 1 : 2, data: rows } } });
  } };
  const adapter = new HomeportalAdapter("homeportal-search");
  const first = await adapter.discover({ externalIds: { cityId: 73 }, query: "ЖК «PARK LINE»", limit: 1 }, { http });
  assert.equal(first.records[0]!.externalId, "1505");
  assert.equal(first.nextCursor, "2:0");
  const second = await adapter.discover({ externalIds: { cityId: 73 }, query: "PARK LINE", cursor: first.nextCursor, limit: 1 }, { http });
  assert.equal(second.records[0]!.externalId, "1506");
  assert.equal(second.nextCursor, undefined);
  const bin = await adapter.discover({ externalIds: { cityId: 73 }, query: "220740026935", limit: 1 }, { http });
  assert.equal(bin.records[0]!.externalId, "1505");
  assert.equal(bin.records.length, 1);
});

test("MIO publisher TLS failure remains unavailable, and an HTML shell never becomes data", async () => {
  const fixture = mioHttp();
  const tls: HttpClient = { async request(url, options) {
    if (url.includes("/api/v0/registry/records/")) return fixture.request(url, options);
    return { access: { status: "error", message: "request_failed: self-signed certificate", checkedAt } };
  } };
  const blocked = await ashyqMioAdapter.discover({ query: "Золотой квадрат" }, { http: tls });
  assert.equal(blocked.access.status, "unavailable");
  assert.equal(blocked.records.length, 0);
  const html: HttpClient = { async request(url, options) {
    return url.includes("/api/v0/registry/records/") ? fixture.request(url, options) : response(url, "<html><div id=\"root\"></div></html>", "text/html");
  } };
  const shell = await ashyqMioAdapter.discover({ query: "Золотой квадрат" }, { http: html });
  assert.equal(shell.access.status, "error");
  assert.equal(shell.records.length, 0);
});
