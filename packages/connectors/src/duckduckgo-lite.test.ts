import test from "node:test";
import assert from "node:assert/strict";
import { searchDuckDuckGoLite } from "./adapters/duckduckgo-lite.js";
import type { HttpClient, HttpRequestOptions, HttpResult } from "./types.js";

const indexUrl = "https://lite.duckduckgo.com/lite/";
const fetchedAt = "2026-10-15T13:00:00Z";
const query = "ЖК Riverside Усть-Каменогорск";
// Faithful organic-result rows from the captured Lite response; navigation, form tokens,
// tracking, social profiles and unrelated results are deliberately not archived here.
const captured = `<!doctype html><html><head><title>ЖК Riverside Усть-Каменогорск at DuckDuckGo</title></head><body>
<form action="/lite/" method="post"><input name="q" value="ЖК Riverside Усть-Каменогорск"></form>
<table border="0">
<tr><td valign="top">1.&nbsp;</td><td><a rel="nofollow" href="https://zhk-riverside.kz/" class='result-link'>ЖК Riverside | Усть-Каменогорск</a></td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>
Теперь расположение дома — ваше самое главное преимущество. В 80 метрах от дома расположена набережная с зелеными зонами, а вся инфраструктура центральной части города находится в пешей доступности.
</td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td><span class='link-text'>zhk-riverside.kz</span></td></tr>
<tr><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td valign="top">2.&nbsp;</td><td><a rel="nofollow" href="https://korter.kz/%D0%B6%D0%BA-riverside-%D1%83%D1%81%D1%82%D1%8C-%D0%BA%D0%B0%D0%BC%D0%B5%D0%BD%D0%BE%D0%B3%D0%BE%D1%80%D1%81%D0%BA" class='result-link'>ЖК Riverside, Усть-Каменогорск. Цены на квартиры | Korter</a></td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>
<b>ЖК</b> <b>Riverside</b> в Усть-Каменогорске от застройщика {developer_name} Квартиры в продаже, проверенные цены, актуальные фото и видео, доступные планировки, ход строительства, инфраструктура рядом, способы покупки и контакты на Korter.
</td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td><span class='link-text'>korter.kz/жк-riverside-усть-каменогорск</span>&nbsp;<span class='timestamp'>2026-08-16T00:00:00.0000000</span></td></tr>
<tr><td>&nbsp;</td><td>&nbsp;</td></tr>
</table></body></html>`;

function fixture(body: string, status = 200) {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const response: HttpResult = { access: { status: "available", message: "Received", checkedAt: fetchedAt, httpStatus: status }, document: {
    url: indexUrl, requestedUrl: indexUrl, body: new TextEncoder().encode(body), contentType: "text/html", fetchedAt, status, headers: {},
  } };
  const http: HttpClient = { async request(url, options) { requests.push({ url, options }); return response; } };
  return { http, requests, response };
}

function resultRows(url: string, title: string, description = "Article snippet"): string {
  return `<tr><td><a class="result-link" href="${url}">${title}</a></td></tr><tr><td class="result-snippet">${description}</td></tr>`;
}

test("Lite POST parses captured external URLs and only their actual article snippets", async () => {
  const { http, requests, response } = fixture(captured);
  const signal = new AbortController().signal;
  const result = await searchDuckDuckGoLite(query, { http, signal });
  assert.equal(result.access.status, "available");
  assert.equal(result.indexUrl, indexUrl);
  assert.equal(result.document, response.document, "The original index document, URL and fetch time are retained, not replaced with a publisher document");
  assert.equal(result.document?.fetchedAt, fetchedAt);
  assert.deepEqual(result.hits.map(hit => hit.url), ["https://zhk-riverside.kz/", "https://korter.kz/%D0%B6%D0%BA-riverside-%D1%83%D1%81%D1%82%D1%8C-%D0%BA%D0%B0%D0%BC%D0%B5%D0%BD%D0%BE%D0%B3%D0%BE%D1%80%D1%81%D0%BA"]);
  assert.deepEqual(result.hits[0], {
    url: "https://zhk-riverside.kz/", title: "ЖК Riverside | Усть-Каменогорск",
    description: "Теперь расположение дома — ваше самое главное преимущество. В 80 метрах от дома расположена набережная с зелеными зонами, а вся инфраструктура центральной части города находится в пешей доступности.",
    locator: "html:a.result-link:0",
  });
  assert.equal(result.hits[1]?.description, "ЖК Riverside в Усть-Каменогорске от застройщика {developer_name} Квартиры в продаже, проверенные цены, актуальные фото и видео, доступные планировки, ход строительства, инфраструктура рядом, способы покупки и контакты на Korter.");
  assert.doesNotMatch(result.hits[1]!.description, /timestamp|2026-08-16|korter\.kz/iu);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, indexUrl);
  assert.equal(requests[0]?.options?.method, "POST");
  assert.equal(new URLSearchParams(String(requests[0]?.options?.body)).get("q"), query);
  assert.equal(requests[0]?.options?.headers?.["content-type"], "application/x-www-form-urlencoded");
  assert.match(requests[0]?.options?.headers?.["user-agent"] ?? "", /^Mozilla\//u);
  assert.equal(requests[0]?.options?.signal, signal);
  assert.deepEqual(requests[0]?.options?.allowedHosts, ["lite.duckduckgo.com"]);
  assert.equal(requests[0]?.options?.limits?.maxBytes, 3 * 1024 * 1024);
  assert.equal(requests[0]?.options?.limits?.timeoutMs, 25_000);
});

test("Lite accepts only explicit no-results markup as successful empty coverage", async () => {
  const { http } = fixture('<table><tr><td><div class="no-results"><strong>No results found for <b>impossible query</b></strong></div></td></tr></table>');
  const result = await searchDuckDuckGoLite("impossible query", { http });
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.hits, []);
  assert.equal(result.document?.fetchedAt, fetchedAt);
});

test("Lite recognizes captured challenge markers at HTTP 200 or 202 without retrying or reporting zero coverage", async () => {
  const challenge = '<form id="challenge-form" action="//duckduckgo.com/anomaly.js" method="POST"><div data-testid="anomaly-modal"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div><div class="anomaly-modal__description">Please complete the following challenge to confirm this search was made by a human.</div></div></form>';
  for (const status of [200, 202]) {
    const { http, requests } = fixture(challenge, status);
    const result = await searchDuckDuckGoLite(query, { http });
    assert.equal(result.access.status, "needs_user_action");
    assert.equal(result.access.httpStatus, status);
    assert.equal(result.access.checkedAt, fetchedAt);
    assert.deepEqual(result.hits, []);
    assert.equal(requests.length, 1);
  }
});

test("Lite unrecognized, misleading empty and malformed responses are errors, not empty results", async () => {
  for (const body of ["<html><body>Loading search</body></html>", '<p>No results found.</p>', '<div class="no-results">Loading</div>', '<a class="result-link" href="https://example.com/">Not a result row</a>', "<table><tr><td class='result-snippet'>orphaned snippet</td></tr></table>"]) {
    const { http } = fixture(body);
    const result = await searchDuckDuckGoLite(query, { http });
    assert.equal(result.access.status, "error");
    assert.deepEqual(result.hits, []);
    assert.ok(result.document, "Keep the actual response even when its result structure is unrecognized");
  }
});

test("Lite excludes invalid, private, internal, ad and duplicate targets without mixing snippets or controls", async () => {
  const invalid = ["javascript:alert(1)", "http://127.0.0.1/", "http://192.168.1.1/", "http://localhost/", "https://user:secret@example.com/", "https://example.com:8443/", "https://duckduckgo.com/?q=navigation", "https://r.duckduckgo.com/ad", "https://www.bing.com/aclick?ad=1", "https://googleadservices.com/pagead/aclk", "/lite/?q=next"];
  const body = `<nav>Missing word: Riverside</nav><table>${invalid.map((url, index) => resultRows(url, `Rejected ${index}`, "Not an article")).join("")}
    ${resultRows("https://ad.example.com/", "Sponsored", '<span class="result-sponsored">Ad</span>Paid placement')}
    ${resultRows("https://example.com/article?utm_source=index#top", "Actual article", 'Publisher snippet <b>only</b><form>Missing-word controls</form>')}
    <tr><td><a href="/lite/?q=toolbar">Toolbar text</a></td></tr>
    ${resultRows("https://example.com/article", "Duplicate article", "Duplicate snippet")}
    ${resultRows("https://example.org/second", "Second article", "Second snippet")}</table>`;
  const { http } = fixture(body);
  const result = await searchDuckDuckGoLite(query, { http });
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.hits.map(hit => [hit.url, hit.description]), [["https://example.com/article", "Publisher snippet only"], ["https://example.org/second", "Second snippet"]]);
  const rejected = fixture(`<table>${invalid.map(url => resultRows(url, "Rejected")).join("")}</table>`);
  assert.equal((await searchDuckDuckGoLite(query, { http: rejected.http })).access.status, "error", "Unusable result URLs are not an explicit empty result state");
});

test("Lite bounds organic results and title/snippet lengths", async () => {
  const { http } = fixture(`<table>${Array.from({ length: 20 }, (_, index) => resultRows(`https://example.com/article/${index}`, "T".repeat(800), "S".repeat(1_500))).join("")}</table>`);
  const result = await searchDuckDuckGoLite("arbitrary project", { http });
  assert.equal(result.access.status, "available");
  assert.equal(result.hits.length, 12);
  assert.equal(result.hits[11]?.url, "https://example.com/article/11");
  assert.ok(result.hits.every(hit => hit.title.length === 600 && hit.description.length === 1_200));
});

test("Lite preserves transport restrictions and never invents results from a missing document", async () => {
  const denied: HttpClient = { async request() { return { access: { status: "rate_limited", message: "HTTP 429", checkedAt: fetchedAt, httpStatus: 429, retryAfterSeconds: 30 } }; } };
  const result = await searchDuckDuckGoLite(query, { http: denied });
  assert.equal(result.access.status, "rate_limited");
  assert.equal(result.access.retryAfterSeconds, 30);
  assert.deepEqual(result.hits, []);
  const missing: HttpClient = { async request() { return { access: { status: "available", message: "Missing response", checkedAt: fetchedAt } }; } };
  assert.equal((await searchDuckDuckGoLite(query, { http: missing })).access.status, "error");
});
