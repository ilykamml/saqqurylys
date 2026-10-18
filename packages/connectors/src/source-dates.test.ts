import assert from "node:assert/strict";
import test from "node:test";
import { normalizeFetchedDocument } from "./common.js";
import { createPageAdapter } from "./adapters/page.js";
import { extractHtmlSourceDates } from "./source-dates.js";

const sourceUrl = "https://publisher.example.com/news/project";
const fetchedAt = "2026-10-16T19:00:00Z";

function fetched(html: string) {
  return { access: { status: "available" as const, message: "Public fixture", checkedAt: fetchedAt },
    record: { externalId: "article", url: sourceUrl }, document: { url: sourceUrl, requestedUrl: sourceUrl, body: new TextEncoder().encode(html),
      contentType: "text/html", fetchedAt, status: 200, headers: {} } };
}

test("publication metadata precedes JSON-LD, primary time and visible datelines without confusing modification", () => {
  const dates = extractHtmlSourceDates(`<head><meta property="article:published_time" content="2024-10-17T11:00:00+05:00">
    <meta property="article:modified_time" content="2024-10-18T12:00:00+05:00">
    <script type="application/ld+json">{"@graph":[{"@type":"NewsArticle","url":"${sourceUrl}","datePublished":"2024-10-16"},
      {"@type":"NewsArticle","url":"https://publisher.example.com/other","datePublished":"2026-10-16"}]}</script></head>
    <body><article><h1>Project</h1><time datetime="2024-10-15">15 октября 2024</time><div class="article-date">14 октября 2024</div>
    <p>Опубликовано 13.02.2023 в другом издании.</p></article></body>`, sourceUrl);
  assert.deepEqual(dates[0], { kind: "published_at", value: "2024-10-17T06:00:00.000Z", precision: "instant", timeZone: "+05:00",
    provenance: { sourceUrl, locator: "html:source-date:meta:0:article:published_time", quote: "2024-10-17T11:00:00+05:00" } });
  assert.equal(dates.find(date => date.kind === "source_modified_at")?.value, "2024-10-18T07:00:00.000Z");
  assert.ok(dates.some(date => date.value === "2024-10-16" && date.provenance.locator.includes("jsonld")));
  assert.ok(dates.some(date => date.value === "2024-10-15" && date.provenance.locator.includes("time")));
  assert.equal(dates.some(date => date.value === "2026-10-16" || date.value === "2023-02-13"), false);
});

test("repairable publisher JSON-LD retains its publication date without accepting another article", () => {
  const html = `<script type="application/ld+json">{
    "@type":"NewsArticle", "url":"${sourceUrl}", "datePublished":"2026-09-07T19:01:44+05:00",
    "author":[{"@type":"Person","name":"Автор",}],}</script>
    <script type="application/ld+json">{"@type":"NewsArticle","url":"https://publisher.example.com/other",
    "datePublished":"2020-01-01",}</script>`;
  const dates = extractHtmlSourceDates(html, sourceUrl);
  assert.deepEqual(dates.map(date => [date.kind, date.value, date.provenance.quote]), [
    ["published_at", "2026-09-07T14:01:44.000Z", "2026-09-07T19:01:44+05:00"],
  ]);
});

test("visible compact datelines work across layouts and retain an unzoned clock only as source evidence", async () => {
  for (const [className, literal, expected] of [
    ["post_news__date", "Четверг, 17 Окт 2024, 11:00", "2024-10-17"],
    ["entry-date", "Published: 21 October 2025 09:15", "2025-10-21"],
    ["news_time", "Опубликовано: 16.10.2024 15:53", "2024-10-16"],
  ]) {
    const input = fetched(`<body><h1>Project</h1><div class="${className}">${literal}</div><article><p>Событие произошло 01.01.2020.</p></article></body>`);
    const normalized = await normalizeFetchedDocument("synthetic", input, "news");
    const date = normalized.dates.find(item => item.kind === "published_at")!;
    assert.equal(date.value, expected);
    assert.equal(date.precision, "day");
    assert.equal(date.timeZone, null);
    assert.equal(date.provenance.quote, literal);
    assert.ok(date.provenance.locator.startsWith("html:source-date:visible:"));
    const adapter = createPageAdapter({ id: "synthetic-page", name: "Synthetic page", domains: ["publisher.example.com"], kind: "news" });
    assert.deepEqual((await adapter.normalize(input)).dates.find(item => item.kind === "published_at"), date, "Page fact scoping must retain the shared dateline");
  }
});

test("a compact dateline immediately before the article heading is not confused with the site clock", () => {
  const dates = extractHtmlSourceDates(`<body><header><time datetime="2026-10-18">Today</time></header>
    <main><div class="info"><div class="date">07 Июля 2026 11:01:55</div></div><h1>Article</h1><p>Article body.</p></main></body>`, sourceUrl);
  assert.deepEqual(dates.filter(date => date.kind === "published_at").map(date => [date.value, date.provenance.quote]), [
    ["2026-07-07", "07 Июля 2026 11:01:55"],
  ]);
  const siteClock = extractHtmlSourceDates('<body><div class="date">18 октября 2026</div><h1>Article</h1><p>Body</p></body>', sourceUrl);
  assert.equal(siteClock.some(date => date.kind === "published_at"), false);
});

test("wrapped page headers cannot publish an undated article through shared consumers", async () => {
  const adapter = createPageAdapter({ id: "synthetic-page", name: "Synthetic page", domains: ["publisher.example.com"], kind: "news" });
  for (const chrome of [
    '<header><time datetime="2026-10-18">18 октября 2026</time></header>',
    '<div><header><time datetime="2026-10-18">18 октября 2026</time></header></div>',
    '<nav><time datetime="2026-10-18">18 октября 2026</time></nav>',
    '<div role="navigation"><div class="date">18 октября 2026</div></div>',
  ]) {
    const input = fetched(`<body><div id="page">${chrome}<h1>Старая статья</h1><article><p>Текст статьи.</p></article></div></body>`);
    assert.equal(extractHtmlSourceDates(new TextDecoder().decode(input.document.body), sourceUrl).some(date => date.kind === "published_at"), false);
    assert.equal((await normalizeFetchedDocument("synthetic", input, "news")).dates.some(date => date.kind === "published_at"), false);
    assert.equal((await adapter.normalize(input)).dates.some(date => date.kind === "published_at"), false);
  }
});

test("an article-page compact dateline retains day precision and separates modification and event dates", async () => {
  const html = `<body><header><time datetime="2026-10-18">Today</time></header><div class="article_page">
    <div class="info"><div class="date">07 Июля 2026 11:01:55</div></div><h1 class="article_title">Article</h1>
    <time itemprop="dateModified" datetime="2026-07-08">Обновлено 8 июля 2026</time>
    <p>Событие произошло 01.01.2020.</p></div></body>`;
  const normalized = await normalizeFetchedDocument("synthetic", fetched(html), "news");
  const published = normalized.dates.filter(date => date.kind === "published_at");
  assert.equal(published.length, 1);
  assert.equal(published[0]!.value, "2026-07-07");
  assert.equal(published[0]!.precision, "day");
  assert.equal(published[0]!.timeZone, null);
  assert.equal(published[0]!.provenance.quote, "07 Июля 2026 11:01:55");
  assert.ok(normalized.dates.some(date => date.kind === "source_modified_at" && date.value === "2026-07-08"));
  assert.ok(normalized.dates.some(date => date.kind === "mentioned_at" && date.value === "2020-01-01"));
});

test("narrative, related cards and invalid clocks cannot become a publication timestamp or fetch-time fallback", async () => {
  const html = `<body><aside><time pubdate datetime="2026-10-16">Today</time></aside><h1>Project</h1>
    <div class="article-date">31 февраля 2024, 10:00</div><div class="post-date">16.10.2024 25:53</div>
    <article><p>Опубликовано 13.02.2025. Завершение 31.12.2027.</p><div class="meeting-date">01.01.2020</div></article>
    <div class="related-news"><div class="article-date">16 октября 2026</div></div></body>`;
  const normalized = await normalizeFetchedDocument("synthetic", fetched(html), "news");
  assert.equal(normalized.dates.some(date => date.kind === "published_at"), false);
  assert.ok(normalized.dates.some(date => date.kind === "mentioned_at" && date.value === "2025-02-13"));
  assert.equal(normalized.dates.some(date => date.value === fetchedAt), false);
});

test("an explicit source UTC offset remains UTC and unzoned machine dates never become UTC by Date.parse", () => {
  const explicit = extractHtmlSourceDates('<meta itemprop="datePublished" content="2024-10-16T15:53:40.762+00:00">', sourceUrl)[0]!;
  assert.equal(explicit.value, "2024-10-16T15:53:40.762Z");
  assert.equal(explicit.timeZone, "+00:00");
  const local = extractHtmlSourceDates('<meta name="datePublished" content="2024-10-16T15:53:40">', sourceUrl)[0]!;
  assert.equal(local.value, "2024-10-16");
  assert.equal(local.precision, "day");
  assert.equal(local.timeZone, null);
  assert.equal(local.provenance.quote, "2024-10-16T15:53:40");
});
