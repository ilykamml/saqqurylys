import test from "node:test";
import assert from "node:assert/strict";
import { krishaProjectsAdapter } from "./adapters/krisha-projects.js";
import { sha256 } from "./hash.js";
import type { HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";

const FETCHED_AT = "2026-10-16T10:00:00.000Z";
const ORIGIN = "https://krisha.kz";
const CITY = { id: 224, alias: "ust-kamenogorsk", name: "Усть-Каменогорск", lat: 49.9838, lon: 82.5962, zoom: 10,
  hasChildren: false, hasComplexes: true, hasStreet: false, isBigCity: true, isVisible: true, type: "city", parentId: 216, level: 3,
  osmId: 10062283, osmType: "R", parents: [{ id: 216, name: "Восточно-Казахстанская обл." }] };
const CATALOG = [
  { key: 3297, value: "Muztau", id: 20173115 },
  { key: 2745, value: "Park Line", id: 14255317 },
  { key: 2723, value: "Viva Park", id: 14199791 },
];
const URLS: Record<string, string> = {
  "20173115": `${ORIGIN}/complex/show/ust-kamenogorsk/muztau/`,
  "14255317": `${ORIGIN}/complex/show/ust-kamenogorsk/parkline/`,
  "14199791": `${ORIGIN}/complex/show/ust-kamenogorsk/vivapark/`,
};

// Reduced, authored fixtures of the observed public native shapes recorded in
// .omp/research/muztau-residential-sources/search-protocol.json. Real IDs, names,
// coordinates, document wording and sample URLs are retained; surrounding markup,
// photo dimensions and unrelated advertising text are fixture content, not a saved page.
const NATIVE_CARDS: Record<string, Record<string, unknown>> = {
  "20173115": {
    id: 20173115, name: "Muztau", region: "Усть-Каменогорск", address: "Усть-Каменогорск, ул. Казыбек би, 1/3",
    map: { lat: 49.893294065806, lon: 82.618837099786, zoom: 17 }, stateText: "Строящийся", priceSquareFrom: 420000,
    photos: [
      { src: "https://krisha-photos.kcdn.online/complex/04/0bae150137ad2f9dd5b08e22e31685836c460b/photo.jpeg", w: 1600, h: 1000 },
      { src: "https://krisha-photos.kcdn.online/complex/09/def594af4db5ae5a6da1b37d99523d3cfae529/photo.jpeg", w: 1500, h: 1000 },
    ],
    layoutsPhotos: [{ src: "https://krisha-photos.kcdn.online/webp/42/42313496-fef2-4d80-bb78-472a2b0cbe97/1-750x470.jpg", w: "750", h: "470" }],
    layouts: [{ rooms: 1, square: 46.84, price: 19672800 }],
    description: "ADVERTISING ONLY: buy today! Sales office +7 777 000 00 00. Literal }; braces and \\\"quotes\\\" stay inside JSON.",
  },
  "14255317": {
    id: 14255317, name: "Park Line", region: "Усть-Каменогорск", address: "Усть-Каменогорск, ​проспект Каныша Сатпаева, 82/9",
    map: { lat: 49.916998217123, lon: 82.619176554443, zoom: 14 }, stateText: "Строящийся", priceSquareFrom: 350000,
    photos: [{ src: "https://krisha-photos.kcdn.online/complex/00/a1d427b81e242dcb56b7ea48f850f41ff398c5/photo.jpg", w: 1440, h: 960 }],
    layoutsPhotos: [], layouts: [],
  },
  "14199791": {
    id: 14199791, name: "Viva Park", region: "Усть-Каменогорск", address: "Усть-Каменогорск, ул. Есенберлина, 94",
    map: { lat: 49.921075166444, lon: 82.61877424088, zoom: 14 }, stateText: "Сдан в эксплуатацию", priceSquareFrom: 550000,
    photos: [
      { src: "https://krisha-photos.kcdn.online/complex/05/9d59bac9ec0c3cb4154d5b9f308f29e8b66edd/photo.jpeg", w: 1600, h: 1000 },
      { src: "https://krisha-photos.kcdn.online/complex/04/c2bd8bf1678c2c8e5dbbbf38cfdac6873527c1/photo.png", w: 1200, h: 800 },
    ], layoutsPhotos: [], layouts: [],
  },
};
interface DocumentsFixture { title: string; text: string; items: string[] }
const DOCUMENTS: Record<string, DocumentsFixture> = {
  "20173115": { title: "Нет документов на ЖК", text: "У застройщика отсутствуют разрешительные документы в сфере долевого участия и жилищном строительстве на базе местного исполнительного органа", items: [] },
  "14255317": { title: "Есть документы на ЖК", text: "У застройщика присутствуют разрешительные документы в сфере долевого участия и жилищном строительстве на базе местного исполнительного органа", items: ["Разрешение МИО: KZ25PDD00004205 от 07.10.2026"] },
  "14199791": { title: "Есть документы на ЖК", text: "ЖК уже сдан в эксплуатацию — у застройщика есть все нужные документы на строительство", items: [] },
};

function received(url: string, body: string, contentType = "text/html"): HttpResult {
  return { access: { status: "available", message: "Received native response", checkedAt: FETCHED_AT, httpStatus: 200 }, document: {
    url, requestedUrl: url, body: new TextEncoder().encode(body), contentType, fetchedAt: FETCHED_AT, status: 200, headers: { "content-type": contentType },
  } };
}
function htmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function nativeSearch(entry = CATALOG[0]!, options: { city?: string; url?: string; ids?: number[]; cardId?: number; linkId?: number; regionAlias?: string } = {}): string {
  const cardId = options.cardId ?? entry.id;
  const url = options.url ?? URLS[String(entry.id)]!;
  return `<script>window.data = ${JSON.stringify({ search: { ids: options.ids ?? [entry.id], store: { regionAlias: options.regionAlias ?? CITY.alias, mapComplexId: entry.key } } })};</script>
    <div class="complex-cards--search"><div class="complex-card complex-card--not-empty complex-card--with-result"
      data-complex-id="${cardId}" data-complex-alias="${htmlAttribute(new URL(url).pathname.replace(/^\/complex\/show\//u, "").replace(/\/$/u, ""))}"
      data-name="${htmlAttribute(entry.value)}" data-complex-region="${htmlAttribute(options.city ?? CITY.name)}">
      <a class="complex-card__main-block" data-complex-id="${options.linkId ?? cardId}" href="${htmlAttribute(new URL(url).pathname)}" target="_blank"><h2>${entry.value}</h2></a>
    </div></div>`;
}
function nativeCard(value: Record<string, unknown>, url: string, docs: DocumentsFixture = DOCUMENTS[String(value.id)] ?? DOCUMENTS["20173115"]!): string {
  return `<html><head><link rel="canonical" href="${htmlAttribute(url)}"></head><body>
    <script>window.data = ${JSON.stringify({ complex: value, unrelated: { literal: "a } is not the end of the object; neither is an escaped \\\" quote" } })};
      globalThis.__krishaForeignCodeExecuted = true;</script>
    <div class="complex-docs"><div class="complex-docs__title">${docs.title}</div><div class="complex-docs__text">${docs.text}</div>
      <ul>${docs.items.map(item => `<li class="complex-docs__list-item">${item}</li>`).join("")}</ul></div>
    <aside>Unrelated promotion and contact +7 777 000 00 00</aside></body></html>`;
}

type Step = "city" | "list" | "search" | "card";
interface FixtureOptions {
  cities?: unknown;
  complexes?: unknown;
  searchHtml?: string;
  cardHtml?: string;
  finalCardUrl?: string;
  blockedStep?: Step;
  blockedAccess?: HttpResult["access"];
}
function fixture(options: FixtureOptions = {}) {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, requestOptions) {
    requests.push({ url, options: requestOptions });
    const parsed = new URL(url);
    assert.equal(parsed.origin, ORIGIN, "Only the native public host is contacted");
    const step: Step = parsed.pathname === "/region/ajaxAutocomplete" ? "city" : parsed.pathname === "/complex/ajaxGetComplexesList" ? "list" : parsed.pathname === "/complex/search" ? "search" : "card";
    if (step === options.blockedStep) return { access: options.blockedAccess ?? { status: "forbidden", message: "Native HTTP 403; collection denied", checkedAt: FETCHED_AT, httpStatus: 403 } };
    if (step === "city") return received(url, JSON.stringify(options.cities ?? [CITY]), "application/json");
    if (step === "list") return received(url, JSON.stringify(options.complexes ?? CATALOG), "application/json");
    if (step === "search") {
      const entry = CATALOG.find(row => String(row.key) === parsed.searchParams.get("mapComplexId")) ?? CATALOG[0]!;
      return received(url, options.searchHtml ?? nativeSearch(entry));
    }
    const entry = CATALOG.find(row => URLS[String(row.id)] === url) ?? CATALOG[0]!;
    const result = received(url, options.cardHtml ?? nativeCard(NATIVE_CARDS[String(entry.id)]!, url));
    if (options.finalCardUrl) result.document!.url = options.finalCardUrl;
    return result;
  } };
  return { http, requests };
}
function target(entry = CATALOG[0]!): SourceTarget {
  return { projectId: `internal-project-${entry.id}`, projectName: `ЖК «${entry.value.toUpperCase()}»`, city: "Өскемен", address: "Официальный ранее установленный адрес, 7" };
}

test("Krisha discovers an ordinary name and city without a URL and follows native IDs, not a guessed slug", async () => {
  const protocol = fixture();
  const requestedTarget = { ...target(), projectName: "МЖК «MUZ TAU»", city: "Оскемен" };
  const signal = new AbortController().signal;
  const context = { http: protocol.http, signal, credentials: { cookie: "must-not-be-sent" } };
  const discovered = await krishaProjectsAdapter.discover({ target: requestedTarget, limit: 30 }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records.length, 1);
  assert.equal(discovered.nextCursor, undefined);
  const record = discovered.records[0]!;
  assert.equal(record.externalId, "20173115");
  assert.equal(record.url, URLS["20173115"]);
  assert.equal(record.document, undefined, "The search document is never passed off as the real card");
  assert.deepEqual(record.data?.target, requestedTarget, "Query context remains private context, not native evidence");
  const fetched = await krishaProjectsAdapter.fetch(record, context);
  assert.equal(fetched.access.status, "available");
  const normalized = await krishaProjectsAdapter.normalize(fetched, context);
  assert.deepEqual(protocol.requests.map(request => new URL(request.url).pathname), [
    "/region/ajaxAutocomplete", "/complex/ajaxGetComplexesList", "/complex/search", "/complex/show/ust-kamenogorsk/muztau/",
  ]);
  assert.equal(new URL(protocol.requests[0]!.url).searchParams.get("query"), "Усть-Каменогорск", "City aliases query the canonical city name, not an unverified transliteration");
  assert.equal(new URL(protocol.requests[1]!.url).searchParams.get("regionAlias"), "ust-kamenogorsk");
  assert.deepEqual([...new URL(protocol.requests[2]!.url).searchParams.entries()], [["regionAlias", "ust-kamenogorsk"], ["mapComplexId", "3297"]]);
  for (const request of protocol.requests) {
    assert.equal(request.options?.method ?? "GET", "GET");
    assert.deepEqual(request.options?.allowedHosts, ["krisha.kz", "www.krisha.kz"]);
    assert.equal(request.options?.signal, signal);
    assert.ok(request.options?.limits?.maxBytes && request.options.limits.maxBytes <= 2 * 1024 * 1024);
    assert.equal(request.options?.authentication, undefined, "No authentication, cookies or block bypass is attempted");
  }
  assert.equal(protocol.requests[0]!.options?.headers?.["x-requested-with"], "XMLHttpRequest");
  assert.equal(protocol.requests[1]!.options?.headers?.["x-requested-with"], "XMLHttpRequest");
  assert.equal(normalized.sourceId, "krisha-projects");
  assert.equal(normalized.kind, "project");
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.identity?.method, "programmatic");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: requestedTarget.projectId });
  assert.ok(normalized.identity!.evidence.some(evidence => evidence.sourceUrl.includes("ajaxGetComplexesList") && evidence.quote?.includes('"id":20173115')));
  assert.ok(normalized.identity!.evidence.some(evidence => evidence.locator.includes("complex-card") && evidence.quote === "/complex/show/ust-kamenogorsk/muztau/"));
  assert.ok(normalized.identity!.evidence.some(evidence => evidence.locator === "json:window.data.complex.region" && evidence.quote === "Усть-Каменогорск"));
  assert.equal(normalized.rawHash, sha256(fetched.document!.body));
  assert.equal(normalized.metadata.nativeIdentityVerified, true);
  assert.deepEqual(normalized.geometries.map(geometry => ({ kind: geometry.kind, geometry: geometry.geometry, accuracy: geometry.accuracy, crs: geometry.crs })), [
    { kind: "project_point", geometry: { type: "Point", coordinates: [82.618837099786, 49.893294065806] }, accuracy: "source_reported", crs: "EPSG:4326" },
  ]);
  assert.equal(normalized.project?.externalCityId, "224");
  assert.equal(normalized.project?.stage, "construction");
  assert.equal(normalized.imageCandidates?.length, 2);
  assert.equal(normalized.imageCandidates?.[0]?.width, 1600);
  assert.equal(normalized.imageCandidates?.[0]?.height, 1000);
  assert.ok(normalized.imageCandidates?.every(image => image.placement === "project_gallery" && image.provenance.sourceUrl === record.url && image.provenance.locator.includes(".photos[")));
  assert.equal(normalized.imageCandidates?.some(image => image.url.includes("42313496-fef2-4d80-bb78-472a2b0cbe97")), false, "Native layouts are not facade photos");
  assert.equal(normalized.project?.address, "Усть-Каменогорск, ул. Казыбек би, 1/3");
  assert.equal(record.data?.target && (record.data.target as SourceTarget).address, requestedTarget.address, "The adapter does not mutate the previously established address");
  const reported = normalized.metadata.sourceReported as Record<string, unknown>;
  assert.deepEqual(reported.layoutsPhotos, NATIVE_CARDS["20173115"]!.layoutsPhotos);
  assert.equal(reported.description, NATIVE_CARDS["20173115"]!.description, "The native original is retained separately from publishable facts");
  assert.doesNotMatch(normalized.text, /ADVERTISING ONLY|Sales office|Unrelated promotion|777 000/u);
  const projection = normalized.metadata.publicProjection as { kind: string; text: string; provenance: unknown[] };
  assert.equal(projection.kind, "facts");
  const facts = JSON.parse(projection.text) as Record<string, unknown>;
  assert.equal(facts.nativeId, 20173115);
  assert.equal(facts.priceSquareFrom, 420000);
  assert.deepEqual(facts.documents, { sourceBadge: "Нет документов на ЖК", sourceItems: [], independentLegalVerification: false });
  assert.equal(facts.description, undefined);
  assert.equal(facts.photos, undefined);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.independentLegalVerification, false);
  assert.doesNotMatch(normalized.text, /разрешени[ея]\s+не\s+выдан|незаконн/iu, "A source badge is not turned into an independent legal conclusion");
});

test("Krisha protocol also resolves an arbitrary catalog entry and city alias without a developer or slug whitelist", async () => {
  const city = { ...CITY, id: 987, alias: "semey", name: "Семей" };
  const entry = { key: 6123, value: "Harbor Garden 7", id: 81234567 };
  const url = `${ORIGIN}/complex/show/semey/native-published-alias-not-name/`;
  const card = { ...NATIVE_CARDS["20173115"], id: entry.id, name: entry.value, region: "Семей", address: "Семей, ул. Тестовая, 1" };
  const protocol = fixture({ cities: [{ ...CITY, id: 1, name: "Семейский район", type: "district" }, city], complexes: [{ key: 1, id: 2, value: "Harbor Garden 70" }, entry],
    searchHtml: nativeSearch(entry, { city: city.name, regionAlias: city.alias, url }), cardHtml: nativeCard(card, url) });
  const discovered = await krishaProjectsAdapter.discover({ query: "ЖК Harbor-Garden 7", region: { name: "Semey" } }, { http: protocol.http });
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => [record.externalId, record.url]), [[String(entry.id), url]]);
  const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
  assert.equal(fetched.access.status, "available");
  const normalized = await krishaProjectsAdapter.normalize(fetched);
  assert.equal(new URL(protocol.requests[1]!.url).searchParams.get("regionAlias"), "semey");
  assert.equal(new URL(protocol.requests[2]!.url).searchParams.get("mapComplexId"), "6123");
  assert.equal(normalized.identity?.status, "ambiguous", "A native card alone does not invent an internal project binding");
  assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.externalId, "81234567");
});

test("observed Viva Park and Park Line shapes retain document attribution without manufacturing permits", async t => {
  for (const [id, expectedStage, expectedPoint] of [
    ["14199791", "commissioned", [82.61877424088, 49.921075166444]],
    ["14255317", "construction", [82.619176554443, 49.916998217123]],
  ] as const) await t.test(id, async () => {
    const entry = CATALOG.find(row => String(row.id) === id)!;
    const protocol = fixture();
    const discovered = await krishaProjectsAdapter.discover({ target: target(entry) }, { http: protocol.http });
    assert.equal(discovered.access.status, "available");
    assert.equal(discovered.records[0]?.url, URLS[id], "The canonical alias comes from the native result even when it removes spaces from the name");
    const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
    assert.equal(fetched.access.status, "available");
    const normalized = await krishaProjectsAdapter.normalize(fetched);
    assert.equal(normalized.identity?.status, "matched");
    assert.equal(normalized.project?.stage, expectedStage);
    assert.deepEqual(normalized.geometries[0]?.geometry.coordinates, expectedPoint);
    assert.ok(normalized.geometries.every(geometry => geometry.kind === "project_point"));
    assert.equal(normalized.imageCandidates?.length, id === "14199791" ? 2 : 1);
    const reported = normalized.metadata.sourceReported as { documents: DocumentsFixture };
    assert.deepEqual(reported.documents, DOCUMENTS[id]);
    const projection = normalized.metadata.publicProjection as { text: string; provenance: { locator: string; quote?: string }[] };
    const facts = JSON.parse(projection.text) as { documents: { sourceItems: string[]; independentLegalVerification: boolean } };
    assert.deepEqual(facts.documents.sourceItems, DOCUMENTS[id]!.items);
    assert.equal(facts.documents.independentLegalVerification, false);
    assert.equal(projection.provenance.some(item => item.locator.includes("complex-docs__text")), false);
    assert.deepEqual(normalized.dates, [], "A displayed permit date is not silently promoted into an official permit event");
    assert.equal(normalized.metadata.officialPermit, undefined);
    if (id === "14255317") {
      assert.match(projection.text, /KZ25PDD00004205/u);
      assert.ok(normalized.provenance.some(item => item.locator.includes("complex-docs__list-item") && item.quote?.includes("07.10.2026")));
      assert.ok(projection.provenance.some(item => item.locator.includes("complex-docs__list-item") && item.quote?.includes("KZ25PDD00004205")), "Published document numbers retain their native DOM citation");
      assert.match(normalized.text, /Реквизиты по Krisha \(не самостоятельная юридическая проверка\)/u);
    } else {
      assert.match(reported.documents.text, /есть все нужные документы/u);
      assert.doesNotMatch(projection.text, /есть все нужные документы/u, "The publisher's legal assurance stays in sourceReported, not the factual projection");
    }
  });
});

test("fetched ID, city, name and canonical are rechecked before a project can be confirmed", async t => {
  for (const [label, change, canonical] of [
    ["different native ID", { id: 20173116 }, URLS["20173115"]!],
    ["different city", { region: "Астана" }, URLS["20173115"]!],
    ["different phase", { name: "Muztau 2" }, URLS["20173115"]!],
    ["different canonical", {}, URLS["14199791"]!],
  ] as const) await t.test(label, async () => {
    const protocol = fixture({ cardHtml: nativeCard({ ...NATIVE_CARDS["20173115"], ...change }, canonical) });
    const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
    assert.equal(discovered.access.status, "available");
    const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
    assert.equal(fetched.access.status, "not_found");
    assert.ok(fetched.document?.body.length, "Even a mismatching native original remains available for provenance/storage");
    await assert.rejects(krishaProjectsAdapter.normalize(fetched), /Cannot normalize source access state not_found/u);
    assert.equal(protocol.requests.length, 4);
  });
  const redirected = fixture({ finalCardUrl: URLS["14199791"] });
  const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: redirected.http });
  const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: redirected.http });
  assert.equal(fetched.access.status, "not_found", "A same-host redirect is not authority to bind a different canonical object");
});

test("normalization re-reads original JSON instead of trusting a forged or stale fetched payload", async () => {
  const protocol = fixture();
  const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
  const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
  const normalized = await krishaProjectsAdapter.normalize({ ...fetched, payload: { id: 1, name: "Unrelated payload" } });
  assert.equal(normalized.externalId, "20173115");
  const changedOriginal = { ...fetched, document: { ...fetched.document!, body: new TextEncoder().encode(nativeCard({ ...NATIVE_CARDS["20173115"], id: 123456 }, URLS["20173115"]!)) } };
  await assert.rejects(krishaProjectsAdapter.normalize(changedOriginal), /возвращенные ID, имя или город/u);
  const changedTarget = { ...fetched.record, data: { ...fetched.record.data, target: { ...target(), city: "Астана" } } };
  const rejected = await krishaProjectsAdapter.fetch(changedTarget, { http: protocol.http });
  assert.equal(rejected.access.status, "not_found");
  assert.equal(protocol.requests.length, 4, "A changed target cannot spend a fresh card request on incompatible native discovery");
});

test("ambiguous names, foreign cities and other phases do not choose an arbitrary catalog result", async t => {
  const cases: { label: string; options: FixtureOptions; status: string; requests: number }[] = [
    { label: "duplicate normalized name", options: { complexes: [CATALOG[0], { key: 9001, id: 29999999, value: "Muz-Tau" }] }, status: "needs_user_action", requests: 2 },
    { label: "only a different phase", options: { complexes: [{ key: 9001, id: 29999999, value: "Muztau 2" }] }, status: "not_found", requests: 2 },
    { label: "only a different city", options: { cities: [{ ...CITY, id: 1, alias: "astana", name: "Астана" }] }, status: "not_found", requests: 1 },
    { label: "ambiguous exact city aliases", options: { cities: [CITY, { ...CITY, id: 225, alias: "oskemen", name: "Өскемен" }] }, status: "needs_user_action", requests: 1 },
    { label: "search returned a different native ID", options: { searchHtml: nativeSearch(CATALOG[1]!) }, status: "not_found", requests: 3 },
    { label: "search native ID has a foreign city", options: { searchHtml: nativeSearch(CATALOG[0], { city: "Астана" }) }, status: "not_found", requests: 3 },
  ];
  for (const scenario of cases) await t.test(scenario.label, async () => {
    const protocol = fixture(scenario.options);
    const result = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
    assert.equal(result.access.status, scenario.status);
    assert.deepEqual(result.records, []);
    assert.equal(protocol.requests.length, scenario.requests);
  });
});

test("network restrictions retain their actual access state and never masquerade as an empty native registry", async t => {
  for (const [index, step] of (["city", "list", "search", "card"] as const).entries()) await t.test(step, async () => {
    const blockedAccess: HttpResult["access"] = { status: index % 2 ? "rate_limited" : "forbidden", message: "Collection denied by the native host", checkedAt: FETCHED_AT,
      httpStatus: index % 2 ? 429 : 403, ...(index % 2 ? { retryAfterSeconds: 120 } : {}) };
    const protocol = fixture({ blockedStep: step, blockedAccess });
    const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
    if (step === "card") {
      assert.equal(discovered.access.status, "available");
      const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
      assert.deepEqual(fetched.access, blockedAccess);
      await assert.rejects(krishaProjectsAdapter.normalize(fetched), /Cannot normalize/u);
    } else {
      assert.deepEqual(discovered.access, blockedAccess);
      assert.deepEqual(discovered.records, []);
    }
    assert.equal(protocol.requests.length, index + 1, "No retries, alternate slugs or protection bypass follow a block");
  });
});

test("genuine no-match arrays and broken native structures have different outcomes", async t => {
  for (const [label, options, status] of [
    ["empty city autocomplete", { cities: [] }, "not_found"],
    ["empty complex registry", { complexes: [] }, "not_found"],
    ["empty filtered native results", { searchHtml: '<script>window.data = {"search":{"ids":[]}};</script><div class="complex-cards--search"></div>' }, "not_found"],
    ["wrapped instead of native array", { complexes: { data: CATALOG } }, "error"],
    ["missing native list ID", { complexes: [{ key: 3297, value: "Muztau" }] }, "error"],
    ["markup changed", { searchHtml: "<h1>200 OK but a different site structure</h1>" }, "error"],
    ["IDs without corresponding markup", { searchHtml: '<script>window.data = {"search":{"ids":[20173115]}};</script>' }, "error"],
    ["native link ID disagrees", { searchHtml: nativeSearch(CATALOG[0], { linkId: 14199791 }) }, "error"],
  ] as const) await t.test(label, async () => {
    const protocol = fixture(options);
    const result = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
    assert.equal(result.access.status, status);
    assert.deepEqual(result.records, []);
  });
});

test("native JSON parsing handles quoted braces and never executes foreign scripts or expression payloads", async () => {
  const globals = globalThis as typeof globalThis & { __krishaForeignCodeExecuted?: boolean };
  delete globals.__krishaForeignCodeExecuted;
  const protocol = fixture();
  const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
  const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
  assert.equal(fetched.access.status, "available");
  const normalized = await krishaProjectsAdapter.normalize(fetched);
  assert.match(String((normalized.metadata.sourceReported as Record<string, unknown>).description), /Literal \}; braces/u);
  assert.equal(globals.__krishaForeignCodeExecuted, undefined);
  const expression = fixture({ cardHtml: `<script>window.data = (() => { globalThis.__krishaForeignCodeExecuted = true; return ${JSON.stringify({ complex: NATIVE_CARDS["20173115"] })}; })();</script>` });
  const expressionDiscovery = await krishaProjectsAdapter.discover({ target: target() }, { http: expression.http });
  const expressionFetch = await krishaProjectsAdapter.fetch(expressionDiscovery.records[0]!, { http: expression.http });
  assert.equal(expressionFetch.access.status, "error");
  assert.equal(globals.__krishaForeignCodeExecuted, undefined);
  const duplicate = fixture({ cardHtml: `${nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!)}<script>window.data = ${JSON.stringify({ complex: NATIVE_CARDS["14199791"] })};</script>` });
  const duplicateDiscovery = await krishaProjectsAdapter.discover({ target: target() }, { http: duplicate.http });
  assert.equal((await krishaProjectsAdapter.fetch(duplicateDiscovery.records[0]!, { http: duplicate.http })).access.status, "error");
});

test("gallery selection excludes layouts, unsafe sources and duplicates, while preserving native plan types", async () => {
  const native = NATIVE_CARDS["20173115"]!;
  const photos = native.photos as { src: string; w: number; h: number }[];
  const plans = native.layoutsPhotos as { src: string; w: string; h: string }[];
  const card = { ...native, photos: [...photos, photos[0], { src: plans[0]!.src, w: 750, h: 470 }, { src: "http://127.0.0.1/private.jpg", w: 500, h: 500 }, { src: "javascript:alert(1)", w: 500, h: 500 }] };
  const protocol = fixture({ cardHtml: nativeCard(card, URLS["20173115"]!) });
  const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
  const normalized = await krishaProjectsAdapter.normalize(await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http }));
  assert.deepEqual(normalized.imageCandidates?.map(image => image.url), photos.map(photo => photo.src));
  assert.deepEqual((normalized.metadata.sourceReported as Record<string, unknown>).layoutsPhotos, plans);
  assert.equal(typeof plans[0]!.w, "string");
  assert.equal(protocol.requests.length, 4, "No image or plan network requests happen during discovery/normalization");
});

test("invalid coordinate types do not create a coerced, reversed or cadastral geometry", async t => {
  for (const map of [{ lat: "49.893294", lon: "82.618837" }, { lat: 91, lon: 82 }, { lat: null, lon: null }, {}]) await t.test(JSON.stringify(map), async () => {
    const protocol = fixture({ cardHtml: nativeCard({ ...NATIVE_CARDS["20173115"], map }, URLS["20173115"]!) });
    const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
    const normalized = await krishaProjectsAdapter.normalize(await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http }));
    assert.deepEqual(normalized.geometries, []);
    assert.deepEqual((normalized.metadata.sourceReported as Record<string, unknown>).map, map);
    assert.ok(normalized.warnings.some(warning => warning.includes("map.lat/map.lon")));
  });
});

test("bounded discovery rejects oversized native arrays and requires a native discovery lineage before fetching", async t => {
  for (const [label, options, requests] of [
    ["cities", { cities: Array.from({ length: 1001 }, () => CITY) }, 1],
    ["complexes", { complexes: Array.from({ length: 5001 }, () => CATALOG[0]) }, 2],
  ] as const) await t.test(label, async () => {
    const protocol = fixture(options);
    const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
    assert.equal(discovered.access.status, "error");
    assert.deepEqual(discovered.records, []);
    assert.equal(protocol.requests.length, requests);
  });
  const protocol = fixture();
  const direct = await krishaProjectsAdapter.fetch({ externalId: "20173115", url: URLS["20173115"]!, data: { target: target() } }, { http: protocol.http });
  assert.equal(direct.access.status, "needs_configuration");
  assert.deepEqual(protocol.requests, [], "A supplied or guessed URL cannot replace native ID/canonical discovery");
  const noCity = await krishaProjectsAdapter.discover({ query: "Muztau" }, { http: protocol.http });
  assert.equal(noCity.access.status, "needs_configuration");
  assert.deepEqual(protocol.requests, []);
});

test("hashes preserve native fact changes but ignore unrelated page boilerplate", async () => {
  const protocol = fixture();
  const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
  const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
  const first = await krishaProjectsAdapter.normalize(fetched);
  const boilerplate = await krishaProjectsAdapter.normalize({ ...fetched, document: { ...fetched.document!, body: new TextEncoder().encode(`${new TextDecoder().decode(fetched.document!.body)}<!-- unrelated new footer -->`) } });
  assert.notEqual(first.rawHash, boilerplate.rawHash);
  assert.equal(first.normalizedHash, boilerplate.normalizedHash);
  assert.equal(first.significantHash, boilerplate.significantHash);
  const changedPrice = await krishaProjectsAdapter.normalize({ ...fetched, document: { ...fetched.document!, body: new TextEncoder().encode(nativeCard({ ...NATIVE_CARDS["20173115"], priceSquareFrom: 430000 }, URLS["20173115"]!)) } });
  assert.notEqual(first.normalizedHash, changedPrice.normalizedHash);
  assert.notEqual(first.significantHash, changedPrice.significantHash);
  assert.equal(protocol.requests.length, 4);
});
