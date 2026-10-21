import test from "node:test";
import assert from "node:assert/strict";
import { deriveVerifiedOfferFactors } from "../../analysis-contracts/src/offer-factors.js";
import { krishaProjectsAdapter } from "./adapters/krisha-projects.js";
import { canonicalJson, sha256 } from "./hash.js";
import type { HttpClient, HttpRequestOptions, HttpResult, NormalizedSourceRecord, Provenance, SourceRecord, SourceTarget } from "./types.js";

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
// .omp/research/muztau-residential-sources/search-protocol.json and immutable
// material-10f2a0ee144612e2c691d6ea52ffee9b (native fields and parameter/sidebar text).
// Surrounding markup, photo dimensions and advertising text are fixture content.
const NATIVE_CARDS: Record<string, Record<string, unknown>> = {
  "20173115": {
    id: 20173115, name: "Muztau", region: "Усть-Каменогорск", address: "Усть-Каменогорск, ул. Казыбек би, 1/3",
    map: { lat: 49.893294065806, lon: 82.618837099786, zoom: 17 }, stateText: "Строящийся", priceSquareFrom: 420000,
    photos: [
      { src: "https://krisha-photos.kcdn.online/complex/04/0bae150137ad2f9dd5b08e22e31685836c460b/photo.jpeg", w: 1600, h: 1000 },
      { src: "https://krisha-photos.kcdn.online/complex/09/def594af4db5ae5a6da1b37d99523d3cfae529/photo.jpeg", w: 1500, h: 1000 },
    ],
    layoutsPhotos: [{ src: "https://krisha-photos.kcdn.online/webp/42/42313496-fef2-4d80-bb78-472a2b0cbe97/1-750x470.jpg", w: "750", h: "470" }],
    layouts: [
      { rooms: 4, square: 143.57, price: 60299400 }, { rooms: 4, square: 114.8, price: 48216000 },
      { rooms: 3, square: 113.16, price: 47527200 }, { rooms: 3, square: 98.49, price: 41365800 },
      { rooms: 3, square: 98.35, price: 41307000 }, { rooms: 3, square: 98.13, price: 41214600 },
      { rooms: 2, square: 73.94, price: 31054800 }, { rooms: 2, square: 58.68, price: 24645600 },
      { rooms: 2, square: 55.84, price: 23452800 }, { rooms: 2, square: 52.31, price: 21970200 },
      { rooms: 1, square: 46.84, price: 19672800 },
    ],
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
interface ParameterFixture { key: string; label: string; value: string }
const PARAMETERS: ParameterFixture[] = [
  { key: "housingClass", label: "Класс жилья", value: "бизнес" },
  { key: "count.of.floors", label: "Этажность", value: "9 этажей" },
  { key: "ceilings.height", label: "Высота потолков", value: "3 м" },
  { key: "home.type", label: "Тип дома", value: "кирпичный" },
  { key: "facing.type", label: "Отделка", value: "предчистовая" },
  { key: "count.of.apartments", label: "Количество квартир", value: "85" },
  { key: "parking", label: "Паркинг", value: "подземный" },
  { key: "heating", label: "Отопление", value: "центральное" },
  { key: "lifts", label: "Лифт", value: "пассажирский" },
];
interface CardDomOptions { parameters?: ParameterFixture[]; completion?: string | null; developer?: string; extraHtml?: string; contentHtml?: string; descriptionHtml?: string }
interface ProjectedDomFact { key?: string; label: string; value: string; provenance: Provenance[] }
interface ProjectedRange { min: number; max: number; unit: string; sampleCount: number; provenance: Provenance[] }
interface ProjectedFacts {
  parameters?: ProjectedDomFact[];
  completion?: ProjectedDomFact;
  developer?: ProjectedDomFact;
  layouts?: { sourceRowCount: number; square?: ProjectedRange; rooms?: ProjectedRange; price?: ProjectedRange };
  documents: { sourceBadge: string | null; sourceItems: string[] };
  paymentOffer?: { quote: string; provenance: Provenance };
}
function projectedFacts(normalized: NormalizedSourceRecord): ProjectedFacts {
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "text" in projection && typeof projection.text === "string");
  return JSON.parse(projection.text) as ProjectedFacts;
}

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
function parameterMarkup(parameters: ParameterFixture[]): string {
  return `<div id="parameters" class="complex-parameters">${parameters.map(parameter => `<dl class="complex-parameters__block">
    <dt class="complex-parameters__block-title" data-name="${htmlAttribute(parameter.key)}">${htmlAttribute(parameter.label)}</dt>
    <dd class="complex-parameters__block-text">${htmlAttribute(parameter.value)}</dd></dl>`).join("")}</div>`;
}
function completionMarkup(value: string): string {
  return `<div class="complex__sidebar-info" data-name="deadline"><div class="complex__sidebar-info-label">
    <span class="complex__sidebar-info-title">Срок сдачи</span></div><p class="complex__sidebar-info-text">${htmlAttribute(value)}</p></div>`;
}
function nativeCard(value: Record<string, unknown>, url: string, docs: DocumentsFixture = DOCUMENTS[String(value.id)] ?? DOCUMENTS["20173115"]!, options: CardDomOptions = {}): string {
  const parameters = options.parameters ?? (value.id === 20173115 ? PARAMETERS : []);
  const completion = options.completion === undefined ? (value.id === 20173115 ? "II квартал 2026 г." : null) : options.completion;
  return `<html><head><link rel="canonical" href="${htmlAttribute(url)}"></head><body>
    <script>window.data = ${JSON.stringify({ complex: value, unrelated: { literal: "a } is not the end of the object; neither is an escaped \\\" quote" } })};
      globalThis.__krishaForeignCodeExecuted = true;</script>
    <div class="offer__content"><div class="complex-docs"><div class="complex-docs__title">${docs.title}</div><div class="complex-docs__text">${docs.text}</div>
      <ul>${docs.items.map(item => `<li class="complex-docs__list-item">${item}</li>`).join("")}</ul></div>
    ${parameterMarkup(parameters)}${options.contentHtml ?? ""}${options.descriptionHtml === undefined ? "" :
      `<div class="offer__description"><div class="text"><div class="a-text complex-text">${options.descriptionHtml}</div></div></div>`}</div>
    <div class="offer__sidebar"><div class="complex__short-description">${completion ? completionMarkup(completion) : ""}${options.developer ? `<div class="complex__sidebar-info"><div class="complex__sidebar-info-label"><span class="complex__sidebar-info-title">Застройщик</span></div><p class="complex__sidebar-info-text">${htmlAttribute(options.developer)}</p></div>` : ""}</div></div>
    ${options.extraHtml ?? ""}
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
async function normalizeCard(cardHtml: string): Promise<NormalizedSourceRecord> {
  const protocol = fixture({ cardHtml });
  const discovered = await krishaProjectsAdapter.discover({ target: target() }, { http: protocol.http });
  assert.equal(discovered.access.status, "available");
  const fetched = await krishaProjectsAdapter.fetch(discovered.records[0]!, { http: protocol.http });
  assert.equal(fetched.access.status, "available");
  return krishaProjectsAdapter.normalize(fetched);
}

test("6104 native developer is a quoted source claim with no invented BIN, even without a completion field", async () => {
  const original = NATIVE_CARDS["20173115"]!, url = URLS["20173115"]!;
  const normalized = await normalizeCard(nativeCard(original, url, undefined, { completion: null, developer: "ATQ corporate" }));
  const developer = projectedFacts(normalized).developer!;
  assert.equal(developer.value, "ATQ corporate");
  assert.equal(developer.provenance[1]?.sourceUrl, url);
  assert.equal(developer.provenance[1]?.quote, "ATQ corporate");
  assert.match(developer.provenance[1]!.locator, /^html:\.offer__sidebar \.complex__short-description \.complex__sidebar-info:nth-child\(1\) \.complex__sidebar-info-text$/u);
  assert.deepEqual(normalized.participants, [{ name: "ATQ corporate", bin: null, role: "developer", provenance: developer.provenance[1] }]);
  assert.deepEqual(normalized.metadata.namedParticipants, normalized.participants);
  assert.ok(normalized.text.includes("Застройщик по Krisha: ATQ corporate"));
  assert.equal(normalized.identity?.status, "matched", "The developer claim does not replace the native project identity proof");
  const changed = await normalizeCard(nativeCard(original, url, undefined, { completion: null, developer: "Другой застройщик" }));
  assert.notEqual(normalized.normalizedHash, changed.normalizedHash);
  assert.notEqual(normalized.significantHash, changed.significantHash);
  const footer = await normalizeCard(nativeCard(original, url, undefined, { completion: null,
    extraHtml: '<footer><span class="complex__sidebar-info-title">Застройщик</span><p class="complex__sidebar-info-text">ATQ corporate</p></footer>' }));
  assert.deepEqual(footer.participants, [], "A footer or neighboring card cannot claim the current project's developer");
});

test("regional discovery needs only city and limit and resumes stable native IDs despite index reordering", async () => {
  const first = fixture();
  const found = await krishaProjectsAdapter.discover({ region: { id: "oskemen", name: "Оскемен" }, limit: 1 }, { http: first.http });
  assert.equal(found.access.status, "available");
  assert.deepEqual(found.records.map(record => record.externalId), ["14199791"]);
  assert.equal(found.nextCursor, "krisha:224:14199791");
  assert.equal(found.records[0]?.data?.regionalDiscovery, true);
  assert.deepEqual(found.records[0]?.data?.target, { projectName: "Viva Park", city: "Оскемен" });
  const fetched = await krishaProjectsAdapter.fetch(found.records[0]!, { http: first.http });
  assert.equal(fetched.access.status, "available");
  assert.equal((await krishaProjectsAdapter.normalize(fetched)).project?.name, "Viva Park");
  assert.equal(first.requests.length, 4, "Two native indexes, one selected search, one real project card");
  const second = fixture({ complexes: [...CATALOG].reverse() });
  const resumed = await krishaProjectsAdapter.discover({ region: { name: "Өскемен" }, limit: 1, cursor: found.nextCursor }, { http: second.http });
  assert.deepEqual(resumed.records.map(record => record.externalId), ["14255317"]);
  assert.equal(resumed.nextCursor, "krisha:224:14255317");
  const last = await krishaProjectsAdapter.discover({ region: { name: "Оскемен" }, limit: 1, cursor: resumed.nextCursor }, { http: second.http });
  assert.deepEqual(last.records.map(record => record.externalId), ["20173115"]);
  assert.equal(last.nextCursor, undefined);
});

test("native legacy city aliases keep their observed URL and still require the same ID, name and city", async () => {
  const entry = CATALOG[2]!;
  const url = URLS[String(entry.id)]!.replace("/ust-kamenogorsk/", "/ustkamenogorsk/");
  for (const input of [{ region: { name: "Оскемен" }, limit: 1 }, { target: target(entry) }]) {
    const protocol = fixture({ searchHtml: nativeSearch(entry, { url }), cardHtml: nativeCard(NATIVE_CARDS[String(entry.id)]!, url) });
    const found = await krishaProjectsAdapter.discover(input, { http: protocol.http });
    assert.equal(found.access.status, "available");
    assert.equal(found.records[0]?.url, url);
    const fetched = await krishaProjectsAdapter.fetch(found.records[0]!, { http: protocol.http });
    assert.equal(fetched.access.status, "available");
    assert.equal((await krishaProjectsAdapter.normalize(fetched)).project?.name, entry.value);
  }
  const foreign = fixture({ searchHtml: nativeSearch(entry, { url: url.replace("/ustkamenogorsk/", "/almaty/") }) });
  assert.deepEqual((await krishaProjectsAdapter.discover({ region: { name: "Оскемен" }, limit: 1 }, { http: foreign.http })).records, []);
});

test("regional native discovery rejects foreign cities, ordinary apartment listings and cross-city cursors", async () => {
  for (const searchHtml of [
    nativeSearch(CATALOG[2], { city: "Алматы" }),
    nativeSearch(CATALOG[2], { url: `${ORIGIN}/a/show/123456789` }),
  ]) {
    const protocol = fixture({ searchHtml });
    const result = await krishaProjectsAdapter.discover({ region: { name: "Оскемен" }, limit: 1 }, { http: protocol.http });
    assert.notEqual(result.access.status, "available");
    assert.deepEqual(result.records, []);
  }
  const protocol = fixture();
  const wrongCursor = await krishaProjectsAdapter.discover({ region: { name: "Оскемен" }, limit: 1, cursor: "krisha:2:14199791" }, { http: protocol.http });
  assert.equal(wrongCursor.access.status, "error");
  assert.deepEqual(wrongCursor.records, []);
  assert.equal(protocol.requests.length, 2);
});

test("Krisha discovers an ordinary name and city without a URL and follows native IDs, not a guessed slug", async () => {
  const protocol = fixture();
  const requestedTarget = { ...target(), projectName: "МЖК «MUZ TAU»", city: "Оскемен" };
  const signal = new AbortController().signal;
  const context = { http: protocol.http, signal, credentials: { cookie: "must-not-be-sent" } };
  const discovered = await krishaProjectsAdapter.discover({ target: requestedTarget, limit: 30 }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records.length, 1);
  assert.ok(discovered.nextCursor?.startsWith("krisha-sales:"), "Targeted discovery retains a separate apartment-sales phase");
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
  assert.deepEqual(facts.documents, { sourceBadge: "Нет документов на ЖК", sourceItems: [] });
  assert.equal(facts.description, undefined);
  assert.equal(facts.photos, undefined);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(Object.hasOwn(normalized.metadata, "independentLegalVerification"), false);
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
    const facts = JSON.parse(projection.text) as ProjectedFacts;
    assert.deepEqual(facts.documents.sourceItems, DOCUMENTS[id]!.items);
    assert.equal(facts.parameters, undefined);
    assert.equal(facts.completion, undefined);
    assert.equal(facts.layouts, undefined);
    assert.equal(projection.provenance.some(item => item.locator.includes("complex-docs__text")), false);
    assert.deepEqual(normalized.dates, [], "A displayed permit date is not silently promoted into an official permit event");
    assert.equal(normalized.metadata.officialPermit, undefined);
    if (id === "14255317") {
      assert.match(projection.text, /KZ25PDD00004205/u);
      assert.ok(normalized.provenance.some(item => item.locator.includes("complex-docs__list-item") && item.quote?.includes("07.10.2026")));
      assert.ok(projection.provenance.some(item => item.locator.includes("complex-docs__list-item") && item.quote?.includes("KZ25PDD00004205")), "Published document numbers retain their native DOM citation");
      assert.ok(normalized.text.includes(DOCUMENTS[id]!.items[0]!));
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

test("native MUZTAU structural facts retain their source labels, values and DOM citations with bounded layout ranges", async () => {
  const normalized = await normalizeCard(nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!));
  const facts = projectedFacts(normalized);
  assert.deepEqual(facts.parameters?.map(({ key, label, value }) => ({ key, label, value })), PARAMETERS);
  for (const fact of facts.parameters ?? []) {
    assert.deepEqual(fact.provenance.map(entry => entry.quote), [fact.label, fact.value]);
    assert.ok(fact.provenance.every(entry => entry.sourceUrl === URLS["20173115"] && entry.locator.includes(".offer__content > .complex-parameters") && entry.locator.includes(`dt[data-name="${fact.key}"]`)));
    assert.ok(normalized.text.includes(fact.label) && normalized.text.includes(fact.value));
  }
  assert.equal(facts.completion?.label, "Срок сдачи");
  assert.equal(facts.completion?.value, "II квартал 2026 г.");
  assert.deepEqual(normalized.dates.map(({ kind, value, precision, provenance }) => ({ kind, value, precision, quote: provenance.quote })), [
    { kind: "planned_completion", value: "2026-Q2", precision: "quarter", quote: "II квартал 2026 г." },
  ]);
  assert.ok(normalized.dates[0]!.provenance.locator.includes(".offer__sidebar .complex__short-description"));
  assert.equal(facts.layouts?.sourceRowCount, 11);
  for (const [key, min, max, unit] of [["square", 46.84, 143.57, "m2"], ["rooms", 1, 4, "room"], ["price", 19672800, 60299400, "KZT"]] as const) {
    const range: NonNullable<typeof facts.layouts>["square"] = facts.layouts?.[key];
    assert.ok(range);
    assert.deepEqual({ min: range.min, max: range.max, unit: range.unit, sampleCount: range.sampleCount }, { min, max, unit, sampleCount: 11 });
    assert.equal(range.provenance.length, 2);
    for (const citation of range.provenance) {
      assert.ok(normalized.provenance.some(entry => entry.locator === citation.locator && entry.quote === citation.quote));
      assert.ok(citation.locator.startsWith("json:window.data.complex.layouts[") && citation.locator.endsWith(`.${key}`));
    }
  }
  assert.equal(Array.isArray(facts.layouts), false, "Only bounded numeric summaries are publishable, not the native layouts dump");
  assert.deepEqual(normalized.participants, [], "An aggregator's developer mention is not an established company identity");
  assert.equal(normalized.metadata.sourceDomainStatus, "aggregator_not_official");
});

test("missing and malformed DOM facts have no invented defaults and a floor range stays source text", async () => {
  const absent = await normalizeCard(nativeCard({ ...NATIVE_CARDS["20173115"], layouts: undefined }, URLS["20173115"]!, undefined, { parameters: [], completion: null }));
  const absentFacts = projectedFacts(absent);
  assert.equal(absentFacts.parameters, undefined);
  assert.equal(absentFacts.completion, undefined);
  assert.equal(absentFacts.layouts, undefined);
  assert.deepEqual(absent.dates, []);
  const parameters: ParameterFixture[] = [
    { key: "count.of.floors", label: "Этажность", value: "9–12 этажей" },
    { key: "housingClass", label: "Класс жилья", value: "" },
    { key: "ceilings.height", label: "", value: "3 м" },
    { key: "home.type", label: "Тип дома", value: "кирпичный" },
    { key: "home.type", label: "Тип дома", value: "монолитный" },
    { key: "unsupported-field", label: "Посторонний текст", value: "999" },
  ];
  const malformed = await normalizeCard(nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!, undefined, { parameters, completion: "II квартал 2026 г. — IV квартал 2027 г." }));
  const facts = projectedFacts(malformed);
  assert.deepEqual(facts.parameters?.map(({ key, label, value }) => ({ key, label, value })), [parameters[0]]);
  assert.equal(facts.completion?.value, "II квартал 2026 г. — IV квартал 2027 г.");
  assert.deepEqual(malformed.dates, [], "A range is not one guessed completion quarter");
  const brokenPair = nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!, undefined, { parameters: [], completion: null })
    .replace('<div id="parameters" class="complex-parameters"></div>', `<div id="parameters" class="complex-parameters">
      <dl class="complex-parameters__block"><dt data-name="parking">Паркинг</dt></dl>
      <dl class="complex-parameters__block"><dt data-name="lifts">Лифт</dt><dd class="complex-parameters__block-text">пассажирский</dd><dd class="complex-parameters__block-text">грузовой</dd></dl></div>`);
  assert.equal(projectedFacts(await normalizeCard(brokenPair)).parameters, undefined);
});

test("completion quarters remain raw when malformed or ambiguous sidebar blocks cannot identify one value", async t => {
  for (const completion of ["II квартал2026г.", "III кв.2027", "после 2026 года", "V квартал 2026 г.", "II квартал 20260 г."]) await t.test(completion, async () => {
    const normalized = await normalizeCard(nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!, undefined, { completion }));
    assert.equal(projectedFacts(normalized).completion?.value, completion);
    assert.deepEqual(normalized.dates.map(date => [date.value, date.precision]), completion === "II квартал2026г." ? [["2026-Q2", "quarter"]] : completion === "III кв.2027" ? [["2027-Q3", "quarter"]] : []);
  });
  const duplicate = nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!)
    .replace(completionMarkup("II квартал 2026 г."), completionMarkup("II квартал 2026 г.") + completionMarkup("IV квартал 2027 г."));
  const normalized = await normalizeCard(duplicate);
  assert.equal(projectedFacts(normalized).completion, undefined);
  assert.deepEqual(normalized.dates, []);
});

test("layout metrics use only actual finite positive numeric source fields, never strings or derived prices", async () => {
  const layouts = [null, "46.84", [], {}, { square: "46.84", rooms: "1", price: "19672800", priceRange: "от 19 672 800 ₸" },
    { square: -1, rooms: 1.5, price: 0 }, { square: 52.31 }, { rooms: 2 }, { price: 21970200 }];
  const normalized = await normalizeCard(nativeCard({ ...NATIVE_CARDS["20173115"], layouts }, URLS["20173115"]!));
  const facts = projectedFacts(normalized);
  for (const [key, value] of [["square", 52.31], ["rooms", 2], ["price", 21970200]] as const) {
    const range = facts.layouts?.[key];
    assert.ok(range);
    assert.deepEqual([range.min, range.max, range.sampleCount, range.provenance.length], [value, value, 1, 1]);
  }
  const noMetrics = await normalizeCard(nativeCard({ ...NATIVE_CARDS["20173115"], layouts: layouts.slice(0, 6) }, URLS["20173115"]!));
  assert.equal(projectedFacts(noMetrics).layouts, undefined);
});

test("portfolio, nearby cards, sidebar lookalikes and secondary adverts cannot supply this project's native facts", async () => {
  const unrelated = `<section class="portfolio"><h2>Другой ЖК</h2>${parameterMarkup([{ key: "count.of.floors", label: "Этажность", value: "99 этажей" }])}
    <div class="complex__short-description">${completionMarkup("IV квартал 2035 г.")}</div></section>
    <div class="complex-card">${parameterMarkup([{ key: "parking", label: "Паркинг", value: "чужой" }])}</div>`;
  const native = { ...NATIVE_CARDS["20173115"], secondary: { sell: { adverts: [{ rooms: 20, square: 9999, price: 1, phone: "+7 777 000 00 00" }] } } };
  const normalized = await normalizeCard(nativeCard(native, URLS["20173115"]!, undefined, { extraHtml: unrelated }));
  const facts = projectedFacts(normalized);
  assert.deepEqual(facts.parameters?.map(({ key, label, value }) => ({ key, label, value })), PARAMETERS);
  assert.equal(facts.completion?.value, "II квартал 2026 г.");
  assert.deepEqual([facts.layouts?.square?.min, facts.layouts?.square?.max], [46.84, 143.57]);
  assert.doesNotMatch(normalized.text, /99 этажей|2035|чужой|9999|777 000/u);
  const absent = await normalizeCard(nativeCard({ ...native, layouts: [] }, URLS["20173115"]!, undefined, { parameters: [], completion: null, extraHtml: unrelated }));
  assert.equal(projectedFacts(absent).parameters, undefined);
  assert.equal(projectedFacts(absent).completion, undefined);
  assert.equal(projectedFacts(absent).layouts, undefined);
});

test("each source parameter, its source label, the completion quarter and interior layout edits affect both version hashes", async () => {
  const original = NATIVE_CARDS["20173115"]!;
  // This authored fixture defines only numeric layout metrics; it is not an unchecked source response.
  const layouts = original.layouts as Record<string, number>[];
  const first = await normalizeCard(nativeCard(original, URLS["20173115"]!));
  const changes = [
    ...PARAMETERS.map(parameter => nativeCard(original, URLS["20173115"]!, undefined, { parameters: PARAMETERS.map(value => value.key === parameter.key ? { ...value, value: `${value.value} (обновлено источником)` } : value) })),
    nativeCard(original, URLS["20173115"]!, undefined, { parameters: PARAMETERS.map((value, index) => index ? value : { ...value, label: "Класс жилого комплекса" }) }),
    nativeCard(original, URLS["20173115"]!, undefined, { completion: "III квартал 2026 г." }),
    ...(["square", "rooms", "price"] as const).map(key => nativeCard({ ...original, layouts: layouts.map((value, index) => index === 4 ? { ...value, [key]: value[key]! + (key === "rooms" ? 1 : 0.1) } : value) }, URLS["20173115"]!)),
  ];
  for (const cardHtml of changes) {
    const changed = await normalizeCard(cardHtml);
    assert.notEqual(first.normalizedHash, changed.normalizedHash);
    assert.notEqual(first.significantHash, changed.significantHash);
  }
  const unrelated = await normalizeCard(nativeCard(original, URLS["20173115"]!, undefined, { extraHtml: `<footer>${parameterMarkup([{ key: "heating", label: "Отопление", value: "чужое" }])}</footer>` }));
  assert.notEqual(first.rawHash, unrelated.rawHash);
  assert.equal(first.normalizedHash, unrelated.normalizedHash);
  assert.equal(first.significantHash, unrelated.significantHash);
});

// Literal commercial sentence observed in the live native Easton DOM, not a seeded input.
const NATIVE_PAYMENT_QUOTE = "При первоначальном взносе от 50% можно зафиксировать квартиру и её стоимость, а оставшуюся сумму не оплачивать ежемесячно — после сдачи объекта оформить ипотеку на остаток платежа.";
function paymentFactors(normalized: NormalizedSourceRecord) {
  const projection = normalized.metadata.publicProjection as { text: string };
  // A housing catalogue remains a factual project notice, not an advertising classification.
  return deriveVerifiedOfferFactors({ materialKind: "official_notice", projectStage: normalized.project!.stage,
    bindingVerified: normalized.identity?.status === "matched", scope: { projectId: target().projectId!, partIds: [], companyBins: [] },
    fragments: [{ id: "native-payment-fragment", materialId: "native-payment-material", sourceVersionId: normalized.rawHash,
      text: projection.text, locator: "publicProjection", extractionVersion: normalized.parserVersion }] });
}

test("native catalogue payment language remains quoted factual information, not automatic R2 or R3", async () => {
  const descriptionHtml = `<p>Прочий рекламный текст. Отдел продаж +7 777 000 00 00.</p><p>Способы покупок</p><p>${NATIVE_PAYMENT_QUOTE}</p>`;
  const original = { ...NATIVE_CARDS["20173115"], isPublished: true, isSalesCompleted: false };
  const html = nativeCard(original, URLS["20173115"]!, undefined, { descriptionHtml });
  const normalized = await normalizeCard(html);
  assert.equal(normalized.rawHash, sha256(new TextEncoder().encode(html)));
  assert.equal(normalized.kind, "project", "Native project classification and image/ingest consumers remain unchanged");
  assert.equal(normalized.project?.stage, "construction");
  const offer = projectedFacts(normalized).paymentOffer;
  assert.ok(offer);
  assert.equal(offer.quote, NATIVE_PAYMENT_QUOTE);
  assert.equal(offer.provenance.sourceUrl, URLS["20173115"]);
  assert.match(offer.provenance.locator, /^html:\.offer__content > \.offer__description > \.text\/text:offset:\d+-\d+$/u);
  const offsets = offer.provenance.locator.match(/offset:(\d+)-(\d+)$/u)!;
  const reported = normalized.metadata.sourceReported;
  assert.ok(reported && typeof reported === "object" && "advertisingDescription" in reported);
  const description = reported.advertisingDescription;
  assert.ok(description && typeof description === "object" && "text" in description && typeof description.text === "string");
  assert.equal(description.text.slice(Number(offsets[1]), Number(offsets[2])), NATIVE_PAYMENT_QUOTE);
  assert.ok(normalized.provenance.some(entry => entry.locator === offer.provenance.locator && entry.quote === NATIVE_PAYMENT_QUOTE));
  const projection = normalized.metadata.publicProjection as { text: string; kind: string; provenance: Provenance[] };
  assert.equal(projection.kind, "facts");
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.doesNotMatch(projection.text, /Прочий рекламный|Отдел продаж|777 000/u);
  assert.ok(projection.provenance.every(entry => !entry.quote?.includes("Отдел продаж")));
  const factors = paymentFactors(normalized);
  assert.deepEqual(factors, []);
  const changed = await normalizeCard(nativeCard(original, URLS["20173115"]!, undefined,
    { descriptionHtml: descriptionHtml.replace("от 50%", "от 30%") }));
  assert.notEqual(normalized.normalizedHash, changed.normalizedHash);
  assert.notEqual(normalized.significantHash, changed.significantHash);
});

test("native payment admission rejects inactive, zero, quoted and other-page offers without automatic catalogue factors", async t => {
  const active = { ...NATIVE_CARDS["20173115"], isPublished: true, isSalesCompleted: false };
  const ownDescription = `<p>${NATIVE_PAYMENT_QUOTE}</p>`;
  const otherDescription = `<div class="offer__description"><div class="text">${ownDescription}</div></div>`;
  const scenarios: { label: string; card?: Record<string, unknown>; options: CardDomOptions }[] = [
    { label: "unpublished card", card: { ...active, isPublished: false }, options: { descriptionHtml: ownDescription } },
    { label: "completed sales", card: { ...active, isSalesCompleted: true }, options: { descriptionHtml: ownDescription } },
    { label: "missing native publication flag", card: { ...active, isPublished: undefined }, options: { descriptionHtml: ownDescription } },
    { label: "missing native sales flag", card: { ...active, isSalesCompleted: undefined }, options: { descriptionHtml: ownDescription } },
    { label: "string flags are not booleans", card: { ...active, isPublished: "true", isSalesCompleted: "false" }, options: { descriptionHtml: ownDescription } },
    { label: "zero initial payment beside an apartment price", options: { descriptionHtml: "<p>Минимальный первоначальный взнос от 0%, цена квартиры 30 000 000 тенге.</p>" } },
    { label: "archived multiline quoted offer", options: { descriptionHtml: "<p>Архивное предложение: «Выберите квартиру.</p><p>Минимальный первоначальный взнос от 20%.»</p>" } },
    { label: "warning", options: { descriptionHtml: `<p>Предупреждение: ${NATIVE_PAYMENT_QUOTE}</p>` } },
    { label: "historical customer", options: { descriptionHtml: "<p>Покупатель внес первоначальный взнос 20% в 2024 году.</p>" } },
    { label: "secondary or nearby description outside the owned content", options: { extraHtml: `<aside>${otherDescription}</aside><div class="complex-card">${otherDescription}</div>` } },
    { label: "native JSON description is not the owned advertising DOM", card: { ...active, description: NATIVE_PAYMENT_QUOTE }, options: {} },
    { label: "duplicate owned descriptions", options: { descriptionHtml: ownDescription,
      extraHtml: `<div class="offer__content">${otherDescription}</div>` } },
    { label: "script and hidden text are not visible advertising", options: { descriptionHtml: `<script>${NATIVE_PAYMENT_QUOTE}</script><p hidden>${NATIVE_PAYMENT_QUOTE}</p>` } },
  ];
  for (const scenario of scenarios) await t.test(scenario.label, async () => {
    const normalized = await normalizeCard(nativeCard(scenario.card ?? active, URLS["20173115"]!, undefined, scenario.options));
    assert.equal(normalized.kind, "project");
    assert.equal(projectedFacts(normalized).paymentOffer, undefined);
    assert.deepEqual(paymentFactors(normalized), []);
  });
});

// Reduced from the captured ASYLTAS DOM, sha256 c78ebf23d10c7f65b90bf1c6d25fbe4f9aa8b51acf316d7842481758a090f29d.
// Source-shaped parser controls, not collection acceptance or production project data.
function buyingMarkup(methods: { title: string; fields: [string, string][] }[], promotion = ""): string {
  return `<div id="buying-methods" class="complex-parameters complex-show__wtb anchor-sections">
    <h2>Способы покупки</h2><h3>Ипотечные программы</h3><div class="complex-parameters__container">
    ${methods.map(method => `<div class="complex-purchase-method"><span class="complex-purchase-method__title">${htmlAttribute(method.title)}</span>
      <div class="complex-purchase-method__items">${method.fields.map(([label, value]) => `<div class="complex-purchase-method__item">
        <p class="complex-purchase-method__label">${htmlAttribute(label)}</p><p class="complex-purchase-method__text">${htmlAttribute(value)}</p>
      </div>`).join("")}</div></div>`).join("")}</div>${promotion}</div>`;
}
const CAPTURED_METHODS: { title: string; fields: [string, string][] }[] = [
  { title: "Рассрочка от застройщика", fields: [["Перв. взнос", "30%"], ["Срок", "на 12 мес"], ["Действует", "Бессрочно"]] },
  { title: "Рассрочка от застройщика", fields: [["Перв. взнос", "50%"], ["Срок", "на 12 мес"], ["Действует", "Бессрочно"]] },
  { title: "Отбасы банк «Наурыз»", fields: [["Перв. взнос", "от 20%"], ["Срок", "до 19 лет"], ["Ставка", "от 9%"]] },
  { title: "Отбасы банк «50/50»", fields: [["Перв. взнос", "от 50%"], ["Срок", "до 25 лет"], ["Ставка", "от 6%"]] },
];

test("purchase and infrastructure containers do not suppress native parameters and their source text reaches private reading", async () => {
  const contentHtml = `<div class="complex-show__infrastructure complex-parameters"><h2>Инфраструктура</h2>
    <dl><dt>Безопасность</dt><dd>Видеонаблюдение</dd></dl></div>${buyingMarkup(CAPTURED_METHODS)}`;
  const normalized = await normalizeCard(nativeCard({ ...NATIVE_CARDS["20173115"], isPublished: true, isSalesCompleted: false },
    URLS["20173115"]!, undefined, { contentHtml,
      parameters: [...PARAMETERS, { key: "flatForSaleNb", label: "Квартир в продаже", value: "38" }] }));
  assert.deepEqual(projectedFacts(normalized).parameters?.map(({ key, label, value }) => ({ key, label, value })), PARAMETERS);
  assert.equal(normalized.extractionStatus, "ready");
  const methods = normalized.pages[0]!.fragments.find(fragment => fragment.text.includes("Способы покупки"))!;
  for (const method of CAPTURED_METHODS) {
    assert.ok(methods.text.includes(method.title));
    for (const [label, value] of method.fields) assert.ok(methods.text.includes(label) && methods.text.includes(value));
  }
  assert.match(normalized.text, /Инфраструктура[\s\S]*Безопасность[\s\S]*Видеонаблюдение/u);
  assert.match(normalized.text, /Квартир в продаже[\s\S]*38/u, "Unrecognized native parameter names still reach semantic reading");
  const projection = normalized.metadata.publicProjection as { text: string };
  assert.doesNotMatch(projection.text, /Отбасы|Бессрочно|Видеонаблюдение/u, "Full private reading is not a public marketing copy");
  assert.equal(projectedFacts(normalized).paymentOffer, undefined);
  assert.deepEqual(paymentFactors(normalized), [], "Catalogue commercial blocks do not automatically authorize R2 or R3");
  for (const fragment of normalized.pages[0]!.fragments) assert.equal(normalized.text.slice(fragment.start, fragment.end), fragment.text);
});

test("complete descriptions preserve phase associations, commercial alternatives, links and images without a guessed global deadline", async () => {
  const phaseLines = ["Первая очередь - I квартал 2027 г.", "Вторая очередь - II квартал 2027 г."];
  // Use a captured public CDN URL: *.test is correctly rejected by the shared SSRF guard.
  const imageUrl = "https://krisha-photos.kcdn.online/complex/09/11024601a9d6a720bd4e8de2d70637d9aadc9e/photo.jpg";
  const descriptionHtml = `<h3>1 очередь</h3><p>Всего предусмотрено 60 квартир, в продаже остается 38 квартир.</p>
    <h3>2 очередь</h3><p>Все 80 квартир реализованы. Свободных квартир в продаже нет.</p>
    <h3>Способы покупок</h3><p>100% оплата или рассрочка с первоначальным взносом 30%, 50% или 70% на срок до 22 месяцев.</p>
    <p>Trade-in: автомобили от 2020 года выпуска с казахстанским учётом.</p>
    <a href="/content/document/source">Условия программы</a><a href="https://developer.example.test/phase-1">Сайт застройщика</a>
    <img src="${imageUrl}" alt="Первая очередь"><img src="https://images.example.test/reserved.jpg" alt="Недопустимый imagehost">
    <img src="http://127.0.0.1/private.jpg" alt="Локальное изображение">
    <p hidden>Скрытая чужая акция</p><script>throw new Error("do not execute")</script>`;
  const html = nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!, undefined,
    { descriptionHtml, completion: phaseLines.join("\n") }).replace(htmlAttribute(phaseLines.join("\n")), phaseLines.join("<br/>"));
  const normalized = await normalizeCard(html);
  const description = normalized.pages[0]!.fragments.find(fragment => fragment.text.includes("Trade-in"))!;
  assert.ok(description.text.indexOf("1 очередь") < description.text.indexOf("60 квартир"));
  assert.ok(description.text.indexOf("2 очередь") < description.text.indexOf("80 квартир"));
  assert.match(description.text, /100%[\s\S]*30%, 50% или 70%[\s\S]*22 месяцев[\s\S]*2020 года/u);
  assert.equal(projectedFacts(normalized).completion?.value, phaseLines.join("\n"));
  assert.deepEqual(normalized.dates, [], "Different phase deadlines never become one whole-project completion date");
  assert.match(normalized.text, /https:\/\/krisha\.kz\/content\/document\/source/u);
  assert.match(normalized.text, /https:\/\/developer\.example\.test\/phase-1/u);
  assert.ok(normalized.text.includes(`Первая очередь — ${imageUrl}`));
  assert.doesNotMatch(normalized.text, /Скрытая чужая|throw new Error|Unrelated promotion|reserved\.jpg|127\.0\.0\.1|Недопустимый imagehost|Локальное изображение/u);
  const projection = normalized.metadata.publicProjection as { text: string };
  assert.doesNotMatch(projection.text, /Trade-in|developer\.example|images\.example/u);
  assert.ok(!projection.text.includes(imageUrl), "Public facts do not publish private-reading image references");
});

test("native layout rows and price history retain independent relationships without dumping secondary adverts or interface JSON", async () => {
  const planUrl = "https://krisha-photos.kcdn.online/webp/3d/3d1408fc-a152-4ebf-b691-10002388b8a7/7-560x350.jpg";
  const layouts = [
    { id: 101, rooms: 1, square: 45.93, price: 21127800, priceRange: "от 21 127 800 ₸", floorNum: 5, ownerName: "Своя очередь", region: CITY.name,
      mainPhoto2x: planUrl },
    { id: 102, rooms: 4, square: 126.51, price: 58194600, priceRange: "от 58 194 600 ₸", floorNum: 5, ownerName: "Другая очередь", region: CITY.name,
      mainPhoto2x: "https://images.example.test/layout-102.jpg" },
  ];
  const native = { ...NATIVE_CARDS["20173115"], layouts,
    premisesLayouts: [{ id: 201, square: 93.06, price: 93060000 }],
    priceSquareHistory: [{ date: "24-02-2026", price: 420000 }, { date: "20-08-2026", price: 460000 }],
    secondary: { adverts: [{ description: "Чужое объявление", square: 9999, price: 1 }] }, interfaceFlag: "не содержательная информация" };
  const normalized = await normalizeCard(nativeCard(native, URLS["20173115"]!));
  const fragments = normalized.pages[0]!.fragments;
  const first = fragments.find(fragment => fragment.locator === "json:window.data.complex.layouts[0]")!;
  const second = fragments.find(fragment => fragment.locator === "json:window.data.complex.layouts[1]")!;
  assert.match(first.text, /ID предложения: 101[\s\S]*Площадь: 45\.93 м²[\s\S]*Цена: 21127800 ₸[\s\S]*Своя очередь/u);
  assert.match(second.text, /ID предложения: 102[\s\S]*Площадь: 126\.51 м²[\s\S]*Цена: 58194600 ₸[\s\S]*Другая очередь/u);
  assert.doesNotMatch(first.text, /58194600|Другая очередь/u);
  assert.ok(first.text.includes(`Планировка: ${planUrl}`));
  assert.doesNotMatch(second.text, /images\.example\.test|layout-102\.jpg/u, "Reserved image hosts remain excluded from native-row reading");
  assert.match(fragments.find(fragment => fragment.locator === "json:window.data.complex.premisesLayouts[0]")!.text, /Нежилые помещения[\s\S]*93\.06 м²[\s\S]*93060000 ₸/u);
  assert.match(fragments.find(fragment => fragment.locator === "json:window.data.complex.priceSquareHistory[1]")!.text, /20-08-2026[\s\S]*460000 ₸\/м²/u);
  assert.doesNotMatch(normalized.text, /Чужое объявление|9999|interfaceFlag|не содержательная информация/u);
  assert.deepEqual((normalized.metadata.sourceReported as Record<string, unknown>).layouts, layouts, "Native source objects remain complete and unchanged");
});

test("commercial-source changes create new versions and ambiguous owned DOM is explicitly partial", async () => {
  const method = { title: "Рассрочка от застройщика", fields: [["Перв. взнос", "50%"], ["Срок", "на 12 мес"], ["Действует до", "01.08.2026"]] as [string, string][] };
  const promotion = `<h3>Акции от застройщика</h3><div class="complex-parameters__card"><span>Скидка 15 %</span>
    <h4>При 100% оплате</h4><div>Действует на 1- и 4-комнатные квартиры</div></div>`;
  const html = nativeCard(NATIVE_CARDS["20173115"]!, URLS["20173115"]!, undefined, { contentHtml: buyingMarkup([method], promotion) });
  const first = await normalizeCard(html);
  assert.match(first.text, /01\.08\.2026[\s\S]*Скидка 15 %[\s\S]*100% оплате[\s\S]*1- и 4-комнатные/u);
  for (const changed of [html.replace("01.08.2026", "01.12.2026"), html.replace("Скидка 15 %", "Скидка 10 %")]) {
    const normalized = await normalizeCard(changed);
    assert.notEqual(first.normalizedHash, normalized.normalizedHash);
    assert.notEqual(first.significantHash, normalized.significantHash);
    assert.deepEqual(projectedFacts(first), projectedFacts(normalized), "Private-source changes invent no additional public risk facts");
  }
  const duplicate = await normalizeCard(`${html}<div class="offer__content"><p>Не выбирай произвольную копию.</p></div>`);
  assert.equal(duplicate.extractionStatus, "partial");
  assert.ok(duplicate.warnings.some(warning => warning.includes("единственный собственный блок .offer__content")));
  assert.doesNotMatch(duplicate.text, /Не выбирай произвольную копию/u);
});

test("targeted apartment sales retain primary page tails, all seller roles and native pagination", async () => {
  const link = `/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`;
  const protocol = fixture({ cardHtml: nativeCard({ ...NATIVE_CARDS["20173115"], secondary: { sell: { link } } }, URLS["20173115"]!) });
  const requestedTarget = { ...target(), address: "ул. Казыбек би, 1/3" };
  const queries: string[] = [];
  const http: HttpClient = { async request(url, options) {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith("/prodazha/")) {
      queries.push(url);
      const second = parsed.searchParams.get("page") === "2";
      const ids = second ? [103] : [101, 102];
      return received(url, `<script>window.data=${JSON.stringify({ search: { ids, nbTotal: "3",
        parameters: { section: "prodazha", category: "kvartiry", "das[map.complex]": "3297" } } })};</script>
        <div class="a-search-list">${ids.map((id, index) => `<div class="a-card a-storage-live" data-id="${id}"><a href="${id === 101 ? "/kz/a/show/" : "/a/show/"}${id}">Apartment</a>
        <div class="a-card__footer user-${second ? "specialist" : index ? "owner" : "complex"}"></div></div>`).join("")}</div>
        ${second ? "" : `<div class="paginator"><a href="${htmlAttribute(link + "&page=2")}">2</a></div>`}
        <aside><a href="/a/show/999">Unrelated recommendation</a></aside>`);
    }
    return protocol.http.request(url, options);
  } };
  const continuationStore = new Map<string, unknown>();
  const context = {
    http,
    async saveDiscoveryContinuation(value: unknown) {
      const key = `private/aa/${sha256(canonicalJson(value))}`;
      continuationStore.set(key, JSON.parse(JSON.stringify(value)));
      return key;
    },
    async loadDiscoveryContinuation(key: string) {
      const value = continuationStore.get(key);
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    },
  };
  let result = await krishaProjectsAdapter.discover({ target: requestedTarget, limit: 1 }, context);
  const records: typeof result.records = [];
  while (result.nextCursor) {
    result = await krishaProjectsAdapter.discover({ target: requestedTarget, limit: 1, cursor: result.nextCursor }, context);
    assert.equal(result.access.status, "available", result.access.message);
    assert.equal(result.records.length, 1);
    records.push(...result.records);
  }
  assert.deepEqual(records.map(record => record.externalId), ["101", "102", "103"]);
  assert.deepEqual(records.map(record => record.url), ["https://krisha.kz/a/show/101", "https://krisha.kz/a/show/102", "https://krisha.kz/a/show/103"],
    "A localized detail route is stored under the same canonical URL as its native advert");
  assert.deepEqual(records.map(record => {
    const discovery = record.data?.krishaSaleDiscovery;
    assert.ok(discovery && typeof discovery === "object" && "sellerRole" in discovery);
    return discovery.sellerRole;
  }), ["developer", "owner", "specialist"]);
  for (const record of records) {
    const binding = record.data?.krishaSaleDiscovery;
    assert.ok(binding && typeof binding === "object" && "verifiedProjectId" in binding
      && "verifiedTargetHash" in binding && "verifiedCardUrl" in binding && "verifiedComplexId" in binding);
    assert.equal(binding.verifiedProjectId, requestedTarget.projectId);
    assert.equal(binding.verifiedTargetHash, sha256(canonicalJson(requestedTarget)));
    assert.equal(binding.verifiedCardUrl, URLS["20173115"]);
    assert.equal(binding.verifiedComplexId, "20173115");
  }
  assert.equal(queries.length, 2, "A retained page tail does not reacquire its native page");
  assert.match(result.access.message, /native query were enumerated/u);
  assert.equal(result.coverage.complete, false, "Native query exhaustion is not whole-market completeness");
});
test("native sale pagination accepts only Krisha's zero-page empty-result sentinel", async () => {
  const link = `/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`;
  const attempt = async (pageValue: unknown, ids: number[], total: string, requestedPage = 1) => {
    const saleLink = requestedPage === 1 ? link : `${link}&page=${requestedPage}`;
    const card = nativeCard({ ...NATIVE_CARDS["20173115"]!, secondary: { sell: { link: saleLink } } }, URLS["20173115"]!);
    const protocol = fixture({ cardHtml: card });
    let queryRequests = 0;
    const http: HttpClient = { async request(requestUrl, options) {
      if (new URL(requestUrl).pathname.startsWith("/prodazha/")) {
        queryRequests++;
        const search = { ids, currentPage: pageValue, nbTotal: total,
          parameters: { section: "prodazha", category: "kvartiry", "das[map.complex]": "3297" } };
        return received(requestUrl, `<script>window.data=${JSON.stringify({ search })};</script><div class="a-search-list"></div>`);
      }
      return protocol.http.request(requestUrl, options);
    } };
    const saved = new Map<string, unknown>();
    const context = { http, async saveDiscoveryContinuation(value: unknown) {
      const key = `private/aa/${sha256(canonicalJson(value))}`;
      saved.set(key, JSON.parse(JSON.stringify(value)));
      return key;
    }, async loadDiscoveryContinuation(key: string) {
      const value = saved.get(key);
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    } };
    let result = await krishaProjectsAdapter.discover({ target: target(), limit: 1 }, context);
    for (let step = 0; step < 8 && result.nextCursor && result.access.status === "available"; step++) {
      result = await krishaProjectsAdapter.discover({ target: target(), limit: 1, cursor: result.nextCursor }, context);
    }
    assert.equal(queryRequests, 1, "The continuation must reach exactly one native sale-query response.");
    return result;
  };
  assert.equal((await attempt(0, [], "0")).access.status, "available");
  assert.notEqual((await attempt(0, [101], "1")).access.status, "available", "Zero is not accepted when native IDs or total indicate results.");
  assert.notEqual((await attempt(0, [], "1")).access.status, "available", "Zero is not accepted when the native total is nonzero.");
  assert.notEqual((await attempt(0, [], "0", 2)).access.status, "available", "The empty-result sentinel does not override an explicit later page.");
  for (const page of [null, "", 1.5]) {
    assert.notEqual((await attempt(page, [], "0")).access.status, "available");
  }
  assert.notEqual((await attempt(1, [], "0", 2)).access.status, "available", "A positive native page must match the requested page.");
  assert.notEqual((await attempt(1, [], "0", 0)).access.status, "available", "Malformed requested page values are rejected.");
});
test("native sale pagination rejects duplicate page values in next links", async () => {
  const link = `/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`;
  const protocol = fixture({ cardHtml: nativeCard({ ...NATIVE_CARDS["20173115"]!, secondary: { sell: { link } } }, URLS["20173115"]!) });
  const requested: string[] = [];
  const http: HttpClient = { async request(url, options) {
    if (new URL(url).pathname.startsWith("/prodazha/")) {
      requested.push(url);
      return received(url, `<script>window.data=${JSON.stringify({ search: { ids: [101], nbTotal: "1", currentPage: 1,
        parameters: { section: "prodazha", category: "kvartiry", "das[map.complex]": "3297" } } })};</script>
        <div class="a-search-list"><div class="a-card a-storage-live" data-id="101"><a href="/a/show/101">Apartment</a></div></div>
        <div class="pagination"><a href="${htmlAttribute(link + "&page=2&page=3")}">Next</a></div>`);
    }
    return protocol.http.request(url, options);
  } };
  const saved = new Map<string, unknown>();
  const context = { http, async saveDiscoveryContinuation(value: unknown) {
    const key = `private/aa/${sha256(canonicalJson(value))}`;
    saved.set(key, JSON.parse(JSON.stringify(value)));
    return key;
  }, async loadDiscoveryContinuation(key: string) {
    const value = saved.get(key);
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  } };
  let result = await krishaProjectsAdapter.discover({ target: target(), limit: 1 }, context);
  for (let step = 0; result.nextCursor && requested.length === 0 && step < 10; step++) {
    result = await krishaProjectsAdapter.discover({ target: target(), limit: 1, cursor: result.nextCursor }, context);
  }
  assert.equal(requested.length, 1, "A malformed native next-page link is not persisted as a continuation");
  assert.equal(result.access.status, "available");
  assert.equal(result.nextCursor, undefined);
});



test("native apartment details retain live/archive and reject other categories and neighboring houses", async () => {
  const requestedTarget = { ...target(), address: "ул. Казыбек би, 1/3" };
  for (const [house, storage, category] of [["1/3", "live", "kvartiry"], ["1/3", "archive", "kvartiry"], ["1/4", "live", "kvartiry"], ["1/3 корп. 2", "live", "kvartiry"], ["1/3", "live", "kommercheskaya-nedvizhimost"]] as const) {
    const record = { externalId: "101", url: `${ORIGIN}/a/show/101`, kind: "advertisement" as const,
      data: { target: requestedTarget, krishaSaleDiscovery: { queryUrl: `${ORIGIN}/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`,
        complexId: "20173115", sellerRole: "owner", queryProvenance: [] } } };
    const response = received(record.url, `<script>window.data=${JSON.stringify({ advert: { id: 101, storage, sectionAlias: "prodazha", categoryAlias: category, complexId: 20173115, hasPrice: true, price: 10000000, photos: [] } })};</script>
      <h1>Продажа квартиры, Казыбек би ${house}</h1><div class="offer__short-description">Усть-Каменогорск, ул. Казыбек би ${house}</div>
      <div class="offer__price">10 000 000 ₸</div><div class="offer__description"><div class="js-description">Продаю квартиру.</div></div>`);
    const fetched = await krishaProjectsAdapter.fetch(record, { http: { async request() { return response; } } });
    if (category !== "kvartiry") { assert.equal(fetched.access.status, "not_found"); continue; }
    const normalized = await krishaProjectsAdapter.normalize(fetched);
    assert.equal(normalized.kind, "advertisement");
    assert.equal(normalized.project, undefined);
    assert.equal(normalized.metadata.nativeIdentityVerified, undefined);
    const sale = normalized.metadata.krishaSale;
    assert.ok(sale && typeof sale === "object" && "active" in sale);
    assert.equal(sale.active, storage === "live");
    assert.equal(normalized.identity?.status === "matched", house === "1/3");
    assert.equal(normalized.externalId, "101");
  }
});

test("Krisha retries an HTTP 468 native advert once through the approved browser and retains captured bytes", async () => {
  const record: SourceRecord = { externalId: "101", url: `${ORIGIN}/a/show/101`, kind: "advertisement",
    data: { target: { ...target(), address: "ул. Казыбек би, 1/3" }, krishaSaleDiscovery: {
      queryUrl: `${ORIGIN}/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`, complexId: "20173115",
      sellerRole: "owner", queryProvenance: [],
    } } };
  const html = `<script>window.data=${JSON.stringify({ advert: { id: 101, storage: "live", sectionAlias: "prodazha",
    categoryAlias: "kvartiry", complexId: 20173115, hasPrice: true, price: 10000000, photos: [] } })};</script>
    <h1>Продажа квартиры, Казыбек би 1/3</h1><div class="offer__short-description">Усть-Каменогорск, ул. Казыбек би 1/3</div>
    <div class="offer__advert-short-info"><a href="/complex/show/ust-kamenogorsk/muztau/">Muztau</a></div>
    <div class="offer__price">10 000 000 ₸</div><div class="offer__description"><div class="js-description">Продаю квартиру.</div></div>`;
  const blocked: HttpResult = { access: { status: "error", message: "Source returned HTTP 468", checkedAt: FETCHED_AT, httpStatus: 468 } };
  let directCalls = 0;
  let browserCalls = 0;
  const fetched = await krishaProjectsAdapter.fetch(record, {
    http: { async request() { directCalls++; return blocked; } },
    browser: { securityPolicy: "public-network-only", async capture(input) {
      browserCalls++;
      assert.equal(input.url, record.url);
      assert.equal(input.purpose, "official_document");
      return { finalUrl: record.url, html, capturedAt: FETCHED_AT, verifiedFilters: {},
        access: { status: "available", message: "available", checkedAt: FETCHED_AT, httpStatus: 200 } };
    } },
  });
  assert.equal(directCalls, 1);
  assert.equal(browserCalls, 1);
  assert.equal(fetched.access.status, "available", fetched.access.message);
  assert.equal(fetched.record?.data?.fetchTransport, "browser");
  assert.equal(sha256(fetched.document!.body), sha256(Buffer.from(html)));
  const normalized = await krishaProjectsAdapter.normalize(fetched);
  assert.equal(normalized.externalId, "101");
  assert.equal(normalized.kind, "advertisement");
  assert.equal(normalized.rawHash, sha256(Buffer.from(html)));

  let unusedBrowserCalls = 0;
  const directSuccess = await krishaProjectsAdapter.fetch(record, {
    http: { async request() { return received(record.url, html); } },
    browser: { securityPolicy: "public-network-only", async capture() { unusedBrowserCalls++; throw new Error("must not capture"); } },
  });
  assert.equal(directSuccess.access.status, "available");
  assert.equal(unusedBrowserCalls, 0);

  const blockedBrowser = await krishaProjectsAdapter.fetch(record, {
    http: { async request() { return blocked; } },
    browser: { securityPolicy: "public-network-only", async capture() {
      return { finalUrl: record.url, html: "", capturedAt: FETCHED_AT, verifiedFilters: {},
        access: { status: "needs_user_action", message: "CAPTCHA required", checkedAt: FETCHED_AT, httpStatus: 468 } };
    } },
  });
  assert.equal(blockedBrowser.access.status, "needs_user_action");
  assert.match(blockedBrowser.access.message, /CAPTCHA/u);
});
test("Krisha does not accept a browser capture without its observed HTTP status", async () => {
  const record: SourceRecord = { externalId: "101", url: `${ORIGIN}/a/show/101`, kind: "advertisement",
    data: { krishaSaleDiscovery: { queryUrl: `${ORIGIN}/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`,
      complexId: "20173115", sellerRole: "owner", queryProvenance: [] } } };
  const result = await krishaProjectsAdapter.fetch(record, {
    http: { async request() { return { access: { status: "error", message: "HTTP 468", checkedAt: FETCHED_AT, httpStatus: 468 } }; } },
    browser: { securityPolicy: "public-network-only", async capture() {
      return { finalUrl: record.url, html: "<html></html>", capturedAt: FETCHED_AT, verifiedFilters: {},
        access: { status: "available", message: "available", checkedAt: FETCHED_AT } };
    } },
  });
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /не сообщил HTTP-статус/u);
  assert.equal(result.document, undefined);
});


test("Krisha advert native identity requires the verified target-bound card, ID and exact detail link", async () => {
  const requestedTarget = { ...target(), address: "ул. Казыбек би, 1/3" };
  const cardSearchUrl = `${ORIGIN}/complex/search?regionAlias=${CITY.alias}&mapComplexId=3297`;
  const cardHref = "/complex/show/ust-kamenogorsk/muztau/";
  const record = { externalId: "101", url: `${ORIGIN}/a/show/101`, kind: "advertisement" as const,
    data: { target: requestedTarget, krishaSaleDiscovery: {
      queryUrl: `${ORIGIN}/prodazha/kvartiry/${CITY.alias}/?das[map.complex]=3297`,
      complexId: "20173115", verifiedComplexId: "20173115", verifiedCardUrl: URLS["20173115"],
      verifiedProjectId: requestedTarget.projectId, verifiedTargetHash: sha256(canonicalJson(requestedTarget)),
      sellerRole: "owner", queryProvenance: [
        { sourceUrl: cardSearchUrl, locator: 'html:.complex-cards--search .complex-card[data-complex-id="20173115"] a.complex-card__main-block', quote: cardHref },
        { sourceUrl: URLS["20173115"], locator: "json:window.data.complex.id", quote: "20173115" },
      ],
    } } };
  const html = `<script>window.data=${JSON.stringify({ advert: { id: 101, storage: "live", sectionAlias: "prodazha",
    categoryAlias: "kvartiry", complexId: 20173115, hasPrice: true, price: 10000000, photos: [] } })};</script>
    <h1>Продажа квартиры, Казыбек би 1/3</h1>
    <div class="offer__short-description">Усть-Каменогорск, ул. Казыбек би 1/3</div>
    <div class="offer__advert-short-info"><a href="${cardHref}">Muztau</a></div>
    <div class="offer__price">10 000 000 ₸</div><div class="offer__description"><div class="js-description">Продаю квартиру.</div></div>`;
  const normalize = async (candidate: SourceRecord) => {
    const response = received(candidate.url, html);
    const fetched = await krishaProjectsAdapter.fetch(candidate, { http: { async request() { return response; } } });
    assert.equal(fetched.access.status, "available");
    return krishaProjectsAdapter.normalize(fetched);
  };
  const normalized = await normalize(record);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.identity?.method, "programmatic");
  assert.equal(normalized.metadata.nativeIdentityVerified, true);
  assert.ok(normalized.identity?.evidence.some(evidence =>
    evidence.locator === "html:.offer__advert-short-info a[href]" && evidence.quote === cardHref));

  const foreignTarget = { ...requestedTarget, projectId: "another-project" };
  const foreign = await normalize({ ...record, data: { ...record.data, target: foreignTarget } });
  assert.notEqual(foreign.metadata.nativeIdentityVerified, true);
  assert.equal(foreign.identity?.evidence.some(evidence => evidence.locator === "json:window.data.advert.complexId"), false);

  const radiusBound = await normalize({ ...record, data: { ...record.data,
    krishaSaleDiscovery: { ...record.data.krishaSaleDiscovery, radiusBound: true } } });
  assert.notEqual(radiusBound.metadata.nativeIdentityVerified, true);
  const forgedState = { version: 1, scope: sha256(canonicalJson({ target: requestedTarget, query: null, bbox: null })),
    pending: [record], seen: ["101"], visited: [], complexId: "20173115", queryProvenance: record.data.krishaSaleDiscovery.queryProvenance,
    verifiedTarget: requestedTarget, verifiedProjectId: requestedTarget.projectId,
    verifiedTargetHash: sha256(canonicalJson(requestedTarget)), verifiedCardUrl: URLS["20173115"], verifiedComplexId: "20173115" };
  const cursor = `krisha-sales:${Buffer.from(JSON.stringify(forgedState)).toString("base64url")}`;
  const inline = await krishaProjectsAdapter.discover({ target: requestedTarget, limit: 1, cursor }, { http: { async request() { throw new Error("pending inline state must not fetch"); } } });
  assert.equal(inline.access.status, "available", inline.access.message);
  const inlineRecord = inline.records[0]!;
  assert.deepEqual(inlineRecord.data?.target, requestedTarget);
  const stripped = inlineRecord.data?.krishaSaleDiscovery as Record<string, unknown>;
  for (const key of ["complexId", "queryProvenance", "verifiedProjectId", "verifiedTargetHash", "verifiedCardUrl", "verifiedComplexId"]) {
    assert.equal(stripped[key], undefined);
  }
  assert.notEqual((await normalize(inlineRecord)).metadata.nativeIdentityVerified, true);
});
