import test from "node:test";
import assert from "node:assert/strict";
import { neighborhoodAdapter, neighborhoodDistanceMeters, neighborhoodPoint, publicNeighborhoodPlace } from "./adapters/neighborhood.js";
import type { NeighborhoodCapture } from "./adapters/neighborhood.js";
import type { FetchResult, FetchedDocument, HttpClient, HttpResult, NormalizedSourceRecord, SourceTarget } from "./types.js";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { createSources } from "../../domain/src/sources.js";

const key = "neighborhood test/+credential?value";
const checkedAt = "2026-10-15T12:00:00.000Z";
const park: SourceTarget = { projectId: "neighborhood-park", projectName: "PARK LINE", city: "Оскемен", point: [82.619097, 49.917561] };
type Dataset = "state_schools" | "private_schools" | "pgb_vko" | "dososn_vko";
const datasets: Dataset[] = ["state_schools", "private_schools", "pgb_vko", "dososn_vko"];
const labels: Record<Dataset, Record<string, string>> = {
  state_schools: { area_name: "Наименование села или города, где расположена организация образования", address: "Адрес организации образования (улица, № дома)", lat: "Широта", long: "Долгота", education_: "Тип организации образования", student_co: "Количество обучающихся", establish_: "Дата основания организации образования" },
  private_schools: { area_name: "Наименование населенного пункта или города РК на русском языке, где находится учебное заведение", address: "Адрес учебного заведения", lat: "Широта учебного заведения", long: "Долгота учебного заведения", education_: "Тип учебного заведения", student_co: "Количество обучающихся в учебном заведении", establish_: "Дата основания учебного заведения" },
  pgb_vko: { idrow: "id БД", rep_period: "Отчетный период", date_of_dispatch: "Дата отправки", geoposition: "Геопозиция", name_ru: "Наименование больницы на русском языке", address_ru: "Адрес месторасположения на русском языке", address_kz: "Адрес месторасположения на казахском языке", types_of_services_ru: "Виды услуг, оказываемых физическим и юридическим лицам", number_of_beds: "Количество койко-мест", working_hours_ru: "Режим работы на русском языке", travel_by_bus: "Проезд автобусными маршрутами до медицинской организации" },
  dososn_vko: { idrow: "id БД", rep_period: "Отчетный период", date_of_dispatch: "Дата отправки", geoposition: "Геопозиция", name_ru: "Наименование объекта на казахском языке", location_ru: "Адрес месторасположения на русском языке", city_ru: "Город/район на русском языке", city_kz: "Город/район на казахском языке", start_of_construction: "Начало строительства", planned_date: "Планируемая дата эксплуатации", construction_area: "Площадь строительства", customer_ru: "Заказчик на русском языке", construction_company_ru: "Строительная компания (подрядная организация) на русском языке" },
};
const stateSchool = { id: "5681", area_name: "г.Усть-Каменогорск", address: "Сатпаева 82", lat: "49.91731266593605", long: "82.62280297822622", education_: "ОСО", student_co: "722", establish_: "36770" };
const privateSchool = { id: "68", area_name: "г.Усть-Каменогорск", address: "Каныша Сатпаева 53", lat: "49.92207399579394", long: "82.62701246627037", education_: "ОСО", student_co: "732", establish_: "40434" };
const hospital = { id: "56", idrow: "2", name_ru: "КГП на ПХВ «Восточно-Казахстанский областной реабилитационный центр»", address_ru: "Усть-Каменогорск Г.А., г.Усть-Каменогорск, Сатпаева пр., 57", address_kz: "Өскемен Қ.Ә., Өскемен қ., Сәтпаев 57", geoposition: "широта:49.92596080563631 долгота:82.62410724683282", number_of_beds: "182", types_of_services_ru: "Оказание стационарной, амбулаторно-поликлинической помощи", working_hours_ru: "8.00-19.00", travel_by_bus: "17,33,60,260", date_of_dispatch: "12/31/2025", rep_period: "2023 год" };
const oldConstruction = { id: "8", idrow: "19", name_ru: '«Строительство школы на 599 мест в районе "Нурлы жол"', city_ru: "Г.УСТЬ-КАМЕНОГОРСК", city_kz: "Өскемен қ.", location_ru: "УСТЬ-КАМЕНОГОРСК Г.А., Г.УСТЬ-КАМЕНОГОРСК, Базовая, ул., 2/7", geoposition: "широта:49,92278349121136 долгота:82,63145628407027", date_of_dispatch: "12.03.2024", rep_period: "2023 год", start_of_construction: "06.05.2022", planned_date: "30.08.2023", construction_area: "6667,2", customer_ru: "ГУ «Управление строительства, архитектуры и градостроительства ВКО»", construction_company_ru: 'ТОО "Service СМУ"' };
const construction = { ...oldConstruction, id: "78", name_ru: "«Строительство школы на 599 мест в районе «Нурлы Жол» г. Усть-Каменогорск. ВКО»", location_ru: "Усть-Каменогорск Г.А., г.Усть-Каменогорск, Базовая, ул., 4а", geoposition: "широта:49.92447348073443 долгота:82.63250822865847", date_of_dispatch: "12/31/2025", rep_period: "2024 год", start_of_construction: "05/23/2022", planned_date: "07/19/2024" };
interface Call { dataset: Dataset; version?: string; source?: { size: number; from: number; query: unknown }; url: string }
interface FixtureInput {
  rows?: Partial<Record<Dataset, Record<string, unknown>[]>>;
  versions?: Partial<Record<Dataset, string[]>>;
  fail?: Dataset;
  failure?: HttpResult | Error;
  failFrom?: number;
  metadataLabels?: Partial<Record<Dataset, Record<string, string>>>;
  repeatPages?: boolean;
  photoHttp?: HttpClient;
}
function response(url: string, value: unknown, contentType = "application/json"): HttpResult {
  const document: FetchedDocument = { url, requestedUrl: url, body: new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)), contentType, fetchedAt: checkedAt, status: 200, headers: { "content-type": contentType, "set-cookie": `session=${key}` } };
  return { access: { status: "available", message: "OK", checkedAt }, document };
}
function fixture(input: FixtureInput = {}): { http: HttpClient; calls: Call[] } {
  const calls: Call[] = [];
  const rows = { state_schools: [stateSchool], private_schools: [privateSchool], pgb_vko: [hospital], dososn_vko: [oldConstruction, construction], ...input.rows };
  const http: HttpClient = { async request(value, options) {
    const url = new URL(value);
    if (url.origin !== "https://data.egov.kz") return input.photoHttp ? input.photoHttp.request(value, options)
      : { access: { status: "unavailable", message: "Optional photo source is not provided by this registry fixture.", checkedAt } };
    assert.equal(url.origin, "https://data.egov.kz");
    assert.deepEqual(options?.allowedHosts, ["data.egov.kz"]);
    assert.equal(options?.limits?.maxRedirects, 0);
    assert.equal(options?.limits?.timeoutMs, 20_000);
    assert.equal(options?.limits?.maxBytes, 1024 * 1024);
    assert.ok(options?.signal);
    if (url.pathname === "/datasets/view") {
      const dataset = url.searchParams.get("index") as Dataset;
      assert.ok(datasets.includes(dataset));
      assert.equal(url.searchParams.has("apiKey"), false);
      const versions = input.versions?.[dataset] ?? (dataset.includes("schools") ? ["v1"] : ["v1", "v2"]);
      return response(value, `<html>${versions.map(version => `<a class="version" type="${version}">${version}</a>`).join("")}</html>`, "text/html");
    }
    const dataset = url.pathname.split("/").at(-2) as Dataset;
    const version = url.pathname.split("/").at(-1)!;
    assert.ok(datasets.includes(dataset));
    if (url.pathname.startsWith("/meta/")) {
      assert.equal(url.searchParams.has("apiKey"), false);
      return response(value, { apiUri: dataset, modifiedDate: dataset.includes("schools") ? "2024-04-26T21:31:56.797Z" : "2026-02-18T04:46:19.765Z", responsible: { fullnameRu: "PRIVATE METADATA PERSON", email: "private@example.kz" }, fields: Object.fromEntries(Object.entries(input.metadataLabels?.[dataset] ?? labels[dataset]).map(([field, labelRu]) => [field, { labelRu, type: "String" }])) });
    }
    assert.equal(url.pathname, `/api/v4/${dataset}/${version}`);
    assert.equal(url.searchParams.get("apiKey"), key);
    const source = JSON.parse(url.searchParams.get("source")!) as Call["source"];
    assert.ok(source?.query, "Every data request must have a bounded geographic query, not a national probe");
    assert.equal(source.size, 100);
    assert.ok(Number.isInteger(source.from) && source.from >= 0 && source.from <= 200);
    calls.push({ dataset, version, source, url: value });
    if (input.fail === dataset && source.from >= (input.failFrom ?? 0)) {
      if (input.failure instanceof Error) throw input.failure;
      return input.failure ?? { access: { status: "forbidden", message: `Denied ${encodeURIComponent(key)}`, action: `https://data.egov.kz/profile?apiKey=${key}`, checkedAt } };
    }
    const selected = input.repeatPages ? rows[dataset].slice(0, 100) : rows[dataset].slice(source.from, source.from + source.size);
    return response(value, selected.map(row => ({ ...row, full_name_of_the_director: "PRIVATE DIRECTOR", phone_number_of_the_director: "87012345678", email: "private@example.kz", iin: "750326350639", transportEcho: key, escapedEcho: encodeURIComponent(key) })));
  } };
  return { http, calls };
}
async function collect(input: FixtureInput = {}, target: SourceTarget = park): Promise<{ records: NormalizedSourceRecord[]; fetches: FetchResult[]; calls: Call[] }> {
  const source = fixture(input);
  const discovery = await neighborhoodAdapter.discover({ target }, { http: source.http, credentials: { apiKey: key } });
  const records: NormalizedSourceRecord[] = [];
  const fetches: FetchResult[] = [];
  for (const record of discovery.records) {
    const fetched = await neighborhoodAdapter.fetch(record);
    fetches.push(fetched);
    if (fetched.access.status === "available") records.push(await neighborhoodAdapter.normalize(fetched));
  }
  return { records, fetches, calls: source.calls };
}
function capture(record: NormalizedSourceRecord): NeighborhoodCapture {
  assert.ok(record.metadata.neighborhood && typeof record.metadata.neighborhood === "object");
  return record.metadata.neighborhood as NeighborhoodCapture;
}

test("real-source coordinate order and exact spherical filtering are not guessed or rounded before filtering", () => {
  assert.deepEqual(neighborhoodPoint([82.619097, 49.917561]), park.point);
  for (const point of [[NaN, 49], [82, Infinity], [181, 49], [82, 91], [82], "82,49", ["82", "49"]]) assert.equal(neighborhoodPoint(point), null);
  assert.equal(neighborhoodDistanceMeters(park.point!, park.point!), 0);
  assert.equal(Math.round(neighborhoodDistanceMeters(park.point!, [82.62280297822622, 49.91731266593605])), 267);
  assert.equal(Math.round(neighborhoodDistanceMeters(park.point!, [82.62701246627037, 49.92207399579394])), 757);
  const outside: [number, number] = [park.point![0], park.point![1] + 2000.4 / 6_371_008.8 * 180 / Math.PI];
  assert.equal(Math.round(neighborhoodDistanceMeters(park.point!, outside)), 2000);
  const place = { id: `neighborhood-state_schools-${"a".repeat(24)}`, category: "school", name: "Государственная школа", address: "Тестовый адрес", point: outside, distanceMeters: 0, sourceUrl: "https://data.egov.kz/datasets/view?index=state_schools", details: {} };
  assert.equal(publicNeighborhoodPlace(place, "school", park.point!, 2000, checkedAt), null);
  assert.equal(publicNeighborhoodPlace({ ...place, point: [49.917561, 82.619097] }, "school", park.point!, 2000, checkedAt), null);
});

test("bounded source rows yield safe nearby institutions, explicit geographic relation and no project construction facts", async () => {
  const { records, calls } = await collect({ rows: { state_schools: [stateSchool,
    { ...stateSchool, id: "foreign", area_name: "с.Правый Усть-Кальжыр", lat: String(park.point![1]), long: String(park.point![0]) },
    { ...stateSchool, id: "far", lat: "49.99", long: "82.61" },
    { ...stateSchool, id: "invalid", lat: "не задано", long: "82.61" },
  ], pgb_vko: [hospital, { ...hospital, id: "old", date_of_dispatch: "12.03.2024", number_of_beds: "150", geoposition: "широта:49,92596080563631 долгота:82,62410724683282" }] } });
  assert.equal(records.length, 3);
  const school = capture(records.find(record => capture(record).category === "school")!);
  assert.equal(school.places.length, 2);
  assert.deepEqual(school.places.map(place => place.name), ["Государственная школа", "Частная школа"]);
  assert.deepEqual(school.places.map(place => place.distanceMeters), [267, 757]);
  assert.equal(school.places[0]!.address, "Сатпаева 82");
  assert.equal(school.places[0]!.details["Учащихся"], 722);
  assert.equal(school.places[0]!.details["Дата основания (исходное значение)"], "36770");
  assert.equal(school.places[0]!.details["Название учреждения"], undefined);
  assert.match(school.places[0]!.sourceUpdatedAt!, /^2024-04-26/);
  const medical = capture(records.find(record => capture(record).category === "hospital")!);
  assert.equal(medical.places.length, 1);
  assert.deepEqual(medical.places[0]!.point, [82.62410724683282, 49.92596080563631]);
  assert.equal(medical.places[0]!.details["Коек"], 182);
  const social = capture(records.find(record => capture(record).category === "social_construction")!);
  assert.equal(social.places.length, 1);
  assert.equal(social.places[0]!.address, construction.location_ru);
  assert.equal(social.places[0]!.distanceMeters, 1230);
  assert.equal(social.places[0]!.details["Дата публикации строки (ISO)"], "2025-12-31");
  assert.equal(social.places[0]!.details["Плановый срок"], "07/19/2024");
  assert.equal(social.places[0]!.details["Подрядчик"], 'ТОО "Service СМУ"');
  for (const record of records) {
    assert.deepEqual(record.dates, []);
    assert.deepEqual(record.participants, []);
    assert.deepEqual(record.geometries, []);
    assert.equal(record.project, undefined);
    assert.equal(record.identity?.subject?.id, park.projectId);
    assert.equal(capture(record).projectIdentityClaim, false);
    assert.equal(record.metadata.rawPublicDisplay, false);
    assert.equal(record.metadata.publicDisplayPermitted, false);
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE DIRECTOR|PRIVATE METADATA PERSON|private@example|750326350639|87012345678|transportEcho|escapedEcho/);
    assert.equal(JSON.stringify(record).includes(key), false);
    assert.equal(JSON.stringify(record).includes(encodeURIComponent(key)), false);
    assert.ok(record.provenance.some(item => item.locator.includes("json:$[id=")));
    assert.equal(record.text.includes(park.projectId!), false);
    for (const diagnostic of capture(record).limitations) assert.equal(record.text.includes(diagnostic), false);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => JSON.stringify(call.source?.query).toLowerCase().includes("каменогорск")));
});

test("newer native institution rows are selected before distance filtering, not replaced by old nearby coordinates", async () => {
  const { records } = await collect({ rows: { dososn_vko: [oldConstruction, { ...construction, geoposition: "широта:49.99 долгота:82.62" }] } });
  const social = capture(records.find(record => capture(record).category === "social_construction")!);
  assert.deepEqual(social.places, []);
  assert.equal(social.status, "available");
  assert.equal(social.datasets[0]!.returnedRows, 2);
  assert.equal(social.datasets[0]!.selectedVersion, "v2");
});

test("sparse coordinates remain address-only in the actual city; blank names do not suppress real institutions", async () => {
  const { records } = await collect({ rows: { pgb_vko: [
    { ...hospital, id: "unknown", idrow: "sparse", name_ru: "", geoposition: "не опубликовано" },
    { ...hospital, id: "wrong-city", idrow: "other", address_ru: "Алматы, улица Оскемен, 57", address_kz: "Алматы қ., 57" },
    { ...hospital, id: "unlabelled", idrow: "unlabelled", geoposition: "49.9259608,82.6241072" },
  ] } });
  const medical = capture(records.find(record => capture(record).category === "hospital")!);
  assert.equal(medical.places.length, 2);
  assert.ok(medical.places.every(place => place.point === null && place.distanceMeters === null));
  assert.ok(medical.places.some(place => place.name === "Государственная больница"));
  assert.ok(medical.places.every(place => place.details["Охват"] === "Городская выборка"));
});

test("another project's city and source point drive queries and relevance, with no PARK LINE fallback", async () => {
  const target: SourceTarget = { projectId: "neighborhood-astana", city: "Астана", point: [71.43, 51.13] };
  const astanaSchool = { ...stateSchool, id: "astana-school", area_name: "г.Нур-Султан", address: "Тестовый адрес Астаны", lat: "51.131", long: "71.431" };
  const { records, calls } = await collect({ rows: { state_schools: [astanaSchool, stateSchool, { ...astanaSchool, id: "district", area_name: "район Астана" }], private_schools: [], pgb_vko: [], dososn_vko: [] } }, target);
  const schools = capture(records.find(record => capture(record).category === "school")!);
  assert.equal(schools.projectId, target.projectId);
  assert.deepEqual(schools.center, target.point);
  assert.equal(schools.places.length, 1);
  assert.equal(schools.places[0]!.address, astanaSchool.address);
  assert.ok(schools.places[0]!.distanceMeters! < 200);
  assert.ok(calls.every(call => JSON.stringify(call.source?.query).toLowerCase().includes("астана")));
  assert.ok(calls.every(call => !JSON.stringify(call.source?.query).toLowerCase().includes("каменогорск")));
  assert.ok(calls.filter(call => call.dataset.includes("schools")).every(call => JSON.stringify(call.source?.query).includes("Нур-Султан")));
});

test("an empty latest published version is retained and never searches older versions for a target", async () => {
  const { records, calls } = await collect({ versions: { dososn_vko: ["v1", "v2", "v3"] }, rows: { dososn_vko: [] } });
  const social = capture(records.find(record => capture(record).category === "social_construction")!);
  assert.equal(social.datasets[0]!.selectedVersion, "v3");
  assert.equal(social.datasets[0]!.latestPublishedVersion, "v3");
  assert.equal(social.datasets[0]!.sourceAsOf, null);
  assert.equal(social.datasets[0]!.staleSnapshot, false);
  assert.equal(social.status, "available");
  assert.deepEqual(social.places, []);
  assert.deepEqual(calls.filter(call => call.dataset === "dososn_vko").map(call => call.version), ["v3"]);
});

test("empty institutional successes are not evidence and failed datasets never reach normalization", async () => {
  const { records, fetches } = await collect({ rows: { state_schools: [], private_schools: [], pgb_vko: [] }, fail: "dososn_vko" });
  const source = createSources().find(source => source.id === "neighborhood-data")!;
  for (const record of records) {
    assert.equal(record.identity?.status,"ambiguous");
    assert.equal(record.identity?.subject,null);
    assert.equal(record.metadata.aiUsePermitted,false);
    assert.equal(prepareSourcePublication(source,record),null);
    assert.deepEqual(record.pages,[]);
  }
  assert.equal(records.length, 2);
  assert.equal(capture(records.find(record => capture(record).category === "hospital")!).status, "available");
  const failed = fetches.find(result => result.record.externalId.endsWith(":social_construction"))!;
  assert.equal(failed.access.status, "forbidden");
  assert.equal(failed.document, undefined);
  await assert.rejects(neighborhoodAdapter.normalize(failed), /Cannot normalize neighborhood access state forbidden/);
});

test("page and response caps expose partial coverage without national downloads or repeated-page loops", async () => {
  const many = Array.from({ length: 400 }, (_, index) => ({ ...stateSchool, id: `bounded-${index}` }));
  const { records, calls } = await collect({ rows: { state_schools: many } });
  const school = capture(records.find(record => capture(record).category === "school")!);
  assert.deepEqual(calls.filter(call => call.dataset === "state_schools").map(call => call.source?.from), [0, 100, 200]);
  assert.equal(school.datasets[0]!.returnedRows, 300);
  assert.equal(school.datasets[0]!.truncated, true);
  const repeated = await collect({ rows: { state_schools: many }, repeatPages: true });
  const repeatedSchool = capture(repeated.records.find(record => capture(record).category === "school")!);
  assert.equal(repeated.calls.filter(call => call.dataset === "state_schools").length, 2);
  assert.equal(repeatedSchool.datasets[0]!.status, "unavailable");
  assert.equal(repeatedSchool.datasets[0]!.truncated, true);
});

test("source failure and schema drift return failed fetches without fabricated empty documents or older fallback", async () => {
  const { records, fetches } = await collect({ fail: "pgb_vko", metadataLabels: { dososn_vko: { ...labels.dososn_vko, customer_ru: "ФИО руководителя" } } });
  assert.equal(records.length, 1);
  assert.equal(capture(records[0]!).category, "school");
  const medical = fetches.find(result => result.record.externalId.endsWith(":hospital"))!;
  assert.equal(medical.access.status, "forbidden");
  const social = fetches.find(result => result.record.externalId.endsWith(":social_construction"))!;
  assert.equal(social.access.status, "error");
  for (const failed of [medical, social]) {
    assert.equal(failed.document, undefined);
    assert.equal(failed.record.document, undefined);
    await assert.rejects(neighborhoodAdapter.normalize(failed), /Cannot normalize neighborhood access state/);
  }
  assert.equal(JSON.stringify(fetches).includes(key), false);
  assert.equal(JSON.stringify(fetches).includes(encodeURIComponent(key)), false);
  const unauthenticated = await neighborhoodAdapter.discover({ target: park }, { http: { async request() { throw new Error("No unauthenticated network call allowed"); } } });
  assert.equal(unauthenticated.access.status, "needs_authentication");
  assert.deepEqual(unauthenticated.records, []);
});

test("refreshing positive published evidence returns a failed fetch instead of an empty replacement, then accepts recovery", async () => {
  const first = await collect({ versions: { dososn_vko: ["v3"] }, rows: { pgb_vko: [] } });
  const positive = first.records.find(record => capture(record).category === "social_construction")!;
  const publicationSource = createSources().find(source => source.id === "neighborhood-data")!;
  assert.equal(positive.identity?.status, "matched");
  assert.equal(capture(positive).datasets[0]!.selectedVersion, "v3");
  assert.ok(prepareSourcePublication(publicationSource, positive));
  assert.equal(prepareSourcePublication({ ...publicationSource, config: { ...publicationSource.config, publicFacts: false } }, positive), null);
  const failedSource = fixture({ versions: { dososn_vko: ["v3", "v4"] }, rows: { pgb_vko: [] },
    fail: "dososn_vko", failure: new Error(`request_failed: timeout ${encodeURIComponent(key)}`) });
  const failed = await neighborhoodAdapter.fetch({ externalId: positive.externalId, url: positive.url, data: { target: park } },
    { http: failedSource.http, credentials: { apiKey: key } });
  assert.equal(failed.access.status, "error");
  assert.match(failed.access.message, /request_failed: timeout/);
  assert.equal(failed.document, undefined);
  assert.equal(failed.record.document, undefined);
  assert.equal(failed.payload, undefined);
  assert.deepEqual(failedSource.calls.filter(call => call.dataset === "dososn_vko").map(call => call.version), ["v4"]);
  assert.equal(JSON.stringify(failed).includes(encodeURIComponent(key)), false);
  await assert.rejects(neighborhoodAdapter.normalize(failed), /Cannot normalize neighborhood access state error/);
  // worker.ts fetchAndIngest records failed access and returns before normalize/ingest.
  // There is no replacement version or identity update for this result.
  assert.ok(prepareSourcePublication(publicationSource, positive));
  const recovered = await collect({ versions: { dososn_vko: ["v3", "v4"] }, rows: { pgb_vko: [] } });
  const current = recovered.records.find(record => capture(record).category === "social_construction")!;
  assert.equal(current.identity?.status, "matched");
  assert.equal(capture(current).datasets[0]!.selectedVersion, "v4");
  assert.equal(capture(current).places.length, 1);
  assert.notEqual(current.significantHash, positive.significantHash);
});

test("API error objects, invalid JSON and available responses without documents are failed fetches, not empty successes", async () => {
  for (const failure of [response("", { error: "request_failed" }), response("", "{invalid"),
    { access: { status: "available" as const, message: "Missing response body", checkedAt } }]) {
    const { records, fetches } = await collect({ fail: "dososn_vko", failure, rows: { pgb_vko: [] } });
    const failed = fetches.find(result => result.record.externalId.endsWith(":social_construction"))!;
    assert.equal(failed.access.status, "error");
    assert.equal(failed.document, undefined);
    assert.equal(records.some(record => capture(record).category === "social_construction"), false);
    const medical = capture(records.find(record => capture(record).category === "hospital")!);
    assert.equal(medical.status, "available");
    assert.deepEqual(medical.places, []);
    assert.equal(capture(records.find(record => capture(record).category === "school")!).places.length, 2);
    await assert.rejects(neighborhoodAdapter.normalize(failed), /Cannot normalize neighborhood access state error/);
  }
});

test("a failed dataset cannot make an empty sibling a successful empty category, while real partial positives remain usable", async () => {
  const emptySibling = await collect({ rows: { state_schools: [] }, fail: "private_schools", failure: new Error("request_failed: timeout") });
  const failed = emptySibling.fetches.find(result => result.record.externalId.endsWith(":school"))!;
  assert.equal(failed.access.status, "error");
  assert.equal(failed.document, undefined);
  assert.equal(emptySibling.records.some(record => capture(record).category === "school"), false);
  assert.deepEqual(emptySibling.records.map(record => capture(record).category), ["hospital", "social_construction"]);
  const partial = await collect({ fail: "private_schools", failure: new Error("request_failed: timeout") });
  const school = partial.records.find(record => capture(record).category === "school")!;
  assert.equal(school.identity?.status, "matched");
  assert.equal(capture(school).places.length, 1);
  assert.equal(capture(school).datasets.find(dataset => dataset.datasetId === "private_schools")!.accessStatus, "error");
  assert.ok(school.warnings.includes("partial_neighborhood_capture"));
  const paged = await collect({ rows: { dososn_vko: Array.from({ length: 100 }, (_, index) => ({ ...construction, id: `row-${index}` })) },
    fail: "dososn_vko", failFrom: 100, failure: new Error("request_failed: timeout") });
  const social = paged.records.find(record => capture(record).category === "social_construction")!;
  assert.equal(social.identity?.status, "matched");
  assert.equal(capture(social).places.length, 1);
  assert.equal(capture(social).datasets[0]!.truncated, true);
  assert.equal(capture(social).datasets[0]!.accessStatus, "error");
});

test("source geometry is explicit and radius limits reject invalid collection contexts before networking", async () => {
  const source = fixture();
  const result = await neighborhoodAdapter.discover({ target: { ...park, point: undefined }, externalIds: { geometry: JSON.stringify({ type: "Point", coordinates: park.point }), radiusMeters: 1000 } }, { http: source.http, credentials: { apiKey: key } });
  const normalized = await neighborhoodAdapter.normalize(await neighborhoodAdapter.fetch(result.records[0]!));
  assert.deepEqual(capture(normalized).center, park.point);
  assert.equal(capture(normalized).radiusMeters, 1000);
  for (const radiusMeters of [99, 5001, "NaN"]) {
    const rejected = await neighborhoodAdapter.discover({ target: park, externalIds: { radiusMeters } }, { credentials: { apiKey: key }, http: { async request() { throw new Error("Invalid scope must not fetch"); } } });
    assert.equal(rejected.access.status, "needs_configuration");
  }
});

test("public factual publication cannot release full raw records, credentials, contact text or private paths", async () => {
  const source = fixture({ rows: { pgb_vko: [{ ...hospital, types_of_services_ru: "Диагностика; телефон 87012345678, private@example.kz", working_hours_ru: "/home/private/review.txt" }] } });
  const discovery = await neighborhoodAdapter.discover({ target: park }, { http: source.http, credentials: { apiKey: key } });
  const record = discovery.records.find(record => record.externalId.endsWith(":hospital"))!;
  assert.match(new TextDecoder().decode(record.document!.body), /PRIVATE DIRECTOR/);
  assert.equal(new TextDecoder().decode(record.document!.body).includes(key), false);
  const normalized = await neighborhoodAdapter.normalize(await neighborhoodAdapter.fetch(record));
  const publicationSource = createSources().find(source => source.id === "official-page")!;
  assert.ok(publicationSource);
  const publication = prepareSourcePublication({ ...publicationSource, config: { ...publicationSource.config, publicDisplay: true, publicFacts: true } }, normalized);
  assert.ok(publication);
  assert.equal(publication.textOnly, true);
  assert.doesNotMatch(publication.text, /PRIVATE DIRECTOR|PRIVATE METADATA PERSON|private@example|87012345678|\/home\/private|set-cookie|apiKey=/);
  const place = capture(normalized).places[0]!;
  const projected = publicNeighborhoodPlace({ ...place, sourceName: "PRIVATE DIRECTOR", details: { ...place.details, director: "PRIVATE DIRECTOR", "Заказчик": "private@example.kz", "Режим работы": "/tmp/private-path", "Учащихся": 750326350639 } }, "hospital", park.point!, 2000, checkedAt);
  assert.ok(projected);
  assert.equal(projected.sourceName, "data.egov.kz — государственные больницы ВКО");
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE DIRECTOR|private@example|750326350639|\/tmp\/private/);
  assert.equal(publicNeighborhoodPlace({ ...place, sourceUrl: `${place.sourceUrl}&apiKey=credential` }, "hospital", park.point!, 2000, checkedAt), null);
});

test("automatic institution images survive discover, normalize and pure public projection without weakening registry facts", async () => {
  const photoRequests: string[] = [];
  const photoHttp: HttpClient = { async request(url, options) {
    photoRequests.push(url);
    assert.equal(options?.authentication, undefined);
    assert.ok(options?.signal);
    assert.equal(options?.limits?.timeoutMs, 7_000);
    if (new URL(url).hostname === "www.bing.com") return response(url, '<rss><channel><item><title>Лицей Исток Усть-Каменогорск</title><description>Каныша Сатпаева 53</description><link>https://school.example.com/</link></item></channel></rss>', "application/rss+xml");
    if (url === "https://school.example.com/") return response(url, '<title>Лицей Исток Усть-Каменогорск</title><header>Лицей Исток</header><main><img src="/facade.jpg" alt="Фасад лицея" width="1200" height="800"></main><a href="/contact">Контакты</a>', "text/html");
    if (url === "https://school.example.com/contact") return response(url, '<title>Лицей Исток Усть-Каменогорск — Контакты</title><p>г. Усть-Каменогорск, проспект Сатпаева, 53</p>', "text/html");
    if (url === "https://school.example.com/facade.jpg") return { access: { status: "available", message: "fixture JPEG signature", checkedAt }, document: {
      url, requestedUrl: url, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg", fetchedAt: checkedAt, status: 200, headers: {} } };
    return response(url, '<rss><channel></channel></rss>', "application/rss+xml");
  } };
  const source = fixture({ rows: { state_schools: [], pgb_vko: [], dososn_vko: [] }, photoHttp });
  const discovery = await neighborhoodAdapter.discover({ target: park }, { http: source.http, credentials: { apiKey: key } });
  const schoolRecord = discovery.records.find(record => record.externalId.endsWith(":school"))!;
  const normalized = await neighborhoodAdapter.normalize(await neighborhoodAdapter.fetch(schoolRecord));
  const school = capture(normalized);
  assert.equal(school.places.length, 1);
  const place = school.places[0]!;
  assert.equal(place.name, "Частная школа");
  assert.equal(place.address, privateSchool.address);
  assert.equal(place.photo?.url, "https://school.example.com/facade.jpg");
  assert.equal(place.photo?.publication, "external");
  assert.equal(place.photo?.rights.license, null);
  assert.match(place.photo!.identityEvidence.address.quote, /Сатпаева, 53/u);
  assert.ok(photoRequests.some(url => new URL(url).searchParams.get("q")?.includes('"сатпаева" "53"')));
  const before = photoRequests.length;
  assert.deepEqual(publicNeighborhoodPlace(place, "school", park.point!, 2000, school.observedAt), place);
  assert.equal(photoRequests.length, before, "Saved projection must never perform discovery or a model call");
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.imageCandidates, undefined, "Institution media must not enter the project gallery pipeline");
  assert.doesNotMatch(JSON.stringify(place), /PRIVATE DIRECTOR|private@example|apiKey|project_gallery|Луна/u);
  const observedAgain = structuredClone(schoolRecord);
  const observedCapture = observedAgain.data!.neighborhoodCapture as NeighborhoodCapture;
  observedCapture.places[0]!.photo!.observedAt = "2026-10-16T12:00:00.000Z";
  observedCapture.places[0]!.photo!.identityEvidence.name.contentHash = "d".repeat(64);
  const unchanged = await neighborhoodAdapter.normalize(await neighborhoodAdapter.fetch(observedAgain));
  assert.equal(unchanged.significantHash, normalized.significantHash, "Observation times and incidental source-page bytes do not make a new institutional version");
  observedCapture.places[0]!.photo!.url = "https://school.example.com/new-facade.jpg";
  observedCapture.places[0]!.photo!.imageHash = "e".repeat(64);
  const changed = await neighborhoodAdapter.normalize(await neighborhoodAdapter.fetch(observedAgain));
  assert.notEqual(changed.significantHash, normalized.significantHash, "A changed real image must be retained by ordinary immutable source versioning");
});

test("optional image transport failure never discards collected institutions or changes dataset availability", async () => {
  let photoRequests = 0;
  const { records, calls } = await collect({ photoHttp: { async request() { photoRequests += 1; throw new Error("Photo source unavailable"); } } });
  assert.ok(photoRequests > 0);
  assert.equal(calls.length, 4);
  assert.deepEqual(records.map(record => capture(record).places.length), [2, 1, 1]);
  assert.ok(records.every(record => capture(record).status === "available"));
  assert.ok(records.every(record => capture(record).places.every(place => !place.photo)));
});
