import assert from "node:assert/strict";
import test from "node:test";
import { fullPageReviewScope, validateMaterialCapture } from "../../../apps/analysis/src/page-review-contracts.js";
import { buildMaterialCapture } from "./material-capture.js";
import type { MaterialCapture } from "./page-review.js";
import type { DocumentExtraction, FetchedDocument, NormalizedSourceRecord } from "./types.js";
import { getAdapter } from "./registry.js";
import { facebookInventoryDocuments } from "./facebook-gallery.js";
import { sha256 } from "./hash.js";

function document(body: string, contentType = "text/html"): FetchedDocument {
  return { body: Buffer.from(body), contentType, url: "https://publisher.example.com/material", requestedUrl: "https://publisher.example.com/material",
    fetchedAt: "2026-10-17T00:00:00Z", status: 200, headers: {} };
}

function normalized(target: string): NormalizedSourceRecord {
  return { sourceId: target, externalId: target, url: `https://projection.example.com/${target}`, title: target, kind: "document",
    fetchedAt: target, rawHash: target, normalizedHash: target, significantHash: target, parserVersion: target,
    text: `Target-only projection: ${target}`, pages: [], extractionStatus: "ready", dates: [], participants: [], geometries: [], provenance: [],
    metadata: { target }, warnings: [] };
}

function assertOffsets(capture: MaterialCapture): void {
  for (const [index, block] of capture.blocks.entries()) {
    assert.equal(block.index, index);
    assert.ok(block.end > block.start);
    assert.ok(capture.text.slice(block.start, block.end).trim());
    assert.ok(block.end <= capture.text.length);
  }
  for (const item of [...capture.links, ...capture.images]) for (const index of item.blockIndices) assert.ok(capture.blocks[index]);
}

test("Meta reading selects native creative content, never sibling ads or operational API fields", async () => {
  const row = { ad_archive_id: "123456", page_name: "Observed publisher", report_count: 42,
    snapshot: { body: { text: "Gold jewelry, not a housing project." }, title: "Source title", link_url: "https://example.org/offer",
      videos: [{ video_preview_image_url: "https://example.org/cover.jpg", video_sd_url: "https://example.org/not-read.mp4" }] } };
  const body = JSON.stringify({ data: { ad_library_main: { search_results_connection: { edges: [
    { node: { collated_results: [row, { ad_archive_id: "654321", snapshot: { body: { text: "Unrelated sibling housing offer" } } }] } },
  ] } } } });
  const input = { ...document(body, "application/json"), url: "https://www.facebook.com/ads/library/?country=KZ&q=example" };
  const projection = { ...normalized("meta-ads"), externalId: "123456", metadata: { transport: "meta-ready-collector" } };
  const capture = await buildMaterialCapture({ document: input, normalized: projection });
  assert.match(capture.text, /Gold jewelry/);
  assert.match(capture.text, /Source title/);
  assert.doesNotMatch(capture.text, /Unrelated sibling|report_count|not-read\.mp4|Target-only projection/);
  assert.ok(capture.metadata.some(field => field.key === "advertiser" && field.rawValue === "Observed publisher"));
  assert.ok(capture.images.some(image => image.candidates.some(candidate => candidate.rawUrl === "https://example.org/cover.jpg")));
  assert.ok(capture.links.some(link => link.rawUrl === "https://example.org/offer"));
  assertOffsets(capture);
  await assert.rejects(buildMaterialCapture({ document: input, normalized: { ...projection, externalId: "999999" } }), /native ID is missing/);
});

test("Google reading accepts only the selected native copy and image provenance, never sibling creatives or a mismatched text proof", async () => {
  const id = "CR123456";
  const advertiserId = "AR123456";
  const image = "https://tpc.googlesyndication.com/archive/simgad/123456";
  const siblingImage = "https://tpc.googlesyndication.com/archive/simgad/654321";
  const url = `https://adstransparency.google.com/advertiser/${advertiserId}/creative/${id}?region=KZ`;
  const lookupUrl = "https://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById?authuser=0";
  const ownText = "Продажа квартир выбранного ЖК. Рассрочка от застройщика.";
  const sibling = { "1": advertiserId, "2": "CR654321", "5": [{ "3": { "2": `<p>SIBLING_HOUSING_OFFER</p><img src="${siblingImage}">` } }], "17": [{ "1": 2398 }] };
  const body = JSON.stringify({ "1": { "1": advertiserId, "2": id,
    "5": [{ "3": { "2": `<img src="${image}" width="380" height="260">` } }], "17": [{ "1": 2398 }] }, unrelated: sibling });
  const original = { ...document(body, "application/json"), url: lookupUrl, requestedUrl: lookupUrl };
  const locator = `json:1[id=${id}]/native-creative/ocr:tesseract`;
  const record = { externalId: id, url, kind: "advertisement" as const, document: original, data: {
    advertisement: { id, advertiserId, url, text: `${body}\n\n${ownText}`, creativeText: ownText, destinationUrls: [],
      provenance: { sourceUrl: lookupUrl, locator } },
    verifiedFilters: { country: "KZ" }, transport: "google-native-http",
    googleNative: { lookupResponseSha256: sha256(original.body), media: [
      { url: image, responseSha256: "a".repeat(64), contentType: "image/png", ocr: true },
      { url: siblingImage, responseSha256: "b".repeat(64), contentType: "image/png", ocr: true },
    ], discovery: [sibling] },
  } };
  const adapter = getAdapter("google-ads")!;
  const context = { permissions: { automatedCollection: true, aiUse: true, publicDisplay: false } };
  const fetched = await adapter.fetch(record, context);
  const selected = await adapter.normalize(fetched, context);
  const capture = validateMaterialCapture(await buildMaterialCapture({ document: original, normalized: selected }));
  assert.equal(capture.text, ownText);
  assert.equal(capture.origin.textOrigin, "ocr");
  assert.equal(capture.origin.rawHash, sha256(original.body));
  assert.deepEqual(capture.images.flatMap(image => image.candidates.map(candidate => candidate.rawUrl)), [image]);
  assert.ok(capture.metadata.some(field => field.key === "image:responseSha256" && field.rawValue === "a".repeat(64)));
  assert.doesNotMatch(JSON.stringify(capture), /SIBLING_HOUSING_OFFER|CR654321|simgad\/654321|bbbbbbbb|unrelated|discovery/);
  assert.match(capture.blocks[0]!.locator, /CR123456.*ocr:tesseract/);
  assert.match(capture.images[0]!.locator, new RegExp(`CR123456.*capture-sha256:${selected.rawHash}`));
  assert.equal(capture.completeness.text, "partial");
  assertOffsets(capture);
  await assert.rejects(buildMaterialCapture({ document: original, normalized: { ...selected, externalId: "CR654321" } }), /другой advertiser\/creative ID/);
  for (const changed of [{ nativeId: "CR654321" }, { captureRawHash: "c".repeat(64) }, { copyTextHash: "d".repeat(64) }, { locator: "json:1[id=CR654321]/native-creative/ocr:tesseract" }]) {
    const bad = structuredClone(selected);
    const proof = bad.metadata.nativeCreativeTextProof;
    assert.ok(proof && typeof proof === "object");
    bad.metadata.nativeCreativeTextProof = { ...proof, ...changed };
    await assert.rejects(buildMaterialCapture({ document: original, normalized: bad }), /text proof/);
  }
  const wrongMedia = structuredClone(selected);
  wrongMedia.metadata.googleNative = { ...record.data.googleNative, media: [record.data.googleNative.media[1]!] };
  await assert.rejects(buildMaterialCapture({ document: original, normalized: wrongMedia }), /text proof/);
});

test("Facebook photo capture retains native tool provenance for later extraction", async () => {
  const [photo] = facebookInventoryDocuments({ schema: "facebook-album-1", tool: "gallery-dl", toolVersion: "1.32.17",
    sourceUrl: "https://www.facebook.com/123/photos", profileId: "123",
    photos: [{ id: "456", set_id: "set.123.456", user_id: "123", caption: "Photo caption", date: null,
      url: "https://scontent.xx.fbcdn.net/image.jpg", next_photo_id: "" }],
    nextCursor: null, complete: false, scope: "album photos only", requests: 1 }, "2026-10-20T00:00:00.000Z");
  const capture = await buildMaterialCapture({ document: photo! });
  for (const header of ["x-saq-capture-origin", "x-saq-status-origin"]) {
    assert.ok(capture.metadata.some(item => item.key === `http:${header}` && item.locator === `http:header:${header}`));
  }
});

test("HTML inventories omit technical resources and browser metadata but retain semantic sources and attachments", async () => {
  const capture = await buildMaterialCapture({ document: document(`<html lang="ru"><head><title>ЖК Источник</title>
    <link rel="stylesheet" href="/site.css"><link rel="preload" as="font" href="/brand.woff2">
    <link rel="modulepreload" href="/bundle.js"><link rel="icon" href="/favicon.ico">
    <link rel="prefetch" href="/next-page"><link rel="canonical" href="/projects/source">
    <link rel="author" href="/authors/editor"><link rel="alternate" type="application/json" title="API" href="/api/source">
    <meta name="viewport" content="width=device-width"><meta name="theme-color" content="#fff">
    <meta name="robots" content="index,follow"><meta http-equiv="refresh" content="0;url=/redirect">
    <meta name="author" content="Редакция"><meta property="article:published_time" content="2026-10-17">
    <meta property="og:title" content="ЖК Источник"><meta property="og:description" content="Сведения от издателя">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","url":"/structured-source"}</script>
    </head><body><main><p>Native article summary.</p><a href="/permit.pdf">Разрешение</a>
    <a href="/download?file=notice" type="application/pdf" download>Официальное уведомление</a></main></body></html>`) });
  const urls = capture.links.map(link => link.rawUrl);
  for (const technical of ["/site.css", "/brand.woff2", "/bundle.js", "/favicon.ico", "/next-page", "/redirect"]) {
    assert.ok(!urls.includes(technical), technical);
  }
  for (const source of ["/projects/source", "/authors/editor", "/api/source", "/structured-source", "/permit.pdf", "/download?file=notice"]) {
    assert.ok(urls.includes(source), source);
  }
  assert.ok(capture.metadata.some(item => item.key === "author" && item.rawValue === "Редакция"));
  assert.ok(capture.metadata.some(item => item.key === "article:published_time" && item.rawValue === "2026-10-17"));
  assert.ok(capture.metadata.some(item => item.key === "og:title" && item.rawValue === "ЖК Источник"));
  assert.ok(capture.metadata.some(item => item.key === "og:description" && item.rawValue === "Сведения от издателя"));
  for (const browserOnly of ["viewport", "theme-color", "robots", "refresh"]) {
    assert.ok(!capture.metadata.some(item => item.key === browserOnly), browserOnly);
  }
  assert.deepEqual(capture.links.map(link => link.index), capture.links.map((_link, index) => index));
  assert.deepEqual(capture.attachments.map(attachment => attachment.linkIndices[0]), [
    capture.links.find(link => link.rawUrl === "/permit.pdf")!.index,
    capture.links.find(link => link.rawUrl === "/download?file=notice")!.index,
  ]);
  assert.match(capture.text, /Native article summary/u);
  assertOffsets(capture);
});

test("HTML preserves readable content and independent complete reference inventories", async () => {
  const html = `<header><p>Publisher</p></header><main id="same"><h1>First project</h1><p>Own description</p></main>
    <article id="same"><h2>Second project</h2><p>Independent body</p></article>
    <section id="purchase"><h2>Purchase terms</h2><p>Mortgage at 7% and installment plan.</p>
    <table><caption>Payment schedule</caption><tr><th>Stage</th><th>Amount</th></tr><tr><td>Deposit</td><td><a href="/payment.pdf">20%</a></td></tr></table></section>
    <aside><h2>Other projects</h2><p>Related material, not the first project</p></aside><nav><a href="/catalog">Full catalog</a></nav>`;
  const capture = await buildMaterialCapture({ document: document(html), normalized: normalized("unrelated") });
  assert.ok(capture.text.includes("Own description"));
  assert.ok(!capture.text.includes("Target-only projection"));
  assert.deepEqual(capture.links.find(link => link.rawUrl === "/payment.pdf")?.blockIndices, []);
  assert.ok(capture.links.some(link => link.rawUrl === "/catalog"));
  assert.equal(capture.attachments.length, 1);
  assert.equal(capture.completeness.text, "complete");
  assertOffsets(capture);
});

test("publisher alternate JSON stays observable without becoming a document continuation", async () => {
  const articleUrl = "https://hronika.kz/kaiteyk-endy/zastrojshhiki-v-vko-prodolzhayut-narushat-zakony/";
  const apiUrl = "https://hronika.kz/wp-json/wp/v2/posts/1005";
  const html = `<html><head><title>Застройщики в ВКО продолжают нарушать законы</title>
    <link rel="alternate" type="application/json" title="JSON" href="${apiUrl}">
    <link rel="canonical" href="${articleUrl}"></head><body><article>
    <h1>Застройщики в ВКО продолжают нарушать законы</h1>
    <p>ТОО “Baiterek Invest”, ЖК “Tumar Towers”.</p>
    <p>Разрешение местного исполнительного органа имеется только у ЖК “Tumar Towers Oskemen”.</p>
    <a href="/permit.pdf">Разрешение</a><a href="${apiUrl}">Publisher API article</a>
    </article></body></html>`;
  const capture = await buildMaterialCapture({ document: { ...document(html), url: articleUrl, requestedUrl: articleUrl } });
  const alternate = capture.links.find(link => link.text === "JSON")!;
  assert.equal(alternate.rawUrl, apiUrl);
  assert.equal(alternate.resolvedUrl, apiUrl);
  assert.match(alternate.locator, /head:nth-child\(1\).*link:nth-child/);
  assert.equal(alternate.fetchAllowed, false);
  assert.ok(!capture.attachments.some(attachment => attachment.linkIndices.includes(alternate.index)));
  assert.equal(capture.links.find(link => link.text === "Publisher API article")?.fetchAllowed, true);
  assert.equal(capture.links.find(link => link.rawUrl === "/permit.pdf")?.fetchAllowed, true);
  assert.equal(capture.attachments.length, 1);
  assert.match(capture.text, /Baiterek Invest/);
  assert.match(capture.text, /Tumar Towers Oskemen/);
  assert.ok(capture.text.trim());
  assertOffsets(capture);
});

test("HTML keeps long main content and every duplicate URL observation without invented block binding", async () => {
  const long = "Readable source material. ".repeat(2500);
  const links = Array.from({ length: 325 }, (_, index) => `<p><a href="/same">Location ${index}</a></p>`).join("");
  const capture = await buildMaterialCapture({ document: document(`<main><p>${long}</p>${links}<p>Final source statement</p><a href="/last.pdf">Last document</a></main>`) });
  assert.ok(capture.text.length > 48000);
  assert.equal(capture.links.length, 326);
  assert.equal(new Set(capture.links.map(link => link.locator)).size, 326);
  assert.equal(capture.links[324]?.text, "Location 324");
  assert.ok(capture.links.every(link => link.blockIndices.length === 0));
  assert.equal(capture.links.at(-1)?.rawUrl, "/last.pdf");
  assert.equal(capture.completeness.links, "complete");
  assertOffsets(capture);
});

test("DOM image inventory retains picture variants, lazy sources, CSS and metadata", async () => {
  const capture = await buildMaterialCapture({ document: document(`<head><meta property="og:image" content="/social.webp"><meta property="og:image:alt" content="Social view"><style>.hero { background-image: url('/hero.avif'); }</style></head>
    <main><figure><picture><source srcset="/small.avif 1x, /large.avif 2x"><img src="/fallback.jpg" data-src="/lazy.webp" data-srcset="/lazy2.webp 2x" alt="Facade" width="800" height="600"></picture><figcaption>Building facade</figcaption></figure>
    <p style="background: url('/inline.png')">Map</p><source data-lazy-srcset="/standalone.webp 1x"></main>`) });
  const candidates = capture.images.flatMap(image => image.candidates);
  for (const raw of ["/social.webp", "/hero.avif", "/small.avif", "/large.avif", "/fallback.jpg", "/lazy.webp", "/lazy2.webp", "/inline.png", "/standalone.webp"]) assert.ok(candidates.some(candidate => candidate.rawUrl === raw), raw);
  const facade = capture.images.find(image => image.alt === "Facade")!;
  assert.equal(facade.caption, "Building facade");
  assert.equal(facade.width, 800);
  assert.deepEqual(facade.blockIndices, []);
  assert.equal(capture.images.find(image => image.candidates.some(candidate => candidate.rawUrl === "/social.webp"))?.alt, "Social view");
  assertOffsets(capture);
});

test("JSON exposes typed readable fields and nested image formats without interpreting descriptions as URLs", async () => {
  const body = { title: "Publisher project", active: true, units: 12, nothing: null,
    images: [{ alt: "Front elevation", caption: "Artist impression", description: "Not a URL", width: 800,
      formats: { thumbnail: { url: "/thumb.webp", width: 200 }, original: { src: "/original.avif" } } }],
    download: "/brochure.pdf", details: { unknownField: "Observed publisher value" } };
  const capture = await buildMaterialCapture({ document: document(JSON.stringify(body), "application/json") });
  assert.match(capture.text, /active \(boolean\): true/);
  assert.match(capture.text, /units \(number\): 12/);
  assert.match(capture.text, /nothing \(null\): null/);
  assert.match(capture.text, /unknownField \(string\): Observed publisher value/);
  assert.ok(!capture.text.includes('{"title"'));
  assert.deepEqual(capture.images.flatMap(image => image.candidates.map(candidate => candidate.rawUrl)), ["/thumb.webp", "/original.avif"]);
  assert.ok(capture.images.every(image => image.alt === "Front elevation" && image.caption === "Artist impression"));
  assert.equal(capture.attachments.length, 1);
  assert.ok(!capture.links.some(link => ["Front elevation", "Artist impression", "Not a URL"].includes(link.rawUrl)));
  assertOffsets(capture);
});

test("unsafe references remain observations, never fetch permissions", async () => {
  const capture = await buildMaterialCapture({ document: document(`<main><p>References <a href="http://127.0.0.1/private.pdf">Private</a><a href="javascript:alert(1)">Script</a><a href="https://public.example.com/file.pdf">Public</a></p>
    <img src="http://169.254.169.254/private.png" alt="Unfetchable image"></main>`) });
  assert.equal(capture.links[0]?.rawUrl, "http://127.0.0.1/private.pdf");
  assert.equal(capture.links[0]?.fetchAllowed, false);
  assert.equal(capture.links[1]?.fetchAllowed, false);
  assert.equal(capture.links[2]?.fetchAllowed, true);
  assert.equal(capture.images[0]?.candidates[0]?.rawUrl, "http://169.254.169.254/private.png");
  assert.equal(capture.images[0]?.candidates[0]?.resolvedUrl, null);
});

test("native Krisha image variants retain exact row locators, evidence and separate groups", async () => {
  const complex = { layouts: [{ id: 1, rooms: 2, square: 60, price: 30000000, mainPhoto2x: "/layout@2x.jpg", mainPhotoSmall: "/layout-small.jpg" },
    { id: 2, rooms: 3, square: 90, mainPhotoLarge: "/second.jpg" }],
    photos: [{ src: "/gallery.jpg", alt: "Gallery facade" }], constructionProgress: [{ date: "2026-09", description: "Foundation completed" }], unknownPublisherField: "Additional content" };
  const capture = await buildMaterialCapture({ document: document(`<div class="offer__content"><section><h1>Native complex</h1></section></div>
    <script>window.data = ${JSON.stringify({ complex })};</script>`) });
  for (const [url, row] of [["/layout@2x.jpg", 0], ["/layout-small.jpg", 0], ["/second.jpg", 1]] as const) {
    const image = capture.images.find(image => image.candidates.some(candidate => candidate.rawUrl === url))!;
    const block = capture.blocks.find(block => block.locator === `json:window.data.complex.layouts[${row}]`)!;
    assert.ok(image);
    assert.deepEqual(image.blockIndices, [block.index]);
    assert.equal(block.group, block.locator);
    assert.ok(image.locator.startsWith(`${block.locator}.mainPhoto`));
  }
  const gallery = capture.images.find(image => image.locator === "json:window.data.complex.photos[0].src")!;
  assert.equal(capture.blocks[gallery.blockIndices[0]!]!.locator, gallery.locator);
  assert.match(capture.text, /Foundation completed/);
  assert.ok(!capture.text.includes("Additional content"));
  assert.ok(capture.metadata.some(item => item.key === "capture:excluded_native_field:unknown" && item.rawValue === "unknownPublisherField"));
  assert.equal(capture.completeness.text, "partial");
  assert.equal(capture.text.split("Комнат: 2").length - 1, 1);
  assert.ok(!capture.text.includes("rooms (number): 2"));
  assertOffsets(capture);
});

test("PDF extraction keeps exact fragments, uncovered page text and honest missing OCR pages", async () => {
  const extraction: DocumentExtraction = { status: "partial", text: "not a parallel text source", pages: [
    { number: 1, text: "Lead 😀 quote tail", fragments: [{ start: 5, end: 13, text: "😀 quote", locator: "pdf:page:1:fragment:0" }] },
    { number: 2, text: "", fragments: [] }, { number: 4, text: "Last page", fragments: [] }],
    needsOcrPages: [2], language: "unknown", parserVersion: "pdf-test-1", warnings: ["PDF has 5 pages; only the first 4 were extracted"] };
  const capture = await buildMaterialCapture({ document: document("%PDF-1.7\nprivate original", "application/pdf"), extraction });
  assert.deepEqual(capture.completeness.missingPages, [2, 3, 5]);
  assert.equal(capture.completeness.text, "partial");
  const quote = capture.blocks.find(block => block.locator === "pdf:page:1:fragment:0")!;
  assert.equal(capture.text.slice(quote.start, quote.end), "😀 quote");
  assert.equal(quote.page, 1);
  assert.ok(capture.text.includes("Lead") && capture.text.includes("tail") && capture.text.includes("Last page"));
  assert.ok(!capture.text.includes("not a parallel text source"));
  assert.equal(capture.completeness.images, "partial");
  assertOffsets(capture);
});

test("PDF font runs become bounded readable blocks without losing source text or page offsets", async () => {
  const text = Array.from({ length: 600 },(_,index) => `word${index}`).join(' ') + '\n\nLast paragraph 😀';
  const fragments = [...text.matchAll(/\S+/gu)].map(match => ({ text: match[0],start: match.index,end: match.index + match[0].length,
    locator: `page:1:text:${match.index}-${match.index + match[0].length}` }));
  const extraction: DocumentExtraction = { status: 'ready',text,pages: [{ number: 1,text,fragments }],
    needsOcrPages: [],language: 'unknown',parserVersion: 'pdf-test-1',warnings: [] };
  const capture = await buildMaterialCapture({ document: document('%PDF-1.7\nretained original','application/pdf'),extraction });
  assert.equal(capture.text,text);
  assert.ok(capture.blocks.length < 5,'font runs must not consume hundreds of model inventory items');
  assert.ok(capture.blocks.every(block => block.end - block.start <= 4000 && block.page === 1));
  assert.equal(capture.blocks.map(block => capture.text.slice(block.start,block.end)).join(''),text);
  assert.equal(capture.completeness.text,'complete');
  assertOffsets(capture);
});

test("normalized document pages retain their own fragments and OCR status without fabricating text from unknown bytes", async () => {
  const record = normalized("target");
  record.pages = [{ number: 1, text: "OCR readable page", fragments: [] }, { number: 3, text: "Third page", fragments: [] }];
  record.extractionStatus = "needs_ocr";
  record.parserVersion = "ocr-existing";
  record.metadata.needsOcrPages = [2];
  const capture = await buildMaterialCapture({ document: document("%PDF-1.7\nraw", "application/pdf"), normalized: record });
  assert.equal(capture.origin.textOrigin, "ocr");
  assert.deepEqual(capture.completeness.missingPages, [2]);
  assert.match(capture.text, /OCR readable page/);
  const unavailable = await buildMaterialCapture({ document: document("unknown bytes", "application/octet-stream"), normalized: normalized("projection") });
  assert.equal(unavailable.completeness.text, "unavailable");
  assert.equal(unavailable.text, "");
});

test("independent targets receive identical authoritative capture identity and raw changes alter it", async () => {
  const raw = document("<main><p>Authoritative publisher body</p><a href='/file.pdf'>Document</a></main>");
  const first = await buildMaterialCapture({ document: raw, normalized: normalized("first-target") });
  const second = await buildMaterialCapture({ document: { ...raw, fetchedAt: "different observation time" }, normalized: normalized("second-target") });
  assert.deepEqual(first, second);
  assert.deepEqual(first, await buildMaterialCapture({ document: raw }));
  assert.notEqual(first.captureHash, (await buildMaterialCapture({ document: { ...raw, body: Buffer.from(`${Buffer.from(raw.body).toString()}<!-- changed original -->`) } })).captureHash);
});

test("malformed JSON and absent PDF extraction cannot claim complete readable material", async () => {
  const json = await buildMaterialCapture({ document: document('{"broken":', "application/json") });
  assert.equal(json.completeness.text, "unavailable");
  assert.equal(json.completeness.links, "partial");
  assert.equal(json.text, "");
  const pdf = await buildMaterialCapture({ document: document("%PDF-1.7\nraw", "application/pdf") });
  assert.equal(pdf.completeness.text, "unavailable");
  assert.ok(pdf.completeness.limitations.some(reason => reason.includes("unsupported")));
});

test("inconsistent document fragments remain partial and cannot corrupt readable page offsets", async () => {
  const extraction: DocumentExtraction = { status: "ready", text: "ignored aggregate", pages: [
    { number: 1, text: "Actual source text", fragments: [{ start: 0, end: 6, text: "Forged", locator: "untrusted:fragment" }] }],
    needsOcrPages: [], language: "unknown", parserVersion: "pdf-test", warnings: [] };
  const capture = await buildMaterialCapture({ document: document("%PDF-1.7\nraw", "application/pdf"), extraction });
  assert.equal(capture.text, "Actual source text");
  assert.equal(capture.completeness.text, "partial");
  assert.ok(!capture.blocks.some(block => block.locator === "untrusted:fragment"));
  assertOffsets(capture);
  const html = await buildMaterialCapture({ document: document("<main><p>Full original HTML</p></main>"), extraction });
  assert.equal(html.text, "Full original HTML");
});

test("page-review consumer sees native own material without secondary interface dumps or duplicated gallery fields", async () => {
  // Shape reduced from the preserved native capture: secondary sell cards are not own
  // complex prose, while layouts/photos already have readable cardReading blocks.
  const complex = { name: "Native residential complex", stateText: "Under construction",
    layouts: [{ id: 1, rooms: 2, square: 60, mainPhoto2x: "/layout.jpg" }],
    photos: [{ src: "/gallery.jpg", w: 750, h: 470 }],
    secondary: { sell: { adverts: [{ owner: { label: "UI_OWNER_LABEL" }, contactsInfo: { title: "UI_CONTACT_TITLE" },
      statusBadge: "UI_STATUS_BADGE", services: { promoted: true }, image: "/secondary.jpg", url: "/secondary-advert" }] } },
    leadFormVisibility: true, rating: { vote: "UI_VOTE", isEnabled: true },
    workTime: { from: "09:30", to: "18:30", isNowWorks: true }, map: { lat: 49.95, lon: 82.61 },
    infrastructure: [{ name: "Nearby school", distance: "300 m" }], constructionProgress: [{ date: "2026-09", description: "Foundation completed" }] };
  const capture = validateMaterialCapture(await buildMaterialCapture({ document: document(`<div class="offer__content"><section><h1>Own material</h1><p>Purchase terms remain readable.</p></section></div><script>window.data = ${JSON.stringify({ complex })};</script>`) }));
  const scope = fullPageReviewScope(capture);
  const consumerText = scope.blockIndices.map(index => {
    const block = capture.blocks[index]!;
    return capture.text.slice(block.start, block.end);
  }).join("\\n");
  for (const meaningful of ["Purchase terms remain readable", "Under construction", "Nearby school", "Foundation completed", "Комнат: 2"]) assert.ok(consumerText.includes(meaningful));
  assert.ok(consumerText.includes("09:30") && consumerText.includes("49.95") && consumerText.includes("82.61"));
  for (const excluded of ["UI_OWNER_LABEL", "UI_CONTACT_TITLE", "UI_STATUS_BADGE", "UI_VOTE", "leadFormVisibility", "w (number)", "h (number)"]) assert.ok(!consumerText.includes(excluded), excluded);
  assert.ok(!capture.blocks.some(block => block.locator.startsWith("json:window.data.complex.secondary")));
  assert.equal(capture.blocks.filter(block => block.locator === "json:window.data.complex.photos[0].src").length, 1);
  assert.ok(capture.metadata.some(item => item.key === "capture:excluded_native_field:ancillary" && item.locator === "json:window.data.complex.secondary"));
  assert.ok(capture.images.some(image => image.candidates.some(candidate => candidate.rawUrl === "/secondary.jpg")));
  assert.ok(capture.links.some(link => link.rawUrl === "/secondary-advert"));
  assert.equal(capture.completeness.text, "complete");
  // An unknown generic API is not subjected to the known native publisher's exclusions.
  const generic = validateMaterialCapture(await buildMaterialCapture({ document: document(JSON.stringify(complex), "application/json") }));
  assert.ok(generic.text.includes("UI_OWNER_LABEL"));
  assert.ok(generic.text.includes("leadFormVisibility (boolean): true"));
});

test("full-page inventory never borrows article claims for nearby or excluded references", async () => {
  const paragraphs = Array.from({ length: 324 }, (_, index) => `<p>Independent article paragraph ${index}.</p>`).join("");
  const capture = validateMaterialCapture(await buildMaterialCapture({ document: document(`<body><img src="/pixel.gif">Loose body introduction.
    <noscript><iframe src="/measurement-frame"></iframe></noscript>
    <header><div class="site-wrapper"><a href="/banner"><img src="/banner.jpg"></a>
      <div class="header-content"><p>Header announcement</p><p>Another header announcement</p></div></div></header>
    <div class="page-wrapper"><div><img src="/isolated.jpg"></div><main><article>${paragraphs}</article></main></div>
    <figure><a href="/photo-page"><picture><img src="/local-photo.jpg"></picture></a><figcaption>Local photo caption</figcaption></figure>
    <p>Local paragraph context <a href="/local-empty"></a><img src="/inline.jpg"></p>
    <p><a href="/own-text">Own linked text</a></p></body>`) }));
  const image = (url: string) => capture.images.find(item => item.candidates.some(candidate => candidate.rawUrl === url))!;
  const link = (url: string) => capture.links.find(item => item.rawUrl === url)!;
  for (const url of ["/pixel.gif", "/banner.jpg", "/isolated.jpg"]) assert.deepEqual(image(url).blockIndices, [], url);
  for (const url of ["/measurement-frame", "/banner"]) assert.deepEqual(link(url).blockIndices, [], url);
  for (const url of ["/local-photo.jpg", "/inline.jpg"]) assert.deepEqual(image(url).blockIndices, [], url);
  for (const url of ["/photo-page", "/local-empty", "/own-text"]) assert.deepEqual(link(url).blockIndices, [], url);
  assert.equal(capture.images.length, 5);
  assert.equal(capture.links.length, 5);
});

test("literal fullscreen and lazy-load image references precede a placeholder with exact attribute provenance", async () => {
  const capture = await buildMaterialCapture({ document: document(`<main><p>Project gallery</p><img
    data-fullscreen-img="https://cdn.example.com/original.jpg"
    data-lazy-load-url="https://cdn.example.com/display.jpg" src="/placeholder.svg"></main>`) });
  assert.equal(capture.images.length, 1);
  assert.deepEqual(capture.images[0]!.candidates.map(candidate => candidate.rawUrl),
    ["https://cdn.example.com/original.jpg", "https://cdn.example.com/display.jpg", "/placeholder.svg"]);
  for (const attribute of ["data-fullscreen-img", "data-lazy-load-url"]) {
    const observation = capture.metadata.find(item => item.key === `image:${attribute}`);
    assert.ok(observation?.locator.endsWith(`@${attribute}`));
  }
});
