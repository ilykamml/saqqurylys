import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pdfFixture } from "./test-support/pdf.js";
import test from "node:test";
import assert from "node:assert/strict";
import { ashyqMioAdapter, qazreestrAdapter, equrylysAdapter, elicenseAdapter, dataEgovAdapter } from "./adapters/permits.js";
import { HomeportalAdapter } from "./adapters/homeportal.js";
import { createSources } from "../../domain/src/sources.js";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { discoveryDefaults } from "../../../apps/collector/src/targets.js";
import type { FetchedDocument, HttpClient, HttpRequestOptions, HttpResult, SourceRecord, SourceTarget } from "./types.js";

const bytes = new TextEncoder();
const checkedAt = "2026-10-15T00:00:00Z";
const park: SourceTarget = { projectId: "project-park", projectName: "PARK LINE", city: "Оскемен", address: "пр. И. Есенберлина56",
  bins: ["220740026935", "190740008285"], companies: [{ id: "company-mercury", names: ["Mercury Construction"], bins: ["220740026935"] },
    { id: "company-elit", names: ["Elit Stroy group"], bins: ["190740008285"] }] };

function response(url: string, value: unknown, contentType = "application/json"): HttpResult {
  const document: FetchedDocument = { url, requestedUrl: url, body: value instanceof Uint8Array ? value : bytes.encode(typeof value === "string" ? value : JSON.stringify(value)), contentType,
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

function elicenseRow(index: number, bin: string | null = "220740026935"): string {
  const guid = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return `<q:ResultingDocument>${bin === null ? "" : `<q:IinBin>${bin}</q:IinBin>`}<q:Series>LIC</q:Series><q:Number>${index}</q:Number><q:GlobalUniqueNumber>EL-${index}</q:GlobalUniqueNumber><q:DateIssue>2025-01-02T00:00:00</q:DateIssue><q:ValidityStartDate>2025-01-02</q:ValidityStartDate><q:ValidityEndDate>2030-01-02</q:ValidityEndDate><q:DocumentType>Разрешение</q:DocumentType><q:Status><q:Code>ACTIVE</q:Code><q:NameRu>Действует</q:NameRu></q:Status><q:Licensiar><q:Bin>990140001234</q:Bin><q:NameRu>Лицензирующий орган</q:NameRu></q:Licensiar><q:Service><q:Code>001</q:Code><q:NameRu>Лицензия</q:NameRu></q:Service><q:AttachmentDocument><q:Number>A-${index}</q:Number><q:DictionaryRecord><q:Code>D1</q:Code><q:NameRu>Подтип</q:NameRu><q:NameKz>Түрі</q:NameKz><q:NameEn>Type</q:NameEn></q:DictionaryRecord></q:AttachmentDocument><q:Documents><q:DocumentContentResult><q:DocumentGuid>${guid}</q:DocumentGuid></q:DocumentContentResult></q:Documents></q:ResultingDocument>`;
}
function elicenseSearchResponse(pageIndex: number, totalCount: number, rows: string[]): string {
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:typ="http://bip.bee.kz/SyncChannel/v10/Types" xmlns:q="http://integration.elicense.kz/CustomServices/Egov/EgovLicenseSearchService" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soap:Header/><soap:Body><typ:SendMessageResponse><responseInfo><status><code>SCSS001</code><message>Success</message></status></responseInfo><responseData><data xsi:type="q:UniversalLicenseResponseV2"><q:Success>true</q:Success><q:Documents>${rows.join("")}</q:Documents><q:PageIndex>${pageIndex}</q:PageIndex><q:PageSize>50</q:PageSize><q:TotalCount>${totalCount}</q:TotalCount></data></responseData></typ:SendMessageResponse></soap:Body></soap:Envelope>`;
}
function elicenseFileDataResponse(guid: string, pdf: Uint8Array): string {
  const encoded = Buffer.from(pdf).toString("base64");
  const md5 = createHash("md5").update(pdf).digest("hex");
  const data = `<FileDataResponse xmlns="http://integration.elicense.kz/FileData"><FileId>${guid}</FileId><PartNumber>1</PartNumber><FileLength>${pdf.byteLength}</FileLength><PartBytes>${encoded}</PartBytes><FileName>permit.pdf</FileName><Md5>${md5}</Md5></FileDataResponse>`;
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:typ="http://bip.bee.kz/SyncChannel/v10/Types" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xs="http://www.w3.org/2001/XMLSchema"><soap:Header/><soap:Body><typ:SendMessageResponse><responseInfo><status><code>SCSS001</code></status></responseInfo><responseData><data xsi:type="xs:string"><![CDATA[${data}]]></data></responseData></typ:SendMessageResponse></soap:Body></soap:Envelope>`;
}
test("E-License reads every reported search page and fetches its exact DocumentGuid through the configured signer", async () => {
  const pdf = pdfFixture("Permit page from FileData.");
  const signRequests: Record<string, unknown>[] = [];
  const server = createServer((request, reply) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      signRequests.push(payload);
      const params = payload.params as Record<string, unknown>;
      const unsigned = String(params.xml);
      const signed = unsigned.replace("</FileDataRequest>", '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">fixture</ds:Signature></FileDataRequest>');
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: 0, result: { xml: signed } }));
    });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const directory = await mkdtemp(join(tmpdir(), "saq-elicense-"));
  const p12File = join(directory, "fixture.p12");
  await writeFile(p12File, "test-only certificate bytes");
  const guid = "00000000-0000-4000-8000-000000000051";
  let searchCalls = 0;
  let fileCalls = 0;
  const http: HttpClient = { async request(url, options) {
    assert.equal(url, "https://soap.example.com/Service.svc");
    assert.equal(options?.method, "POST");
    assert.match(options?.headers?.["content-type"] ?? "", /^application\/soap\+xml/);
    const body = String(options?.body);
    if (body.includes("Gbdel_EgovLicenseSearchService")) {
      searchCalls += 1;
      assert.match(body, /<q1:IinBin>220740026935<\/q1:IinBin>/);
      assert.match(body, /<q1:IssueDate xsi:nil="true"\/>/);
      assert.match(body, /<q1:PageSize>50<\/q1:PageSize>/);
      assert.match(body, /<senderId>fixture-sender<\/senderId>/);
      assert.match(body, /<password>test-only-sender-password<\/password>/);
      const pageIndex = searchCalls === 2 ? 1 : 0;
      const totalCount = searchCalls === 1 ? 51 : searchCalls === 2 ? 51 : 3;
      const rows = searchCalls === 1 ? Array.from({ length: 50 }, (_value, index) => elicenseRow(index + 1))
        : searchCalls === 2 ? [elicenseRow(51)] : [elicenseRow(52), elicenseRow(53, null), elicenseRow(54, "190740008285")];
      return response(url, elicenseSearchResponse(pageIndex, totalCount, rows), "application/soap+xml");
    }
    fileCalls += 1;
    assert.match(body, /<serviceId>fixture-filedata-service<\/serviceId>/);
    assert.match(body, /<!\[CDATA\[.*<ds:Signature/s);
    assert.match(body, /<FilePart>1<\/FilePart>/);
    return response(url, elicenseFileDataResponse(guid, pdf), "application/soap+xml");
  } };
  try {
    const context = {
      http,
      settings: { elicenseSoapEndpoint: "https://soap.example.com/Service.svc", elicenseSignerUrl: `http://127.0.0.1:${address.port}/`,
        elicenseSenderId: "fixture-sender", elicenseFileDataServiceId: "fixture-filedata-service", elicenseFileDataSessionId: "fixture-session" },
      credentials: { elicenseSenderPassword: "test-only-sender-password", elicenseP12File: p12File, elicenseP12Password: "test-only-p12-password" },
    };
    const first = await elicenseAdapter.discover({ target: park }, context);
    assert.equal(first.access.status, "available", first.access.message);
    assert.equal(first.records.length, 50);
    assert.equal(first.nextCursor, JSON.stringify({ binIndex: 0, pageIndex: 1, totalCount: 51 }));
    const firstData = first.records[0]!.data!.elicense as Record<string, unknown>;
    assert.equal(firstData.totalCount, 51);
    const firstReported = firstData.sourceReported as Record<string, unknown>;
    const firstAttachments = firstReported.attachments as { subTypes: { code: string | null; nameRu: string | null }[] }[];
    assert.deepEqual(firstAttachments[0]!.subTypes[0], { code: "D1", nameRu: "Подтип", nameKz: "Түрі", nameEn: "Type" });
    const second = await elicenseAdapter.discover({ target: park, cursor: first.nextCursor }, context);
    assert.equal(second.access.status, "available");
    assert.equal(second.records.length, 1);
    assert.notEqual(second.records[0]!.externalId, first.records[0]!.externalId);
    assert.equal(second.nextCursor, JSON.stringify({ binIndex: 1, pageIndex: 0 }));
    assert.equal(second.records[0]!.title, "Разрешение LIC 51 EL-51");
    assert.doesNotMatch(JSON.stringify(second.records[0]), /test-only-sender-password|test-only-p12-password|fixture\.p12/);
    const fetched = await elicenseAdapter.fetch(second.records[0]!, context);
    assert.equal(fetched.access.status, "available", fetched.access.message);
    assert.deepEqual(fetched.document?.body, pdf);
    assert.equal(fetched.document?.filename, "permit.pdf");
    const normalized = await elicenseAdapter.normalize(fetched);
    assert.equal(normalized.dates.find((date) => date.kind === "issued_at")?.value, "2025-01-02");
    assert.equal(normalized.participants.find((participant) => participant.role === "licensee")?.bin, "220740026935");
    assert.deepEqual(normalized.identity?.subject, { type: "company", id: "company-mercury" });
    assert.equal((normalized.metadata.sourceReported as Record<string, unknown>).documentGuids instanceof Array, true);
    const mixed = await elicenseAdapter.discover({ target: park }, context);
    assert.equal(mixed.access.status, "available");
    assert.equal(mixed.records.length, 1);
    assert.match(mixed.access.message, /Пропущено строк без точного совпадения БИН: 2/);
    assert.match(mixed.coverage.limitations.join(" "), /пропущено 2 строк без точного совпадения ответа IinBin/);
    const validRecord = mixed.records[0]!;
    const validDetails = validRecord.data!.elicense as Record<string, unknown>;
    const validReported = validDetails.sourceReported as Record<string, unknown>;
    for (const [index, invalidBin] of [null, "190740008285"].entries()) {
      const unboundRecord: SourceRecord = {
        ...validRecord, externalId: `unbound-${index}`,
        data: { ...validRecord.data, elicense: { ...validDetails, sourceReported: { ...validReported, iinBin: invalidBin } } },
      };
      const refused = await elicenseAdapter.fetch(unboundRecord, context);
      assert.equal(refused.access.status, "error");
      assert.match(refused.access.message, /ответ не содержит точный БИН/);
    }
    assert.equal(searchCalls, 3);
    assert.equal(fileCalls, 1);
    assert.equal(signRequests.length, 1);
    assert.equal(signRequests[0]!.version, "1.0");
    assert.equal(signRequests[0]!.method, "XML.sign");
    const signerParams = signRequests[0]!.params as Record<string, unknown>;
    assert.equal(signerParams.p12, Buffer.from("test-only certificate bytes").toString("base64"));
    assert.equal(signerParams.password, "test-only-p12-password");
    assert.equal(signerParams.createTsp, false);
    assert.match(String(signerParams.xml), /<FileId>00000000-0000-4000-8000-000000000051<\/FileId><FilePart>1<\/FilePart>/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
test("E-License reports missing machine settings without web fallback and keeps direct PDF retrieval", async () => {
  let requested = false;
  const missing = await elicenseAdapter.discover({ target: park }, { http: { async request() { requested = true; throw new Error("unexpected request"); } } });
  assert.equal(missing.access.status, "needs_configuration");
  assert.equal(missing.records.length, 0);
  assert.equal(requested, false);
  const pdf = pdfFixture("Direct published PDF.");
  const direct = await elicenseAdapter.discover({ url: "https://elicense.kz/files/permit.pdf" }, { http: { async request(url) { return response(url, pdf, "application/pdf"); } } });
  assert.equal(direct.access.status, "available");
  assert.deepEqual(direct.records[0]?.document?.body, pdf);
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
