import test from "node:test";
import assert from "node:assert/strict";
import { publicWebSearchAdapter, projectDocumentsAdapter } from "./adapters/public-web.js";
import { pageLinks, reviewedPageLinks } from "./adapters/public-web-links.js";
import { sourceTargetFromRecord } from "./entity-match.js";
import { nativeCatalogueProjectAffiliation } from "./project-location.js";
import { targetRecord } from "../../../apps/collector/src/targets.js";
import type { ProjectPageFact } from "./adapters/project-page-facts.js";
import { MAX_DOCUMENT_BYTES } from "./documents.js";
import { createPageAdapter } from "./adapters/page.js";
import { sha256 } from "./hash.js";
import type { BrowserBridge, ConnectorContext, HttpClient, HttpRequestOptions, HttpResult, Provenance, SourceTarget } from "./types.js";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { createSources } from "../../domain/src/sources.js";
import { createConnectorContext } from "../../../apps/collector/src/context.js";
import { createDemoData, UNKNOWN_DATE } from "../../domain/src/demo.js";
import { emptyState } from "../../db/src/state.js";
import { createJobInState } from "../../db/src/queue.js";
import { applySourceIdentity } from "../../db/src/source-links.js";
import { currentNamedCompanyClaim, namedCompanyClaims, observeNamedCompanies, type NamedCompanyClaim } from "../../db/src/named-company-resolution.js";
import type { NormalizedSourceRecord } from "./types.js";
import { unavailablePageReview, PAGE_REVIEW_MODEL } from "../../../apps/analysis/src/page-review-contracts.js";
import type { PageReviewResult } from "./page-review.js";

const fetchedAt = "2026-10-15T13:00:00Z";
const availableAccess: HttpResult["access"] = { status: "available", message: "Received", checkedAt: fetchedAt, httpStatus: 200 };
const target: SourceTarget = { projectId: "project-cedar", projectName: "МЖК «Cedar Meadow»", city: "Astana", address: "ул. Сауран, 17",
  companies: [{ id: "company-northern", names: ["ТОО «Northern Habitat»"], bins: ["240140001234"] },
    { id: "company-foundations", names: ["ТОО «Steppe Foundations»"], bins: ["230140005678"] }],
  developerNames: ["ТОО «Northern Habitat»"], bins: ["240140001234", "230140005678"] };
const projectUrl = "https://example.com/projects/cedar-meadow";
const projectText = "Cedar Meadow in Astana, ул. Сауран, 17. Застройщик ТОО «Northern Habitat», БИН 240140001234.";

interface SelfIdentification { name: string; bin: string | null; provenance: Provenance; rawHash: string; fetchedAt: string; requestedUrl: string }
function received(url: string, body: string | Uint8Array, contentType = "text/html"): HttpResult {
  return { access: { status: "available", message: "Received", checkedAt: fetchedAt, httpStatus: 200 }, document: {
    url, requestedUrl: url, body: typeof body === "string" ? new TextEncoder().encode(body) : body, contentType, fetchedAt, status: 200, headers: {},
  } };
}
function xml(value: string): string { return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"); }
function rss(hits: { url: string; title: string; description?: string; date?: string }[] = []): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Search</title><copyright>Index rights are separate</copyright>${hits.map(hit => `<item><title>${xml(hit.title)}</title><link>${xml(hit.url)}</link><description>${xml(hit.description ?? "")}</description>${hit.date ? `<pubDate>${xml(hit.date)}</pubDate>` : ""}</item>`).join("")}</channel></rss>`;
}
function seznam(hits: { url: string; title: string; description?: string }[]): string {
  return `<title>Search – Seznam.cz</title><div data-e-b-z="main">${hits.map((hit, index) => `<div data-e-b-n="result-${index}"><h3><a data-e-a="heading" href="${xml(hit.url)}">${xml(hit.title)}</a></h3><div data-e-b-n="snippet-${index}"><div class="e69e8d"><span>${xml(hit.description ?? "")}</span></div></div></div>`).join("")}</div>`;
}
// Organic rows and explicit empty-state structure captured from DuckDuckGo Lite.
function lite(hits: { url: string; title: string; description?: string }[] = []): string {
  if (!hits.length) return '<table><tr><td><div class="no-results"><strong>No results found for <b>query</b></strong></div></td></tr></table>';
  return `<table>${hits.map((hit, index) => `<tr><td>${index + 1}.&nbsp;</td><td><a rel="nofollow" class="result-link" href="${xml(hit.url)}">${xml(hit.title)}</a></td></tr>
    <tr><td>&nbsp;</td><td class="result-snippet">${xml(hit.description ?? "")}</td></tr>`).join("")}</table>`;
}
interface Fixture {
  duckduckgo?: (query: string, url: string) => string | HttpResult;
  bing?: (query: string, url: string) => string | HttpResult;
  seznam?: (query: string, url: string) => string | HttpResult;
  pages?: Record<string, { body: string | Uint8Array; type?: string } | HttpResult>;
}
function fixture(input: Fixture) {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, options) {
    requests.push({ url, options });
    const parsed = new URL(url);
    if (parsed.hostname === "lite.duckduckgo.com") {
      const body = options?.body;
      const query = new URLSearchParams(typeof body === "string" ? body : body ? new TextDecoder().decode(body) : "").get("q") ?? "";
      const response = input.duckduckgo?.(query, url) ?? lite();
      return typeof response === "string" ? received(url, response) : response;
    }
    if (parsed.hostname === "www.bing.com" || parsed.hostname === "search.seznam.cz") {
      const isBing = parsed.hostname === "www.bing.com";
      const response = isBing ? input.bing?.(parsed.searchParams.get("q") ?? "", url) ?? rss() :
        input.seznam?.(parsed.searchParams.get("q") ?? "", url) ?? "<title>Seznam.cz</title><h3>Bohužel jsem nic nenašel</h3>";
      return typeof response === "string" ? received(url, response, isBing ? "text/xml" : "text/html") : response;
    }
    const response = input.pages?.[url];
    if (!response) return { access: { status: "not_found", message: "HTTP 404", httpStatus: 404, checkedAt: fetchedAt } };
    return "access" in response ? response : received(url, response.body, response.type);
  } };
  return { http, requests };
}

test("SearXNG retries an empty direct result once through configured WARP engines and retains those candidates", async t => {
  const previousUrl = process.env.SEARXNG_URL;
  const previousWarpEngines = process.env.SEARXNG_WARP_ENGINES;
  const previousExecutable = process.env.DDGS_PYTHON_EXECUTABLE;
  process.env.SEARXNG_URL = "http://searxng.test";
  process.env.SEARXNG_WARP_ENGINES = "bing-warp";
  process.env.DDGS_PYTHON_EXECUTABLE = "/bin/false";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = previousUrl;
    if (previousWarpEngines === undefined) delete process.env.SEARXNG_WARP_ENGINES;
    else process.env.SEARXNG_WARP_ENGINES = previousWarpEngines;
    if (previousExecutable === undefined) delete process.env.DDGS_PYTHON_EXECUTABLE;
    else process.env.DDGS_PYTHON_EXECUTABLE = previousExecutable;
  });
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    urls.push(url);
    const results = url.searchParams.has("engines")
      ? [{ url: projectUrl, title: "Cedar Meadow Astana", content: projectText }] : [];
    return new Response(JSON.stringify({ results }), { headers: { "content-type": "application/json" } });
  });
  const source = createSources().find(item => item.id === "public-web-search")!;
  const configured = createConnectorContext(source);
  assert.deepEqual(configured.searxngWarpEngines, ["bing-warp"]);
  const network = fixture({});
  const context: ConnectorContext = { ...configured, http: network.http, settings: { maxQueries: 1, maxLandingPages: 0 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(discovered.records.some(record => record.url === projectUrl), true);
  assert.equal(urls.length, 2);
  assert.equal(urls[0]!.searchParams.has("engines"), false);
  assert.equal(urls[1]!.searchParams.get("engines"), "bing-warp");
  const record = discovered.records.find(candidate => candidate.url === projectUrl)!;
  const search = record.data!.webSearch as { references: { provider: string }[] };
  assert.equal(search.references[0]!.provider, "searxng-warp");
});

test("targeted Instagram profile search keeps an unverified profile candidate but not unrelated posts", async t => {
  const previousUrl = process.env.SEARXNG_URL;
  const previousExecutable = process.env.DDGS_PYTHON_EXECUTABLE;
  process.env.SEARXNG_URL = "http://searxng.test";
  process.env.DDGS_PYTHON_EXECUTABLE = "/bin/false";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = previousUrl;
    if (previousExecutable === undefined) delete process.env.DDGS_PYTHON_EXECUTABLE;
    else process.env.DDGS_PYTHON_EXECUTABLE = previousExecutable;
  });
  const profile = "https://www.instagram.com/an.groups/";
  const unrelatedPost = "https://www.instagram.com/p/Abcde12345/";
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const query = url.searchParams.get("q") ?? "";
    queries.push(query);
    const results = query.toLowerCase().includes("инстаграм")
      ? [{ url: profile, title: "Instagram", content: "Profile" },
        { url: unrelatedPost, title: "Unrelated post", content: "Unrelated publication" }]
      : [];
    return new Response(JSON.stringify({ results }), { headers: { "content-type": "application/json" } });
  });
  const context: ConnectorContext = {
    http: fixture({ pages: { [profile]: { body: "<title>Instagram</title><main>Profile snapshot</main>" } } }).http,
    searxngUrl: "http://searxng.test", settings: { maxQueries: 2, maxLandingPages: 1, maxLinkedPages: 0 },
  };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  assert.match(queries[1]!, /Cedar Meadow.*инстаграм/u);
  const candidate = discovered.records.find(record => record.url === profile);
  assert.ok(candidate, "the source-backed profile candidate is fetched and emitted");
  assert.equal(candidate.data?.instagramProfileCandidate, true);
  assert.equal(candidate.data?.unverifiedInstagramProfileCandidate, true);
  assert.equal(discovered.records.some(record => record.url === unrelatedPost), false);
});

test("project and evidence-bound developer intent families retain city and no-city queries across bounded cursors", async t => {
  const namedTarget: SourceTarget = {
    projectId: "project-search-cursor", projectName: "Cedar Meadow", city: "Astana", developerNames: ["BTS Architects"],
  };
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const query = url.searchParams.get("q") ?? "";
    queries.push(query);
    return new Response(JSON.stringify({ results: [{ url: `https://example.com/search/${queries.length}`,
      title: "Cedar Meadow Astana", content: "Cedar Meadow is a residential project in Astana." }] }),
    { headers: { "content-type": "application/json" } });
  });
  const context: ConnectorContext = {
    http: fixture({}).http, searxngUrl: "http://searxng.test",
    settings: { maxQueries: 1, maxLandingPages: 0, maxLinkedPages: 0 },
    requestBudgetExhausted: () => false,
  };
  let discovered = await publicWebSearchAdapter.discover({ target: namedTarget }, context);
  while (discovered.nextCursor) {
    assert.ok(queries.length < 40, "intent cursors remain bounded and advance");
    discovered = await publicWebSearchAdapter.discover({ target: namedTarget, cursor: discovered.nextCursor }, context);
  }
  const city = "Астана";
  for (const [name, term] of [
    ["Cedar Meadow", "застройщик"], ["Cedar Meadow", "инстаграм"], ["Cedar Meadow", "сайт"], ["Cedar Meadow", "новости"],
    ["BTS Architects", "инстаграм"], ["BTS Architects", "сайт"], ["BTS Architects", "новости"],
  ]) {
    const query = `"${name}" ${term}`;
    assert.ok(queries.includes(`${query} ${city}`), `city-specific query retained: ${query}`);
    assert.ok(queries.includes(query), `no-city query retained: ${query}`);
  }
  assert.ok(queries.includes('site:korter.kz "Cedar Meadow" Астана'), "Korter catalogue query is reached by bounded continuation after project intent queries");
  assert.ok(queries.includes('site:kn.kz "Cedar Meadow" Астана'), "KN catalogue query is reached by bounded continuation after project intent queries");
  assert.ok(queries.indexOf('site:korter.kz "Cedar Meadow" Астана') < queries.indexOf('"BTS Architects" инстаграм Астана'),
    "catalogue queries enter the bounded prefix without dropping developer intent queries");
  assert.ok(discovered.records.length > 0, "the last bounded search page returns its source-checked candidate");
});

test("identity-poor Korter cards are fetched and semantically checked while conflicting catalogue hits stay rejected", async t => {
  const previousUrl = process.env.SEARXNG_URL;
  process.env.SEARXNG_URL = "http://searxng.test";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = previousUrl;
  });
  const cardUrl = "https://korter.kz/%D0%B6%D0%BA-cedar-meadow";
  const foreignUrl = "https://kn.kz/zhilye-kompleksy/almaty/cedar-meadow";
  const foreignCityUrl = "https://kn.kz/zhilye-kompleksy/almaty/other-project";
  const countryUrl = "https://korter.kz/%D0%B6%D0%BA-national-residential-project";
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const query = url.searchParams.get("q") ?? "";
    queries.push(query);
    const results = query.startsWith("site:korter.kz")
      ? [{ url: cardUrl, title: "Жилой комплекс", content: "Новый проект от застройщика." },
        { url: foreignUrl, title: "Cedar Meadow", content: "Cedar Meadow — жилой комплекс в Алматы." },
        { url: foreignCityUrl, title: "Жилой комплекс", content: "Новый проект в Алматы." },
        { url: countryUrl, title: "Жилой комплекс", content: "Новый проект в Казахстане." }]
      : [];
    return new Response(JSON.stringify({ results }), { headers: { "content-type": "application/json" } });
  });
  const pageHttp = fixture({ pages: {
    [cardUrl]: { body: "<title>Cedar Meadow</title><main>Cedar Meadow — жилой комплекс в Астане.</main>" },
  } }).http;
  const context: ConnectorContext = { http: pageHttp, searxngUrl: "http://searxng.test",
    settings: { maxQueries: 1, maxLandingPages: 1, maxLinkedPages: 0 } };
  let discovered = await publicWebSearchAdapter.discover({ target }, context);
  const records = [...discovered.records];
  while (discovered.nextCursor) {
    discovered = await publicWebSearchAdapter.discover({ target, cursor: discovered.nextCursor }, context);
    records.push(...discovered.records);
  }
  assert.ok(queries.includes('site:korter.kz "Cedar Meadow" Астана'), "ordinary bounded discovery reaches the city-specific catalogue query");
  assert.ok(records.some(record => record.url === cardUrl), "the short-snippet Korter project card is retained and fetched");
  assert.equal(records.some(record => record.url === foreignUrl), false, "an explicit conflicting city remains rejected");
  assert.equal(records.some(record => record.url === foreignCityUrl), false, "an explicit conflicting city stays rejected even without the target project name in the snippet");
  assert.equal(records.some(record => record.url === countryUrl), true, "a country mention alone is not treated as a conflicting city");
  const record = records.find(candidate => candidate.url === cardUrl)!;
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(record, context), context);
  assert.equal(normalized.metadata.textOrigin, "fetched_document", "candidate semantics use the fetched page rather than the search snippet");
  assert.match(normalized.text, /Cedar Meadow.*Астан/u);
  assert.equal(normalized.identity?.status, "ambiguous", "the sparse fixture lacks enough project identity to claim a match");
  assert.equal(normalized.identity?.subject, null);
});


test("a SearXNG configuration error does not enable WARP on later queries", async t => {
  const previousExecutable = process.env.DDGS_PYTHON_EXECUTABLE;
  process.env.DDGS_PYTHON_EXECUTABLE = "/bin/false";
  t.after(() => {
    if (previousExecutable === undefined) delete process.env.DDGS_PYTHON_EXECUTABLE;
    else process.env.DDGS_PYTHON_EXECUTABLE = previousExecutable;
  });
  const context: ConnectorContext = {
    http: fixture({}).http, searxngUrl: "http://user:password@searxng.test", searxngWarpEngines: ["bing-warp"],
    settings: { maxQueries: 2, maxLandingPages: 0 },
  };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(discovered.records.length, 0);
  assert.ok(discovered.coverage.limitations.some(value => value.startsWith("searxng: needs_configuration")));
  assert.equal(discovered.coverage.limitations.some(value => value.startsWith("searxng-warp:")), false);
});


test("Instagram profile HTML yields only observed canonical post candidates with partial inventory provenance", async t => {
  const profile = "https://www.instagram.com/an.groups/";
  const html = '<title>AN GROUPS</title><a href="/an.groups/reel/Dd8h2pksDI3/">Clip</a>'
    + '<a href="/reel/Dd8h2pksDI3/">Same post</a><a href="/an.groups/p/Carousel123/">Carousel</a>'
    + '<a href="/another/reel/Foreign123/">Other account</a><a href="/stories/an.groups/">Stories</a>';
  const f = fixture({ pages: { [profile]: { body: html } } });
  const instagramCookiesFile = process.env.INSTAGRAM_COOKIES_FILE;
  process.env.INSTAGRAM_COOKIES_FILE = "";
  t.after(() => {
    if (instagramCookiesFile === undefined) delete process.env.INSTAGRAM_COOKIES_FILE;
    else process.env.INSTAGRAM_COOKIES_FILE = instagramCookiesFile;
  });
  const discovered = await publicWebSearchAdapter.discover({ url: profile, target, limit: 20 }, {
    http: f.http, permissions: { automatedCollection: true, aiUse: true },
    settings: { maxLandingPages: 1, maxLinkedPages: 0 },
    extractMaterial: async () => { throw new Error("Profile URL inventory must not invoke a model"); },
  });
  assert.equal(discovered.access.status, "available");
  const posts = discovered.records.filter(record => record.data?.linkRelation === "instagram_post");
  assert.deepEqual(posts.map(record => record.url), [
    "https://www.instagram.com/reel/Dd8h2pksDI3/", "https://www.instagram.com/p/Carousel123/",
  ]);
  for (const post of posts) {
    assert.deepEqual(post.data?.profileInventory, { sourceUrl: profile, rawHash: sha256(Buffer.from(html)),
      complete: false, pagination: "not_acquired", stories: "not_acquired" });
    assert.equal(post.data?.discoveredOn, profile);
    assert.equal(post.data?.linkRelation, "instagram_post");
    assert.match(String(post.data?.linkLocator), /^html:a:\d+$/u);
    const chain = post.data?.discoveryChain as { sourceUrl: string; locator: string; quote: string; url: string }[];
    assert.ok(chain.some(link => link.sourceUrl === profile && link.locator === post.data?.linkLocator
      && link.url === post.url && link.quote));
  }
  assert.deepEqual(f.requests.map(request => request.url), [profile]);
});

function pdf(text: string): Uint8Array {
  const content = `BT /F1 12 Tf 36 760 Td (${text.replace(/[\\()]/gu, "\\$&")}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];
  let value = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(value)); value += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(value);
  value += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(value);
}

test("public search resumes the saved inventory beyond two landings and reaches the fourth page's brochure", async () => {
  const urls = Array.from({ length: 4 }, (_, index) => `https://example.com/project-${index}`);
  const brochure = "https://example.com/asyltas-brochure.pdf";
  const { http, requests } = fixture({
    duckduckgo: () => lite(urls.map(url => ({ url, title: "Cedar Meadow Astana", description: projectText }))),
    pages: Object.fromEntries(urls.map((url, index) => [url, index === 2
      ? { access: { status: "forbidden", message: "Publisher block", httpStatus: 403, checkedAt: fetchedAt } }
      : { body: `<title>Cedar Meadow Astana</title><main><h1>Cedar Meadow</h1><p>${projectText}</p>${index === 3 ? `<a href="${brochure}">Презентация ЖК</a>` : ""}</main>` }])),
  });
  const snapshots = new Map<string, unknown>();
  const context: ConnectorContext = { http, settings: { maxQueries: 1 },
    async saveDiscoveryContinuation(value) {
      const serialized = JSON.stringify(value);
      const key = `private/aa/${sha256(serialized)}`;
      snapshots.set(key, JSON.parse(serialized));
      return key;
    },
    async loadDiscoveryContinuation(key) { return snapshots.get(key); },
  };
  const first = await publicWebSearchAdapter.discover({ target, limit: 15 }, context);
  assert.equal(first.access.status, "available");
  assert.deepEqual(first.records.map(record => record.url), urls.slice(0, 2));
  assert.ok(first.nextCursor);
  assert.ok(first.nextCursor.length < 4096);
  assert.equal(requests.filter(request => urls.includes(request.url)).length, 2);
  const second = await publicWebSearchAdapter.discover({ target, limit: 15, cursor: first.nextCursor }, context);
  assert.equal(second.access.status, "available");
  assert.ok(second.records.some(record => record.url === brochure), "The fourth organic landing exposes its literal brochure link");
  const blocked = second.records.find(record => record.url === urls[2]);
  assert.ok(blocked);
  assert.equal((blocked.data?.landingAccess as HttpResult["access"]).status, "forbidden");
  const fetched = await publicWebSearchAdapter.fetch(blocked, context);
  assert.equal(fetched.access.status, "forbidden");
  assert.equal(requests.filter(request => request.url === urls[2]).length, 1, "Persisted publisher block is not retried by fetch");
  assert.equal(requests.filter(request => new URL(request.url).hostname === "lite.duckduckgo.com").length, 1, "Landing continuation does not repeat the completed search");
  assert.ok(second.nextCursor, "Required query-family intents remain available after the saved landing inventory drains");
  const afterLanding = await publicWebSearchAdapter.discover({ target, limit: 15, cursor: second.nextCursor }, context);
  assert.equal(requests.filter(request => new URL(request.url).hostname === "lite.duckduckgo.com").length, 2, "The next intent starts only after saved landing work is emitted");
  assert.ok(afterLanding.nextCursor, "Remaining required intents keep the continuation actionable");
  const wrongTarget = await publicWebSearchAdapter.discover({ target: { projectName: "Different", city: "Astana" }, cursor: first.nextCursor }, context);
  assert.equal(wrongTarget.access.status, "error");
});

test("a local landing budget stop remains pending and is fetched on continuation", async () => {
  const urls = ["https://example.com/first", "https://example.com/pending"];
  const base = fixture({ duckduckgo: () => lite(urls.map(url => ({ url, title: "Cedar Meadow Astana", description: projectText }))),
    pages: Object.fromEntries(urls.map(url => [url, { body: `<h1>Cedar Meadow Astana</h1><p>${projectText}</p>` }])) });
  let stopped = false;
  const http: HttpClient = { async request(url, options) {
    if (url === urls[1] && !stopped) {
      stopped = true;
      return { access: { status: "no_coverage", message: "Local pass request budget exhausted", checkedAt: fetchedAt } };
    }
    return base.http.request(url, options);
  } };
  const context = { http, settings: { maxQueries: 1 } };
  const first = await publicWebSearchAdapter.discover({ target }, context);
  assert.deepEqual(first.records.map(record => record.url), [urls[0]]);
  assert.ok(first.nextCursor);
  const second = await publicWebSearchAdapter.discover({ target, cursor: first.nextCursor }, context);
  assert.deepEqual(second.records.map(record => record.url), [urls[1]]);
  assert.ok(second.records[0]?.document);
  assert.ok(second.nextCursor, "Required query-family intents continue after the pending landing is fetched");
  assert.equal(base.requests.filter(request => new URL(request.url).hostname === "lite.duckduckgo.com").length, 1, "Landing continuation does not repeat its search");
  const afterLanding = await publicWebSearchAdapter.discover({ target, cursor: second.nextCursor }, context);
  assert.equal(base.requests.filter(request => new URL(request.url).hostname === "lite.duckduckgo.com").length, 2, "Further query intents resume once the saved landing is emitted");
  assert.ok(afterLanding.nextCursor, "More required intents remain after one bounded query");
  assert.equal(base.requests.filter(request => request.url === urls[0]).length, 1);
});

// Reduced, authored fixture of the observed collection/record structure, not a saved publisher page.
function cmsProjectPage(options: { layoutHtml?: string; developerUrl?: string; author?: boolean } = {}): string {
  const layouts = options.layoutHtml ?? `<div id="layout-one" data-record-type="396"><div>Количество комнат</div><div>от 38,6 м²</div><div>3 кв. 2026 года</div><div>Срок сдачи</div></div>
    <div id="layout-two" data-record-type="396"><div>Количество комнат</div><div>от 58,3 м²</div><div>3 кв. 2026 года</div><div>Срок сдачи</div></div>`;
  return `<title>Cedar Meadow | Astana</title>${options.author ? '<meta name="author" content="Actual Publisher">' : ""}
    <div data-hook="blocks-collection-content-node" id="collection">
      <div id="hero" data-record-type="396"><h1>Cedar Meadow</h1><p>Cedar Meadow in Astana is a residential project with shared pedestrian courtyards.</p></div>
      <div id="characteristics" data-record-type="396"><div><div>16 этажей</div><div>Срок сдачи 4 кв. 2026 года</div><div>жилой комплекс бизнес-класса</div></div></div>
      <div id="location" data-record-type="396"><h2>Локация</h2><div>Astana, ул. Сауран, 17</div><p>Пешеходные маршруты соединяют дом и общественные пространства.</p></div>
      <div id="layouts" data-record-type="396"><h2>Просторные планировки</h2></div>${layouts}
      <div id="amenities" data-record-type="396"><h2>Благоустройство</h2><div>Коммерческие помещения на 1 этаже</div></div>
      <div id="contacts" data-record-type="396"><h2>Контакты</h2><div>Офис продаж</div><div>ул. Сауран, 99</div>
        ${options.developerUrl ? `<a href="${options.developerUrl}">О застройщике</a>` : ""}</div>
    </div>`;
}

// Reduced organic structure and opaque redirect shape observed in real Google
// search; fixtures intentionally change publisher text/Location independently.
const googleOpaqueHref = "/goto?url=CAESVAHrOzAVGUqQim2kGHgPs6m5CYnYdnhiTyTACRpprrpow6sOKt--fGI1zgBDiYxe2SAFbx727Xf_8CavA-xxLfuDGe9TiM3ecFhvlvTMhIXFk0HHCA";
function capturedGoogle(html: string, access: HttpResult["access"] = availableAccess): BrowserBridge {
  return { securityPolicy: "public-network-only", async capture(input) {
    return { finalUrl: input.url, html, capturedAt: fetchedAt, verifiedFilters: {}, access };
  } };
}

test("opaque Google organic links resolve the acquired destination, preserve failures and feed the existing developer/file pipeline", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const share = "https://drive.google.com/file/d/AbCdEfGhIjKlMnOpQrStUvWxYz012345/view?usp=sharing";
  const exported = "https://drive.google.com/uc?export=download&id=AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  const goto = `https://www.google.com${googleOpaqueHref}`;
  const rendered = `<title>Google Search</title><main id="search"><div id="rso"><div class="MjjYud"><div class="tF2Cxc">
    <div class="yuRUbf"><div class="b8lM7"><a class="zReHs" href="${googleOpaqueHref}"><h3>Cedar Meadow | Astana</h3>
      <cite>https://displayed-only.example.org/not-the-page</cite></a></div></div><div class="VwiC3b">${projectText}</div>
    </div></div></div></main>`;
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const landing = received(projectUrl, cmsProjectPage({ developerUrl: corporateUrl }));
    landing.document!.requestedUrl = goto;
    const { http, requests } = fixture({ duckduckgo: () => ({ access: { status: "rate_limited", message: "HTTP 429", httpStatus: 429, checkedAt: fetchedAt, retryAfterSeconds: 120 } }),
      pages: { [goto]: landing, [corporateUrl]: { body: `<title>Company</title><main><h1>О компании</h1><p>ТОО «Northern Habitat».</p><a href="${share}">Презентация о компании</a></main>` },
        [exported]: { body: pdf("Corporate portfolio, not a project permit."), type: "application/octet-stream" } } });
    const context: ConnectorContext = { http, browser: capturedGoogle(rendered), permissions: { automatedCollection: true }, settings: { maxQueries: 1 } };
    const discovered = await adapter.discover({ target, limit: 40 }, context);
    assert.equal(discovered.access.status, "available");
    assert.deepEqual(discovered.records.map(record => record.url), [projectUrl, corporateUrl, share]);
    assert.equal(requests.filter(request => request.url === goto).length, 1);
    assert.equal(requests.some(request => request.url === projectUrl || request.url.includes("displayed-only")), false,
      "The actual redirect body is reused; neither cite synthesis nor a second publisher acquisition occurs");
    assert.equal(requests.filter(request => request.url === corporateUrl).length, 1);
    const parent = discovered.records.find(record => record.url === projectUrl)!;
    assert.equal(parent.document, landing.document);
    const attempts = parent.data!.searchAttempts as { provider: string; access: HttpResult["access"] }[];
    assert.deepEqual(attempts.map(attempt => attempt.provider), ["duckduckgo-lite", "bing-rss", "seznam", "google-web"]);
    assert.equal(attempts[0]!.access.retryAfterSeconds, 120);
    const normalized = await adapter.normalize(await adapter.fetch(parent, context), context);
    assert.equal(normalized.identity?.status, "matched");
    assert.equal(normalized.metadata.textOrigin, "fetched_document");
    assert.equal(normalized.metadata.indexSnippetsAreEvidence, false);
    const refs = normalized.metadata.searchReferences as { provider: string; discoveredHref: string; destinationResolution: string; title: string; description: string }[];
    assert.equal(refs[0]!.provider, "google-web"); assert.equal(refs[0]!.discoveredHref, googleOpaqueHref);
    assert.equal(refs[0]!.destinationResolution, "http-redirect"); assert.equal(refs[0]!.description, projectText);
    const candidate = discovered.records.find(record => record.url === share)!;
    assert.equal(candidate.document, undefined, "A published brochure link is still only a candidate until the file transport runs");
    const document = await adapter.fetch(candidate, context);
    assert.equal(document.access.status, "available"); assert.equal(document.document?.contentType, "application/pdf");
    assert.equal(requests.filter(request => request.url === exported).length, 1);
    const brochure = await adapter.normalize(document, context);
    assert.match(brochure.text, /Corporate portfolio/u); assert.notEqual(brochure.identity?.status, "matched");
    assert.equal(brochure.metadata.discoveredOn, corporateUrl); assert.equal(brochure.metadata.rawPublicDisplay, false);
  }
});

test("Google titles and snippets cannot confer identity on a mismatching acquired redirect landing", async () => {
  const goto = `https://www.google.com${googleOpaqueHref}`;
  const { http, requests } = fixture({ pages: { [goto]: received(projectUrl, "<title>Other House | Almaty</title><main>Other House in Алматы. Разрешение 09.09.2025.</main>") } });
  const context: ConnectorContext = { http, browser: capturedGoogle(`<main id="search"><div id="rso"><div class="MjjYud">
    <a href="${googleOpaqueHref}"><h3>Cedar Meadow | Astana</h3></a><div class="VwiC3b">${projectText} Разрешение 02.10.2026.</div>
    </div></div></main>`), permissions: { automatedCollection: true }, settings: { maxQueries: 1 } };
  const discovery = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(discovery.records.length, 1);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovery.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "unrelated"); assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.dates.length, 0); assert.equal(normalized.metadata.publicProjection, undefined);
  assert.doesNotMatch(normalized.text, /Cedar Meadow|Сауран|02\.10\.2026/u);
  assert.equal(requests.filter(request => request.url === projectUrl).length, 0);
});

test("Google organic extraction ignores ads, trackers, account prompts and unsafe links rather than inferring a cite URL", async () => {
  const decoded = "https://publisher.example.org/project?id=42";
  const { http, requests } = fixture({});
  const context: ConnectorContext = { http, browser: capturedGoogle(`<main id="search"><div id="rso">
    <div id="tads"><a href="https://sponsored.example.org/"><h3>Paid project</h3></a></div>
    <div class="MjjYud"><a href="/aclk?adurl=https://ad.example.org/"><h3>Ad click</h3></a></div>
    <div class="MjjYud"><a href="https://accounts.google.com/ServiceLogin"><h3>Sign in</h3></a></div>
    <div class="MjjYud"><a href="javascript:alert(1)"><h3>Script</h3></a></div>
    <div class="MjjYud"><a href="http://127.0.0.1/secret"><h3>Private address</h3></a></div>
    <div class="MjjYud"><a href="https://googleadservices.com/pagead/aclk"><h3>Tracker</h3></a></div>
    <div class="MjjYud"><a href="/url?q=${encodeURIComponent(decoded)}"><h3>Actual heading</h3><cite>https://cite-only.example.org/fake</cite></a>
      <div class="VwiC3b">Actual snippet.</div></div>
    </div></main>`), permissions: { automatedCollection: true }, settings: { maxQueries: 1 } };
  const discovery = await publicWebSearchAdapter.discover({ query: "arbitrary project" }, context);
  assert.equal(discovery.access.status, "available");
  assert.deepEqual(discovery.records.map(record => record.url), [decoded]);
  assert.equal(discovery.records[0]!.document, undefined);
  assert.equal(requests.some(request => !["lite.duckduckgo.com", "www.bing.com", "search.seznam.cz"].includes(new URL(request.url).hostname)), false);
  const search = discovery.records[0]!.data!.webSearch as { references: { title: string; description: string }[] };
  assert.equal(search.references[0]!.title, "Actual heading"); assert.equal(search.references[0]!.description, "Actual snippet.");
});

test("unresolved opaque Google links remain unavailable even when a convincing cite is displayed, without retrying the provider", async () => {
  const goto = `https://www.google.com${googleOpaqueHref}`;
  const { http, requests } = fixture({ pages: { [goto]: received(goto, "<title>Google Search</title><main>JavaScript shell only</main>") } });
  let captures = 0;
  const browser = capturedGoogle(`<main id="search"><div id="rso"><div class="MjjYud">
    <a href="${googleOpaqueHref}"><h3>Cedar Meadow | Astana</h3><cite>${projectUrl}</cite></a><div class="VwiC3b">${projectText}</div>
    </div></div></main>`);
  const context: ConnectorContext = { http, browser: { ...browser, async capture(input) { captures += 1; return browser.capture(input); } },
    permissions: { automatedCollection: true }, settings: { maxQueries: 2 } };
  const discovery = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(discovery.access.status, "needs_user_action"); assert.deepEqual(discovery.records, []);
  assert.equal(discovery.coverage.complete, false); assert.match(discovery.access.message, /неполон/iu);
  assert.equal(captures, 1); assert.equal(requests.filter(request => request.url === goto).length, 1);
  assert.equal(requests.some(request => request.url === projectUrl), false);
});

test("Google CAPTCHA, consent and unknown markup are unavailable; only a recognized empty state means no candidates", async () => {
  for (const [html, status] of [
    ['<title>Google</title><form id="captcha-form"><div>Our systems have detected unusual traffic from your computer network.</div></form>', "needs_user_action"],
    ['<title>Google</title><form action="https://consent.google.com/save"><p>Before you continue to Google, cookies</p></form>', "needs_user_action"],
    ["<title>Google Search</title><main>JavaScript required; no recognized headings.</main>", "error"],
    ['<main id="search"><div id="topstuff">Your search - project - did not match any documents.</div></main>', "no_coverage"],
  ] as const) {
    const { http } = fixture({});
    const discovery = await projectDocumentsAdapter.discover({ target }, { http, browser: capturedGoogle(html),
      permissions: { automatedCollection: true }, settings: { maxQueries: 1 } });
    assert.equal(discovery.access.status, status, html); assert.deepEqual(discovery.records, []);
  }
});

test("Google internal error pages cannot become either organic candidates or verified empty results", async () => {
  for (const finalUrl of ["chrome-error://chromewebdata/", "about:blank", "https://127.0.0.1/search"]) {
    const { http } = fixture({});
    const captured = capturedGoogle('<main id="search"><div id="topstuff">Your search - project - did not match any documents.</div></main>');
    const browser: BrowserBridge = { ...captured, async capture(input) { return { ...await captured.capture(input), finalUrl }; } };
    const discovery = await publicWebSearchAdapter.discover({ target }, { http, browser,
      permissions: { automatedCollection: true }, settings: { maxQueries: 1 } });
    assert.equal(discovery.access.status, "error");
    assert.match(discovery.access.message, /google_navigation/);
    assert.doesNotMatch(discovery.access.message, /Only HTTP\(S\)/);
    assert.deepEqual(discovery.records, []);
    assert.equal(discovery.coverage.complete, false);
  }
});

test("a rate-limited Google capture remains an incomplete failure and is never retried within discovery", async () => {
  const { http, requests } = fixture({});
  const blocked = capturedGoogle("", { status: "rate_limited", message: "Source returned HTTP 429", httpStatus: 429, retryAfterSeconds: 120, checkedAt: fetchedAt });
  let captures = 0;
  const discovery = await publicWebSearchAdapter.discover({ target }, { http,
    browser: { ...blocked, async capture(input) { captures += 1; return blocked.capture(input); } },
    permissions: { automatedCollection: true }, settings: { maxQueries: 2 } });
  assert.equal(discovery.access.status, "rate_limited"); assert.equal(discovery.access.retryAfterSeconds, 120);
  assert.equal(captures, 1); assert.deepEqual(discovery.records, []); assert.equal(discovery.coverage.complete, false);
  assert.ok(discovery.coverage.limitations.some(value => value.includes("google-web: rate_limited")));
  assert.equal(requests.some(request => new URL(request.url).hostname.endsWith("google.com")), false);
});

test("public web deduplicates arbitrary project URLs while retaining actual Lite discovery provenance, not index documents", async () => {
  const { http, requests } = fixture({ duckduckgo: () => lite([
    { url: `${projectUrl}?utm_source=search`, title: "Cedar Meadow in Astana", description: projectText },
    { url: `${projectUrl}#gallery`, title: "Cedar Meadow", description: projectText },
  ]) });
  const discovered = await publicWebSearchAdapter.discover({ target, limit: 40 }, { http });
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => record.url), [projectUrl]);
  assert.equal(discovered.records[0]!.document, undefined, "Search-index markup is never passed off as a fetched project page");
  assert.deepEqual(discovered.records[0]!.data?.target, target);
  const search = discovered.records[0]!.data!.webSearch as { state: string; references: {
    provider: string; indexUrl: string; locator: string; query: string; title: string; description: string; discoveredAt: string;
  }[] };
  assert.equal(search.state, "candidate");
  assert.ok(search.references.length > 1, "Deduplication retains the real discovery URLs/locators for each hit");
  for (const reference of search.references) {
    assert.equal(reference.provider, "duckduckgo-lite");
    assert.equal(reference.indexUrl, "https://lite.duckduckgo.com/lite/");
    assert.match(reference.locator, /^html:a\.result-link:\d+$/u);
    assert.equal(reference.description, projectText);
    assert.equal(reference.title, "Cedar Meadow in Astana");
    assert.equal(reference.discoveredAt, fetchedAt);
    assert.ok(requests.some(request => request.url === reference.indexUrl &&
      new URLSearchParams(String(request.options?.body)).get("q") === reference.query),
      "A retained query comes from the actual POST body, not an invented URL query parameter");
  }
});

test("empty or irrelevant Bing RSS falls back to recognizable keyless Seznam results and fetches the actual target", async () => {
  const { http, requests } = fixture({ bing: () => rss([{ url: "https://example.org/hotel", title: "Unrelated hotel in Rome" }]),
    seznam: () => seznam([{ url: projectUrl, title: "Cedar Meadow — Astana", description: projectText }]),
    pages: { [projectUrl]: { body: `<title>Cedar Meadow</title><main>${projectText}</main>` } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => record.url), [projectUrl]);
  const fetched = await publicWebSearchAdapter.fetch(discovered.records[0]!, context);
  assert.equal(fetched.document?.url, projectUrl);
  assert.equal(requests.at(-1)?.url, projectUrl);
  assert.ok(requests.at(-1)?.options?.acceptedMediaTypes?.includes("application/pdf"));
  const normalized = await publicWebSearchAdapter.normalize(fetched, context);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  assert.equal(normalized.metadata.textOrigin, "fetched_document");
  assert.equal(normalized.metadata.indexSnippetsAreEvidence, false);
  assert.match(String(normalized.metadata.indexUrl), /^https:\/\/search\.seznam\.cz\/\?q=/u);
  assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
});

test("Seznam missing-word controls cannot manufacture Riverside identity from the observed unrelated result", async () => {
  const unrelatedUrl = "https://mk.wikipedia.org/wiki/%D0%A8%D0%BA%D0%BE%D0%B4%D0%B0_%D0%88%D0%B5%D1%82%D0%B8";
  const description = "С. Квасини, Чешка Оскемен, Казахстан (Азиа Авто) с. Соломоново, Украина (Еурокар) Нижни, Русија (ГАЗ)";
  // Structure and controls captured from Riverside "Оскемен", not a domain-specific exclusion.
  const html = `<title>Riverside "Оскемен" – Seznam.cz</title><form><input name="q" value='Riverside "Оскемен"'></form>
    <div data-e-b-z="main"><div data-e-b-n="lUmocn~x"><div class="cfb4f6">
      <h3><a data-e-a="heading" href="${unrelatedUrl}"><span>Шкода Јети — Википедија</span></a></h3>
      <div><a data-e-a="reference" href="${unrelatedUrl}">mk.wikipedia.org/wiki/шкода_јети</a></div>
      <div data-e-b-n="meZggUn"><div class="c8774a"><div><div class="e69e8d"><span>${description}</span></div></div></div>
        <div class="c68d3c" data-e-b-n="dZmmZeX-tflTm"><span>Neobsahuje <span class="aa1c49">riverside</span></span><span>Musí obsahovat <a data-e-a="missing-word" href="/?q=%22riverside%22+%22%D0%9E%D1%81%D0%BA%D0%B5%D0%BC%D0%B5%D0%BD%22&amp;thru=missingWord">riverside</a></span></div>
      </div></div></div></div>`;
  const { http, requests } = fixture({ seznam: () => html });
  const context = { http, settings: { maxQueries: 1 } };
  const global = await publicWebSearchAdapter.discover({ query: 'Riverside "Оскемен"' }, context);
  assert.equal(global.access.status, "available", "Untargeted collection can still retain the actual index result");
  assert.deepEqual(global.records.map(record => record.url), [unrelatedUrl]);
  const search = global.records[0]!.data!.webSearch as { references: { title: string; description: string; query: string; indexUrl: string; locator: string }[] };
  assert.equal(search.references[0]!.title, "Шкода Јети — Википедија");
  assert.equal(search.references[0]!.description, description);
  assert.doesNotMatch(search.references[0]!.description, /riverside|Neobsahuje|Musí obsahovat|wikipedia/iu);
  assert.equal(search.references[0]!.query, 'Riverside "Оскемен"');
  assert.equal(new URL(search.references[0]!.indexUrl).searchParams.get("q"), 'Riverside "Оскемен"');
  assert.equal(search.references[0]!.locator, "html:h3:a[data-e-a=heading]:0");
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const discovered = await adapter.discover({ query: "Riverside", target: { projectId: "riverside", projectName: "Riverside", city: "Оскемен" } }, context);
    assert.equal(discovered.access.status, "no_coverage");
    assert.deepEqual(discovered.records, []);
    assert.equal(discovered.coverage.complete, false);
  }
  assert.equal(requests.some(request => request.url === unrelatedUrl), false);
});

test("Seznam retains relevant and genuinely ambiguous named candidates, not explicitly conflicting index hits", async () => {
  const namedTarget: SourceTarget = { projectId: "riverside", projectName: "Riverside", city: "Оскемен" };
  const relevantUrl = "https://example.org/projects/riverside";
  const ambiguousUrl = "https://example.org/projects/riverside-candidate";
  const { http } = fixture({ seznam: () => seznam([
    { url: relevantUrl, title: "Riverside", description: "Riverside в Оскемене — жилой комплекс." },
    { url: ambiguousUrl, title: "Riverside", description: "Riverside — жилой комплекс. Город и адрес не указаны." },
    { url: "https://example.org/projects/other-city", title: "Riverside", description: "Riverside в Алматы." },
  ]), pages: {
    [relevantUrl]: { body: "<title>Riverside</title><main>Riverside в Оскемене — жилой комплекс.</main>" },
    [ambiguousUrl]: { body: "<title>Riverside</title><main>Riverside — жилой комплекс. Город и адрес не указаны.</main>" },
  } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target: namedTarget }, context);
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(discovered.records.map(record => record.url), [relevantUrl, ambiguousUrl]);
  const normalized = await Promise.all(discovered.records.map(async record => publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(record, context), context)));
  assert.equal(normalized[0]!.identity?.status, "matched");
  assert.deepEqual(normalized[0]!.identity?.subject, { type: "project", id: namedTarget.projectId });
  assert.equal(normalized[1]!.identity?.status, "ambiguous");
  assert.equal(normalized[1]!.identity?.subject, null);
  assert.ok(normalized[1]!.identity?.evidence.length);
  assert.ok(normalized.every(record => record.metadata.textOrigin === "fetched_document" && Array.isArray(record.metadata.searchReferences)));
});

test("both adapters search company-only legal names and BINs without requiring any residential project name", async () => {
  const companyTarget: SourceTarget = { companyId: "company-northern", city: "Astana", companies: [target.companies![0]!],
    developerNames: ["ТОО «Northern Habitat»"], bins: ["240140001234"] };
  const url = "https://example.com/about-company";
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http } = fixture({ bing: () => rss([{ url, title: "Northern Habitat", description: "БИН 240140001234" }]),
      pages: { [url]: { body: "<title>Компания</title><main>ТОО «Northern Habitat», БИН 240140001234. Astana.</main>" } } });
    const discovered = await adapter.discover({ target: companyTarget }, { http });
    assert.equal(discovered.access.status, "available");
    const normalized = await adapter.normalize(await adapter.fetch(discovered.records[0]!, { http }), { http });
    assert.equal(normalized.identity?.status, "matched");
    assert.deepEqual(normalized.identity?.subject, { type: "company", id: companyTarget.companyId });
    assert.ok(normalized.participants.some(participant => participant.bin === "240140001234"));
  }
});

test("recognized empty indexes leave document coverage incomplete without establishing absence", async () => {
  const { http } = fixture({});
  const discovered = await projectDocumentsAdapter.discover({ target }, { http });
  assert.equal(discovered.access.status, "no_coverage");
  assert.equal(discovered.coverage.complete, false);
});

test("an indexed PDF is actually requested and parsed; its index snippet and date never become document facts", async () => {
  const url = "https://example.com/files/permit.pdf";
  const pdfTarget: SourceTarget = { projectId: "project-other", projectName: "Cedar Meadow", city: "Astana" };
  const { http, requests } = fixture({ bing: () => rss([{ url, title: "Cedar Meadow in Astana — permit", description: "Indexed only: cancelled on 09.09.2025", date: "Tue, 09 Sep 2025 12:00:00 GMT" }]),
    pages: { [url]: { type: "application/pdf", body: pdf("Cedar Meadow in Astana. Permit issued 02.10.2026. Actual PDF body.") } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovery = await projectDocumentsAdapter.discover({ target: pdfTarget }, context);
  assert.equal(requests.some(request => request.url === url), false, "Discovery queues the real PDF, not fabricated PDF text");
  const fetched = await projectDocumentsAdapter.fetch(discovery.records[0]!, context);
  assert.equal(requests.at(-1)?.url, url);
  assert.equal(fetched.document?.contentType, "application/pdf");
  const normalized = await projectDocumentsAdapter.normalize(fetched, context);
  assert.match(normalized.text, /Actual PDF body/u);
  assert.doesNotMatch(normalized.text, /Indexed only|cancelled|2025/u);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.kind, "document");
  const sourceDates = normalized.metadata.unscopedMentionedDates as typeof normalized.dates;
  assert.equal(sourceDates.find(date => date.value === "2026-10-02")?.provenance.sourceUrl, url);
  assert.equal(sourceDates.find(date => date.value === "2026-10-02")?.provenance.page, 1);
  assert.equal(normalized.dates.some(date => date.value === "2026-10-02"), false,
    "A date in a separate unscoped sentence remains source metadata, not a confirmed project date");
  assert.equal(normalized.dates.some(date => date.value.includes("2025")), false);
  assert.equal(normalized.provenance[0]?.sourceUrl, url);
  const refs = normalized.metadata.searchReferences as { indexUrl: string; indexPublishedRaw: string }[];
  assert.match(refs[0]!.indexUrl, /^https:\/\/www\.bing\.com\/search\?/u);
  assert.match(refs[0]!.indexPublishedRaw, /2025/u);
});

test("document discovery inspects a bounded actual landing page, follows PDF embeds and preserves the discovery chain", async () => {
  const download = "https://example.com/download/42";
  const { http, requests } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
    pages: { [projectUrl]: { body: `<main>${projectText}<object type="application/pdf" data="/download/42" title="Разрешение на строительство"></object></main>` },
      [download]: { type: "application/octet-stream", body: pdf("Cedar Meadow in Astana. Permit dated 02.10.2026.") } } });
  const context = { http, settings: { maxQueries: 1, maxLandingPages: 1 } };
  const discovered = await projectDocumentsAdapter.discover({ target: { projectId: "cedar", projectName: "Cedar Meadow", city: "Astana" } }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(requests.filter(request => request.url === projectUrl).length, 1);
  assert.equal(requests.some(request => request.url === download), false);
  const attachment = discovered.records.find(record => record.url === download)!;
  assert.ok(attachment);
  assert.equal(attachment.kind, "document");
  assert.equal(attachment.data?.discoveredOn, projectUrl);
  assert.match(String(attachment.data?.linkLocator), /document-embed/u);
  const normalized = await projectDocumentsAdapter.normalize(await projectDocumentsAdapter.fetch(attachment, context), context);
  assert.equal(requests.filter(request => request.url === download).length, 1);
  assert.match(normalized.text, /Permit dated 02.10.2026/u);
  assert.equal(normalized.metadata.discoveredOn, projectUrl);
  assert.equal(normalized.identity?.status, "matched");
  assert.match(String(normalized.metadata.indexUrl), /^https:\/\/www\.bing\.com\/search\?/u);
});

test("a convincing index snippet cannot confirm a mismatching or untitled fetched page", async () => {
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana, ул. Сауран, 17", description: `${projectText} Разрешение от 02.10.2026.` }]),
    pages: { [projectUrl]: { body: "<main>Другой жилой комплекс в Алматы, ул. Гагарина, 88. Дата 09.09.2025.</main>" } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "unrelated");
  assert.equal(normalized.identity?.subject, null);
  assert.doesNotMatch(normalized.title, /Cedar Meadow/u);
  assert.doesNotMatch(normalized.text, /Сауран|02\.10\.2026/u);
  assert.equal(normalized.dates.length, 0, "Unrelated source dates are retained separately, not bound to this project");
  assert.equal(normalized.metadata.publicProjection, undefined);
  assert.ok(Array.isArray(normalized.metadata.unscopedMentionedDates) && normalized.metadata.unscopedMentionedDates.length > 0);
});

test("nearby accommodation references remain candidates instead of confirming the landmark's own project page", async () => {
  const samples = [
    { name: "Abu Dhabi Plaza", url: "https://www.booking.com/hotel/kz/apartamenty-vozle-abu-dhabi-plaza-levyi-bereg.cs.html",
      title: "Апартаменты возле Abu dhabi plaza левый берег., Astana",
      body: "Апартаменты возле Abu Dhabi Plaza in Astana", repeatedReference: true },
    { name: "River Lantern", url: "https://example.org/apartments/river",
      title: "Apartments near River Lantern — Astana",
      body: "River Lantern in Astana", repeatedReference: true },
    { name: "Cedar Meadow", url: "https://example.org/apartments/cedar",
      title: "Apartment in Astana", body: "Apartments next to Cedar Meadow in Astana", repeatedReference: false },
    { name: "Cedar Meadow", url: "https://example.org/apartments/neighbor",
      title: "Квартира в Astana", body: "Квартира рядом с ЖК «Cedar Meadow» в Astana", repeatedReference: false },
  ];
  for (const [index, sample] of samples.entries()) {
    const referenceTarget: SourceTarget = { projectId: `landmark-${index}`, projectName: sample.name, city: "Astana" };
    const html = `<title>${sample.title}</title><main><h1>${sample.title}</h1>
      <p>${sample.body}, цена от 45 000 тг, ввод 02.10.2029, застройщик ТОО «Neighbor Host», БИН 250140009876.</p>
      ${sample.repeatedReference ? `<p>${sample.name} in Astana — local landmark.</p>` : ""}</main>`;
    const { http } = fixture({ bing: () => rss([{ url: sample.url, title: sample.title, description: sample.body }]), pages: { [sample.url]: { body: html } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ target: referenceTarget }, context);
    assert.equal(discovered.records.length, 1, "A geographic reference can remain a discoverable candidate");
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.identity?.status, "ambiguous");
    assert.equal(normalized.identity?.subject, null);
    assert.ok(normalized.identity?.reasons.some(reason => reason.includes("nearby landmark")));
    assert.match(normalized.text, /45 000|250140009876/u);
    assert.equal(normalized.participants.length, 0);
    assert.equal(normalized.dates.some(date => date.kind === "planned_completion"), false);
    assert.equal(normalized.metadata.publicProjection, undefined, "The neighboring property's price is not a target project price");
    const mentionedParticipants = normalized.metadata.unscopedMentionedParticipants;
    assert.ok(Array.isArray(mentionedParticipants));
    assert.ok(mentionedParticipants.some(participant => participant && typeof participant === "object" && "bin" in participant && participant.bin === "250140009876"));
    assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  }
});

test("a genuine project remains matched while its separate nearby-accommodation references do not supply project facts", async () => {
  const html = `<title>Cedar Meadow in Astana, near completion</title><main>
    <p>ЖК Cedar Meadow in Astana, ул. Сауран, 17, застройщик ТОО «Northern Habitat», БИН 240140001234, ввод 02.10.2027, стоимость м2 - от 695 000 тг.</p>
    <p>Apartments near Cedar Meadow in Astana, ул. Сауран, 17, цена от 19 000 тг, ввод 15.12.2031.</p></main>`;
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "matched", "A relational reference elsewhere must not blacklist the real project page");
  assert.ok(normalized.dates.some(date => date.kind === "planned_completion" && date.value === "2027-10-02"));
  assert.equal(normalized.dates.some(date => date.value === "2031-12-15"), false);
  const projection = normalized.metadata.publicProjection as { text: string };
  const commercial = JSON.parse(projection.text).commercial as { value: number }[];
  assert.ok(commercial.some(fact => fact.value === 695000));
  assert.equal(commercial.some(fact => fact.value === 19000), false);
});

test("same-name projects at another street/house or construction phase remain candidates", async () => {
  const variants: { target: SourceTarget; source: string }[] = [
    { target, source: "Cedar Meadow in Astana, ул. Кунаева, 12." },
    { target, source: "Cedar Meadow in Astana, ул. Сауран, 19." },
    { target: { ...target, projectName: "Cedar Meadow очередь 2", projectAliases: ["Cedar Meadow"] }, source: "Cedar Meadow очередь 1 in Astana, ул. Сауран, 17." },
  ];
  for (const variant of variants) {
    const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
      pages: { [projectUrl]: { body: `<title>Cedar Meadow</title><main>${variant.source}</main>` } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ target: variant.target }, context);
    assert.equal(discovered.records.length, 1);
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
    assert.notEqual(normalized.identity?.status, "matched");
    assert.equal(normalized.identity?.subject, null);
    assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  }
});

test("CAPTCHA and HTTP blocks are not converted into successful empty search coverage or retried", async () => {
  for (const block of ["captcha", "forbidden"] as const) {
    const denied: HttpResult = { access: { status: "forbidden", message: "HTTP 403", httpStatus: 403, checkedAt: fetchedAt } };
    const challenge = (url: string) => received(url, '<form id="challenge-form" action="//duckduckgo.com/anomaly.js" method="POST"><div data-testid="anomaly-modal"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div><div class="anomaly-modal__description">Please complete the following challenge to confirm this search was made by a human.</div></div></form>');
    const restricted = (_query: string, url: string) => block === "captcha" ? challenge(url) : denied;
    const { http, requests } = fixture({ duckduckgo: restricted, bing: restricted, seznam: restricted });
    const discovered = await publicWebSearchAdapter.discover({ target }, { http });
    assert.equal(discovered.access.status, block === "captcha" ? "needs_user_action" : "forbidden");
    assert.equal(discovered.records.length, 0);
    assert.equal(discovered.coverage.complete, false);
    assert.ok(requests.length > 0);
    assert.equal(new Set(requests.map(request => request.url)).size, requests.length,
      "Each blocked index is requested only once within the discovery");
    assert.match(discovered.access.message, /отсутствие.*не установлено/iu);
  }
});

test("successful alternate search retains primary-index failure evidence rather than hiding it", async () => {
  const { http } = fixture({ duckduckgo: () => ({ access: { status: "rate_limited", message: "HTTP 429", httpStatus: 429, checkedAt: fetchedAt, retryAfterSeconds: 120 } }),
    seznam: () => seznam([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]) });
  const discovered = await publicWebSearchAdapter.discover({ target }, { http, settings: { maxQueries: 1 } });
  assert.equal(discovered.access.status, "available");
  assert.ok(discovered.coverage.limitations.some(value => value.includes("duckduckgo-lite: rate_limited")));
  const attempts = discovered.records[0]!.data!.searchAttempts as { provider: string; access: { status: string; retryAfterSeconds?: number } }[];
  const primaryFailure = attempts.find(attempt => attempt.provider === "duckduckgo-lite");
  assert.equal(primaryFailure?.access.status, "rate_limited");
  assert.equal(primaryFailure?.access.retryAfterSeconds, 120);
  assert.ok(attempts.some(attempt => attempt.provider === "seznam" && attempt.access.status === "available"));
});

test("unrecognized search markup remains an error even when other indexes explicitly return empty results", async () => {
  for (const alternates of [
    {},
    { bing: () => "<title>Search</title><main>JavaScript required</main>",
      seznam: () => "<title>Changed Search</title><main>No recognized headings in this markup</main>" },
  ]) {
    const { http } = fixture({ duckduckgo: () => "<title>Search</title><main>JavaScript required</main>", ...alternates });
    const discovered = await projectDocumentsAdapter.discover({ target }, { http });
    assert.equal(discovered.access.status, "error");
    assert.equal(discovered.records.length, 0);
    assert.equal(discovered.coverage.complete, false);
    assert.ok(discovered.coverage.limitations.some(value => value.includes("duckduckgo-lite: error")));
  }
});

test("blocked target fetch exposes its real access state and cannot normalize the index snippet instead", async () => {
  const { http, requests } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
    pages: { [projectUrl]: { access: { status: "rate_limited", message: "HTTP 429", httpStatus: 429, checkedAt: fetchedAt } } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const fetched = await publicWebSearchAdapter.fetch(discovered.records[0]!, context);
  assert.equal(requests.filter(request => request.url === projectUrl).length, 1, "Fetch preserves the observed landing-page block rather than immediately retrying it");
  assert.equal(fetched.access.status, "rate_limited");
  assert.equal(fetched.document, undefined);
  await assert.rejects(publicWebSearchAdapter.normalize(fetched, context), /Cannot normalize source access state rate_limited/u);
});

test("source dates, authors, images and project/document links are extracted but full-text rights are not invented", async () => {
  const html = `<title>Cedar Meadow</title><meta name="author" content="Source Author"><meta property="og:image" content="https://example.com/images/cedar.jpg">
    <main><p>${projectText} Самый красивый дом! Телефон +7 777 111 22 33. ИИН 000101300001.</p>
    <p>Cedar Meadow in Astana, ул. Сауран, 17, стоимость м2 - от 695 000 тг. Первоначальный взнос: 30%.</p>
    <time itemprop="datePublished" datetime="2026-10-02">2 октября 2026</time><a href="/permits/current.pdf">Разрешение</a><a href="/projects/cedar-meadow/details">Страница проекта</a></main>`;
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
  const context: ConnectorContext = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.deepEqual(normalized.metadata.authors, ["Source Author"]);
  assert.ok(normalized.dates.some(date => date.kind === "published_at" && date.value === "2026-10-02" && date.provenance.sourceUrl === projectUrl));
  assert.ok(normalized.imageCandidates?.some(image => image.url === "https://example.com/images/cedar.jpg"));
  const documentLinks = normalized.metadata.documentLinks;
  const projectLinks = normalized.metadata.projectLinks;
  assert.ok(Array.isArray(documentLinks) && documentLinks.some(link => link && typeof link === "object" && "url" in link && link.url === "https://example.com/permits/current.pdf"));
  assert.ok(Array.isArray(projectLinks) && projectLinks.some(link => link && typeof link === "object" && "url" in link && typeof link.url === "string" && link.url.endsWith("/details")));
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.metadata.publisherRights, "not_confirmed");
  assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  const projection = normalized.metadata.publicProjection as { kind: string; text: string };
  assert.equal(projection.kind, "facts");
  assert.equal(normalized.metadata.publicFactsPermitted, true, "Useful source commercial/participant facts keep the existing factual projection");
  assert.doesNotMatch(projection.text, /Самый красивый дом|777 111|000101300001|Source Author/u);
  assert.ok(JSON.parse(projection.text).commercial.some((fact: { value: number; unit: string }) => fact.value === 695000 && fact.unit === "KZT/m2"));
});

test("a matched project on a multi-project page promotes only its scoped construction facts and retains the rest as source metadata", async () => {
  const html = `<title>Проекты компании</title><main>
    <section><h2>Cedar Meadow</h2><p>Cedar Meadow in Astana, ул. Сауран, 17, застройщик ТОО «Northern Habitat», БИН 240140001234, ввод 02.10.2027.</p></section>
    <section><h2>River Quarter in Astana</h2><p>Застройщик ТОО «Other Habitat», БИН 250140009876.</p>
    <p>Ввод <time datetime="2030-12-15">15.12.2030</time>, стоимость м2 - от 999 999 тг.</p></section></main>`;
  const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
  const context = { http, settings: { maxQueries: 1 } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  assert.equal(normalized.metadata.factScope, "matched_project_text_spans");
  assert.match(normalized.text, /River Quarter|Other Habitat|250140009876|15\.12\.2030/u);
  const ownDate = normalized.dates.find(date => date.kind === "planned_completion" && date.value === "2027-10-02");
  assert.ok(ownDate, "An explicitly target-scoped handover date remains usable");
  assert.ok(normalized.participants.some(participant => participant.role === "developer" && participant.bin === "240140001234"));
  assert.equal(normalized.dates.some(date => date.value === "2030-12-15"), false);
  assert.equal(normalized.participants.some(participant => participant.bin === "250140009876" || participant.name?.includes("Other Habitat")), false);
  const sourceDates = normalized.metadata.unscopedMentionedDates as typeof normalized.dates;
  const sourceParticipants = normalized.metadata.unscopedMentionedParticipants as typeof normalized.participants;
  assert.ok(sourceDates.some(date => date.kind === "planned_completion" && date.value === "2030-12-15"));
  assert.ok(sourceDates.some(date => date.kind === "source_date" && date.value === "2030-12-15"));
  assert.ok(sourceParticipants.some(participant => participant.role === "developer" && participant.bin === "250140009876"));
  assert.deepEqual(ownDate.provenance, sourceDates.find(date => date.kind === "planned_completion" && date.value === "2027-10-02")?.provenance,
    "Scoped extraction preserves the real source page and locator");
  const projection = normalized.metadata.publicProjection as { text: string };
  assert.doesNotMatch(projection.text, /Other Habitat|250140009876|2030-12-15|999999/u);
});

test("one fetched multi-project document keeps capture significance while each target receives only its own public facts", async () => {
  const other: SourceTarget = { projectId: "river-quarter", projectName: "River Quarter", city: "Astana", address: "ул. Туран, 9" };
  const html = `<title>Проекты компании</title><main>
    <p>Cedar Meadow in Astana, ул. Сауран, 17, застройщик ТОО «Northern Habitat», БИН 240140001234, плановый ввод 02.10.2027.</p>
    <p>River Quarter in Astana, ул. Туран, 9, застройщик ТОО «Other Habitat», БИН 250140009876, плановый ввод 15.12.2030.</p></main>`;
  const source = createSources().find(source => source.id === "public-web-search")!;
  const context = createConnectorContext(source);
  const document = received(projectUrl, html).document!;
  const normalize = (scope: SourceTarget, body = document.body) => publicWebSearchAdapter.normalize({
    access: { status: "available", message: "Same fetched source, different query", checkedAt: fetchedAt },
    record: { externalId: projectUrl, url: projectUrl, data: { target: scope } }, document: { ...document, body },
  }, context);
  const first = await normalize(target);
  const second = await normalize(other);
  assert.equal(first.identity?.status, "matched");
  assert.equal(second.identity?.status, "matched");
  assert.equal(first.rawHash, second.rawHash);
  assert.equal(first.significantHash, second.significantHash);
  assert.equal(first.text, second.text, "Changing the query target never rewrites the captured source text");
  const firstPublic = prepareSourcePublication(source, first);
  const secondPublic = prepareSourcePublication(source, second);
  assert.ok(firstPublic);
  assert.ok(secondPublic);
  assert.match(firstPublic.text, /240140001234/u);
  assert.match(firstPublic.text, /2027-10-02/u);
  assert.doesNotMatch(firstPublic.text, /250140009876|2030-12-15/u);
  assert.match(secondPublic.text, /250140009876/u);
  assert.match(secondPublic.text, /2030-12-15/u);
  assert.doesNotMatch(secondPublic.text, /240140001234|2027-10-02/u);
  const changed = await normalize(target, new TextEncoder().encode(html.replace("15.12.2030", "15.12.2031")));
  assert.notEqual(changed.rawHash, first.rawHash);
  assert.notEqual(changed.significantHash, first.significantHash, "A real change outside the current target's fact scope is still a source revision");
  assert.deepEqual(changed.dates, first.dates);
  assert.deepEqual(changed.participants, first.participants);
});

test("unqualified handover time is source_date, and only explicit publication/modification semantics determine document dates", async () => {
  const html = `<title>Даты проекта</title><main><p>${projectText}</p>
    <p>Планируемый ввод <time datetime="2028-12-01">01.12.2028</time></p>
    <time itemprop="datePublished" datetime="2026-10-02">Опубликовано</time>
    <time pubdate>03.10.2026</time>
    <time itemprop="dateModified" datetime="2026-10-04">Обновлено</time></main>`;
  const { http } = fixture({ pages: { [projectUrl]: { body: html } } });
  const discovered = await publicWebSearchAdapter.discover({ url: projectUrl }, { http });
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, { http }), { http });
  assert.ok(normalized.dates.some(date => date.value === "2028-12-01" && date.kind === "source_date"));
  assert.equal(normalized.dates.some(date => date.value === "2028-12-01" && date.kind === "published_at"), false);
  assert.ok(normalized.dates.some(date => date.value === "2026-10-02" && date.kind === "published_at"));
  assert.ok(normalized.dates.some(date => date.value === "2026-10-03" && date.kind === "published_at"));
  assert.ok(normalized.dates.some(date => date.value === "2026-10-04" && date.kind === "source_modified_at"));
  assert.equal(normalized.dates.some(date => date.value === "2026-10-04" && date.kind === "published_at"), false);
});

test("private target URLs are rejected before even an injected transport is called", async () => {
  let calls = 0;
  const http: HttpClient = { async request() { calls += 1; throw new Error("Must not request a private target"); } };
  const fetched = await publicWebSearchAdapter.fetch({ externalId: "private", url: "http://127.0.0.1/permit.pdf", kind: "document" }, { http });
  assert.equal(fetched.access.status, "error");
  assert.equal(calls, 0);
});

test("a full readable article remains available with ancillary contact and footer newsletter CAPTCHA widgets", async () => {
  const html = `<title>Cedar Meadow — project article</title><article><h1>Cedar Meadow in Astana</h1>
    <p>${projectText}</p><p>Подробное описание проекта и строительной площадки. Материал доступен целиком без отправки формы.</p>
    <form action="/contact"><label>Please verify that you are human before sending a message.</label><div class="g-recaptcha" data-sitekey="public-test-site-key"></div><button>Send</button></form>
    </article><footer><form action="/newsletter"><p>Confirm you are a human before subscribing.</p>
    <div for="captcha"><div class="g-recaptcha" data-sitekey="public-test-site-key"></div><small id="captcha"></small></div>
    <div class="submit-button-container"><button>Subscribe</button></div></form></footer>`;
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: { [projectUrl]: { body: html } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await adapter.discover({ target }, context);
    const record = discovered.records.find(candidate => candidate.url === projectUrl)!;
    assert.ok(record);
    const fetched = await adapter.fetch(record, context);
    assert.equal(fetched.access.status, "available", "An ancillary form widget is not an article access gate");
    assert.ok(fetched.document);
    const normalized = await adapter.normalize(fetched, context);
    assert.match(normalized.text, /Материал доступен целиком/u);
    assert.doesNotMatch(normalized.text, /verify that you are human|before subscribing/u);
    assert.equal(normalized.identity?.status, "matched");
  }
});

test("standalone CAPTCHA widgets and genuine challenge forms or visible gates remain unavailable without a bypass", async () => {
  const gates = [
    '<title>Access check</title><form><p>Please verify that you are human</p><div class="g-recaptcha"></div><small id="captcha"></small></form>',
    '<title>Continue</title><main><p>Please verify that you are human before accessing the page.</p><div class="g-recaptcha"></div></main>',
    `<title>Project article</title><article><p>${projectText}</p><form id="challenge-form"><div class="g-recaptcha"></div></form></article>`,
  ];
  for (const html of gates) {
    const { http } = fixture({ pages: { [projectUrl]: { body: html } } });
    const fetched = await publicWebSearchAdapter.fetch({ externalId: "access-gate", url: projectUrl, kind: "project" }, { http });
    assert.equal(fetched.access.status, "needs_user_action");
    assert.equal(fetched.document, undefined);
  }
});


test("quotation fallback requires an actual matched authored page, not source text or attribution invented from the index", async () => {
  const articleTarget: SourceTarget = { projectId: "article-cedar", projectName: "Cedar Meadow", city: "Astana" };
  for (const sample of [
    { title: "Cedar Meadow in Astana", opening: "Cedar Meadow is a residential project in Astana.", author: "", matched: true },
    { title: "Other development in London", opening: "An unrelated residential development in London includes flats and gardens.", author: "Source Author", matched: false },
  ]) {
    const paragraphs = "<p>Shared courtyards separate residential entrances from public pedestrian routes through landscaped spaces.</p>".repeat(14);
    const { http } = fixture({ bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
      pages: { [projectUrl]: { body: `<title>${sample.title}</title><meta name="author" content="${sample.author}"><article><p>${sample.opening}</p>${paragraphs}</article><time itemprop="dateModified" datetime="2022-05-12">12 May 2022</time>` } } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ target: articleTarget }, context);
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(discovered.records[0]!, context), context);
    assert.equal(normalized.identity?.status === "matched", sample.matched);
    assert.deepEqual(normalized.metadata.authors, sample.author ? [sample.author] : []);
    const projection = normalized.metadata.publicProjection;
    assert.ok(projection && typeof projection === "object" && "kind" in projection);
    assert.equal(projection.kind, "facts");
    assert.equal(normalized.metadata.publicFactsPermitted, true);
  }
});

test("domain-scoped discovery reaches the alternate index when the primary ignores its site restriction", async () => {
  const nativePost = "https://t.me/cedar_meadow/42";
  const { http } = fixture({
    bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]),
    seznam: () => seznam([
      { url: nativePost, title: "Cedar Meadow in Astana", description: projectText },
      { url: "https://t.me.evil.example/cedar_meadow/42", title: "Cedar Meadow in Astana", description: projectText },
    ]),
  });
  const result = await publicWebSearchAdapter.discover({ query: 'site:t.me "Cedar Meadow" Astana', target, domain: "t.me" }, { http, settings: { maxQueries: 1 } });
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records.map(record => record.url), [nativePost]);
  assert.equal(result.records[0]!.document, undefined);
});

test("a private or path-bearing search domain is rejected before networking", async () => {
  const { http, requests } = fixture({});
  for (const domain of ["127.0.0.1", "localhost", "t.me/channel"]) {
    const result = await publicWebSearchAdapter.discover({ query: "Cedar Meadow", domain }, { http });
    assert.equal(result.access.status, "needs_configuration");
    assert.deepEqual(result.records, []);
  }
  assert.deepEqual(requests, []);
});

test("whole-complex scope survives targetRecord, public-web normalization and retained-target parsing", async () => {
  const url = "https://kn.kz/zhilye-kompleksy/ust-kamenogorsk/renesans";
  const name = "ЖК Renesans в Усть-Каменогорске";
  const projectTarget: SourceTarget = { projectId: "renesans", projectName: 'МЖК "Renesans"', projectAliases: ["Renesans"],
    city: "Оскемен", address: "Эсенберлина, 20/1", developerNames: ['TOO "Elit Stroy group"'], projectScope: "whole_complex" };
  const record = targetRecord({ externalId: url, url, kind: "project" }, projectTarget);
  const document = received(url, `<html><head><title>${name}</title></head><body><h1>${name}</h1></body></html>`).document!;
  const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess, record, document });
  const persistedTarget = normalized.metadata.target as SourceTarget;
  assert.equal(persistedTarget.projectScope, "whole_complex");
  const retainedTarget = sourceTargetFromRecord(targetRecord(record, persistedTarget))!;
  assert.equal(retainedTarget.projectScope, "whole_complex");
  const catalogue = { provider: "kn", sourceUrl: url, name, developers: ["Elit Stroy Group"],
    nameProvenance: { sourceUrl: url, locator: "html:h1", quote: name },
    developerProvenance: [{ sourceUrl: url, locator: "html:.developer", quote: "Elit Stroy Group" }],
    provenance: { sourceUrl: url, locator: "html:[data-complex-map]" }, parts: [] };
  assert.equal(nativeCatalogueProjectAffiliation({ target: retainedTarget, sourceUrl: url, catalogue })?.status, "matched");
});

test("dedicated CMS pages publish source-backed project and layout claims, not simultaneous deadline revisions", async () => {
  const html = cmsProjectPage({ author: true });
  const document = received(projectUrl, html).document!;
  const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess, document,
    record: { externalId: projectUrl, url: projectUrl, data: { target } } });
  assert.equal(normalized.identity?.status, "matched");
  const facts = normalized.metadata.projectFacts as ProjectPageFact[];
  assert.ok(Array.isArray(facts) && facts.length);
  assert.ok(facts.some(fact => fact.kind === "floors" && fact.value === 16 && fact.unit === "floor" && fact.scope === "project"));
  assert.ok(facts.some(fact => fact.kind === "class" && fact.value === "business" && fact.provenance.quote === "жилой комплекс бизнес-класса"));
  assert.deepEqual(facts.filter(fact => fact.kind === "address").map(fact => fact.value), ["Astana, ул. Сауран, 17"]);
  assert.ok(facts.some(fact => fact.kind === "planned_completion" && fact.scope === "project" && fact.value === "2026-Q4" && fact.precision === "quarter"));
  const layoutClaims = facts.filter(fact => fact.kind === "planned_completion" && fact.scope === "apartment_layout");
  assert.equal(layoutClaims.length, 2, "Repeated layout claims retain each card's independent source locator");
  assert.ok(layoutClaims.every(fact => fact.value === "2026-Q3" && fact.provenance.quote === "3 кв. 2026"));
  assert.ok(layoutClaims.every(fact => fact.contextProvenance?.some(context => context.quote === "Срок сдачи") &&
    fact.contextProvenance.some(context => context.quote === "Просторные планировки")));
  assert.equal(normalized.dates.some(date => date.kind === "planned_completion"), false);
  for (const evidence of facts.flatMap(fact => [fact.provenance, ...(fact.contextProvenance ?? [])])) {
    assert.equal(evidence.sourceUrl, projectUrl);
    assert.match(evidence.locator, /^html:.*:element:\d+:text:offset:\d+-\d+$/u);
  }
  assert.equal(html.includes("Срок сдачи 3 кв. 2026"), false, "The parser must not manufacture a label/value quote");
  const projection = normalized.metadata.publicProjection as { kind: string; text: string; provenance: unknown[] };
  assert.equal(projection.kind, "facts", "Useful projectFacts must not be replaced by the authored-quotation fallback");
  assert.deepEqual(JSON.parse(projection.text).projectFacts, facts);
  assert.ok(projection.provenance.length >= facts.length);
  assert.doesNotMatch(projection.text, /Офис продаж|Сауран, 99|общественные пространства|Actual Publisher/u);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.equal(normalized.metadata.publisherRights, "not_confirmed");
  assert.equal(normalized.metadata.sourceDomainStatus, "not_verified_official");
  assert.equal(normalized.metadata.absenceEstablished, false);
  const source = createSources().find(source => source.id === "public-web-search")!;
  const publication = prepareSourcePublication({ ...source, config: { ...source.config, publicFacts: true, publicDisplay: false } }, normalized);
  assert.ok(publication);
  assert.deepEqual(JSON.parse(publication.text).projectFacts, facts);
});

test("dedicated inheritance requires actual title and primary h1 plus a non-article primary root", async () => {
  const content = "<h1>Cedar Meadow</h1><p>Cedar Meadow in Astana.</p><div>16 этажей</div>";
  const cases = [
    `<title>Cedar Meadow</title>${content}`,
    `<title>Cedar Meadow</title><article><main>${content}</main></article>`,
    `<title>Cedar Meadow</title><meta property="og:type" content="article"><main>${content}</main>`,
    `<title>Cedar Meadow</title><script type="application/ld+json">{"@type":"NewsArticle"}</script><main>${content}</main>`,
    `<title>Cedar Meadow</title><div itemscope itemtype="https://schema.org/NewsArticle"><main>${content}</main></div>`,
    `<title>Cedar Meadow — portfolio</title><main>${content}</main>`,
    `<title>Другой объект</title><meta property="og:title" content="Cedar Meadow"><main>${content}</main>`,
    `<meta property="og:title" content="Cedar Meadow"><main>${content}</main>`,
    `<title>Cedar Meadow</title><main>${content.replace("<h1>Cedar Meadow</h1>", "<h1>Другая башня</h1>")}</main>`,
    `<title>Cedar Meadow</title><main>${content}<h1>Other Residence</h1></main>`,
    `<title>Cedar Meadow</title><main>${content}<div class="project-card">Cedar Meadow</div><div class="project-card">Other Residence</div></main>`,
    `<title>Apartments near Cedar Meadow — Astana</title><main>${content}</main>`,
  ];
  for (const html of cases) {
    const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess, document: received(projectUrl, html).document!,
      record: { externalId: projectUrl, url: projectUrl, data: { target: { projectId: "cedar", projectName: "Cedar Meadow", city: "Astana" } } } });
    assert.equal(normalized.metadata.projectFacts, undefined, html);
  }
});

test("unknown sections, offices, nearby references, other projects and phases cannot inherit dedicated project facts", async () => {
  const html = `<title>Cedar Meadow | Astana</title><main><h1>Cedar Meadow</h1><p>Cedar Meadow in Astana.</p>
    <section><h2>Соседний объект</h2><div>88 этажей</div></section><div>77 этажей</div>
    <h2>Локация</h2><p>Astana, ул. Сауран, 17</p>
    <div>Офис продаж</div><p>Astana, ул. Сауран, 99</p><p>Срок сдачи 1 кв. 2032 года</p>
    <h2>Планировки</h2><div class="layout-card"><p>Очередь 2</p><p>4 кв. 2031 года</p><p>Срок сдачи</p></div>
    <h2>Планировки</h2><div class="layout-card"><p>ЖК «Other Residence»</p><p>2 кв. 2033 года</p><p>Срок сдачи</p></div>
    <h2>Планировки</h2><div class="layout-card"><p>Квартира рядом с Cedar Meadow</p><p>1 кв. 2034 года</p><p>Срок сдачи</p></div>
    <h2>Дополнительная информация</h2><div>66 этажей</div><p>Срок сдачи 4 кв. 2035 года</p></main>`;
  const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess, document: received(projectUrl, html).document!,
    record: { externalId: projectUrl, url: projectUrl, data: { target } } });
  assert.equal(normalized.identity?.status, "matched");
  const facts = normalized.metadata.projectFacts as ProjectPageFact[];
  assert.deepEqual(facts.map(fact => ({ kind: fact.kind, value: fact.value })), [{ kind: "address", value: "Astana, ул. Сауран, 17" }]);
});

test("completion pairs stay inside an unambiguous layout card; semantic dt/dd pairs remain independently signed", async () => {
  const layoutHtml = `<div id="ambiguous" data-record-type="396"><div>Количество комнат</div><div>2 кв. 2027 года</div><div>3 кв. 2027 года</div><div>Срок сдачи</div></div>
    <div id="value-only" data-record-type="396"><div>Количество комнат</div><div>4 кв. 2028 года</div></div>
    <div id="label-only" data-record-type="396"><div>Количество комнат</div><div>Срок сдачи</div></div>
    <div id="two-labels" data-record-type="396"><div>Количество комнат</div><div>4 кв. 2027 года</div><div>Срок сдачи</div><div>Дата ввода</div></div>
    <div id="semantic" data-record-type="396"><div class="layout-card"><dl><dt>Срок сдачи</dt><dd>2 кв. 2029 года</dd>
    <dt>Начало строительства</dt><dd>1 кв. 2025 года</dd></dl></div></div>
    <div id="phase-heading" data-record-type="396"><div>Очередь 2</div></div>
    <div id="phase-card" data-record-type="396"><div>Количество комнат</div><div>1 кв. 2030 года</div><div>Срок сдачи</div></div>`;
  const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess, document: received(projectUrl, cmsProjectPage({ layoutHtml })).document!,
    record: { externalId: projectUrl, url: projectUrl, data: { target } } });
  const facts = normalized.metadata.projectFacts as ProjectPageFact[];
  assert.deepEqual(facts.filter(fact => fact.scope === "apartment_layout").map(fact => fact.value), ["2029-Q2"]);
  assert.equal(normalized.dates.some(date => date.kind === "planned_completion"), false);
});

test("dedicated page facts vary with target without changing the same capture's source significance", async () => {
  const html = cmsProjectPage();
  const normalize = (scope: SourceTarget, body = html) => publicWebSearchAdapter.normalize({ access: availableAccess,
    document: received(projectUrl, body).document!, record: { externalId: projectUrl, url: projectUrl, data: { target: scope } } });
  const own = await normalize(target);
  const other = await normalize({ projectId: "different", projectName: "Other Residence", city: "Astana" });
  assert.ok(Array.isArray(own.metadata.projectFacts));
  assert.equal(other.metadata.projectFacts, undefined);
  assert.equal(own.rawHash, other.rawHash);
  assert.equal(own.significantHash, other.significantHash);
  assert.notEqual(own.normalizedHash, other.normalizedHash);
  const changed = await normalize(target, html.replaceAll("3 кв. 2026", "2 кв. 2026"));
  assert.notEqual(changed.significantHash, own.significantHash);
});

test("ordinary search consumes one source-backed developer root hop and discovers attachments without a portfolio recursion or invented PDF", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const anotherDeveloper = "https://another-developer.example.org/";
  const thirdHop = "https://third-hop.example.org/";
  const portfolio = "https://corporate.example.org/projects/other";
  const presentation = "https://drive.google.com/file/d/source-presentation/view";
  const presentationExport = "https://drive.google.com/uc?export=download&id=source-presentation";
  const download = "https://corporate.example.org/assets/42";
  const html = cmsProjectPage({ developerUrl: corporateUrl }).replace("О застройщике</a>", `О застройщике</a><a href="${anotherDeveloper}">Сайт застройщика</a>`);
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http, requests } = fixture({ duckduckgo: () => lite([
      { url: projectUrl, title: "Cedar Meadow in Astana", description: projectText },
      { url: corporateUrl, title: "Cedar Meadow — developer candidate in Astana", description: projectText },
    ]), pages: {
      [projectUrl]: { body: html },
      [corporateUrl]: { body: `<title>Компания</title><main><h1>О компании</h1><p>ТОО «Northern Habitat», БИН 240140001234.</p>
        <a href="${presentation}">Презентация</a><a href="${download}">Скачать</a><a href="${portfolio}">Другой проект</a><a href="${thirdHop}">О застройщике</a></main>` },
      [presentationExport]: { body: "<title>Document viewer</title><main>Only the HTML viewer was received, no binary document.</main>" },
    } });
    const context = { http, settings: { maxQueries: 1, maxLandingPages: 2 } };
    const discovered = await adapter.discover({ target, limit: 40 }, context);
    assert.equal(discovered.access.status, "available");
    assert.equal(requests.filter(request => request.url === projectUrl).length, 1);
    assert.equal(requests.filter(request => request.url === corporateUrl).length, 1);
    assert.equal(requests.some(request => [anotherDeveloper, thirdHop, portfolio, presentation, download].includes(request.url)), false);
    assert.equal(discovered.records.some(record => record.url === thirdHop || record.url === portfolio), false);
    const projectRecord = discovered.records.find(record => record.url === projectUrl)!;
    const project = await adapter.normalize(await adapter.fetch(projectRecord, context), context);
    const developerLinks = project.metadata.developerLinks as { selfIdentification?: SelfIdentification }[];
    assert.deepEqual(developerLinks.map(({ selfIdentification: _selfIdentification, ...link }) => link), [corporateUrl, anotherDeveloper].map((url, index) => ({ url, relation: "developer", status: "candidate",
      provenance: { sourceUrl: projectUrl, locator: `html:a:${index}`, quote: index ? "Сайт застройщика" : "О застройщике" } })));
    assert.deepEqual(project.participants, [], "A developer hostname is not a company or a source-declared participant");
    assert.equal(project.metadata.sourceDomainStatus, "not_verified_official");
    const corporateRecord = discovered.records.find(record => record.url === corporateUrl)!;
    assert.ok(corporateRecord.document, "The corporate page is actually fetched, not just exposed as unused link metadata");
    const corporate = await adapter.normalize(await adapter.fetch(corporateRecord, context), context);
    assert.equal(corporate.identity, undefined, "The separately preserved publisher capture never inherits project query identity");
    assert.deepEqual(corporate.participants, []);
    assert.equal(corporate.metadata.publisherIdentificationOnly, true);
    assert.equal(corporate.metadata.target, null);
    const identification = developerLinks[0]!.selfIdentification!;
    assert.equal(identification.name, "ТОО «Northern Habitat»");
    assert.equal(identification.bin, "240140001234");
    assert.equal(identification.provenance.sourceUrl, corporateUrl);
    assert.equal(identification.provenance.quote, identification.name);
    assert.match(identification.provenance.locator, /^html:element:\d+:text:offset:0-\d+$/u);
    assert.equal(identification.rawHash, corporate.rawHash);
    assert.equal(identification.fetchedAt, corporate.fetchedAt);
    assert.equal(identification.requestedUrl, corporateUrl);
    assert.deepEqual(corporate.metadata.selfIdentification, identification);
    assert.equal(developerLinks[1]!.selfIdentification, undefined, "Only the actual fetched corporate hop supplies self-identification");
    assert.equal(corporate.metadata.projectFacts, undefined);
    for (const url of [presentation, download]) {
      const attachment = discovered.records.find(record => record.url === url)!;
      assert.equal(attachment.kind, "document");
      assert.equal(attachment.document, undefined, "A link is a candidate, not proof that a PDF or attachment was downloaded");
      assert.equal(attachment.data?.discoveredOn, corporateUrl);
      const chain = attachment.data?.discoveryChain as { sourceUrl: string; locator: string; quote: string; relation: string; status: string }[];
      assert.deepEqual(chain.map(link => [link.sourceUrl, link.relation, link.status]), [[projectUrl, "developer", "candidate"], [corporateUrl, "document", "candidate"]]);
      assert.ok(chain.every(link => link.locator && link.quote));
    }
    const preview = await adapter.fetch(discovered.records.find(record => record.url === presentation)!, context);
    assert.equal(preview.access.status, "needs_user_action");
    assert.equal(preview.document, undefined, "A viewer is not a successfully captured document or fabricated PDF");
    assert.ok(requests.some(request => request.url === presentationExport && request.options?.documentMaxBytes === MAX_DOCUMENT_BYTES));
    await assert.rejects(adapter.normalize(preview, context), /Cannot normalize source access state/);
  }
});

test("generic public Drive anchors download real octet-stream PDFs while retaining share and parent evidence, never inheriting project facts", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const share = "https://drive.google.com/file/d/AbCdEfGhIjKlMnOpQrStUvWxYz012345/view?usp=sharing";
  const exported = "https://drive.google.com/uc?export=download&id=AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  const finalUrl = "https://drive.usercontent.google.com/download?id=AbCdEfGhIjKlMnOpQrStUvWxYz012345&export=download";
  const original = pdf("Corporate portfolio. Past commercial projects; not a project permit.");
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http, requests } = fixture({ pages: {
      [projectUrl]: { body: cmsProjectPage({ developerUrl: corporateUrl }) },
      [corporateUrl]: { body: `<title>Company</title><main>Company portfolio<a href="${share}">Portfolio</a></main>` },
      [exported]: received(finalUrl, original, "application/octet-stream"),
    } });
    const context = { http, settings: { maxQueries: 1 } };
    const discovery = await adapter.discover({ url: projectUrl, target }, context);
    const candidate = discovery.records.find(record => record.url === share)!;
    assert.ok(candidate, "A legitimate Drive file-share route is recognized without a PDF suffix or document-keyword anchor");
    assert.equal(candidate.document, undefined);
    const fetched = await adapter.fetch(candidate, context);
    assert.equal(fetched.access.status, "available");
    assert.equal(fetched.record.url, share); assert.equal(fetched.document?.requestedUrl, share);
    assert.equal(fetched.document?.url, finalUrl); assert.equal(fetched.document?.contentType, "application/pdf");
    assert.equal(fetched.document?.body, original);
    const download = requests.find(request => request.url === exported)!;
    assert.ok(download); assert.equal(download.options?.documentMaxBytes, MAX_DOCUMENT_BYTES);
    assert.equal(download.options?.limits?.maxBytes, 16 * 1024 * 1024);
    assert.equal(requests.some(request => request.url === share), false, "No viewer download, cookies or alternate downloader is needed");
    const normalized = await adapter.normalize(fetched, context);
    assert.equal(normalized.kind, "document"); assert.match(normalized.text, /Corporate portfolio/);
    assert.equal(normalized.metadata.requestedUrl, share); assert.equal(normalized.metadata.finalUrl, finalUrl);
    assert.equal(normalized.metadata.discoveredOn, corporateUrl); assert.equal(normalized.metadata.linkText, "Portfolio");
    assert.deepEqual(normalized.metadata.target, target);
    const chain = normalized.metadata.discoveryChain as { sourceUrl: string; url: string; relation: string }[];
    assert.deepEqual(chain.map(link => [link.sourceUrl, link.url, link.relation]), [[projectUrl, corporateUrl, "developer"], [corporateUrl, share, "document"]]);
    assert.notEqual(normalized.identity?.status, "matched", "Corporate marketing is not a permit for the parent project");
    assert.equal(normalized.metadata.projectFacts, undefined); assert.equal(normalized.metadata.rawPublicDisplay, false);
  }
});

test("retained PDF captures decode the original filename header before creating a normalized title", async () => {
  const url = "https://example.com/documents/project-booklet.pdf";
  const originalName = "Каталог Северныи\u0306 берег.pdf";
  const expectedName = originalName.normalize("NFC");
  const wireName = Buffer.from(originalName, "utf8").toString("latin1");
  const disposition = `attachment; filename="${wireName}"`;
  const document = { ...received(url, pdf(projectText), "application/pdf").document!,
    filename: wireName, headers: { "content-disposition": disposition } };
  const context: ConnectorContext = { http: { async request() { throw new Error("The retained PDF must not be downloaded again"); } } };
  const fetched = await publicWebSearchAdapter.fetch({ externalId: "retained-pdf-name", url, kind: "document", document }, context);
  const normalized = await publicWebSearchAdapter.normalize(fetched, context);
  assert.equal(normalized.title, expectedName);
  assert.equal(normalized.metadata.filename, expectedName);
});

test("Drive export viewer, login, CAPTCHA and mislabeled HTML never become captured PDFs, including retained viewer snapshots", async () => {
  const share = "https://drive.google.com/file/d/ZyXwVuTsRqPoNmLkJiHgFeDcBa543210/view";
  const exported = "https://drive.google.com/uc?export=download&id=ZyXwVuTsRqPoNmLkJiHgFeDcBa543210";
  for (const [body, type, status] of [
    ["<title>Document viewer</title><main>Preview only.</main>", "text/html", "needs_user_action"],
    ["<title>Sign in</title><form><input type='password'></form>", "text/html", "needs_authentication"],
    ["<title>CAPTCHA</title><form id='challenge-form'></form>", "text/html", "needs_user_action"],
    ["<html><title>Sign in</title></html>", "application/pdf", "needs_user_action"],
  ]) {
    const { http } = fixture({ pages: { [exported]: { body: body!, type: type! } } });
    for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
      const record = { externalId: share, url: share, kind: "document" as const };
      const response = await adapter.fetch(record, { http });
      assert.equal(response.access.status, status); assert.equal(response.document, undefined);
      const cached = await adapter.fetch({ ...record, document: received(share, body!, type!).document }, { http });
      assert.notEqual(cached.access.status, "available"); assert.equal(cached.document, undefined);
    }
  }
});


test("developer candidates remain unfollowed on non-dedicated pages and retain actual landing failures", async () => {
  const corporateUrl = "https://corporate.example.org/";
  for (const dedicated of [false, true]) {
    const html = dedicated ? cmsProjectPage({ developerUrl: corporateUrl }) :
      `<title>Cedar Meadow | Astana</title><article><h1>Cedar Meadow</h1><p>Cedar Meadow in Astana.</p><a href="${corporateUrl}">О застройщике</a></article>`;
    const { http, requests } = fixture({ duckduckgo: () => ({ access: { status: "rate_limited", checkedAt: fetchedAt, message: "HTTP 429", httpStatus: 429 } }),
      bing: () => rss([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]), pages: {
        [projectUrl]: { body: html }, [corporateUrl]: { access: { status: "forbidden", checkedAt: fetchedAt, message: "HTTP 403", httpStatus: 403 } },
      } });
    const discovered = await publicWebSearchAdapter.discover({ target }, { http, settings: { maxQueries: 1, maxLandingPages: 1 } });
    assert.equal(discovered.access.status, "available");
    assert.equal(requests.some(request => request.url === corporateUrl), dedicated);
    assert.ok(discovered.coverage.limitations.some(message => message.includes("duckduckgo-lite: rate_limited")));
    assert.equal(discovered.coverage.limitations.some(message => message.includes(`${corporateUrl}: forbidden`)), dedicated);
    assert.ok(Array.isArray(discovered.records[0]?.data?.searchAttempts));
  }
});

test("a developer hop checkpoints only its publisher legal name, separately cited from the actual parent anchor", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const corporateHtml = `<title>Компания</title><main><h1>О компании</h1>
    <section class="project-card"><p>ЖК «Other Park»: застройщик ТОО «Portfolio Builder».</p></section></main>
    <footer><p id="publisher">© 2026 ТОО «Northern Habitat»; person@example.test, +7 777 123 45 67</p>
    <p>Оператор персональных данных ТОО «Privacy Operator».</p></footer>`;
  const { http, requests } = fixture({ pages: { [projectUrl]: { body: cmsProjectPage({ developerUrl: corporateUrl }) }, [corporateUrl]: { body: corporateHtml } } });
  const context = { http };
  const discovered = await publicWebSearchAdapter.discover({ url: projectUrl, target, limit: 40 }, context);
  const parent = discovered.records.find(record => record.url === projectUrl)!;
  const corporate = discovered.records.find(record => record.url === corporateUrl)!;
  const observations = parent.data!.developerLinks as { selfIdentification?: SelfIdentification }[];
  assert.equal(observations[0]!.selfIdentification?.name, "ТОО «Northern Habitat»", "The observation exists before persistence serializes discovery records");
  assert.equal(corporate.data?.target, undefined);
  assert.equal(corporate.data?.publisherIdentificationOnly, true);
  const replay = { ...parent, document: undefined, data: JSON.parse(JSON.stringify(parent.data)) as typeof parent.data };
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(replay, context), context);
  const links = normalized.metadata.developerLinks as { url: string; provenance: Provenance; selfIdentification: SelfIdentification }[];
  assert.equal(links[0]!.url, corporateUrl);
  assert.deepEqual(links[0]!.provenance, { sourceUrl: projectUrl, locator: "html:a:0", quote: "О застройщике" });
  assert.equal(links[0]!.selfIdentification.bin, null);
  assert.equal(links[0]!.selfIdentification.provenance.sourceUrl, corporateUrl);
  assert.equal(links[0]!.selfIdentification.provenance.quote, "ТОО «Northern Habitat»");
  assert.match(links[0]!.selfIdentification.provenance.locator, /^html:element:\d+:text:offset:7-\d+$/u);
  assert.doesNotMatch(JSON.stringify(links), /Privacy Operator|Portfolio Builder|person@|777|©/u);
  assert.deepEqual(normalized.participants, []);
  assert.deepEqual(normalized.metadata.namedParticipants, []);
  assert.doesNotMatch(JSON.stringify(normalized.metadata.publicProjection), /Northern Habitat|Privacy Operator|Portfolio Builder/u,
    "The separate corporate name is not presented as a name/role assertion in the project page");
  assert.equal(requests.filter(request => request.url === corporateUrl).length, 1, "Normalizing a saved observation never follows another hop");
  const company = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(corporate, context), context);
  assert.deepEqual(company.metadata.selfIdentification, links[0]!.selfIdentification);
  assert.equal(company.rawHash, links[0]!.selfIdentification.rawHash);
  assert.equal(company.metadata.publicProjection, undefined, "Publisher-only captures do not project arbitrary portfolio or contact facts");
});

test("developer self-identification is retained only for an unchanged real anchor", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const html = cmsProjectPage({ developerUrl: corporateUrl });
  const { http } = fixture({ pages: { [projectUrl]: { body: html }, [corporateUrl]: { body: '<footer><p>© ТОО «Northern Habitat»</p></footer>' } } });
  const found = await publicWebSearchAdapter.discover({ url: projectUrl, target }, { http });
  const parent = found.records.find(record => record.url === projectUrl)!;
  const changed = received(projectUrl, html.replace("О застройщике</a>", "О девелопере</a>"));
  const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess, record: parent, document: changed.document! });
  const links = normalized.metadata.developerLinks as { provenance: Provenance; selfIdentification?: SelfIdentification }[];
  assert.equal(links[0]!.provenance.quote, "О девелопере");
  assert.equal(links[0]!.selfIdentification, undefined);
});

test("privacy operators, site implementers, portfolio mentions and competing publisher names never identify the developer hop", async () => {
  const corporateUrl = "https://corporate.example.org/";
  for (const body of [
    '<footer><p>Оператор персональных данных: ТОО «Privacy Operator».</p></footer>',
    '<footer><div><p>Оператор персональных данных</p><p>ТОО «Privacy Operator»</p></div></footer>',
    '<footer><div><p>Оператор персональных данных</p><p>© ТОО «Privacy Operator»</p></div></footer>',
    '<footer><div>Оператор персональных данных<div><p>© ТОО «Privacy Operator»</p></div></div></footer>',
    '<footer><div><p>Сайт разработан</p><p>© ТОО «Website Agency»</p></div></footer>',
    '<footer><p>ТОО «Contact Company»; person@example.test, +7 777 123 45 67</p></footer>',
    '<footer><div><p>Отдел продаж</p><p>ТОО «Sales Company»</p></div></footer>',
    '<footer><div><p>Контакты</p><p>ТОО «Contact Company»</p></div></footer>',
    '<footer><p>© ТОО «First Publisher»</p><p>© ТОО «Second Publisher»</p></footer>',
    '<main><h1>Наши проекты</h1><p>ЖК «Other Park», застройщик ТОО «Portfolio Builder».</p></main>',
    '<footer><p>Сайт разработан ТОО «Website Agency».</p></footer>',
    '<footer><p>Оператор персональных данных <span itemprop="legalName">ТОО «Privacy Operator»</span>.</p></footer>',
    '<main><h1>О компании</h1><p>Наш партнер ТОО «Partner Company».</p></main>',
    '<main><h1>О компании</h1><section><h2>Наши проекты</h2><p>ТОО «Portfolio Builder»</p></section></main>',
    '<footer><section><h2>Политика конфиденциальности</h2><p>ТОО «Privacy Operator»</p></section></footer>',
  ]) {
    const { http } = fixture({ pages: { [projectUrl]: { body: cmsProjectPage({ developerUrl: corporateUrl }) }, [corporateUrl]: { body } } });
    const found = await publicWebSearchAdapter.discover({ url: projectUrl, target, limit: 40 }, { http });
    const parent = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === projectUrl)!, { http }));
    const links = parent.metadata.developerLinks as { selfIdentification?: SelfIdentification }[];
    assert.equal(links[0]!.selfIdentification, undefined, body);
    const corporate = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === corporateUrl)!, { http }));
    assert.equal(corporate.metadata.selfIdentification, undefined, body);
    assert.deepEqual(corporate.participants, [], body);
  }
});

test("unrelated privacy navigation does not hide an explicit footer publisher", async () => {
  const corporateUrl = "https://corporate.example.org/";
  for (const publisher of [
    '<a href="/privacy">Политика конфиденциальности</a><p>© ТОО «Northern Habitat»</p>',
    '<p><a href="/privacy">Политика конфиденциальности</a></p><p>© ТОО «Northern Habitat»</p>',
    '<nav><a href="/privacy">Privacy policy</a></nav><p>© ТОО «Northern Habitat»</p>',
    '<p>© ТОО «Northern Habitat» <a href="/privacy">Политика конфиденциальности</a></p>',
    '<p>ТОО «Northern Habitat»</p><a href="/privacy">Политика конфиденциальности</a>',
  ]) {
    const body = `<title>Компания</title><main><h1>Компания</h1></main><footer><div>${publisher}</div>
      <div><p>Оператор персональных данных</p><p>ТОО «Privacy Operator»</p></div></footer>`;
    const { http } = fixture({ pages: { [projectUrl]: { body: cmsProjectPage({ developerUrl: corporateUrl }) }, [corporateUrl]: { body } } });
    const found = await publicWebSearchAdapter.discover({ url: projectUrl, target }, { http });
    const parent = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === projectUrl)!, { http }));
    const company = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === corporateUrl)!, { http }));
    const identification = (parent.metadata.developerLinks as { selfIdentification: SelfIdentification }[])[0]!.selfIdentification;
    assert.equal(identification.name, "ТОО «Northern Habitat»", publisher);
    assert.deepEqual(company.metadata.selfIdentification, identification);
    assert.deepEqual(company.participants, []);
    assert.equal(company.metadata.publicProjection, undefined);
  }
});

test("exact corporate byte revisions keep named claims coherent with immutable capture selection", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const state = emptyState("production");
  const demo = createDemoData();
  const project = structuredClone(demo.projects[0]!);
  Object.assign(project, { id: target.projectId, participants: [], companyId: null, redirectedTo: null });
  state.projects.push(project);
  const root = createJobInState(state, { kind: "discovery", key: "corporate-capture-request", payload: { operation: "research-request", projectId: project.id } });
  const child = createJobInState(state, { kind: "discovery", key: "corporate-capture-source", sourceId: "public-web-search", payload: { operation: "research-source", researchRequestId: root.id } });
  // Mirror ingestion's immutable significant-hash deduplication, then exercise
  // the real consumer against those selected material/source captures.
  const preserve = (normalized: NormalizedSourceRecord) => {
    let material = state.materials.find(material => material.url === normalized.url);
    if (!material) {
      material = { ...structuredClone(demo.materials[0]!), id: `capture-${state.materials.length}`, url: normalized.url, sourceId: normalized.sourceId, links: [], metadata: {}, versions: [] };
      state.materials.push(material);
    }
    let source = state.sourceVersions.find(source => source.url === normalized.url && source.significantHash === normalized.significantHash);
    if (!source) {
      source = { id: `source-${state.sourceVersions.length}`, sourceRecordId: material.id, sourceId: normalized.sourceId, externalId: normalized.externalId, url: normalized.url,
        rawHash: normalized.rawHash, significantHash: normalized.significantHash, normalizedHash: normalized.normalizedHash, storageKey: null, publicStorageKey: null, contentType: "text/html", byteLength: 0,
        fetchedAt: normalized.fetchedAt, sourceCreatedAt: UNKNOWN_DATE, publishedAt: UNKNOWN_DATE, sourceModifiedAt: UNKNOWN_DATE, status: "available", metadata: structuredClone(normalized.metadata) };
      state.sourceVersions.push(source);
    }
    let version = material.versions.find(version => version.sourceVersionId === source!.id && version.extractionVersion === normalized.parserVersion);
    if (!version) {
      version = { ...structuredClone(demo.materials[0]!.versions[0]!), id: `${material.id}-v${material.versions.length}`, sourceVersionId: source.id, extractionVersion: normalized.parserVersion,
        rawHash: normalized.rawHash, significantHash: normalized.significantHash, text: normalized.text, metadata: structuredClone(normalized.metadata), fragments: [] };
      material.versions.push(version);
    }
    material.currentVersionId = version.id;
    applySourceIdentity(state, material, normalized, target);
    return { material, version, source };
  };
  const html = '<title>Компания</title><main><h1>Компания</h1></main><footer><p>© ТОО «Northern Habitat»</p></footer><script>tracking = 1</script>';
  const captures = [];
  let previousClaim: NamedCompanyClaim | undefined;
  for (const body of [html, html.replace("Northern Habitat", "New Habitat"), html.replace("tracking = 1", "tracking = 2")]) {
    const { http } = fixture({ pages: { [projectUrl]: { body: cmsProjectPage({ developerUrl: corporateUrl }) }, [corporateUrl]: { body } } });
    const found = await publicWebSearchAdapter.discover({ url: projectUrl, target }, { http });
    const parent = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === projectUrl)!, { http }));
    const companyRecord = found.records.find(record => record.url === corporateUrl)!;
    const company = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(companyRecord, { http }));
    const parentCapture = preserve(parent);
    preserve(company);
    observeNamedCompanies(state, parent, target, { requestId: root.id, sourceJobId: child.id }, parentCapture.material.id, parentCapture.source.id);
    const claim = namedCompanyClaims(child).find(claim => claim.selfIdentification?.rawHash === company.rawHash)!;
    assert.ok(claim);
    assert.equal(currentNamedCompanyClaim(state, root.id, claim), true);
    if (previousClaim) assert.equal(currentNamedCompanyClaim(state, root.id, previousClaim), false, "Another selected corporate original cannot validate an older observation");
    const recaptured = structuredClone(companyRecord.document!);
    recaptured.fetchedAt = "2026-10-16T13:00:00Z";
    const repeated = await publicWebSearchAdapter.normalize({ access: availableAccess, record: { ...companyRecord, data: { ...companyRecord.data, target: { ...target, projectId: "another-project" } } }, document: recaptured });
    assert.equal(repeated.rawHash, company.rawHash);
    assert.equal(repeated.significantHash, company.significantHash, "Fetch time and query metadata are not corporate source changes");
    captures.push({ parent, company });
    previousClaim = claim;
  }
  assert.deepEqual(captures.map(capture => (capture.company.metadata.selfIdentification as SelfIdentification).name),
    ["ТОО «Northern Habitat»", "ТОО «New Habitat»", "ТОО «Northern Habitat»"]);
  assert.equal(new Set(captures.map(capture => capture.company.text)).size, 1, "Only stripped footer/script bytes changed");
  assert.equal(new Set(captures.map(capture => capture.company.significantHash)).size, 3, "Even tracking-only raw revisions need distinct corporate originals");
  assert.equal(new Set(captures.map(capture => capture.parent.significantHash)).size, 1, "Corporate recapture is not a parent source revision");
  const corporate = state.materials.find(material => material.url === corporateUrl)!;
  assert.equal(corporate.versions.length, 3);
  for (const version of corporate.versions) {
    const identification = version.metadata!.selfIdentification as SelfIdentification;
    assert.equal(version.rawHash, identification.rawHash);
    assert.equal(state.sourceVersions.find(source => source.id === version.sourceVersionId)!.rawHash, identification.rawHash);
  }
});

test("redirected corporate observations retain both actual capture origin and original developer href", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const finalUrl = "https://corporate.example.org/about";
  const redirected = received(finalUrl, '<footer><p>© ТОО «Northern Habitat»</p></footer>');
  redirected.document!.requestedUrl = corporateUrl;
  const { http } = fixture({ pages: { [projectUrl]: { body: cmsProjectPage({ developerUrl: corporateUrl }) }, [corporateUrl]: redirected } });
  const found = await publicWebSearchAdapter.discover({ url: projectUrl, target, limit: 40 }, { http });
  const parent = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === projectUrl)!, { http }));
  const link = (parent.metadata.developerLinks as { url: string; selfIdentification: SelfIdentification }[])[0]!;
  assert.equal(link.url, corporateUrl);
  assert.equal(link.selfIdentification.provenance.sourceUrl, finalUrl);
  assert.equal(link.selfIdentification.requestedUrl, corporateUrl);
  const corporate = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records.find(record => record.url === corporateUrl)!, { http }));
  assert.equal(corporate.url, finalUrl);
  assert.deepEqual(corporate.metadata.selfIdentification, link.selfIdentification);
});

test("public-web exposes a target row's exact named participant without borrowing a nearby role or private prose", async () => {
  const scope: SourceTarget = { projectId: "project-viva", projectName: "Viva Park", city: "Оскемен" };
  const html = `<title>Сообщение о строительстве</title><main><h1>Долевое строительство в Оскемене</h1>
    <p>Застройщик ТОО «Neighbor Builder» по ЖК «Foreign Park».</p><p>ТОО Cronus Stroy по ЖК Viva Park;</p>
    <p>Оригинальное авторское описание другого проекта.</p></main><footer>ТОО «Footer Company»</footer>`;
  const response = received(projectUrl, html);
  const normalized = await publicWebSearchAdapter.normalize({ access: availableAccess,
    record: { externalId: projectUrl, url: projectUrl, data: { target: scope } }, document: response.document! });
  const named = normalized.metadata.namedParticipants as typeof normalized.participants;
  assert.deepEqual(named.map(({ name, bin, role }) => ({ name, bin, role })), [{ name: "ТОО Cronus Stroy", bin: null, role: "mentioned" }]);
  assert.equal(named[0]!.provenance.quote, "ТОО Cronus Stroy");
  const publication = prepareSourcePublication(createSources().find(source => source.id === "public-web-search")!, normalized);
  assert.ok(publication);
  assert.doesNotMatch(JSON.stringify(named), /Neighbor|Footer|авторское/u);
  assert.doesNotMatch(publication.text, /Neighbor|Footer|авторское/u);
});

test("bounded discovery retains both fetched identity origins ahead of unfetched attachment candidates", async () => {
  const corporateUrl = "https://corporate.example.org/";
  const attachments = Array.from({ length: 20 }, (_value, index) => `<a href="/document-${index}.pdf">Документ ${index}</a>`).join("");
  const html = cmsProjectPage({ developerUrl: corporateUrl }).replace("О застройщике</a>", `О застройщике</a>${attachments}`);
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http, requests } = fixture({ pages: { [projectUrl]: { body: html }, [corporateUrl]: { body: '<footer><p>© ТОО «Northern Habitat»</p></footer>' } } });
    const found = await adapter.discover({ url: projectUrl, target, limit: 2 }, { http });
    assert.deepEqual(found.records.map(record => record.url), [projectUrl, corporateUrl]);
    assert.ok(found.nextCursor);
    assert.ok(found.records.every(record => record.document));
    assert.equal(requests.length, 2, "Preserving fetched evidence never purchases attachment or additional developer hops");
  }
});

test("public web and document discovery cannot reclassify a namesake hotel as the target ЖК", async () => {
  const scope: SourceTarget = { projectId: "cedar", projectName: "CEDAR CREST", city: "Оскемен" };
  const url = "https://example.com/news/tourism-projects";
  const hotel = '<p>Из аэропорта планируются рейсы в Усть-Каменогорск.</p><p>Строительство ресторана при эко-отеле «Cedar Crest» в селе Кедровое.</p>';
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    for (const residential of [false, true]) {
      const { http } = fixture({ pages: { [url]: { body: `<title>Усть-Каменогорск — CEDAR CREST</title><header>Портал Оскемена</header><main>${hotel}${residential ? '<p>В Усть-Каменогорске проверяют ЖК «CEDAR CREST».</p>' : ""}</main>` } } });
      const context = { http };
      const found = await adapter.discover({ url, target: scope, limit: 1 }, context);
      assert.equal(found.access.status, "available");
      const fetched = await adapter.fetch(found.records[0]!, context);
      const original = new Uint8Array(fetched.document!.body);
      const normalized = await adapter.normalize(fetched, context);
      assert.equal(normalized.identity?.status, residential ? "matched" : "unrelated");
      assert.deepEqual(normalized.identity?.subject, residential ? { type: "project", id: scope.projectId } : null);
      assert.ok(normalized.text.includes("эко-отеле"), "The actual namesake context is retained, not deleted to force a match");
      assert.deepEqual(fetched.document!.body, original);
    }
  }
});

test("native URL discovery is optional, explicitly disabled by source settings, and never reports complete empty coverage", async () => {
  const source = createSources().find(item => item.id === "public-web-search")!;
  assert.equal(typeof createConnectorContext(source).searchUrlCandidates, "function");
  for (const denied of [{ nativeWebSearch: false }, { aiUse: false }, { automatedCollection: false }]) {
    const disabled = { ...source, config: { ...source.config, ...denied } };
    assert.equal(createConnectorContext(disabled).searchUrlCandidates, undefined);
  }
  const { http } = fixture({});
  const result = await publicWebSearchAdapter.discover({ target }, { http, settings: { maxQueries: 1 } });
  assert.equal(result.access.status, "no_coverage");
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.limitations.some(message => message.includes("native-web-search: needs_configuration")));
});

test("effective no-AI permission overrides an already configured native callback without changing undefined permission semantics", async () => {
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    for (const aiUse of [false, undefined, true]) {
      const source = createSources().find(item => item.id === adapter.id)!;
      const { http, requests } = fixture({});
      let nativeCalls = 0;
      const sourceContext: ConnectorContext = { ...createConnectorContext(source), http, browser: undefined,
        settings: { maxQueries: 1, maxLandingPages: 0 },
        async searchUrlCandidates() {
          nativeCalls += 1;
          return { access: availableAccess, completedSearch: true,
            candidates: [{ url: projectUrl, locator: "native:annotation:0", evidence: "url_citation" }] };
        } };
      const previewOverride = { ...sourceContext, permissions: { ...sourceContext.permissions, aiUse } };
      const result = await adapter.discover({ target }, previewOverride);
      assert.ok(requests.length > 0, "Direct deterministic search remains allowed");
      assert.equal(nativeCalls, aiUse === false ? 0 : 1);
      assert.equal(result.access.status, aiUse === false ? "no_coverage" : "available");
      assert.deepEqual(result.records.map(record => record.url), aiUse === false ? [] : [projectUrl]);
      assert.equal(result.coverage.complete, false);
      if (aiUse === false) assert.ok(result.coverage.limitations.some(message => message.includes("native-web-search: permission_required")));
    }
  }
});

test("native fallback runs once after direct providers and URL candidates still require real fetched publisher identity", async () => {
  const unrelated = "https://publisher.example.org/other-house";
  const blocked = "https://publisher.example.org/unavailable";
  const { http, requests } = fixture({ pages: {
    [projectUrl]: { body: `<title>Cedar Meadow | Astana</title><main>${projectText}</main>` },
    [unrelated]: { body: "<title>Other House | Almaty</title><main>Other House in Алматы. Разрешение 09.09.2025.</main>" },
    [blocked]: { access: { status: "forbidden", message: "HTTP 403", checkedAt: fetchedAt, httpStatus: 403 } },
  } });
  const controller = new AbortController();
  let calls = 0;
  const context: ConnectorContext = { http, signal: controller.signal, settings: { maxQueries: 2, maxLandingPages: 3 },
    async searchUrlCandidates(input) {
      calls += 1;
      assert.equal(input.signal, controller.signal);
      assert.ok(requests.some(request => new URL(request.url).hostname === "search.seznam.cz"), "Direct chain runs first");
      return { access: availableAccess, completedSearch: true, candidates: [
        ...[projectUrl, unrelated, blocked, "http://127.0.0.1/private", "https://user:secret@example.org/", "file:///tmp/private", "https://example.org:8317/"].map(url => ({
          url, locator: "native:output:1:content:0:annotations:0", evidence: "url_citation" as const,
        })),
      ] };
    } };
  const discovered = await publicWebSearchAdapter.discover({ target }, context);
  assert.equal(calls, 1);
  assert.deepEqual(discovered.records.map(record => record.url), [projectUrl, unrelated, blocked]);
  for (const record of discovered.records) {
    const fetched = await publicWebSearchAdapter.fetch(record, context);
    assert.equal(requests.filter(request => request.url === record.url).length, 1, "Native discovery cannot substitute prose for a publisher request");
    if (record.url === blocked) {
      assert.equal(fetched.access.status, "forbidden");
      await assert.rejects(publicWebSearchAdapter.normalize(fetched, context), /Cannot normalize/u);
      continue;
    }
    const normalized = await publicWebSearchAdapter.normalize(fetched, context);
    assert.equal(normalized.identity?.status, record.url === projectUrl ? "matched" : "unrelated");
    assert.equal(normalized.metadata.textOrigin, "fetched_document");
    assert.equal(normalized.metadata.indexSnippetsAreEvidence, false);
    assert.equal(normalized.metadata.indexUrl, null);
    assert.ok((normalized.metadata.searchReferences as { provider: string; title: string; description: string }[])
      .every(ref => ref.provider === "native-web-search" && ref.title === "" && ref.description === ""));
    if (record.url === unrelated) { assert.equal(normalized.identity?.subject, null); assert.equal(normalized.dates.length, 0); }
  }
  assert.equal(requests.some(request => /127\.0\.0\.1|8317|secret/u.test(request.url)), false);
});

test("native fallback cannot bypass actual search completion, domain restriction, cancellation or unavailable states", async () => {
  for (const mode of ["fabricated", "domain", "unconfigured", "error", "abort"] as const) {
    const { http } = fixture({});
    const controller = new AbortController();
    let calls = 0;
    const result = await publicWebSearchAdapter.discover({ target, ...(mode === "domain" ? { domain: "other.example.org" } : {}) }, {
      http, signal: controller.signal, settings: { maxQueries: 1 },
      async searchUrlCandidates() {
        calls += 1;
        if (mode === "error") throw new Error("private-endpoint-and-secret-must-not-leak");
        if (mode === "abort") controller.abort();
        return { access: mode === "unconfigured" ? { ...availableAccess, status: "needs_configuration", message: "Gateway key is missing" } : availableAccess,
          completedSearch: mode !== "fabricated", candidates: [{ url: projectUrl, locator: "native:annotation:0", evidence: "url_citation" }] };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.access.status, mode === "domain" ? "no_coverage" : mode === "unconfigured" ? "needs_configuration" : mode === "abort" ? "unavailable" : "error");
    assert.deepEqual(result.records, []);
    assert.equal(result.coverage.complete, false);
    assert.doesNotMatch(JSON.stringify(result), /private-endpoint-and-secret/u);
  }
});

test("direct candidates and a caller-aborted discovery do not purchase native model search", async () => {
  for (const abort of [false, true]) {
    const { http, requests } = fixture({ duckduckgo: () => lite([{ url: projectUrl, title: "Cedar Meadow in Astana", description: projectText }]) });
    const controller = new AbortController();
    if (abort) controller.abort();
    const result = await publicWebSearchAdapter.discover({ target }, { http, signal: controller.signal, settings: { maxQueries: 1 },
      async searchUrlCandidates() { assert.fail("Native search must not run"); } });
    assert.equal(result.access.status, abort ? "unavailable" : "available");
    if (abort) assert.equal(requests.length, 0);
  }
});

test("a same-name index result without target location does not suppress reserved website search", async () => {
  const namesake = "https://example.org/california/cedar-meadow";
  const { http } = fixture({
    seznam: () => seznam([{ url: namesake, title: "Cedar Meadow", description: "California landscape" }]),
    pages: { [projectUrl]: { body: `<title>Cedar Meadow | Astana</title><main>${projectText}</main>` } },
  });
  let calls = 0;
  const context: ConnectorContext = { http, settings: { maxQueries: 1, maxLandingPages: 1 },
    async searchUrlCandidates() {
      calls++;
      return { access: availableAccess, completedSearch: true, candidates: [{ url: projectUrl, locator: "native:annotation:0", evidence: "url_citation" }] };
    } };
  const found = await publicWebSearchAdapter.discover({ target, limit: 1 }, context);
  assert.equal(calls, 1);
  assert.equal(found.records[0]!.url, projectUrl);
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(found.records[0]!, context), context);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
});

test("path-only footer document inference excludes IT navigation but preserves explicit developer documents", async () => {
  const html = `<title>Cedar Meadow | Astana</title><main><h1>Cedar Meadow</h1><p>${projectText}</p>
    <a href="/files/opaque" download>Оригинал</a><a href="/company-reference.pdf">Объекты компании</a>
    <a href="/documents">Документы</a></main><footer>
    <a href="/it/documentation/">IT-решения</a><a href="/footer-permit.pdf">Разрешение</a>
    <a href="/opaque-guarantee">Документ гарантии проекта</a>
    <a href="/company/documents">Документы ТОО «Northern Habitat»</a>
    <a href="/license-agreement.pdf">Лицензионное соглашение</a>
    <nav><a href="/developer/documents">Документы</a>
    <a href="/developer/documentation">Документация</a>
    <a href="/developer/download">Скачать</a></nav></footer>`;
  const document = received(projectUrl, html).document!;
  const expected = ["/files/opaque", "/company-reference.pdf", "/documents", "/footer-permit.pdf",
    "/opaque-guarantee", "/company/documents", "/developer/documents", "/developer/documentation",
    "/developer/download"].map(path => new URL(path, projectUrl).href);
  assert.deepEqual(pageLinks(document, target).map(link => link.url), expected);
  const reviewed = await reviewedPageLinks({ document, target, context: {
    permissions: { automatedCollection: true, aiUse: true },
    async extractMaterial(input) {
      const review = unavailablePageReview(input, "Offline link-scope fixture.");
      review.status = "partial"; review.modelObserved = PAGE_REVIEW_MODEL;
      const block = input.capture.blocks.find(block => block.end > block.start)!;
      const evidence = [{ kind: "block" as const, index: block.index, start: 0, end: block.end - block.start,
        quote: input.capture.text.slice(block.start, block.end) }];
      review.links = input.capture.links.map(link => ({ linkIndex: link.index, relation: "document" as const, entityIndices: [], evidence }));
      review.coverage.unprocessedLinkIndices = [];
      return review;
    },
  } });
  assert.deepEqual(reviewed.links.map(link => link.url), expected,
    "Semantic selection cannot restore path-only IT navigation or a service agreement");
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http, requests } = fixture({ pages: { [projectUrl]: { body: html } } });
    const found = await adapter.discover({ url: projectUrl, target, limit: 40 }, { http });
    assert.equal(found.records.some(record => record.url.endsWith("/it/documentation/")), false);
    assert.equal(requests.some(request => request.url.endsWith("/it/documentation/")), false);
    for (const url of expected) assert.ok(found.records.some(record => record.url === url), url);
  }
});

test("dedicated project links cross unrelated roots and sequentially reach all attachment types without portfolio recursion", async () => {
  const ownSite = "https://cedar-residence.example.org/";
  const documentIndex = `${ownSite}documents`;
  const foreign = `${ownSite}projects/other`;
  const files = ["permit.pdf", "presentation.txt", "contract.rtf", "plan.docx", "specification.odt", "prices.csv", "presentation.pptx"];
  const originHtml = cmsProjectPage({ layoutHtml: `<a href="${ownSite}">Перейти на сайт ЖК</a>` });
  const ownHtml = cmsProjectPage({ layoutHtml: `<a href="/documents">Документы проекта</a><a href="${foreign}">Другой проект</a>` });
  for (const adapter of [publicWebSearchAdapter, projectDocumentsAdapter]) {
    const { http, requests } = fixture({ pages: {
      [projectUrl]: { body: originHtml }, [ownSite]: { body: ownHtml },
      [documentIndex]: { body: `<title>Документы</title><main>${projectText}${files.map(name => `<a href="/files/${name}">${name}</a>`).join("")}
        <a href="/scans/certificate.png" download>Скан сертификата</a><object type="application/msword" data="/files/opaque-word" title="Договор"></object></main>` },
    } });
    let active = 0;
    let peak = 0;
    const context: ConnectorContext = { http: { async request(url, options) {
      active++; peak = Math.max(peak, active);
      try { return await http.request(url, options); } finally { active--; }
    } }, settings: { maxLinkedPages: 4, maxLinkDepth: 3 } };
    const discovered = await adapter.discover({ url: projectUrl, target, limit: 40 }, context);
    assert.equal(discovered.access.status, "available");
    assert.deepEqual(requests.map(request => request.url), [projectUrl, ownSite, documentIndex]);
    assert.equal(peak, 1);
    assert.equal(discovered.records.some(record => record.url === foreign), false);
    for (const file of [...files.map(name => `${ownSite}files/${name}`), `${ownSite}scans/certificate.png`, `${ownSite}files/opaque-word`]) {
      const attachment = discovered.records.find(record => record.url === file);
      assert.equal(attachment?.kind, "document");
      assert.equal(attachment?.document, undefined, "A link is not a downloaded file");
      const chain = attachment?.data?.discoveryChain;
      assert.ok(Array.isArray(chain));
      assert.equal(chain.length, 3);
    }
    const ownRecord = discovered.records.find(record => record.url === ownSite)!;
    const normalized = await adapter.normalize(await adapter.fetch(ownRecord, context), context);
    const proof = normalized.metadata.websitePresence as { provenance: Provenance; originRawHash: string; selfIdentification: { rawHash: string; sourceUrl: string; identity: unknown } };
    assert.equal(normalized.kind, "project");
    assert.equal(proof.provenance.sourceUrl, projectUrl);
    assert.equal(proof.provenance.quote, "Перейти на сайт ЖК");
    assert.equal(proof.originRawHash, sha256(originHtml));
    assert.equal(proof.selfIdentification.sourceUrl, ownSite);
    assert.equal(proof.selfIdentification.rawHash, normalized.rawHash);
    assert.deepEqual(proof.selfIdentification.identity, normalized.identity);
    const indexRecord = discovered.records.find(record => record.url === documentIndex)!;
    const index = await adapter.normalize(await adapter.fetch(indexRecord, context), context);
    assert.equal(index.kind, "project");
    const indexCapture = index.metadata.documentCapture;
    assert.ok(indexCapture && typeof indexCapture === "object" && "status" in indexCapture);
    assert.equal(indexCapture.status, "html_candidate");
  }
});

test("cross-root continuation honors the linked-page cap and independently rejects unrelated website identity", async () => {
  const site = "https://cedar-project.example.org/";
  const docs = `${site}documents`;
  for (const foreign of [false, true]) {
    const { http, requests } = fixture({ pages: {
      [projectUrl]: { body: cmsProjectPage({ layoutHtml: `<a href="${site}">Сайт ЖК</a>` }) },
      [site]: { body: foreign ? "<title>Другой проект</title><main><h1>Другой проект</h1><p>Алматы, ул. Иная, 99.</p></main>" :
        cmsProjectPage({ layoutHtml: '<a href="/documents">Документы</a>' }) },
    } });
    const context = { http, settings: { maxLinkedPages: 1 } };
    const discovered = await publicWebSearchAdapter.discover({ url: projectUrl, target, limit: 40 }, context);
    assert.deepEqual(requests.map(request => request.url), [projectUrl, site]);
    assert.equal(requests.some(request => request.url === docs), false);
    const record = discovered.records.find(record => record.url === site)!;
    const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(record, context), context);
    assert.equal(!!normalized.metadata.websitePresence, !foreign);
    if (foreign) assert.equal(normalized.identity?.status, "unrelated");
  }
});

test("page review selects arbitrary observed button text and cannot manufacture URLs or source facts", async () => {
  const site = "https://cedar-reviewed.example.org/";
  const invented = "https://invented.example.org/";
  const rootHtml = cmsProjectPage({ layoutHtml: `<a href="${site}">Погрузиться в проект</a>` });
  const { http, requests } = fixture({ pages: { [projectUrl]: { body: rootHtml }, [site]: { body: cmsProjectPage() } } });
  let reviews = 0;
  const context: ConnectorContext = { http, permissions: { automatedCollection: true, aiUse: true },
    async extractMaterial(input) {
      reviews++;
      const { capture } = input;
      assert.equal(capture.origin.rawHash, sha256(capture.origin.sourceUrl === projectUrl ? rootHtml : cmsProjectPage()));
      const actual = capture.links.find(link => link.resolvedUrl === site);
      const review = unavailablePageReview(input, "Offline fixture leaves image inventory unprocessed.");
      review.status = "partial"; review.modelObserved = PAGE_REVIEW_MODEL;
      review.material.summary = "MODEL_SUMMARY_IS_NOT_SOURCE_FACT";
      review.coverage.blocks = capture.blocks.map(block => ({ index: block.index, status: "processed", reason: null }));
      const block = capture.blocks.find(block => block.end > block.start)!;
      const evidence = [{ kind: "block" as const, index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) }];
      review.links = actual ? [{ linkIndex: actual.index, relation: "project", entityIndices: [], evidence }] : [];
      review.coverage.unprocessedLinkIndices = capture.links.filter(link => link.index !== actual?.index).map(link => link.index);
      return review;
    } };
  const discovered = await publicWebSearchAdapter.discover({ url: projectUrl, target, limit: 40 }, context);
  assert.equal(discovered.access.status, "available");
  assert.deepEqual(requests.map(request => request.url), [projectUrl, site]);
  assert.equal(discovered.records.some(record => record.url === invented), false);
  const root = discovered.records.find(record => record.url === projectUrl)!;
  const normalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(root, context), context);
  const review = normalized.metadata.pageReview as PageReviewResult & { sourceUrl: string; rawHash: string };
  assert.equal(review.sourceUrl, projectUrl);
  assert.equal(review.rawHash, normalized.rawHash);
  assert.equal(review.links.length, 1);
  assert.equal(review.material.summary, "MODEL_SUMMARY_IS_NOT_SOURCE_FACT");
  assert.doesNotMatch(JSON.stringify(normalized.metadata.publicProjection), /MODEL_SUMMARY_IS_NOT_SOURCE_FACT|invented fact/u);
  const own = discovered.records.find(record => record.url === site)!;
  assert.ok(own.document, "The observed button's actual destination is fetched, not a model-created website assertion");
  assert.equal(sha256(own.document.body), sha256(cmsProjectPage()));
  const ownNormalized = await publicWebSearchAdapter.normalize(await publicWebSearchAdapter.fetch(own, context), context);
  assert.equal(ownNormalized.url, site);
  assert.equal(ownNormalized.identity?.status, "matched");
  assert.doesNotMatch(JSON.stringify(ownNormalized.metadata.publicProjection), /MODEL_SUMMARY_IS_NOT_SOURCE_FACT|invented fact/u);
  const ownPresence = ownNormalized.metadata.websitePresence as {
    provenance: Provenance; selfIdentification: { sourceUrl: string; rawHash: string };
  } | undefined;
  assert.ok(ownPresence, "The website relationship survives normalization with its observed origin and separately fetched identity");
  assert.equal(ownPresence.provenance.sourceUrl, projectUrl);
  assert.equal(ownPresence.provenance.quote, "Погрузиться в проект");
  assert.equal(ownPresence.selfIdentification.sourceUrl, site);
  assert.equal(ownPresence.selfIdentification.rawHash, ownNormalized.rawHash);
  assert.equal(reviews, 2, "Normalization reuses the same exact captured-page review");
});

test("unavailable page review does not block deterministic links or turn HTML into an obtained document", async () => {
  const site = "https://cedar-fallback.example.org/";
  const { http } = fixture({ pages: {
    [projectUrl]: { body: cmsProjectPage({ layoutHtml: `<a href="${site}">Сайт ЖК</a>` }) }, [site]: { body: cmsProjectPage() },
  } });
  const context: ConnectorContext = { http, permissions: { automatedCollection: true, aiUse: true },
    async extractMaterial() { throw new Error("synthetic model failure"); } };
  const result = await projectDocumentsAdapter.discover({ url: projectUrl, target, limit: 40 }, context);
  assert.equal(result.access.status, "available");
  assert.ok(result.records.some(record => record.url === site && record.document));
  const normalized = await projectDocumentsAdapter.normalize(await projectDocumentsAdapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.kind, "project");
  const review = normalized.metadata.pageReview;
  const capture = normalized.metadata.documentCapture;
  assert.ok(review && typeof review === "object" && "status" in review);
  assert.ok(capture && typeof capture === "object" && "status" in capture);
  assert.equal(review.status, "unavailable");
  assert.equal(capture.status, "html_candidate");
});

test("obtained attachment bytes are retained independently of supported extraction, without borrowing link identity", async () => {
  for (const [extension, mediaType, body] of [
    ["txt", "text/plain", projectText], ["md", "text/markdown", projectText], ["csv", "text/csv", projectText],
    ["rtf", "application/rtf", "{\\rtf1 Original source bytes}"],
    ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "PK\u0003\u0004original-word"],
    ["odt", "application/vnd.oasis.opendocument.text", "PK\u0003\u0004original-odt"],
    ["bin", "application/octet-stream", "PK\u0003\u0004opaque-original"],
    ["png", "image/png", "\u0089PNG\r\noriginal-scan"],
  ] as const) {
    const url = `https://documents.example.org/original.${extension}`;
    const { http, requests } = fixture({ pages: { [url]: { body, type: mediaType } } });
    const record = { externalId: url, url, kind: "document" as const, data: { target, linkText: projectText, discoveredOn: projectUrl } };
    const fetched = await projectDocumentsAdapter.fetch(record, { http });
    assert.equal(fetched.access.status, "available");
    assert.equal(new TextDecoder().decode(fetched.document!.body), body);
    const normalized = await projectDocumentsAdapter.normalize(fetched, { http });
    assert.equal(normalized.kind, "document");
    const capture = normalized.metadata.documentCapture;
    assert.ok(capture && typeof capture === "object" && "status" in capture);
    assert.equal(capture.status, "obtained");
    if (!["txt", "md", "csv"].includes(extension!)) {
      assert.equal(normalized.identity?.status, "ambiguous");
      assert.equal(normalized.text, "");
      const changed = await projectDocumentsAdapter.normalize({ ...fetched, document: { ...fetched.document!, body: new TextEncoder().encode(`${body}-revision`) } }, { http });
      assert.notEqual(changed.significantHash, normalized.significantHash, "An unreadable changed original still creates a source revision");
    }
    if (extension === "docx") assert.equal(requests[0]!.options?.documentMaxBytes, undefined, "Word bytes do not receive the PDF-only allowance");
  }
});

test("current website seeds and extracted document identifiers are reused rather than manually configured", async () => {
  const site = "https://cedar-known.example.org/";
  const queries: string[] = [];
  const { http, requests } = fixture({ duckduckgo(query) { queries.push(query); return lite(); }, pages: { [site]: { body: cmsProjectPage() } } });
  const context: ConnectorContext = { http, settings: { maxQueries: 1, targetWebsiteUrls: [site], targetDomains: ["cedar-known.example.org"], targetDocumentIdentifiers: ["KZ12EXAMPLE987654"] } };
  const searched = await projectDocumentsAdapter.discover({ target, limit: 40 }, context);
  assert.ok(queries[0]?.includes("KZ12EXAMPLE987654"));
  assert.ok(searched.records.some(record => record.url === site && record.document));
  assert.equal(requests.filter(request => request.url === site).length, 1);
  const developer = createPageAdapter({ id: "developer-page", name: "Developer page", domains: [], kind: "project" });
  const discovered = await developer.discover({ target }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(discovered.records[0]?.url, site);
  assert.equal((await developer.normalize(await developer.fetch(discovered.records[0]!, context), context)).identity?.status, "matched");
});
