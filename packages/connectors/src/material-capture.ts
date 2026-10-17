import { load } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { cardReading, windowData } from "./adapters/krisha-data.js";
import { isPdfDocument } from "./documents.js";
import { decodeText, EXTRACTION_VERSION } from "./extraction.js";
import { sha256 } from "./hash.js";
import { validatePublicUrl } from "./http.js";
import type { MaterialCapture } from "./page-review.js";
import type { DocumentExtraction, ExtractedPage, FetchedDocument, NormalizedSourceRecord } from "./types.js";

export const MATERIAL_CAPTURE_VERSION = "material-capture-1";

export interface BuildMaterialCaptureInput {
  document: FetchedDocument;
  normalized?: NormalizedSourceRecord;
  extraction?: DocumentExtraction;
}

type BlockKind = MaterialCapture["blocks"][number]["kind"];
type ImageCandidate = MaterialCapture["images"][number]["candidates"][number];
const HIDDEN = "script,style,noscript,template,svg,[hidden],[aria-hidden='true'],.cookie-banner,.cookie-consent";
const BOUNDARY = /^(?:address|article|aside|blockquote|br|caption|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|legend|li|main|ol|p|pre|section|summary|ul)$/u;
const GROUP = "main,article,section,aside,header,footer,figure,fieldset,details,[itemprop='articleBody'],[id]";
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

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dimension(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/u.test(value))) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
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

function htmlCapture(builder: CaptureBuilder, html: string, sourceUrl: string, prefix = "html", structuredGroup: string | null = null): void {
  const $ = load(html, { scriptingEnabled: false });
  const nodes: AnyNode[] = [];
  const locations = new Map<AnyNode, string>();
  const pendingNodes = $.root().contents().toArray().reverse();
  while (pendingNodes.length) {
    const node = pendingNodes.pop()!;
    nodes.push(node);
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
    builder.meta("base", declaredBase, `${locator($("base[href]").first().get(0)!)}@href`);
    try { base = new URL(declaredBase, sourceUrl).toString(); } catch { /* An invalid HTML base is ignored by the browser as well. */ }
  }
  $("html[lang],title,meta,[itemprop][content],time[datetime]").each((_index, node) => {
    const current = $(node);
    if (current.is("html")) builder.meta("language", current.attr("lang")!, `${locator(node)}@lang`);
    else if (current.is("title")) builder.meta("title", current.text(), locator(node));
    else if (current.is("time")) builder.meta("datetime", current.attr("datetime")!, `${locator(node)}@datetime`);
    else {
      const key = current.attr("property") ?? current.attr("name") ?? current.attr("http-equiv") ?? current.attr("itemprop") ?? (current.attr("charset") !== undefined ? "charset" : "meta");
      builder.meta(key, current.attr("content") ?? current.attr("charset") ?? "", `${locator(node)}@${current.attr("charset") !== undefined ? "charset" : "content"}`);
    }
  });

  const nodeBlocks = new Map<AnyNode, Set<number>>();
  const associate = (node: AnyNode, index: number) => {
    let indices = nodeBlocks.get(node);
    if (!indices) { indices = new Set(); nodeBlocks.set(node, indices); }
    indices.add(index);
  };
  let pending = "";
  let owner: AnyNode | undefined;
  let contributors: AnyNode[] = [];
  const group = (node: AnyNode): string => {
    const current = $(node);
    const ancillary = current.closest("aside,header,footer,nav,[role='navigation'],[role='complementary'],.related,.related-news,.recommendations,.portfolio,.complex-card").first().get(0);
    const root = current.closest(GROUP).first().get(0);
    return structuredGroup ?? `${ancillary ? "ancillary" : current.closest("main,article,[itemprop='articleBody']").length ? "main" : "body"}:${locator(ancillary ?? root ?? node)}`;
  };
  const flush = () => {
    if (owner) {
      const name = element(owner) ? owner.name : "";
      const kind: BlockKind = /^h[1-6]$/u.test(name) ? "heading" : /^(?:li|dt|dd)$/u.test(name) ? "list"
        : /^(?:figcaption|caption)$/u.test(name) ? "caption" : "paragraph";
      const index = builder.block(readable(pending), locator(owner), kind, group(owner));
      if (index !== null) {
        associate(owner, index);
        for (const contributor of contributors) if (contributor.type === "text") associate(contributor, index);
      }
    }
    pending = "";
    owner = undefined;
    contributors = [];
  };
  const table = (root: AnyNode) => {
    const values: string[] = [];
    const descendants: AnyNode[] = [];
    const stack = [root];
    while (stack.length) {
      const node = stack.pop()!;
      descendants.push(node);
      if (node.type === "text") { values.push(node.data); continue; }
      if (!element(node) || $(node).is(HIDDEN)) continue;
      if (/^(?:tr|caption)$/u.test(node.name)) values.push("\n");
      if (/^(?:td|th)$/u.test(node.name)) values.push("\t");
      if (node.name === "br") values.push("\n");
      for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push(node.children[index]!);
    }
    const value = values.join("").split("\n").map(row => row.split("\t").map(readable).filter(Boolean).join("\t")).filter(Boolean).join("\n");
    const index = builder.block(value, locator(root), "table", group(root));
    if (index !== null) for (const node of descendants) associate(node, index);
  };
  const frames: { node: AnyNode; exit: boolean }[] = $("body").contents().toArray().reverse().map(node => ({ node, exit: false }));
  while (frames.length) {
    const { node, exit } = frames.pop()!;
    if (node.type === "text") {
      if (!owner) {
        owner = node.parent ?? node;
        while (owner.parent && element(owner) && !BOUNDARY.test(owner.name) && !/^(?:body|html)$/u.test(owner.name)) owner = owner.parent;
      }
      pending += node.data;
      contributors.push(node);
      continue;
    }
    if (!element(node) || $(node).is(HIDDEN)) continue;
    const boundary = BOUNDARY.test(node.name);
    if (exit) { if (boundary) flush(); continue; }
    if (boundary || node.name === "table") flush();
    if (node.name === "table") { table(node); continue; }
    frames.push({ node, exit: true });
    for (let index = node.children.length - 1; index >= 0; index -= 1) frames.push({ node: node.children[index]!, exit: false });
  }
  flush();
  // Keep direct text ownership separate from descendant aggregation. A reference with
  // its own readable descendants has exact evidence; an empty reference may borrow
  // context only from a local semantic unit, never from a document-wide wrapper.
  const subtreeBlocks = new Map<AnyNode, Set<number>>(
    [...nodeBlocks].map(([node, indices]) => [node, new Set(indices)]),
  );
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]!;
    const indices = subtreeBlocks.get(node);
    if (indices && node.parent) {
      let parentIndices = subtreeBlocks.get(node.parent);
      if (!parentIndices) { parentIndices = new Set(); subtreeBlocks.set(node.parent, parentIndices); }
      for (const blockIndex of indices) parentIndices.add(blockIndex);
    }
  }
  const blocksFor = (node: AnyNode): number[] => {
    const own = subtreeBlocks.get(node);
    if (own?.size) return [...own].sort((a, b) => a - b);
    let current = node.parent;
    while (current && element(current)) {
      if ($(current).is(HIDDEN)) break;
      if (/^(?:p|h[1-6]|li|dt|dd|figure|figcaption|caption|td|th|table|address|blockquote)$/u.test(current.name)) {
        return [...(subtreeBlocks.get(current) ?? [])].sort((a, b) => a - b);
      }
      if (!/^(?:a|span|b|i|strong|em|small|picture|label|abbr|cite|code|mark|s|sub|sup|u)$/u.test(current.name)) break;
      current = current.parent;
    }
    return [];
  };

  $("a[href],area[href],link[href],iframe[src],object[data],embed[src],audio[src],video[src],source[src]").each((_index, node) => {
    const current = $(node);
    const attribute = current.attr("href") !== undefined ? "href" : current.attr("data") !== undefined ? "data" : "src";
    const raw = current.attr(attribute)!;
    const label = current.clone();
    label.find(HIDDEN).remove();
    const text = readable(label.text() || current.attr("title") || current.attr("aria-label") || current.attr("download") || "");
    const at = `${locator(node)}@${attribute}`;
    const index = builder.link(raw, text, at, base, blocksFor(node));
    const type = current.attr("type") ?? null;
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
      width: dimension(current.attr("width")), height: dimension(current.attr("height")), blockIndices: blocksFor(node) });
  });
  $("[style],style").each((_index, node) => {
    const current = $(node);
    builder.image(`${locator(node)}${current.is("style") ? "/css" : "@style"}`, cssImages(current.is("style") ? current.text() : current.attr("style")!).map(rawUrl => ({ rawUrl, origin: "css" as const })), base,
      { blockIndices: blocksFor(node) });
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
  $("script[type='application/ld+json'],script[type='application/json']").each((_index, node) => {
    try { structuredCapture(builder, JSON.parse($(node).text()), `${locator(node)}/json`, base); }
    catch { builder.limit(`Unreadable structured JSON at ${locator(node)}; original script remains in the private capture.`, true); }
  });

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
          structuredCapture(builder, value, at, base, substantive, nativeBlocks);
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
function structuredCapture(builder: CaptureBuilder, value: unknown, locator: string, base: string, includeText = true,
  nativeBlocks?: ReadonlyMap<string, number>): void {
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
        htmlCapture(builder, scalar, base, `${item.path}/html`, `structured:${item.path}`);
      } else if (typeof item.value === "string" && /^[\[{]/u.test(scalar.trim()) && /[\]}]$/u.test(scalar.trim())) {
        let nested: unknown;
        try { nested = JSON.parse(scalar); } catch { /* Ordinary source text can contain braces. */ }
        if (nested !== undefined) structuredCapture(builder, nested, `${item.path}/json`, base);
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
    builder.limit(warning);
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

/**
 * One deterministic private capture of obtained source content. No target, dataset ID,
 * normalized public projection, permission grant, fetch timestamp or model output enters its identity.
 * Candidate references remain observations; this function performs no network or storage operations.
 * Raw HTML is authoritative even when normalized/extracted projections are supplied.
 * Document pages retain exact UTF-16 fragment offsets; missing OCR pages and unavailable
 * embedded inventories are explicit. No text/link-count truncation is applied here.
 */
export function buildMaterialCapture(input: BuildMaterialCaptureInput): MaterialCapture {
  const { document, extraction } = input;
  const builder = new CaptureBuilder();
  const mediaType = document.contentType.split(";")[0]!.trim().toLowerCase();
  const pdf = isPdfDocument(document) || mediaType === "application/pdf";
  let parserVersion = MATERIAL_CAPTURE_VERSION;
  let textOrigin: MaterialCapture["origin"]["textOrigin"] = "document_text";
  for (const key of ["content-language", "content-disposition", "last-modified", "etag", "link"]) {
    const value = document.headers[key];
    if (value !== undefined) builder.meta(`http:${key}`, value, `http:header:${key}`);
  }
  if (document.filename !== undefined) builder.meta("filename", document.filename, "document:filename");
  if (pdf) {
    parserVersion += `/${extraction?.parserVersion ?? input.normalized?.parserVersion ?? EXTRACTION_VERSION}`;
    textOrigin = /ocr/iu.test(extraction?.parserVersion ?? input.normalized?.parserVersion ?? "") ? "ocr" : "document_text";
    documentCapture(builder, input);
  } else {
    const text = decodeText(document.body);
    if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
      textOrigin = indexOrigin(document) ? "index_only" : document.headers["x-saq-capture-origin"] === "browser_dom" ? "browser_dom" : "publisher_body";
      htmlCapture(builder, text, document.url);
    } else if (mediaType === "application/json" || mediaType.endsWith("+json") || /^\)\]\}'/u.test(text)) {
      textOrigin = "api";
      try {
        const value: unknown = JSON.parse(text.replace(/^\)\]\}'[^\n]*(?:\n|$)/u, ""));
        textOrigin = indexOrigin(document, value) ? "index_only" : "api";
        structuredCapture(builder, value, "json:", document.url);
      } catch { builder.limit("Source JSON could not be decoded; original bytes remain private and no raw code dump is substituted for readable source fields.", true); }
    } else if (mediaType.startsWith("text/")) {
      builder.block(text, "text:0", "paragraph", "document");
    } else if (extraction || input.normalized?.pages.length) {
      parserVersion += `/${extraction?.parserVersion ?? input.normalized?.parserVersion ?? EXTRACTION_VERSION}`;
      textOrigin = /ocr/iu.test(extraction?.parserVersion ?? input.normalized?.parserVersion ?? "") ? "ocr" : "document_text";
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
