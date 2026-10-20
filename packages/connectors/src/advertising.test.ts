import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { parseGoogleAdsCollectorOutput } from "./google-ads-library.js";
import type { GoogleAdsCollection, GoogleAdsCollector } from "./google-ads-library.js";
import type { MetaAdsCollector } from "./meta-ads.js";
import { parseGoogleCreativePayload } from "./playwright.js";
import { sha256 } from "./hash.js";
import { advertisementCreativeImageIdentity } from "./advertising-image-identity.js";
import { prepareIdentityInput, validateIdentityDecision } from "../../../apps/analysis/src/identity.js";
import type { BrowserAdvertisement, BrowserCaptureResult, ConnectorContext, HttpClient, HttpRequestOptions, SourceTarget } from "./types.js";

const capturedAt = "2026-10-15T09:00:00Z";

function advertisement(source: "meta-ads" | "google-ads"): BrowserAdvertisement {
  const meta = source === "meta-ads";
  const text = "ЖК Сынақ. Условия приобретения указаны рекламодателем.";
  return {
    id: meta ? "123456" : "CR123456", advertiserId: meta ? "987654" : "AR987654", advertiserName: "Проверяемый рекламодатель",
    url: meta ? "https://www.facebook.com/ads/library/?id=123456" : "https://adstransparency.google.com/advertiser/AR987654/creative/CR123456?region=KZ",
    text, creativeText: text, destinationUrls: ["https://example.com/project"],
    firstShownAt: "02.10.2026", lastShownAt: "дата не раскрыта",
    provenance: { sourceUrl: meta ? "https://www.facebook.com/ads/library/?country=KZ&q=Сынақ" : "https://adstransparency.google.com/?region=KZ&domain=example.com", locator: "html:article:nth-of-type(1)", quote: "ЖК Сынақ. Условия приобретения указаны рекламодателем." },
  };
}
type MetaRequest = Parameters<MetaAdsCollector>[0];
type MetaCollection = Awaited<ReturnType<MetaAdsCollector>>;

// Synthetic native collector-protocol fixture, not captured Meta output.
function metaCollection(ads: BrowserAdvertisement[] = [advertisement("meta-ads")], after: string | null = null,
  extraCreativeFields: Record<string, string> = {}): MetaCollection {
  const nativeAds = ads.map(ad => {
    const creative: Record<string, string> = { ...extraCreativeFields,
      ...(ad.creativeText === undefined ? {} : { body: ad.creativeText }),
      ...(ad.destinationUrls[0] ? { link_url: ad.destinationUrls[0] } : {}) };
    const start = ad.firstShownAt && !Number.isNaN(Date.parse(ad.firstShownAt)) ? new Date(ad.firstShownAt).toISOString() : null;
    const end = ad.lastShownAt && !Number.isNaN(Date.parse(ad.lastShownAt)) ? new Date(ad.lastShownAt).toISOString() : null;
    const apiFields = { ad_archive_id: ad.id, page_id: ad.advertiserId, page_name: ad.advertiserName ?? "Проверяемый рекламодатель",
      ...creative, ...(start ? { start_date: start } : {}), ...(end ? { end_date: end } : {}) };
    return { id: ad.id, page: { id: ad.advertiserId, name: ad.advertiserName ?? "Проверяемый рекламодатель" },
      creatives: Object.keys(creative).length ? [creative] : [], delivery_start_time: start, delivery_stop_time: end, api_fields: apiFields };
  });
  const raw = `for (;;);${JSON.stringify({ data: { ad_library_main: { search_results_connection: {
    edges: nativeAds.map(ad => ({ node: { collated_results: [ad.api_fields] } })),
  } } } })}`;
  return { version: "offline-native-fixture", raw: Buffer.from(raw).toString("base64"), ads: nativeAds, after };
}

function offlineMetaAdapter(load: (request: MetaRequest) => MetaCollection = () => metaCollection()) {
  const metaAdsCollector: MetaAdsCollector = async request => load(request);
  return createAdvertisingAdapter("meta-ads", { metaAdsCollector });
}

function permittedContext(source: "meta-ads" | "google-ads", capture: Partial<BrowserCaptureResult> = {}): ConnectorContext {
  const ad = advertisement(source);
  return {
    permissions: { automatedCollection: true, aiUse: false, publicDisplay: false }, confirmedDomains: ["example.com"], confirmedAdvertiserIds: [ad.advertiserId],
    browser: { securityPolicy: "public-network-only", async capture(input) {
      return { finalUrl: input.url, html: "<main>Прочитанная карточка</main>", capturedAt, verifiedFilters: { country: "KZ" }, records: [ad],
        access: { status: "available", message: "Публичная страница", checkedAt: capturedAt, httpStatus: 200 }, ...capture };
    } },
  };
}
// Retained RPC evidence is reconstructed into the current collector schema; this is not raw collector stdout.
const googleSourceEvidence = readFileSync(new URL("./fixtures/google-ads-source-evidence.json", import.meta.url));
function googleCollection(queries: string[], creativeText?: string): GoogleAdsCollection {
  assert.deepEqual(queries, ["tumar-group.kz"], "retained source evidence is scoped to its original Google query");
  const collection = parseGoogleAdsCollectorOutput(googleSourceEvidence);
  if (creativeText !== undefined) {
    const row = collection.rows[0]!;
    const lookup = JSON.parse(Buffer.from(row.document.body, "base64").toString("utf8")) as { "1": { "5": unknown[] } };
    const visibleText = creativeText.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    lookup["1"]["5"] = [{ "3": { "2": `<html><body>${visibleText}<a href="https://example.com/project"></a></body></html>` } }];
    const body = Buffer.from(JSON.stringify(lookup)).toString("base64");
    row.document.body = body;
    const proof = collection.evidence.find(item => item.url === row.document.url && item.fetchedAt === row.document.fetchedAt);
    if (!proof) throw new Error("Captured lookup evidence is missing from the offline Google fixture.");
    proof.body = body;
  }
  return parseGoogleAdsCollectorOutput(Buffer.from(JSON.stringify(collection)));
}

function offlineGoogleAdapter(load: (queries: string[]) => GoogleAdsCollection = queries => googleCollection(queries)) {
  const googleAdsCollector: GoogleAdsCollector = async (queries, _limit, _signal, _inventory) => load(queries);
  return createAdvertisingAdapter("google-ads", { googleAdsCollector });
}

function offlineGoogleContext(context: ConnectorContext): ConnectorContext {
  const continuation = new Map<string, unknown>();
  context.settings = { ...context.settings, browser: { ocr: false } };
  context.http = { async request() { throw new Error("Offline Google fixture attempted HTTP access."); } };
  context.saveDiscoveryContinuation = async value => {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("Private continuation values must be serializable.");
    const digest = sha256(serialized);
    const key = `private/${digest.slice(0, 2)}/${digest}`;
    continuation.set(key, JSON.parse(serialized));
    return key;
  };
  context.loadDiscoveryContinuation = async key => continuation.get(key);
  return context;
}


test("advertising collection remains opt-in and Meta requests need an explicit query", async () => {
  const adapter = offlineMetaAdapter();
  assert.equal((await adapter.discover({ query: "Сынақ" })).access.status, "permission_required");
  assert.equal((await adapter.discover({}, { permissions: { automatedCollection: true } })).access.status, "needs_configuration");
  const context = permittedContext("meta-ads");
  context.permissions!.automatedCollection = false;
  assert.equal((await adapter.discover({ query: "Сынақ" }, context)).access.status, "permission_required");
});

test("advertiser selection requires confirmed identifiers and does not silently substitute a universal search", async () => {
  const google = offlineGoogleAdapter();
  const context = offlineGoogleContext(permittedContext("google-ads"));
  assert.equal((await google.discover({ domain: "other.example.com" }, context)).access.status, "needs_configuration");
  assert.equal((await google.discover({ advertiserId: "AR111111" }, context)).access.status, "needs_configuration");
  assert.equal((await google.discover({ url: "https://adstransparency.google.com/?region=KZ" }, context)).access.status, "needs_configuration");
  assert.equal((await google.discover({ advertiserId: "AR987654" }, context)).access.status, "available");
  const meta = offlineMetaAdapter();
  assert.equal((await meta.discover({ advertiserId: "987654" }, permittedContext("meta-ads"))).access.status, "available");
  assert.equal((await meta.discover({}, permittedContext("meta-ads"))).access.status, "needs_configuration");
});

test("Meta native requests and Google native records retain explicit Kazakhstan proof", async () => {
  const meta = offlineMetaAdapter();
  const metaContext = permittedContext("meta-ads", { verifiedFilters: {} });
  const metaResult = await meta.discover({ query: "Сынақ" }, metaContext);
  assert.equal(metaResult.access.status, "available");
  assert.equal(new URL(metaResult.records[0]!.document!.url).searchParams.get("country"), "KZ");
  const foreignMeta = "https://www.facebook.com/ads/library/?country=US&q=Сынақ";
  assert.equal((await meta.discover({ url: foreignMeta }, metaContext)).access.status, "error");
  assert.equal((await meta.discover({ url: "https://www.facebook.com/ads/library/?country=KZ&q=Другое", query: "Сынақ" }, metaContext)).access.status, "error");

  const google = offlineGoogleAdapter();
  const googleContext = offlineGoogleContext(permittedContext("google-ads"));
  const result = await google.discover({ query: "tumar-group.kz" }, googleContext);
  assert.equal(result.access.status, "available");
  assert.equal((result.records[0]!.data?.googleNative as { countryEntry: { "1": number } }).countryEntry["1"], 2398);
  const foreignGoogle = "https://adstransparency.google.com/?region=US&domain=example.com";
  assert.equal((await google.discover({ url: foreignGoogle }, googleContext)).access.status, "error");

});

test("Meta native collection uses only its explicit Kazakhstan search", async () => {
  let calls = 0;
  const adapter = offlineMetaAdapter(() => { calls += 1; return metaCollection(); });
  const context = permittedContext("meta-ads");
  context.confirmedAdvertiserIds = [];
  const target: SourceTarget = { projectId: "project-test", projectName: "Сынақ" };
  const result = await adapter.discover({ query: "Сынақ", target }, context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records[0]?.externalId, "123456");
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.text, advertisement("meta-ads").creativeText);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.equal(calls, 1);
  assert.equal((await adapter.discover({ url: "https://www.facebook.com/ads/library/?country=KZ&q=Другое", query: "Сынақ" }, context)).access.status, "error");
  assert.equal(calls, 1);
});

test("Meta permission, configuration, source errors and empty pages stay distinct", async () => {
  const adapter = offlineMetaAdapter();
  assert.equal((await adapter.discover({ query: "Сынақ" })).access.status, "permission_required");
  assert.equal((await adapter.discover({}, { permissions: { automatedCollection: true } })).access.status, "needs_configuration");

  const context = permittedContext("meta-ads");
  const failed = await offlineMetaAdapter(() => { throw new Error("offline source refusal"); }).discover({ query: "Сынақ" }, context);
  assert.equal(failed.access.status, "error");
  assert.match(failed.access.message, /offline source refusal/);
  assert.deepEqual(failed.records, []);

  const empty = await offlineMetaAdapter(() => metaCollection([])).discover({ query: "Сынақ" }, context);
  assert.equal(empty.access.status, "available");
  assert.equal(empty.records.length, 0);
  assert.equal(empty.coverage.complete, false);
});

test("normalized advertisements retain advertiser, dates, URLs and exact text provenance without granting extra rights", async () => {
  for (const source of ["meta-ads", "google-ads"] as const) {
    const expected = advertisement(source);
    const nativeAd = source === "meta-ads" ? { ...expected, firstShownAt: "2026-10-02T00:00:00.000Z", lastShownAt: undefined } : expected;
    const adapter = source === "meta-ads" ? offlineMetaAdapter(() => metaCollection([nativeAd])) : createAdvertisingAdapter(source);
    const context = permittedContext(source);
    const input = source === "meta-ads" ? { query: "Сынақ" } : { url: expected.url };
    const result = await adapter.discover(input, context);
    assert.equal(result.access.status, "available");
    const fetched = await adapter.fetch(result.records[0]!, context);
    const normalized = await adapter.normalize(fetched, context);
    const expectedUrl = source === "meta-ads" ? "https://www.facebook.com/ads/library/?id=123456&country=KZ" : expected.url;
    const expectedProvenance = source === "meta-ads" ? { sourceUrl: fetched.document!.url, locator: "json:meta-ad:123456", quote: expected.text } : expected.provenance;
    assert.equal(normalized.url, expectedUrl);
    assert.equal(normalized.text, expected.text);
    assert.deepEqual(normalized.provenance, [expectedProvenance]);
    assert.equal(normalized.pages[0]!.fragments[0]!.locator, expectedProvenance.locator);
    assert.equal(normalized.metadata.advertiserId, expected.advertiserId);
    assert.equal(normalized.metadata.advertiserName, expected.advertiserName);
    assert.equal(normalized.metadata.identityVerification, "confirmed_account");
    assert.equal(normalized.metadata.adUrl, expectedUrl);
    assert.equal(normalized.metadata.sourceUrl, fetched.document!.url);
    if (source === "meta-ads") {
      assert.equal(normalized.metadata.firstShownAt, "2026-10-02T00:00:00.000Z");
      assert.equal(normalized.metadata.lastShownAt, null);
      assert.equal(normalized.dates.length, 1);
      assert.equal(normalized.dates[0]!.kind, "first_shown_at");
      assert.equal(normalized.dates[0]!.value, "2026-10-02T00:00:00.000Z");
    } else {
      assert.equal(normalized.metadata.firstShownAt, "02.10.2026");
      assert.equal(normalized.metadata.lastShownAt, "дата не раскрыта");
      assert.equal(normalized.dates.length, 1);
      assert.equal(normalized.dates[0]!.kind, "first_shown_at");
      assert.equal(normalized.dates[0]!.value, "2026-10-02");
      assert.equal(normalized.dates[0]!.precision, "day");
      assert.ok(normalized.warnings.some((warning) => warning.includes("не распознана")));
    }
    assert.equal(normalized.metadata.aiUsePermitted, false);
    assert.equal(normalized.metadata.publicDisplayPermitted, false);
    assert.equal(normalized.metadata.fullArchive, false);
    assert.equal(normalized.project, undefined);
    assert.deepEqual(normalized.participants, []);
    context.confirmedAdvertiserIds = [];
    assert.equal((await adapter.normalize(fetched, context)).metadata.identityVerification, "candidate");
    context.permissions!.automatedCollection = false;
    assert.equal((await adapter.fetch(result.records[0]!, context)).access.status, "permission_required");
    await assert.rejects(adapter.normalize(fetched, context), /not permitted/);
  }
});

test("empty Meta dates remain unknown and are not replaced with observation dates", async () => {
  const ad = { ...advertisement("meta-ads"), firstShownAt: undefined, lastShownAt: undefined };
  const adapter = offlineMetaAdapter(() => metaCollection([ad]));
  const context = permittedContext("meta-ads");
  context.confirmedAdvertiserIds = [""];
  const result = await adapter.discover({ query: "Сынақ" }, context);
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.deepEqual(normalized.dates, []);
  assert.equal(normalized.metadata.firstShownAt, null);
  assert.equal(normalized.metadata.lastShownAt, null);
  assert.ok(Number.isFinite(Date.parse(normalized.fetchedAt)));
  assert.notEqual(normalized.metadata.firstShownAt, normalized.fetchedAt);
});

test("Meta native date retains its disclosed instant", async () => {
  const firstShownAt = "2026-09-16T00:00:00.000Z";
  const ad = { ...advertisement("meta-ads"), firstShownAt, lastShownAt: undefined };
  const adapter = offlineMetaAdapter(() => metaCollection([ad]));
  const context = permittedContext("meta-ads", { records: [ad] });
  const discovered = await adapter.discover({ query: "Сынақ" }, context);
  const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.metadata.firstShownAt, firstShownAt);
  assert.equal(normalized.dates.find(date => date.kind === "first_shown_at")?.value, firstShownAt);
});

test("card URLs and Meta Page IDs must agree with the selected identities", async () => {
  const metaAd = { ...advertisement("meta-ads"), advertiserId: "111111" };
  const meta = offlineMetaAdapter(() => metaCollection([metaAd]));
  const metaContext = permittedContext("meta-ads");
  const mismatchedMeta = await meta.discover({ advertiserId: "987654" }, metaContext);
  assert.equal(mismatchedMeta.access.status, "error");
  assert.equal(mismatchedMeta.records.length, 0);
  assert.equal((await meta.discover({ url: "https://www.facebook.com/ads/library/?country=KZ&id=111111" }, metaContext)).access.status, "error");

  const google = createAdvertisingAdapter("google-ads");
  const ad = advertisement("google-ads");
  const invalid = { ...ad, advertiserId: "AR111111" };
  const result = await google.discover({ url: invalid.url }, permittedContext("google-ads", { records: [invalid] }));
  assert.equal(result.access.status, "error");
  assert.equal(result.records.length, 0);
  const otherAdUrl = "https://adstransparency.google.com/advertiser/AR987654/creative/CR111111?region=KZ";
  assert.equal((await google.discover({ url: otherAdUrl }, permittedContext("google-ads"))).access.status, "error");
});

test("a changed disclosed Meta source date is a new advertisement version", async () => {
  const hashes: string[] = [];
  for (const lastShownAt of ["2026-10-10T00:00:00.000Z", "2026-10-11T00:00:00.000Z"]) {
    const ad = { ...advertisement("meta-ads"), firstShownAt: undefined, lastShownAt };
    const adapter = offlineMetaAdapter(() => metaCollection([ad]));
    const context = permittedContext("meta-ads");
    const result = await adapter.discover({ query: "Сынақ" }, context);
    const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
    hashes.push(normalized.significantHash);
  }
  assert.notEqual(hashes[0], hashes[1]);
});

test("specific creative fetch acquires a KZ detail snapshot and queued fetch never navigates again", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const target: SourceTarget = { projectId: "project-test", projectName: "Сынақ", city: "Астана" };
  let calls = 0;
  const context = permittedContext("google-ads");
  const originalBrowser = context.browser!;
  context.browser = { securityPolicy: "public-network-only", async capture(input) {
    calls += 1;
    assert.equal(new URL(input.url).searchParams.get("region"), "KZ");
    assert.equal(new URL(input.url).pathname, "/advertiser/AR987654/creative/CR123456");
    return originalBrowser.capture(input);
  } };
  const fetched = await adapter.fetch({ externalId: "CR123456", url: advertisement("google-ads").url, kind: "advertisement", data: { target } }, context);
  assert.equal(fetched.access.status, "available");
  assert.equal(calls, 1);
  assert.deepEqual(fetched.record.data?.target, target);
  const retained = await adapter.fetch(fetched.record, { permissions: { automatedCollection: true } });
  assert.equal(retained.access.status, "available");
  assert.equal(retained.document, fetched.document);
  assert.equal(calls, 1);
  const normalized = await adapter.normalize(retained, context);
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
  assert.deepEqual(normalized.metadata.target, target);
});

test("Meta registered API uses the documented country query, dedicated bearer transport and sanitized snapshots", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const secret = "dedicated-test-token";
  const target: SourceTarget = { projectId: "project-test", projectName: "Сынақ", city: "Астана" };
  let requested: URL | undefined;
  let options: HttpRequestOptions | undefined;
  const http: HttpClient = { async request(value, requestOptions) {
    requested = new URL(value);
    options = requestOptions;
    return { access: { status: "available", message: "API", checkedAt: capturedAt }, document: { url: value, requestedUrl: value, contentType: "application/json",
      fetchedAt: capturedAt, status: 200, headers: { "set-cookie": secret }, body: new TextEncoder().encode(JSON.stringify({
        data: [{ id: "123456", page_id: "987654", page_name: "Компания Сынақ", ad_creative_bodies: ["ЖК Сынақ"], ad_creative_link_titles: ["Условия покупки"],
          ad_creative_link_captions: ["https://example.com/project"], ad_creation_time: "2026-10-01T09:00:00+0000", ad_delivery_start_time: "2026-10-02T10:00:00+0000",
          ad_snapshot_url: `https://www.facebook.com/ads/archive/render_ad/?id=123456&access_token=${secret}` }],
        paging: { cursors: { after: "safe-next-cursor" }, next: `https://graph.facebook.com/v26.0/ads_archive?access_token=${secret}` },
      })) } };
  } };
  const context: ConnectorContext = { http, permissions: { automatedCollection: true }, credentials: { bearerToken: secret },
    settings: { transport: "meta-library-api", adType: "HOUSING_ADS" } };
  const discovered = await adapter.discover({ query: "Сынақ", target, limit: 2 }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(requested!.origin, "https://graph.facebook.com");
  assert.equal(requested!.pathname, "/v26.0/ads_archive");
  assert.equal(requested!.searchParams.get("ad_reached_countries"), '["KZ"]');
  assert.equal(requested!.searchParams.get("ad_type"), "HOUSING_ADS");
  assert.equal(requested!.searchParams.get("limit"), "2");
  assert.equal(requested!.searchParams.has("access_token"), false);
  assert.deepEqual(options!.authentication, { origin: "https://graph.facebook.com", headers: { authorization: `Bearer ${secret}` } });
  assert.equal(JSON.stringify(discovered).includes(secret), false);
  assert.equal(new TextDecoder().decode(discovered.records[0]!.document!.body).includes(secret), false);
  const fetched = await adapter.fetch(discovered.records[0]!, context);
  const normalized = await adapter.normalize(fetched, context);
  assert.equal(normalized.text, "ЖК Сынақ\n\nУсловия покупки\n\nhttps://example.com/project");
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.deepEqual(normalized.metadata.destinations, ["https://example.com/project"]);
  assert.equal(normalized.dates.find((date) => date.kind === "advertiser_delivery_start_at")?.value, "2026-10-02T10:00:00.000Z");
  assert.equal(normalized.dates.some((date) => date.kind === "first_shown_at"), false);
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.ok(discovered.coverage.limitations.some((limitation) => limitation.includes("только вне ЕС")));
  assert.ok(discovered.nextCursor);
  const next = await adapter.discover({ query: "Сынақ", cursor: discovered.nextCursor, limit: 2 }, context);
  assert.equal(next.access.status, "available");
  assert.equal(requested!.searchParams.get("after"), "safe-next-cursor");
  assert.equal((await adapter.discover({ query: "Другой", cursor: discovered.nextCursor }, context)).access.status, "error");
});

test("Meta API onboarding and eligibility are explicit, not a claimed KZ commercial ads solution", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const context: ConnectorContext = { settings: { transport: "meta-library-api" }, permissions: { automatedCollection: true } };
  const missing = await adapter.discover({ query: "Сынақ" }, context);
  assert.equal(missing.access.status, "needs_authentication");
  assert.match(missing.access.action!, /https:\/\/www\.facebook\.com\/ads\/library\/api\//);
  assert.match(missing.access.action!, /credentialsEnv\.bearerToken/);
  context.credentials = { bearerToken: "test-only" };
  context.http = { async request(url) { return { access: { status: "available", message: "OK", checkedAt: capturedAt }, document: {
    url, requestedUrl: url, contentType: "application/json", fetchedAt: capturedAt, status: 200, headers: {}, body: new TextEncoder().encode('{"data":[]}'),
  } }; } };
  const empty = await adapter.discover({ query: "Сынақ" }, context);
  assert.equal(empty.access.status, "available");
  assert.equal(empty.records.length, 0);
  assert.match(empty.access.message, /отсутствие коммерческой рекламы KZ не установлено/);
  assert.equal(empty.coverage.complete, false);
  context.http = { async request(url) { return { access: { status: "available", message: "OK", checkedAt: capturedAt }, document: {
    url, requestedUrl: url, contentType: "application/json", fetchedAt: capturedAt, status: 200, headers: {}, body: new TextEncoder().encode('{"error":{"code":190,"message":"private service detail"}}'),
  } }; } };
  const rejected = await adapter.discover({ query: "Сынақ" }, context);
  assert.equal(rejected.access.status, "needs_authentication");
  assert.equal(rejected.records.length, 0);
  assert.equal(JSON.stringify(rejected).includes("private service detail"), false);
});

test("Google source-evidence discovery preserves its KZ date without claiming image content", async () => {
  const adapter = offlineGoogleAdapter();
  const target: SourceTarget = { projectId: "project-test", projectName: "Сынақ", city: "Астана" };
  const context = offlineGoogleContext(permittedContext("google-ads"));
  const result = await adapter.discover({ query: "tumar-group.kz", target, limit: 1 }, context);
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records[0]!.data?.target, target);
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  const lastShown = normalized.dates.find((date) => date.kind === "last_shown_at")!;
  assert.equal(lastShown.value, "2026-04-09");
  assert.equal(lastShown.precision, "day");
  assert.equal(lastShown.provenance.sourceUrl, result.records[0]!.document!.url);
  assert.equal(normalized.metadata.lastShownAt, "2026-04-09");
  assert.equal(normalized.metadata.creativeTextStatus, "not_extracted");
  assert.equal(normalized.extractionStatus, "partial");
  assert.equal(normalized.identity?.subject, null);
});


test("public Google safe-frame literals yield creative text and actual landing URLs without executing script", () => {
  const payload = String.raw`1-0-45;1000;<!DOCTYPE html><script>
    globalThis.__saqCreativeExecuted = true;
    var adData = {destination_url:'https://example.com/project?utm_source\x3dgoogle\x26campaign\x3dtest',
      google_template_data:{'adData':[{'headline':'ЖК \'Сынақ\'','description':'Цена: 500 000 ₸/м².','longHeadline':'Цена: 500 000 ₸/м².'}]}};
  </script><footer><a href="https://policies.google.com/privacy">Privacy</a></footer>`;
  const parsed = parseGoogleCreativePayload(payload);
  assert.equal(parsed.text, "ЖК 'Сынақ'\nЦена: 500 000 ₸/м².");
  assert.deepEqual(parsed.destinationUrls, ["https://example.com/project?utm_source=google&campaign=test"]);
  assert.equal(Reflect.has(globalThis, "__saqCreativeExecuted"), false);
  assert.deepEqual(parseGoogleCreativePayload("<script>var adData={headline:dynamic,destination_url:'http://127.0.0.1/private',visible_url:'example.com'};</script>"),
    { text: "", destinationUrls: [] });
  assert.throws(() => parseGoogleCreativePayload("<script>var adData={headline:'unterminated};</script>"), /Unterminated/);
});

test("selected Google preview and OCR text remain candidate evidence and publish only selected numeric institutional facts", async () => {
  for (const marker of ["/preview-payload", "/ocr:tesseract"]) {
    const adapter = createAdvertisingAdapter("google-ads");
    const ad = advertisement("google-ads");
    ad.text = "Формат: Видео\nСамый красивый дом. Цена: 500 000 ₸/м². Первоначальный взнос: 30%. ИИН 000101300001. Телефон +7 777 111 22 33.";
    ad.creativeText = ad.text;
    ad.provenance.quote = ad.text;
    ad.provenance.locator += marker;
    const context = permittedContext("google-ads", { records: [ad] });
    context.confirmedAdvertiserIds = [];
    const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ" };
    const fetched = await adapter.fetch({ externalId: ad.id, url: ad.url, kind: "advertisement", data: { target } }, context);
    const normalized = await adapter.normalize(fetched, context);
    assert.equal(normalized.extractionStatus, "ready");
    assert.equal(normalized.metadata.creativeTextStatus, marker.includes("ocr") ? "ocr_frame_text" : "preview_payload_text");
    assert.equal(normalized.metadata.videoTranscript, false);
    assert.equal(normalized.metadata.identityVerification, "candidate");
    assert.equal(normalized.metadata.publicFactsPermitted, true);
    assert.equal(normalized.metadata.publicDisplayPermitted, false);
    const projection = normalized.metadata.publicProjection;
    assert.ok(projection && typeof projection === "object" && "kind" in projection && "text" in projection);
    assert.equal(projection.kind, "facts");
    const factualText = String(projection.text);
    assert.doesNotMatch(factualText, /Самый красивый|000101300001|777 111|ИИН|Телефон/);
    const factual = JSON.parse(factualText);
    assert.deepEqual(factual.commercial.map((fact: { value: number }) => fact.value), [500000, 30]);
    assert.equal(factual.country, "KZ");
    assert.deepEqual(factual.destinations, ["https://example.com/project"]);
  }
});

test("creative text distinguishes a namesake hotel and advertiser city from an actual residential mention", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const target: SourceTarget = { projectId: "cedar", projectName: "Cedar Crest", city: "Оскемен" };
  for (const residential of [false, true]) {
    const ad = { ...advertisement("google-ads"), advertiserName: "Новости Оскемена",
      text: `Эко-отель «Cedar Crest» строится в селе Кедровое. Авиарейс из Оскемена.
        ${residential ? "В Оскемене строится ЖК «Cedar Crest» на 180 квартир." : ""}` };
    ad.creativeText = ad.text;
    ad.provenance.quote = ad.text;
    const context = permittedContext("google-ads", { records: [ad] });
    const fetched = await adapter.fetch({ externalId: ad.id, url: ad.url, kind: "advertisement", data: { target } }, context);
    const normalized = await adapter.normalize(fetched, context);
    assert.equal(normalized.identity?.status, residential ? "matched" : "unrelated");
    assert.deepEqual(normalized.identity?.subject, residential ? { type: "project", id: target.projectId } : null);
    assert.match(normalized.text, /Эко-отель «Cedar Crest»/u);
  }
});

test("native Google evidence keeps account identity unconfirmed and doesn't expand trusted domains", async () => {
  const adapter = offlineGoogleAdapter();
  const context = offlineGoogleContext(permittedContext("google-ads"));
  context.confirmedDomains = [];
  context.confirmedAdvertiserIds = [];
  const result = await adapter.discover({ query: "tumar-group.kz" }, context);
  assert.equal(result.access.status, "available");
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.equal(normalized.metadata.fullArchive, false);
  assert.deepEqual(context.confirmedDomains, []);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
  const ad = result.records[0]!.data?.advertisement as BrowserAdvertisement;
  assert.equal((await adapter.discover({ advertiserId: ad.advertiserId }, context)).access.status, "needs_configuration");
});


test("account metadata never becomes creative text or source passages for project attribution", async () => {
  const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };
  const cardText = "Рекламодатель ЖК Сынақ, Астана.\nFirst shown: 2 Oct 2026.\n" + "Данные рекламного аккаунта. ".repeat(5);
  for (const source of ["google-ads", "meta-ads"] as const) {
    const ad = { ...advertisement(source), text: cardText, creativeText: undefined };
    const context = permittedContext(source, source === "google-ads" ? { records: [ad] } : {});
    context.permissions!.aiUse = true;
    const adapter = source === "meta-ads" ? offlineMetaAdapter(() => metaCollection([ad])) : createAdvertisingAdapter(source);
    const discovered = await adapter.discover(source === "google-ads" ? { url: ad.url, target } : { query: "Сынақ", target, limit: 1 }, context);
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.text, "");
    assert.equal(normalized.pages[0]!.text, "");
    assert.deepEqual(normalized.pages[0]!.fragments, []);
    assert.notEqual(normalized.identity?.status, "matched");
    assert.deepEqual(normalized.identity?.evidence, []);
    const identityInput = prepareIdentityInput(normalized, target, { maxMaterialCharacters: 10_000, maxInputTokens: 10_000 });
    assert.deepEqual(identityInput.passages, []);
    assert.throws(() => validateIdentityDecision({ status: "matched", subject: { type: "project", id: target.projectId },
      reasons: ["Имя и город аккаунта совпали"], evidence: [{ passageId: "p1", quote: cardText }] }, identityInput), /отсутствует в тексте источника/);
    const projection = normalized.metadata.publicProjection as { text: string };
    assert.doesNotMatch(projection.text, /Данные рекламного аккаунта/);
  }
});

test("creative-only normalization keeps exact project evidence and excludes advertiser geography", async () => {
  const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };
  const creativeText = "В Астане строится ЖК «Сынақ» на 180 квартир.";
  for (const source of ["google-ads", "meta-ads"] as const) {
    const cardText = `Рекламодатель Сынақ. Алматы.\nSponsored\n${creativeText}\nLearn More`;
    const ad = { ...advertisement(source), advertiserName: "Сынақ Алматы", text: cardText, creativeText };
    const context = permittedContext(source, source === "google-ads" ? { records: [ad] } : {});
    const adapter = source === "meta-ads" ? offlineMetaAdapter(() => metaCollection([ad])) : createAdvertisingAdapter(source);
    const input = source === "google-ads" ? { url: ad.url, target } : { query: "Сынақ", target, limit: 1 };
    const discovered = await adapter.discover(input, context);
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.text, creativeText);
    assert.equal(normalized.pages[0]!.fragments[0]!.text, creativeText);
    if (source === "google-ads") assert.equal(normalized.metadata.cardText, cardText);
    else assert.equal("cardText" in normalized.metadata, false);
    assert.equal(normalized.identity?.status, "matched");
    assert.ok(normalized.identity!.evidence.every((evidence) => !!evidence.quote && creativeText.includes(evidence.quote)));
    assert.doesNotMatch(normalized.text, /Алматы|Sponsored|Learn More/);
  }
});

test("native Google replay keeps disclosed source dates with creative text", async () => {
  const creativeText = "В Астане строится ЖК «Сынақ» на 180 квартир.";
  const adapter = offlineGoogleAdapter(queries => googleCollection(queries, creativeText));
  const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };
  const context = offlineGoogleContext(permittedContext("google-ads"));
  const collect = async () => {
    const result = await adapter.discover({ query: "tumar-group.kz", target, limit: 1 }, context);
    assert.equal(result.access.status, "available");
    return adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  };
  const first = await collect();
  const second = await collect();
  assert.equal(first.text, creativeText);
  assert.equal(first.identity?.status, "matched");
  assert.equal(first.extractionStatus, "ready");
  assert.equal(first.dates.find(date => date.kind === "last_shown_at")?.value, "2026-04-09");
  assert.equal(first.externalId, "CR16391197241517277185");
  assert.equal(second.externalId, first.externalId);
  assert.equal(second.significantHash, first.significantHash);
});

test("Meta creative fields must remain present in the captured source response", async () => {
  const collection = metaCollection();
  const ad = collection.ads[0] as { creatives: Array<Record<string, string>> };
  ad.creatives[0]!.body = "Непрочитанный другой ЖК";
  const result = await offlineMetaAdapter(() => collection).discover({ query: "Сынақ" }, permittedContext("meta-ads"));
  assert.equal(result.access.status, "error");
  assert.deepEqual(result.records, []);
});

test("native creative images change ad versions while preserving identity and fresh capture provenance", async () => {
  const file = "/v/t39.35426-6/812132894_4546929872211288_6593756082276322287_n.jpg";
  const firstUrl = `https://scontent.fala5-2.fna.fbcdn.net${file}?stp=dst-jpg_s600x600_tt6&oh=old-signature&oe=old-expiry&_nc_gid=first-session&_nc_ht=scontent.fala5-2.fna.fbcdn.net`;
  const refreshedUrl = `https://scontent.fala5-1.fna.fbcdn.net${file}?stp=dst-jpg_s600x600_tt6&oh=new-signature&oe=new-expiry&_nc_gid=next-session&_nc_ht=scontent.fala5-1.fna.fbcdn.net`;
  const normalizeImage = async (url: string) => {
    const ad = advertisement("meta-ads");
    const adapter = offlineMetaAdapter(() => metaCollection([ad], null, { image_url: url }));
    const context = permittedContext("meta-ads");
    const discovered = await adapter.discover({ query: "Сынақ" }, context);
    return adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
  };
  const first = await normalizeImage(firstUrl);
  const refreshed = await normalizeImage(refreshedUrl);
  const changed = await normalizeImage(refreshedUrl.replace("812132894_", "812132895_"));
  const transformed = await normalizeImage(refreshedUrl.replace("s600x600", "s1200x1200"));
  assert.equal(first.parserVersion, "meta-ready-1");
  assert.equal(first.imageCandidates?.length, 1);
  assert.notEqual(first.rawHash, refreshed.rawHash);
  assert.equal(first.significantHash, refreshed.significantHash);
  assert.deepEqual(first.metadata.creativeImageIdentities, refreshed.metadata.creativeImageIdentities);
  assert.notEqual(first.significantHash, changed.significantHash);
  assert.notEqual(first.significantHash, transformed.significantHash);
  assert.notDeepEqual(first.metadata.creativeImageIdentities, changed.metadata.creativeImageIdentities);
  assert.equal(refreshed.imageCandidates![0]!.url, refreshedUrl);
  assert.equal(first.imageCandidates![0]!.provenance.sourceUrl, first.metadata.sourceUrl);
  assert.equal(first.imageCandidates![0]!.provenance.quote, firstUrl);
  assert.ok(first.imageCandidates![0]!.provenance.locator.includes("creative:0:image_url"));
  assert.equal(refreshed.imageCandidates![0]!.provenance.sourceUrl, refreshed.metadata.sourceUrl);
  assert.equal(refreshed.imageCandidates![0]!.provenance.quote, refreshedUrl);
  assert.equal(refreshed.metadata.publicDisplayPermitted, false);
});

test("native image identity never folds query-addressed proxies or unknown resource variants", () => {
  const file = "https://scontent.fala5-2.fna.fbcdn.net/v/t39.35426-6/812132894_4546929872211288_6593756082276322287_n.jpg";
  for (const [source, first, second] of [
    ["meta-ads", `${file}?unknown=one&oh=first`, `${file}?unknown=two&oh=second`],
    ["meta-ads", `${file}?stp=one&oh=first`, `${file}?stp=two&oh=second`],
    ["meta-ads", `${file}?oh=one&oh=two`, `${file}?oh=three&oh=four`],
    ["meta-ads", "https://scontent.fala5-2.fna.fbcdn.net/safe_image.php?url=https%3A%2F%2Fexample.com%2Fone.jpg&oh=first", "https://scontent.fala5-2.fna.fbcdn.net/safe_image.php?url=https%3A%2F%2Fexample.com%2Ftwo.jpg&oh=second"],
    ["meta-ads", "https://scontent.fala5-2.fna.fbcdn.net/image.jpg?id=one", "https://scontent.fala5-2.fna.fbcdn.net/image.jpg?id=two"],
    ["google-ads", "https://tpc.googlesyndication.com/archive/simgad/123?variant=one", "https://tpc.googlesyndication.com/archive/simgad/123?variant=two"],
  ] as const) {
    assert.notEqual(advertisementCreativeImageIdentity(source, first), advertisementCreativeImageIdentity(source, second));
  }
});

test("Meta continuation follows bounded native pages without losing IDs or source bytes", async () => {
  const ads = Array.from({ length: 40 }, (_, index): BrowserAdvertisement => {
    const id = String(123456 + index);
    return { ...advertisement("meta-ads"), id };
  });
  let calls = 0;
  const adapter = offlineMetaAdapter(request => {
    calls += 1;
    const offset = request.after === "page2" ? 25 : 0;
    const page = ads.slice(offset, offset + Number(request.limit));
    return metaCollection(page, offset === 0 ? "page2" : null);
  });
  const context = permittedContext("meta-ads");
  const first = await adapter.discover({ query: "Сынақ", limit: 25 }, context);
  assert.equal(first.records.length, 25);
  assert.ok(first.nextCursor);
  const second = await adapter.discover({ query: "Сынақ", limit: 25, cursor: first.nextCursor }, context);
  assert.equal(second.records.length, 15);
  assert.equal(second.nextCursor, undefined);
  assert.equal(new Set([...first.records, ...second.records].map(record => record.externalId)).size, 40);
  assert.ok(second.records.every(record => !first.records.some(previous => previous.externalId === record.externalId)));
  assert.match(new TextDecoder().decode(second.records[0]!.document!.body), /123481/);
  assert.notEqual(new TextDecoder().decode(first.records[0]!.document!.body), new TextDecoder().decode(second.records[0]!.document!.body));
  assert.equal(second.coverage?.complete, false);
  const changed = await adapter.discover({ query: "Другая цель", limit: 25, cursor: first.nextCursor }, context);
  assert.equal(changed.access.status, "error");
  assert.equal(changed.records.length, 0);
  assert.equal(calls, 2);
});

test("Meta continuation remains scoped to its original query and KZ source", async () => {
  const pages = [
    { ...advertisement("meta-ads"), id: "123456" },
    { ...advertisement("meta-ads"), id: "123457" },
  ];
  let calls = 0;
  const adapter = offlineMetaAdapter(request => {
    calls += 1;
    return metaCollection([request.after ? pages[1]! : pages[0]!], request.after ? null : "page2");
  });
  const context = permittedContext("meta-ads");
  const first = await adapter.discover({ query: "Сынақ", limit: 1 }, context);
  assert.ok(first.nextCursor);
  assert.equal(new URL(first.records[0]!.document!.url).searchParams.get("country"), "KZ");
  const foreign = await adapter.discover({ url: "https://www.facebook.com/ads/library/?country=US&q=Сынақ" }, context);
  assert.equal(foreign.access.status, "error");
  assert.equal(calls, 1);
  const changed = await adapter.discover({ query: "Другой", limit: 1, cursor: first.nextCursor }, context);
  assert.equal(changed.access.status, "error");
  assert.equal(changed.records.length, 0);
  assert.equal(calls, 1);
  const second = await adapter.discover({ query: "Сынақ", limit: 1, cursor: first.nextCursor }, context);
  assert.equal(second.access.status, "available");
  assert.equal(new URL(second.records[0]!.document!.url).searchParams.get("country"), "KZ");
  assert.equal(second.records[0]!.externalId, "123457");
  assert.equal(second.nextCursor, undefined);
  assert.equal(calls, 2);
});
