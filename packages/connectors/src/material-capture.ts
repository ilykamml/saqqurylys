import { load } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { cardReading, windowData } from "./adapters/krisha-data.js";
import { extractNativeHousingCatalogue } from "./adapters/project-page-facts.js";
import { isPdfDocument } from "./documents.js";
import { decodeText, EXTRACTION_VERSION } from "./extraction.js";
import { sha256 } from "./hash.js";
import { validatePublicUrl } from "./http.js";
import type { MaterialCapture } from "./page-review.js";
import type { DocumentExtraction, ExtractedPage, FetchedDocument, NormalizedSourceRecord } from "./types.js";
import { readableHtml } from "./readable-html.js";
import { instagramPostExtraction } from "./instagram-post.js";
import { INSTAGRAM_POST_TYPE } from "../../analysis-contracts/src/structured-facts.js";
import { readMetaAdMaterial } from "./meta-ad-material.js";
import { readGoogleCreative } from "./google-ads.js";
import { extractAdvertisementImageCandidates } from "./image-candidates.js";
import { FACEBOOK_PHOTO_TYPE, readFacebookPhoto } from "./facebook-gallery.js";

export const MATERIAL_CAPTURE_VERSION = "material-capture-5";
const HTML_CAPTURE_VERSION = "material-capture-6";

export interface BuildMaterialCaptureInput {
  document: FetchedDocument;
  normalized?: NormalizedSourceRecord;
  extraction?: DocumentExtraction;
}

type BlockKind = MaterialCapture["blocks"][number]["kind"];
type ImageCandidate = MaterialCapture["images"][number]["candidates"][number];
const HIDDEN = "script,style,noscript,template,svg,[hidden],[aria-hidden='true'],.cookie-banner,.cookie-consent";
const DOCUMENT_TYPE = /^(?:application\/(?:pdf|(?:vnd\.[^;]+)|msword|rtf|zip|octet-stream)|text\/(?:csv|rtf))$/iu;
const DOCUMENT_EXTENSION = /\.(?:pdf|docx?|odt|rtf|xlsx?|ods|csv|pptx?|odp|zip|7z)(?:$|[?#])/iu;
const IMAGE_KEY = /(?:^|[_\W])(?:images?|photos?|pictures?|thumbnails?|posters?|avatars?|logos?|covers?|mainPhoto\w*|layoutsPhotos|premisesLayoutsPhotos)(?:$|[_\W])/iu;
const IMAGE_EXTENSION = /\.(?:jpe?g|png|gif|webp|avif|svgz?|bmp|tiff?|heic)(?:$|[?#])/iu;
const URL_KEY = /(?:url|uri|href|src|link|photo|image|thumbnail|poster|download|attachment|document|file)$/iu;

function element(node: AnyNode): node is Element {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function readable(value: string): string {
  return value.replace(/[\t\r\n\f \u00a0]+/gu, " ").trim();
}
const TECHNICAL_LINK_RELATIONS: Record<string, true> = {
  stylesheet: true, icon: true, "apple-touch-icon": true, "mask-icon": true, preload: true, prefetch: true, prerender: true,
  modulepreload: true, "dns-prefetch": true, preconnect: true, manifest: true, search: true, serviceworker: true,
};

function keepSemanticMeta(key: string, schemaProperty: boolean): boolean {
  const value = key.trim().toLowerCase();
  return schemaProperty || value.startsWith("og:") || value.startsWith("article:")
    || /^(?:twitter:(?:title|description|site|creator)|description|author|byl|byline|publisher|creator|dc\.(?:creator|date|date\.issued)|date|pub_?date|pubdate|publication(?:_?date|_?time)?|publish(?:ed)?(?:_time|_date)?|publishdate|publishedat|date(?:published|created|modified)|citation_(?:author|publication_date|date)|keywords|news_keywords|language|content-language)$/u.test(value);
}

function isTechnicalResourceLink(node: AnyNode): boolean {
  if (!element(node) || node.name !== "link") return false;
  const attributes = node.attribs;
  const relations = (attributes.rel ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  if (relations.some(relation => Object.hasOwn(TECHNICAL_LINK_RELATIONS, relation))) return true;
  const as = (attributes.as ?? "").toLowerCase();
  if (["font", "image", "script", "style"].includes(as)) return true;
  return /^(?:text\/css|(?:text|application)\/(?:x-)?(?:java|ecma)script|font\/|image\/|application\/(?:x-font-|font-|vnd\.ms-fontobject))/u.test(
    (attributes.type ?? "").split(";", 1)[0]!.trim().toLowerCase());
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dimension(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/u.test(value))) return null;
  // Publisher layout dimensions may be fractional; never overstate observed pixels.
  const parsed = Math.floor(Number(value));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function pointerPart(value: string): string {
  return value.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

/** Resolve an observation, not a fetch permission. DNS/redirects, source rights and host admission remain transport-owned. */
function reference(raw: string, base: string): { resolvedUrl: string | null; fetchAllowed: boolean } {
  if (!raw.trim()) return { resolvedUrl: null, fetchAllowed: false };
  try {
    const resolvedUrl = new URL(raw, base).toString();
    if (/[\u0000-\u0020\u007f]/u.test(raw.trim()) || /%(?![a-f\d]{2})/iu.test(raw)) return { resolvedUrl, fetchAllowed: false };
    try {
      validatePublicUrl(resolvedUrl);
      return { resolvedUrl, fetchAllowed: true };
    } catch { return { resolvedUrl, fetchAllowed: false }; }
  } catch { return { resolvedUrl: null, fetchAllowed: false }; }
}

/** Keep every srcset URL token, including repeated URLs and unsupported image formats. */
function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  let position = 0;
  while (position < value.length) {
    while (position < value.length && /[\s,]/u.test(value[position]!)) position += 1;
    const start = position;
    while (position < value.length && !/\s/u.test(value[position]!)) position += 1;
    let raw = value.slice(start, position);
    if (!raw) break;
    if (raw.endsWith(",")) {
      raw = raw.replace(/,+$/u, "");
      if (raw) urls.push(raw);
      continue;
    }
    urls.push(raw);
    let parentheses = 0;
    while (position < value.length) {
      const character = value[position++]!;
      if (character === "(") parentheses += 1;
      else if (character === ")") parentheses = Math.max(0, parentheses - 1);
      else if (character === "," && !parentheses) break;
    }
  }
  return urls;
}

function cssImages(value: string): string[] {
  const urls: string[] = [];
  for (const declaration of value.matchAll(/(?:^|[;{])\s*(?:background(?:-image)?|border-image(?:-source)?|list-style(?:-image)?|content|(?:-webkit-)?mask(?:-image)?)\s*:\s*([^;}]+)/giu)) {
    for (const match of declaration[1]!.matchAll(/url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s)]*))\s*\)/giu)) {
      urls.push(match[1] ?? match[2] ?? match[3] ?? "");
    }
  }
  return urls;
}

class CaptureBuilder {
  readonly parts: string[] = [];
  length = 0;
  readonly blocks: MaterialCapture["blocks"] = [];
  readonly metadata: MaterialCapture["metadata"] = [];
  readonly links: MaterialCapture["links"] = [];
  readonly images: MaterialCapture["images"] = [];
  readonly attachments: MaterialCapture["attachments"] = [];
  readonly completeness: MaterialCapture["completeness"] = {
    text: "complete", links: "complete", images: "complete", attachments: "complete", missingPages: [], limitations: [],
  };

  limit(reason: string, inventories = false): void {
    this.completeness.text = "partial";
    if (!this.completeness.limitations.includes(reason)) this.completeness.limitations.push(reason);
    if (inventories) {
      this.completeness.links = "partial";
      this.completeness.images = "partial";
      this.completeness.attachments = "partial";
    }
  }

  block(value: string, locator: string, kind: BlockKind, group: string | null, page: number | null = null): number | null {
    if (!value.trim()) return null;
    if (this.length) { this.parts.push("\n\n"); this.length += 2; }
    const index = this.blocks.length;
    const start = this.length;
    this.parts.push(value);
    this.length += value.length;
    this.blocks.push({ index, start, end: this.length, locator, page, group, kind });
    return index;
  }

  meta(key: string, rawValue: string, locator: string): void {
    this.metadata.push({ index: this.metadata.length, key, rawValue, locator });
  }

  link(rawUrl: string, text: string, locator: string, base: string, blockIndices: number[] = []): number {
    const index = this.links.length;
    this.links.push({ index, rawUrl, ...reference(rawUrl, base), text, locator, blockIndices });
    return index;
  }

  image(locator: string, candidates: { rawUrl: string; origin: ImageCandidate["origin"] }[], base: string,
    details: { alt?: string | null; caption?: string | null; width?: number | null; height?: number | null; blockIndices?: number[] } = {}): void {
    if (!candidates.length) return;
    this.images.push({ index: this.images.length, locator, blockIndices: details.blockIndices ?? [],
      candidates: candidates.map(candidate => {
        const resolved = reference(candidate.rawUrl, base);
        return { ...candidate, resolvedUrl: resolved.fetchAllowed ? resolved.resolvedUrl : null };
      }), alt: details.alt ?? null, caption: details.caption ?? null, width: details.width ?? null, height: details.height ?? null });
  }

  attachment(linkIndex: number, locator: string, declaredMediaType: string | null, label: string | null): void {
    this.attachments.push({ index: this.attachments.length, linkIndices: [linkIndex], locator, declaredMediaType, label });
  }
}

async function htmlCapture(builder: CaptureBuilder, html: string, sourceUrl: string, prefix = "html", structuredGroup: string | null = null,
  bytes: Uint8Array = Buffer.from(html), excludedTexts?: ReadonlySet<string>): Promise<void> {
  const extracted = await readableHtml(bytes, sourceUrl);
  let excludedDuplicateConsumed = false;
  for (const block of extracted.blocks) {
    if (!excludedDuplicateConsumed && excludedTexts?.has(readable(block.text))) {
      excludedDuplicateConsumed = true;
      continue;
    }
    const kind: BlockKind = block.tag === "head" ? "heading" : block.tag === "table" ? "table"
      : block.tag === "list" ? "list" : "paragraph";
    builder.block(block.text, `${prefix}/trafilatura:${block.locator}`, kind, structuredGroup ?? "main:trafilatura");
  }
  for (const [key, value] of Object.entries(extracted.metadata)) builder.meta(`trafilatura:${key}`, String(value), "trafilatura:metadata");
  for (const warning of extracted.warnings) builder.limit(warning);
  if (!extracted.blocks.length) builder.limit("Trafilatura did not extract main content; original HTML and observed references are retained.");
  builder.meta("capture:main_text_extractor", `trafilatura-${extracted.version}/readable-html-6`, "trafilatura:version");
  builder.meta("capture:selection_policy", "Library-selected main content; full-page reference observations have no inferred article-block bindings.", "trafilatura:policy");
  const $ = load(html, { scriptingEnabled: false });
  const locations = new Map<AnyNode, string>();
  const pendingNodes = $.root().contents().toArray().reverse();
  while (pendingNodes.length) {
    const node = pendingNodes.pop()!;
    if (element(node)) {
      const parent = node.parent;
      const siblings = parent && "children" in parent ? parent.children : [];
      // A unique structural path does not depend on duplicate publisher IDs or adapter-selected roots.
      const position = siblings.filter(element).indexOf(node) + 1;
      const path = parent ? locations.get(parent) : undefined;
      locations.set(node, `${path ? `${path} > ` : ""}${node.name}:nth-child(${position})`);
    }
    if ("children" in node) for (let index = node.children.length - 1; index >= 0; index -= 1) pendingNodes.push(node.children[index]!);
  }
  const locator = (node: AnyNode) => `${prefix}:${locations.get(node) ?? "document"}`;
  let base = sourceUrl;
  const declaredBase = $("base[href]").first().attr("href");
  if (declaredBase !== undefined) {
    try { base = new URL(declaredBase, sourceUrl).toString(); } catch { /* An invalid HTML base is ignored by the browser as well. */ }
  }
  $("html[lang],title,meta,[itemprop][content],time[datetime]").each((_index, node) => {
    const current = $(node);
    if (current.is("html")) builder.meta("language", current.attr("lang")!, `${locator(node)}@lang`);
    else if (current.is("title")) builder.meta("title", current.text(), locator(node));
    else if (current.is("time")) builder.meta("datetime", current.attr("datetime")!, `${locator(node)}@datetime`);
    else {
      const itemprop = current.attr("itemprop");
      const key = current.attr("property") ?? current.attr("name") ?? itemprop;
      if (key && keepSemanticMeta(key, itemprop !== undefined)) {
        const value = current.attr("content");
        if (value !== undefined) builder.meta(key, value, `${locator(node)}@content`);
      }
    }
  });

  $("a[href],area[href],link[href],iframe[src],object[data],embed[src],audio[src],video[src],source[src]").each((_index, node) => {
    if (isTechnicalResourceLink(node)) return;
    const current = $(node);
    const attribute = current.attr("href") !== undefined ? "href" : current.attr("data") !== undefined ? "data" : "src";
    const raw = current.attr(attribute)!;
    const label = current.clone();
    label.find(HIDDEN).remove();
    const text = readable(label.text() || current.attr("title") || current.attr("aria-label") || current.attr("download") || "");
    const at = `${locator(node)}@${attribute}`;
    const index = builder.link(raw, text, at, base);
    const type = current.attr("type") ?? null;
    // A publisher's alternate JSON representation is the current article, not
    // a separate document attachment. Keep its observation without scheduling
    // redundant collection; ordinary article/API anchors remain fetchable.
    if (current.is("link") && /\balternate\b/iu.test(current.attr("rel") ?? "") &&
      type?.split(";")[0]!.trim().toLowerCase() === "application/json") {
      builder.links[index]!.fetchAllowed = false;
    }
    if (DOCUMENT_EXTENSION.test(raw) || type && DOCUMENT_TYPE.test(type.split(";")[0]!.trim()) || current.attr("download") !== undefined) {
      builder.attachment(index, at, type, text || null);
    }
  });

  $("img,input[type='image'],video[poster],svg image,picture source[src],source[type^='image/'][src],source[srcset],source[data-srcset],source[data-lazy-srcset],link[rel~='icon'],link[rel='apple-touch-icon'],link[rel='image_src'],link[as='image'],object[type^='image/'],embed[type^='image/']").each((_index, node) => {
    const current = $(node);
    if (current.is("source") && current.closest("picture").find("img").length) return;
    if (current.is("source") && current.attr("type") && !current.attr("type")!.startsWith("image/")) return;
    const candidates: { rawUrl: string; origin: ImageCandidate["origin"] }[] = [];
    const sourceNodes = current.is("img") ? current.closest("picture").find("source").toArray().concat([node]) : [node];
    for (const source of sourceNodes.length ? sourceNodes : [node]) {
      const item = $(source);
      for (const attribute of ["data-fullscreen-img", "data-lazy-load-url"] as const) {
        const raw = item.attr(attribute);
        if (raw !== undefined) {
          builder.meta(`image:${attribute}`, raw, `${locator(source)}@${attribute}`);
          candidates.push({ rawUrl: raw, origin: "lazy" });
        }
      }
      for (const attribute of ["src", "poster", "href", "xlink:href", "data"] as const) {
        const raw = item.attr(attribute);
        if (raw !== undefined) candidates.push({ rawUrl: raw, origin: "src" });
      }
      for (const attribute of ["srcset", "data-srcset", "data-lazy-srcset"] as const) {
        const raw = item.attr(attribute);
        if (raw !== undefined) {
          builder.meta(`image:${attribute}`, raw, `${locator(source)}@${attribute}`);
          for (const rawUrl of srcsetUrls(raw)) candidates.push({ rawUrl, origin: attribute === "srcset" ? "srcset" : "lazy" });
        }
      }
      for (const attribute of ["data-src", "data-original", "data-lazy-src", "data-lazy", "data-url", "data-original-src"] as const) {
        const raw = item.attr(attribute);
        if (raw !== undefined) candidates.push({ rawUrl: raw, origin: "lazy" });
      }
    }
    builder.image(locator(node), candidates, base, { alt: current.attr("alt") ?? null,
      caption: readable(current.closest("figure").find("figcaption").first().text()) || null,
      width: dimension(current.attr("width")), height: dimension(current.attr("height")) });
  });
  $("[style],style").each((_index, node) => {
    const current = $(node);
    builder.image(`${locator(node)}${current.is("style") ? "/css" : "@style"}`, cssImages(current.is("style") ? current.text() : current.attr("style")!).map(rawUrl => ({ rawUrl, origin: "css" as const })), base);
  });
  let metadataImage: MaterialCapture["images"][number] | undefined;
  $("meta").each((_index, node) => {
    const current = $(node);
    const key = (current.attr("property") ?? current.attr("name") ?? current.attr("itemprop") ?? "").toLowerCase();
    const raw = current.attr("content");
    if (raw !== undefined && /^(?:og:image(?::(?:url|secure_url))?|twitter:image(?::src)?|image|thumbnailurl)$/u.test(key)) {
      builder.image(`${locator(node)}@content`, [{ rawUrl: raw, origin: "metadata" }], base);
      metadataImage = builder.images.at(-1);
    } else if (metadataImage && /^(?:og:image|twitter:image):(?:alt|width|height)$/u.test(key)) {
      if (key.endsWith(":alt")) metadataImage.alt = raw ?? null;
      else if (key.endsWith(":width")) metadataImage.width = dimension(raw);
      else metadataImage.height = dimension(raw);
    }
  });
  for (const node of $("script[type='application/ld+json'],script[type='application/json']").toArray()) {
    try { await structuredCapture(builder, JSON.parse($(node).text()), `${locator(node)}/json`, base, false); }
    catch { builder.limit(`Unreadable structured JSON at ${locator(node)}; original script remains in the private capture.`, true); }
  }

  const catalogue = extractNativeHousingCatalogue(html, sourceUrl);
  if (catalogue) {
    const locator = catalogue.provenance.locator;
    const blockIndices: number[] = [];
    const overview = builder.block([
      `Каталог ${catalogue.provider}: ${catalogue.name}`,
      catalogue.city && `Город: ${catalogue.city}`, catalogue.address && `Адрес карточки: ${catalogue.address}`,
      catalogue.status && `Заявленный статус карточки: ${catalogue.status}`,
      catalogue.developers.length && `Застройщик по карточке: ${catalogue.developers.join(", ")}`,
    ].filter(Boolean).join("\n"), locator, "structured_field", locator);
    if (overview !== null) blockIndices.push(overview);
    for (const part of catalogue.parts) {
      const index = builder.block([
        `Дом/часть источника ${part.sourcePartId}${part.name ? `: ${part.name}` : ""}`,
        part.address && `Адрес: ${part.address}`, part.status && `Заявленный статус: ${part.status}`,
        part.completion && `Заявленная сдача этой части: ${part.completion.year}${part.completion.quarter ? `, квартал ${part.completion.quarter}` : ""}`,
        part.floors && `Этажность: ${part.floors}`,
        part.geometry && `Геометрия этой части опубликована источником (${part.geometry.type}); не подтверждает совпадение с частями других источников.`,
      ].filter(Boolean).join("\n"), part.provenance.locator, "structured_field", part.provenance.locator);
      if (index !== null) blockIndices.push(index);
    }
    for (const image of catalogue.images) builder.image(image.provenance.locator, [{ rawUrl: image.url, origin: "metadata" }], sourceUrl,
      { alt: image.alt, caption: image.caption, blockIndices });
  }

  // Reuse the native source parser, not a target-bound normalized projection or executable JavaScript.
  if ($( ".offer__content").length && $("script").toArray().some(node => /(?:^|[;\r\n])\s*window\.data\s*=/u.test($(node).text()))) {
    try {
      const native = windowData($);
      if (record(native.complex)) {
        const reading = cardReading($, sourceUrl, native.complex);
        for (const page of reading.pages) for (const fragment of page.fragments) {
          if (fragment.locator?.startsWith("json:")) builder.block(fragment.text, fragment.locator, "structured_field", fragment.locator);
        }
        const nativeBlocks = new Map(builder.blocks.filter(block => block.locator.startsWith("json:window.data.complex")).map(block => [block.locator, block.index]));
        // This is a known publisher schema, not a generic API response. cardReading owns
        // grouped offers/history/photos; interface state and secondary adverts are not prose.
        const roles: Record<string, "content" | "grouped" | "interface" | "ancillary"> = {
          name: "content", address: "content", region: "content", country: "content", stateText: "content",
          priceSquareFrom: "content", priceSquareTo: "content", priceFrom: "content", isSalesCompleted: "content",
          constructionProgress: "content", infrastructure: "content", workTime: "content", map: "content",
          layouts: "grouped", premisesLayouts: "grouped", priceSquareHistory: "grouped", photos: "grouped",
          layoutsPhotos: "grouped", premisesLayoutsPhotos: "grouped",
          secondary: "ancillary",
          id: "interface", urlAlias: "interface", isOnMap: "interface", isPublished: "interface",
          prefix: "interface", layoutPrefix: "interface", secondaryPrefix: "interface", notPartnerPrefix: "interface",
          leadFormVisibility: "interface", regionAlias: "interface", similarSearchUrl: "interface",
          secondaryVisibility: "interface", previewPhoto: "interface",
          isPriceSquareVisible: "interface", freeFormVisibility: "interface", freeCallVisibility: "interface",
          nbTotal: "interface", link: "interface", rating: "interface",
        };
        for (const [key, value] of Object.entries(native.complex)) {
          const at = `json:window.data.complex.${key}`;
          const role = roles[key];
          const substantive = role === "content" && value !== null && (!Array.isArray(value) || value.length > 0);
          // Keep all reference observations, including secondary material, without a second
          // readable dump of native grouped rows or unknown publisher implementation state.
          await structuredCapture(builder, value, at, base, substantive, nativeBlocks);
          if (role !== "content" && role !== "grouped") {
            builder.meta(`capture:excluded_native_field:${role ?? "unknown"}`, key, at);
            if (!role) builder.limit(`Native field ${at} is unclassified; original JSON and reference inventory are retained, but it is not treated as readable project prose.`);
          }
        }
      }
    } catch (error) {
      builder.limit(`Native source fields could not be read: ${error instanceof Error ? error.message : String(error)}`, true);
    }
  }
}

/** JSON becomes typed readable source fields, never a serialized object masquerading as article prose. */
async function structuredCapture(builder: CaptureBuilder, value: unknown, locator: string, base: string, includeText = true,
  nativeBlocks?: ReadonlyMap<string, number>): Promise<void> {
  const rootKey = nativeBlocks ? locator.slice(locator.lastIndexOf(".") + 1) : "value";
  const stack: { value: unknown; path: string; key: string; parent: Record<string, unknown> | null; imageOwner: Record<string, unknown> | null; imageContext: boolean }[] = [
    { value, path: locator, key: rootKey, parent: null, imageOwner: null, imageContext: nativeBlocks !== undefined && IMAGE_KEY.test(rootKey) },
  ];
  while (stack.length) {
    const item = stack.pop()!;
    if (Array.isArray(item.value)) {
      if (!item.value.length && includeText) builder.block(`${item.key} (array): empty`, item.path, "structured_field", item.path);
      for (let index = item.value.length - 1; index >= 0; index -= 1) stack.push({ ...item, value: item.value[index],
        path: nativeBlocks ? `${item.path}[${index}]` : `${item.path}/${index}`, key: `${item.key}[${index}]`, parent: null });
      continue;
    }
    if (record(item.value)) {
      const entries = Object.entries(item.value);
      if (!entries.length && includeText) builder.block(`${item.key} (object): empty`, item.path, "structured_field", item.path);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const [key, child] = entries[index]!;
        stack.push({ value: child, path: nativeBlocks ? `${item.path}.${key}` : `${item.path}/${pointerPart(key)}`, key, parent: item.value,
          imageOwner: item.imageContext && (typeof item.value.alt === "string" || typeof item.value.caption === "string" || typeof item.value.description === "string") ? item.value : item.imageOwner,
          imageContext: item.imageContext || IMAGE_KEY.test(key) || (Array.isArray(item.value["@type"]) ? item.value["@type"] : [item.value["@type"]]).includes("ImageObject") });
      }
      continue;
    }
    const scalar = item.value === null ? "null" : String(item.value);
    const type = item.value === null ? "null" : typeof item.value;
    // Native grouped rows already expose these exact fields. Keep unknown fields readable,
    // but associate all image variants with the row rather than manufacturing empty evidence.
    let nativeBlock = nativeBlocks?.get(item.path);
    const parentPath = item.path.slice(0, item.path.lastIndexOf("."));
    const rowBlock = nativeBlocks?.get(parentPath);
    const represented = nativeBlock !== undefined || rowBlock !== undefined && /^(?:id|rooms|square|floor|floorNum|price|priceRange|ownerName|region|mainPhoto2x|mainPhotoLarge|mainPhotoSmall|date)$/u.test(item.key);
    if (nativeBlock === undefined) nativeBlock = rowBlock;
    let blockIndex: number | null = nativeBlock ?? null;
    if (includeText && !represented) {
      if (typeof item.value === "string" && /<\/?(?:html|body|main|article|section|div|p|h[1-6]|ul|ol|table|picture|img|a)(?:\s|>)/iu.test(scalar)) {
        await htmlCapture(builder, scalar, base, `${item.path}/html`, `structured:${item.path}`);
      } else if (typeof item.value === "string" && /^[\[{]/u.test(scalar.trim()) && /[\]}]$/u.test(scalar.trim())) {
        let nested: unknown;
        try { nested = JSON.parse(scalar); } catch { /* Ordinary source text can contain braces. */ }
        if (nested !== undefined) await structuredCapture(builder, nested, `${item.path}/json`, base);
        else blockIndex = builder.block(`${item.key} (${type}): ${scalar}`, item.path, "structured_field", nativeBlocks ? parentPath : item.path.slice(0, item.path.lastIndexOf("/")));
      } else blockIndex = builder.block(`${item.key} (${type}): ${scalar}`, item.path, "structured_field", nativeBlocks ? parentPath : item.path.slice(0, item.path.lastIndexOf("/")));
    }
    if (typeof item.value !== "string") continue;
    const descriptive = /^(?:alt|caption|description|title|name|label)$/iu.test(item.key);
    const urlLike = /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|\.\.?\/)/iu.test(scalar) || IMAGE_EXTENSION.test(scalar) || DOCUMENT_EXTENSION.test(scalar);
    const image = !descriptive && urlLike && (IMAGE_KEY.test(item.key) || IMAGE_EXTENSION.test(scalar) || item.imageContext);
    if (descriptive || !image && !(URL_KEY.test(item.key) && urlLike) && !/^https?:\/\//iu.test(scalar)) continue;
    const blockIndices = blockIndex === null ? [] : [blockIndex];
    if (image) {
      const description = item.imageOwner ?? item.parent;
      builder.image(item.path, [{ rawUrl: scalar, origin: "metadata" }], base, { blockIndices,
        alt: typeof description?.alt === "string" ? description.alt : typeof description?.description === "string" ? description.description : null,
        caption: typeof description?.caption === "string" ? description.caption : null,
        width: dimension(item.parent?.width) ?? dimension(description?.width), height: dimension(item.parent?.height) ?? dimension(description?.height) });
    } else {
      const index = builder.link(scalar, item.key, item.path, base, blockIndices);
      if (DOCUMENT_EXTENSION.test(scalar) || /(?:attachment|download|document|file)$/iu.test(item.key)) builder.attachment(index, item.path,
        typeof item.parent?.encodingFormat === "string" ? item.parent.encodingFormat : typeof item.parent?.contentType === "string" ? item.parent.contentType : null, item.key);
    }
  }
}

function pageCapture(builder: CaptureBuilder, page: ExtractedPage): void {
  if (!page.text.trim()) return;
  if (builder.length) { builder.parts.push("\n\f\n"); builder.length += 3; }
  const offset = builder.length;
  builder.parts.push(page.text);
  builder.length += page.text.length;
  const fragments = [...page.fragments].sort((a, b) => a.start - b.start || a.end - b.end);
  // PDF font runs are evidence coordinates, not semantic paragraphs. Thousands of
  // tiny runs otherwise exhaust model batch item limits before the text budget.
  // Preserve source text/offsets and page boundaries; raw extraction keeps its runs.
  if (fragments.every(fragment => /^page:\d+:text:\d+-\d+$/u.test(fragment.locator ?? '')
    && Number.isSafeInteger(fragment.start) && Number.isSafeInteger(fragment.end)
    && fragment.start >= 0 && fragment.end > fragment.start && fragment.end <= page.text.length
    && page.text.slice(fragment.start,fragment.end) === fragment.text)) {
    let start = 0;
    while (start < page.text.length) {
      let end = Math.min(start + 4000,page.text.length);
      if (end < page.text.length) {
        const line = page.text.lastIndexOf('\n',end);
        const space = page.text.lastIndexOf(' ',end);
        if (line > start) end = line + 1;
        else if (space > start) end = space + 1;
        else if (/[\uD800-\uDBFF]/u.test(page.text[end - 1]!)) end--;
      }
      const paragraph = /\n[^\S\n]*\n/gu;
      paragraph.lastIndex = start;
      const boundary = paragraph.exec(page.text);
      if (boundary && boundary.index < end) end = boundary.index + boundary[0].length;
      if (page.text.slice(start,end).trim()) builder.blocks.push({ index: builder.blocks.length,
        start: offset + start,end: offset + end,locator: `page:${page.number}:text:${start}-${end}`,
        page: page.number,group: `page:${page.number}`,kind: 'paragraph' });
      start = end;
    }
    return;
  }
  let cursor = 0;
  const append = (start: number, end: number, locator: string) => {
    if (!page.text.slice(start, end).trim()) return;
    builder.blocks.push({ index: builder.blocks.length, start: offset + start, end: offset + end, locator, page: page.number, group: `page:${page.number}`, kind: "paragraph" });
  };
  for (const fragment of fragments) {
    if (!Number.isSafeInteger(fragment.start) || !Number.isSafeInteger(fragment.end) || fragment.start < cursor || fragment.end > page.text.length || fragment.end <= fragment.start || page.text.slice(fragment.start, fragment.end) !== fragment.text) {
      builder.limit(`Page ${page.number} contains inconsistent fragment offsets; readable page text is retained without trusting that fragment.`);
      continue;
    }
    append(cursor, fragment.start, `page:${page.number}:text:${cursor}-${fragment.start}`);
    append(fragment.start, fragment.end, fragment.locator ?? `page:${page.number}:text:${fragment.start}-${fragment.end}`);
    cursor = fragment.end;
  }
  append(cursor, page.text.length, `page:${page.number}:text:${cursor}-${page.text.length}`);
}

function documentCapture(builder: CaptureBuilder, input: BuildMaterialCaptureInput): void {
  const extraction = input.extraction;
  const normalized = input.normalized;
  const pages = extraction?.pages ?? normalized?.pages ?? [];
  const status = extraction?.status ?? normalized?.extractionStatus ?? "unsupported";
  const warnings = extraction?.warnings ?? normalized?.warnings ?? [];
  const missing = new Set(extraction?.needsOcrPages ?? (Array.isArray(normalized?.metadata.needsOcrPages)
    ? normalized.metadata.needsOcrPages.filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0) : []));
  for (const page of pages) {
    if (!page.text.trim()) missing.add(page.number);
    pageCapture(builder, page);
  }
  if (!pages.length && extraction?.text) builder.block(extraction.text, "document:text", "paragraph", "document");
  let totalPages = Math.max(0, ...pages.map(page => page.number), ...missing);
  for (const warning of warnings) {
    const total = /^PDF has (\d+) pages; only the first \d+ were extracted$/u.exec(warning)?.[1];
    if (total) totalPages = Math.max(totalPages, Number(total));
    // Source/rights/identity cautions do not mean that extracted text is missing.
    // Text completeness follows parser status, page inventory and offset checks.
    if (!builder.completeness.limitations.includes(warning)) builder.completeness.limitations.push(warning);
  }
  const present = new Set(pages.map(page => page.number));
  // A hostile PDF page count must not allocate an unbounded missing-page array.
  if (totalPages > 100_000) builder.limit(`Document declares ${totalPages} pages; missing page indices beyond 100000 are not enumerated.`);
  for (let number = 1; number <= Math.min(totalPages, 100_000); number += 1) if (!present.has(number)) missing.add(number);
  builder.completeness.missingPages = [...missing].sort((a, b) => a - b);
  if (status !== "ready" || missing.size) builder.limit(`Document text extraction is ${status}${missing.size ? "; pages require OCR or were not captured" : ""}.`);
  builder.completeness.links = "partial";
  builder.completeness.images = "partial";
  builder.completeness.attachments = "partial";
  builder.completeness.limitations.push("Existing document text/pages do not expose a complete inventory of embedded images, annotations, links or attachments; referenced attachments are not downloaded by this builder.");
}

function indexOrigin(document: FetchedDocument, value?: unknown): boolean {
  if (record(value) && typeof value.indexUrl === "string" && typeof value.indexLocator === "string" && typeof value.provider === "string") return true;
  try {
    const url = new URL(document.url);
    return /^(?:news\.google\.com|www\.google\.com|google\.com|www\.bing\.com|www\.duckduckgo\.com|html\.duckduckgo\.com|lite\.duckduckgo\.com|search\.seznam\.cz)$/u.test(url.hostname) && /(?:^\/(?:search|rss|html|lite)(?:\/|$)|^\/$)/u.test(url.pathname);
  } catch { return false; }
}

function krishaSaleLocationMetadata(builder: CaptureBuilder, document: FetchedDocument, normalized: NormalizedSourceRecord | undefined, html: string,
  excludedTexts: Set<string>): boolean {
  if (!normalized || normalized.sourceId !== "krisha-projects" || normalized.kind !== "advertisement") return false;
  const url = new URL(document.url);
  const advertId = /^\/a\/show\/([1-9]\d{0,11})\/?$/u.exec(url.pathname)?.[1];
  const sale = normalized.metadata.krishaSale;
  if (!["krisha.kz", "www.krisha.kz"].includes(url.hostname) || url.protocol !== "https:" ||
    !advertId || normalized.externalId !== advertId || normalized.url !== document.url ||
    normalized.rawHash !== sha256(document.body) || !record(sale) ||
    sale.nativeId !== advertId || sale.section !== "prodazha" || sale.category !== "kvartiry") return false;
  const $ = load(html);
  const data = windowData($);
  const advert = record(data.advert) ? data.advert : undefined;
  if (!advert || String(advert.id) !== advertId || advert.sectionAlias !== "prodazha" || advert.categoryAlias !== "kvartiry" ||
    !Array.isArray(data.adverts) || data.adverts.length > 100) return false;
  const ownRows = data.adverts.filter((entry): entry is Record<string, unknown> => record(entry) && String(entry.id) === advertId);
  if (ownRows.length !== 1) return false;
  const own = ownRows[0]!;
  const address = record(advert.address) ? advert.address : undefined;
  const publisherText = (value: unknown): string | undefined => {
    if (typeof value !== "string") return;
    const valueText = readable(value);
    return valueText && valueText.length <= 500 ? valueText : undefined;
  };
  const fields = [
    ["krisha-sale:own-city", publisherText(own.city), `json:window.data.adverts[${data.adverts.indexOf(own)}].city`],
    ["krisha-sale:own-full-address", publisherText(own.fullAddress), `json:window.data.adverts[${data.adverts.indexOf(own)}].fullAddress`],
    ["krisha-sale:own-street", publisherText(address?.street), "json:window.data.advert.address.street"],
    ["krisha-sale:own-house-number", publisherText(address?.house_num), "json:window.data.advert.address.house_num"],
    ["krisha-sale:own-address-city", publisherText(address?.city), "json:window.data.advert.address.city"],
  ] as const;
  let captured = false;
  for (const [key, value, locator] of fields) {
    if (!value) continue;
    builder.meta(key, value, locator);
    captured = true;
  }
  const descriptionHeadings = $(".offer__bio-title").filter((_, node) => readable($(node).text()) === "Описание");
  const descriptionCandidates = descriptionHeadings.length === 1 ? descriptionHeadings.next(".text").find(".js-description") : $();
  const descriptions = descriptionCandidates.toArray().filter(node => !$(node).closest("[hidden],[aria-hidden='true'],.hidden").length);
  const description = descriptions.length === 1 ? readable($(descriptions[0]!).text()) : "";
  const descriptionLocator = 'html:.offer__bio-title:contains("Описание") + .text > .js-description:0';
  const labelledDescription = `Описание объявления по Krisha: ${description}`;
  if (description && !builder.parts.includes(labelledDescription)) {
    builder.block(labelledDescription, descriptionLocator, "structured_field", "krisha-sale");
    excludedTexts.add(description);
    captured = true;
  }
  const fullAddress = publisherText(own.fullAddress);
  if (fullAddress && !builder.parts.includes(`Адрес по Krisha: ${fullAddress}`)) {
    builder.block(`Адрес по Krisha: ${fullAddress}`, `json:window.data.adverts[${data.adverts.indexOf(own)}].fullAddress`, "structured_field", "krisha-sale");
    captured = true;
  }
  const complexId = typeof advert.complexId === "number" && Number.isSafeInteger(advert.complexId) && advert.complexId > 0
    ? String(advert.complexId) : undefined;
  if (complexId && sale.complexId === complexId && !builder.parts.includes(`Нативный ID ЖК по Krisha: ${complexId}`)) {
    builder.block(`Нативный ID ЖК по Krisha: ${complexId}`, "json:window.data.advert.complexId", "structured_field", "krisha-sale");
    captured = true;
  }
  if (complexId && sale.complexId === complexId) {
    builder.meta("krisha-sale:own-complex-id", complexId, "json:window.data.advert.complexId");
    captured = true;
  }
  const map = record(advert.map) ? advert.map : undefined;
  if (typeof map?.lat === "number" && Number.isFinite(map.lat) && Math.abs(map.lat) <= 90 &&
    typeof map.lon === "number" && Number.isFinite(map.lon) && Math.abs(map.lon) <= 180) {
    builder.meta("krisha-sale:own-map-point", `${map.lat},${map.lon}`, "json:window.data.advert.map");
    captured = true;
  }
  return captured;
}

/**
 * One deterministic private capture of obtained source content. No target, dataset ID,
 * normalized public projection, permission grant, fetch timestamp or model output enters its identity.
 * Candidate references remain observations; this function performs no network or storage operations.
 * Raw HTML is authoritative even when normalized/extracted projections are supplied.
 * Document pages retain exact UTF-16 fragment offsets; missing OCR pages and unavailable
 * embedded inventories are explicit. No text/link-count truncation is applied here.
 */
export async function buildMaterialCapture(input: BuildMaterialCaptureInput): Promise<MaterialCapture> {
  const { document, extraction } = input;
  const builder = new CaptureBuilder();
  const mediaType = document.contentType.split(";")[0]!.trim().toLowerCase();
  const pdf = isPdfDocument(document) || mediaType === "application/pdf";
  // HTML inventory policy changes invalidate semantic reviews; unchanged PDF captures retain their
  // exact v3 identity so already validated document batches remain reusable.
  let parserVersion = pdf ? "material-capture-3" : MATERIAL_CAPTURE_VERSION;
  let textOrigin: MaterialCapture["origin"]["textOrigin"] = "document_text";
  for (const key of ["content-language", "content-disposition", "last-modified", "etag", "link"]) {
    const value = document.headers[key];
    if (value !== undefined) builder.meta(`http:${key}`, value, `http:header:${key}`);
  }
  if (document.filename !== undefined) builder.meta("filename", document.filename, "document:filename");
  if (pdf) {
    parserVersion += `/${extraction?.parserVersion ?? input.normalized?.parserVersion ?? EXTRACTION_VERSION}`;
    textOrigin = /ocr|tesseract/iu.test(extraction?.parserVersion ?? input.normalized?.parserVersion ?? "") ? "ocr" : "document_text";
    documentCapture(builder, input);
  } else {
    const text = decodeText(document.body);
    if (mediaType === FACEBOOK_PHOTO_TYPE) {
      const snapshot = readFacebookPhoto(document);
      parserVersion += "/facebook-native-photo-1";
      for (const header of ["x-saq-capture-origin", "x-saq-status-origin"] as const) {
        builder.meta(`http:${header}`, document.headers[header]!, `http:header:${header}`);
      }
      textOrigin = "publisher_body";
      const locator = "tool:gallery-dl:photo";
      builder.meta("acquisition", `gallery-dl ${snapshot.toolVersion}; album photo metadata, not wall post`, "tool:gallery-dl");
      for (const field of ["id", "user_id", "set_id", "date"] as const) {
        const value = snapshot.photo[field];
        if (value !== null) builder.meta(`photo:${field}`, String(value), `${locator}/${field}`);
      }
      builder.block(snapshot.photo.caption, `${locator}/caption`, "paragraph", "photo");
      builder.image(`${locator}/url`, [{ rawUrl: snapshot.photo.url, origin: "metadata" }], document.url, {});
      builder.limit("Album photo and original image reference only; absent caption is not a missing image. Photo timestamp has no asserted timezone or wall-post date. Project identity, vision and semantics remain separate.");
    } else if (mediaType === INSTAGRAM_POST_TYPE) {
      const post = await instagramPostExtraction(document);
      if (!post) throw new Error("Instagram tool snapshot could not be decoded");
      for (const header of ["x-saq-capture-origin", "x-saq-status-origin"] as const) {
        builder.meta(`http:${header}`, document.headers[header]!, `http:header:${header}`);
      }
      const tool = `tool:${post.snapshot.tool}`;
      builder.meta("acquisition", `${post.snapshot.tool} ${post.snapshot.toolVersion}; tool projection, not publisher HTML/API`, tool);
      for (const field of ["title", "channel", "uploader", "uploaderId", "timestamp"] as const) {
        const value = post.snapshot[field];
        if (value !== null) builder.meta(`post:${field}`, String(value), `${tool}:${field === "uploaderId" ? "uploader_id" : field}`);
      }
      builder.meta("cover:dimensions", "Tool-reported dimensions only; ordinary image download/decoding determines actual pixel dimensions.", `${tool}:thumbnails`);
      builder.block(post.snapshot.caption, `${tool}:description`, "paragraph", "post");
      const transcript = post.snapshot.transcript;
      if (transcript?.status === "ready") {
        builder.meta("transcription:provenance", transcript.provenance, "tool:yt-dlp:transcript");
        builder.meta("transcription:language", transcript.language, "tool:yt-dlp:transcript:language");
        if (transcript.model) builder.meta("transcription:model", transcript.model, "tool:faster-whisper:model");
        const group = transcript.provenance === "machine_transcription:faster-whisper" ? "machine_transcription" : "subtitle_track";
        for (const segment of transcript.segments) {
          const locator = transcript.provenance === "machine_transcription:faster-whisper"
            ? `tool:faster-whisper:transcript:${segment.start}-${segment.end}`
            : `tool:yt-dlp:subtitle:${segment.start}-${segment.end}`;
          builder.block(segment.text, locator, "paragraph", group);
        }
      } else if (transcript && transcript.status !== "disabled") {
        builder.meta("transcription:status", transcript.status, "tool:faster-whisper:status");
      }
      if (post.snapshot.media) {
        parserVersion += "/instagram-native-media-1";
        // One native attachment owns its primary/preview variants; equal URLs are not two photos.
        for (const [index, media] of post.snapshot.media.entries()) {
          const locator = `${tool}/media/${index}`;
          builder.meta("media:url", media.url, `${locator}/url`);
          if (media.previewUrl) builder.meta("media:previewUrl", media.previewUrl, `${locator}/previewUrl`);
          if (media.kind === "video") builder.link(media.url, "url", `${locator}/url`, document.url);
          const imageUrl = media.kind === "image" ? media.url : media.previewUrl;
          if (!imageUrl) continue;
          const candidates = [{ rawUrl: imageUrl, origin: "metadata" as const }];
          if (media.kind === "image" && media.previewUrl && media.previewUrl !== imageUrl) {
            candidates.push({ rawUrl: media.previewUrl, origin: "metadata" });
          }
          builder.image(locator, candidates, document.url, { width: media.width, height: media.height });
        }
      } else await structuredCapture(builder, { cover: post.snapshot.cover }, tool, document.url, false);
      builder.limit(post.snapshot.media
        ? "Caption and ordered tool-reported media obtained; video bytes and full profile/gallery completeness are not established."
        : "Only this post caption and cover were obtained. Video, carousel and profile/gallery completeness are not established.");
    } else if (input.normalized?.sourceId === "meta-ads" && input.normalized.metadata.transport === "meta-ready-collector") {
      textOrigin = "publisher_body";
      parserVersion += "/meta-native-material-1";
      const nativeId = input.normalized.externalId;
      const row = readMetaAdMaterial(document, nativeId);
      const snapshot = record(row.snapshot) ? row.snapshot : {};
      builder.meta("advertiser", String(row.page_name ?? snapshot.page_name ?? ""), `json:meta-ad:${nativeId}/page_name`);
      const creative: Record<string, unknown> = {};
      for (const key of ["body", "title", "caption", "link_description", "link_url", "cta_text", "cards", "images", "extra_texts", "extra_links", "extra_images"]) {
        if (snapshot[key] !== undefined) creative[key] = snapshot[key];
      }
      creative.video_previews = Array.isArray(snapshot.videos) ? snapshot.videos.flatMap(video =>
        record(video) && typeof video.video_preview_image_url === "string" ? [{ image_url: video.video_preview_image_url }] : []) : [];
      await structuredCapture(builder, creative, `json:meta-ad:${nativeId}/snapshot`, document.url);
      if (Array.isArray(snapshot.videos) && snapshot.videos.length) builder.limit("Only native creative copy and preview references were captured; video contents were not read.");
    } else if (input.normalized?.sourceId === "google-ads" && input.normalized.metadata.transport === "google-native-http") {
      const normalized = input.normalized;
      const creative = readGoogleCreative(document, { advertiserId: String(normalized.metadata.advertiserId ?? ""), id: normalized.externalId });
      const native = normalized.metadata.googleNative;
      const sourceUrl = `https://adstransparency.google.com/advertiser/${creative.advertiserId}/creative/${creative.id}?region=KZ`;
      if (normalized.rawHash !== creative.responseSha256 || !record(native) || native.lookupResponseSha256 !== creative.responseSha256
        || normalized.url !== sourceUrl || normalized.metadata.id !== creative.id) throw new Error("Google material capture does not match its native original");
      parserVersion += "/google-native-material-1";
      const locator = `json:1[id=${creative.id}]/native-creative`;
      const proof = normalized.metadata.nativeCreativeTextProof;
      const images = extractAdvertisementImageCandidates(creative, document.url, {
        id: creative.id, advertiserId: creative.advertiserId, url: sourceUrl, text: normalized.text, destinationUrls: [],
        provenance: { sourceUrl: document.url, locator },
      });
      // Only image references inside this creative's Lookup markup can carry retained media evidence.
      const media = Array.isArray(native.media) ? native.media.filter(item => record(item) && images.some(image => image.url === item.url)
        && typeof item.responseSha256 === "string" && /^[a-f0-9]{64}$/u.test(item.responseSha256)
        && ["image/png", "image/jpeg", "image/webp"].includes(String(item.contentType))) : [];
      if (normalized.text) {
        if (!record(proof) || proof.version !== "native-creative-text-1" || proof.platform !== "google-ads"
          || proof.nativeId !== creative.id || proof.advertiserId !== creative.advertiserId || proof.country !== "KZ"
          || proof.countryProof !== "lookup:1.17[1=2398]" || proof.transport !== "google-native-http"
          || proof.sourceUrl !== sourceUrl || proof.captureUrl !== document.url || proof.captureRawHash !== creative.responseSha256
          || proof.copyTextHash !== sha256(normalized.text) || normalized.metadata.text !== normalized.text
          || proof.mode !== normalized.metadata.creativeTextStatus || !["source_text", "ocr_frame_text"].includes(String(proof.mode))
          || proof.locator !== `${locator}${proof.mode === "ocr_frame_text" ? "/ocr:tesseract" : ""}`
          || proof.mode === "ocr_frame_text" && !media.some(item => record(item) && item.ocr === true)) {
          throw new Error("Google creative text proof does not match its native original");
        }
        textOrigin = proof.mode === "ocr_frame_text" ? "ocr" : "publisher_body";
        builder.block(normalized.text, proof.locator, "paragraph", `google-ad:${creative.id}`);
      }
      builder.meta("nativeId", creative.id, "json:1.2");
      builder.meta("advertiserId", creative.advertiserId, "json:1.1");
      if (creative.advertiserName) builder.meta("advertiser", creative.advertiserName, "json:1.22.1");
      for (const image of images) {
        builder.image(image.provenance.locator, [{ rawUrl: image.url, origin: "src" }], document.url, image);
        const acquired = media.find(item => record(item) && item.url === image.url);
        if (record(acquired)) builder.meta("image:responseSha256", String(acquired.responseSha256), image.provenance.locator);
      }
      for (const [index, markup] of creative.markup.entries()) {
        const $ = load(markup);
        $("script,style,noscript,template").remove();
        $("a[href]").each((anchorIndex, anchor) => {
          builder.link($(anchor).attr("href")!, $(anchor).text(), `${locator}/markup:${index}/a:${anchorIndex}`, document.url);
        });
        if ($("iframe,video").length) builder.limit("Only the selected native creative copy and image references were acquired; iframe/video contents were not read.", true);
      }
      if (textOrigin === "ocr") builder.limit("Creative copy is OCR of the acquired image, not a complete visual or video reading. Image hashes identify acquisition, not permission or project ownership.");
    } else if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
      parserVersion = HTML_CAPTURE_VERSION;
      const excludedTexts = new Set<string>();
      const nativeSaleCapture = krishaSaleLocationMetadata(builder, document, input.normalized, text, excludedTexts);
      await htmlCapture(builder, text, document.url, "html", null, document.body, excludedTexts);
      if (nativeSaleCapture) parserVersion += "/krisha-sale-location-1";
    } else if (mediaType === "application/json" || mediaType.endsWith("+json") || /^\)\]\}'/u.test(text)) {
      textOrigin = "api";
      try {
        const value: unknown = JSON.parse(text.replace(/^\)\]\}'[^\n]*(?:\n|$)/u, ""));
        textOrigin = indexOrigin(document, value) ? "index_only" : "api";
        await structuredCapture(builder, value, "json:", document.url);
      } catch { builder.limit("Source JSON could not be decoded; original bytes remain private and no raw code dump is substituted for readable source fields.", true); }
    } else if (mediaType.startsWith("text/")) {
      builder.block(text, "text:0", "paragraph", "document");
    } else if (extraction || input.normalized?.pages.length) {
      parserVersion += `/${extraction?.parserVersion ?? input.normalized?.parserVersion ?? EXTRACTION_VERSION}`;
      textOrigin = /ocr|tesseract/iu.test(extraction?.parserVersion ?? input.normalized?.parserVersion ?? "") ? "ocr" : "document_text";
      documentCapture(builder, input);
    } else builder.limit(`No readable extraction is available for ${mediaType || "unknown content type"}.`, true);
  }
  if (textOrigin === "index_only") builder.limit("Only a search/news index observation was obtained; publisher article/body completeness is not established.");
  if (!builder.blocks.length) {
    builder.completeness.text = "unavailable";
    builder.completeness.limitations.push("No readable source text was captured; metadata or links alone do not establish absence of source claims.");
  }
  if (builder.attachments.length) builder.completeness.limitations.push("Attachments are observed source references, not downloaded or semantically reviewed attachment contents.");
  const capture = { parserVersion, origin: { sourceUrl: document.url, requestedUrl: document.requestedUrl, rawHash: sha256(document.body), contentType: document.contentType, textOrigin },
    text: builder.parts.join(""), blocks: builder.blocks, metadata: builder.metadata, links: builder.links, images: builder.images, attachments: builder.attachments, completeness: builder.completeness };
  // Unlike canonicalJson, JSON.stringify preserves every UTF-16 code unit in evidence and raw URL occurrences.
  return { captureHash: sha256(JSON.stringify(capture)), ...capture };
}
