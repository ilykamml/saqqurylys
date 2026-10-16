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

function nativeTransport(options: { suggestions?: unknown; creative?: unknown; rootStatus?: 403 | 429; redirect?: string; rpcHtml?: boolean } = {}) {
  const calls: { url: string; options: HttpRequestOptions; payload?: Record<string, unknown> }[] = [];
  const http: HttpClient = { async request(value, request = {}): Promise<HttpResult> {
    const url = new URL(value);
    const payload = typeof request.body === "string" ? JSON.parse(new URLSearchParams(request.body).get("f.req")!) as Record<string, unknown> : undefined;
    calls.push({ url: value, options: request, payload });
    if (options.redirect) return { access: { status: "available", message: "Source redirect", checkedAt: capturedAt, httpStatus: 302 }, redirect: { url: options.redirect } };
    if (options.rootStatus) return { access: { status: options.rootStatus === 403 ? "forbidden" : "rate_limited", message: `HTTP ${options.rootStatus}`, checkedAt: capturedAt, httpStatus: options.rootStatus } };
    let data: unknown;
    if (url.pathname === "/") data = "<main>Google Ads Transparency</main>";
    else if (url.pathname.endsWith("SearchSuggestions")) data = options.suggestions ?? { "1": [{ "1": { "1": "Рекламодатель", "2": advertiser, "3": "KZ" } }] };
    else if (url.pathname.endsWith("SearchCreatives")) data = { "1": [{ "1": advertiser, "2": creativeId, "12": "Рекламодатель", ...(payload?.["1"] ? { "14": payload["1"] } : {}) }] };
    else if (url.pathname.endsWith("GetCreativeById")) data = options.creative ?? lookup();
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
