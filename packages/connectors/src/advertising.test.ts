import test from "node:test";
import assert from "node:assert/strict";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import type { BrowserAdvertisement, BrowserCaptureResult, ConnectorContext, SourceAccess } from "./types.js";

const capturedAt = "2026-10-15T09:00:00Z";

function advertisement(source: "meta-ads" | "google-ads"): BrowserAdvertisement {
  const meta = source === "meta-ads";
  return {
    id: meta ? "123456" : "CR123456", advertiserId: meta ? "987654" : "AR987654", advertiserName: "Проверяемый рекламодатель",
    url: meta ? "https://www.facebook.com/ads/library/?id=123456" : "https://adstransparency.google.com/advertiser/AR987654/creative/CR123456?region=KZ",
    text: "ЖК Сынақ. Условия приобретения указаны рекламодателем.", destinationUrls: ["https://example.com/project"],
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

test("blocked access and unrecognized pages never become successful zero-ad collections", async () => {
  const adapter = createAdvertisingAdapter("meta-ads");
  for (const status of ["forbidden", "rate_limited", "needs_authentication", "needs_user_action", "needs_configuration"] as SourceAccess["status"][]) {
    const access: SourceAccess = { status, message: "Источник не предоставил выдачу", checkedAt: capturedAt };
    const result = await adapter.discover({ query: "Сынақ" }, permittedContext("meta-ads", { access }));
    assert.deepEqual(result.access, access);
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
