import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { createSources } from "../../domain/src/sources.js";
import { resolveSourceIdentity } from "../../../apps/analysis/src/identity.js";
import { gdeltNewsAdapter, googleNewsAdapter, normalizeKrishaApartmentSale } from "./adapters/google-news.js";
import { matchSourceTarget, sourceTargetFromRecord } from "./entity-match.js";
import { canonicalUrl, sha256 } from "./hash.js";
import type { ConnectorContext, FetchedDocument, HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";

const fetchedAt = "2026-10-15T09:00:00Z";
const target: SourceTarget = { projectId: "park", companyId: "mercury", projectName: "PARK LINE", city: "Усть-Каменогорск", address: "пр. И. Есенберлина56",
  developerNames: ["Mercury Construction"], bins: ["220740026935"], companies: [{ id: "mercury", names: ["Mercury Construction"], bins: ["220740026935"] }] };
const settings = { provider: "rss", rssCollectionPermitted: true };
const publisher = "https://publisher.example.com/news/park-line";
const opening = "В Усть-Каменогорске проверяют ЖК «PARK LINE».";
const detail = "Проверка охватывает строительные работы, условия договора и соблюдение опубликованного календарного плана. Результаты проверки представлены в исходном материале.";
const articleText = `${opening}\n\n${Array.from({ length: 12 }, () => detail).join("\n\n")}`;

function response(body: string, url: string, contentType = "text/html"): HttpResult {
  const document: FetchedDocument = { body: new TextEncoder().encode(body), url, requestedUrl: url, contentType, fetchedAt, status: 200, headers: {} };
  return { access: { status: "available", message: "OK", checkedAt: fetchedAt }, document };
}

function rss(items: { link: string; title?: string; publisher?: string; guid?: string; description?: string }[]): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Google News</title><language>ru</language><copyright>Personal feed-reader use only</copyright>${items.map((item) => `<item><title>${item.title ?? "Проверка ЖК PARK LINE - Издание"}</title><link>${item.link.replaceAll("&", "&amp;")}</link><guid>${item.guid ?? item.link.replaceAll("&", "&amp;")}</guid><pubDate>Tue, 21 Oct 2025 07:00:00 GMT</pubDate><description><![CDATA[${item.description ?? "<p>Индексный заголовок без полного текста статьи.</p>"}]]></description><source url="https://publisher.example.com">${item.publisher ?? "Издание"}</source></item>`).join("")}</channel></rss>`;
}

function article(body = articleText, options: { canonical?: string; author?: string; title?: string; jsonBody?: boolean } = {}): string {
  return `<html><head><title>${options.title ?? "Проверка жилого комплекса"}</title><link rel="canonical" href="${options.canonical ?? publisher}"><script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", headline: "Проверка жилого комплекса", datePublished: "2025-10-21T15:26:00+05:00", ...(options.author === "" ? {} : { author: { "@type": "Person", name: options.author ?? "Автор статьи" } }), ...(options.jsonBody ? { articleBody: body } : {}) })}</script></head><body><nav>PARK LINE в Алматы. БИН 001040000001</nav><div class="newscont"><div class="text">${body.split("\n\n").map((paragraph) => `<p>${paragraph}</p>`).join("")}</div></div><footer>Телефон +7 777 123 45 67</footer></body></html>`;
}

async function collected(body = articleText, options: { canonical?: string; author?: string; title?: string; jsonBody?: boolean } = {}, sourceTarget: SourceTarget = target) {
  const http: HttpClient = { async request(url) { return new URL(url).hostname === "news.google.com" ? response(rss([{ link: publisher }]), url, "application/xml") : response(article(body, options), url); } };
  const context: ConnectorContext = { http, settings };
  const discovery = await googleNewsAdapter.discover({ target: sourceTarget, limit: 2 }, context);
  assert.equal(discovery.access.status, "available");
  const fetched = await googleNewsAdapter.fetch(discovery.records[0]!, context);
  return { discovery, fetched, normalized: await googleNewsAdapter.normalize(fetched, context) };
}

test("publisher visible datelines survive news extraction without inheriting RSS time or narrative dates", async () => {
  const literal = "Четверг, 17 Окт 2024, 11:00";
  const html = `<h1>Проверка ЖК PARK LINE</h1><div class="post_news__date">${literal}</div><article><p>${opening}</p><p>Опубликовано 13.02.2023 в другой газете.</p></article>`;
  const http: HttpClient = { async request(url) {
    return new URL(url).hostname === "news.google.com" ? response(rss([{ link: publisher }]), url, "application/xml") : response(html, url);
  } };
  const context = { http, settings };
  const found = await googleNewsAdapter.discover({ target }, context);
  const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(found.records[0]!, context), context);
  const date = normalized.dates.find(item => item.kind === "published_at")!;
  assert.equal(date.value, "2024-10-17");
  assert.equal(date.precision, "day");
  assert.equal(date.timeZone, null);
  assert.equal(date.provenance.quote, literal);
  assert.equal(date.provenance.sourceUrl, publisher);
  assert.ok(normalized.dates.some(item => item.kind === "index_published_at" && item.value.startsWith("2025-10-21")));
  assert.equal(normalized.dates.some(item => item.kind === "published_at" && item.value.startsWith("2023-02-13")), false);
});

test("RSS uses KZ Russian query fields, retains target and exposes actual author/date/publisher fields", async () => {
  const requests: string[] = [];
  const http: HttpClient = { async request(url) { requests.push(url); return response(rss([{ link: publisher, title: "PARK LINE &amp; стройка - Издание" }]), url, "application/xml"); } };
  const result = await googleNewsAdapter.discover({ target, limit: 2 }, { http, settings });
  assert.equal(result.access.status, "available");
  const queryUrl = new URL(requests[0]!);
  assert.equal(queryUrl.searchParams.get("hl"), "ru");
  assert.equal(queryUrl.searchParams.get("gl"), "KZ");
  assert.equal(queryUrl.searchParams.get("ceid"), "KZ:ru");
  assert.match(queryUrl.searchParams.get("q")!, /PARK LINE/);
  assert.match(queryUrl.searchParams.get("q")!, /Mercury Construction/);
  assert.match(queryUrl.searchParams.get("q")!, /220740026935/);
  assert.equal(result.records[0]!.title, "PARK LINE & стройка - Издание");
  assert.deepEqual(sourceTargetFromRecord(result.records[0]!), target);
});

test("native residential labels do not overconstrain discovery or turn uncorroborated index hits into matches", async () => {
  for (const projectName of ['МЖК "RIVER COURT"', "ЖК «RIVER COURT»", "жилой комплекс “RIVER COURT”"]) {
    const nativeTarget: SourceTarget = { projectId: "river", projectName, city: "Оскемен" };
    let query = "";
    const http: HttpClient = { async request(url) {
      if (new URL(url).hostname === "news.google.com") {
        query = new URL(url).searchParams.get("q")!;
        return response(rss([{ link: publisher, title: "RIVER COURT - Издание" }]), url, "application/xml");
      }
      return { access: { status: "forbidden", message: "HTTP 403", checkedAt: fetchedAt, httpStatus: 403 } };
    } };
    const context = { http, settings };
    const discovery = await googleNewsAdapter.discover({ target: nativeTarget }, context);
    assert.equal(discovery.access.status, "available");
    assert.ok(query.includes('"RIVER COURT"'), "Search uses the project core, not its official residential descriptor");
    assert.ok(query.includes(`"${nativeTarget.city}"`));
    assert.ok(query.includes('"Усть-Каменогорск"'), "Compound queries must explicitly include the publisher's equivalent locality");
    assert.deepEqual(sourceTargetFromRecord(discovery.records[0]!), nativeTarget);
    const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovery.records[0]!, context));
    assert.equal(normalized.identity?.status, "ambiguous");
    assert.equal(normalized.identity?.subject, null);
    assert.equal(normalized.metadata.publicDisplayPermission, false);
    assert.equal(normalized.metadata.aiUsePermitted, undefined);
  }
});

test("an explicit news query remains authoritative over target-derived search phrases", async () => {
  const query = '"RIVER COURT" site:publisher.example.com';
  let requestedQuery: string | null = null;
  const http: HttpClient = { async request(url) {
    requestedQuery = new URL(url).searchParams.get("q");
    return response(rss([]), url, "application/xml");
  } };
  const result = await googleNewsAdapter.discover({ query, target }, { http, settings });
  assert.equal(result.access.status, "available");
  assert.equal(requestedQuery, query);
});

test("publisher text is independently parsed with exact provenance, canonical URL, author and publication time", async () => {
  const { normalized, fetched } = await collected();
  assert.equal(normalized.url, publisher);
  assert.equal(normalized.metadata.articleTextAvailable, true);
  assert.equal(normalized.metadata.textOrigin, "publisher_article");
  assert.equal(normalized.text, articleText);
  assert.doesNotMatch(normalized.text, /Индексный заголовок|Телефон|001040000001/);
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "park" });
  assert.deepEqual(normalized.metadata.publisherAuthors, ["Автор статьи"]);
  assert.ok(normalized.dates.some((date) => date.value === "2025-10-21T10:26:00.000Z" && date.kind === "published_at"));
  assert.ok(normalized.provenance.every((entry) => entry.sourceUrl === publisher && normalized.text.includes(entry.quote!)));
  assert.deepEqual(sourceTargetFromRecord(fetched.record), target);
  assert.equal(normalized.metadata.publicDisplayPermission, false);
  assert.equal(normalized.metadata.aiUsePermitted, undefined);
  const internallyAuthorized = await googleNewsAdapter.normalize(fetched, { permissions: { aiUse: true } });
  assert.equal(internallyAuthorized.metadata.aiUsePermitted, true);
  assert.equal(internallyAuthorized.metadata.publicDisplayPermission, false);
});

test("public projection is bounded exact informational quotation with author/source attribution, not article republication", async () => {
  const { normalized } = await collected();
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object");
  const fields = projection as Record<string, unknown>;
  assert.equal(fields.kind, "quotation");
  assert.equal(fields.text, opening);
  assert.ok(String(fields.text).length <= 1000 && String(fields.text).length <= normalized.text.length * 0.2);
  assert.equal(fields.sourceUrl, publisher);
  assert.deepEqual(fields.authors, ["Автор статьи"]);
  assert.match(String(fields.basis), /Article 19\(1\)/);
  assert.equal((await collected(opening)).normalized.metadata.publicProjection, undefined);
  assert.equal((await collected(articleText, { author: "" })).normalized.metadata.publicProjection, undefined);
});

test("an official quoted residential name retains exact public quotation of the ordinary project name", async () => {
  const sourceTarget: SourceTarget = { projectId: "park", projectName: 'МЖК "PARK LINE"', city: "Усть-Каменогорск" };
  const { normalized } = await collected(articleText, {}, sourceTarget);
  assert.equal(normalized.metadata.articleTextAvailable, true);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "park" });
  assert.doesNotMatch(normalized.text, /МЖК|БИН|Mercury Construction/);
  const projection = normalized.metadata.publicProjection as Record<string, unknown>;
  assert.ok(projection);
  assert.equal(projection.text, opening);
  assert.equal(projection.sourceUrl, publisher);
  assert.deepEqual(projection.authors, ["Автор статьи"]);
  assert.deepEqual(projection.provenance, [{ sourceUrl: publisher, locator: `text:offset:0-${opening.length}`, quote: opening }]);
});

test("search title/city/query cannot override a publisher's conflicting same-name project", async () => {
  const { normalized } = await collected("ЖК PARK LINE находится в Алматы. Застройщик: ТОО «Other Construction».");
  assert.equal(normalized.identity?.status, "unrelated");
  assert.equal(normalized.identity?.subject, null);
  assert.equal(normalized.metadata.publicProjection, undefined);
  assert.equal(normalized.text, "ЖК PARK LINE находится в Алматы. Застройщик: ТОО «Other Construction».");
});

test("a namesake eco-hotel with portal city chrome is not residential evidence, but an actual local ЖК mention is", async () => {
  const sourceTarget: SourceTarget = { projectId: "cedar", projectName: "CEDAR CREST", city: "Оскемен" };
  const tourism = "В районе развивают туристические маршруты и гостиницы.\n\nИз нового аэропорта планируются рейсы в Усть-Каменогорск.\n\nСтроительство ресторана на территории эко-отеля «Cedar Crest» в селе Кедровое.";
  for (const residential of [false, true]) {
    const body = `${tourism}${residential ? "\n\nВ Усть-Каменогорске проверили ЖК «CEDAR CREST»." : ""}`;
    const html = `<html><head><title>Усть-Каменогорск — гостиничные проекты</title><meta property="og:site_name" content="Портал Усть-Каменогорска"></head><body><header>Новости Усть-Каменогорска</header><main>
      <h1>В области развивают туризм</h1><div class="article_content">${body.split("\n\n").map(paragraph => `<p>${paragraph}</p>`).join("")}
      <section class="socials">Хотите читать новости Усть-Каменогорска? Подпишитесь.</section></div>
      <div class="comments_box"><p>В Оскемене ЖК CEDAR CREST лучше всех.</p></div></main></body></html>`;
    const http: HttpClient = { async request(url) {
      return new URL(url).hostname === "news.google.com"
        ? response(rss([{ link: publisher, title: "Усть-Каменогорск — CEDAR CREST", description: "Индексный кандидат с совпавшим брендом." }]), url, "application/xml")
        : response(html, url);
    } };
    const context = { http, settings };
    const discovered = await googleNewsAdapter.discover({ target: sourceTarget }, context);
    const fetched = await googleNewsAdapter.fetch(discovered.records[0]!, context);
    const normalized = await googleNewsAdapter.normalize(fetched, context);
    assert.equal(normalized.metadata.articleTextAvailable, true);
    assert.equal(normalized.text, body);
    assert.equal(normalized.identity?.status, residential ? "matched" : "unrelated");
    assert.deepEqual(normalized.identity?.subject, residential ? { type: "project", id: "cedar" } : null);
    assert.equal(new TextDecoder().decode(fetched.document!.body), html, "Normalization must not alter the original source capture");
    assert.ok(normalized.provenance.every(entry => entry.locator.startsWith("html:.article_content:") && body.includes(entry.quote!)));
    if (!residential) assert.equal((await resolveSourceIdentity(normalized, sourceTarget)).status, "unrelated", "Explicit mismatch needs no model");
  }
});

test("a mixed article's public quotation uses the actual housing claim, never its namesake hotel or incidental city", async () => {
  const sourceTarget: SourceTarget = { projectId: "cedar", projectName: "Cedar Crest", city: "Оскемен" };
  const hotel = "В селе Кедровое строится эко-отель «Cedar Crest». Авиарейс из Усть-Каменогорска обслужит курорт.";
  const residential = "В Усть-Каменогорске проверили ЖК «Cedar Crest».";
  const { normalized } = await collected(`${hotel}\n\n${residential} Независимая проверка завершена.\n\n${articleText.replace(opening, "")}`, {}, sourceTarget);
  assert.equal(normalized.identity?.status, "matched");
  const projection = normalized.metadata.publicProjection as { text: string; provenance: { sourceUrl: string; locator: string; quote: string }[] };
  assert.ok(projection);
  assert.equal(projection.text, residential, "The preceding hotel sentence is not housing attribution");
  assert.ok(projection.provenance.every(entry => normalized.text.includes(entry.quote) && entry.sourceUrl === publisher));
  assert.match(normalized.text, /эко-отель «Cedar Crest»/u, "The immutable source text is not narrowed to the public quotation");
});

test("a publisher access failure is an explicit partial index record, never invented full text", async () => {
  const http: HttpClient = { async request(url) { return new URL(url).hostname === "news.google.com" ? response(rss([{ link: publisher, title: "ЖК PARK LINE - Издание", description: "Краткий текст индекса." }]), url, "application/xml") : { access: { status: "forbidden", message: "HTTP 403", checkedAt: fetchedAt, httpStatus: 403 } }; } };
  const context = { http, settings };
  const discovered = await googleNewsAdapter.discover({ target }, context);
  const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovered.records[0]!, context));
  assert.equal(normalized.extractionStatus, "partial");
  assert.equal(normalized.metadata.articleTextAvailable, false);
  assert.equal(normalized.metadata.textOrigin, "news_index");
  assert.equal((normalized.metadata.publisherAccess as Record<string, unknown>).status, "forbidden");
  assert.equal(normalized.text, "ЖК PARK LINE - Издание\n\nКраткий текст индекса.");
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.ok(normalized.provenance.every((entry) => entry.sourceUrl.includes("/rss/search")));
  assert.equal(normalized.metadata.publicProjection, undefined);
});

test("retained publisher bytes establish a new target independently of a later index title and keep original capture attribution", async () => {
  const nextTarget: SourceTarget = { projectId: "other-park", projectName: "OTHER PARK", city: "Оскемен" };
  const nextOpening = "В Усть-Каменогорске проверяют ЖК OTHER PARK.";
  const body = `${articleText}\n\n${nextOpening}`;
  const full = await collected(body);
  const freshAt = "2026-10-15T12:00:00Z";
  const access = { status: "forbidden" as const, message: "Publisher HTTP 403", checkedAt: freshAt, httpStatus: 403 };
  const http: HttpClient = { async request(url) {
    return new URL(url).hostname === "news.google.com"
      ? response(rss([{ link: publisher, title: "Городские строительные новости - Новое индексное имя", publisher: "Новое индексное имя", description: "Новая короткая индексная аннотация без названия ЖК." }]), url, "application/xml")
      : { access };
  } };
  const context = { http, settings };
  const discovery = await googleNewsAdapter.discover({ target: nextTarget }, context);
  const fetched = await googleNewsAdapter.fetch(discovery.records[0]!, context);
  const index = await googleNewsAdapter.normalize(fetched);
  assert.equal(index.identity?.status, "unrelated");
  assert.equal(index.metadata.articleTextAvailable, false);
  const payload = fetched.payload as Record<string, unknown>;
  const retained = await googleNewsAdapter.normalize({ ...fetched, document: full.fetched.document,
    payload: { ...payload, transport: "publisher", retainedCapture: { sourceVersionId: "sv-retained-test", metadata: { ...full.normalized.metadata, aiUsePermitted: false } } } }, { permissions: { aiUse: true } });
  assert.equal(retained.text, body);
  assert.equal(retained.fetchedAt, full.normalized.fetchedAt);
  assert.equal(retained.rawHash, full.normalized.rawHash);
  assert.equal(retained.significantHash, full.normalized.significantHash, "News significance was already independent of target-scoped facts and index changes");
  assert.deepEqual(retained.identity?.subject, { type: "project", id: nextTarget.projectId });
  assert.deepEqual((await resolveSourceIdentity(retained, nextTarget)).subject, retained.identity?.subject);
  assert.ok(retained.identity?.evidence.some(evidence => evidence.quote?.includes("OTHER PARK") && evidence.sourceUrl === publisher));
  assert.ok(retained.provenance.every(evidence => evidence.sourceUrl === publisher && body.includes(evidence.quote!)));
  assert.equal(retained.metadata.publisher, full.normalized.metadata.publisher, "A later index publisher label cannot relabel the retained capture");
  assert.deepEqual(retained.metadata.publisherAccess, access);
  assert.equal(retained.metadata.aiUsePermitted, false);
  assert.ok(retained.warnings.some(warning => warning.includes("403")));
  assert.ok(retained.warnings.some(warning => warning.includes("no fresh publisher article")));
  const quotation = retained.metadata.publicProjection as { text: string; authors: string[] };
  assert.ok(quotation.text.includes("OTHER PARK"));
  assert.ok(body.includes(quotation.text));
  assert.deepEqual(quotation.authors, ["Автор статьи"]);
});

test("a retained hotel capture is rejudged from original bytes and cannot replay its old target quotation", async () => {
  const scope: SourceTarget = { projectId: "cedar", projectName: "Cedar Crest", city: "Оскемен" };
  const hotel = "Ресторан на территории эко-отеля «Cedar Crest» в селе Кедровое. Авиарейс из Усть-Каменогорска.";
  const full = await collected(`${hotel}\n\n${detail.repeat(5)}`, {}, scope);
  const http: HttpClient = { async request(url) {
    return new URL(url).hostname === "news.google.com" ? response(rss([{ link: publisher, title: "Cedar Crest — Оскемен" }]), url, "application/xml")
      : { access: { status: "forbidden", message: "Publisher HTTP 403", checkedAt: fetchedAt, httpStatus: 403 } };
  } };
  const context = { http, settings };
  const discovery = await googleNewsAdapter.discover({ target: scope }, context);
  const fetched = await googleNewsAdapter.fetch(discovery.records[0]!, context);
  const retained = await googleNewsAdapter.normalize({ ...fetched, document: full.fetched.document,
    payload: { ...fetched.payload as Record<string, unknown>, transport: "publisher", retainedCapture: {
      sourceVersionId: "sv-legacy-hotel", metadata: { ...full.normalized.metadata,
        publicProjection: { kind: "quotation", text: hotel, authors: ["Автор статьи"], sourceUrl: publisher } } } } });
  assert.equal(retained.identity?.status, "unrelated");
  assert.equal(retained.metadata.publicProjection, undefined);
  assert.equal(retained.text, full.normalized.text);
  assert.equal(retained.rawHash, full.normalized.rawHash);
  assert.ok(retained.metadata.retainedPublisherCapture);
});

test("index name/city or exact company BIN remains a retained candidate after publisher403, including model resolution", async () => {
  const samples = [
    { title: "ЖК PARK LINE в Усть-Каменогорске - Издание", expected: "ambiguous", subjectType: "project" },
    { title: "Mercury Construction, БИН 220740026935 - Издание", expected: "ambiguous", subjectType: "company" },
    { title: "ЖК PARK LINE находится в Алматы - Издание", expected: "unrelated", subjectType: null },
  ];
  for (const sample of samples) {
    const description = "Краткое описание найденной публикации в новостной выдаче; полный текст статьи издателя получить не удалось.";
    const http: HttpClient = { async request(url) {
      return new URL(url).hostname === "news.google.com"
        ? response(rss([{ link: publisher, title: sample.title, description }]), url, "application/xml")
        : { access: { status: "forbidden", message: "HTTP 403", checkedAt: fetchedAt, httpStatus: 403 } };
    } };
    const context = { http, settings };
    const discovery = await googleNewsAdapter.discover({ target }, context);
    const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovery.records[0]!, context));
    assert.equal(normalized.url, publisher);
    assert.equal(normalized.externalId, discovery.records[0]!.externalId);
    assert.equal(normalized.text, `${sample.title}\n\n${description}`);
    assert.ok(normalized.text.length >= 80);
    assert.equal(normalized.metadata.articleTextAvailable, false);
    assert.equal(normalized.identity?.status, sample.expected);
    assert.equal(normalized.identity?.subject, null);
    const companyIdentity = normalized.metadata.companyIdentity as { status: string; subject: unknown };
    assert.notEqual(companyIdentity.status, "matched");
    assert.equal(companyIdentity.subject, null);
    assert.equal(normalized.metadata.publicProjection, undefined);
    const preliminary = matchSourceTarget(normalized.text, target, normalized.url);
    assert.equal(preliminary.status, sample.subjectType ? "matched" : "unrelated");
    assert.equal(preliminary.subject?.type ?? null, sample.subjectType);
    for (const identity of [normalized.identity, preliminary, undefined]) {
      const resolved = await resolveSourceIdentity({ ...normalized, identity }, target);
      assert.equal(resolved.status, sample.expected);
      assert.equal(resolved.subject, null);
      assert.equal(resolved.method, "programmatic");
      assert.deepEqual(resolved.evidence, (identity ?? preliminary).evidence);
    }
  }
});


test("dates and participants of another project in the same article are not target facts", async () => {
  const body = `${opening}\n\nЖК Astoria строит ТОО «Other Construction», БИН 001040000001. Плановый срок завершения: 31 декабря 2025 года.\n\n${articleText}`;
  const { normalized } = await collected(body);
  assert.equal(normalized.identity?.status, "matched");
  assert.equal(normalized.dates.some((date) => date.value === "2025-12-31"), false);
  assert.equal(normalized.participants.some((participant) => participant.bin === "001040000001"), false);
  assert.equal(normalized.metadata.factScope, "matched_identity_evidence_only");
  assert.ok(Array.isArray(normalized.metadata.unscopedMentionedDates));
  assert.ok(normalized.text.includes("31 декабря 2025"));
});
test("an index fetch error or malformed RSS is not successful no coverage", async () => {
  for (const failed of [{ access: { status: "rate_limited" as const, message: "HTTP 429", checkedAt: fetchedAt } }, response("<html>Verify you are human</html>", "https://news.google.com/rss/search", "application/xml"),
    response("<rss><channel><item><title>Broken item</title></item></channel></rss>", "https://news.google.com/rss/search", "application/xml")]) {
    const http: HttpClient = { async request() { return failed; } };
    const result = await googleNewsAdapter.discover({ target }, { http, settings });
    assert.notEqual(result.access.status, "available");
    assert.deepEqual(result.records, []);
  }
  const http: HttpClient = { async request(url) { return response(rss([]), url, "application/xml"); } };
  const empty = await googleNewsAdapter.discover({ target }, { http, settings });
  assert.equal(empty.access.status, "available");
  assert.deepEqual(empty.records, []);
});

test("opaque Google article link is resolved through its actual public RPC, not the source homepage", async () => {
  const wrapperUrl = "https://news.google.com/rss/articles/AU_test";
  const calls: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, options) {
    calls.push({ url, options });
    if (new URL(url).pathname === "/rss/search") return response(rss([{ link: wrapperUrl }]), url, "application/xml");
    if (new URL(url).pathname.startsWith("/rss/articles/")) return response('<div data-n-a-id="AU_test" data-n-a-ts="1792055967" data-n-a-sg="PublicSignature"></div>', url);
    if (url.includes("batchexecute")) return response(`)]}'\n\n${JSON.stringify([["wrb.fr", "Fbv4je", JSON.stringify(["garturlres", publisher, 1])]])}`, url, "application/json");
    assert.equal(url, publisher);
    return response(article(), url);
  } };
  const context = { http, settings };
  const result = await googleNewsAdapter.discover({ target }, context);
  const fetched = await googleNewsAdapter.fetch(result.records[0]!, context);
  const normalized = await googleNewsAdapter.normalize(fetched);
  assert.equal(normalized.url, publisher);
  assert.equal(normalized.metadata.resolutionMethod, "google_public_article_rpc");
  assert.equal(calls.length, 4);
  const rpc = calls.find((call) => call.url.includes("batchexecute"))!;
  assert.equal(rpc.options?.method, "POST");
  assert.match(new URLSearchParams(String(rpc.options?.body)).get("f.req")!, /garturlreq/);
  assert.match(new URLSearchParams(String(rpc.options?.body)).get("f.req")!, /AU_test/);
  assert.ok(!calls.some((call) => call.url === "https://publisher.example.com/"));
});

test("legacy embedded Google publisher URL is decoded structurally and tracking canonicalization is same-publisher only", async () => {
  const direct = `${publisher}?utm_source=rss`;
  const data = Buffer.from(direct);
  const envelope = Buffer.concat([Buffer.from([8, 19, 34, data.length]), data, Buffer.from([210, 1, 0])]).toString("base64url");
  const urls: string[] = [];
  const http: HttpClient = { async request(url) {
    urls.push(url);
    if (new URL(url).pathname === "/rss/search") return response(rss([{ link: `https://news.google.com/rss/articles/${envelope}` }]), url, "application/xml");
    return response(article(articleText, { canonical: "https://other-publisher.example.com/original" }), url);
  } };
  const context = { http, settings };
  const result = await googleNewsAdapter.discover({ target }, context);
  const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(result.records[0]!, context));
  assert.equal(normalized.url, publisher);
  assert.equal(normalized.metadata.resolutionMethod, "google_embedded_publisher_url");
  assert.equal(urls.length, 2);
});

test("syndicated same-text stories retain separate source records and expose exact-content grouping", async () => {
  const second = "https://second.example.com/story";
  const http: HttpClient = { async request(url) { return new URL(url).hostname === "news.google.com" ? response(rss([
    { link: publisher, title: "PARK LINE - Первое", publisher: "Первое" }, { link: second, title: "PARK LINE - Второе", publisher: "Второе" },
  ]), url, "application/xml") : response(article(articleText, { canonical: url }), url); } };
  const context = { http, settings };
  const discovery = await googleNewsAdapter.discover({ target }, context);
  const first = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovery.records[0]!, context));
  const other = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovery.records[1]!, context));
  assert.notEqual(first.externalId, other.externalId);
  assert.notEqual(first.url, other.url);
  assert.equal(first.metadata.exactArticleTextHash, other.metadata.exactArticleTextHash);
  assert.equal(first.metadata.storyCandidateKey, other.metadata.storyCandidateKey);
  assert.notEqual(first.metadata.portal, other.metadata.portal);
});

test("structured articleBody is parsed as text, but an HTTP200 challenge and empty shell are not full text", async () => {
  assert.equal((await collected(articleText, { jsonBody: true })).normalized.text, articleText);
  for (const html of ['<title>Just a moment...</title><main><p>Verify your browser</p></main>', '<title>News</title><main><h1>Loading</h1></main>']) {
    const http: HttpClient = { async request(url) { return new URL(url).hostname === "news.google.com" ? response(rss([{ link: publisher }]), url, "application/xml") : response(html, url); } };
    const context = { http, settings };
    const result = await googleNewsAdapter.discover({ target }, context);
    const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(result.records[0]!, context));
    assert.equal(normalized.metadata.articleTextAvailable, false);
    assert.equal(normalized.extractionStatus, "partial");
  }
});

test("SerpAPI free-plan integration uses the documented engine and never persists query API keys", async () => {
  const key = "private-news-key";
  let requestUrl: URL | undefined;
  const http: HttpClient = { async request(url) { requestUrl = new URL(url); return response(JSON.stringify({ search_metadata: { json_endpoint: url }, news_results: [{ title: "PARK LINE", link: publisher, source: { name: "Издание", authors: ["Автор"] }, iso_date: "2025-10-21T07:00:00Z" }] }), url, "application/json"); } };
  const result = await googleNewsAdapter.discover({ target }, { http, settings: { provider: "serpapi" }, credentials: { apiKey: key } });
  assert.equal(result.access.status, "available");
  assert.equal(requestUrl!.searchParams.get("engine"), "google_news");
  assert.equal(requestUrl!.searchParams.get("gl"), "kz");
  assert.equal(requestUrl!.searchParams.get("api_key"), key);
  assert.doesNotMatch(JSON.stringify(result), /private-news-key/);
  assert.doesNotMatch(new TextDecoder().decode(result.records[0]!.document!.body), /private-news-key/);
  assert.deepEqual(sourceTargetFromRecord(result.records[0]!), target);
  assert.equal((await googleNewsAdapter.discover({ target }, { settings: { provider: "serpapi" } })).access.status, "needs_configuration");
  assert.equal((await googleNewsAdapter.discover({ target })).access.status, "permission_required");
});

test("GDELT is a separate keyless provider and index-seen time is not publisher publication time", async () => {
  const calls: string[] = [];
  const http: HttpClient = { async request(url) {
    calls.push(url);
    return new URL(url).hostname === "api.gdeltproject.org" ? response(JSON.stringify({ articles: [{ url: publisher, title: "PARK LINE", seendate: "20261014T080000Z", domain: "publisher.example.com", language: "Russian", sourcecountry: "Kazakhstan" }] }), url, "application/json") : { access: { status: "forbidden", message: "HTTP403", checkedAt: fetchedAt } };
  } };
  const context = { http };
  const result = await gdeltNewsAdapter.discover({ target, limit: 2 }, context);
  assert.equal(result.access.status, "available");
  const queryUrl = new URL(calls[0]!);
  assert.match(queryUrl.searchParams.get("query")!, /sourcecountry:kazakhstan/);
  assert.equal(queryUrl.searchParams.get("maxrecords"), "2");
  assert.equal(queryUrl.searchParams.get("api_key"), null);
  const normalized = await gdeltNewsAdapter.normalize(await gdeltNewsAdapter.fetch(result.records[0]!, context));
  assert.equal(normalized.sourceId, "gdelt-news");
  assert.ok(normalized.dates.some((date) => date.kind === "index_seen_at" && date.value === "2026-10-14T08:00:00.000Z"));
  assert.equal(normalized.dates.some((date) => date.kind === "published_at"), false);
  const limited: HttpClient = { async request() { return { access: { status: "rate_limited", message: "HTTP429", checkedAt: fetchedAt, httpStatus: 429 } }; } };
  assert.equal((await gdeltNewsAdapter.discover({ target }, { http: limited })).access.status, "rate_limited");
});

// The native field names, sale route and gallery shape are from the saved Krisha capture.
// Prose is deliberately synthetic: the boundary is extraction, not a publisher wording snapshot.
const saleUrl = "https://krisha.kz/a/show/1008889883";
const saleTitle = "4-комнатная квартира · 120 м² · 2/7 этаж, Илияса Есенберлина 80";
const saleDescription = "ЖК Satti City 3 в Усть-Каменогорске.\nДом находится на этапе строительства. Цена указана для изучения спроса, не является публичной офертой.";
const saleListingSchema = z.object({
  sourceUrl: z.string(), price: z.object({ amount: z.number(), currency: z.string() }).optional(), description: z.string().optional(),
  provenance: z.array(z.object({ sourceUrl: z.string(), locator: z.string(), quote: z.string() })),
});
const salePhotos = [
  { src: "https://krisha-photos.kcdn.online/webp/54/541dd069-1f4b-4174-b250-d6b15ee9b564/14-full.jpg", w: 675, h: 900, alt: "Квартира", title: "Фото квартиры" },
  { src: "https://krisha-photos.kcdn.online/webp/54/541dd069-1f4b-4174-b250-d6b15ee9b564/22-full.jpg", w: 1200, h: 675, alt: "Жилой комплекс", title: "Фото жилого комплекса" },
  { src: "https://krisha-photos.kcdn.online/webp/54/541dd069-1f4b-4174-b250-d6b15ee9b564/23-full.jpg", w: 1200, h: 675, alt: "Строительство", title: "Фото строительства" },
];

function saleHtml(overrides: Record<string, unknown> = {}, visiblePrice = "48&nbsp;000&nbsp;000&nbsp;₸"): string {
  return `<html><head><title>${saleTitle}</title><script id="jsdata">window.data = ${JSON.stringify({ advert: {
    id: 1008889883, sectionAlias: "prodazha", categoryAlias: "kvartiry", storage: "archive", hasPrice: true, price: 48000000,
    photos: salePhotos, ...overrides,
  } })};</script></head><body><main>
    <section class="breadcrumbs"><a href="/prodazha/kvartiry/">Продажа квартир</a></section><h1>${saleTitle}</h1>
    <div class="offer__price">${visiblePrice}</div><div class="offer__short-description">Усть-Каменогорск · Satti City 2</div>
    <p>В архиве. Объявление может быть неактуальным.</p>
    <div class="offer__description"><div class="offer__bio-title">Описание</div><div class="text">
      <div class="js-description a-text a-text-white-spaces">${saleDescription}</div><button>Перевести</button>
    </div></div><div class="gallery__container"><img src="/static/frontend/images/empty-photo-750.png">
    <img src="${salePhotos[0]!.src.replace("-full.jpg", "-120x90.jpg")}"></div>
    <div class="a-useful-articles"><p>Полезные статьи</p><img src="https://krisha-photos.kcdn.online/content/unrelated.jpg"></div>
  </main></body></html>`;
}

async function collectedSale(html: string, url = saleUrl, target: SourceTarget = { projectId: "satti", projectName: "Satti City", city: "Усть-Каменогорск" }) {
  const http: HttpClient = { async request(requested) {
    return new URL(requested).hostname === "news.google.com"
      ? response(rss([{ link: url, title: "Илияса Есенберлина 80 - Krisha.kz", publisher: "Krisha.kz" }]), requested, "application/xml")
      : response(html, requested);
  } };
  const context: ConnectorContext = { http, settings, permissions: { publicDisplay: true } };
  const result = await googleNewsAdapter.discover({ target }, context);
  const fetched = await googleNewsAdapter.fetch(result.records[0]!, context);
  return { fetched, context, normalized: await googleNewsAdapter.normalize(fetched, context) };
}

test("native Krisha sale found through Google News preserves exact fields, original mixed gallery and transport", async () => {
  const html = saleHtml();
  const { fetched, context, normalized } = await collectedSale(html);
  assert.equal(normalized.kind, "advertisement");
  assert.equal(normalized.url, saleUrl);
  assert.equal(normalized.title, saleTitle);
  const listing = saleListingSchema.parse(normalized.metadata.saleListing);
  assert.equal(listing.sourceUrl, saleUrl);
  assert.deepEqual(listing.price, { amount: 48000000, currency: "KZT" });
  assert.equal(listing.description, saleDescription);
  assert.ok(listing.provenance.some(entry => entry.locator === "html:.offer__price:0" && entry.quote === "48 000 000 ₸"));
  assert.ok(listing.provenance.every(entry => entry.sourceUrl === saleUrl));
  assert.deepEqual(normalized.imageCandidates?.map(image => image.url), salePhotos.map(image => image.src));
  assert.ok(normalized.imageCandidates?.every((image, index) => image.placement === "advertisement"
    && image.provenance.locator === `json:window.data.advert.photos[${index}].src` && image.provenance.quote === image.url));
  assert.equal(normalized.imageCandidates?.[1]?.width, 1200);
  assert.equal(normalized.identity?.status, "matched");
  assert.ok(normalized.text.includes(saleDescription), "The private extraction is retained, not replaced with structured metadata");
  assert.equal(new TextDecoder().decode(fetched.document!.body), html);
  assert.ok(fetched.payload && typeof fetched.payload === "object" && "transport" in fetched.payload);
  assert.equal(fetched.payload.transport, "publisher");
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  const projection = z.object({ kind: z.literal("facts"), text: z.string(), provenance: z.array(z.object({ locator: z.string(), quote: z.string() })) })
    .parse(normalized.metadata.publicProjection);
  assert.deepEqual(JSON.parse(projection.text), { sourceUrl: saleUrl, price: { amount: 48000000, currency: "KZT" } });
  assert.ok(projection.provenance.every(entry => entry.locator === "json:window.data.advert.price" || entry.locator === "html:.offer__price:0"));
  const source = createSources().find(item => item.id === "google-news")!;
  source.config.publicDisplay = false;
  source.config.publicFacts = true;
  const published = prepareSourcePublication(source, normalized);
  assert.ok(published?.textOnly);
  assert.equal(published.text, projection.text);
  assert.doesNotMatch(published.text, /Satti City|строительств|Описание|не является/u);
  source.config.publicDisplay = true;
  assert.equal(prepareSourcePublication(source, normalized)?.text, projection.text, "A factual-price grant never publishes original HTML or seller prose");
  assert.equal(normalized.metadata.publicDisplayPermission, false);
  assert.equal(normalized.metadata.aiUsePermitted, undefined);
  assert.equal((await googleNewsAdapter.normalize(fetched, { ...context, permissions: { publicDisplay: false } })).metadata.publicFactsPermitted, true);
  const closedOriginal = await googleNewsAdapter.normalize({ ...fetched, payload: { ...fetched.payload,
    retainedCapture: { sourceVersionId: "retained-capture", metadata: { ...normalized.metadata, publicDisplayPermitted: false } },
  } }, { ...context, permissions: { publicDisplay: false } });
  assert.equal(closedOriginal.metadata.publicFactsPermitted, true);
  assert.equal(closedOriginal.metadata.publicDisplayPermitted, false);
  assert.deepEqual(closedOriginal.metadata.publicProjection, normalized.metadata.publicProjection);
  const denied = await googleNewsAdapter.normalize({ ...fetched, payload: { ...fetched.payload,
    retainedCapture: { sourceVersionId: "retained-capture", metadata: { ...normalized.metadata, publicFactsPermitted: false } },
  } }, context);
  assert.equal(denied.kind, "advertisement");
  assert.equal(denied.metadata.publicFactsPermitted, false);
  assert.equal(denied.metadata.publicProjection, null);
  assert.equal(prepareSourcePublication(source, denied), null);
});

test("localized Krisha sale URLs share the native advert ID and canonical route", async () => {
  const { fetched } = await collectedSale(saleHtml());
  const localizedUrl = "https://krisha.kz/kz/a/show/1008889883/?utm_source=listing";
  const recordUrl = canonicalUrl(localizedUrl);
  const localized = normalizeKrishaApartmentSale({
    ...fetched,
    record: { ...fetched.record, externalId: sha256(recordUrl), url: recordUrl },
    document: { ...fetched.document!, url: localizedUrl, requestedUrl: localizedUrl },
  }, "krisha-projects");
  assert.ok(localized);
  assert.equal(localized.externalId, "1008889883");
  assert.equal(localized.url, saleUrl);
  const krishaSale = localized.metadata.krishaSale;
  assert.ok(krishaSale && typeof krishaSale === "object" && "nativeId" in krishaSale);
  assert.equal(krishaSale.nativeId, "1008889883");

  const wrongHost = normalizeKrishaApartmentSale({
    ...fetched, document: { ...fetched.document!, url: "https://example.test/kz/a/show/1008889883", requestedUrl: "https://example.test/kz/a/show/1008889883" },
  }, "krisha-projects");
  assert.equal(wrongHost, undefined);
});

test("native sale price requires currency and agreement, never per-metre or recommendation prices", async () => {
  for (const price of ["48 000 000", "48 000 001 ₸", "400 000 ₸/м²"]) {
    const { normalized } = await collectedSale(saleHtml({}, price));
    assert.equal(normalized.kind, "advertisement");
    const listing = saleListingSchema.parse(normalized.metadata.saleListing);
    assert.equal(listing.price, undefined);
    assert.equal(listing.description, saleDescription);
  }
});

test("housing price news and unverified, rental or wrong-id native data never become property sale adverts", async () => {
  const news = await collected("В Усть-Каменогорске в ЖК «PARK LINE» квартиры стоят 48 000 000 ₸. Средняя цена за метр выросла.");
  assert.equal(news.normalized.kind, "news");
  assert.equal(news.normalized.metadata.saleListing, null);
  for (const [html, url] of [
    [saleHtml({ sectionAlias: "arenda" }), saleUrl],
    [saleHtml({ id: 1008889884 }), saleUrl],
    [saleHtml(), "https://krisha.kz/content/news/housing-prices"],
    [saleHtml().replace(/window\.data = .*?;<\/script>/u, "window.data = makeAdvert();</script>"), saleUrl],
  ] as const) {
    const { normalized } = await collectedSale(html, url);
    assert.equal(normalized.kind, "news");
    assert.equal(normalized.metadata.saleListing, null);
  }
});

test("a readable non-sale refresh clears current sale fields without altering historical normalized capture", async () => {
  const previous = await collectedSale(saleHtml());
  const snapshot = structuredClone(previous.normalized);
  const current = await collectedSale(saleHtml({ sectionAlias: "arenda" }));
  const merged = { ...previous.normalized.metadata, ...current.normalized.metadata };
  assert.equal(current.normalized.kind, "news");
  assert.equal(current.normalized.metadata.saleListing, null);
  assert.equal(merged.saleListing, null);
  assert.equal(merged.publicFactsPermitted, false);
  assert.equal(merged.publicFactsBasis, null);
  assert.notEqual(current.normalized.significantHash, previous.normalized.significantHash, "A native sale/rental transition is meaningful even when visible publisher prose is unchanged");
  assert.deepEqual(previous.normalized, snapshot);
});

test("source listing header corroborates local identity without hiding conflicting building addresses", async () => {
  const html = saleHtml().replace(saleDescription,
    `Satti City 3 — современный жилой комплекс.\n\n${"Просторные комнаты и большие окна. ".repeat(30)}`)
    .replace("Усть-Каменогорск · Satti City 2", "<div>Город Усть-Каменогорск</div><div>Жилой комплекс Satti City 2</div>");
  const correct = await collectedSale(html, saleUrl, { projectId: "satti", projectName: 'ЖК "Satti City"', city: "Оскемен", address: "Илияса Есенберлина 80" });
  assert.equal(correct.normalized.identity?.status, "matched");
  assert.ok(correct.normalized.provenance.some(entry => entry.locator.includes("html:.offer__short-description:0") && entry.quote?.includes("Усть-Каменогорск")));
  const otherBuilding = await collectedSale(html, saleUrl, { projectId: "satti", projectName: 'ЖК "Satti City"', city: "Оскемен", address: "Илияса Есенберлина 84" });
  assert.notEqual(otherBuilding.normalized.identity?.status, "matched");
  assert.equal(otherBuilding.normalized.kind, "advertisement", "Listing classification and advertised price do not require project identity");
  assert.deepEqual(saleListingSchema.parse(otherBuilding.normalized.metadata.saleListing).price, { amount: 48000000, currency: "KZT" });
});
