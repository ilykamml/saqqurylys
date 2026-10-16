import assert from "node:assert/strict";
import test from "node:test";
import { createWfsAdapter } from "./adapters/wfs.js";
import { sourceTargetFromRecord } from "./entity-match.js";
import type { GeoJsonGeometry, HttpClient, HttpResult, SourceRecord, SourceTarget } from "./types.js";
import { createDemoData } from "../../domain/src/demo.js";
import { projectTarget, queuedRecordSchema, targetRecord } from "../../../apps/collector/src/targets.js";

const at = "2026-10-15T22:24:20.416Z";
const encoder = new TextEncoder();
const endpoint = "https://map.gov4c.kz/geoserver/wfs";
const primaryUrl = "https://api.homeportal.kz/api/v1/objects-detail/1505";
const cadastralNumber = "05-085-091-1463";
const compactNumber = "050850911463";
const purpose = "для проектирования, строительства и размещения многоквартирного жилого комплекса со встроенным паркингом и коммерческими помещениями";
const park: SourceTarget = { projectId: "parcel-park-line", projectName: "PARK LINE", city: "Оскемен", address: "г. Усть-Каменогорск, пр. И. Есенберлина, д. 56", point: [82.619097, 49.917561] };

// Public response acquired 2026-10-15. The service declares 4326 but actually returns native UTM meters.
// Personal editor fields below are deliberately synthetic sentinels, never real personal data.
const nativeRing = [[616215.3915, 5530722.2289], [616250.5544, 5530723.5482], [616255.9312, 5530586.1521],
  [616220.3607, 5530584.7664], [616219.3758, 5530611.0888], [616217.4349, 5530611.091],
  [616213.8367, 5530679.3974], [616214.9546, 5530679.4622], [616216.9312, 5530679.5715], [616215.3915, 5530722.2289]];
const nativeGeometry: GeoJsonGeometry = { type: "MultiPolygon", coordinates: [[nativeRing]] };
// Independent source-research conversion, not calculated by the implementation under test.
const wgs84Ring = [[82.61887129, 49.91757063], [82.61936130, 49.91757566], [82.61939478, 49.91633934],
  [82.61889909, 49.91633380], [82.61889331, 49.91657064], [82.61886628, 49.91657104],
  [82.61883675, 49.91718585], [82.61885233, 49.91718622], [82.61887989, 49.91718682], [82.61887129, 49.91757063]];
const geographicGeometry: GeoJsonGeometry = { type: "MultiPolygon", coordinates: [[wgs84Ring]] };
const parcelProperties = { gid: 6767845, district_id: 92, kad_nomer: compactNumber, rka: "0201300293452206",
  address_ru: "обл. Восточно-Казахстанская, г. Усть-Каменогорск, пр. Илияса Есенберлина, д. 56",
  address_kz: "Шығыс Қазақстан обл., Өскемен қ., Ілияс Есенберлин даңғ., 56 ү.", tsn_ru: purpose,
  tsn_kz: "жапсарлас паркингі және коммерциялық үй-жайлары бар көп пәтерлі тұрғын үй кешенін жобалау, салу және орналастыру үшін",
  squ: 5045, shape_area: 5041.583604090515, shape_length: 350.75360854590235, category_id: "02", right_type_id: "08", isPart: "0",
  cuser: "PRIVATE EDITOR", uuser: "PRIVATE UPDATER", owner: "PRIVATE OWNER", phone: "PRIVATE PHONE", iin: "999999999999" };
const district = { id: 92, regionCode: "05", code: "085", srs: 32644, rn_code: "0501", ate_code: "31223" };
const primary = { data: { basicData: { name: "МЖК «PARK LINE»", address: park.address, city: { name: "Усть-Каменогорск" } },
  locationData: { cadastral_number: cadastralNumber, latitude: 49.917561, longitude: 82.619097 } } };
const capabilities = '<WFS_Capabilities><FeatureTypeList><FeatureType><Name>egkn:u_view</Name><Title>u_view</Title><DefaultCRS>urn:ogc:def:crs:EPSG::404000</DefaultCRS></FeatureType><FeatureType><Name>egkn:ned_05_085</Name><Title>Строения и недвижимость</Title><DefaultCRS>EPSG:4326</DefaultCRS></FeatureType><FeatureType><Name>egkn:uk_05_085</Name><Title>Кадастровые кварталы</Title></FeatureType><FeatureType><Name>egkn:pdp_05_085</Name><Title>Элементы ПДП</Title></FeatureType></FeatureTypeList></WFS_Capabilities>';
const parcelSchema = '<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"><xsd:complexType><xsd:sequence><xsd:element name="geom" type="gml:MultiSurfacePropertyType"/><xsd:element name="gid" type="xsd:long"/><xsd:element name="district_id" type="xsd:int"/><xsd:element name="kad_nomer" type="xsd:string"/><xsd:element name="address_ru" type="xsd:string"/><xsd:element name="tsn_ru" type="xsd:string"/><xsd:element name="squ" type="xsd:double"/><xsd:element name="shape_area" type="xsd:double"/></xsd:sequence></xsd:complexType></xsd:schema>';
const buildingSchema = '<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"><xsd:element name="geom" type="gml:MultiSurfacePropertyType"/><xsd:element name="kad_n" type="xsd:string"/><xsd:element name="name_ulic" type="xsd:string"/><xsd:element name="nomer_dom" type="xsd:string"/></xsd:schema>';

function response(url: string, value: unknown, contentType = "application/json"): HttpResult {
  return { access: { status: "available", message: "HTTP 200", checkedAt: at }, document: { url, requestedUrl: url,
    body: encoder.encode(typeof value === "string" ? value : JSON.stringify(value)), contentType, fetchedAt: at, status: 200, headers: {} } };
}

interface FixtureOptions {
  primary?: unknown;
  districts?: unknown;
  capabilities?: string;
  geometry?: GeoJsonGeometry;
  properties?: Record<string, unknown>;
  crs?: string | null;
  featureId?: string;
}
function fixture(options: FixtureOptions = {}) {
  const calls: URL[] = [];
  const http: HttpClient = { async request(value, request) {
    const url = new URL(value);
    calls.push(url);
    assert.ok(request?.signal === undefined || request.signal instanceof AbortSignal);
    if (url.origin === "https://api.homeportal.kz") {
      assert.equal(value, primaryUrl);
      assert.deepEqual(request?.allowedHosts, ["api.homeportal.kz"]);
      return response(value, options.primary ?? primary);
    }
    assert.equal(url.origin, "https://map.gov4c.kz");
    assert.deepEqual(request?.allowedHosts, ["map.gov4c.kz"]);
    if (url.pathname === "/egkn/rest/map/districts") {
      assert.equal(url.searchParams.get("lang"), "ru");
      return response(value, options.districts ?? [{ code: "05", districts: [district] }]);
    }
    assert.equal(url.pathname, "/geoserver/wfs");
    if (url.searchParams.get("request") === "GetCapabilities") return response(value, options.capabilities ?? capabilities, "application/xml");
    if (url.searchParams.get("request") === "DescribeFeatureType") return response(value,
      url.searchParams.get("typeNames") === "egkn:u_view" ? parcelSchema : buildingSchema, "application/gml+xml");
    assert.equal(url.searchParams.get("request"), "GetFeature");
    if (url.searchParams.get("typeNames") === "egkn:u_view" && url.searchParams.has("startIndex") && url.searchParams.get("sortBy") !== "gid") {
      return { access: { status: "error", message: "Cannot do natural order without a primary key; specify a manual sort", checkedAt: at, httpStatus: 400 } };
    }
    return response(value, { type: "FeatureCollection", features: [{ type: "Feature", id: options.featureId ?? "u_view.fid-fixture", geometry: options.geometry ?? nativeGeometry,
      properties: options.properties ?? parcelProperties }], numberMatched: 1, numberReturned: 1,
      crs: options.crs === null ? null : { type: "name", properties: { name: options.crs ?? "urn:ogc:def:crs:EPSG::4326" } } });
  } };
  return { http, calls };
}

function recordLayer(record: SourceRecord) {
  const value = record.data?.layer;
  assert.ok(value && typeof value === "object" && "kind" in value && typeof value.kind === "string" &&
    "typeName" in value && typeof value.typeName === "string");
  return { kind: value.kind, typeName: value.typeName };
}

async function exactRecord(target: SourceTarget = { ...park, cadastralNumbers: [cadastralNumber] }, options: FixtureOptions = {}) {
  const source = createWfsAdapter();
  const { http, calls } = fixture(options);
  const discovery = await source.discover({ target, limit: 1 }, { http });
  assert.equal(discovery.access.status, "available", discovery.access.message);
  const record = discovery.records.find(value => new URL(value.url).searchParams.get("typeNames") === "egkn:u_view");
  assert.ok(record);
  return { source, http, calls, record, discovery };
}

test("ordinary persisted project targeting automatically proves and obtains its exact Homeportal parcel without manual IDs or bounds", async () => {
  const project = structuredClone(createDemoData().projects[0]!);
  Object.assign(project, { id: park.projectId, name: park.projectName, formerNames: [], city: park.city, address: park.address,
    point: park.point, companyId: null, participants: [], sourceUrls: ["https://homeportal.kz/ru/projects/1505", primaryUrl, "https://news.example.org/story"] });
  delete project.cadastralNumbers;
  const target = projectTarget(project);
  assert.equal(target.cadastralNumbers, undefined);
  assert.deepEqual(target.sourceUrls, [primaryUrl]);
  const queued = queuedRecordSchema.parse(JSON.parse(JSON.stringify(targetRecord({ externalId: "target", url: endpoint }, target))));
  assert.deepEqual(sourceTargetFromRecord(queued), target, "Current primary source URLs must survive the real persisted target parser");
  const { source, http, calls, record, discovery } = await exactRecord(sourceTargetFromRecord(queued)!);
  assert.equal(new URL(discovery.records[0]!.url).searchParams.get("typeNames"), "egkn:u_view", "The collector's first bounded record must be the actual parcel");
  assert.deepEqual(discovery.records.map(value => recordLayer(value).kind), ["land_parcel", "building_footprint"]);
  const url = new URL(record.url);
  assert.equal(url.searchParams.get("viewparams"), "district_id:92");
  assert.match(url.searchParams.get("filter")!, /<fes:ValueReference>kad_nomer<\/fes:ValueReference><fes:Literal>050850911463<\/fes:Literal>/u);
  assert.equal(url.searchParams.get("count"), "1");
  assert.equal(url.searchParams.has("bbox"), false);
  assert.equal(record.data?.queryKind, "cadastral_number");
  assert.equal(calls.filter(value => value.toString() === primaryUrl).length, 1);
  assert.equal(calls.filter(value => value.pathname === "/egkn/rest/map/districts").length, 1);
  const normalized = await source.normalize(await source.fetch(record, { http }));
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: park.projectId });
  assert.ok(normalized.identity?.evidence.some(value => value.sourceUrl === primaryUrl && value.locator === "json:$.data.locationData.cadastral_number" && value.quote === cadastralNumber));
  assert.ok(normalized.identity?.evidence.some(value => value.sourceUrl === record.url && value.locator.endsWith(".kad_nomer") && value.quote === compactNumber));
  const geometry = normalized.geometries[0]!;
  assert.equal(geometry.kind, "land_parcel");
  assert.equal(geometry.geometry.type, "MultiPolygon");
  assert.equal(geometry.crs, "EPSG:4326");
  assert.equal(geometry.originalCrs, "EPSG:32644");
  assert.deepEqual(geometry.originalGeometry, nativeGeometry);
  assert.equal(geometry.validation, "valid");
  assert.equal(geometry.relation, "confirmed");
  const ring = (geometry.geometry.coordinates as number[][][][])[0]![0]!;
  assert.equal(ring.length, nativeRing.length);
  for (let index = 0; index < wgs84Ring.length; index += 1) for (let axis = 0; axis < 2; axis += 1) {
    assert.ok(Math.abs(ring[index]![axis]! - wgs84Ring[index]![axis]!) < 0.00000002, `Vertex ${index}, axis ${axis} was not transformed from its proven UTM zone`);
  }
  assert.deepEqual(ring[0], ring.at(-1));
  assert.equal(normalized.metadata.nativeCrs, "EPSG:32644");
  assert.equal(normalized.metadata.declaredCrs, "urn:ogc:def:crs:EPSG::4326");
  assert.ok(geometry.warnings.some(value => value.includes("EPSG:32644")));
  assert.ok(normalized.provenance.some(value => value.locator.endsWith(".squ") && value.quote === "5045"));
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "text" in projection && typeof projection.text === "string");
  const facts = JSON.parse(projection.text);
  assert.equal(facts.features[0]!.statedAreaM2, 5045);
  assert.equal(facts.features[0]!.polygonAreaM2, 5041.583604090515);
  assert.equal(facts.features[0]!.purpose, purpose);
  assert.deepEqual(facts.features[0]!.geometry, geometry.geometry);
  assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE|999999999999|cuser|uuser|right_type_id|isPart/u);
  assert.equal(normalized.metadata.ownershipEstablished, false);
  assert.equal(normalized.metadata.rightsConfirmed, false);
});

test("the official parcel gid, not a transient GeoServer fid, defines stable normalized source content", async () => {
  const first = await exactRecord(undefined, { featureId: "u_view.fid-first" });
  const second = await exactRecord(undefined, { featureId: "u_view.fid-second" });
  const before = await first.source.normalize(await first.source.fetch(first.record, { http: first.http }));
  const after = await second.source.normalize(await second.source.fetch(second.record, { http: second.http }));
  assert.notEqual(before.rawHash, after.rawHash);
  assert.equal(before.significantHash, after.significantHash);
  assert.equal(before.normalizedHash, after.normalizedHash);
  assert.match(before.text, /"id":6767845/u);
  assert.doesNotMatch(before.text, /u_view\.fid/u);
});

test("primary-card key order and caller identity do not create new versions of unchanged official parcel content", async () => {
  const first = await exactRecord({ ...park, sourceUrls: [primaryUrl] });
  const second = await exactRecord({ ...park, projectId: "another-query-for-same-parcel", sourceUrls: [primaryUrl] }, {
    primary: { data: { ...primary.data, basicData: { address: primary.data.basicData.address, name: primary.data.basicData.name, city: primary.data.basicData.city } } },
  });
  const before = await first.source.normalize(await first.source.fetch(first.record, { http: first.http }));
  const after = await second.source.normalize(await second.source.fetch(second.record, { http: second.http }));
  assert.equal(before.rawHash, after.rawHash);
  assert.equal(before.significantHash, after.significantHash);
  assert.equal(before.normalizedHash, after.normalizedHash);
});

test("an exact-query parcel with only a matching address stays a candidate when its returned cadastral number is missing", async () => {
  const exact = await exactRecord({ ...park, sourceUrls: [primaryUrl] }, {
    properties: { ...parcelProperties, address_ru: park.address, kad_nomer: null },
  });
  const normalized = await exact.source.normalize(await exact.source.fetch(exact.record, { http: exact.http }));
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.geometries[0]!.relation, "candidate");
});

test("hyphens, colons and compact cadastral identifiers share one exact digits-only u_view filter and proof", async () => {
  const { source, http, record } = await exactRecord({ ...park, cadastralNumbers: [cadastralNumber, "05:085:091:1463", compactNumber] });
  const url = new URL(record.url);
  assert.equal(url.searchParams.get("viewparams"), "district_id:92");
  assert.equal(url.searchParams.get("filter")!.includes("<fes:Or>"), false, "Formatting variants must not duplicate a parcel predicate");
  assert.deepEqual(record.data?.cadastralNumbers, [compactNumber]);
  const normalized = await source.normalize(await source.fetch(record, { http }));
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.geometries[0]!.relation, "confirmed");
});

test("district parameters derive from official cadastral prefixes, including multiple districts and non-Oskemen projects", async () => {
  const other = { id: 847, regionCode: "11", code: "123", srs: 32642 };
  const districts = [{ code: "05", districts: [district] }, { code: "11", districts: [other] }];
  const { record, discovery } = await exactRecord({ projectId: "other-city-project", projectName: "Другая Стройка", city: "Другой город",
    cadastralNumbers: ["11:123:222:1234", cadastralNumber] }, { districts });
  const parcelRecords = discovery.records.filter(value => recordLayer(value).typeName === "egkn:u_view");
  assert.equal(parcelRecords.length, 2);
  assert.equal(new URL(record.url).searchParams.get("viewparams"), "district_id:847");
  assert.deepEqual(parcelRecords.map(value => value.data?.cadastralNumbers), [["111232221234"], [compactNumber]]);
  assert.deepEqual(parcelRecords.map(value => value.data?.nativeCrs), ["EPSG:32642", "EPSG:32644"]);
  for (const value of parcelRecords) assert.equal(new URL(value.url).searchParams.has("bbox"), false);
});

test("unknown or ambiguous districts never fall back to a guessed city ID or unparameterized parcel request", async () => {
  for (const districts of [[], [{ code: "05", districts: [district, { ...district, id: 93 }] }]]) {
    const { http, calls } = fixture({ districts });
    const discovery = await createWfsAdapter().discover({ target: { ...park, cadastralNumbers: [cadastralNumber] }, limit: 1 }, { http });
    assert.equal(discovery.access.status, "no_coverage");
    assert.equal(discovery.records.length, 0);
    assert.equal(calls.some(url => url.searchParams.get("request") === "GetFeature"), false);
    assert.match(discovery.access.message, /district_id/u);
  }
});

test("a query identifier, nearby point, different source cadastre or unrelated current Homeportal page cannot prove project membership", async () => {
  const source = createWfsAdapter();
  const wrongProject: SourceTarget = { projectId: "unrelated-project", projectName: "ДРУГОЙ ЖК", city: "Астана", address: "ул. Абая, 1", point: park.point };
  const { http } = fixture();
  const discovery = await source.discover({ target: wrongProject, externalIds: { cadastralNumber }, limit: 1 }, { http });
  const record = discovery.records[0]!;
  const normalized = await source.normalize(await source.fetch(record, { http }));
  assert.notEqual(normalized.identity?.status, "matched");
  assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.geometries[0]!.relation, "candidate");
  const { http: primaryHttp, calls } = fixture();
  const stale = await source.discover({ target: { ...wrongProject, cadastralNumbers: [cadastralNumber], sourceUrls: [primaryUrl] }, limit: 1 }, { http: primaryHttp });
  assert.equal(stale.access.status, "no_coverage");
  assert.equal(stale.records.length, 0);
  assert.equal(calls.some(url => url.pathname === "/egkn/rest/map/districts"), false);
  const { http: sameAddressHttp } = fixture();
  const sameAddress = await source.discover({ target: { ...park, projectId: "different-project-same-address", projectName: "ДРУГОЙ ЖК", sourceUrls: [primaryUrl] }, limit: 1 }, { http: sameAddressHttp });
  assert.equal(sameAddress.access.status, "no_coverage", "A different current project at the same address must not supply this project's cadastral proof");
  assert.equal(sameAddress.records.length, 0);
  const { source: exactSource, http: exactHttp, record: exact } = await exactRecord({ ...park, sourceUrls: [primaryUrl] },
    { properties: { ...parcelProperties, kad_nomer: "050850911999" } });
  const mismatched = await exactSource.normalize(await exactSource.fetch(exact, { http: exactHttp }));
  assert.equal(mismatched.identity?.status, "unrelated");
  assert.equal(mismatched.identity?.subject, null);
  assert.equal(mismatched.geometries[0]!.relation, "candidate");
});

test("a fresh primary cadastral value supersedes stale persisted numbers, and an explicit empty primary value does not revive them", async () => {
  const { record } = await exactRecord({ ...park, cadastralNumbers: ["05:085:091:9999"], sourceUrls: [primaryUrl] });
  assert.deepEqual(record.data?.cadastralNumbers, [compactNumber]);
  const { http } = fixture({ primary: { data: { ...primary.data, locationData: { ...primary.data.locationData, cadastral_number: null } } } });
  const result = await createWfsAdapter().discover({ target: { ...park, cadastralNumbers: [cadastralNumber], sourceUrls: [primaryUrl] }, limit: 1 }, { http });
  assert.equal(result.access.status, "available");
  assert.ok(result.records.every(value => recordLayer(value).kind !== "land_parcel"));
  assert.ok(result.records.every(value => {
    const numbers = value.data?.cadastralNumbers;
    return Array.isArray(numbers) && numbers.length === 0;
  }));
});

test("fetch rejects missing, injected, duplicated or mismatched viewparams and altered cadastral filters before transport", async () => {
  const { source, record } = await exactRecord();
  const mutations: ((url: URL) => void)[] = [url => url.searchParams.delete("viewparams"),
    url => url.searchParams.set("viewparams", "district_id:92;other:1"), url => url.searchParams.set("viewparams", "district_id:93"),
    url => url.searchParams.append("viewparams", "district_id:93"), url => url.searchParams.delete("filter"),
    url => url.searchParams.set("filter", url.searchParams.get("filter")!.replace(compactNumber, cadastralNumber)),
    url => url.searchParams.set("filter", url.searchParams.get("filter")!.replace("kad_nomer", "cuser")),
    url => url.searchParams.set("bbox", "82.6,49.9,82.7,50,EPSG:4326")];
  const forbidden: HttpClient = { async request() { throw new Error("An unsafe parcel query reached transport"); } };
  for (const mutate of mutations) {
    const url = new URL(record.url);
    mutate(url);
    const result = await source.fetch({ ...record, url: url.toString() }, { http: forbidden });
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
  }
  for (const value of ["05:085:091", "05:085:091:1463;district_id:1", "<fes:Literal>"]) {
    const { http, calls } = fixture();
    const result = await source.discover({ target: park, externalIds: { cadastralNumber: value }, limit: 1 }, { http });
    assert.notEqual(result.access.status, "available");
    assert.equal(result.records.length, 0);
    assert.equal(calls.some(url => url.searchParams.get("request") === "GetFeature"), false);
  }
});

test("actual geographic coordinates remain untouched and explicit native or missing labels use the proven district projection", async () => {
  const geographic = await exactRecord(undefined, { geometry: geographicGeometry });
  const normalized = await geographic.source.normalize(await geographic.source.fetch(geographic.record, { http: geographic.http }));
  assert.deepEqual(normalized.geometries[0]!.geometry, geographicGeometry);
  assert.equal(normalized.geometries[0]!.originalGeometry, undefined);
  for (const crs of ["EPSG:32644", "urn:ogc:def:crs:EPSG:6.6:32644", "urn:ogc:def:crs:EPSG::404000", null]) {
    const native = await exactRecord(undefined, { crs });
    const converted = await native.source.normalize(await native.source.fetch(native.record, { http: native.http }));
    const point = (converted.geometries[0]!.geometry.coordinates as number[][][][])[0]![0]![0]!;
    assert.ok(Math.abs(point[0]! - wgs84Ring[0]![0]!) < 0.00000002);
    assert.ok(Math.abs(point[1]! - wgs84Ring[0]![1]!) < 0.00000002);
    assert.equal(converted.geometries[0]!.originalCrs, "EPSG:32644");
  }
});

test("mixed coordinates, unknown native projection, conflicting CRS labels and wrong district features fail closed", async () => {
  const mixedRing = structuredClone(nativeRing);
  mixedRing[1] = wgs84Ring[1]!;
  const cases: { options: FixtureOptions; message: RegExp }[] = [
    { options: { geometry: { type: "MultiPolygon", coordinates: [[mixedRing]] } }, message: /смешанные/u },
    { options: { districts: [{ code: "05", districts: [{ ...district, srs: 3857 }] }] }, message: /Неподдержанная.*3857/u },
    { options: { crs: "EPSG:3857" }, message: /противоречит/u },
    { options: { crs: "unknown::32644" }, message: /противоречит/u },
    { options: { geometry: geographicGeometry, crs: "EPSG:32644" }, message: /unexpected CRS/u },
    { options: { properties: { ...parcelProperties, district_id: 93 } }, message: /Район/u },
  ];
  for (const { options, message } of cases) {
    const { source, record, http } = await exactRecord(undefined, options);
    await assert.rejects(async () => source.normalize(await source.fetch(record, { http })), message);
  }
});

test("bounded point candidates keep building and quarter classes distinct and never query u_view without a cadastral number", async () => {
  const source = createWfsAdapter();
  const point: SourceTarget = { projectId: "nearby-project", projectName: "ДРУГОЙ ЖК", city: "Оскемен", point: park.point };
  const { http, calls } = fixture({ geometry: geographicGeometry, properties: {} });
  const nearby = await source.discover({ target: point, limit: 1 }, { http });
  assert.equal(nearby.access.status, "available");
  assert.equal(nearby.records.length, 1);
  assert.equal(recordLayer(nearby.records[0]!).kind, "building_footprint");
  assert.equal(calls.some(url => url.pathname === "/egkn/rest/map/districts"), false);
  const building = await source.normalize(await source.fetch(nearby.records[0]!, { http }));
  assert.equal(building.geometries[0]!.kind, "building_footprint");
  assert.equal(building.geometries[0]!.relation, "candidate");
  assert.equal(building.identity?.subject, null);
  const quarter = await source.discover({ target: point, typeName: "egkn:uk_05_085", bbox: [82.6, 49.9, 82.7, 50], limit: 1 }, { http });
  const normalizedQuarter = await source.normalize(await source.fetch(quarter.records[0]!, { http }));
  assert.equal(normalizedQuarter.geometries[0]!.kind, "cadastral_quarter");
  assert.equal(normalizedQuarter.geometries[0]!.relation, "candidate");
  assert.equal(normalizedQuarter.metadata.geometryIsNotProjectLand, true);
  const parcel = await source.discover({ target: point, typeName: "egkn:u_view", limit: 1 }, { http });
  assert.equal(parcel.access.status, "needs_configuration");
  assert.equal(parcel.records.length, 0);
});
