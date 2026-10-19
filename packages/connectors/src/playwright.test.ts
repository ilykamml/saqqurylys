import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { Duplex } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { chromium, type Browser } from "playwright";
import { SafeHttpClient } from "./http.js";
import { createPlaywrightBrowserBridge } from "./playwright.js";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { extractAdvertisementImageCandidates } from "./image-candidates.js";
import { mockPublicHttp } from "./test-support/http.js";
import type { ConnectorContext, HttpClient, HttpRequestOptions, HttpResult } from "./types.js";

const metaOrigin = "https://www.facebook.com";
const metaPath = "/ads/library/?country=KZ&q=transport";
const metaUrl = metaOrigin + metaPath;
const emptyPage = "<!doctype html><html><body><button>Kazakhstan</button><p>No ads found</p></body></html>";
const bridgeOptions = { executablePath: process.env.CONNECTOR_BROWSER_EXECUTABLE, minIntervalMs: 250 };
const captureLimits = { purpose: "advertisement" as const, maxBytes: 1024 * 1024, timeoutMs: 15_000 };
const metaVerificationPath = `/__rd_verify_${"a".repeat(50)}?challenge=3`;

// Sanitized complete source document, not a marker-only imitation; the browser runs its original program.
function nativeMetaBootstrap(path = metaVerificationPath): string {
  return `<!DOCTYPE html>
<html>
<head>
<title>Ad Library</title>
</head>
<body>
<script>

(function() {
  if (document.readyState !== 'loading') {
    executeChallenge();
  } else {
    document.addEventListener('DOMContentLoaded', executeChallenge);
  }
  function executeChallenge() {
    fetch('${path}', {
      method: 'POST',
    })
    .finally(() => window.location.reload());
  }
})();

</script>
</body>
</html>
`;
}

test("an ordinary 200 page executes source JavaScript and keeps separately scoped session cookies", async t => {
  const { agent } = mockPublicHttp(t);
  const initial = `<!doctype html><html><body><p>Source session initialization</p><script>
    document.cookie = "script=own; Path=/; Secure; SameSite=Lax";
    fetch("/ordinary-js-session", { method: "POST", body: "source-generated", credentials: "same-origin" })
      .then(response => { if (response.ok) location.reload(); });
    </script></body></html>`;
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(200, initial, { headers: { "content-type": "text/html", "set-cookie": [
    "first=one; Path=/; Secure; HttpOnly",
    "second=two; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/; Secure; SameSite=Lax",
    "pathOnly=private; Path=/restricted; Secure",
  ] } });
  let sourcePost = false;
  agent.get(metaOrigin).intercept({ path: "/ordinary-js-session", method: "POST", body: body => body?.toString() === "source-generated", headers: headers => {
    assert.match(headers.cookie ?? "", /(?:^|; )first=one(?:;|$)/);
    assert.match(headers.cookie ?? "", /(?:^|; )second=two(?:;|$)/);
    assert.match(headers.cookie ?? "", /(?:^|; )script=own(?:;|$)/);
    assert.doesNotMatch(headers.cookie ?? "", /pathOnly=/);
    sourcePost = true;
    return true;
  } }).reply(200, "ordinary response", { headers: { "content-type": "text/plain", "set-cookie": "session=ready; Path=/; Secure; HttpOnly" } });
  agent.get(metaOrigin).intercept({ path: metaPath, headers: headers => /(?:^|; )session=ready(?:;|$)/.test(headers.cookie ?? "") })
    .reply(200, emptyPage, { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(sourcePost, true, "Only the JavaScript supplied by the fixture initiates its session request");
  assert.equal(result.access.status, "available");
  assert.equal(result.access.httpStatus, 200);
  assert.equal(result.finalUrl, metaUrl);
  assert.equal(result.verifiedFilters.country, "KZ");
  assert.equal(result.emptyResultsVerified, true);
  agent.assertNoPendingInterceptors();
});

test("manual main-document redirects preserve browser cookie scope without an unmediated native redirect", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const finalUrl = "https://facebook.com/ads/library/?country=KZ&q=transport";
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(302, "", { headers: { location: finalUrl, "set-cookie": [
    "hostOnly=www; Path=/; Secure; HttpOnly",
    "shared=firstParty; Domain=.facebook.com; Path=/ads/library/; Secure; HttpOnly",
    "wrongPath=private; Domain=.facebook.com; Path=/restricted; Secure",
    "foreign=mustNotEscape; Domain=.attacker.example.org; Path=/; Secure",
  ] } });
  let finalRequested = false;
  agent.get("https://facebook.com").intercept({ path: metaPath, headers: headers => {
    assert.match(headers.cookie ?? "", /(?:^|; )shared=firstParty(?:;|$)/);
    assert.doesNotMatch(headers.cookie ?? "", /hostOnly=|wrongPath=|foreign=/);
    finalRequested = true;
    return true;
  } }).reply(200, emptyPage, { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.access.status, "available");
  assert.equal(result.access.httpStatus, 200);
  assert.equal(result.finalUrl, finalUrl);
  assert.equal(finalRequested, true);
  assert.deepEqual(lookups, ["www.facebook.com", "facebook.com"], "Each independent navigation goes through SafeHttp DNS admission");
  agent.assertNoPendingInterceptors();
});

test("persistent 403 and 429 bodies never become a successful empty advertising collection", async t => {
  for (const [status, access] of [[403, "forbidden"], [429, "rate_limited"]] as const) await t.test(String(status), async sub => {
    const { agent } = mockPublicHttp(sub);
    agent.get(metaOrigin).intercept({ path: metaPath }).reply(status, emptyPage, { headers: { "content-type": "text/html" } });
    const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
    assert.equal(result.access.status, access);
    assert.equal(result.access.httpStatus, status);
    assert.match(result.html, /No ads found/);
    assert.equal(result.emptyResultsVerified, true, "Even a recognizable empty label cannot promote an HTTP restriction");
    agent.assertNoPendingInterceptors();
  });
});

test("a publisher rejection keeps its body but never executes source-supplied verification JavaScript", async t => {
  const { agent } = mockPublicHttp(t);
  const requested: string[] = [];
  const original = SafeHttpClient.prototype.request;
  t.mock.method(SafeHttpClient.prototype, "request", async function (this: SafeHttpClient, url: string, options?: HttpRequestOptions) {
    requested.push(url);
    return original.call(this, url, options);
  });
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(403, `<!doctype html><body><p>Source access rejected</p>
    <script>fetch("/__rd_verify_must_not_execute", {method:"POST"}).finally(() => location.reload());</script>
    </body>`, { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.access.status, "forbidden");
  assert.equal(result.access.httpStatus, 403);
  assert.match(result.html, /__rd_verify_must_not_execute/);
  assert.deepEqual(requested, [metaUrl]);
  assert.deepEqual(result.records, []);
  agent.assertNoPendingInterceptors();
});

test("the complete native Meta bootstrap runs once with original statuses and only its newly issued first-party cookie", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const statuses: number[] = [];
  const original = SafeHttpClient.prototype.request;
  t.mock.method(SafeHttpClient.prototype, "request", async function (this: SafeHttpClient, url: string, options?: HttpRequestOptions) {
    const response = await original.call(this, url, options);
    if (response.access.httpStatus !== undefined) statuses.push(response.access.httpStatus);
    return response;
  });
  agent.get(metaOrigin).intercept({ path: metaPath, headers: headers => !headers.cookie })
    .reply(403, nativeMetaBootstrap(), { headers: { "content-type": "text/html" } });
  agent.get(metaOrigin).intercept({ path: metaVerificationPath, method: "POST", headers: headers => {
    assert.equal(headers.origin, metaOrigin);
    assert.equal(headers.cookie, undefined);
    return true;
  } }).reply(200, "", { headers: { "content-type": "text/plain", "set-cookie": "rd_challenge=source-issued; Path=/; Secure; HttpOnly; SameSite=Lax" } });
  const creativeText = "ЖК Сынақ в Астане. Выберите квартиру и планировку.";
  agent.get(metaOrigin).intercept({ path: metaPath, headers: headers => /(?:^|; )rd_challenge=source-issued(?:;|$)/.test(headers.cookie ?? "") })
    .reply(200, `<!doctype html><body><button>Kazakhstan</button><article><span>Library ID: 424242</span>
      <p>Started running on 1 Oct 2026</p><a href="/987654321">Account in Алматы</a><p>Sponsored</p><p>${creativeText}</p>
    </article></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.deepEqual(statuses, [403, 200, 200], "The initial rejection is never relabelled as HTTP 200");
  assert.equal(result.access.status, "available");
  assert.equal(result.access.httpStatus, 200);
  assert.equal(result.verifiedFilters.country, "KZ");
  assert.equal(result.records?.length, 1);
  assert.equal(result.records![0]!.id, "424242");
  assert.equal(result.records![0]!.creativeText, creativeText);
  assert.deepEqual(lookups, ["www.facebook.com", "www.facebook.com", "www.facebook.com"]);
  agent.assertNoPendingInterceptors();
});

test("a repeated native Meta bootstrap remains a real HTTP refusal and never starts a second cycle", async t => {
  const { agent } = mockPublicHttp(t);
  const requests: { url: string; method: string }[] = [];
  const original = SafeHttpClient.prototype.request;
  t.mock.method(SafeHttpClient.prototype, "request", async function (this: SafeHttpClient, url: string, options?: HttpRequestOptions) {
    requests.push({ url, method: options?.method ?? "GET" });
    return original.call(this, url, options);
  });
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(403, nativeMetaBootstrap(), { headers: { "content-type": "text/html" } });
  agent.get(metaOrigin).intercept({ path: metaVerificationPath, method: "POST" }).reply(200, "", { headers: {
    "content-type": "text/plain", "set-cookie": "rd_challenge=source-issued; Path=/; Secure; HttpOnly",
  } });
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(403,
    nativeMetaBootstrap(`/__rd_verify_${"b".repeat(50)}?challenge=3`), { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.access.status, "forbidden");
  assert.equal(result.access.httpStatus, 403);
  assert.deepEqual(result.records, []);
  assert.deepEqual(requests, [
    { url: metaUrl, method: "GET" },
    { url: metaOrigin + metaVerificationPath, method: "POST" },
    { url: metaUrl, method: "GET" },
  ]);
  agent.assertNoPendingInterceptors();
});

test("the bootstrap exception rejects altered programs, targets, markup, statuses and source paths", async t => {
  const cases: { name: string; body: string; status: number; expected: string; path?: string }[] = [
    { name: "marker with changed program", body: nativeMetaBootstrap().replace("window.location.reload()", "window.location.replace('/other')"), status: 403, expected: "forbidden" },
    { name: "foreign target", body: nativeMetaBootstrap("https://outside.example" + metaVerificationPath), status: 403, expected: "forbidden" },
    { name: "private target", body: nativeMetaBootstrap("http://127.0.0.1" + metaVerificationPath), status: 403, expected: "forbidden" },
    { name: "additional query", body: nativeMetaBootstrap(metaVerificationPath + "&redirect=other"), status: 403, expected: "forbidden" },
    { name: "changed method", body: nativeMetaBootstrap().replace("method: 'POST'", "method: 'GET'"), status: 403, expected: "forbidden" },
    { name: "extra executable code", body: nativeMetaBootstrap().replace("</body>", "<script>fetch('/must-not-run')</script></body>"), status: 403, expected: "forbidden" },
    { name: "oversized document", body: nativeMetaBootstrap().replace("<script>", "<script>" + " ".repeat(1_024)), status: 403, expected: "forbidden" },
    { name: "CAPTCHA", body: nativeMetaBootstrap().replace("</body>", "<p>Verify you are human</p></body>"), status: 403, expected: "needs_user_action" },
    { name: "login", body: nativeMetaBootstrap().replace("</body>", "<p>Log in to continue</p></body>"), status: 403, expected: "needs_authentication" },
    { name: "consent", body: nativeMetaBootstrap().replace("</body>", '<div role="dialog"><p>Choose cookies</p><button>Accept cookies</button></div></body>'), status: 403, expected: "needs_user_action" },
    { name: "HTTP 429", body: nativeMetaBootstrap(), status: 429, expected: "rate_limited" },
    { name: "HTTP 401", body: nativeMetaBootstrap(), status: 401, expected: "needs_authentication" },
    { name: "another Meta path", body: nativeMetaBootstrap(), status: 403, expected: "forbidden", path: "/not-library/?country=KZ" },
  ];
  for (const entry of cases) await t.test(entry.name, async sub => {
    const { agent, lookups } = mockPublicHttp(sub);
    const requested: string[] = [];
    const original = SafeHttpClient.prototype.request;
    sub.mock.method(SafeHttpClient.prototype, "request", async function (this: SafeHttpClient, url: string, options?: HttpRequestOptions) {
      requested.push(url);
      return original.call(this, url, options);
    });
    const path = entry.path ?? metaPath;
    agent.get(metaOrigin).intercept({ path }).reply(entry.status, entry.body, { headers: { "content-type": "text/html" } });
    const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaOrigin + path, ...captureLimits });
    assert.equal(result.access.status, entry.expected);
    assert.equal(result.access.httpStatus, entry.status);
    assert.deepEqual(requested, [metaOrigin + path], "Rejected documents never initiate any verification or private/external request");
    assert.deepEqual(lookups, ["www.facebook.com"]);
    assert.deepEqual(result.records, []);
    agent.assertNoPendingInterceptors();
  });
});

test("Google advertiser discovery activates visible native suggestions and obtains their disclosed account URL", async t => {
  const { agent } = mockPublicHttp(t);
  const origin = "https://adstransparency.google.com";
  agent.get(origin).intercept({ path: "/?region=KZ" }).reply(200, `<!doctype html><body>
    <button>Kazakhstan</button>
    <!-- Native search control observed on 2026-10-17 in /tmp/saq-google-native-dom-initial.html: aria-labelledby, no placeholder. -->
    <span id="advertiser-search-label">Находите просмотренную рекламу по имени рекламодателя или сайту</span>
    <input aria-labelledby="advertiser-search-label" oninput="document.querySelector('[role=listbox]').hidden=false">
    <div role="listbox" hidden>
      <button role="option" onclick="location.href='/advertiser/AR987654?region=KZ'">Компания Сынақ — Казахстан</button>
      <button role="option" onclick="location.href='/advertiser/AR111111?region=KZ'">Другая компания Сынақ</button>
    </div></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  agent.get(origin).intercept({ path: "/advertiser/AR987654?region=KZ" }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
    <section><a href="/advertiser/AR987654">Компания Сынақ</a><a href="/advertiser/AR987654/creative/CR123456?region=KZ">First shown: 2 Oct 2026</a></section>
    </body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: origin + "/?region=KZ", advertiserQuery: "Компания Сынақ", ...captureLimits });
  assert.equal(result.access.status, "available");
  assert.equal(result.finalUrl, origin + "/advertiser/AR987654?region=KZ");
  assert.deepEqual(result.advertiserSearch, { query: "Компания Сынақ", candidateCount: 2, selectedAdvertiserId: "AR987654" });
  assert.equal(result.records?.[0]?.id, "CR123456");
  assert.equal(result.records?.[0]?.advertiserId, "AR987654");
  assert.match(result.html, /data-saq-advertiser-search/);
  agent.assertNoPendingInterceptors();
});

test("default Google creative CDN admission preserves the actual frame copy separately from account metadata", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const origin = "https://adstransparency.google.com";
  const path = "/advertiser/AR987654/creative/CR123456?region=KZ";
  const creativeText = "В Астане строится ЖК Сынақ на 180 квартир.";
  agent.get(origin).intercept({ path }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
    <creative-details><p>Advertiser: Компания из Алматы</p><creative><div class="creative-container" style="width:400px;height:200px">
      <iframe src="https://displayads-formats.googleusercontent.com/public-preview" style="width:400px;height:200px"></iframe>
    </div></creative></creative-details></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  agent.get("https://displayads-formats.googleusercontent.com").intercept({ path: "/public-preview" }).reply(200,
    `<!doctype html><body><p>${creativeText}</p></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: origin + path, ...captureLimits });
  assert.equal(result.access.status, "available");
  assert.equal(result.verifiedFilters.country, "KZ");
  assert.equal(result.records?.[0]?.creativeText, creativeText);
  assert.match(result.records![0]!.provenance.locator, /\/frame-dom$/);
  assert.match(result.records![0]!.text, /Компания из Алматы/);
  assert.doesNotMatch(result.records![0]!.creativeText!, /Алматы|Advertiser/);
  assert.ok(lookups.includes("displayads-formats.googleusercontent.com"));
  agent.assertNoPendingInterceptors();
});

test("a visible Google gate is returned before advertiser-field interaction and retains the committed HTTP status", async t => {
  const { agent } = mockPublicHttp(t);
  agent.get("https://adstransparency.google.com").intercept({ path: "/?region=KZ" })
    .reply(403, "<!doctype html><body><p>Verify that you are human</p></body>", { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({
    url: "https://adstransparency.google.com/?region=KZ", advertiserQuery: "Transport", ...captureLimits,
  });
  assert.equal(result.access.status, "needs_user_action");
  assert.equal(result.access.httpStatus, 403);
  assert.match(result.html, /Verify that you are human/);
  assert.equal(result.advertiserSearch, undefined);
  agent.assertNoPendingInterceptors();
});

test("subresource redirects fail closed with a transport restriction rather than CAPTCHA or empty success", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(200,
    emptyPage.replace("</body>", '<script src="/redirected-script"></script></body>'), { headers: { "content-type": "text/html" } });
  agent.get(metaOrigin).intercept({ path: "/redirected-script" }).reply(302, "", { headers: { location: "https://www.gstatic.com/script.js" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /browser_resource_redirect/);
  assert.equal(result.emptyResultsVerified, true);
  assert.deepEqual(lookups, ["www.facebook.com", "www.facebook.com"], "No browser or SafeHttp request is sent to the redirected resource");
  agent.assertNoPendingInterceptors();
});

test("redirect loops retain their bound and do not become human-verification claims", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(302, "", { headers: { location: metaUrl } }).times(4);
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /redirect_limit/);
  assert.equal(result.access.httpStatus, 302);
  assert.deepEqual(lookups, Array<string>(4).fill("www.facebook.com"));
  agent.assertNoPendingInterceptors();
});

test("an opted-in error body cannot navigate to a private or non-admitted origin", async t => {
  const { agent, lookups } = mockPublicHttp(t, { "private.example.org": "127.0.0.1" });
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(302, "", { headers: { location: "https://private.example.org/page" } });
  const result = await createPlaywrightBrowserBridge({ ...bridgeOptions, resourceHosts: ["private.example.org"] })
    .capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /unsafe_dns/);
  assert.deepEqual(lookups, ["www.facebook.com", "private.example.org"]);
  agent.assertNoPendingInterceptors();
});

test("non-advertising captures retain default SafeHttp rejection and never execute the forbidden body", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  agent.get("https://example.org").intercept({ path: "/official" }).reply(403,
    '<!doctype html><body><script>fetch("/must-not-run")</script></body>', { headers: { "content-type": "text/html", "set-cookie": "private=mustNotImport; Path=/; Secure" } });
  const result = await createPlaywrightBrowserBridge({ ...bridgeOptions, pageHosts: ["example.org"] }).capture({
    url: "https://example.org/official", purpose: "official_document", maxBytes: 1024 * 1024, timeoutMs: 15_000,
  });
  assert.equal(result.access.status, "forbidden");
  assert.equal(result.access.httpStatus, 403);
  assert.equal(result.html, "");
  assert.deepEqual(lookups, ["example.org"]);
  agent.assertNoPendingInterceptors();
});

test("ordinary Google search keeps a real acquired result page available", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const url = "https://www.google.com/search?q=ordinary-project&hl=ru";
  agent.get("https://www.google.com").intercept({ path: "/search?q=ordinary-project&hl=ru" }).reply(200,
    '<!doctype html><body><main id="search"><div id="rso"><a href="https://example.org/project"><h3>Ordinary project in Astana</h3></a></div></main></body>',
    { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge({ ...bridgeOptions, googleSearch: true }).capture({
    url, purpose: "official_document", maxBytes: 1024 * 1024, timeoutMs: 15_000,
  });
  assert.equal(result.access.status, "available");
  assert.equal(result.access.httpStatus, 200);
  assert.equal(result.finalUrl, url);
  assert.match(result.html, /Ordinary project in Astana/);
  assert.deepEqual(lookups, ["www.google.com"]);
  agent.assertNoPendingInterceptors();
});

test("ordinary Google search retains a later failed main navigation instead of its earlier HTTP 200 bootstrap", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  agent.get("https://www.google.com").intercept({ path: "/search?q=ordinary-project&hl=ru" }).reply(200,
    '<!doctype html><body><p>Source initialization</p><script>addEventListener("load", () => location.replace("/search?q=ordinary-project&hl=ru&sei=source-state"), { once: true })</script></body>',
    { headers: { "content-type": "text/html" } });
  agent.get("https://www.google.com").intercept({ path: "/search?q=ordinary-project&hl=ru&sei=source-state" }).reply(429,
    '<!doctype html><body><p>Source rate limit</p><script>fetch("/must-not-run")</script></body>',
    { headers: { "content-type": "text/html", "retry-after": "120" } });
  const result = await createPlaywrightBrowserBridge({ ...bridgeOptions, googleSearch: true }).capture({
    url: "https://www.google.com/search?q=ordinary-project&hl=ru", purpose: "official_document", maxBytes: 1024 * 1024, timeoutMs: 15_000,
  });
  assert.equal(result.access.status, "rate_limited");
  assert.equal(result.access.httpStatus, 429);
  assert.equal(result.access.retryAfterSeconds, 120);
  assert.notEqual(result.emptyResultsVerified, true);
  assert.deepEqual(lookups, ["www.google.com", "www.google.com"], "The source rejection is terminal; automatic browser retries and the rejected document's script cannot request more source content");
  agent.assertNoPendingInterceptors();
});

test("ordinary Google search never accepts an internal document after a source HTTP 200", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  agent.get("https://www.google.com").intercept({ path: "/search?q=ordinary-project&hl=ru" }).reply(200,
    '<!doctype html><body><p>Source initialization</p><script>addEventListener("load", () => location.replace("about:blank"), { once: true })</script></body>',
    { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge({ ...bridgeOptions, googleSearch: true }).capture({
    url: "https://www.google.com/search?q=ordinary-project&hl=ru", purpose: "official_document", maxBytes: 1024 * 1024, timeoutMs: 15_000,
  });
  assert.equal(result.access.status, "error");
  assert.match(result.access.message, /google_navigation/);
  assert.notEqual(result.emptyResultsVerified, true);
  assert.deepEqual(lookups, ["www.google.com"]);
  agent.assertNoPendingInterceptors();
});

test("canceling a capture settles its in-flight mediated request before returning", async t => {
  const { agent } = mockPublicHttp(t);
  const controller = new AbortController();
  let resourceSignal: AbortSignal | undefined;
  let resourceSettled = false;
  const original = SafeHttpClient.prototype.request;
  t.mock.method(SafeHttpClient.prototype, "request", async function (this: SafeHttpClient, value: string, options?: HttpRequestOptions): Promise<HttpResult> {
    if (value !== `${metaOrigin}/held-resource`) return original.call(this, value, options);
    const signal = options?.signal;
    assert.ok(signal);
    resourceSignal = signal;
    const canceled = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    controller.abort(new Error("Explicit capture cancellation"));
    await canceled;
    resourceSettled = true;
    return { access: { status: "unavailable", message: "Canceled test resource", checkedAt: new Date().toISOString() } };
  });
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(200,
    emptyPage.replace("</body>", '<script>fetch("/held-resource").catch(() => {})</script></body>'), { headers: { "content-type": "text/html" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits, signal: controller.signal });
  assert.equal(result.access.status, "unavailable");
  assert.equal(resourceSignal?.aborted, true);
  assert.equal(resourceSettled, true);
  agent.assertNoPendingInterceptors();
});

// Native component observed in the anonymous KZ Asyl Tau listing at 2026-10-16T20:33:49.571Z.
// Saved source: /tmp/saq-meta-native-bootstrap-capture.json, facebook.com/ads/library ad 1549679196454906.
// Dialog placement and the other IDs below are controlled fixtures, not another observed live ad.
test("Meta details use the disclosed creative inside its own dialog, not retained cards or earlier dialogs", async t => {
  const { agent } = mockPublicHttp(t);
  const path = "/ads/library/?id=424242&country=KZ&view_all_page_id=666666";
  const destination = "https://developer.example/project?source=ad";
  agent.get(metaOrigin).intercept({ path }).reply(200, `<!doctype html><body>
    <button>Kazakhstan</button>
    <nav><a href="https://outside.example/navigation">Navigation noise</a></nav>
    <div role="dialog" hidden><span>ID Библиотеки: 424242</span><p>Показ начат 1 янв 2025 г.</p><a href="/111111">Hidden advertiser</a></div>
    <div role="dialog"><p>Ad blocking can affect advertising tools.</p></div>
    <article><span>Library ID: 424242</span><p>Started running on 1 Oct 2026</p><a href="/222222">Retained advertiser</a><p>Retained listing content</p></article>
    <article><span>ID Библиотеки: 707070</span><p>Показ начат 3 окт 2026 г.</p><a href="/333333">Other advertiser</a><p>Other creative content</p></article>
    <div role="dialog"><section>
      <span>ID Библиотеки: <strong>424242</strong></span>
      <p>Показ начат 16 сен 2026 г.</p>
      <p>Последний показ: 15 окт 2026 г.</p>
      <a href="/987654321/">Disclosed advertiser</a>
      <div data-testid="ad-library-dynamic-content-container">
      <p>Sponsored</p>
      <p>Visible creative text about a residential project.</p>
      <img width="600" height="400" src="https://cdn.example.com/selected-creative.jpg">
      <a href="https://l.facebook.com/l.php?u=${encodeURIComponent(destination)}">Learn More</a>
      </div>
      <a href="/444444" hidden>Hidden page</a>
      <footer><a href="/555555">Footer noise</a><a href="https://outside.example/footer">Footer destination</a></footer>
    </section></div>
  </body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaOrigin + path, ...captureLimits });
  assert.equal(result.access.status, "available");
  assert.equal(result.verifiedFilters.country, "KZ");
  assert.equal(result.records?.length, 1);
  const record = result.records![0]!;
  assert.equal(record.id, "424242");
  assert.equal(new URL(record.url).searchParams.get("id"), "424242");
  assert.equal(record.advertiserId, "987654321");
  assert.equal(record.advertiserName, "Disclosed advertiser");
  assert.deepEqual(record.destinationUrls, [destination]);
  assert.equal(record.firstShownAt, "16 сен 2026 г.");
  assert.equal(record.lastShownAt, "15 окт 2026 г.");
  assert.match(record.text, /Visible creative text about a residential project\./);
  assert.equal(record.creativeText, "Visible creative text about a residential project.");
  assert.deepEqual(extractAdvertisementImageCandidates(result.html, result.finalUrl, record).map((image) => image.url), ["https://cdn.example.com/selected-creative.jpg"]);
  assert.doesNotMatch(record.text, /Retained|Other creative|Hidden|Navigation noise|Footer noise|Footer destination|Ad blocking/);
  assert.equal(record.provenance.quote, record.text);
  assert.equal(record.provenance.sourceUrl, metaOrigin + path);
  agent.assertNoPendingInterceptors();
});

test("Meta platform labels tolerate layout whitespace without absorbing their CTA or trimming advertiser prose", async t => {
  const path = "/ads/library/?id=424242&country=KZ";
  const creativeText = "ЖК Сынақ в Астане. Learn More — дословная фраза рекламодателя.";
  for (const [locale, sponsored, cta] of [
    ["English", "Sponsored", "Learn More"],
    ["Russian", "Реклама", "Подробнее"],
    ["Kazakh", "Демеушілік", "Толығырақ"],
  ] as const) await t.test(locale, async sub => {
    const { agent } = mockPublicHttp(sub);
    agent.get(metaOrigin).intercept({ path }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
      <article><span>ID Библиотеки: 424242</span><p>Показ начат 16 сен 2026 г.</p><a href="/987654321">Account in Алматы</a>
        <p>&nbsp; ${sponsored} </p><p>${creativeText}</p>
        <a href="https://developer.example/project">&nbsp; ${cta} </a>
      </article></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaOrigin + path, ...captureLimits });
    assert.equal(result.access.status, "available");
    assert.equal(result.records?.length, 1);
    assert.equal(result.records![0]!.creativeText, creativeText);
    assert.ok(result.records![0]!.text.includes(cta), "The acquired native card retains the platform label as provenance");
    assert.deepEqual(result.records![0]!.destinationUrls, ["https://developer.example/project"]);
    agent.assertNoPendingInterceptors();
  });
});

test("a Meta detail URL never substitutes for a matching visible source ID", async t => {
  const path = "/ads/library/?id=424242&country=KZ";
  for (const [name, content] of [
    ["missing disclosed ID", '<article><p>First shown: 16 Sep 2026</p><a href="/987654321">Advertiser</a><p>Creative-looking text without source identity.</p></article>'],
    ["missing disclosed ID with localized date", '<article><p>Показ начат 16 сен 2026 г.</p><a href="/987654321">Advertiser</a><p>Creative-looking text without source identity.</p></article>'],
    ["different source ID", '<article><span>ID Библиотеки: 707070</span><p>Показ начат 16 сен 2026 г.</p><a href="/987654321">Advertiser</a><p>A different creative.</p></article>'],
    ["requested ID hidden", '<article hidden><span>ID Библиотеки: 424242</span><p>Показ начат 16 сен 2026 г.</p><a href="/987654321">Hidden advertiser</a></article><p>First shown: not disclosed for the visible page.</p>'],
  ]) {
    await t.test(name!, async t => {
      const { agent } = mockPublicHttp(t);
      agent.get(metaOrigin).intercept({ path }).reply(200, `<!doctype html><body><button>Kazakhstan</button>${content}</body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
      const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaOrigin + path, ...captureLimits });
      assert.deepEqual(result.records, []);
      assert.equal(result.emptyResultsVerified, false);
      agent.assertNoPendingInterceptors();
    });
  }
});

test("competing visible Meta detail dialogs do not arbitrarily choose an advertiser or creative", async t => {
  const { agent } = mockPublicHttp(t);
  const path = "/ads/library/?id=424242&country=KZ";
  agent.get(metaOrigin).intercept({ path }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
    <div role="dialog"><span>ID Библиотеки: 424242</span><p>Показ начат 16 сен 2026 г.</p><a href="/111111">One advertiser</a><p>One creative</p></div>
    <div role="dialog"><span>ID Библиотеки: 424242</span><p>Показ начат 4 окт 2026 г.</p><a href="/222222">Another advertiser</a><p>Another creative</p></div>
  </body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaOrigin + path, ...captureLimits });
  assert.deepEqual(result.records, []);
  assert.equal(result.emptyResultsVerified, false);
  agent.assertNoPendingInterceptors();
});

test("missing or conflicting Meta Page IDs remain unknown instead of promoting a slug or unrelated URL parameter", async t => {
  const path = "/ads/library/?id=424242&country=KZ";
  for (const [name, links] of [
    ["vanity slug only", '<a href="/disclosed-advertiser">Advertiser name</a><a href="https://developer.example/project?id=987654321&view_all_page_id=987654321">Project destination</a>'],
    ["conflicting disclosed pages", '<a href="/111111">One page</a><a href="/222222">Another page</a>'],
  ]) {
    await t.test(name!, async t => {
      const { agent } = mockPublicHttp(t);
      agent.get(metaOrigin).intercept({ path }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
        <article><span>ID Библиотеки: 424242</span><p>Показ начат 16 сен 2026 г.</p>${links}<p>The source creative remains readable.</p></article>
      </body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
      const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaOrigin + path, ...captureLimits });
      assert.equal(result.records?.length, 1);
      assert.equal(result.records![0]!.advertiserId, "");
      assert.equal(result.records![0]!.lastShownAt, undefined);
      assert.match(result.records![0]!.text, /source creative remains readable/);
      agent.assertNoPendingInterceptors();
    });
  }
});

test("Meta search cards retain separate source-disclosed identities and localized shown dates", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
    <article><div>ID Библиотеки: <span>424242</span></div><p>Показ начат 16 сен 2026 г.</p><a href="/111111">First advertiser</a><p>First project creative.</p></article>
    <article><span>ID Библиотеки: 707070</span><p>Показ начат 4 окт 2026 г.</p><a href="/222222">Second advertiser</a><p>Second project creative.</p></article>
  </body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.equal(result.records?.length, 2);
  assert.deepEqual(result.records!.map(record => [record.id, record.advertiserId, record.firstShownAt]), [
    ["424242", "111111", "16 сен 2026 г."],
    ["707070", "222222", "4 окт 2026 г."],
  ]);
  assert.doesNotMatch(result.records![0]!.text, /Second project/);
  assert.doesNotMatch(result.records![1]!.text, /First project/);
  assert.deepEqual(lookups, ["www.facebook.com"]);
  agent.assertNoPendingInterceptors();
});

test("a Meta listing cannot revive ambiguous card metadata through its detail hyperlinks", async t => {
  const { agent } = mockPublicHttp(t);
  agent.get(metaOrigin).intercept({ path: metaPath }).reply(200, `<!doctype html><body><button>Kazakhstan</button>
    <article><span>ID Библиотеки: 424242</span><p>Показ начат 16 сен 2026 г.</p><a href="/111111">One advertiser</a><p>One creative</p><a href="/ads/library/?id=424242&amp;country=KZ">View ad</a></article>
    <article><span>ID Библиотеки: 424242</span><p>Показ начат 4 окт 2026 г.</p><a href="/222222">Another advertiser</a><p>Another creative</p><a href="/ads/library/?id=424242&amp;country=KZ">View ad</a></article>
  </body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
  assert.deepEqual(result.records, []);
  assert.equal(result.emptyResultsVerified, false);
  agent.assertNoPendingInterceptors();
});

test("localized and non-ad empty-state markers finish a capture without waiting for the browser deadline", async t => {
  for (const label of ["Рекламодатели не найдены", "Ничего не найдено", "No results found"]) await t.test(label, async sub => {
    const { agent } = mockPublicHttp(sub);
    agent.get(metaOrigin).intercept({ path: metaPath }).reply(200,
      `<!doctype html><body><button>Kazakhstan</button><p>${label}</p></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({ url: metaUrl, ...captureLimits });
    assert.equal(result.access.status, "available");
    assert.equal(result.verifiedFilters.country, "KZ");
    assert.deepEqual(result.records, []);
    assert.equal(result.emptyResultsVerified, true);
    agent.assertNoPendingInterceptors();
  });
});

interface NativeGoogleReply {
  status?: number; body?: string | Buffer; contentType?: string; headers?: Record<string, string>;
  peer?: string | null; peerPort?: number; hang?: boolean; additionalTarget?: boolean; onRead?: () => void;
  connectError?: boolean; connectHang?: boolean; proxyTarget?: string;
  restart?: boolean; requestBody?: string;
  networkError?: string;
  resourceType?: string; frameId?: string;
}
let nativeTestClock = Date.now();

/** Fake Chromium and TCP boundaries; real CONNECT admission, peer checks, streamed reader and consumer run unchanged. */
function nativeGoogleFixture(t: TestContext, reply: (url: URL) => NativeGoogleReply = () => ({}),
  answers: (call: number) => { address: string; family: number }[] = () => [{ address: "8.8.8.8", family: 4 }], clockStep = 5000) {
  const launches: (Parameters<typeof chromium.launch>[0])[] = [];
  const continued: { url: string; headers: { name: string; value: string }[]; at: number }[] = [];
  const fulfilled: { url: string; headers: { name: string; value: string }[]; body: string }[] = [];
  const closedTargets: string[] = [];
  const failedRequests: string[] = [];
  const proxyServers: http.Server[] = [], proxySockets: Duplex[] = [], sourceSockets: Duplex[] = [];
  const proxyBinds: { host: string; port: number }[] = [], sourceTargets: net.NetConnectOpts[] = [];
  const tunnelEvents: { kind: "connect" | "to-browser" | "to-source"; data?: Buffer }[] = [];
  let activeReply: NativeGoogleReply = {};
  let dnsCalls = 0, streamReads = 0, streamCloses = 0, browserCloses = 0, proxyCloses = 0;
  const streamReadSizes: number[] = [], delays: number[] = [];
  const lookup = t.mock.method(dns, "lookup", async () => answers(++dnsCalls));
  const forbidUndici = t.mock.method(SafeHttpClient.prototype, "request", async () => { throw new Error("Native Google must not fall back to an unconfigured Node request"); });
  const clock = t.mock.method(Date, "now", () => nativeTestClock += clockStep);
  const timer = t.mock.method(timers, "setTimeout", async (ms: number = 1, value?: unknown, options: { signal?: AbortSignal } = {}) => {
    options.signal?.throwIfAborted(); delays.push(ms); nativeTestClock += ms; return value;
  });
  const server = t.mock.method(http, "createServer", (_options: http.ServerOptions) => {
    const port = 43117 + proxyServers.length;
    const value = Object.assign(new EventEmitter(), {
      listen(options: { host: string; port: number }, ready: () => void) { proxyBinds.push(options); queueMicrotask(ready); return value; },
      address() { return { address: "127.0.0.1", family: "IPv4", port }; },
      close(done: () => void) { proxyCloses += 1; queueMicrotask(done); return value; },
    }) as unknown as http.Server;
    proxyServers.push(value);
    return value;
  });
  const sourceConnect = t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
    sourceTargets.push(options);
    const response = activeReply;
    const socket = Object.assign(new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) { tunnelEvents.push({ kind: "to-source", data: Buffer.from(chunk) }); done(); },
    }), { remoteAddress: response.peer === null ? undefined : response.peer ?? "8.8.8.8", remotePort: response.peerPort ?? 443 });
    sourceSockets.push(socket);
    if (!response.connectHang) queueMicrotask(() => {
      if (response.connectError) socket.destroy(new Error("Fixture upstream TCP rejected"));
      else { tunnelEvents.push({ kind: "connect" }); socket.emit("connect"); }
    });
    return socket as unknown as net.Socket;
  });
  syncBuiltinESMExports();
  const launch = t.mock.method(chromium, "launch", async (options: Parameters<typeof chromium.launch>[0]) => {
    launches.push(options);
    const proxy = proxyServers.find(server => {
      const address = server.address();
      return address && typeof address !== "string" && options?.proxy?.server === `http://127.0.0.1:${address.port}`;
    });
    assert.ok(proxy, "Each browser uses its own launch-configured scoped proxy, including concurrent scopes");
    const resolverRules = options?.args?.find(arg => arg.startsWith("--host-resolver-rules="))?.slice("--host-resolver-rules=".length).split(",").map(rule => rule.trim()) ?? [];
    const proxyCanResolve = !resolverRules.includes("MAP * ~NOTFOUND") || resolverRules.includes("EXCLUDE 127.0.0.1");
    const frame = `native-frame-${launches.length}`, target = `native-page-${launches.length}`, tab = `native-tab-${launches.length}`, contextId = `native-context-${launches.length}`;
    let closed = false, sequence = 0;
    const states = new Map<string, { id: string; url: string; method: string; body?: string; headers: Record<string, string>;
      reply: NativeGoogleReply; bytes: Buffer; offset: number; failedResponse: boolean; command: ReturnType<typeof Promise.withResolvers<null>> }>();
    const event = (state: NonNullable<ReturnType<typeof states.get>>) => ({ requestId: state.id, networkId: state.id, frameId: state.reply.frameId ?? frame,
      resourceType: state.method === "GET" ? "Document" : state.reply.resourceType ?? "XHR", request: { url: state.url, method: state.method, headers: state.headers,
        ...(state.body !== undefined ? { postData: state.reply.requestBody ?? state.body, hasPostData: true } : {}) } });
    const session = () => Object.assign(new EventEmitter(), { async send(method: string, input: Record<string, unknown> = {}): Promise<any> {
      if (method === "Target.getTargetInfo") return { targetInfo: { targetId: target, type: "page", browserContextId: contextId } };
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: target, type: "page", browserContextId: contextId },
        { targetId: tab, type: "tab", browserContextId: contextId }] };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: frame } } };
      if (method === "Target.closeTarget") { closedTargets.push(String(input.targetId)); return { success: true }; }
      if (method === "IO.close") { streamCloses += 1; return {}; }
      if (closed) throw new Error("Fixture Chromium context is closed");
      if (method === "Fetch.continueRequest") {
        const state = states.get(String(input.requestId))!;
        if (state.failedResponse) {
          // The renderer sees only a generic fetch error; the original CDP failure is authoritative.
          state.command.reject(new Error("TypeError: Failed to fetch"));
          queueMicrotask(() => pageSession.emit("Network.loadingFailed", { requestId: state.id,
            errorText: state.reply.networkError ?? "net::ERR_PROXY_CONNECTION_FAILED", canceled: false }));
          return {};
        }
        continued.push({ url: state.url, headers: input.headers as { name: string; value: string }[], at: Date.now() });
        if (state.reply.networkError || !proxyCanResolve) {
          state.failedResponse = true;
          queueMicrotask(() => pageSession.emit("Fetch.requestPaused", { ...event(state), responseErrorReason: "Failed" }));
          return {};
        }
        const ready = Promise.withResolvers<void>();
        const client = new Duplex({
          read() {},
          write(chunk: Buffer, _encoding, done) {
            tunnelEvents.push({ kind: "to-browser", data: Buffer.from(chunk) });
            if (chunk.toString().startsWith("HTTP/1.1 200")) ready.resolve();
            done();
          },
        });
        proxySockets.push(client);
        client.once("close", () => state.command.reject(new Error("Fixture native tunnel closed")));
        activeReply = state.reply;
        proxy.emit("connection", client);
        proxy.emit("connect", { url: state.reply.proxyTarget ?? "adstransparency.google.com:443" }, client, Buffer.from("fixture-native-TLS-prefix"));
        if (state.reply.additionalTarget) browserSession.emit("Target.attachedToTarget", { targetInfo: { targetId: "unapproved-worker", type: "service_worker" } });
        void ready.promise.then(() => {
          if (closed || state.reply.hang) return;
          if (state.reply.restart) {
            const restarted = event(state);
            pageSession.emit("Fetch.requestPaused", { ...restarted, requestId: `${state.id}-restart`,
              request: { ...restarted.request, headers: { ...state.headers, "sec-ch-ua-arch": "x86" } } });
            return;
          }
          pageSession.emit("Fetch.requestPaused", { ...event(state), responseStatusCode: state.reply.status ?? 200,
            responseHeaders: Object.entries({ "content-type": state.reply.contentType ?? (state.method === "GET" ? "text/html" : "application/json"), ...state.reply.headers })
              .map(([name, value]) => ({ name, value })) });
        });
      } else if (method === "Fetch.takeResponseBodyAsStream") return { stream: input.requestId };
      else if (method === "IO.read") {
        streamReads += 1;
        const state = states.get(String(input.handle))!;
        streamReadSizes.push(Number(input.size));
        state.reply.onRead?.();
        const chunk = state.bytes.subarray(state.offset, state.offset + Number(input.size));
        state.offset += chunk.length;
        return { data: chunk.toString("base64"), base64Encoded: true, eof: state.offset === state.bytes.length };
      } else if (method === "Fetch.fulfillRequest") {
        const state = states.get(String(input.requestId))!;
        fulfilled.push({ url: state.url, headers: input.responseHeaders as { name: string; value: string }[], body: String(input.body) });
        state.command.resolve(null);
        queueMicrotask(() => pageSession.emit("Network.responseReceived", { requestId: state.id,
          response: { remoteIPAddress: "", remotePort: 0, connectionId: 0 } }));
      } else if (method === "Fetch.failRequest") {
        failedRequests.push(String(input.requestId));
        states.get(String(input.requestId))?.command.reject(new Error("net::ERR_BLOCKED_BY_CLIENT"));
      }
      return {};
    } });
    const pageSession = session(), browserSession = session();
    const request = (url: string, method: string, body?: string, headers: Record<string, string> = {}) => {
      const response = reply(new URL(url));
      const state = { id: `${target}-${++sequence}`, url, method, body, headers: { "User-Agent": "Genuine fixture Chromium", ...headers },
        reply: response, bytes: Buffer.from(response.body ?? (method === "GET" ? "<main>Public Google root</main>" : "{}")), offset: 0, failedResponse: false, command: Promise.withResolvers<null>() };
      states.set(state.id, state);
      queueMicrotask(() => pageSession.emit("Fetch.requestPaused", event(state)));
      return state.command.promise;
    };
    const page = { goto: (url: string) => request(url, "GET"), evaluate: (_fn: unknown, input: { url: string; body: string; headers: Record<string, string> }) =>
      request(input.url, "POST", input.body, input.headers).then(() => {}) };
    const context = Object.assign(new EventEmitter(), { async newPage() { return page; }, async newCDPSession() { return pageSession; },
      async routeWebSocket() {}, async cookies() { return []; }, async close() { closed = true; for (const state of states.values()) state.command.reject(new Error("Fixture context closed")); } });
    return { async newContext() { return context; }, async newBrowserCDPSession() { return browserSession; },
      async close() { browserCloses += 1; await context.close(); } } as unknown as Browser;
  });
  t.after(() => {
    launch.mock.restore(); sourceConnect.mock.restore(); server.mock.restore(); clock.mock.restore(); timer.mock.restore();
    forbidUndici.mock.restore(); lookup.mock.restore(); syncBuiltinESMExports();
  });
  return { launches, continued, fulfilled, failedRequests, closedTargets, streamReadSizes, delays, proxyServers, proxySockets, sourceSockets, proxyBinds, sourceTargets, tunnelEvents,
    get dnsCalls() { return dnsCalls; }, get streamReads() { return streamReads; }, get streamCloses() { return streamCloses; },
    get browserCloses() { return browserCloses; }, get proxyCloses() { return proxyCloses; } };
}

const nativeRoot = "https://adstransparency.google.com/?region=KZ";
const nativeRpc = "https://adstransparency.google.com/anji/_/rpc/SearchService/SearchSuggestions?authuser=0";
const nativePost = { method: "POST" as const, body: "f.req=%7B%221%22%3A%22ordinary-name%22%7D", headers: { "content-type": "application/x-www-form-urlencoded" } };
const nativeBridge = () => createPlaywrightBrowserBridge({ ...bridgeOptions, googleAdsNativeHttp: true });

test("scoped native Google verifies TCP before CONNECT or TLS and preserves bytes despite the synthetic empty CDP peer", async t => {
  const original = "<main>Public shell</main><script>fetch('/must-not-execute')</script>";
  const fixture = nativeGoogleFixture(t, url => ({ body: url.pathname === "/" ? original : '{"1":[]}',
    headers: { "set-cookie": "NID=source-owned; Path=/; Secure", "content-encoding": "identity" } }));
  await nativeBridge().withGoogleAdsHttp!({}, async http => {
    const root = await http.request(nativeRoot);
    assert.equal(root.access.status, "available");
    assert.equal(Buffer.from(root.document!.body).toString(), original);
    assert.equal(root.document!.headers["set-cookie"], undefined);
    assert.equal(root.document!.setCookieHeaders, undefined, "Cookies stay in the fresh native context, not a client-importable jar");
    assert.equal((await http.request(nativeRpc, nativePost)).document?.contentType, "application/json");
  });
  assert.equal(fixture.continued.length, 2);
  assert.equal(fixture.fulfilled.length, 2);
  assert.match(fixture.fulfilled[0]!.headers.find(header => header.name.toLowerCase() === "content-security-policy")!.value, /script-src 'none'/);
  assert.ok(fixture.fulfilled.every(response => response.body === ""), "Source programs and markup never enter Chromium's renderer");
  assert.ok(fixture.streamReadSizes.every(size => size > 0 && size <= 64 * 1024));
  const launch = fixture.launches[0] as { args: string[]; proxy: { server: string } };
  assert.ok(launch.args.includes("--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1"));
  assert.match(launch.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!launch.args.includes("--no-proxy-server"));
  assert.deepEqual(fixture.proxyBinds, [{ host: "127.0.0.1", port: 0 }]);
  assert.deepEqual(fixture.sourceTargets, Array.from({ length: 2 }, () => ({ host: "8.8.8.8", port: 443, family: 4 })));
  assert.deepEqual(fixture.tunnelEvents.map(event => event.kind), ["connect", "to-browser", "to-source", "connect", "to-browser", "to-source"]);
  assert.ok(fixture.tunnelEvents.filter(event => event.kind === "to-browser").every(event => event.data!.toString() === "HTTP/1.1 200 Connection Established\r\n\r\n"));
  assert.ok(fixture.tunnelEvents.filter(event => event.kind === "to-source").every(event => event.data!.toString() === "fixture-native-TLS-prefix"));
  assert.ok(fixture.continued.every(request => request.headers.some(header => header.name.toLowerCase() === "accept-encoding" && header.value === "identity")));
  assert.ok(fixture.continued.every(request => request.headers.some(header => header.name === "User-Agent" && header.value === "Genuine fixture Chromium")));
  assert.ok(fixture.browserCloses > 0);
  assert.equal(fixture.proxyCloses, 1);
  assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
});

test("native Google retains the original pre-CONNECT network error instead of inspector or renderer failures", async t => {
  for (const root of [true, false]) await t.test(root ? "root proxy resolution" : "later RPC proxy resolution", async sub => {
    const errorText = "net::ERR_PROXY_CONNECTION_FAILED";
    const fixture = nativeGoogleFixture(sub, url => !root && url.pathname === "/" ? {} : { networkError: errorText });
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      if (!root) assert.equal((await http.request(nativeRoot)).access.status, "available");
      const failed = await http.request(root ? nativeRoot : nativeRpc, root ? {} : nativePost);
      assert.equal(failed.access.status, "error");
      assert.equal(failed.document, undefined);
      assert.ok(failed.access.message.includes(errorText));
      assert.doesNotMatch(failed.access.message, /ERR_BLOCKED_BY_CLIENT|TypeError: Failed to fetch/);
      assert.deepEqual((await http.request(nativeRpc, nativePost)).access, failed.access);
    });
    assert.equal(fixture.continued.length, root ? 1 : 2, "Resuming a failed response is not another source request");
    assert.equal(fixture.sourceTargets.length, root ? 0 : 1);
    assert.equal(fixture.proxySockets.length, root ? 0 : 1);
    assert.equal(fixture.failedRequests.length, 0, "The original network error is not replaced with an inspector denial");
    assert.equal(fixture.fulfilled.length, root ? 0 : 1);
    assert.equal(fixture.proxyCloses, 1);
    assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
  });
});

test("native Google denies a browser-internal root restart and changed RPC bytes instead of weakening the exact request guard", async t => {
  for (const restart of [true, false]) await t.test(restart ? "same-network client-hint restart" : "changed RPC body", async sub => {
    const fixture = nativeGoogleFixture(sub, url => restart ? { restart: true } : url.pathname === "/" ? {} : { requestBody: "source-changed-body" });
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      if (!restart) assert.equal((await http.request(nativeRoot)).access.status, "available");
      const failed = await http.request(restart ? nativeRoot : nativeRpc, restart ? {} : nativePost);
      assert.equal(failed.access.status, "error");
      assert.equal(failed.document, undefined);
      assert.deepEqual((await http.request(nativeRpc, nativePost)).access, failed.access);
    });
    assert.equal(fixture.continued.length, 1);
    assert.equal(fixture.fulfilled.length, restart ? 0 : 1);
  });
});

test("native Google admits only same-main-frame XHR and Fetch RPC aliases", async t => {
  for (const [resourceType, foreignFrame] of [["XHR", false], ["Fetch", false], ["Script", false], ["XHR", true]] as const) {
    await t.test(`${resourceType}${foreignFrame ? " foreign frame" : " main frame"}`, async sub => {
      const accepted = !foreignFrame && (resourceType === "XHR" || resourceType === "Fetch");
      const fixture = nativeGoogleFixture(sub, url => url.pathname === "/" ? {} : { resourceType, ...(foreignFrame ? { frameId: "foreign-frame" } : {}) });
      await nativeBridge().withGoogleAdsHttp!({}, async http => {
        assert.equal((await http.request(nativeRoot)).access.status, "available");
        const result = await http.request(nativeRpc, nativePost);
        assert.equal(result.access.status, accepted ? "available" : "error");
        if (accepted) assert.equal(result.document?.contentType, "application/json");
        else assert.equal(result.document, undefined);
      });
      assert.equal(fixture.continued.length, accepted ? 2 : 1);
      assert.equal(fixture.sourceTargets.length, accepted ? 2 : 1);
      assert.equal(fixture.fulfilled.length, accepted ? 2 : 1);
      assert.equal(fixture.failedRequests.length, accepted ? 0 : 1);
    });
  }
});

test("native Google capability is explicit and startup consumes no root request before the callback", async t => {
  const fixture = nativeGoogleFixture(t);
  assert.equal(createPlaywrightBrowserBridge(bridgeOptions).withGoogleAdsHttp, undefined);
  let scoped: HttpClient | undefined;
  const value = await nativeBridge().withGoogleAdsHttp!({}, async http => { scoped = http; return "callback-result"; });
  assert.equal(value, "callback-result");
  assert.equal((await scoped!.request(nativeRoot)).access.status, "unavailable", "The HTTP client cannot escape its closed scope");
  assert.equal(fixture.launches.length, 0);
  assert.equal(fixture.dnsCalls, 0);
  assert.equal(fixture.proxyBinds.length, 0);
  assert.equal(fixture.sourceTargets.length, 0);
});

test("native Google rejects unrelated hosts, paths, methods, imported authentication and oversized requests before launch", async t => {
  const fixture = nativeGoogleFixture(t);
  const cases: [string, HttpRequestOptions][] = [
    ["http://127.0.0.1/", {}], ["https://outside.example/", {}], ["https://adstransparency.google.com/arbitrary?region=KZ", {}],
    [nativeRoot.replace("KZ", "US"), {}], [`${nativeRoot}&region=KZ`, {}], [`${nativeRoot}#fragment`, {}],
    [`${nativeRoot}&extra=${"x".repeat(2048)}`, {}], [nativeRoot, { method: "POST", body: "x" }], [nativeRpc, {}],
    [nativeRoot, { authentication: { origin: "https://adstransparency.google.com", headers: { authorization: "must-not-import" } } }],
    [nativeRoot, { browser: { origin: "https://adstransparency.google.com", cookie: "must-not-import=yes" } }],
    [nativeRoot, { browser: { origin: "https://adstransparency.google.com", cookie: "" } }],
    [nativeRoot, { headers: { "user-agent": "must-not-spoof" } }],
    [nativeRpc, { ...nativePost, body: "x".repeat(64 * 1024 + 1) }],
  ];
  for (const [url, input] of cases) {
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(url, input));
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
  }
  assert.equal(fixture.launches.length, 0);
  assert.equal(fixture.continued.length, 0);
});

test("native Google rejects mixed public/private DNS and a private rebinding before source dispatch", async t => {
  for (const rebind of [false, true]) await t.test(rebind ? "per-request rebind" : "mixed launch answers", async sub => {
    const fixture = nativeGoogleFixture(sub, undefined, call => rebind && call === 1 ? [{ address: "8.8.8.8", family: 4 }] :
      [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot));
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
    assert.equal(fixture.continued.length, 0);
    if (rebind) assert.ok(fixture.browserCloses > 0);
    else assert.equal(fixture.launches.length, 0);
  });
});

test("native Google refuses absent, private and mismatched TCP peers before CONNECT 200 or TLS forwarding", async t => {
  for (const reply of [{ peer: null }, { peer: "127.0.0.1" }, { peer: "8.8.4.4" }, { peer: "8.8.8.8", peerPort: 80 }]) await t.test(JSON.stringify(reply), async sub => {
    const fixture = nativeGoogleFixture(sub, () => reply);
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot, { limits: { timeoutMs: 1000 } }));
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
    assert.match(result.access.message, /peer/);
    assert.ok(fixture.browserCloses > 0);
    assert.equal(fixture.proxyCloses, 1);
    assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
    assert.ok(fixture.tunnelEvents.every(event => event.kind === "connect"), "Neither CONNECT 200 nor prefetched TLS bytes cross an unverified peer");
  });
});

test("native Google opens only the fixed CONNECT target and refuses plain HTTP without forwarding it", async t => {
  for (const proxyTarget of ["outside.example:443", "adstransparency.google.com:80", "8.8.8.8:443", "adstransparency.google.com:443/path"]) {
    await t.test(proxyTarget, async sub => {
      const fixture = nativeGoogleFixture(sub, () => ({ proxyTarget }));
      const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot));
      assert.equal(result.access.status, "error");
      assert.equal(result.document, undefined);
      assert.equal(fixture.sourceTargets.length, 0);
      assert.equal(fixture.tunnelEvents.length, 0);
      assert.ok(fixture.proxySockets.every(socket => socket.destroyed));
      assert.equal(fixture.proxyCloses, 1);
    });
  }
  await t.test("plain HTTP and CONNECT outside an active request", async sub => {
    const fixture = nativeGoogleFixture(sub);
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      assert.equal((await http.request(nativeRoot)).access.status, "available");
      let status = 0, ended = false;
      fixture.proxyServers[0]!.emit("request", { url: "http://adstransparency.google.com/" }, {
        writeHead(value: number) { status = value; }, end() { ended = true; },
      });
      assert.equal(status, 403);
      assert.equal(ended, true);
      const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
      fixture.proxyServers[0]!.emit("connection", socket);
      fixture.proxyServers[0]!.emit("connect", { url: "adstransparency.google.com:443" }, socket, Buffer.alloc(0));
      assert.equal(socket.destroyed, true);
      assert.equal(fixture.sourceTargets.length, 1);
    });
  });
});

test("native Google uses and verifies the pinned IPv6 address without DNS in the upstream connector", async t => {
  const address = "2606:4700:4700::1111";
  const fixture = nativeGoogleFixture(t, () => ({ peer: address }), () => [{ address, family: 6 }]);
  const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot));
  assert.equal(result.access.status, "available");
  assert.deepEqual(fixture.sourceTargets, [{ host: address, port: 443, family: 6 }]);
  assert.ok(fixture.launches[0]?.args?.includes("--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1"));
});

test("native Google closes both tunnel directions on TCP, proxy and callback failures without fallback", async t => {
  for (const stage of ["connect", "source-stream", "proxy-stream", "callback"] as const) await t.test(stage, async sub => {
    const failure = new Error(`Fixture ${stage} failure`);
    const fixture = nativeGoogleFixture(sub, () => ({ connectError: stage === "connect", onRead: () => {
      if (stage === "source-stream") fixture.sourceSockets.at(-1)!.emit("error", failure);
      if (stage === "proxy-stream") fixture.proxyServers[0]!.emit("error", failure);
    } }));
    const operation = nativeBridge().withGoogleAdsHttp!({}, async http => {
      const result = await http.request(nativeRoot);
      if (stage === "callback") { assert.equal(result.access.status, "available"); throw failure; }
      assert.equal(result.access.status, "error");
      assert.equal(result.document, undefined);
      assert.deepEqual((await http.request(nativeRpc, nativePost)).access, result.access);
    });
    if (stage === "callback") await assert.rejects(operation, error => error === failure);
    else await operation;
    assert.equal(fixture.proxyCloses, 1);
    assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
    if (stage === "connect") assert.equal(fixture.tunnelEvents.length, 0);
  });
});

test("native Google cancellation during TCP establishment closes the tunnel before CONNECT or TLS bytes", async t => {
  for (const scope of ["request", "session"] as const) await t.test(scope, async sub => {
    const controller = new AbortController();
    const fixture = nativeGoogleFixture(sub, () => ({ connectHang: true }));
    const operation = nativeBridge().withGoogleAdsHttp!(scope === "session" ? { signal: controller.signal } : {}, http =>
      http.request(nativeRoot, scope === "request" ? { signal: controller.signal } : {}));
    const rejection = scope === "session" ? assert.rejects(operation, error => error === controller.signal.reason) : undefined;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(fixture.sourceTargets.length, 1);
    controller.abort(new Error("Fixture TCP cancellation"));
    if (rejection) await rejection;
    else {
      const result = await operation;
      assert.equal(result.access.status, "unavailable");
      assert.equal(result.document, undefined);
      assert.match(result.access.message, /Fixture TCP cancellation/);
    }
    assert.equal(fixture.tunnelEvents.length, 0);
    assert.equal(fixture.proxyCloses, 1);
    assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
  });
});

test("native Google pins an approved answer among all public DNS answers and rechecks every later RPC", async t => {
  const fixture = nativeGoogleFixture(t, undefined, call => call <= 2 ?
    [{ address: "2606:4700:4700::1111", family: 6 }, { address: "8.8.8.8", family: 4 }] :
    [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]);
  await nativeBridge().withGoogleAdsHttp!({}, async http => {
    assert.equal((await http.request(nativeRoot)).access.status, "available");
    const denied = await http.request(nativeRpc, nativePost);
    assert.equal(denied.access.status, "error");
    assert.equal(denied.document, undefined);
  });
  assert.equal(fixture.dnsCalls, 3);
  assert.equal(fixture.continued.length, 1);
  const launch = fixture.launches[0] as { args: string[] };
  assert.ok(launch.args.includes("--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1"));
});

test("native Google keeps the default 2048 URL limit, honors a larger caller limit and never exceeds 4096", async t => {
  const fixture = nativeGoogleFixture(t);
  // The encoded domain filter remains query data; only the fixed Google hostname is resolved.
  const longer = `${nativeRoot}&domain=${"%61".repeat(700)}.example`;
  const excessive = `${nativeRoot}&domain=${"%61".repeat(1400)}.example`;
  assert.ok(longer.length > 2048 && longer.length < 4096);
  assert.ok(excessive.length > 4096);
  assert.equal((await nativeBridge().withGoogleAdsHttp!({}, http => http.request(longer))).access.status, "error");
  assert.equal((await nativeBridge().withGoogleAdsHttp!({}, http => http.request(longer, { limits: { maxUrlLength: 4096 } }))).access.status, "available");
  assert.equal((await nativeBridge().withGoogleAdsHttp!({}, http => http.request(excessive, { limits: { maxUrlLength: 8192 } }))).access.status, "error");
  assert.equal(fixture.continued.length, 1);
  assert.equal(fixture.launches.length, 1);
});

test("native Google stops response headers, compressed bodies and incorrect MIME before reading the stream", async t => {
  const replies: NativeGoogleReply[] = [{ headers: { oversized: "x".repeat(32 * 1024) } },
    ...["gzip", "br", "deflate", "identity, gzip"].map(encoding => ({ headers: { "content-encoding": encoding } })),
    { headers: { "content-length": String(8 * 1024 * 1024 + 1) } }, { headers: { "content-length": "invalid" } },
    { contentType: "application/javascript" }];
  for (const reply of replies) await t.test(JSON.stringify(reply).slice(0, 80), async sub => {
    const fixture = nativeGoogleFixture(sub, () => reply);
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot));
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
    assert.equal(fixture.streamReads, 0);
    assert.equal(fixture.fulfilled.length, 0);
  });
});

test("native Google enforces per-response streaming bytes and the session's combined 32 MiB allowance", async t => {
  await t.test("response without a trusted length header", async sub => {
    const fixture = nativeGoogleFixture(sub, () => ({ body: "x".repeat(200) }));
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot, { limits: { maxBytes: 64 } }));
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
    assert.equal(fixture.streamCloses, 1);
    assert.equal(fixture.fulfilled.length, 0);
  });
  await t.test("a larger caller allowance cannot exceed the native 8 MiB response cap", async sub => {
    const fixture = nativeGoogleFixture(sub, url => url.pathname === "/" ? {} : { body: Buffer.alloc(8 * 1024 * 1024 + 1, 32) });
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      assert.equal((await http.request(nativeRoot)).access.status, "available");
      const result = await http.request(nativeRpc, { ...nativePost, limits: { maxBytes: 32 * 1024 * 1024 } });
      assert.equal(result.access.status, "error");
      assert.equal(result.document, undefined);
    });
    assert.equal(fixture.streamCloses, 2);
    assert.equal(fixture.fulfilled.length, 1);
  });
  await t.test("the fourth 8 MiB RPC does not borrow the root allowance", async sub => {
    const large = Buffer.alloc(8 * 1024 * 1024, 32);
    const fixture = nativeGoogleFixture(sub, url => url.pathname === "/" ? {} : { body: large });
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      assert.equal((await http.request(nativeRoot)).access.status, "available");
      for (let count = 0; count < 3; count += 1) assert.equal((await http.request(nativeRpc, nativePost)).access.status, "available");
      const over = await http.request(nativeRpc, nativePost);
      assert.equal(over.access.status, "error");
      assert.equal(over.document, undefined);
    });
    assert.equal(fixture.fulfilled.length, 4);
    assert.equal(fixture.streamCloses, 5);
  });
});

test("native Google caps a scoped operation at 64 dispatched requests", async t => {
  const fixture = nativeGoogleFixture(t);
  await nativeBridge().withGoogleAdsHttp!({}, async http => {
    assert.equal((await http.request(nativeRoot)).access.status, "available");
    for (let count = 0; count < 63; count += 1) assert.equal((await http.request(nativeRpc, nativePost)).access.status, "available");
    const over = await http.request(nativeRpc, nativePost);
    assert.equal(over.access.status, "error");
    assert.equal(over.document, undefined);
  });
  assert.equal(fixture.continued.length, 64);
});

test("native Google aborts stalled TCP or response phases, denies extra CDP targets and closes its fresh context", async t => {
  for (const stage of ["tcp", "response", "target"] as const) await t.test(stage, async sub => {
    const additionalTarget = stage === "target";
    const fixture = nativeGoogleFixture(sub, () => ({ hang: true, connectHang: stage === "tcp", additionalTarget }));
    // Native AbortSignal.timeout is not driven by Node mock timers. A real browser has a socket;
    // this network-boundary fixture keeps the loop alive only until the actual abort event arrives.
    const keepAlive = setTimeout(() => {}, 1000);
    sub.after(() => clearTimeout(keepAlive));
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot, { limits: { timeoutMs: 25 } }));
    assert.equal(result.access.status, additionalTarget ? "error" : "unavailable");
    assert.equal(result.document, undefined);
    assert.equal(fixture.fulfilled.length, 0);
    assert.ok(fixture.browserCloses > 0);
    assert.equal(fixture.proxyCloses, 1);
    assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
    if (stage === "tcp") assert.equal(fixture.tunnelEvents.length, 0);
    if (additionalTarget) assert.deepEqual(fixture.closedTargets, ["unapproved-worker"]);
  });
});

test("native Google gates and HTTP rejections retain their failure and cannot start a subsequent RPC", async t => {
  const replies: NativeGoogleReply[] = [{ status: 401 }, { status: 403 }, { status: 429 }, { status: 503 },
    { status: 302, headers: { location: "https://www.google.com/sorry/index?opaque=not-followed" } },
    { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin" } },
    { body: "<main>Unusual traffic</main><div class='g-recaptcha'></div>" },
    { body: "<form action='https://accounts.google.com/ServiceLogin'><input type='password'></form>" },
    { body: "<dialog><p>Before you continue to Google: cookies</p><button>Accept</button></dialog>" },
    { headers: { refresh: "0;url=https://consent.google.com/" } }];
  for (const reply of replies) await t.test(JSON.stringify(reply).slice(0, 80), async sub => {
    const fixture = nativeGoogleFixture(sub, () => reply);
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      const first = await http.request(nativeRoot);
      const next = await http.request(nativeRpc, nativePost);
      assert.notEqual(first.access.status, "available");
      assert.equal(first.access.httpStatus, reply.status ?? 200);
      assert.equal(first.document, undefined);
      assert.deepEqual(next.access, first.access);
    });
    assert.equal(fixture.continued.length, 1);
    assert.equal(fixture.fulfilled.length, 0);
  });
});

test("ordinary Google discovery runs all three RPCs through the scoped native reader without executing the root", async t => {
  const advertiser = "AR123456", creative = "CR654321";
  const fixture = nativeGoogleFixture(t, url => {
    if (url.pathname === "/") return { body: "<main>Google shell</main><script>fetch('/must-not-execute')</script>" };
    if (url.pathname.endsWith("SearchSuggestions")) return { body: JSON.stringify({ "1": [{ "1": { "1": "Сынақ", "2": advertiser } }] }) };
    if (url.pathname.endsWith("SearchCreatives")) return { body: JSON.stringify({ "1": [{ "1": advertiser, "2": creative }] }) };
    return { body: JSON.stringify({ "1": { "1": advertiser, "2": creative, "5": [{ "3": { "2": "<div>ЖК Сынақ в Астане</div>" } }], "17": [{ "1": 2398 }] } }) };
  });
  const context: ConnectorContext = {
    permissions: { automatedCollection: true }, browser: nativeBridge(),
    http: { async request() { throw new Error("Native Google must not use the existing HTTP transport"); } },
  };
  const result = await createAdvertisingAdapter("google-ads").discover({ query: "Сынақ", limit: 1 }, context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records[0]?.externalId, creative);
  assert.equal(result.records[0]?.document?.contentType, "application/json");
  assert.equal(fixture.continued.length, 4);
  assert.equal(fixture.fulfilled.length, 4);
  assert.ok(fixture.fulfilled.every(response => response.body === ""));
});

test("native Google applies the real 64 KiB POST and post-parser request header bounds", async t => {
  await t.test("POST boundary", async sub => {
    const fixture = nativeGoogleFixture(sub);
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      assert.equal((await http.request(nativeRoot)).access.status, "available");
      assert.equal((await http.request(nativeRpc, { ...nativePost, body: "x".repeat(64 * 1024) })).access.status, "available");
      assert.equal((await http.request(nativeRpc, { ...nativePost, body: "x".repeat(64 * 1024 + 1) })).access.status, "error");
    });
    assert.equal(fixture.continued.length, 2);
  });
  await t.test("request headers", async sub => {
    const fixture = nativeGoogleFixture(sub);
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot, { headers: { accept: "x".repeat(32 * 1024) } }));
    assert.equal(result.access.status, "error");
    assert.equal(fixture.continued.length, 0);
    assert.equal(fixture.streamReads, 0);
  });
});

test("native Google rejects HTML gates returned by RPC and never retries or executes them", async t => {
  for (const [body, status] of [
    ["<iframe src='https://www.google.com/recaptcha/'></iframe>", "needs_user_action"],
    ["<form action='https://accounts.google.com/ServiceLogin'><input type='password'></form>", "needs_authentication"],
    ["<form action='https://consent.google.com/save'><p>Cookies</p><button>Accept</button></form>", "needs_user_action"],
  ]) await t.test(status!, async sub => {
    const fixture = nativeGoogleFixture(sub, url => url.pathname === "/" ? {} : { body, contentType: "text/html" });
    await nativeBridge().withGoogleAdsHttp!({}, async http => {
      assert.equal((await http.request(nativeRoot)).access.status, "available");
      const gate = await http.request(nativeRpc, nativePost);
      assert.equal(gate.access.status, status);
      assert.equal(gate.document, undefined);
      assert.deepEqual((await http.request(nativeRpc, nativePost)).access, gate.access);
    });
    assert.equal(fixture.continued.length, 2);
    assert.equal(fixture.fulfilled.length, 1);
  });
});

test("native Google cancellation during a body read closes the stream and never releases source bytes", async t => {
  for (const scope of ["request", "session"] as const) await t.test(scope, async sub => {
    const controller = new AbortController();
    const fixture = nativeGoogleFixture(sub, () => ({ onRead: () => controller.abort(new Error("Fixture native cancellation")) }));
    let scoped: HttpClient | undefined;
    const operation = nativeBridge().withGoogleAdsHttp!(scope === "session" ? { signal: controller.signal } : {}, http => {
      scoped = http;
      return http.request(nativeRoot, scope === "request" ? { signal: controller.signal } : {});
    });
    if (scope === "session") await assert.rejects(operation, error => error === controller.signal.reason);
    else {
      const result = await operation;
      assert.equal(result.access.status, "unavailable");
      assert.equal(result.document, undefined);
      assert.ok(result.access.message.includes(controller.signal.reason.message), "Cancellation keeps its primary cause, not a CDP teardown failure");
      assert.deepEqual((await scoped!.request(nativeRpc, nativePost)).access, result.access, "The stopped scope retains its cancellation instead of retrying");
    }
    assert.equal(fixture.streamCloses, 1);
    assert.equal(fixture.fulfilled.length, 0);
    assert.equal(fixture.continued.length, 1);
    assert.ok(fixture.browserCloses > 0);
    assert.equal(fixture.proxyCloses, 1);
    assert.ok([...fixture.proxySockets, ...fixture.sourceSockets].every(socket => socket.destroyed));
  });
});

test("a cancelled outer Google scope invokes no callback, DNS or browser startup", async t => {
  const fixture = nativeGoogleFixture(t);
  const controller = new AbortController();
  controller.abort(new Error("Fixture cancelled before use"));
  let called = false;
  await assert.rejects(nativeBridge().withGoogleAdsHttp!({ signal: controller.signal }, async () => { called = true; }), error => error === controller.signal.reason);
  assert.equal(called, false);
  assert.equal(fixture.dnsCalls, 0);
  assert.equal(fixture.launches.length, 0);
  assert.equal(fixture.proxyBinds.length, 0);
  assert.equal(fixture.sourceTargets.length, 0);
});

test("native Google shares its stricter source cadence across fresh scopes and browsers", async t => {
  const fixture = nativeGoogleFixture(t, undefined, undefined, 0);
  for (let session = 0; session < 2; session += 1) {
    const result = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot, { limits: { minIntervalMs: 6000 } }));
    assert.equal(result.access.status, "available");
  }
  assert.equal(fixture.launches.length, 2);
  assert.ok(fixture.continued[1]!.at - fixture.continued[0]!.at >= 6000);
  assert.ok(fixture.delays.some(ms => ms >= 6000));
});

test("native Google Retry-After survives a new bridge and context without a second source request", async t => {
  const fixture = nativeGoogleFixture(t, () => ({ status: 429, headers: { "retry-after": "3600" } }));
  const [first, queued] = await Promise.all([
    nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot)),
    nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot)),
  ]);
  const second = await nativeBridge().withGoogleAdsHttp!({}, http => http.request(nativeRoot));
  assert.equal(first.access.status, "rate_limited");
  assert.equal(queued.access.status, "rate_limited");
  assert.equal(second.access.status, "rate_limited");
  assert.ok(second.access.retryAfterSeconds! > 0);
  assert.equal(fixture.continued.length, 1);
  assert.equal(fixture.sourceTargets.length, 1, "Queued and later scopes cannot open another upstream during Retry-After");
  assert.equal(fixture.proxyCloses, 2);
  assert.equal(fixture.launches.length, 2, "Queued contexts cannot dispatch, and the next scope cannot even initialize during Retry-After");
});

test("6083 bounded Facebook wall retains virtualized posts and distinguishes stop guards from blocked policy", async t => {
  const { agent } = mockPublicHttp(t);
  const url = `${metaOrigin}/123456789/`;
  const card = (id: number) => `<div role="article"><a href="/test.page/posts/pfbid${id}/?tracking=ignored" aria-label="16 августа">Post</a>
    <div data-ad-preview="message">Source text ${id}</div><img src="https://scontent.xx.fbcdn.net/photo.jpg" width="300" height="200">
    <img src="https://scontent.xx.fbcdn.net/avatar.jpg" width="40" height="40"><a href="https://developer.example/doc">Document</a></div>`;
  const virtual = `<!doctype html><body style="min-height:6000px"><div id="feed">${card(1)}</div><script>
    let batch=1; window.addEventListener("scroll",()=>{batch++;document.querySelector("#feed").innerHTML=
    '<div role="article"><a href="/test.page/posts/pfbid'+batch+'/" aria-label="16 августа">Post</a><div data-ad-preview="message">Source text '+batch+'</div></div>';});
    </script></body>`;
  const staticPage = `<!doctype html><body style="min-height:6000px">${card(1)}</body>`;
  const login = '<!doctype html><body><div role="dialog"><a href="/login/">Log in</a></div></body>';
  const cases = [
    { html: virtual, maxPosts: 3, maxScrolls: 5, reason: "max_posts", count: 3, scrolls: 2, status: "available" },
    { html: staticPage, maxPosts: 10, maxScrolls: 5, reason: "no_progress", count: 1, scrolls: 2, status: "available" },
    { html: staticPage, maxPosts: 10, maxScrolls: 0, reason: "max_scrolls", count: 1, scrolls: 0, status: "available" },
    { html: login, maxPosts: 10, maxScrolls: 5, reason: "login", count: 0, scrolls: 0, status: "needs_authentication" },
    { html: login.replace("</body>", '<script src="https://unapproved.example/source.js"></script></body>'), maxPosts: 10, maxScrolls: 5, reason: "network_policy", count: 0, scrolls: 0, status: "needs_configuration" },
  ];
  for (const fixture of cases) {
    agent.get(metaOrigin).intercept({ path: "/123456789/" }).reply(200, fixture.html, { headers: { "content-type": "text/html; charset=utf-8" } });
    const result = await createPlaywrightBrowserBridge(bridgeOptions).capture({
      url, purpose: "facebook_wall", maxBytes: 1024 * 1024, timeoutMs: 15_000,
      facebookWall: { maxPosts: fixture.maxPosts, maxScrolls: fixture.maxScrolls },
    });
    assert.equal(result.access.status, fixture.status, JSON.stringify(result.access));
    assert.equal(result.facebookWall?.stopReason, fixture.reason);
    assert.equal(result.facebookWall?.complete, false);
    assert.equal(result.facebookWall?.posts.length, fixture.count);
    assert.equal(result.facebookWall?.scrolls, fixture.scrolls);
    if (fixture.html === virtual) {
      assert.deepEqual(result.facebookWall!.posts.map(post => post.id), ["pfbid1", "pfbid2", "pfbid3"], "Earlier detached articles remain retained");
      assert.deepEqual(result.facebookWall!.posts.map(post => post.text), ["Source text 1", "Source text 2", "Source text 3"]);
      assert.equal(result.facebookWall!.posts[0]!.url, `${metaOrigin}/test.page/posts/pfbid1/`);
      assert.deepEqual(result.facebookWall!.posts[0]!.date, { raw: "16 августа", locator: "permalink@aria-label" });
      assert.deepEqual(result.facebookWall!.posts[0]!.media, [{ url: "https://scontent.xx.fbcdn.net/photo.jpg", kind: "unverified_image" }], "Avatar excluded; observed image URL is not an admitted ad banner");
      assert.deepEqual(result.facebookWall!.posts[0]!.outboundUrls, ["https://developer.example/doc"]);
      assert.doesNotMatch(result.html, /pfbid1/, "Final virtualized DOM no longer contains the first post");
    }
    if (fixture.reason === "network_policy") assert.match(result.access.message, /unapproved\.example/);
  }
  agent.assertNoPendingInterceptors();
});
