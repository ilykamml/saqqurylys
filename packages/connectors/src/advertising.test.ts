import test from "node:test";
import assert from "node:assert/strict";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { parseGoogleCreativePayload } from "./playwright.js";
import { advertisementCreativeImageIdentity } from "./advertising-image-identity.js";
import { prepareIdentityInput, validateIdentityDecision } from "../../../apps/analysis/src/identity.js";
import type { BrowserAdvertisement, BrowserCaptureResult, ConnectorContext, HttpClient, HttpRequestOptions, SourceAccess, SourceTarget } from "./types.js";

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

test("advertising collection remains opt-in and an enabled permission alone does not configure a browser", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  assert.equal((await adapter.discover({ query: "Сынақ" })).access.status, "permission_required");
  assert.equal((await adapter.discover({ query: "Сынақ" }, { permissions: { automatedCollection: true } })).access.status, "needs_configuration");
  const context = permittedContext("meta-ads");
  context.permissions!.automatedCollection = false;
  assert.equal((await adapter.discover({ query: "Сынақ" }, context)).access.status, "permission_required");
});

test("advertiser selection requires confirmed identifiers and does not silently substitute a universal search", async () => {
  const google = createAdvertisingAdapter("google-ads");
  const context = permittedContext("google-ads");
  assert.equal((await google.discover({ domain: "other.example.com" }, context)).access.status, "needs_configuration");
  assert.equal((await google.discover({ advertiserId: "AR111111" }, context)).access.status, "needs_configuration");
  assert.equal((await google.discover({ url: "https://adstransparency.google.com/?region=KZ" }, context)).access.status, "needs_configuration");
  assert.equal((await google.discover({ advertiserId: "AR987654" }, context)).access.status, "available");
  const meta = createAdvertisingAdapter("meta-ads");
  assert.equal((await meta.discover({ advertiserId: "987654" }, permittedContext("meta-ads"))).access.status, "available");
  assert.equal((await meta.discover({}, permittedContext("meta-ads"))).access.status, "needs_configuration");
});

test("the actual Kazakhstan filter and unchanged selected search are mandatory", async () => {
  for (const source of ["meta-ads", "google-ads"] as const) {
    const adapter = createAdvertisingAdapter(source);
    const input = source === "meta-ads" ? { query: "Сынақ" } : { domain: "example.com" };
    assert.equal((await adapter.discover(input, permittedContext(source, { verifiedFilters: {} }))).access.status, "needs_user_action");
    const foreign = source === "meta-ads" ? "https://www.facebook.com/ads/library/?country=US&q=Сынақ" : "https://adstransparency.google.com/?region=US&domain=example.com";
    const redirected = await adapter.discover(input, permittedContext(source, { finalUrl: foreign }));
    assert.equal(redirected.access.status, "error");
    assert.equal(redirected.records.length, 0);
    assert.equal((await adapter.discover({ url: foreign }, permittedContext(source))).access.status, "error");
  }
  const changedSearch = await createAdvertisingAdapter("meta-ads").discover({ query: "Сынақ" }, permittedContext("meta-ads", { finalUrl: "https://www.facebook.com/ads/library/?country=KZ&q=Другое" }));
  assert.equal(changedSearch.access.status, "error");
});

test("Meta native creative refresh ignores inherited keyword defaults without weakening explicit search or country proof", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const url = "https://www.facebook.com/ads/library/?id=123456&country=KZ";
  const context = permittedContext("meta-ads");
  context.confirmedAdvertiserIds = [];
  const result = await adapter.discover({ url, query: "Сынақ" }, context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records[0]?.externalId, "123456");
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.text, advertisement("meta-ads").creativeText);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.equal((await adapter.discover({ url: `${url}&q=Другое`, query: "Сынақ" }, context)).access.status, "error");
  assert.equal((await adapter.discover({ url, query: "Сынақ" }, permittedContext("meta-ads", { verifiedFilters: {} }))).access.status, "needs_user_action");
});

test("blocked access and unrecognized pages never become successful zero-ad collections", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  for (const status of ["forbidden", "rate_limited", "needs_authentication", "needs_user_action", "needs_configuration"] as SourceAccess["status"][]) {
    const access: SourceAccess = { status, message: "Источник не предоставил выдачу", checkedAt: capturedAt };
    const result = await adapter.discover({ query: "Сынақ" }, permittedContext("meta-ads", { access }));
    assert.equal(result.access.status, access.status);
    assert.equal(result.access.checkedAt, access.checkedAt);
    assert.ok(result.access.action);
    assert.equal(result.records.length, 0);
  }
  const unknown = await adapter.discover({ query: "Сынақ" }, permittedContext("meta-ads", { records: [] }));
  assert.equal(unknown.access.status, "needs_user_action");
  const empty = await adapter.discover({ query: "Сынақ" }, permittedContext("meta-ads", { records: [], emptyResultsVerified: true }));
  assert.equal(empty.access.status, "available");
  assert.equal(empty.records.length, 0);
  assert.equal(empty.coverage.complete, false);
});

test("normalized advertisements retain advertiser, dates, URLs and exact text provenance without granting extra rights", async () => {
  for (const source of ["meta-ads", "google-ads"] as const) {
    const adapter = createAdvertisingAdapter(source);
    const context = permittedContext(source);
    const expected = advertisement(source);
    const result = await adapter.discover(source === "meta-ads" ? { query: "Сынақ" } : { domain: "example.com" }, context);
    assert.equal(result.access.status, "available");
    const fetched = await adapter.fetch(result.records[0]!, context);
    const normalized = await adapter.normalize(fetched, context);
    assert.equal(normalized.url, expected.url);
    assert.equal(normalized.text, expected.text);
    assert.deepEqual(normalized.provenance, [expected.provenance]);
    assert.equal(normalized.pages[0]!.fragments[0]!.locator, expected.provenance.locator);
    assert.equal(normalized.metadata.advertiserId, expected.advertiserId);
    assert.equal(normalized.metadata.advertiserName, expected.advertiserName);
    assert.equal(normalized.metadata.identityVerification, "confirmed_account");
    assert.equal(normalized.metadata.adUrl, expected.url);
    assert.equal(normalized.metadata.sourceUrl, fetched.document!.url);
    assert.equal(normalized.metadata.firstShownAt, "02.10.2026");
    assert.equal(normalized.metadata.lastShownAt, "дата не раскрыта");
    assert.equal(normalized.dates.length, 1);
    assert.equal(normalized.dates[0]!.kind, "first_shown_at");
    assert.equal(normalized.dates[0]!.value, "2026-10-02");
    assert.equal(normalized.dates[0]!.precision, "day");
    assert.ok(normalized.warnings.some((warning) => warning.includes("не распознана")));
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

test("empty advertiser identifiers cannot be confirmed and unknown dates are not replaced with observation dates", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const ad = { ...advertisement("meta-ads"), advertiserId: "", firstShownAt: undefined, lastShownAt: undefined };
  const context = permittedContext("meta-ads", { records: [ad] });
  context.confirmedAdvertiserIds = [""];
  const result = await adapter.discover({ query: "Сынақ" }, context);
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.deepEqual(normalized.dates, []);
  assert.equal(normalized.metadata.firstShownAt, null);
  assert.equal(normalized.metadata.lastShownAt, null);
  assert.equal(normalized.fetchedAt, capturedAt);
});

test("Meta abbreviated date without a month dot preserves its disclosed calendar day", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const firstShownAt = "16 сен 2026 г.";
  const ad = { ...advertisement("meta-ads"), firstShownAt, lastShownAt: undefined };
  const context = permittedContext("meta-ads", { records: [ad] });
  const discovered = await adapter.discover({ query: "Сынақ" }, context);
  const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.metadata.firstShownAt, firstShownAt);
  assert.equal(normalized.dates.find(date => date.kind === "first_shown_at")?.value, "2026-09-16");
});

test("card URLs must agree with ad and advertiser identities", async () => {
  for (const source of ["meta-ads", "google-ads"] as const) {
    const adapter = createAdvertisingAdapter(source);
    const ad = advertisement(source);
    const invalid = source === "meta-ads" ? { ...ad, id: "different" } : { ...ad, advertiserId: "AR111111" };
    const result = await adapter.discover(source === "meta-ads" ? { query: "Сынақ" } : { domain: "example.com" }, permittedContext(source, { records: [invalid] }));
    assert.equal(result.access.status, "error");
    assert.equal(result.records.length, 0);
    const otherAdUrl = source === "meta-ads" ? "https://www.facebook.com/ads/library/?country=KZ&id=111111" :
      "https://adstransparency.google.com/advertiser/AR987654/creative/CR111111?region=KZ";
    assert.equal((await adapter.discover({ url: otherAdUrl }, permittedContext(source))).access.status, "error");
  }
});

test("a changed unparsed source date is a new advertisement version, not an unchanged observation", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const hashes: string[] = [];
  for (const lastShownAt of ["дата не раскрыта", "дата уточняется"]) {
    const context = permittedContext("meta-ads", { records: [{ ...advertisement("meta-ads"), lastShownAt }] });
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

test("Google discovery acquires creative detail before queueing and preserves the captured source date", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const target: SourceTarget = { projectId: "project-test", projectName: "Сынақ", city: "Астана" };
  const context = permittedContext("google-ads");
  let captures = 0;
  context.browser = { securityPolicy: "public-network-only", async capture(input) {
    captures += 1;
    const ad = { ...advertisement("google-ads"), text: captures === 1 ? "Компания Сынақ" : "Компания Сынақ\nПоследний показ: 15 окт. 2026 г.",
      creativeText: undefined, firstShownAt: undefined, lastShownAt: captures === 1 ? undefined : "15 окт. 2026 г.",
      provenance: { sourceUrl: input.url, locator: captures === 1 ? "html:creative-preview" : "html:creative-detail" } };
    return { finalUrl: input.url, html: `<main>capture ${captures}</main>`, capturedAt, verifiedFilters: { country: "KZ" }, records: [ad],
      access: { status: "available", message: "Captured", checkedAt: capturedAt } };
  } };
  const result = await adapter.discover({ domain: "example.com", target, limit: 1 }, context);
  assert.equal(result.access.status, "available");
  assert.equal(captures, 2);
  assert.equal(new TextDecoder().decode(result.records[0]!.document!.body), "<main>capture 2</main>");
  assert.deepEqual(result.records[0]!.data?.target, target);
  const fetched = await adapter.fetch(result.records[0]!, context);
  assert.equal(captures, 2);
  const normalized = await adapter.normalize(fetched, context);
  const lastShown = normalized.dates.find((date) => date.kind === "last_shown_at")!;
  assert.equal(lastShown.value, "2026-10-15");
  assert.equal(lastShown.precision, "day");
  assert.equal(lastShown.provenance.sourceUrl, advertisement("google-ads").url);
  assert.equal(normalized.metadata.lastShownAt, "15 окт. 2026 г.");
  assert.equal(normalized.metadata.creativeTextStatus, "not_extracted");
  assert.equal(normalized.extractionStatus, "partial");
  assert.equal(normalized.identity?.subject, null);
});

test("Google metadata survives detail denial without claiming the media creative was extracted", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const context = permittedContext("google-ads");
  let captures = 0;
  context.browser = { securityPolicy: "public-network-only", async capture(input) {
    captures += 1;
    return { finalUrl: input.url, html: "<main>Advertiser metadata</main>", capturedAt, verifiedFilters: { country: "KZ" },
      records: [{ ...advertisement("google-ads"), creativeText: undefined, firstShownAt: undefined, lastShownAt: undefined }],
      access: captures === 1 ? { status: "available", message: "Listing", checkedAt: capturedAt } : { status: "forbidden", message: "HTTP 403", checkedAt: capturedAt } };
  } };
  const result = await adapter.discover({ domain: "example.com", limit: 1 }, context);
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(result.access.status, "available");
  assert.equal(normalized.extractionStatus, "partial");
  assert.equal(normalized.metadata.creativeTextStatus, "not_extracted");
  assert.deepEqual(normalized.metadata.creativeDetailAccess, { status: "forbidden", message: "HTTP 403" });
  assert.ok(normalized.warnings.some((warning) => warning.includes("Детальная карточка недоступна (forbidden)")));
  assert.equal(captures, 2);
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

test("creative payload and OCR remain candidate evidence and publish only selected numeric institutional facts", async () => {
  for (const marker of ["/preview-payload", "/ocr:tesseract"]) {
    const adapter = createAdvertisingAdapter("google-ads");
    const ad = advertisement("google-ads");
    ad.text = "Формат: Видео\nСамый красивый дом. Цена: 500 000 ₸/м². Первоначальный взнос: 30%. ИИН 000101300001. Телефон +7 777 111 22 33.";
    ad.creativeText = ad.text;
    ad.provenance.locator += marker;
    const context = permittedContext("google-ads", { records: [ad] });
    context.confirmedAdvertiserIds = [];
    const discovered = await adapter.discover({ domain: "example.com", target: { projectId: "project-synaq", projectName: "Сынақ" } }, context);
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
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
    const context = permittedContext("google-ads", { records: [ad] });
    const discovered = await adapter.discover({ domain: "example.com", target }, context);
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.identity?.status, residential ? "matched" : "unrelated");
    assert.deepEqual(normalized.identity?.subject, residential ? { type: "project", id: target.projectId } : null);
    assert.match(normalized.text, /Эко-отель «Cedar Crest»/u);
  }
});

test("Google name discovery keeps an unconfirmed account unconfirmed and does not expand trusted domains", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const ad = advertisement("google-ads");
  const context = permittedContext("google-ads", {
    finalUrl: `https://adstransparency.google.com/advertiser/${ad.advertiserId}?region=KZ`,
    advertiserSearch: { query: "Компания Сынақ", candidateCount: 3, selectedAdvertiserId: ad.advertiserId },
  });
  context.confirmedDomains = [];
  context.confirmedAdvertiserIds = [];
  const result = await adapter.discover({ query: "Компания Сынақ" }, context);
  assert.equal(result.access.status, "available");
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.equal(normalized.metadata.fullArchive, false);
  assert.deepEqual(context.confirmedDomains, []);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
  assert.equal((await adapter.discover({ advertiserId: ad.advertiserId }, context)).access.status, "needs_configuration");
});

test("Google name results cannot switch query, account, country or invent a verified empty result", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const base: Partial<BrowserCaptureResult> = {
    finalUrl: "https://adstransparency.google.com/advertiser/AR987654?region=KZ",
    advertiserSearch: { query: "Сынақ", candidateCount: 1, selectedAdvertiserId: "AR987654" },
  };
  for (const changed of [
    { advertiserSearch: { query: "Другой", candidateCount: 1, selectedAdvertiserId: "AR987654" } },
    { finalUrl: "https://adstransparency.google.com/advertiser/AR111111?region=KZ" },
    { finalUrl: "https://adstransparency.google.com/advertiser/AR987654?region=US" },
    { advertiserSearch: { query: "Сынақ", candidateCount: 0 }, finalUrl: "https://adstransparency.google.com/?region=KZ", records: [] },
    { advertiserSearch: undefined },
  ]) {
    const context = permittedContext("google-ads", { ...base, ...changed });
    context.confirmedDomains = [];
    const result = await adapter.discover({ target: { companyId: "company-synaq", developerNames: ["Сынақ"] } }, context);
    assert.notEqual(result.access.status, "available");
    assert.deepEqual(result.records, []);
  }
});

test("account metadata never becomes creative text or source passages for project attribution", async () => {
  const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };
  const cardText = "Рекламодатель ЖК Сынақ, Астана.\nFirst shown: 2 Oct 2026.\n" + "Данные рекламного аккаунта. ".repeat(5);
  for (const source of ["google-ads", "meta-ads"] as const) {
    const ad = { ...advertisement(source), text: cardText, creativeText: undefined };
    const context = permittedContext(source, { records: [ad] });
    context.permissions!.aiUse = true;
    const adapter = createAdvertisingAdapter(source);
    const discovered = await adapter.discover({ ...(source === "google-ads" ? { domain: "example.com" } : { query: "Сынақ" }), target, limit: 1 }, context);
    discovered.records[0]!.title = cardText;
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.text, "");
    assert.doesNotMatch(normalized.title, /Рекламодатель|Астана|Данные рекламного аккаунта/);
    assert.ok(normalized.title.endsWith(ad.id));
    assert.equal(normalized.pages[0]!.text, "");
    assert.deepEqual(normalized.pages[0]!.fragments, []);
    assert.equal(normalized.metadata.cardText, cardText);
    assert.equal(normalized.extractionStatus, "partial");
    assert.equal(normalized.metadata.creativeTextStatus, "not_extracted");
    assert.equal(normalized.metadata.creativeImageStatus, "not_extracted");
    assert.equal(normalized.identity?.status, "ambiguous");
    assert.deepEqual(normalized.identity?.evidence, []);
    const identityInput = prepareIdentityInput(normalized, target, { maxMaterialCharacters: 10_000, maxInputTokens: 10_000 });
    assert.deepEqual(identityInput.passages, []);
    assert.throws(() => validateIdentityDecision({ status: "matched", subject: { type: "project", id: target.projectId },
      reasons: ["Имя и город аккаунта совпали"], evidence: [{ passageId: "p1", quote: cardText }] }, identityInput), /отсутствует в тексте источника/);
    const projection = normalized.metadata.publicProjection as { text: string };
    assert.equal(JSON.parse(projection.text).creativeTextStatus, "not_extracted");
    assert.doesNotMatch(projection.text, /Данные рекламного аккаунта/);
  }
});

test("creative-only normalization keeps exact project evidence and excludes advertiser geography", async () => {
  const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };
  const creativeText = "В Астане строится ЖК «Сынақ» на 180 квартир.";
  for (const source of ["google-ads", "meta-ads"] as const) {
    const cardText = `Рекламодатель Сынақ. Алматы.\nSponsored\n${creativeText}\nLearn More`;
    const ad = { ...advertisement(source), advertiserName: "Сынақ Алматы", text: cardText, creativeText };
    const context = permittedContext(source, { records: [ad] });
    const adapter = createAdvertisingAdapter(source);
    const discovered = await adapter.discover({ ...(source === "google-ads" ? { domain: "example.com" } : { query: "Сынақ" }), target, limit: 1 }, context);
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.text, creativeText);
    assert.equal(normalized.pages[0]!.fragments[0]!.text, creativeText);
    assert.equal(normalized.metadata.cardText, cardText);
    assert.equal(normalized.identity?.status, "matched");
    assert.ok(normalized.identity!.evidence.every((evidence) => !!evidence.quote && creativeText.includes(evidence.quote)));
    assert.doesNotMatch(normalized.text, /Алматы|Sponsored|Learn More/);
  }
});

test("disclosed listing dates do not suppress acquiring the actual Google creative", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const creativeText = "В Астане строится ЖК «Сынақ» на 180 квартир.";
  const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };
  const context = permittedContext("google-ads");
  let captures = 0;
  context.browser = { securityPolicy: "public-network-only", async capture(input) {
    captures += 1;
    const detail = new URL(input.url).pathname.includes("/creative/");
    const ad = { ...advertisement("google-ads"), text: detail ? `Рекламодатель в Алматы.\n${creativeText}` : "Первый показ: 02.10.2026",
      creativeText: detail ? creativeText : undefined, provenance: { sourceUrl: input.url, locator: detail ? "html:creative-detail/frame-dom" : "html:creative-preview" } };
    return { finalUrl: input.url, html: "<main>Source-owned card</main>", capturedAt, verifiedFilters: { country: "KZ" }, records: [ad],
      access: { status: "available", message: "Source capture", checkedAt: capturedAt } };
  } };
  const normalized = [];
  for (let run = 0; run < 2; run += 1) {
    const result = await adapter.discover({ domain: "example.com", target, limit: 1 }, context);
    normalized.push(await adapter.normalize(await adapter.fetch(result.records[0]!, context), context));
  }
  assert.equal(captures, 4);
  assert.equal(normalized[0]!.text, creativeText);
  assert.equal(normalized[0]!.identity?.status, "matched");
  assert.equal(normalized[0]!.extractionStatus, "ready");
  assert.equal(normalized[0]!.externalId, "CR123456");
  assert.equal(normalized[1]!.externalId, normalized[0]!.externalId);
  assert.equal(normalized[1]!.significantHash, normalized[0]!.significantHash);
});

test("a supplied creative body must occur in the captured native card, not an unrelated replacement", async () => {
  const ad = { ...advertisement("meta-ads"), creativeText: "Непрочитанный другой ЖК" };
  const result = await createAdvertisingAdapter("meta-ads").discover({ query: "Сынақ" }, permittedContext("meta-ads", { records: [ad] }));
  assert.equal(result.access.status, "error");
  assert.deepEqual(result.records, []);
});

test("native creative images change ad versions, while refreshes preserve both identity and fresh capture provenance", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  const file = "/v/t39.35426-6/812132894_4546929872211288_6593756082276322287_n.jpg";
  const firstUrl = `https://scontent.fala5-2.fna.fbcdn.net${file}?stp=dst-jpg_s600x600_tt6&oh=old-signature&oe=old-expiry&_nc_gid=first-session&_nc_ht=scontent.fala5-2.fna.fbcdn.net`;
  const refreshedUrl = `https://scontent.fala5-1.fna.fbcdn.net${file}?stp=dst-jpg_s600x600_tt6&oh=new-signature&oe=new-expiry&_nc_gid=next-session&_nc_ht=scontent.fala5-1.fna.fbcdn.net`;
  const normalizeImage = async (url: string) => {
    const ad = advertisement("meta-ads");
    const html = `<article data-saq-advertisement-id="${ad.id}">Library ID: ${ad.id}<div data-testid="ad-library-dynamic-content-container">Sponsored<div>${ad.creativeText}</div><img src="${url.replace(/&/g, "&amp;")}" width="600" height="600"></div></article>`;
    const context = permittedContext("meta-ads", { html });
    const discovered = await adapter.discover({ query: "Сынақ" }, context);
    return adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
  };
  const first = await normalizeImage(firstUrl);
  const refreshed = await normalizeImage(refreshedUrl);
  const changed = await normalizeImage(refreshedUrl.replace("812132894_", "812132895_"));
  const transformed = await normalizeImage(refreshedUrl.replace("s600x600", "s1200x1200"));
  assert.equal(first.parserVersion, "advertising-8");
  assert.equal(first.imageCandidates?.length, 1);
  assert.notEqual(first.rawHash, refreshed.rawHash);
  assert.equal(first.significantHash, refreshed.significantHash);
  assert.deepEqual(first.metadata.creativeImageIdentities, refreshed.metadata.creativeImageIdentities);
  assert.notEqual(first.significantHash, changed.significantHash);
  assert.notEqual(first.significantHash, transformed.significantHash);
  assert.notDeepEqual(first.metadata.creativeImageIdentities, changed.metadata.creativeImageIdentities);
  assert.equal(refreshed.imageCandidates![0]!.url, refreshedUrl);
  assert.match(first.imageCandidates![0]!.provenance.locator, new RegExp(`capture-sha256:${first.rawHash}:`));
  assert.match(refreshed.imageCandidates![0]!.provenance.locator, new RegExp(`capture-sha256:${refreshed.rawHash}:`));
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

test("Meta continuation uses native IDs across reordered fresh captures and preserves each current original", async () => {
  const ads = Array.from({ length: 40 }, (_, index): BrowserAdvertisement => {
    const id = String(123456 + index);
    return { ...advertisement("meta-ads"), id, url: `https://www.facebook.com/ads/library/?id=${id}`,
      provenance: { sourceUrl: "https://www.facebook.com/ads/library/?country=KZ&q=Сынақ", locator: `html:library-id:${id}` } };
  });
  const context = permittedContext("meta-ads");
  let calls = 0;
  context.browser = { securityPolicy: "public-network-only", async capture(input) {
    calls += 1;
    return { finalUrl: input.url, html: `<main>Fresh native capture ${calls}</main>`, capturedAt,
      verifiedFilters: { country: "KZ" }, records: calls === 1 ? ads : [...ads].reverse(),
      access: { status: "available", message: "Native cards", checkedAt: capturedAt, httpStatus: 200 } };
  } };
  const adapter = createAdvertisingAdapter("meta-ads");
  const first = await adapter.discover({ query: "Сынақ", limit: 25 }, context);
  assert.equal(first.records.length, 25);
  assert.ok(first.nextCursor);
  const second = await adapter.discover({ query: "Сынақ", limit: 25, cursor: first.nextCursor }, context);
  assert.equal(second.records.length, 15);
  assert.equal(second.nextCursor, undefined);
  assert.equal(new Set([...first.records, ...second.records].map(record => record.externalId)).size, 40);
  assert.ok(second.records.every(record => !first.records.some(previous => previous.externalId === record.externalId)));
  assert.match(new TextDecoder().decode(second.records[0]!.document!.body), /Fresh native capture 2/);
  assert.notEqual(new TextDecoder().decode(first.records[0]!.document!.body), new TextDecoder().decode(second.records[0]!.document!.body));
  assert.equal(second.coverage?.complete, false);
  const changed = await adapter.discover({ query: "Другая цель", limit: 25, cursor: first.nextCursor }, context);
  assert.equal(changed.records.length, 25, "A different source query starts its own card set");
});

test("Meta continuation rechecks the actual country instead of treating a prior capture cursor as KZ proof", async () => {
  const ads = ["123456", "123457"].map(id => ({ ...advertisement("meta-ads"), id,
    url: `https://www.facebook.com/ads/library/?id=${id}`, provenance: { sourceUrl: "https://www.facebook.com/ads/library/?country=KZ&q=Сынақ", locator: `html:library-id:${id}` } }));
  let country = "KZ";
  const context = permittedContext("meta-ads");
  context.browser = { securityPolicy: "public-network-only", async capture(input) {
    return { finalUrl: input.url, html: "<main>Current source response</main>", capturedAt, records: ads, verifiedFilters: { country },
      access: { status: "available", message: "Native source response", checkedAt: capturedAt, httpStatus: 200 } };
  } };
  const adapter = createAdvertisingAdapter("meta-ads");
  const first = await adapter.discover({ query: "Сынақ", limit: 1 }, context);
  assert.ok(first.nextCursor);
  country = "US";
  const rejected = await adapter.discover({ query: "Сынақ", limit: 1, cursor: first.nextCursor }, context);
  assert.equal(rejected.access.status, "needs_user_action");
  assert.deepEqual(rejected.records, []);
  assert.equal(rejected.nextCursor, undefined);
});
