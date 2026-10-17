import assert from "node:assert/strict";
import test from "node:test";
import { SafeHttpClient } from "./http.js";
import { createPlaywrightBrowserBridge } from "./playwright.js";
import { extractAdvertisementImageCandidates } from "./image-candidates.js";
import { mockPublicHttp } from "./test-support/http.js";
import type { HttpRequestOptions, HttpResult } from "./types.js";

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
