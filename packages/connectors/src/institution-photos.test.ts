import test from "node:test";
import assert from "node:assert/strict";
import { enrichInstitutionPhotos, publicInstitutionPhoto, type InstitutionPhoto } from "./adapters/institution-photos.js";
import { publicNeighborhoodPlace } from "./adapters/neighborhood.js";
import type { FetchedDocument, HttpClient, HttpResult } from "./types.js";

const observedAt = "2026-10-15T12:00:00.000Z";
const institution = { id: `neighborhood-state_schools-${"a".repeat(24)}`, category: "school" as const, name: "Государственная школа", address: "Сауран 17",
  point: [71.4, 51.1] as [number, number], distanceMeters: 0, details: { "Город": "Астана" }, sourceUrl: "https://data.egov.kz/datasets/view?index=state_schools",
  sourceName: "data.egov.kz — государственные школы", sourceUpdatedAt: null, observedAt };
function response(url: string, body: string | Uint8Array, contentType = "text/html"): HttpResult {
  const document: FetchedDocument = { url, requestedUrl: url, contentType, body: typeof body === "string" ? new TextEncoder().encode(body) : body, fetchedAt: observedAt, status: 200, headers: {} };
  return { access: { status: "available", checkedAt: observedAt, message: "fixture" }, document };
}
const page = (house: string, options = "") => `<title>Лицей Аврора Астана</title><header>Лицей Аврора</header>${options}<main><p>Астана, улица Сауран, ${house}</p><img src="/facade.jpg" alt="Фасад лицея" width="1200" height="800"></main>`;
const rss = (url: string) => `<rss><channel><item><title>Лицей Аврора Астана</title><description>Лицей в Астане</description><link>${url}</link></item></channel></rss>`;
const emptyLite = '<table><tr><td><div class="no-results"><strong>No results found for <b>query</b></strong></div></td></tr></table>';
const photo: InstitutionPhoto = { url: "https://institution.example.com/facade.jpg", sourceUrl: "https://institution.example.com/", sourceName: "Лицей Аврора Астана", observedAt,
  publication: "external", mediaType: "image/jpeg", imageHash: "a".repeat(64), imageEvidence: { locator: "html:main:img:0", description: "Фасад лицея" },
  identityEvidence: {
    name: { sourceUrl: "https://institution.example.com/", locator: "html:title", quote: "Лицей Аврора Астана", contentHash: "b".repeat(64) },
    category: { sourceUrl: "https://institution.example.com/", locator: "html:title", quote: "Лицей Аврора Астана", contentHash: "b".repeat(64) },
    address: { sourceUrl: "https://institution.example.com/contact", locator: "html:p:0", quote: "Астана, улица Сауран, 17", contentHash: "c".repeat(64) },
  }, rights: { mode: "source_linked", license: null, note: "Source rights remain unconfirmed" } };

test("city and exact street/house are mandatory; a name-only or different building match never becomes a photo", async () => {
  for (const address of ["Астана, улица Сауран, 18", "Астана, улица Сауран, 17/1", "Алматы, улица Сауран, 17", "Астана, улица Сыганак, 17", "Лицей Аврора Астана"]) {
    assert.equal(publicInstitutionPhoto({ ...photo, identityEvidence: { ...photo.identityEvidence, address: { ...photo.identityEvidence.address, quote: address } } }, institution), undefined);
  }
  const calls: string[] = [];
  const http: HttpClient = { async request(url) {
    calls.push(url);
    if (new URL(url).hostname === "lite.duckduckgo.com") return response(url, emptyLite);
    if (new URL(url).hostname === "www.bing.com") return response(url, rss("https://institution.example.com/"), "application/rss+xml");
    if (new URL(url).hostname === "search.seznam.cz") return response(url, '<h3>Bohužel jsem nic nenašel.</h3>');
    return response(url, page("17/1"));
  } };
  assert.equal((await enrichInstitutionPhotos([institution], { http })).size, 0);
  assert.ok(!calls.some(url => url.endsWith(".jpg")), "Conflicting address must be rejected before downloading media");
});

test("irrelevant Bing pages do not suppress the existing Seznam fallback and only fetched page evidence is trusted", async () => {
  const calls: string[] = [];
  const http: HttpClient = { async request(url, options) {
    calls.push(url);
    assert.equal(options?.authentication, undefined);
    assert.ok(options?.signal);
    if (new URL(url).hostname === "lite.duckduckgo.com") return response(url, emptyLite);
    if (new URL(url).hostname === "www.bing.com") return response(url, rss("https://wrong.example.com/"), "application/rss+xml");
    if (new URL(url).hostname === "search.seznam.cz") return response(url, '<h3><a data-e-a="heading" href="https://institution.example.com/">Лицей Аврора Астана</a></h3>');
    if (url === "https://wrong.example.com/") return response(url, page("18"));
    if (url.endsWith(".jpg")) return response(url, new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg");
    return response(url, page("17"));
  } };
  const photos = await enrichInstitutionPhotos([institution], { http, credentials: { apiKey: "must-not-leave-registry" } });
  assert.equal(photos.get(institution.id)?.url, photo.url);
  assert.equal(photos.get(institution.id)?.publication, "external");
  assert.equal(photos.get(institution.id)?.rights.license, null);
  assert.ok(calls.some(url => new URL(url).hostname === "search.seznam.cz"));
  assert.ok(calls.every(url => !url.includes("must-not-leave-registry")));
});

test("image restrictions, unsafe URLs, contacts and invented photo classifications fail only the optional photo", async () => {
  for (const invalid of [
    { ...photo, url: "http://institution.example.com/facade.jpg" },
    { ...photo, url: "https://127.0.0.1/facade.jpg" },
    { ...photo, url: "https://institution.example.com/facade.jpg?apiKey=private" },
    { ...photo, imageEvidence: { ...photo.imageEvidence, description: "Логотип школы" } },
    { ...photo, imageEvidence: { ...photo.imageEvidence, description: "Untitled JPEG" } },
    { ...photo, identityEvidence: { ...photo.identityEvidence, address: { ...photo.identityEvidence.address, quote: "Астана, Сауран, 17; private@example.kz" } } },
  ]) {
    const projected = publicNeighborhoodPlace({ ...institution, photo: invalid }, "school", institution.point, 2000, observedAt);
    assert.ok(projected);
    assert.equal(projected.photo, undefined);
    assert.equal(projected.address, institution.address);
  }
  const http: HttpClient = { async request(url) {
    if (new URL(url).hostname === "lite.duckduckgo.com") return response(url, emptyLite);
    if (new URL(url).hostname === "www.bing.com") return response(url, rss("https://institution.example.com/"), "application/rss+xml");
    if (new URL(url).hostname === "search.seznam.cz") return response(url, '<h3>Bohužel jsem nic nenašel.</h3>');
    assert.ok(!url.endsWith(".jpg"));
    return response(url, page("17", '<meta name="robots" content="noimageindex">'));
  } };
  assert.equal((await enrichInstitutionPhotos([institution], { http })).size, 0);
  assert.equal(publicInstitutionPhoto({ ...photo, publication: "source_link", imageEvidence: { ...photo.imageEvidence, description: "Untitled JPEG" } }, institution), undefined);
  const sourcePhoto = publicInstitutionPhoto({ ...photo, rights: { license: "invented" } }, institution);
  assert.equal(sourcePhoto?.rights.license, null, "Public accessibility does not manufacture a reuse license");
});

test("bounded optional enrichment does not retry a restricted provider or carry source credentials", async () => {
  let requests = 0;
  const perHost: Record<string, number> = {};
  const http: HttpClient = { async request(url, options) {
    requests += 1;
    const host = new URL(url).hostname;
    perHost[host] = (perHost[host] ?? 0) + 1;
    assert.equal(options?.limits?.timeoutMs, 7_000);
    assert.equal(options?.limits?.maxBytes, 2 * 1024 * 1024);
    assert.equal(options?.authentication, undefined);
    return { access: { status: "rate_limited", checkedAt: observedAt, message: "fixture restriction" } };
  } };
  const places = Array.from({ length: 20 }, (_value, index) => ({ ...institution, id: `institution-${index}`, address: `Сауран ${index + 1}` }));
  const result = await enrichInstitutionPhotos(places, { http });
  assert.equal(result.size, 0);
  assert.ok(requests <= 32);
  assert.ok(Object.values(perHost).every(count => count <= 3), "Only already in-flight requests may meet the same provider restriction");
});

test("registry and local OSM websites are candidates, not identity proof, and need no search when the actual page matches", async () => {
  for (const mode of ["registry", "osm"] as const) {
    const calls: string[] = [];
    const http: HttpClient = { async request(url, options) {
      calls.push(url);
      if (new URL(url).hostname === "maps.mail.ru") {
        assert.equal(options?.method, "POST");
        const query = new URLSearchParams(String(options?.body)).get("data")!;
        assert.match(query, /around:150,51\.1,71\.4/u);
        assert.match(query, /out center tags 100/u);
        return response(url, JSON.stringify({ elements: [{ type: "way", id: 1, tags: { amenity: "school", "addr:city": "Астана", "addr:street": "улица Сауран", "addr:housenumber": "17", website: "https://institution.example.com/" } }] }), "application/json");
      }
      if (url.endsWith(".jpg")) return response(url, new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg");
      assert.equal(url, "https://institution.example.com/");
      return response(url, page("17"));
    } };
    const result = await enrichInstitutionPhotos([{ ...institution, ...(mode === "registry" ? { photoSources: ["https://institution.example.com/"] } : {}) }], { http });
    assert.equal(result.get(institution.id)?.publication, "external");
    assert.ok(calls.every(url => !["www.bing.com", "search.seznam.cz"].includes(new URL(url).hostname)));
    assert.equal(calls.some(url => new URL(url).hostname === "maps.mail.ru"), mode === "osm");
  }
  const http: HttpClient = { async request(url) {
    if (url === "https://institution.example.com/") return response(url, page("18"));
    if (new URL(url).hostname === "maps.mail.ru") return response(url, '{"elements":[]}', "application/json");
    if (new URL(url).hostname === "lite.duckduckgo.com") return response(url, emptyLite);
    if (new URL(url).hostname === "www.bing.com") return response(url, "<rss><channel></channel></rss>", "application/rss+xml");
    return response(url, "<h3>Bohužel jsem nic nenašel.</h3>");
  } };
  assert.equal((await enrichInstitutionPhotos([{ ...institution, photoSources: ["https://institution.example.com/"] }], { http })).size, 0);
});
