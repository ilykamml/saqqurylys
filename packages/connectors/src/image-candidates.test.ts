import assert from "node:assert/strict";
import test from "node:test";
import { bestImageSrcset, createImageCandidate, extractAdvertisementImageCandidates, extractHomeportalImageCandidates, extractHtmlImageCandidates } from "./image-candidates.js";
import { HomeportalAdapter } from "./adapters/homeportal.js";
import { createPageAdapter } from "./adapters/page.js";
import { googleNewsAdapter } from "./adapters/google-news.js";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { telegramPreviewAdapter } from "./adapters/telegram.js";
import type { BrowserAdvertisement, FetchResult, HttpClient } from "./types.js";

const sourceUrl = "https://publisher.example.com/news/project";
const fetchedAt = "2026-10-15T10:00:00Z";
function fetched(body: string, url = sourceUrl, contentType = "text/html"): FetchResult {
  return { access: { status: "available", message: "OK", checkedAt: fetchedAt }, record: { externalId: "project", url },
    document: { body: new TextEncoder().encode(body), url, requestedUrl: url, contentType, fetchedAt, status: 200, headers: {} } };
}

test("image URL boundary rejects executable/local/credential-bearing URLs and unsupported formats without inventing replacements", () => {
  const details = { placement: "article" as const, provenance: { sourceUrl, locator: "html:img" } };
  for (const url of ["data:image/svg+xml,<svg/>", "blob:https://publisher.example.com/id", "javascript:alert(1)", "http://127.0.0.1/image.jpg", "http://[::1]/image.jpg", "http://localhost/image.jpg", "https://user:password@cdn.example.com/a.jpg", "https://cdn.example.com/a.svg", "https://cdn.example.com/a.gif", "https://cdn.example.com/a.GIF?version=1", "https://cdn.example.com/a.gif#frame", "https://cdn.example.com:8080/a.jpg", "https://cdn.example.com/a\n.jpg"]) {
    assert.equal(createImageCandidate(url, sourceUrl, details), undefined, url);
  }
  assert.equal(createImageCandidate("/photos/house 1.jpg", sourceUrl, details)?.url, "https://publisher.example.com/photos/house%201.jpg");
});

test("srcset chooses largest real width/density variant and rejects mixed descriptors and private endpoints", () => {
  assert.deepEqual(bestImageSrcset("/small.jpg 320w, //cdn.example.com/large.jpg 1600w, /middle.jpg 800w", sourceUrl), { url: "https://cdn.example.com/large.jpg", width: 1600 });
  assert.deepEqual(bestImageSrcset("/one.jpg 1x, /three.jpg 3x, /two.jpg 2x", sourceUrl), { url: "https://publisher.example.com/three.jpg" });
  assert.equal(bestImageSrcset("/a.jpg 400w, /b.jpg 2x", sourceUrl), undefined);
  assert.equal(bestImageSrcset("data:image/png;base64,AA 4x, http://127.0.0.1/a.jpg 3x, /public.jpg 2x", sourceUrl)?.url, "https://publisher.example.com/public.jpg");
  assert.equal(bestImageSrcset("/cdn/photo.jpg?crop=0,0,800,600 800w, /large.jpg 1600w", sourceUrl)?.width, 1600);
});

test("unsupported picture formats do not hide the available JPEG fallback", () => {
  for (const picture of [
    '<picture><source type="image/avif" srcset="/image?id=avif 1600w"><img src="/house.jpg" width="800" height="600"></picture>',
    '<picture><source srcset="/house.avif 1600w"><img src="/house.jpg" width="800" height="600"></picture>',
    '<picture><img srcset="/house.avif 1600w" src="/house.jpg" width="800" height="600"></picture>',
    '<picture><source type="image/gif" srcset="/image?id=gif 1600w"><img src="/house.jpg" width="800" height="600"></picture>',
    '<picture><source srcset="/house.gif 1600w"><img src="/house.jpg" width="800" height="600"></picture>',
    '<picture><img srcset="/house.GIF?version=1 1600w" src="/house.jpg" width="800" height="600"></picture>',
  ]) {
    assert.deepEqual(extractHtmlImageCandidates(`<article>${picture}</article>`, sourceUrl).map(image => image.url), ["https://publisher.example.com/house.jpg"]);
  }
});

test("image navigation links never replace actual src/srcset resources", () => {
  const html = `<article>
    <a href="/description:building.JPG"><img src="/thumb.jpg" srcset="/medium.jpg 400w, /large.jpg 800w" width="200" height="100"></a>
    <a href="/description:second.png"><img src="/second.png" width="400" height="300"></a>
    <a href="/description:third.webp"><img src="/small.webp" data-original="/original.webp"></a>
  </article>`;
  const images = extractHtmlImageCandidates(html, sourceUrl);
  assert.deepEqual(images.map(image => image.url), [
    "https://publisher.example.com/large.jpg",
    "https://publisher.example.com/second.png",
    "https://publisher.example.com/original.webp",
  ]);
  assert.equal(images[0]!.width, 800);
  assert.match(images[0]!.provenance.locator, /:srcset$/);
  assert.equal(images[1]!.width, 400);
  assert.match(images[2]!.provenance.locator, /:original$/);
});

test("grouped lightboxes retain literal full-size media outside article without sweeping navigation or banners", () => {
  const html = `<a class="lightbox-group-gallery-item" data-group="project" href="/full.jpg"><figure>
      <img src="/thumb.jpg" width="200" height="150" alt="Фасад"><figcaption>Двор</figcaption></figure></a>
    <a href="/navigation.jpg"><img src="/navigation-thumb.jpg"></a><img src="/banner.jpg">
    <div class="related-news"><a class="lightbox-group-gallery-item" data-group="related" href="/neighbor.jpg"><img src="/neighbor-thumb.jpg"></a></div>
    <a class="lightbox-group-gallery-item" data-group="project" href="http://127.0.0.1/private.jpg"><img src="/unsafe-thumb.jpg"></a>`;
  const images = extractHtmlImageCandidates(html, sourceUrl, { placement: "project_gallery" });
  assert.equal(images.length, 1);
  assert.equal(images[0]!.url, "https://publisher.example.com/full.jpg");
  assert.equal(images[0]!.provenance.quote, "/full.jpg");
  assert.match(images[0]!.provenance.locator, /:lightbox-href$/);
  assert.equal(images[0]!.placement, "project_gallery");
  assert.equal(images[0]!.caption, "Двор");
  assert.equal(images[0]!.alt, "Фасад");
  assert.equal(images[0]!.width, undefined);
  assert.equal(images[0]!.height, undefined);
  assert.deepEqual(extractHtmlImageCandidates(html, sourceUrl, { regionSelector: ".selected-creative", includeMetadata: false }), []);
});

test("article images preserve attribution, caption and dimensions but ignore page chrome and related cards", () => {
  const html = `<head><meta property="og:image" content="/original.webp"><meta property="og:image:width" content="1280"><meta property="og:image:height" content="720"><meta property="og:image:alt" content="Строительство"></head>
    <body><header><img src="/header.jpg"></header><img src="/unscoped.jpg"><main><article><div class="article-body"><figure><picture><source srcset="/small.webp 400w, /largest.webp 1800w"><img src="/thumb.jpg" alt="ЖК PARK LINE" width="900" height="600" data-author="Фото автора"></picture><figcaption>Фасад, октябрь 2026</figcaption></figure>
    <img src="/tracking-pixel.gif" width="1" height="1"><div class="avatar"><img src="/author.jpg"></div><div class="related-news"><img src="/other-project.jpg"></div><div class="read-more"><img src="/read-also.jpg"></div><img src="data:image/svg+xml,&lt;svg/&gt;"></div><img src="/outside-body.jpg"></article></main></body>`;
  const images = extractHtmlImageCandidates(html, sourceUrl);
  assert.deepEqual(images.map((image) => image.url), ["https://publisher.example.com/original.webp", "https://publisher.example.com/largest.webp"]);
  assert.equal(images[0]!.width, 1280);
  assert.equal(images[0]!.height, 720);
  assert.equal(images[0]!.alt, "Строительство");
  assert.equal(images[1]!.caption, "Фасад, октябрь 2026");
  assert.equal(images[1]!.alt, "ЖК PARK LINE");
  assert.equal(images[1]!.author, "Фото автора");
  assert.equal(images[1]!.width, 1800);
  assert.ok(images.every((image) => image.provenance.sourceUrl === sourceUrl && image.provenance.locator.startsWith("html:")));
  assert.deepEqual(extractHtmlImageCandidates('<img src="/whole-page.jpg">', sourceUrl), []);
});

test("semantic landing slides retain literal lazy originals without sweeping unscoped banners", () => {
  const html = `<header><img src="/logo.png"></header>
    <div data-original="/banner.jpg" style="background-image:url('/banner-small.jpg')"></div>
    <div aria-roledescription="slide"><div data-original="/facade.jpg" style="background-image:url('/placeholder.jpg')"></div></div>
    <div aria-roledescription="slide"><img data-original="/courtyard.jpg" src="/thumb.jpg"></div>
    <div aria-roledescription="slide"><div class="related-news"><img src="/neighbor.jpg"></div><img src="/tracking-pixel.gif" width="1" height="1"></div>
    <div aria-roledescription="slide"><div data-original="/not-an-image.jpg" style="color:red"></div></div>`;
  const images = extractHtmlImageCandidates(html, sourceUrl);
  assert.deepEqual(images.map(image => image.url), ["https://publisher.example.com/facade.jpg", "https://publisher.example.com/courtyard.jpg"]);
  assert.ok(images.every(image => image.provenance.sourceUrl === sourceUrl && image.placement === "article"));
  assert.match(images[0]!.provenance.locator, /:background:0:original$/);
  assert.equal(images[0]!.provenance.quote, "/facade.jpg");
  assert.deepEqual(extractHtmlImageCandidates(html, sourceUrl, { regionSelector: ".selected-creative", includeMetadata: false }), []);
});

test("a slide's own image or lazy background is retained with the same exclusions", () => {
  const html = `<div aria-roledescription="slide" data-original="/facade.jpg" style="background-image:url('/thumb.jpg')"></div>
    <img aria-roledescription="slide" src="/courtyard.jpg">
    <div aria-roledescription="slide" class="related-news" data-original="/neighbor.jpg" style="background-image:url('/thumb.jpg')"></div>`;
  const images = extractHtmlImageCandidates(html, sourceUrl);
  assert.deepEqual(images.map(image => image.url), ["https://publisher.example.com/facade.jpg", "https://publisher.example.com/courtyard.jpg"]);
});

test("numbered gallery photos retain fullscreen originals instead of shared placeholders", () => {
  const html = `<img data-fullscreen-img="/unscoped-banner.jpg" src="/placeholder.jpg">
    <div data-photo-id="one"><img src="/placeholder.jpg" data-lazy-load-url="/facade-small.jpg" data-fullscreen-img="/facade-original.jpg" width="200" height="120"></div>
    <div data-photo-id="two"><img src="/placeholder.jpg" data-lazy-load-url="/courtyard.jpg"></div>
    <div class="related-news" data-photo-id="three"><img src="/placeholder.jpg" data-fullscreen-img="/neighbor.jpg"></div>
    <div data-photo-id="four"><img src="/placeholder.jpg" data-fullscreen-img="http://127.0.0.1/private.jpg"></div>`;
  const images = extractHtmlImageCandidates(html, sourceUrl, { includeMetadata: false });
  assert.deepEqual(images.map(image => image.url), [
    "https://publisher.example.com/facade-original.jpg", "https://publisher.example.com/courtyard.jpg",
  ]);
  assert.equal(images[0]!.provenance.quote, "/facade-original.jpg");
  assert.equal(images[1]!.provenance.quote, "/courtyard.jpg");
  assert.equal(images[0]!.width, undefined, "Placeholder dimensions must not label the original");
  assert.equal(images[0]!.height, undefined);
});

test("structured article image is retained, publisher logo/ImageObject outside an article is not swept", () => {
  const html = `<script type="application/ld+json">${JSON.stringify({ "@graph": [
    { "@type": "Organization", logo: "https://cdn.example.com/logo.jpg" },
    { "@type": "ImageObject", url: "https://cdn.example.com/unscoped.jpg" },
    { "@type": "NewsArticle", author: { name: "Автор текста" }, image: [{ "@type": "ImageObject", contentUrl: "/house.jpg", caption: "Подлинная подпись", creditText: "Фотограф", width: 1600, height: 900 }] },
  ] })}</script><script type="application/ld+json">broken</script><script>globalThis.__saqImageExecuted=true</script>`;
  const images = extractHtmlImageCandidates(html, sourceUrl);
  assert.equal(images.length, 1);
  assert.equal(images[0]!.url, "https://publisher.example.com/house.jpg");
  assert.equal(images[0]!.caption, "Подлинная подпись");
  assert.equal(images[0]!.author, "Фотограф");
  assert.match(images[0]!.provenance.locator, /@graph\[2\].image\[0\].contentUrl/);
  assert.equal(Reflect.has(globalThis, "__saqImageExecuted"), false);
});

test("observed Homeportal image_link schema uses original rather than derivative, with root-relative fallback", async () => {
  const url = "https://api.homeportal.kz/api/v1/objects-detail/1505";
  const data = { basicData: { name: 'МЖК "PARK LINE"', address: "Усть-Каменогорск, Есенберлина 56" }, images: [
    { id: 5956, object_id: 1505, image_url: "storage/object-images/1505/house 239.png", image_link: "https://api.homeportal.kz/storage/object-images/1505/house 239.png", preview_link: "https://api.homeportal.kz/storage/object-images/1505/house_preview.png" },
    { image_url: "storage/object-images/1505/second.jpg" }, { image_link: "http://127.0.0.1/private.jpg" },
  ] };
  const adapter = new HomeportalAdapter("homeportal-detail");
  const result = fetched(JSON.stringify({ success: true, data }), url, "application/json");
  result.record.externalId = "1505";
  const normalized = await adapter.normalize(result);
  assert.equal(normalized.imageCandidates?.length, 2);
  assert.deepEqual(normalized.imageCandidates, extractHomeportalImageCandidates(data, url));
  assert.equal(normalized.imageCandidates[0]!.url, "https://api.homeportal.kz/storage/object-images/1505/house%20239.png");
  assert.equal(normalized.imageCandidates[1]!.url, "https://api.homeportal.kz/storage/object-images/1505/second.jpg");
  assert.equal(normalized.imageCandidates[0]!.placement, "project_gallery");
  assert.equal(normalized.imageCandidates[0]!.provenance.locator, "json:$.data.images[0].image_link");
  assert.equal(normalized.imageCandidates[0]!.caption, undefined);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  const changed = await adapter.normalize({ ...result, document: { ...result.document!, body: new TextEncoder().encode(JSON.stringify({ success: true, data: { ...data, images: [{ image_link: "https://api.homeportal.kz/storage/object-images/1505/new.jpg" }] } })) } });
  assert.equal(changed.significantHash, normalized.significantHash);
  assert.equal(changed.imageCandidates?.[0]!.url, "https://api.homeportal.kz/storage/object-images/1505/new.jpg");
});

test("ordinary page normalizer emits image-only updates without changing factual/text hashes", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["publisher.example.com"], kind: "project" });
  const first = await adapter.normalize(fetched('<title>ЖК PARK LINE</title><main><p>Строительство в Усть-Каменогорске.</p></main><div class="project-gallery"><img src="/first.jpg"></div>'));
  const second = await adapter.normalize(fetched('<title>ЖК PARK LINE</title><main><p>Строительство в Усть-Каменогорске.</p></main><div class="project-gallery"><img src="/second.jpg"></div>'));
  assert.equal(first.significantHash, second.significantHash);
  assert.equal(first.normalizedHash, second.normalizedHash);
  assert.notEqual(first.rawHash, second.rawHash);
  assert.equal(first.imageCandidates?.[0]!.url, "https://publisher.example.com/first.jpg");
  assert.equal(second.imageCandidates?.[0]!.url, "https://publisher.example.com/second.jpg");
  assert.equal(second.imageCandidates?.[0]!.placement, "project_gallery");
});

test("ordinary news normalizer uses fetched publisher images, never search-index image markup", async () => {
  let available = true;
  const http: HttpClient = { async request(url) {
    if (new URL(url).hostname === "news.google.com") {
      const result = fetched(`<rss><channel><item><title>ЖК PARK LINE</title><link>${sourceUrl}</link><guid>project</guid><description><![CDATA[<img src="https://index.example.com/thumbnail.jpg">Индекс]]></description><source url="https://publisher.example.com">Издание</source></item></channel></rss>`, url, "application/xml");
      return { access: result.access, document: result.document };
    }
    if (!available) return { access: { status: "forbidden", message: "403", checkedAt: fetchedAt } };
    const result = fetched('<title>ЖК PARK LINE</title><meta property="og:image" content="/publisher-original.jpg"><article><p>ЖК PARK LINE в Усть-Каменогорске.</p></article>', url);
    return { access: result.access, document: result.document };
  } };
  const context = { http, settings: { provider: "rss", rssCollectionPermitted: true } };
  const discovery = await googleNewsAdapter.discover({ query: "PARK LINE" }, context);
  const normalized = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovery.records[0]!, context), context);
  assert.equal(normalized.imageCandidates?.[0]!.url, "https://publisher.example.com/publisher-original.jpg");
  assert.equal(normalized.imageCandidates?.[0]!.provenance.sourceUrl, sourceUrl);
  assert.equal(normalized.metadata.publicDisplayPermission, false);
  available = false;
  const indexOnly = await googleNewsAdapter.normalize(await googleNewsAdapter.fetch(discovery.records[0]!, context), context);
  assert.deepEqual(indexOnly.imageCandidates, []);
});

const ad: BrowserAdvertisement = { id: "CR123", url: "https://adstransparency.google.com/advertiser/AR1/creative/CR123?region=KZ", text: "First shown: 1 October 2026", advertiserId: "AR1", destinationUrls: [],
  provenance: { sourceUrl: "https://adstransparency.google.com/advertiser/AR1?region=KZ", locator: "html:creative-detail" } };

test("ad extraction scopes creative cards and captured frames, ignoring other ads and inline screenshots", async () => {
  const html = `<header><img src="https://cdn.example.com/header.jpg"></header><creative-details><img src="https://cdn.example.com/creative.jpg"><video poster="https://cdn.example.com/poster.jpg"></video></creative-details>
    <script type="application/json" data-saq-captured-frames>${JSON.stringify({ frames: [{ url: "https://displayads-formats.googleusercontent.com/frame", html: '<img src="https://cdn.example.com/frame.jpg"><img src="data:image/png;base64,AAAA">' }], visual: { mediaType: "image/png", base64: "AAAA" } })}</script>`;
  const candidates = extractAdvertisementImageCandidates(html, ad.url, ad);
  assert.deepEqual(candidates.map((image) => image.url), ["https://cdn.example.com/creative.jpg", "https://cdn.example.com/poster.jpg", "https://cdn.example.com/frame.jpg"]);
  assert.ok(candidates.every((image) => image.placement === "advertisement"));
  const result = fetched(html, ad.url);
  result.record = { externalId: ad.id, url: ad.url, data: { advertisement: ad, verifiedFilters: { country: "KZ" } } };
  const normalized = await createAdvertisingAdapter("google-ads").normalize(result, { permissions: { automatedCollection: true } });
  assert.deepEqual(normalized.imageCandidates, candidates);
  const library = `<section><a href="${ad.url}">First shown: 1 October 2026</a><img src="https://cdn.example.com/selected.jpg"></section><section><a href="/advertiser/AR1/creative/CR456">First shown: yesterday</a><img src="https://cdn.example.com/other.jpg"></section>`;
  assert.deepEqual(extractAdvertisementImageCandidates(library, ad.provenance.sourceUrl, ad).map((image) => image.url), ["https://cdn.example.com/selected.jpg"]);
});

// Native creative wrapper from /tmp/saq-meta-native-bootstrap-capture.json:
// anonymous KZ Asyl Tau listing, 2026-10-16T20:33:49.571Z, actual native ad 1549679196454906.
test("Meta image extraction uses only the browser-selected visible native card, never a listing neighbor", () => {
  const metaAd: BrowserAdvertisement = { id: "123456", advertiserId: "987654", url: "https://www.facebook.com/ads/library/?id=123456&country=KZ",
    text: "Library ID: 123456\nSponsored\nЖК Сынақ", creativeText: "ЖК Сынақ", destinationUrls: [],
    provenance: { sourceUrl: "https://www.facebook.com/ads/library/?country=KZ&q=Сынақ", locator: "html:library-id:123456" } };
  const html = `<section><span>Library ID: 111111</span><img src="https://cdn.example.com/neighbor.jpg"></section>
    <section hidden data-saq-advertisement-id="123456"><span>Library ID: 123456</span><img src="https://cdn.example.com/hidden.jpg"></section>
    <article data-saq-advertisement-id="123456"><span>Library ID: 123456</span><div data-testid="ad-library-dynamic-content-container"><img width="600" height="400" src="https://cdn.example.com/creative.jpg"><video poster="https://cdn.example.com/poster.jpg"></video></div></article>`;
  const candidates = extractAdvertisementImageCandidates(html, metaAd.provenance.sourceUrl, metaAd);
  assert.deepEqual(candidates.map((candidate) => candidate.url), ["https://cdn.example.com/creative.jpg", "https://cdn.example.com/poster.jpg"]);
  assert.ok(candidates.every((candidate) => candidate.placement === "advertisement" && candidate.provenance.locator.startsWith("html:library-id:123456")));
  assert.deepEqual(extractAdvertisementImageCandidates(html.replace("<article data-saq-advertisement-id=\"123456\"><span>Library ID: 123456</span>", "<article data-saq-advertisement-id=\"123456\"><span>Library ID: 654321</span>"), metaAd.provenance.sourceUrl, metaAd), []);
  assert.deepEqual(extractAdvertisementImageCandidates(`${html}<article data-saq-advertisement-id="123456"><span>Library ID: 123456</span><img src="https://cdn.example.com/ambiguous.jpg"></article>`, metaAd.provenance.sourceUrl, metaAd), []);
  assert.deepEqual(extractAdvertisementImageCandidates(html.replace('data-testid="ad-library-dynamic-content-container"', ""), metaAd.provenance.sourceUrl, metaAd), []);
});

test("the native Meta Page avatar is not a creative image even when it has no disclosed dimensions", () => {
  const ad: BrowserAdvertisement = { id: "1549679196454906", advertiserId: "100088242949424",
    advertiserName: "Tumar Oskemen", url: "https://www.facebook.com/ads/library/?id=1549679196454906&country=KZ",
    text: "Library ID: 1549679196454906\nTumar Oskemen\nSponsored\nASYL TAU", creativeText: "ASYL TAU", destinationUrls: [],
    provenance: { sourceUrl: "https://www.facebook.com/ads/library/?country=KZ&q=Asyl+Tau", locator: "html:library-id:1549679196454906" } };
  const html = `<article data-saq-advertisement-id="1549679196454906"><span>Library ID: 1549679196454906</span>
    <div data-testid="ad-library-dynamic-content-container"><div class="_8nsi _8nqp"><img class="_8nqq img" alt="Tumar Oskemen" src="https://cdn.example.com/page-avatar.jpg"><span>Sponsored</span></div>
    <p>ASYL TAU</p><img alt="" src="https://cdn.example.com/native-creative.jpg"></div></article>`;
  assert.deepEqual(extractAdvertisementImageCandidates(html, ad.provenance.sourceUrl, ad).map((image) => image.url), ["https://cdn.example.com/native-creative.jpg"]);
});

test("Telegram normalizer emits only actual post photo and video poster, not channel avatar or video URL", async () => {
  const url = "https://t.me/s/project_channel";
  const html = `<a class="tgme_channel_info_header_photo"><img src="https://cdn.example.com/avatar.jpg"></a><div class="tgme_widget_message" data-post="project_channel/12"><a class="tgme_widget_message_date" href="https://t.me/project_channel/12"><time datetime="2026-10-15T10:00:00Z"></time></a><span class="tgme_widget_message_author_name">Канал проекта</span><div class="tgme_widget_message_text">ЖК PARK LINE</div><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn.example.com/photo.jpg')"></a><video src="https://cdn.example.com/video.mp4" poster="https://cdn.example.com/poster.jpg"></video></div>`;
  const http: HttpClient = { async request(requestUrl) { const result = fetched(html, requestUrl); return { access: result.access, document: result.document }; } };
  const context = { http, permissions: { automatedCollection: true }, settings: { channels: ["project_channel"] } };
  const discovery = await telegramPreviewAdapter.discover({ url }, context);
  const normalized = await telegramPreviewAdapter.normalize(await telegramPreviewAdapter.fetch(discovery.records[0]!, context), context);
  assert.deepEqual(normalized.imageCandidates?.map((image) => image.url), ["https://cdn.example.com/photo.jpg", "https://cdn.example.com/poster.jpg"]);
  assert.ok(normalized.imageCandidates?.every((image) => image.provenance.sourceUrl === "https://t.me/project_channel/12"));
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
});
