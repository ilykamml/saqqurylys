import test from "node:test";
import assert from "node:assert/strict";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { readGoogleCreative } from "./google-ads.js";
import { sha256 } from "./hash.js";
import type { ConnectorContext, FetchedDocument, HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";

const capturedAt = "2026-10-16T12:00:00.000Z";
const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана", developerNames: ["Другая компания"] };
const advertiser = "AR123456";
const creativeId = "CR654321";
const creativeText = "В Астане строится ЖК «Сынақ» на 180 квартир. Застройщик раскрывает условия приобретения квартир.";
const image = "https://tpc.googlesyndication.com/archive/simgad/6090911444439514286";
const lookup = () => ({ "1": { "1": advertiser, "2": creativeId, "4": { "1": "1000000000" }, "8": 1,
  "5": [{ "3": { "2": `<div>${creativeText}<img src="${image}" width="380" height="260"></div>` } }],
  "17": [{ "1": 2398, "5": 20261015 }] } });

function nativeTransport(options: { suggestions?: unknown; suggestionsPage?: (payload: Record<string, unknown> | undefined) => unknown; creative?: unknown; searchPage?: (payload: Record<string, unknown> | undefined) => unknown;
  lookupPage?: (payload: Record<string, unknown> | undefined) => unknown; rootStatus?: 403 | 429; redirect?: string; rpcHtml?: boolean } = {}) {
  const calls: { url: string; options: HttpRequestOptions; payload?: Record<string, unknown> }[] = [];
  const http: HttpClient = { async request(value, request = {}): Promise<HttpResult> {
    const url = new URL(value);
    const payload = typeof request.body === "string" ? JSON.parse(new URLSearchParams(request.body).get("f.req")!) as Record<string, unknown> : undefined;
    calls.push({ url: value, options: request, payload });
    if (options.redirect) return { access: { status: "available", message: "Source redirect", checkedAt: capturedAt, httpStatus: 302 }, redirect: { url: options.redirect } };
    if (options.rootStatus) return { access: { status: options.rootStatus === 403 ? "forbidden" : "rate_limited", message: `HTTP ${options.rootStatus}`, checkedAt: capturedAt, httpStatus: options.rootStatus } };
    let data: unknown;
    if (url.pathname === "/") data = "<main>Google Ads Transparency</main>";
    else if (url.pathname.endsWith("SearchSuggestions")) data = options.suggestionsPage?.(payload) ?? options.suggestions ?? { "1": [{ "1": { "1": "Рекламодатель", "2": advertiser, "3": "KZ" } }] };
    else if (url.pathname.endsWith("SearchCreatives")) data = options.searchPage?.(payload) ?? { "1": [{ "1": advertiser, "2": creativeId, "12": "Рекламодатель", ...(payload?.["1"] ? { "14": payload["1"] } : {}) }] };
    else if (url.pathname.endsWith("GetCreativeById")) data = options.creative ?? options.lookupPage?.(payload) ?? lookup();
    else throw new Error(`Unexpected fixed protocol request: ${url.pathname}`);
    const contentType = typeof data === "string" || options.rpcHtml ? "text/html" : "application/json";
    const body = new TextEncoder().encode(typeof data === "string" ? data : options.rpcHtml ? "<script>globalThis.__unexpectedGoogleScript = true</script>" : JSON.stringify(data));
    return { access: { status: "available", message: "Source response", checkedAt: capturedAt, httpStatus: 200 }, document: {
      url: value, requestedUrl: value, body, contentType, fetchedAt: capturedAt, status: 200,
      headers: { "content-type": contentType, "set-cookie": "NID=source-owned; Path=/; Secure" },
      setCookieHeaders: url.pathname === "/" ? ["NID=source-owned; Domain=.google.com; Path=/; Secure; SameSite=None", "foreign=blocked; Domain=example.com; Path=/; Secure"] : [],
    } };
  } };
  const context: ConnectorContext = { http, permissions: { automatedCollection: true, aiUse: false, publicDisplay: false }, confirmedDomains: [], confirmedAdvertiserIds: [],
    browser: { securityPolicy: "public-network-only", async capture() { throw new Error("Ordinary HTTP acquisition must not use an isolated browser transfer"); } } };
  return { calls, context };
}

test("ordinary Google project-name discovery uses native source cards and repeat retains creative identity", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const { context, calls } = nativeTransport();
  const normalized = [];
  for (let run = 0; run < 2; run += 1) {
    const discovery = await adapter.discover({ target, limit: 1 }, context);
    assert.equal(discovery.access.status, "available");
    assert.equal(discovery.records.length, 1);
    const fetched = await adapter.fetch(discovery.records[0]!, context);
    normalized.push(await adapter.normalize(fetched, context));
  }
  assert.equal(calls.length, 8);
  assert.deepEqual(calls[1]!.payload, { "1": "Сынақ", "2": 10, "3": 10 });
  assert.deepEqual((calls[2]!.payload?.["3"] as Record<string, unknown>)["8"], [2398]);
  assert.equal(calls[1]!.options.browser?.cookie, "NID=source-owned");
  assert.deepEqual(context.confirmedDomains, []);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
  const first = normalized[0]!;
  assert.equal(first.externalId, creativeId);
  assert.equal(first.text, creativeText);
  assert.equal(first.identity?.status, "matched");
  assert.equal(first.metadata.identityVerification, "candidate");
  assert.equal(first.metadata.transport, "google-native-http");
  assert.equal(first.dates.find(date => date.kind === "last_shown_at")?.value, "2026-10-15");
  assert.equal(first.imageCandidates?.[0]?.url, image);
  assert.match(first.imageCandidates![0]!.provenance.locator, new RegExp(`native-creative:.*capture-sha256:${first.rawHash}`));
  assert.equal(first.metadata.publicDisplayPermitted, false);
  assert.equal(normalized[1]!.significantHash, first.significantHash);
  assert.equal(normalized[1]!.externalId, first.externalId);
  assert.doesNotMatch(JSON.stringify(first), /source-owned|foreign=blocked|set-cookie/);
});

test("native suggestions may combine advertiser and website lists without increasing the acquisition candidate cap", async () => {
  // Actual anonymous Kaspi response, 2026-10-16: ten advertisers plus four websites.
  // Observation: /tmp/saq-google-kaspi-positive-control.json; neither list replaces per-creative KZ proof.
  const advertisers = Array.from({ length: 10 }, (_, index) => ({ "1": { "1": `Advertiser ${index + 1}`, "2": index ? `AR${100000 + index}` : advertiser,
    "3": index ? "DE" : "KZ", "4": { "2": { "1": "200", "2": "300" } } } }));
  const websites = Array.from({ length: 4 }, (_, index) => ({ "2": { "1": `website${index + 1}.example` } }));
  const { context, calls } = nativeTransport({ suggestions: { "1": [...advertisers, ...websites], "3": "source-issued-suggestion-cursor" } });
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records[0]?.externalId, creativeId);
  assert.equal(calls.length, 4);
  assert.equal(calls.filter(call => new URL(call.url).pathname.endsWith("SearchCreatives")).length, 1);
  assert.deepEqual(context.confirmedDomains, []);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
});

test("native suggestion overbound and unknown entity shapes are errors, not successful empty search", async () => {
  const overflow = { "1": Array.from({ length: 21 }, (_, index) => ({ "2": { "1": `website${index + 1}.example` } })) };
  for (const suggestions of [overflow, { "1": [{}] }, { unknownStatus: true }]) {
    const { context, calls } = nativeTransport({ suggestions });
    const rejected = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(rejected.access.status, "error");
    assert.deepEqual(rejected.records, []);
    assert.equal(calls.length, 2);
  }
});

test("native Google continuation rederives its advertiser and returns a distinct source page with current country proof", async () => {
  const secondId = "CR654322";
  const scopeTarget = { ...target, developerNames: [] };
  const { context, calls } = nativeTransport({
    searchPage: payload => ({ "1": [{ "1": advertiser, "2": payload?.["4"] ? secondId : creativeId, "12": "Рекламодатель" }],
      ...(payload?.["4"] ? {} : { "2": "source-issued-next-page" }) }),
    lookupPage: payload => { const data = lookup(); data["1"]["2"] = String(payload?.["2"]); return data; },
  });
  const adapter = createAdvertisingAdapter("google-ads");
  const first = await adapter.discover({ target: scopeTarget, limit: 1 }, context);
  assert.equal(first.records[0]?.externalId, creativeId);
  assert.ok(first.nextCursor);
  const second = await adapter.discover({ target: scopeTarget, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(second.access.status, "available");
  assert.equal(second.records[0]?.externalId, secondId);
  assert.equal(second.nextCursor, undefined);
  const normalized = await adapter.normalize(await adapter.fetch(second.records[0]!, context), context);
  assert.equal(normalized.text, creativeText);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.equal(calls.filter(call => new URL(call.url).pathname.endsWith("SearchSuggestions")).length, 2);
  const changed = await adapter.discover({ target: { ...scopeTarget, city: "Алматы" }, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(changed.records[0]?.externalId, creativeId, "Changed target scope restarts discovery instead of applying a stale page token");
  const alien = JSON.stringify({ ...JSON.parse(first.nextCursor!), active: { key: sha256("advertiser:AR999999"), token: "not-a-source-candidate" } });
  const rejected = await adapter.discover({ target: scopeTarget, limit: 1, cursor: alien }, context);
  assert.equal(rejected.access.status, "needs_configuration");
  assert.deepEqual(rejected.records, []);
  assert.ok(calls.every(call => !call.payload || !JSON.stringify(call.payload).includes("AR999999")));
});

test("a repeated native page cursor cannot loop or advertise complete Google coverage", async () => {
  const { context, calls } = nativeTransport({ searchPage: () => ({ "1": [{ "1": advertiser, "2": creativeId }], "2": "same-native-token" }) });
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 2 }, context);
  assert.equal(result.access.status, "error");
  assert.deepEqual(result.records, []);
  assert.equal(result.coverage?.complete, false);
  assert.equal(calls.length, 4);
});

test("an exact-sized exhausted advertiser page continues to a different rederived KZ advertiser despite reordered suggestions", async () => {
  const secondAdvertiser = "AR654321";
  const secondId = "CR654322";
  const suggestions = { "1": [{ "1": { "1": "Первый", "2": advertiser } }, { "1": { "1": "Второй", "2": secondAdvertiser } }] };
  const { context } = nativeTransport({ suggestions,
    searchPage: payload => {
      const filters = payload?.["3"];
      assert.ok(filters && typeof filters === "object" && "13" in filters);
      const selector = filters["13"];
      assert.ok(selector && typeof selector === "object" && "1" in selector && Array.isArray(selector["1"]));
      const selected: unknown = selector["1"][0];
      assert.equal(typeof selected, "string");
      return { "1": [{ "1": selected, "2": selected === advertiser ? creativeId : secondId }] };
    },
    lookupPage: payload => { const data = lookup(); data["1"]["1"] = String(payload?.["1"]); data["1"]["2"] = String(payload?.["2"]); return data; },
  });
  const adapter = createAdvertisingAdapter("google-ads");
  const scopeTarget = { ...target, developerNames: [] };
  const first = await adapter.discover({ target: scopeTarget, limit: 1 }, context);
  assert.equal(first.records[0]?.externalId, creativeId);
  assert.ok(first.nextCursor, "Remaining advertisers survive even without a native token on the exhausted current account");
  suggestions["1"].reverse();
  const second = await adapter.discover({ target: scopeTarget, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(second.records[0]?.externalId, secondId);
  assert.equal(second.nextCursor, undefined);
  const normalized = await adapter.normalize(await adapter.fetch(second.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.metadata.advertiserId, secondAdvertiser);
  const filters = normalized.metadata.verifiedFilters;
  assert.ok(filters && typeof filters === "object" && "country" in filters);
  assert.equal(filters.country, "KZ");
});

test("the ten-candidate budget resumes native website candidates instead of losing the tail of combined suggestions", async () => {
  const advertisers = Array.from({ length: 10 }, (_, index) => ({ "1": { "1": `Candidate ${index + 1}`, "2": `AR${100000 + index}` } }));
  const websites = Array.from({ length: 4 }, (_, index) => ({ "2": { "1": `website${index + 1}.example` } }));
  const suggestions = { "1": [...advertisers, ...websites] };
  const { context } = nativeTransport({ suggestions, searchPage: payload => payload?.["1"]
    ? { "1": [{ "1": advertiser, "2": creativeId, "14": payload["1"] }] } : {} });
  const adapter = createAdvertisingAdapter("google-ads");
  const scopeTarget = { ...target, developerNames: [] };
  const first = await adapter.discover({ target: scopeTarget, limit: 1 }, context);
  assert.equal(first.records.length, 0);
  assert.ok(first.nextCursor);
  assert.equal(first.coverage?.complete, false);
  suggestions["1"].reverse();
  const second = await adapter.discover({ target: scopeTarget, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(second.access.status, "available");
  assert.equal(second.records[0]?.externalId, creativeId);
  assert.ok(second.nextCursor, "Other source-discovered websites still remain");
  const normalized = await adapter.normalize(await adapter.fetch(second.records[0]!, context), context);
  assert.equal(normalized.text, creativeText);
  assert.equal(normalized.metadata.identityVerification, "candidate");
  assert.deepEqual(context.confirmedDomains, []);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
});

test("the ten-query budget continues later ordinary target names rather than truncating them permanently", async () => {
  let queryCount = 0;
  const { context } = nativeTransport({ suggestionsPage: () => ++queryCount <= 10 ? {} : { "1": [{ "1": { "1": "Рекламодатель", "2": advertiser } }] } });
  const scopeTarget = { ...target, developerNames: [], projectAliases: Array.from({ length: 10 }, (_, index) => `Имя ${index + 1}`) };
  const adapter = createAdvertisingAdapter("google-ads");
  const first = await adapter.discover({ target: scopeTarget, limit: 1 }, context);
  assert.equal(first.records.length, 0);
  assert.equal(queryCount, 10);
  assert.ok(first.nextCursor);
  assert.equal(first.coverage?.complete, false);
  const second = await adapter.discover({ target: scopeTarget, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(queryCount, 11);
  assert.equal(second.records[0]?.externalId, creativeId);
  assert.equal(second.nextCursor, undefined);
});

test("ordinary confirmed website stages retain the next domain when an exhausted domain exactly fills the batch", async () => {
  const secondId = "CR654322";
  const { context, calls } = nativeTransport({
    searchPage: payload => ({ "1": [{ "1": advertiser, "2": payload?.["1"] === "second.example" ? secondId : creativeId, "14": payload?.["1"] }] }),
    lookupPage: payload => { const data = lookup(); data["1"]["2"] = String(payload?.["2"]); return data; },
  });
  context.confirmedDomains = ["first.example", "second.example"];
  context.settings = { targetDomains: [...context.confirmedDomains] };
  const adapter = createAdvertisingAdapter("google-ads");
  const first = await adapter.discover({ target, limit: 1 }, context);
  assert.equal(first.records[0]?.externalId, creativeId);
  assert.ok(first.nextCursor);
  const second = await adapter.discover({ target, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(second.records[0]?.externalId, secondId);
  assert.deepEqual(calls.filter(call => call.url.endsWith("SearchCreatives?authuser=0")).map(call => call.payload?.["1"]), ["first.example", "second.example"]);
  assert.ok(second.nextCursor, "Ordinary project/company name stages still follow the verified websites");
});

test("a rederived active advertiser keeps its native token when fresh candidate order puts another account first", async () => {
  const secondAdvertiser = "AR654321";
  const nextId = "CR654322";
  const otherId = "CR654323";
  const suggestions = { "1": [{ "1": { "1": "Первый", "2": advertiser } }, { "1": { "1": "Второй", "2": secondAdvertiser } }] };
  const { context } = nativeTransport({ suggestions, searchPage: payload => {
    const filters = payload?.["3"];
    assert.ok(filters && typeof filters === "object" && "13" in filters);
    const selector = filters["13"];
    assert.ok(selector && typeof selector === "object" && "1" in selector && Array.isArray(selector["1"]));
    const selected: unknown = selector["1"][0];
    return { "1": [{ "1": selected, "2": selected === advertiser ? payload?.["4"] ? nextId : creativeId : otherId }],
      ...(selected === advertiser && !payload?.["4"] ? { "2": "native-source-page-two" } : {}) };
  }, lookupPage: payload => { const data = lookup(); data["1"]["1"] = String(payload?.["1"]); data["1"]["2"] = String(payload?.["2"]); return data; } });
  const adapter = createAdvertisingAdapter("google-ads");
  const scopeTarget = { ...target, developerNames: [] };
  const first = await adapter.discover({ target: scopeTarget, limit: 1 }, context);
  suggestions["1"].reverse();
  const second = await adapter.discover({ target: scopeTarget, limit: 1, cursor: first.nextCursor }, context);
  assert.equal(second.records[0]?.externalId, nextId, "The active source token is not lost to the newly first account");
  assert.ok(second.nextCursor);
  const third = await adapter.discover({ target: scopeTarget, limit: 1, cursor: second.nextCursor }, context);
  assert.equal(third.records[0]?.externalId, otherId);
  assert.equal(third.nextCursor, undefined);
});

test("an empty native creative page with a continuation token does not discard the following real card", async () => {
  const { context } = nativeTransport({ searchPage: payload => payload?.["4"]
    ? { "1": [{ "1": advertiser, "2": creativeId }] } : { "1": [], "2": "native-next-nonempty-page" } });
  const adapter = createAdvertisingAdapter("google-ads");
  const discovery = await adapter.discover({ target: { ...target, developerNames: [] }, limit: 1 }, context);
  assert.equal(discovery.records[0]?.externalId, creativeId);
  assert.equal(discovery.nextCursor, undefined);
});

test("native website suggestions are discovery candidates, not silently confirmed domains or advertisers", async () => {
  const { context, calls } = nativeTransport({ suggestions: { "1": [{ "2": { "1": "example.com" } }] } });
  const adapter = createAdvertisingAdapter("google-ads");
  const discovered = await adapter.discover({ target, limit: 1 }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records.length, 1);
  assert.equal(calls[2]!.payload?.["1"], "example.com");
  assert.deepEqual(context.confirmedDomains, []);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
  assert.equal((await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context)).metadata.identityVerification, "candidate");
});

test("ordinary verified-domain Google discovery still checks real company context when the website and project index are empty", async () => {
  const { context, calls } = nativeTransport();
  const http = context.http!;
  context.confirmedDomains = ["builder.example"];
  context.settings = { targetDomains: ["builder.example"] };
  context.http = { async request(url, options) {
    const result = await http.request(url, options);
    const payload = typeof options?.body === "string" ? JSON.parse(new URLSearchParams(options.body).get("f.req")!) : undefined;
    if (result.document && (new URL(url).pathname.endsWith("SearchCreatives") && payload?.["1"] === "builder.example" ||
      new URL(url).pathname.endsWith("SearchSuggestions") && payload?.["1"] === target.projectName)) {
      result.document = { ...result.document, body: new TextEncoder().encode("{}") };
    }
    return result;
  } };
  const adapter = createAdvertisingAdapter("google-ads");
  const discovered = await adapter.discover({ target, limit: 1 }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records[0]?.externalId, creativeId);
  const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.text, creativeText);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(calls.filter(call => new URL(call.url).pathname.endsWith("SearchSuggestions")).map(call => call.payload?.["1"]), ["Сынақ", "Другая компания"]);
  assert.deepEqual(context.confirmedDomains, ["builder.example"]);
  assert.deepEqual(context.confirmedAdvertiserIds, []);
});

test("a submitted KZ filter cannot replace independent native creative-country evidence", async () => {
  for (const countries of [[], [{ "1": 2840, "5": 20261015 }], [{ "1": 2398 }, { "1": 2398 }]]) {
    const data = lookup();
    data["1"]["17"] = countries as typeof data["1"]["17"];
    const { context } = nativeTransport({ creative: data });
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.records, []);
  }
});

test("source lookup cannot switch advertiser or creative identity", async () => {
  for (const key of ["1", "2"] as const) {
    const data = lookup();
    data["1"][key] = key === "1" ? "AR999999" : "CR999999";
    const { context } = nativeTransport({ creative: data });
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.records, []);
  }
});

test("retained native snapshots are independently checked against their actual lookup body hash", async () => {
  const adapter = createAdvertisingAdapter("google-ads");
  const { context } = nativeTransport();
  const result = await adapter.discover({ target, limit: 1 }, context);
  const record = result.records[0]!;
  const altered = lookup();
  altered["1"]["17"][0]!["5"] = 20261014;
  const document: FetchedDocument = { ...record.document!, body: new TextEncoder().encode(JSON.stringify(altered)) };
  assert.notEqual(sha256(document.body), sha256(record.document!.body));
  const fetched = await adapter.fetch({ ...record, document }, context);
  assert.equal(fetched.access.status, "error");
  await assert.rejects(adapter.normalize({ ...fetched, access: { status: "available", message: "Untrusted status", checkedAt: capturedAt }, document }, context), /hash or provenance/);
});

test("a same-name advertiser does not bind an unrelated creative to the requested project", async () => {
  const data = lookup();
  data["1"]["5"][0]!["3"]["2"] = "<div>В Алматы строится ЖК «Сынақ» на 180 квартир. Реклама другого города.</div>";
  const { context } = nativeTransport({ creative: data });
  const adapter = createAdvertisingAdapter("google-ads");
  const result = await adapter.discover({ target, limit: 1 }, context);
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.notEqual(normalized.identity?.status, "matched");
  assert.equal(normalized.identity?.subject, null);
});

test("unconfigured IDs and domains do not become ordinary advertiser discovery", async () => {
  for (const input of [{ query: advertiser }, { advertiserId: advertiser }, { domain: "example.com" }]) {
    const { context, calls } = nativeTransport();
    const result = await createAdvertisingAdapter("google-ads").discover(input, context);
    assert.equal(result.access.status, "needs_configuration");
    assert.equal(calls.length, 0);
  }
});

test("a successful but empty name index is not a claim that the project has no advertisements", async () => {
  const { context } = nativeTransport({ suggestions: {} });
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records, []);
  assert.equal(result.coverage?.complete, false);
  assert.ok(result.coverage?.limitations.some(value => value.includes("не доказывают отсутствие")));
});

test("observed native empty completion does not admit unknown Google status or error envelopes", async () => {
  // Actual 2026-10-16 ordinary AINALAIYN/company trace: /tmp/saq-google-ainalaiyn-native-trace.json.
  const { context } = nativeTransport({ suggestions: { "2": { "2": true } } });
  const empty = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(empty.access.status, "available");
  assert.deepEqual(empty.records, []);
  assert.equal(empty.coverage?.complete, false);
  for (const suggestions of [{ "2": { "2": false } }, { "2": { "2": true }, "5": 403 }, { "2": "Publisher error", "5": 403 }]) {
    const { context: rejected } = nativeTransport({ suggestions });
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, rejected);
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.records, []);
  }
});

test("Google does not execute HTML returned instead of a native RPC response", async () => {
  const { context } = nativeTransport({ rpcHtml: true });
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(result.access.status, "error");
  assert.deepEqual(result.records, []);
  assert.equal((globalThis as Record<string, unknown>).__unexpectedGoogleScript, undefined);
});

test("Google native HTTP restrictions remain explicit and never invoke browser bootstrap", async () => {
  for (const status of [403, 429] as const) {
    const { context, calls } = nativeTransport({ rootStatus: status });
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(result.access.status, status === 403 ? "forbidden" : "rate_limited");
    assert.equal(result.access.httpStatus, status);
    assert.equal(calls.length, 1);
    assert.deepEqual(result.records, []);
  }
});

test("a native Google login or human-verification redirect is classified without following it", async () => {
  for (const [destination, status] of [["https://www.google.com/sorry/index?opaque=not-logged", "needs_user_action"], ["https://accounts.google.com/ServiceLogin", "needs_authentication"]]) {
    const { context, calls } = nativeTransport({ redirect: destination });
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(result.access.status, status);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(result.access.message, /opaque|not-logged/);
  }
});

test("lookup provenance accepts only the fixed public native origin and path", () => {
  const body = new TextEncoder().encode(JSON.stringify(lookup()));
  for (const url of ["https://evil.example/anji/_/rpc/LookupService/GetCreativeById", "https://adstransparency.google.com/other", "http://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById"]) {
    assert.throws(() => readGoogleCreative({ url, requestedUrl: url, body, contentType: "application/json", fetchedAt: capturedAt, status: 200, headers: {} }));
  }
});

test("native RPC redirects cannot introduce an external, private or insecure target", async () => {
  for (const redirect of ["https://evil.example/collect", "http://127.0.0.1/private", "http://adstransparency.google.com/"]) {
    const { context, calls } = nativeTransport({ redirect });
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(result.access.status, "error");
    assert.equal(calls.length, 1);
    assert.deepEqual(result.records, []);
  }
});

test("bounded source responses cannot multiply into an unbounded persisted acquisition result", async () => {
  const { context } = nativeTransport();
  const http = context.http!;
  context.http = { async request(url, options) {
    const result = await http.request(url, options);
    if (result.document && /Search(?:Suggestions|Creatives)$/.test(new URL(url).pathname)) {
      const data = JSON.parse(new TextDecoder().decode(result.document.body));
      data.padding = "x".repeat(4 * 1024 * 1024 + 1000);
      result.document = { ...result.document, body: new TextEncoder().encode(JSON.stringify(data)) };
    }
    return result;
  } };
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /8 MiB/);
  assert.deepEqual(result.records, []);
});

test("an HTTP capability returning success without a document cannot invent a successful empty index", async () => {
  const { context } = nativeTransport();
  context.http = { async request() { return { access: { status: "available", message: "Missing document", checkedAt: capturedAt } }; } };
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(result.access.status, "error");
  assert.deepEqual(result.records, []);
});

test("Google prefers the scoped native capability over an existing HTTP client and keeps creative media on its original 2 MiB transport", async () => {
  const { context, calls } = nativeTransport();
  const native = context.http!;
  const mediaCalls: { url: string; options: HttpRequestOptions }[] = [];
  const signal = new AbortController().signal;
  let scopes = 0;
  context.signal = signal;
  context.settings = { browser: { ocr: true } };
  context.http = { async request(url, options = {}) {
    mediaCalls.push({ url, options });
    assert.equal(new URL(url).hostname, "tpc.googlesyndication.com", "Root and RPC must never use the media transport");
    return { access: { status: "forbidden", message: "Fixture media denial; OCR must not start", checkedAt: capturedAt } };
  } };
  context.browser = {
    securityPolicy: "public-network-only",
    async withGoogleAdsHttp(input, use) { scopes += 1; assert.equal(input.signal, signal); return use(native); },
    async capture() { throw new Error("Native HTTP must not fall back to source execution"); },
  };
  const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records[0]?.externalId, creativeId);
  assert.equal(scopes, 1);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => new URL(call.url).hostname === "adstransparency.google.com"));
  assert.equal(mediaCalls.length, 1);
  assert.equal(mediaCalls[0]!.url, image);
  assert.equal(mediaCalls[0]!.options.limits?.maxBytes, 2 * 1024 * 1024);
  assert.ok(mediaCalls[0]!.options.signal);
});

test("a native capability refusal or failure ends Google discovery without retrying existing HTTP or browser capture", async () => {
  for (const failure of ["forbidden", "redirect", "session"] as const) {
    const { context, calls } = nativeTransport(failure === "forbidden" ? { rootStatus: 403 } : failure === "redirect" ? { redirect: "https://accounts.google.com/ServiceLogin" } : {});
    const native = context.http!;
    let fallbacks = 0;
    context.http = { async request() { fallbacks += 1; throw new Error("Unexpected general HTTP fallback"); } };
    context.browser = {
      securityPolicy: "public-network-only",
      async withGoogleAdsHttp(_input, use) { if (failure === "session") throw new Error("Fixture native session failure"); return use(native); },
      async capture() { fallbacks += 1; throw new Error("Unexpected source-executing fallback"); },
    };
    const result = await createAdvertisingAdapter("google-ads").discover({ target, limit: 1 }, context);
    assert.equal(result.access.status, failure === "forbidden" ? "forbidden" : failure === "redirect" ? "needs_authentication" : "error");
    assert.deepEqual(result.records, []);
    assert.equal(calls.length, failure === "session" ? 0 : 1);
    assert.equal(fallbacks, 0);
  }
});
