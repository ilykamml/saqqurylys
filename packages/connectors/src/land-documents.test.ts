import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStorage } from "../../db/src/storage.js";
import { landDocumentAdapters } from "./adapters/land-documents.js";
import { createWfsAdapter } from "./adapters/wfs.js";
import { sha256 } from "./hash.js";
import type { FetchedDocument, HttpClient, HttpRequestOptions, SourceAdapter, SourceTarget } from "./types.js";
import { createSources } from "../../domain/src/sources.js";
import { discoveryDefaults } from "../../../apps/collector/src/targets.js";

const encoder = new TextEncoder();
const at = "2026-10-15T05:00:00Z";
const target: SourceTarget = { projectId: "project-park-line", projectName: "PARK LINE", city: "Оскемен", address: "пр. И. Есенберлина56",
  developerNames: ["Mercury Construction"], bins: ["220740026935"], companies: [{ id: "mercury-internal-id", names: ["Mercury Construction"], bins: ["220740026935"] }] };

function response(url: string, content: string | Uint8Array, contentType = "text/html", headers: Record<string, string> = {}) {
  const document: FetchedDocument = { url, requestedUrl: url, body: typeof content === "string" ? encoder.encode(content) : content,
    contentType, fetchedAt: at, status: 200, headers };
  return { access: { status: "available" as const, message: "HTTP 200", checkedAt: at }, document };
}

/** Exercises the native public handshake separately from the document/attachment responder. */
function nativeGovClient(respond: HttpClient["request"]): HttpClient {
  let session = 0;
  let initialized = false;
  return { async request(url, options) {
    const path = new URL(url).pathname;
    if (path === "/api/v1/public/_/c/k6") {
      assert.equal(options?.method, "POST");
      assert.deepEqual(options?.json, {});
      assert.equal(options?.limits?.maxRedirects, 0);
      assert.equal(options?.authentication, undefined);
      session += 1;
      initialized = true;
      const result = response(url, "", "application/json", { "set-cookie": `cookiesession1=private-other; Path=/, _gk6=private-native-${session}; Path=/; HttpOnly` });
      return { ...result, document: { ...result.document, status: 204 } };
    }
    if (path.startsWith("/api/v1/public/content-manager/documents")) {
      assert.equal(initialized, true, "Native API requests reuse the discovery's initialized ephemeral session");
      assert.deepEqual(options?.authentication, { origin: "https://www.gov.kz", headers: { cookie: `_gk6=private-native-${session}` } });
      assert.equal(options?.limits?.maxRedirects, 0);
      assert.deepEqual(options?.acceptedMediaTypes, ["application/json"]);
    } else assert.equal(options?.authentication, undefined, "The native session must not follow attachment or SPA requests");
    return respond(url, options);
  } };
}

function source(id: string): SourceAdapter {
  const adapter = landDocumentAdapters.find((value) => value.id === id);
  assert.ok(adapter, id);
  return adapter;
}

const polygon = { type: "MultiPolygon", coordinates: [[[[82.6, 49.9], [82.7, 49.9], [82.7, 50], [82.6, 49.9]]]] };
const xsd = '<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"><xsd:complexType><xsd:sequence><xsd:element name="the_geom" type="gml:MultiSurfacePropertyType"/><xsd:element name="cadastral_number" type="xsd:string"/><xsd:element name="address" type="xsd:string"/></xsd:sequence></xsd:complexType></xsd:schema>';

test("EGKN address lookup is not clipped by a displaced source marker, while explicit bounds and exact identity remain enforced", async () => {
  const movedTarget: SourceTarget = { ...target, point: [82.5, 49.8] };
  const http: HttpClient = { async request(url) {
    const parameters = new URL(url).searchParams;
    if (parameters.get("request") === "GetCapabilities") return response(url, '<WFS_Capabilities><FeatureTypeList><FeatureType><Name>egkn:zu_05_085</Name><Title>Земельные участки Оскемена</Title><DefaultCRS>EPSG:4326</DefaultCRS></FeatureType></FeatureTypeList></WFS_Capabilities>', "application/xml");
    if (parameters.get("request") === "DescribeFeatureType") return response(url, xsd, "application/xml");
    const clipped = parameters.has("bbox") || parameters.get("filter")?.includes("<fes:BBOX>");
    return response(url, JSON.stringify({ type: "FeatureCollection", features: clipped ? [] : [
      { type: "Feature", id: "zu.42", geometry: polygon, properties: { cadastral_number: "05:085:001:042", address: "г. Оскемен, пр. И. Есенберлина, 56" } },
    ] }), "application/json");
  } };
  const adapter = createWfsAdapter();
  const discovered = await adapter.discover({ target: movedTarget }, { http });
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records.length, 1);
  const record = discovered.records[0]!;
  assert.equal(record.data?.queryKind, "address");
  assert.equal(record.data?.bbox, null);
  assert.doesNotMatch(new URL(record.url).searchParams.get("filter")!, /BBOX/);
  const fetched = await adapter.fetch(record, { http });
  const normalized = await adapter.normalize(fetched);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.identity?.subject?.id, movedTarget.projectId);
  assert.deepEqual(normalized.geometries[0]?.geometry, polygon);
  assert.equal(normalized.geometries[0]?.kind, "land_parcel");
  assert.equal(normalized.geometries[0]?.relation, "candidate", "Address identity does not establish exact cadastral/land-rights proof");
  const wrongDocument = response(record.url, JSON.stringify({ type: "FeatureCollection", features: [
    { type: "Feature", id: "zu.43", geometry: polygon, properties: { cadastral_number: "05:085:001:043", address: "г. Оскемен, пр. И. Есенберлина, 58" } },
  ] }), "application/json").document;
  const wrong = await adapter.normalize({ ...fetched, document: wrongDocument });
  assert.notEqual(wrong.identity?.status, "matched");
  assert.equal(wrong.identity?.subject, null);
  assert.equal(wrong.geometries[0]?.relation, "candidate");
  const explicit = await adapter.discover({ target: movedTarget, bbox: [82.49, 49.79, 82.51, 49.81] }, { http });
  assert.match(new URL(explicit.records[0]!.url).searchParams.get("filter")!, /<fes:BBOX>/);
  const bounded = await adapter.normalize(await adapter.fetch(explicit.records[0]!, { http }));
  assert.equal(bounded.geometries.length, 0);
  const pointOnly = await adapter.discover({ target: { ...movedTarget, address: undefined } }, { http });
  assert.deepEqual(pointOnly.records[0]?.data?.bbox, [82.5 - 0.0005, 49.8 - 0.0005, 82.5 + 0.0005, 49.8 + 0.0005]);
  const numbered = await adapter.discover({ target: { ...movedTarget, cadastralNumbers: ["05:085:001:042"] } }, { http });
  assert.equal(numbered.records[0]?.data?.queryKind, "cadastral_number");
  assert.equal(numbered.records[0]?.data?.bbox, null);
});

test("EGKN queries an advertised parcel's actual XSD field and preserves authoritative geometry and exact cadastral evidence", async () => {
  const calls: string[] = [];
  const http: HttpClient = { async request(url) {
    calls.push(url);
    const request = new URL(url).searchParams.get("request");
    if (request === "GetCapabilities") return response(url, '<WFS_Capabilities><FeatureTypeList><FeatureType><Name>egkn:zu_05_085</Name><Title>Земельные участки Оскемена</Title><DefaultCRS>EPSG:4326</DefaultCRS></FeatureType></FeatureTypeList></WFS_Capabilities>', "application/xml");
    if (request === "DescribeFeatureType") return response(url, xsd, "application/xml");
    assert.match(new URL(url).searchParams.get("filter")!, /ValueReference>cadastral_number/);
    return response(url, JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", id: "zu.42", geometry: polygon,
      properties: { cadastral_number: "05:085:001:042", address: "г. Оскемен, пр. И. Есенберлина, 56", owner: "PRIVATE OWNER", IIN: "999999999999", phone: "PRIVATE PHONE" } }], numberMatched: 1 }), "application/json");
  } };
  const adapter = createWfsAdapter();
  const discovered = await adapter.discover({ target, externalIds: { cadastralNumber: "05:085:001:042" }, limit: 2 }, { http });
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records.length, 1);
  assert.deepEqual(discovered.records[0]!.data?.target, target);
  const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, { http }));
  assert.equal(calls.length, 3);
  assert.equal(normalized.geometries[0]!.kind, "land_parcel");
  assert.deepEqual(normalized.geometries[0]!.geometry, polygon);
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  assert.match(normalized.identity!.evidence[0]!.locator, /cadastral_number$/);
  assert.equal(normalized.identity!.evidence[0]!.quote, "05:085:001:042");
  assert.equal(normalized.metadata.ownershipEstablished, false);
  assert.ok(normalized.metadata.schemaUrl);
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "text" in projection && typeof projection.text === "string");
  assert.match(projection.text, /05:085:001:042/);
  assert.match(projection.text, /"layerRole":"land_parcel"/);
  assert.doesNotMatch(projection.text, /PRIVATE OWNER|999999999999|PRIVATE PHONE|project-park-line/);
  assert.match(String(normalized.metadata.publicFactsBasis), /6\(4\), 8\(4\).*adilet\.zan\.kz/u);
});

test("EGKN cannot turn planning elements or a spatial candidate into a project parcel", async () => {
  const http: HttpClient = { async request(url) {
    const request = new URL(url).searchParams.get("request");
    if (request === "GetCapabilities") return response(url, '<WFS_Capabilities><FeatureType><Name>egkn:pdp_05_085</Name><Title>Элементы ПДП</Title></FeatureType></WFS_Capabilities>', "text/xml");
    if (request === "DescribeFeatureType") return response(url, xsd, "text/xml");
    return response(url, JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", id: "pdp.7", geometry: polygon,
      properties: { address: "PARK LINE г. Оскемен, Есенберлина, 56" } }] }), "application/json");
  } };
  const adapter = createWfsAdapter();
  const result = await adapter.discover({ target, typeName: "egkn:pdp_05_085", bbox: [82.6, 49.9, 82.7, 50], limit: 1 }, { http });
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, { http }));
  assert.equal(normalized.geometries[0]!.kind, "planning_element");
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.metadata.geometryIsNotProjectLand, true);
  const misconfigured = createWfsAdapter({ layers: [{ typeName: "egkn:pdp_05_085", title: "Land", kind: "land_parcel" }] });
  assert.equal((await misconfigured.discover({ typeName: "egkn:pdp_05_085", bbox: [82.6, 49.9, 82.7, 50] }, { http })).access.status, "error");
});

test("EGKN reports an unavailable address field instead of silently fetching an unrelated sample", async () => {
  let featureRequests = 0;
  const http: HttpClient = { async request(url) {
    const request = new URL(url).searchParams.get("request");
    if (request === "GetCapabilities") return response(url, '<WFS_Capabilities><FeatureType><Name>egkn:zu_05_085</Name><Title>Земельные участки</Title></FeatureType></WFS_Capabilities>', "application/xml");
    if (request === "DescribeFeatureType") return response(url, '<xsd:schema xmlns:xsd="x"><xsd:element name="geom" type="gml:PolygonPropertyType"/></xsd:schema>', "application/xml");
    featureRequests += 1;
    throw new Error("Unbounded sample must not be fetched");
  } };
  const result = await createWfsAdapter().discover({ target, externalIds: { regionCode: "05_085" } }, { http });
  assert.equal(result.access.status, "no_coverage");
  assert.match(result.access.message, /XSD.*адреса/);
  assert.equal(result.records.length, 0);
  assert.equal(featureRequests, 0);
});

test("WFS XML service errors remain explicit access errors", async () => {
  const adapter = createWfsAdapter();
  const url = "https://map.gov4c.kz/geoserver/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=egkn:zu_05_085&count=2&startIndex=0&outputFormat=application/json&srsName=EPSG:4326";
  const http: HttpClient = { async request() { return response(url, '<ows:ExceptionReport xmlns:ows="ows"><ows:ExceptionText>Layer access denied</ows:ExceptionText></ows:ExceptionReport>', "text/xml"); } };
  const fetched = await adapter.fetch({ externalId: "test", url, data: { layer: { typeName: "egkn:zu_05_085", title: "Земельные участки", kind: "land_parcel" } } }, { http });
  assert.equal(fetched.access.status, "error");
  assert.match(fetched.access.message, /Layer access denied/);
  assert.equal(fetched.document, undefined);
});

function onePagePdf(text: string): Uint8Array {
  const escaped = text.replace(/[()\\]/g, "\\$&");
  const stream = `BT /F1 12 Tf 20 100 Td (${escaped}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let pdf = "%PDF-1.7\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return encoder.encode(pdf);
}

test("hearings target search follows extensionless PDF links, preserves versions, and proves a second project independently", async () => {
  const river: SourceTarget = { projectId: "river-project", projectName: "RIVER PARK", city: "Oskemen" };
  const pdf = onePagePdf("Residential complex RIVER PARK Oskemen. Published 15.10.2026");
  const calls: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, options) {
    calls.push({ url, options });
    if (url.includes("PublicHearingIndex")) {
      assert.equal(new URL(url).searchParams.get("projectName"), "RIVER PARK");
      assert.equal(new URL(url).searchParams.get("begin"), "01/01/2000");
      return response(url, '<main><input name="projectName" value="RIVER PARK"><div class="timeline-item"><h6>RIVER PARK Oskemen</h6><a href="/Public/PubHearings/PublicHearingDetail?hearingId=42">Подробнее</a></div></main>');
    }
    if (url.includes("PublicHearingDetail")) return response(url, '<main><h1>RIVER PARK Oskemen</h1><p>Опубликовано 15.10.2026</p><a href="/Public/PubHearings/LoadFile/999">Project report.pdf</a><a href="https://foreign.example/report.pdf">Foreign attachment.pdf</a></main>');
    assert.match(url, /LoadFile\/999$/);
    return response(url, pdf, "application/octet-stream", { etag: '"version-2"', "last-modified": "Thu, 15 Oct 2026 05:00:00 GMT" });
  } };
  const adapter = source("hearings");
  const discovered = await adapter.discover({ target: river, limit: 2 }, { http });
  assert.equal(discovered.records.length, 2);
  assert.match(discovered.records[1]!.url, /LoadFile\/999$/);
  assert.equal(calls.length, 2);
  const normalized = await adapter.normalize(await adapter.fetch(discovered.records[1]!, { http }));
  assert.match(normalized.text, /RIVER PARK Oskemen/);
  assert.equal(normalized.pages.length, 1);
  assert.equal(normalized.extractionStatus, "ready");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "river-project" });
  assert.equal(normalized.metadata.documentVersion, sha256(pdf));
  assert.equal(normalized.metadata.sourceEtag, '"version-2"');
  assert.match(String(normalized.metadata.discoveredOn), /hearingId=42/);
  assert.equal(normalized.metadata.publicDisplayPermission, false);
  assert.equal(normalized.metadata.publicFactsPermitted, undefined);
});

test("document identity uses document contents, not the target-looking result label or parent attachment", async () => {
  const adapter = source("hearings");
  const url = "https://hearings.ndbecology.gov.kz/Public/PubHearings/LoadFile/1000";
  const unrelated = response(url, "<main><h1>PARK LINE Алматы</h1><p>ЖК PARK LINE, Алматы, улица Садовая, 3</p></main>");
  const normalized = await adapter.normalize({ ...unrelated, record: { externalId: url, url, title: "PARK LINE Оскемен", data: { target, discoveredOn: "https://hearings.ndbecology.gov.kz/Public/PubHearings/PublicHearingDetail?hearingId=1" } } });
  assert.equal(normalized.identity?.status, "unrelated");
  assert.equal(normalized.identity?.subject, null);
  assert.doesNotMatch(normalized.text, /Оскемен/);
});

test("GOV.KZ SPA detail loads the official document API and retains exact company identity separately from project", async () => {
  const adapter = source("gov-akimat");
  const url = "https://www.gov.kz/org/vko/documents/details/77?lang=ru";
  const row = { id: 77, title: "Постановление", projects: "vko", content: '<p>Заявитель: ТОО «Mercury Construction», БИН 220740026935</p><a href="/uploads/2026/act.pdf">Постановление.pdf</a>',
    created_date: "2026-10-01T10:00:00Z", updated_date: "2026-10-15T10:00:00Z", full_text: [], other_files: [] };
  const http = nativeGovClient(async (requested) => {
    if (requested === url) return response(requested, '<html><body><div id="root"></div><script src="/app.js"></script></body></html>');
    assert.equal(requested, "https://www.gov.kz/api/v1/public/content-manager/documents/77");
    return response(requested, JSON.stringify(row), "application/json");
  });
  const discovery = await adapter.discover({ url, target, limit: 2 }, { http });
  assert.equal(discovery.records.length, 2);
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.match(normalized.text, /220740026935/);
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal-id" });
  assert.equal(normalized.metadata.documentId, "77");
  assert.equal(normalized.metadata.sourceUpdatedAt, row.updated_date);
  assert.equal(normalized.rawHash, sha256(encoder.encode(JSON.stringify(row))));
  assert.equal(normalized.provenance[0]!.locator, "json:$.content");
  assert.equal(normalized.metadata.ownershipEstablished, false);
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "text" in projection && typeof projection.text === "string");
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.match(projection.text, /"documentId":"77"/);
  assert.match(projection.text, /"institutionCode":"vko"/);
  assert.doesNotMatch(projection.text, /Заявитель|Mercury|220740026935|Постановление\.pdf/);
  const changed = { ...row, content: `${row.content}<p>Выдано 16.10.2026</p>` };
  const second = await adapter.normalize({ ...response("https://www.gov.kz/api/v1/public/content-manager/documents/77", JSON.stringify(changed), "application/json"), record: discovery.records[0]! });
  assert.notEqual(second.significantHash, normalized.significantHash);
});

test("source failures, ignored filters and registration landings are never successful empty registries", async () => {
  const forbidden: HttpClient = { async request() { return { access: { status: "forbidden", message: "HTTP 403: public search forbidden", checkedAt: at, httpStatus: 403 } }; } };
  const failed = await source("gov-akimat").discover({ target, limit: 2 }, { http: forbidden });
  assert.equal(failed.access.status, "forbidden");
  assert.deepEqual(failed.records, []);
  const ignored: HttpClient = { async request(url) { return response(url, '<main><h1>Единый экологический портал</h1><a href="https://ndbecology.gov.kz">Общественные слушания</a></main>'); } };
  const ignoredResult = await source("ecoportal").discover({ target, limit: 2 }, { http: ignored });
  assert.equal(ignoredResult.access.status, "unsupported");
  assert.match(ignoredResult.access.message, /не подтвердил применение фильтра/);
  assert.equal((await source("gosexpertiza").discover({ url: "https://www.gosexpertiza.kz/", target }, { http: ignored })).access.status, "needs_configuration");
  const loginUrl = "https://ecoportal.kz/Account/LogOn";
  const login: HttpClient = { async request() { return response(loginUrl, '<form><input type="password"></form>'); } };
  const loginResult = await source("ecoportal").discover({ target, limit: 2 }, { http: login });
  assert.equal(loginResult.access.status, "needs_authentication");
  assert.equal(loginResult.access.action, loginUrl);
});

test("EPSD follows only its evidenced official authentication host and reports the actual account requirement", async () => {
  const registration = "https://epsd.kz/Modules/security/Account/Register";
  const login = "https://id.epsd.kz/cas/login?service=private-oidc-state";
  const requested: string[] = [];
  const http: HttpClient = { async request(url, options) {
    requested.push(url);
    assert.deepEqual(options?.allowedHosts, ["epsd.kz", "www.epsd.kz", "id.epsd.kz"]);
    assert.deepEqual(options?.authentication, { origin: "https://epsd.kz", headers: { cookie: "session=private" } });
    if (url === "https://epsd.kz/Home/Main") return response(url,
      '<main><a href="/Modules/Requests/Requests/Index">Личный кабинет</a><a href="/Modules/security/Account/Register">Регистрация</a></main>');
    assert.equal(url, "https://epsd.kz/Modules/Requests/Requests/Index");
    return response(login, '<title>Вход в систему</title><form><input name="username"><input name="password" type="password"></form>');
  } };
  const result = await source("epsd").discover({ target, limit: 2 }, { http, credentials: { cookie: "session=private" } });
  assert.equal(result.access.status, "needs_authentication");
  assert.equal(result.access.action, registration);
  assert.match(result.access.message, /https:\/\/id\.epsd\.kz\/cas\/login/);
  assert.match(result.access.message, /учетную запись/);
  assert.doesNotMatch(JSON.stringify(result), /private-oidc-state|session=private|unexpected_host/);
  assert.deepEqual(result.records, []);
  assert.deepEqual(requested, ["https://epsd.kz/Home/Main", "https://epsd.kz/Modules/Requests/Requests/Index"]);
  const outside = await source("epsd").discover({ url: "https://id.epsd.kz.attacker.example/cas/login", target },
    { http: { async request() { assert.fail("A host outside the exact EPSD allowlist must never be requested"); } } });
  assert.equal(outside.access.status, "error");
  assert.deepEqual(outside.records, []);
});

test("EPSD registration, redirected login and CAPTCHA are access gates rather than fetched project documents", async () => {
  const registration = "https://epsd.kz/Modules/security/Account/Register";
  const documentUrl = "https://epsd.kz/Modules/Requests/Document/Statements";
  for (const [url, html, status] of [
    [registration, '<title>Регистрация</title><form id="form2"><input type="password"><input type="password"></form>', "needs_authentication"],
    ["https://id.epsd.kz/cas/login", '<title>Вход в систему</title><form><input type="password"></form>', "needs_authentication"],
    ["https://id.epsd.kz/cas/login", '<form><input type="password"><div class="g-recaptcha"></div></form>', "needs_user_action"],
  ] as const) {
    const http: HttpClient = { async request() { return response(url, html); } };
    const fetched = await source("epsd").fetch({ externalId: documentUrl, url: documentUrl, kind: "document" }, { http });
    assert.equal(fetched.access.status, status);
    assert.equal(fetched.access.action, registration);
    assert.equal(fetched.document, undefined);
    const discovered = await source("epsd").discover({ url: url === registration ? registration : documentUrl, target }, { http });
    assert.equal(discovered.access.status, status);
    assert.equal(discovered.access.action, registration);
    assert.deepEqual(discovered.records, []);
  }
});

test("known official PDF discovery keeps private cookies origin-scoped and does not carry them into records", async () => {
  const url = "https://www.gosexpertiza.kz/sites/gosexpertiza/files/conclusion.pdf";
  const pdf = onePagePdf("Conclusion for RIVER PARK Oskemen");
  const http: HttpClient = { async request(requested, options) {
    assert.equal(options?.headers?.cookie, undefined);
    assert.deepEqual(options?.authentication, { origin: "https://www.gosexpertiza.kz", headers: { cookie: "session=private-test" } });
    return response(requested, pdf, "application/pdf");
  } };
  const discovery = await source("gosexpertiza").discover({ url, target, limit: 1 }, { http, credentials: { cookie: "session=private-test" } });
  assert.equal(discovery.access.status, "available");
  assert.doesNotMatch(JSON.stringify(discovery.records[0]!.data), /private-test|session=/);
});

test("configured direct documents paginate originals without refetch and use the ordinary exported fetch/normalize path", async () => {
  const adapter = source("epsd");
  const urls = Array.from({ length: 12 }, (_, index) => `https://epsd.kz/documents/configured-${index}.txt`);
  const calls: string[] = [];
  const http: HttpClient = { async request(url) { calls.push(url); return response(url, "PARK LINE, Оскемен, пр. И. Есенберлина56", "text/plain"); } };
  const context = { http, settings: { documentUrls: [...urls, urls[0]!] } };
  const records = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await adapter.discover({ target, ...(cursor ? { cursor } : {}) }, context);
    assert.equal(page.access.status, "available");
    assert.equal(page.coverage.complete, false);
    sizes.push(page.records.length);
    for (const record of page.records) {
      assert.deepEqual(record.data?.target, target);
      const fetched = await adapter.fetch(record, context);
      assert.equal(fetched.document, record.document, "Discovery's acquired body is reused by the ordinary fetch");
    }
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(sizes, [5, 5, 2]);
  assert.deepEqual(records.map(record => record.url), urls);
  assert.deepEqual(calls, urls);
  const normalized = await adapter.normalize(await adapter.fetch(records[0]!, context));
  assert.match(normalized.text, /PARK LINE/);
  assert.equal(normalized.sourceId, "epsd");
});

test("configured direct documents retain attachment tails, native provenance and the existing twenty-link cap", async () => {
  const adapter = source("epsd");
  const root = "https://epsd.kz/documents/card.html";
  const other = "https://epsd.kz/documents/already-configured.pdf";
  const links = Array.from({ length: 25 }, (_, index) => `https://epsd.kz/documents/attachment-${index}.pdf`);
  const calls: string[] = [];
  const http: HttpClient = { async request(url) {
    calls.push(url);
    if (url === other) return response(url, "Known document", "text/plain");
    assert.equal(url, root, "Attachment URLs are returned, not fetched recursively during discovery");
    return response(url, `<main>PARK LINE <a href="${other}">Already configured</a>${links.map((link, index) => `<a href="${link}">File ${index}</a>`).join("")}<a href="http://127.0.0.1/private.pdf">Rejected</a></main>`);
  } };
  const context = { http, settings: { documentUrls: [root, other] } };
  const records = [];
  let cursor: string | undefined;
  do {
    const page = await adapter.discover({ target, ...(cursor ? { cursor } : {}) }, context);
    assert.equal(page.access.status, "available");
    assert.ok(page.records.length <= 5);
    assert.match(page.coverage.limitations.join(" "), /100.*5.*20/);
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(calls, [root, other]);
  assert.equal(records.length, 21, "Two roots plus nineteen unique attachments within the twenty-link card cap");
  assert.equal(new Set(records.map(record => record.externalId)).size, records.length);
  assert.deepEqual(records.slice(2).map(record => record.url), links.slice(0, 19));
  assert.equal((records[0]!.data?.linkedDocuments as unknown[]).length, 20);
  assert.deepEqual(records[0]!.data?.rejectedAttachmentUrls, ["http://127.0.0.1/private.pdf"]);
  for (const record of records.slice(2)) {
    assert.deepEqual(record.data?.target, target);
    assert.equal(record.data?.discoveredOn, root);
    assert.equal(record.data?.parentExternalId, root);
    assert.match(String(record.data?.discoveryLocator), /^html:a:\d+$/);
  }
});

test("configured direct documents bind opaque continuation to source, ordered input and cadastral settings before HTTP", async () => {
  const adapter = source("epsd");
  const urls = Array.from({ length: 7 }, (_, index) => `https://epsd.kz/documents/bound-${index}.txt`);
  const snapshots = new Map<string, unknown>();
  let calls = 0;
  const http: HttpClient = { async request(url) { calls += 1; return response(url, "PARK LINE", "text/plain", { "set-cookie": "not-snapshot-data" }); } };
  const context = { http, credentials: { cookie: "private-fixture-session" }, settings: { documentUrls: urls, cadastralNumber: "05-085-001-042" },
    async saveDiscoveryContinuation(value: unknown) { const text = JSON.stringify(value); const key = sha256(text); snapshots.set(key, JSON.parse(text)); return key; },
    async loadDiscoveryContinuation(key: string) { return snapshots.get(key); } };
  const first = await adapter.discover({ target }, context);
  assert.equal(first.records.length, 5);
  assert.ok(first.nextCursor);
  const envelope = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8"));
  assert.deepEqual(Object.keys(envelope).sort(), ["key", "scope", "version"]);
  assert.doesNotMatch(JSON.stringify([...snapshots.values()]), /private-fixture-session|not-snapshot-data|"body"|"document"/);
  const forbiddenHttp: HttpClient = { async request() { assert.fail("Changed or corrupt cursors must fail before HTTP"); } };
  const rejected = [
    await adapter.discover({ target: { ...target, projectId: "other" }, cursor: first.nextCursor }, { ...context, http: forbiddenHttp }),
    await adapter.discover({ target, limit: 2, cursor: first.nextCursor }, { ...context, http: forbiddenHttp }),
    await adapter.discover({ target, cursor: first.nextCursor }, { ...context, http: forbiddenHttp, settings: { ...context.settings, documentUrls: [...urls].reverse() } }),
    await adapter.discover({ target, cursor: first.nextCursor }, { ...context, http: forbiddenHttp, settings: { ...context.settings, cadastralNumber: "different" } }),
    await source("ecoportal").discover({ target, cursor: first.nextCursor }, { ...context, http: forbiddenHttp }),
    await adapter.discover({ target, cursor: "invalid!" }, { ...context, http: forbiddenHttp }),
    await adapter.discover({ target }, { ...context, http: forbiddenHttp, settings: { documentUrls: Array.from({ length: 101 }, () => urls[0]!) } }),
    await adapter.discover({ target }, { ...context, http: forbiddenHttp, settings: { documentUrls: [...urls, "http://127.0.0.1/private.pdf"] } }),
  ];
  const tampered = structuredClone(snapshots.get(envelope.key)) as { pending: { url: string }[] };
  tampered.pending[0]!.url = "http://127.0.0.1/private.pdf";
  rejected.push(await adapter.discover({ target, cursor: Buffer.from(JSON.stringify(tampered)).toString("base64url") }, { ...context, http: forbiddenHttp }));
  for (const page of rejected) { assert.equal(page.access.status, "error"); assert.deepEqual(page.records, []); }
  const last = await adapter.discover({ target, cursor: first.nextCursor }, context);
  assert.equal(last.access.status, "available");
  assert.deepEqual(last.records.map(record => record.url), urls.slice(5));
  assert.equal(last.nextCursor, undefined);
  assert.equal(calls, 7);
  const hundred = await adapter.discover({ target }, { http, settings: { documentUrls: Array.from({ length: 100 }, (_, index) => `https://epsd.kz/documents/max-${index}.txt`) } });
  assert.equal(hundred.access.status, "available");
  assert.equal(hundred.records.length, 5);
  assert.ok(hundred.nextCursor);
});

test("configured direct documents retain a failed head and successful records without skipping or refetching prior pages", async () => {
  const adapter = source("epsd");
  const urls = Array.from({ length: 4 }, (_, index) => `https://epsd.kz/documents/failure-${index}.txt`);
  for (const throws of [false, true]) {
    const calls: string[] = [];
    let fail = true;
    const http: HttpClient = { async request(url) {
      calls.push(url);
      if (url === urls[1] && fail) {
        if (throws) throw new Error("Offline replay");
        return { access: { status: "forbidden", message: "HTTP 403", checkedAt: at, httpStatus: 403 } };
      }
      return response(url, "PARK LINE", "text/plain");
    } };
    const context = { http, settings: { documentUrls: urls } };
    const first = await adapter.discover({ target }, context);
    assert.equal(first.access.status, throws ? "error" : "forbidden");
    assert.deepEqual(first.records.map(record => record.url), urls.slice(0, 1));
    assert.ok(first.nextCursor);
    const stopped = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8"));
    assert.equal(stopped.pending[0].url, urls[1]);
    fail = false;
    const rest = await adapter.discover({ target, cursor: first.nextCursor }, context);
    assert.equal(rest.access.status, "available");
    assert.deepEqual(rest.records.map(record => record.url), urls.slice(1));
    assert.equal(rest.nextCursor, undefined);
    assert.deepEqual(calls, [urls[0], urls[1], urls[1], urls[2], urls[3]]);
    fail = true;
    const emptyFailure = await adapter.discover({ target }, { http, settings: { documentUrls: [urls[1]!] } });
    assert.equal(emptyFailure.access.status, throws ? "error" : "forbidden");
    assert.deepEqual(emptyFailure.records, []);
    assert.ok(emptyFailure.nextCursor);
  }
});

test("EGKN queries real-estate street and house fields without calling them land parcels", async () => {
  const http: HttpClient = { async request(url, options) {
    const request = new URL(url).searchParams.get("request");
    if (request === "GetCapabilities") return response(url, '<WFS_Capabilities><FeatureType><Name>egkn:ned_05_085</Name><Title>Строения и недвижимость</Title></FeatureType></WFS_Capabilities>', "text/xml");
    if (request === "DescribeFeatureType") {
      assert.ok(options?.acceptedMediaTypes?.includes("application/gml+xml"), "GeoServer serves the actual XSD as GML 3.2, not text/xml");
      return response(url, '<xsd:schema xmlns:xsd="x"><xsd:element name="kad_n" type="xsd:string"/><xsd:element name="name_ulic" type="xsd:string"/><xsd:element name="nomer_dom" type="xsd:string"/><xsd:element name="geom" type="gml:MultiSurfacePropertyType"/></xsd:schema>', "application/gml+xml");
    }
    const filter = new URL(url).searchParams.get("filter")!;
    assert.match(filter, /ValueReference>name_ulic</);
    assert.match(filter, /Literal>\*Есенберлина\*</);
    assert.match(filter, /ValueReference>nomer_dom</);
    assert.match(filter, /Literal>56</);
    assert.match(filter, /fes:BBOX/);
    assert.equal(new URL(url).searchParams.has("bbox"), false, "FES filter and BBOX query parameter are mutually exclusive");
    return response(url, JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", id: "ned.7", geometry: polygon,
      properties: { kad_n: "05:085:001:888", name_ulic: "Есенберлина", nomer_dom: "56" } }] }), "application/json");
  } };
  const adapter = createWfsAdapter();
  const discovery = await adapter.discover({ target, bbox: [82.6, 49.9, 82.7, 50], limit: 1 }, { http });
  assert.equal(discovery.records.length, 1);
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.equal(normalized.geometries[0]!.kind, "building_footprint");
  assert.equal(normalized.metadata.geometryIsNotProjectLand, true);
  assert.equal(normalized.identity?.status, "ambiguous", "Street/house without source city is only a candidate");
  assert.equal(normalized.identity?.subject, null);
});

test("regional expertise rows keep project-specific dates, stable identity through reordering, and exclude expert contacts", async () => {
  const adapter = source("gosexpertiza");
  const row = { title: "РП RIVER PARK, город Оскемен, улица Бейбитшилик 7", customer: 'ТОО "River Construction"', designer: 'ТОО "Project Design"',
    type: 1, contractdate: "01.10.2026", ActualIssueConclusionDate: "15.10.2026", expert: "PRIVATE PERSON", phone: "PRIVATE PHONE" };
  const other = { title: "Иной жилой дом в городе Семей", customer: 'ТОО "Other"', contractdate: "01.10.2026", type: 0 };
  const river: SourceTarget = { projectId: "river-project", projectName: "RIVER PARK", city: "Оскемен", address: "ул. Бейбитшилик 7" };
  const http: HttpClient = { async request(url) {
    if (url.includes("/about/podraz")) return response(url, "<script>\nvar gm_t={\n  112:['Усть-Каменогорск',0,0,'east']\n};\n</script>");
    assert.equal(url, "https://www.gosexpertiza.kz/@/files/gosexpertiza/map/data112.json");
    return response(url, JSON.stringify([other, row]), "application/json");
  } };
  const discovery = await adapter.discover({ target: river, limit: 2 }, { http });
  assert.equal(discovery.records.length, 1);
  const fetched = await adapter.fetch(discovery.records[0]!, { http });
  const normalized = await adapter.normalize(fetched);
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "river-project" });
  assert.equal(normalized.dates.find((date) => date.kind === "conclusion_issued_at")?.value, "2026-10-15");
  assert.equal(normalized.participants.find((participant) => participant.role === "customer")?.name, 'ТОО "River Construction"');
  assert.doesNotMatch(normalized.text, /PRIVATE PERSON|PRIVATE PHONE/);
  assert.doesNotMatch(JSON.stringify(normalized.metadata), /PRIVATE PERSON|PRIVATE PHONE/);
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "text" in projection && typeof projection.text === "string");
  assert.match(projection.text, /River Construction|RIVER PARK/);
  assert.doesNotMatch(projection.text, /PRIVATE PERSON|PRIVATE PHONE/);
  const reordered = await adapter.normalize({ ...response(fetched.document!.url, JSON.stringify([{ ...row, expert: "DIFFERENT PERSON" }, other]), "application/json"), record: fetched.record });
  assert.equal(reordered.significantHash, normalized.significantHash);
  assert.equal(reordered.metadata.registryRowIndex, 0);
});

test("a supplied cadastral number requires a labeled exact document value, not a substring", async () => {
  const adapter = source("hearings");
  const url = "https://hearings.ndbecology.gov.kz/Public/PubHearings/LoadFile/123";
  const record = { externalId: url, url, data: { target, cadastralNumber: "05:085:001:42" } };
  const exact = await adapter.normalize({ ...response(url, "<main>Кадастровый номер: 05:085:001:42</main>"), record });
  assert.deepEqual(exact.identity?.subject, { type: "project", id: target.projectId });
  assert.equal(exact.metadata.ownershipEstablished, false);
  const substring = await adapter.normalize({ ...response(url, "<main>Кадастровый номер: 05:085:001:420</main>"), record });
  assert.notEqual(substring.identity?.status, "matched");
  assert.equal(substring.identity?.subject, null);
});

test("malformed successful native document responses are errors rather than no-documents findings", async () => {
  for (const payload of [
    '[{"id":17,"unknown":"schema changed"}]', '{"status":500,"error":"Internal Server Error"}', "not JSON",
    '[{"id":17,"title":"Документ","projects":["vko","../outside"]}]',
    '[{"id":17,"title":"Документ","projects":"vko-other"}]',
  ]) {
    const http = nativeGovClient(async (url) => response(url, payload, "application/json"));
    const discovery = await source("gov-akimat").discover({ query: "PARK LINE", target, limit: 2 }, { http, settings: { projects: "vko" } });
    assert.equal(discovery.access.status, "error", payload);
    assert.match(discovery.access.message, /GOV.KZ documents/);
    assert.equal(discovery.records.length, 0);
  }
});

test("EGKN accepts the actual null CRS on an empty targeted collection without fabricating geometry", async () => {
  const url = "https://map.gov4c.kz/geoserver/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=egkn:ned_05_085&count=2&startIndex=0&outputFormat=application/json&srsName=EPSG:4326";
  const record = { externalId: "ned-target", url, data: { target, layer: { typeName: "egkn:ned_05_085", kind: "building_footprint", title: "Строения и недвижимость" } } };
  const normalized = await createWfsAdapter().normalize({ ...response(url, '{"type":"FeatureCollection","features":[],"crs":null,"numberMatched":0}', "application/json"), record });
  assert.equal(normalized.metadata.numberReturned, 0);
  assert.deepEqual(normalized.geometries, []);
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
});

test("hearing venue and initiator contact addresses cannot identify the construction property", async () => {
  const adapter = source("hearings");
  const url = "https://hearings.ndbecology.gov.kz/Public/PubHearings/PublicHearingDetail?hearingId=77";
  const record = { externalId: url, url, data: { target } };
  const venueOnly = await adapter.normalize({ ...response(url, '<main><p><b>По проекту:</b> Реконструкция склада в городе Семей</p><p><b>1.2. Место проведения:</b> PARK LINE, Оскемен, Есенберлина, 56</p><p><b>1.3. Контакты:</b> PARK LINE Оскемен Есенберлина 56</p></main>'), record });
  assert.notEqual(venueOnly.identity?.status, "matched");
  assert.equal(venueOnly.identity?.subject, null);
  assert.match(venueOnly.text, /Есенберлина, 56/);
  const actualProject = await adapter.normalize({ ...response(url, '<main><p><b>По проекту:</b> Строительство жилого дома в городе Оскемен, проспект И. Есенберлина, дом 56</p><p><b>1. Инициатор:</b> ТОО «Mercury Construction»</p><p><b>1.1. БИН:</b> 220740026935</p><p><b>1.2. Место проведения:</b> Алматы, другая улица 5</p></main>'), record });
  assert.deepEqual(actualProject.identity?.subject, { type: "project", id: target.projectId });
  assert.ok(actualProject.identity?.evidence.every((item) => item.locator.startsWith("html:p:")));
  assert.ok(actualProject.identity?.evidence.every((item) => !item.quote?.includes("Место проведения")));
  const unrecognized = await adapter.normalize({ ...response(url, '<main><h1>PARK LINE Оскемен Есенберлина 56</h1></main>'), record });
  assert.equal(unrecognized.identity?.status, "ambiguous");
  assert.equal(unrecognized.identity?.subject, null);
});

test("hearing discovery derives a bounded regional street query from fused addresses and excludes unrelated result labels", async () => {
  const queries: URL[] = [];
  const http: HttpClient = { async request(value) {
    const url = new URL(value);
    if (url.pathname.includes("PublicHearingIndex")) {
      queries.push(url);
      assert.equal(url.searchParams.get("oblast"), "54518");
      const query = url.searchParams.get("projectName");
      if (query === "PARK LINE") return response(value, '<main><input name="projectName" value="PARK LINE"><span>Всего: 0</span></main>');
      assert.equal(query, "Есенберлина");
      return response(value, '<main><input name="projectName" value="Есенберлина"><div class="timeline-item"><h6>Склад в городе Семей, Есенберлина 56</h6><a href="/Public/PubHearings/PublicHearingDetail?hearingId=1">Подробнее</a></div><div class="timeline-item"><h6>Строительство жилого дома в городе Оскемен, Есенберлина 56</h6><a href="/Public/PubHearings/PublicHearingDetail?hearingId=2">Подробнее</a></div></main>');
    }
    assert.equal(url.searchParams.get("hearingId"), "2");
    return response(value, "<main><p><b>По проекту:</b> Строительство жилого дома в городе Оскемен, Есенберлина 56</p></main>");
  } };
  const configured = createSources().find(source => source.id === "hearings")!;
  const discovery = await source("hearings").discover(discoveryDefaults(configured, { target, limit: 1 }), { http });
  assert.equal(queries.length, 2);
  assert.equal(discovery.records.length, 1);
  assert.equal(new URL(discovery.records[0]!.url).searchParams.get("hearingId"), "2");
});

test("EGKN uses stored target points only for bounded candidates and exact target cadastral IDs take precedence", async () => {
  const http: HttpClient = { async request(value) {
    const url = new URL(value);
    if (url.searchParams.get("request") === "GetCapabilities") return response(value, '<WFS_Capabilities><FeatureType><Name>egkn:zu_05_085</Name><Title>Земельные участки</Title></FeatureType></WFS_Capabilities>', "text/xml");
    if (url.searchParams.get("request") === "DescribeFeatureType") return response(value, xsd, "text/xml");
    return response(value, JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", id: "parcel.8", geometry: polygon,
      properties: url.searchParams.has("filter") ? { cadastral_number: "05:085:001:008" } : {} }] }), "application/json");
  } };
  const adapter = createWfsAdapter();
  const pointTarget: SourceTarget = { projectId: "river-park", projectName: "RIVER PARK", city: "Оскемен", point: [82.65, 49.95] };
  const nearby = await adapter.discover({ target: pointTarget, limit: 1 }, { http });
  assert.equal(nearby.records.length, 1);
  const nearbyUrl = new URL(nearby.records[0]!.url);
  assert.ok(nearbyUrl.searchParams.has("bbox"));
  assert.equal(nearby.records[0]!.data?.geometryBasis, "target_point");
  const candidate = await adapter.normalize(await adapter.fetch(nearby.records[0]!, { http }));
  assert.equal(candidate.identity?.status, "ambiguous");
  assert.equal(candidate.identity?.subject, null);
  assert.equal(candidate.metadata.ownershipEstablished, false);
  const cadastralNumbers = ["05:085:001:007", "05:085:001:008"];
  const exact = await adapter.discover({ target: { ...pointTarget, cadastralNumbers }, limit: 1 }, { http });
  const exactUrl = new URL(exact.records[0]!.url);
  assert.equal(exactUrl.searchParams.has("bbox"), false);
  assert.match(exactUrl.searchParams.get("filter")!, /<fes:Or>/);
  assert.ok(cadastralNumbers.every((value) => exactUrl.searchParams.get("filter")!.includes(value)));
  const matched = await adapter.normalize(await adapter.fetch(exact.records[0]!, { http }));
  assert.deepEqual(matched.identity?.subject, { type: "project", id: pointTarget.projectId });
  assert.equal(matched.identity?.evidence[0]!.quote, cadastralNumbers[1]);
  assert.deepEqual(matched.metadata.cadastralNumbers, cadastralNumbers);
  assert.equal(matched.metadata.ownershipEstablished, false);
});

test("official hearing facts exclude meeting venues and unknown-rights personal project rows stay private", async () => {
  const hearingUrl = "https://hearings.ndbecology.gov.kz/Public/PubHearings/PublicHearingDetail?hearingId=123";
  const hearing = await source("hearings").normalize({ ...response(hearingUrl, '<main><p><b>№ регистрации:</b> 26140835001</p><p><b>По проекту:</b> Строительство ЖК PARK LINE, Оскемен, Есенберлина 56</p><p><b>1. Инициатор:</b> Товарищество с ограниченной ответственностью "Mercury Construction"</p><p><b>1.1. БИН:</b> 220740026935</p><p><b>1.2. Место проведения:</b> PRIVATE VENUE</p><p><b>1.3. Контакты:</b> PRIVATE CONTACT</p></main>'),
    record: { externalId: hearingUrl, url: hearingUrl, data: { target } } });
  const projection = hearing.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "text" in projection && typeof projection.text === "string");
  assert.equal(hearing.metadata.publicFactsPermitted, true);
  assert.match(projection.text, /26140835001|Mercury Construction|220740026935|Есенберлина 56/);
  assert.doesNotMatch(projection.text, /PRIVATE VENUE|PRIVATE CONTACT/);
  const row = { title: "PARK LINE, город Оскемен, Есенберлина 56", customer: "ИП Иванов Иван Иванович", contractdate: "01.10.2026", type: 0 };
  const http: HttpClient = { async request(url) {
    return url.includes("/about/podraz") ? response(url, "<script>\nvar gm_t={\n112:['Усть-Каменогорск',0,0,'east']\n};\n</script>") :
      response(url, JSON.stringify([row]), "application/json");
  } };
  const adapter = source("gosexpertiza");
  const discovery = await adapter.discover({ target, limit: 1 }, { http });
  assert.equal(discovery.records.length, 1);
  const personal = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.equal(personal.metadata.publicProjection, undefined);
  assert.equal(personal.metadata.publicFactsPermitted, undefined);
  assert.equal(personal.metadata.rawPublicDisplay, false);
  const pdfUrl = "https://www.gosexpertiza.kz/sites/gosexpertiza/files/conclusion.pdf";
  const pdf = await adapter.normalize({ ...response(pdfUrl, onePagePdf("Creative project text"), "application/pdf"),
    record: { externalId: pdfUrl, url: pdfUrl, data: { target } } });
  assert.equal(pdf.metadata.publicProjection, undefined);
  assert.equal(pdf.metadata.publicFactsPermitted, undefined);
});

test("narrative hearing attachments distinguish a namesake hotel from an independently described residential project", async () => {
  const scope: SourceTarget = { projectId: "cedar", projectName: "Cedar Crest", city: "Оскемен" };
  const url = "https://ecoportal.kz/Public/PubHearings/LoadFile/cedar-report";
  const hotel = "В селе Кедровое строят эко-отель «Cedar Crest». Авиарейс свяжет курорт с Оскеменом.";
  for (const residential of [false, true]) {
    const html = `<title>Оскемен — новости региона</title><main><p>${hotel}</p>
      ${residential ? '<p>В Оскемене строится ЖК «Cedar Crest» на 180 квартир.</p>' : ""}</main>`;
    const fetched = { ...response(url, html), record: { externalId: url, url, kind: "document" as const, data: { target: scope } } };
    const normalized = await source("hearings").normalize(fetched);
    assert.equal(normalized.identity?.status, residential ? "matched" : "unrelated");
    assert.deepEqual(normalized.identity?.subject, residential ? { type: "project", id: scope.projectId } : null);
    assert.match(normalized.text, /эко-отель «Cedar Crest»/u);
    assert.equal(new TextDecoder().decode(fetched.document.body), html, "Identity never rewrites the original attachment bytes");
  }
});

test("native GOV document filters discover root rows, read original detail JSON and retain guarded original attachments", async () => {
  const row = { id: 8042, projects: ["akimvko; vko-oskemen", "vko-oskemen"], title: "Постановление об изменении плана",
    documentnumber: "42", created_date: "2026-10-01T10:00:00Z", updated_date: "2026-10-15T10:00:00Z", type: 1,
    content: "<p>Строительство ЖК PARK LINE, город Оскемен, проспект И. Есенберлина, дом 56.</p>",
    full_text: [{ name: "План.pdf", file: { url: "/uploads/2026/plan.pdf" } }],
    other_files: [{ name: "Приложение.pdf", url: "/uploads/2026/appendix.pdf" }, { name: "Неофициальный.pdf", url: "https://foreign.example/appendix.pdf" }] };
  const calls: URL[] = [];
  const pdf = onePagePdf("Original plan attachment");
  const http = nativeGovClient(async (value) => {
    const url = new URL(value);
    calls.push(url);
    if (url.pathname === "/api/v1/public/content-manager/documents") {
      assert.equal(url.searchParams.get("projects"), "vko-oskemen");
      assert.equal(url.searchParams.get("page"), "1");
      assert.equal(url.searchParams.get("size"), "5");
      assert.equal(url.searchParams.get("sort-by"), "created_date:DESC");
      assert.equal(url.searchParams.has("title") && url.searchParams.has("content"), false);
      return response(value, url.searchParams.has("title") ? "[]" : JSON.stringify([row]), "application/json");
    }
    if (url.pathname === "/org/vko-oskemen/documents/details/8042") return response(value, '<div id="root"></div>');
    if (url.pathname === "/api/v1/public/content-manager/documents/8042") {
      return response(value, JSON.stringify(row), "application/json", { "set-cookie": "do-not-persist=private-native", etag: '"detail-v1"' });
    }
    assert.equal(url.pathname, "/uploads/2026/plan.pdf");
    return response(value, pdf, "application/pdf");
  });
  const adapter = source("gov-akimat");
  const discovery = await adapter.discover({ query: "PARK LINE", target, limit: 5 }, { http, settings: { projects: "vko-oskemen" } });
  assert.equal(discovery.access.status, "available");
  assert.deepEqual(discovery.records.map((record) => new URL(record.url).pathname), [
    "/org/vko-oskemen/documents/details/8042", "/uploads/2026/plan.pdf", "/uploads/2026/appendix.pdf",
  ]);
  const queries = calls.filter((url) => url.pathname === "/api/v1/public/content-manager/documents");
  assert.equal(queries[0]!.searchParams.get("title"), "contains:PARK LINE");
  assert.equal(queries[1]!.searchParams.get("content"), "contains:PARK LINE");
  assert.equal(discovery.records[0]!.data?.discoveredOn, queries[1]!.href);
  assert.deepEqual(discovery.records[0]!.data?.rejectedAttachmentUrls, ["https://foreign.example/appendix.pdf"]);
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  assert.deepEqual(normalized.metadata.projects, ["akimvko", "vko-oskemen"]);
  assert.equal(normalized.metadata.documentId, "8042");
  assert.equal(normalized.metadata.ownershipEstablished, false);
  assert.equal(normalized.metadata.permitStatus, undefined);
  assert.equal(normalized.project, undefined);
  assert.equal(normalized.rawHash, sha256(encoder.encode(JSON.stringify(row))));
  assert.equal(normalized.provenance[0]!.sourceUrl, "https://www.gov.kz/api/v1/public/content-manager/documents/8042");
  assert.deepEqual(normalized.participants, []);
  const fetchedAttachment = await adapter.fetch(discovery.records[1]!, { http });
  assert.equal(fetchedAttachment.access.status, "available");
  assert.deepEqual(fetchedAttachment.document!.body, pdf);
  assert.doesNotMatch(JSON.stringify({ discovery, normalized }), /private-native|private-other|set-cookie/);
  assert.equal(calls.some((url) => url.pathname === "/api/v2/search"), false);
});

test("native title-only and content-only results are independent alternatives and cross-post duplicates are one document", async () => {
  const titleOnly = { id: 901, projects: "vko; akimvko", title: "PARK LINE", content: "<p>Архивная карточка</p>", full_text: [], other_files: [] };
  const bodyOnly = { id: 902, projects: ["vko", "akimvko"], title: "Перечень объектов", content: "<p>ЖК PARK LINE находится в городе Алматы.</p>", full_text: [], other_files: [] };
  const http = nativeGovClient(async (value) => {
    const url = new URL(value);
    if (url.pathname === "/api/v1/public/content-manager/documents") {
      assert.equal(url.searchParams.has("projects"), false, "Unscoped native discovery must remain a filtered search, not a generic page");
      assert.equal(url.searchParams.has("title") && url.searchParams.has("content"), false);
      return response(value, JSON.stringify(url.searchParams.has("title") ? [titleOnly] : [titleOnly, bodyOnly]), "application/json");
    }
    if (url.pathname.startsWith("/org/")) return response(value, '<div id="root"></div>');
    return response(value, JSON.stringify(url.pathname.endsWith("/901") ? titleOnly : bodyOnly), "application/json");
  });
  const adapter = source("gov-akimat");
  const discovery = await adapter.discover({ query: "PARK LINE", target, limit: 5 }, { http });
  assert.equal(discovery.access.status, "available");
  assert.equal(discovery.records.length, 2);
  const titleResult = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.equal(titleResult.identity?.status, "ambiguous", "A catalogue title alone cannot bind a project or developer");
  const otherCity = await adapter.normalize(await adapter.fetch(discovery.records[1]!, { http }));
  assert.equal(otherCity.identity?.status, "unrelated");
  assert.equal(otherCity.identity?.subject, null);
  assert.equal(otherCity.metadata.permitStatus, undefined);
});

test("native target query bounds retain exact BIN ahead of project and address without inferring a developer role", async () => {
  const row = { id: 903, projects: "vko", title: "Реестр заявителей",
    content: "<p>ТОО «Mercury Construction», БИН 220740026935</p>", full_text: [], other_files: [] };
  const filters: string[] = [];
  const http = nativeGovClient(async (value) => {
    const url = new URL(value);
    if (url.pathname === "/api/v1/public/content-manager/documents") {
      filters.push(url.searchParams.get("title") ?? url.searchParams.get("content")!);
      return response(value, url.searchParams.get("content") === "contains:220740026935" ? JSON.stringify([row]) : "[]", "application/json");
    }
    if (url.pathname.startsWith("/org/")) return response(value, '<div id="root"></div>');
    return response(value, JSON.stringify(row), "application/json");
  });
  const adapter = source("gov-akimat");
  const discovery = await adapter.discover({ target, limit: 5 }, { http });
  assert.deepEqual(filters, ["contains:220740026935", "contains:220740026935", "contains:PARK LINE", "contains:PARK LINE", "contains:Есенберлина", "contains:Есенберлина"]);
  assert.equal(discovery.records.length, 1);
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }));
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury-internal-id" });
  assert.equal(normalized.participants.some((participant) => participant.role === "developer"), false);
  assert.equal(normalized.project, undefined);
  assert.equal(normalized.metadata.ownershipEstablished, false);
});

test("native scoped empty documents stay limited negative evidence and cursor scanning is not exposed", async () => {
  let calls = 0;
  const http = nativeGovClient(async (url) => {
    calls += 1;
    assert.equal(new URL(url).searchParams.get("projects"), "vko-oskemen");
    return response(url, "[]", "application/json");
  });
  const adapter = source("gov-akimat");
  const result = await adapter.discover({ query: "MUZTAU", limit: 5 }, { http, settings: { projects: "vko-oskemen" } });
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records, []);
  assert.equal(calls, 2);
  assert.equal(result.coverage.complete, false);
  assert.match(result.access.message, /в проверенных целевых фильтрах/i);
  assert.match(result.access.message, /не установлено/);
  assert.equal(result.nextCursor, undefined);
  const cursor = await adapter.discover({ query: "MUZTAU", cursor: "page-2" }, { http });
  assert.equal(cursor.access.status, "unsupported");
  assert.equal(calls, 2);
});

test("native document pagination is capped per targeted filter and reports incomplete results", async () => {
  const row = { id: 904, projects: "vko", title: "PARK LINE", content: "<p>Архив</p>", full_text: [], other_files: [] };
  const pages: string[] = [];
  const http = nativeGovClient(async (value) => {
    const url = new URL(value);
    if (url.pathname === "/api/v1/public/content-manager/documents") {
      pages.push(`${url.searchParams.has("title") ? "title" : "content"}:${url.searchParams.get("page")}`);
      assert.equal(url.searchParams.get("size"), "5");
      return response(value, JSON.stringify([row, row, row, row, row]), "application/json");
    }
    if (url.pathname.startsWith("/org/")) return response(value, '<div id="root"></div>');
    return response(value, JSON.stringify(row), "application/json");
  });
  const result = await source("gov-akimat").discover({ query: "PARK LINE", limit: 5 }, { http });
  assert.equal(result.access.status, "available");
  assert.deepEqual(pages, ["title:1", "content:1", "title:2", "content:2"]);
  assert.equal(result.records.length, 1);
  assert.ok(result.coverage.limitations.some((value) => /поиск неполон/.test(value)));
});

test("native request and bootstrap failures are not successful empty document registries", async () => {
  const error = { status: "error" as const, message: "HTTP 500: native documents unavailable", checkedAt: at, httpStatus: 500 };
  const failed = await source("gov-akimat").discover({ query: "PARK LINE" }, {
    http: nativeGovClient(async () => ({ access: error })),
  });
  assert.equal(failed.access.status, "error");
  assert.equal(failed.access.httpStatus, 500);
  assert.deepEqual(failed.records, []);
  let calls = 0;
  const bootstrap: HttpClient = { async request(url) {
    calls += 1;
    return response(url, "", "application/json");
  } };
  const blocked = await source("gov-akimat").discover({ query: "PARK LINE" }, { http: bootstrap });
  assert.equal(blocked.access.status, "needs_user_action");
  assert.deepEqual(blocked.records, []);
  assert.equal(calls, 1);
});

test("native detail schema errors and mismatched IDs never become acquired document records", async () => {
  const row = { id: 905, projects: "vko", title: "PARK LINE", content: "<p>Карточка</p>" };
  for (const detail of [{ error: "not a document" }, { ...row, id: 999 }]) {
    const http = nativeGovClient(async (value) => {
      const url = new URL(value);
      if (url.pathname === "/api/v1/public/content-manager/documents") return response(value, url.searchParams.has("title") ? JSON.stringify([row]) : "[]", "application/json");
      if (url.pathname.startsWith("/org/")) return response(value, '<div id="root"></div>');
      return response(value, JSON.stringify(detail), "application/json");
    });
    const result = await source("gov-akimat").discover({ query: "PARK LINE", limit: 5 }, { http });
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.records, []);
    assert.match(result.access.message, /некорректную карточку документа или другой id/);
  }
});

test("native document limit stops targeted pagination and marks the unvisited alternatives incomplete", async () => {
  const rows = [
    { id: 906, projects: "vko", title: "Постановление по ЖК PARK LINE", content: "<p>Архив</p>" },
    { id: 907, projects: "vko", title: "Изменение по ЖК PARK LINE", content: "<p>Архив</p>" },
  ];
  const filters: string[] = [];
  const http = nativeGovClient(async (value) => {
    const url = new URL(value);
    if (url.pathname === "/api/v1/public/content-manager/documents") {
      filters.push(`${url.searchParams.has("title") ? "title" : "content"}:${url.searchParams.get("page")}`);
      return response(value, JSON.stringify(rows), "application/json");
    }
    if (url.pathname.startsWith("/org/")) return response(value, '<div id="root"></div>');
    assert.equal(url.pathname, "/api/v1/public/content-manager/documents/906");
    return response(value, JSON.stringify(rows[0]), "application/json");
  });
  const result = await source("gov-akimat").discover({ query: "PARK LINE", limit: 1 }, { http });
  assert.equal(result.access.status, "available");
  assert.equal(result.records.length, 1);
  assert.deepEqual(filters, ["title:1"]);
  assert.ok(result.coverage.limitations.some((value) => /поиск неполон/.test(value)));
});

test("a later native filtered page failure remains an error rather than a completed negative search", async () => {
  const row = { id: 908, projects: "vko", title: "PARK LINE", content: null, full_text: null, other_files: null };
  const pages: string[] = [];
  const http = nativeGovClient(async (value) => {
    const url = new URL(value);
    assert.equal(url.pathname, "/api/v1/public/content-manager/documents");
    pages.push(url.searchParams.get("page")!);
    if (url.searchParams.get("page") === "1") return response(value, JSON.stringify([row, row, row, row, row]), "application/json");
    return { access: { status: "error", message: "HTTP 500 on filtered page 2", checkedAt: at, httpStatus: 500 } };
  });
  const result = await source("gov-akimat").discover({ query: "PARK LINE", limit: 5 }, { http });
  assert.equal(result.access.status, "error");
  assert.equal(result.access.httpStatus, 500);
  assert.deepEqual(result.records, []);
  assert.deepEqual(pages, ["1", "1", "2"]);
  assert.equal(result.coverage.complete, false);
});

test("three-query native discovery archives and parses cards plus attachments within the collector's twelve-request budget", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "saq-gov-native-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = new LocalStorage(directory);
  const row = { id: 909, projects: "vko-oskemen", title: "Решение по земельному участку", documentnumber: "19",
    content: "<p>Строительство ЖК PARK LINE, город Оскемен, проспект И. Есенберлина, дом 56.</p>",
    full_text: [{ name: "План.pdf", url: "/uploads/2026/plan.pdf" }],
    other_files: [1, 2, 3].map((index) => ({ name: `Приложение ${index}.pdf`, url: `/uploads/2026/appendix-${index}.pdf` })) };
  const pdf = onePagePdf("Original document attachment");
  const filters: string[] = [];
  let bootstraps = 0;
  let requests = 0;
  let budgetExceeded = false;
  const native = nativeGovClient(async (value) => {
    const url = new URL(value);
    if (url.pathname === "/api/v1/public/content-manager/documents") {
      const filter = url.searchParams.get("title") ?? url.searchParams.get("content")!;
      filters.push(filter);
      const matched = url.searchParams.has("content") && (filter === "contains:PARK LINE" || filter === "contains:Есенберлина");
      return response(value, matched ? JSON.stringify([row]) : "[]", "application/json");
    }
    if (url.pathname.startsWith("/org/")) return response(value, '<div id="root"></div>');
    if (url.pathname === "/api/v1/public/content-manager/documents/909") return response(value, JSON.stringify(row), "application/json");
    assert.match(url.pathname, /^\/uploads\/2026\/(?:plan|appendix-[12])\.pdf$/);
    return response(value, pdf, "application/pdf");
  });
  // The same hard boundary used by the collector: bootstrap, listing, detail and later attachment fetches all count.
  const http: HttpClient = { async request(url, options) {
    requests += 1;
    if (requests > 12) {
      budgetExceeded = true;
      return { access: { status: "no_coverage", message: "Collector request budget exhausted", checkedAt: at } };
    }
    if (new URL(url).pathname === "/api/v1/public/_/c/k6") bootstraps += 1;
    return native.request(url, options);
  } };
  const adapter = source("gov-akimat");
  const discovery = await adapter.discover({ target, limit: 5 }, { http });
  assert.equal(discovery.access.status, "available");
  assert.deepEqual(filters, ["contains:220740026935", "contains:220740026935", "contains:PARK LINE", "contains:PARK LINE", "contains:Есенберлина", "contains:Есенберлина"]);
  assert.equal(bootstraps, 1);
  assert.equal(discovery.records.length, 4, "Reserve real fetches for three attachments rather than returning one that cannot be acquired");
  assert.ok(discovery.coverage.limitations.some((value) => /acquisition.*поиск неполон/.test(value)));
  const card = discovery.records[0]!;
  assert.ok(card.document, "Discovery must acquire a card, not leave a budget-starved unfetched candidate");
  const original = await storage.put(card.document.body, "private");
  const restored = { ...card, document: { ...card.document, body: await storage.get(original.key) } };
  const fetched = await adapter.fetch(restored, { http });
  assert.equal(fetched.access.status, "available");
  const normalized = await adapter.normalize(fetched);
  const derivative = await storage.put(encoder.encode(JSON.stringify(normalized)), "private");
  const persisted = JSON.parse(new TextDecoder().decode(await storage.get(derivative.key)));
  assert.equal(original.hash, sha256(encoder.encode(JSON.stringify(row))));
  assert.equal(persisted.rawHash, original.hash);
  assert.deepEqual(persisted.identity.subject, { type: "project", id: target.projectId });
  assert.match(persisted.text, /Строительство ЖК PARK LINE.*Есенберлина.*56/);
  assert.equal(persisted.metadata.documentId, "909");
  assert.equal(persisted.metadata.ownershipEstablished, false);
  for (const record of discovery.records.slice(1)) {
    const attachment = await adapter.fetch(record, { http });
    assert.equal(attachment.access.status, "available");
    assert.ok(attachment.document);
    const archived = await storage.put(attachment.document.body, "private");
    assert.deepEqual(await storage.get(archived.key), Buffer.from(pdf));
  }
  assert.equal(budgetExceeded, false, "Both the retained card and its returned original attachments must remain usable in the same pass");
  assert.ok(requests <= 12);
});
