import { load } from "cheerio";
import { normalizeText, sha256 } from "./hash.js";
import { validatePublicUrl } from "./http.js";
import type { BrowserAdvertisement, SourceImageCandidate } from "./types.js";
import type { GoogleCreative } from "./google-ads.js";

const MAX_IMAGES = 100;
const ARTICLE_REGIONS = ["[itemprop='articleBody']", ".article__body", ".article-body", ".article-text", ".article-content", ".news-text", ".news-content", ".newscont .text", ".entry-content", ".post-content", ".content_text", "article", "main"];
const ORIGINAL_IMAGE_ATTRIBUTES = ["data-fullscreen-img", "data-original", "data-full", "data-large", "data-lazy-load-url"];
const EXCLUDED = "nav, header, footer, aside, [role='navigation'], [hidden], [aria-hidden='true'], .related, .related-news, .recommendations, .read-more, .read-also, .comments, .share, .author, .avatar, .logo, .icon";
const DECORATION = /(?:^|[\s/_-])(?:logo|avatar|icon|sprite|emoji|tracking|pixel)(?:[\s/_.-]|$)/i;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? normalizeText(value) : undefined;
}
function dimension(value: unknown): number | undefined {
  const number = typeof value === "number" || typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 && number <= 100_000 ? number : undefined;
}

/** URL validation only; DNS, redirects and image bytes are checked by the image collector. */
export function createImageCandidate(raw: unknown, sourceUrl: string, details: Omit<SourceImageCandidate, "url">, baseUrl = sourceUrl): SourceImageCandidate | undefined {
  if (typeof raw !== "string" || !raw.trim() || /[\u0000-\u001f\u007f]/u.test(raw)) return undefined;
  try {
    const url = validatePublicUrl(new URL(raw.trim(), baseUrl).toString());
    if (/\.(?:svgz?|avif|gif)$/i.test(url.pathname)) return undefined;
    return { ...details, url: url.toString() };
  } catch { return undefined; }
}

/** Selects only a literal public source from a srcset; it never manufactures a larger URL. */
export function bestImageSrcset(srcset: string | undefined, sourceUrl: string): { url: string; width?: number } | undefined {
  if (!srcset) return undefined;
  const candidates: { url: string; width?: number; score: number; kind: string }[] = [];
  // A URL token can itself contain commas (signed CDN URLs do); separators trail a URL or its descriptor.
  const expression = /\s*([^\s]+)\s*/gy;
  let position = 0;
  while (position < srcset.length && candidates.length < 100) {
    expression.lastIndex = position;
    const match = expression.exec(srcset);
    if (!match) break;
    let raw = match[1]!;
    position = expression.lastIndex;
    let descriptor = "";
    if (raw.endsWith(",")) raw = raw.replace(/,+$/, "");
    else {
      const end = srcset.indexOf(",", position);
      descriptor = srcset.slice(position, end < 0 ? srcset.length : end).trim();
      position = end < 0 ? srcset.length : end + 1;
    }
    const parsed = descriptor ? /^(\d+(?:\.\d+)?)(w|x)$/.exec(descriptor) : ["", "1", "x"];
    if (!parsed || !(Number(parsed[1]) > 0) || parsed[2] === "w" && !Number.isInteger(Number(parsed[1]))) continue;
    const candidate = createImageCandidate(raw, sourceUrl, { placement: "unknown", provenance: { sourceUrl, locator: "srcset" } });
    if (candidate) candidates.push({ url: candidate.url, ...(parsed[2] === "w" ? { width: Number(parsed[1]) } : {}), score: Number(parsed[1]), kind: parsed[2]! });
  }
  // Mixing width and density descriptors is invalid HTML, not a basis for comparing unrelated units.
  if (new Set(candidates.map((candidate) => candidate.kind)).size > 1) return undefined;
  const best = candidates.sort((a, b) => b.score - a.score)[0];
  return best ? { url: best.url, ...(best.width ? { width: best.width } : {}) } : undefined;
}

export function extractHomeportalImageCandidates(data: unknown, sourceUrl: string): SourceImageCandidate[] {
  const images = object(data).images;
  if (!Array.isArray(images)) return [];
  const candidates: SourceImageCandidate[] = [];
  for (const [index, value] of images.slice(0, MAX_IMAGES).entries()) {
    const image = object(value);
    // Observed objects-detail schema: image_link is original; preview_link is a smaller derivative.
    for (const field of ["image_link", "image_url", "preview_link"]) {
      const candidate = createImageCandidate(image[field], sourceUrl, { placement: "project_gallery",
        provenance: { sourceUrl, locator: `json:$.data.images[${index}].${field}`, quote: text(image[field]) },
        ...(text(image.caption) ? { caption: text(image.caption) } : {}), ...(text(image.alt) ? { alt: text(image.alt) } : {}),
        ...(dimension(image.width) ? { width: dimension(image.width) } : {}), ...(dimension(image.height) ? { height: dimension(image.height) } : {}) }, new URL("/", sourceUrl).toString());
      if (candidate) { candidates.push(candidate); break; }
    }
  }
  return candidates;
}

interface HtmlImageOptions {
  placement?: SourceImageCandidate["placement"];
  /** Explicit region supplied only for an already identified gallery/ad/frame. */
  regionSelector?: string;
  includeMetadata?: boolean;
  locatorPrefix?: string;
}

export function extractHtmlImageCandidates(html: string, sourceUrl: string, options: HtmlImageOptions = {}): SourceImageCandidate[] {
  const $ = load(html);
  const placement = options.placement ?? "article";
  const prefix = options.locatorPrefix ?? "html";
  const candidates: SourceImageCandidate[] = [];
  const add = (raw: unknown, locator: string, fields: Partial<SourceImageCandidate> = {}, base = sourceUrl) => {
    if (candidates.length >= MAX_IMAGES) return;
    const candidate = createImageCandidate(raw, sourceUrl, { ...fields, placement, provenance: { sourceUrl, locator, ...(typeof raw === "string" ? { quote: raw } : {}) } }, base);
    if (candidate && !DECORATION.test(new URL(candidate.url).pathname) && !candidates.some((entry) => entry.url === candidate.url && entry.provenance.locator === locator)) candidates.push(candidate);
  };
  if (options.includeMetadata !== false) {
    let current: { url: string; locator: string; alt?: string; width?: number; height?: number } | undefined;
    const flush = () => { if (current) add(current.url, current.locator, { alt: current.alt, width: current.width, height: current.height }); current = undefined; };
    $("meta[property], meta[name]").each((index, node) => {
      const key = ($(node).attr("property") ?? $(node).attr("name") ?? "").toLowerCase();
      const value = $(node).attr("content");
      if (/^(?:og:image(?::url)?|twitter:image(?::src)?)$/.test(key)) { flush(); if (value) current = { url: value, locator: `${prefix}:meta:${key}:${index}` }; }
      else if (current && /^(?:og:image|twitter:image):(?:alt|width|height)$/.test(key)) {
        if (key.endsWith(":alt")) current.alt = text(value);
        if (key.endsWith(":width")) current.width = dimension(value);
        if (key.endsWith(":height")) current.height = dimension(value);
      }
    });
    flush();
    const visitImage = (value: unknown, path: string) => {
      for (const [index, entry] of (Array.isArray(value) ? value : [value]).slice(0, MAX_IMAGES).entries()) {
        const image = object(entry);
        const raw = typeof entry === "string" ? entry : image.contentUrl ?? image.url;
        add(raw, `${path}[${index}]${typeof entry === "string" ? "" : image.contentUrl ? ".contentUrl" : ".url"}`, {
          caption: text(image.caption) ?? text(image.name), alt: text(image.description), author: text(image.creditText) ?? text(object(image.author).name) ?? text(image.author),
          width: dimension(image.width), height: dimension(image.height) });
      }
    };
    const visit = (value: unknown, path: string, depth: number) => {
      if (depth > 8 || candidates.length >= MAX_IMAGES) return;
      if (Array.isArray(value)) { value.slice(0, MAX_IMAGES).forEach((entry, index) => visit(entry, `${path}[${index}]`, depth + 1)); return; }
      const row = object(value);
      const types = Array.isArray(row["@type"]) ? row["@type"] : [row["@type"]];
      if (types.some((type) => typeof type === "string" && /^(?:NewsArticle|Article|ReportageNewsArticle|BlogPosting|Residence|ApartmentComplex|RealEstateListing|Product)$/.test(type))) {
        visitImage(row.image, `${path}.image`);
      }
      if (row["@graph"]) visit(row["@graph"], `${path}.@graph`, depth + 1);
      if (row.mainEntity) visit(row.mainEntity, `${path}.mainEntity`, depth + 1);
    };
    $("script[type='application/ld+json']").each((index, node) => {
      try { visit(JSON.parse($(node).text()), `${prefix}:script:ld+json:${index}`, 0); } catch { /* Optional malformed JSON-LD is not an executable image source. */ }
    });
  }
  $(EXCLUDED).remove();
  // Semantic slides, numbered photos and explicitly grouped lightboxes may live
  // outside article/main. Do not scan unrelated page images as a fallback.
  const lightboxSelector = "a.lightbox-group-gallery-item[data-group][href]";
  const selector = options.regionSelector ?? ARTICLE_REGIONS.find((selector) => $(selector).length) ??
    `[aria-roledescription='slide'], [data-photo-id]:has(img[data-fullscreen-img], img[data-lazy-load-url]), ${lightboxSelector}`;
  $(selector).each((regionIndex, region) => {
    const imageSelector = "img, video[poster], [data-original][style]";
    $(region).find(imageSelector).add($(region).filter(imageSelector)).each((index, node) => {
      const image = $(node);
      if (image.closest(EXCLUDED).length || DECORATION.test(`${image.attr("class") ?? ""} ${image.attr("alt") ?? ""} ${image.attr("src") ?? ""}`)) return;
      const background = !image.is("img, video");
      if (background && !/(?:^|;)\s*background(?:-image)?\s*:/i.test(image.attr("style") ?? "")) return;
      const width = dimension(image.attr("width"));
      const height = dimension(image.attr("height"));
      const sources = image.parent("picture").children("source").toArray().filter((source) => {
        const type = $(source).attr("type")?.trim();
        return !type || /^image\/(?:jpeg|png|webp)(?:\s*;|$)/i.test(type);
      }).map((source) => $(source).attr("srcset") ?? $(source).attr("data-srcset"));
      const variants = [image.attr("data-srcset"), image.attr("srcset"), ...sources].flatMap((srcset) => {
        const best = bestImageSrcset(srcset, sourceUrl); return best ? [best] : [];
      });
      const best = variants.sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
      // Ordinary enclosing links remain navigation even when they end in .jpg.
      // A grouped lightbox explicitly declares its href as the displayed media.
      const originalAttribute = ORIGINAL_IMAGE_ATTRIBUTES.find(attribute => image.attr(attribute));
      const original = originalAttribute ? image.attr(originalAttribute) : undefined;
      const lightboxHref = image.closest(lightboxSelector).attr("href");
      const lightbox = lightboxHref && /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(lightboxHref) ? lightboxHref : undefined;
      const raw = original ?? lightbox ?? best?.url ?? image.attr("poster") ?? image.attr("data-src") ?? image.attr("src");
      if (!original && !lightbox && !best && (width !== undefined && width < 64 || height !== undefined && height < 64)) return;
      const caption = text(image.closest("figure").find("figcaption").first().text());
      const originalLocator = originalAttribute === "data-fullscreen-img" || originalAttribute === "data-lazy-load-url" ? `:${originalAttribute}` : original ? ":original" : lightbox ? ":lightbox-href" : best ? ":srcset" : "";
      add(raw, `${prefix}:${selector}:${regionIndex}:${background ? "background" : image.is("video") ? "video" : "img"}:${index}${originalLocator}`, { alt: text(image.attr("alt")), caption, width: original || lightbox ? undefined : best?.width ?? width, height: original || lightbox || best ? undefined : height,
        author: text(image.attr("data-author")) });
    });
  });
  return candidates;
}

/** Reads only the selected creative and explicitly captured frames, never the library's image grid. */
export function extractAdvertisementImageCandidates(source: string | GoogleCreative, sourceUrl: string, ad: BrowserAdvertisement): SourceImageCandidate[] {
  if (typeof source !== "string") {
    const url = new URL(sourceUrl);
    if (url.origin !== "https://adstransparency.google.com" || url.pathname !== "/anji/_/rpc/LookupService/GetCreativeById" ||
      source.id !== ad.id || source.advertiserId !== ad.advertiserId || source.countryEntry["1"] !== 2398) return [];
    const candidates: SourceImageCandidate[] = [];
    for (const markup of source.markup) {
      candidates.push(...extractHtmlImageCandidates(`<div data-saq-image-region>${markup}</div>`, sourceUrl, {
        placement: "advertisement", regionSelector: "[data-saq-image-region]", includeMetadata: false,
        locatorPrefix: `json:creative:${ad.id}:native-creative:1.5[*].3.2:capture-sha256:${source.responseSha256}`,
      }));
    }
    return candidates.slice(0, MAX_IMAGES);
  }
  const $ = load(source);
  const isDetail = new URL(sourceUrl).origin === new URL(ad.url).origin && new URL(sourceUrl).pathname === new URL(ad.url).pathname && new URL(sourceUrl).searchParams.get("id") === new URL(ad.url).searchParams.get("id");
  const meta = /^(?:www\.)?facebook\.com$/.test(new URL(ad.url).hostname);
  let region = meta ? $("[data-saq-advertisement-id]").filter((_index, node) => $(node).attr("data-saq-advertisement-id") === ad.id &&
    !$(node).closest("[hidden], [inert], [aria-hidden='true']").length) : $("creative-details, creative-detail").filter(() => isDetail).first();
  if (meta) {
    // The browser marks only the visible card it matched to a disclosed native ID. A URL or a neighboring card is insufficient.
    if (region.length !== 1) return [];
    const disclosedIds = new Set([...region.text().matchAll(/(?:Library ID|ID в Библиотеке|ID Библиотеки|Идентификатор библиотеки)\s*:\s*(\d{3,30})/gi)].map((match) => match[1]));
    if (disclosedIds.size !== 1 || !disclosedIds.has(ad.id)) return [];
    const nativeCreative = region.find("[data-testid='ad-library-dynamic-content-container']");
    if (nativeCreative.length !== 1) return [];
    region = nativeCreative;
    // This native Meta image is the Page avatar above Sponsored, not the creative.
    region.find("img._8nqq").remove();
  }
  if (!meta && !region.length) {
    const anchor = $("a[href]").toArray().find((node) => {
      try { const url = new URL($(node).attr("href")!, sourceUrl); return url.origin === new URL(ad.url).origin && url.pathname === new URL(ad.url).pathname && (url.searchParams.get("id") ?? ad.id) === ad.id; } catch { return false; }
    });
    if (anchor) {
      region = $(anchor);
      for (let depth = 0; depth < 7 && region.parent().length; depth += 1) {
        const parent = region.parent();
        if (parent.is("body, html") || parent.text().length > 18_000) break;
        const ids = new Set(parent.find("a[href]").toArray().flatMap((node) => {
          try { const url = new URL($(node).attr("href")!, sourceUrl); const id = url.pathname.match(/\/creative\/([^/]+)/)?.[1] ?? (url.pathname === "/ads/library/" ? url.searchParams.get("id") : null); return id ? [id] : []; } catch { return []; }
        }));
        if (ids.size > 1) break;
        region = parent;
        if (/(?:Library ID|ID в Библиотеке|First shown|Первый показ|Started running|Начало показа)/i.test(region.text())) break;
      }
    }
  }
  const captureHash = sha256(source);
  const options: HtmlImageOptions = { placement: "advertisement", regionSelector: "[data-saq-image-region]", includeMetadata: false,
    locatorPrefix: `${meta ? `html:library-id:${ad.id}:native-creative` : "html:creative"}:capture-sha256:${captureHash}` };
  const candidates = region.length ? extractHtmlImageCandidates(`<div data-saq-image-region>${$.html(region)}</div>`, sourceUrl, options) : [];
  // Snapshots belong to a single detail capture, not arbitrary cards on a search page.
  if (!isDetail) return candidates;
  $("script[type='application/json'][data-saq-captured-frames]").each((_index, node) => {
    try {
      const frames = object(JSON.parse($(node).text())).frames;
      if (!Array.isArray(frames)) return;
      for (const [index, value] of frames.slice(0, 4).entries()) {
        const frame = object(value);
        if (typeof frame.html !== "string" || frame.html.length > 2 * 1024 * 1024 || typeof frame.url !== "string") continue;
        const base = frame.url === "about:blank" ? sourceUrl : validatePublicUrl(frame.url).toString();
        candidates.push(...extractHtmlImageCandidates(`<div data-saq-image-region>${frame.html}</div>`, base, { ...options, locatorPrefix: `html:captured-frame:${index}:capture-sha256:${captureHash}` }));
      }
    } catch { /* Unreadable optional snapshot is not an image URL; screenshots/base64 are deliberately ignored. */ }
  });
  return candidates.slice(0, MAX_IMAGES);
}
