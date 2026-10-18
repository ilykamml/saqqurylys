import { Worker } from "node:worker_threads";
import { load } from "cheerio";
import { normalizeText } from "./hash.js";
import { documentByteLimit, isPdfDocument } from "./documents.js";
import type { DocumentExtraction, ExtractDocumentInput, ExtractedPage, TextFragment } from "./types.js";
import { readableHtml } from "./readable-html.js";
import { isXlsxDocument, readXlsx } from "./xlsx.js";

export const EXTRACTION_VERSION = "deterministic-document-3";

export function detectLanguage(text: string): DocumentExtraction["language"] {
  const kazakh = (text.match(/[әғқңөұүһіӘҒҚҢӨҰҮҺІ]/g) ?? []).length;
  const russian = (text.match(/[ыэёъщцЫЭЁЪЩЦ]/g) ?? []).length;
  if (!/[А-Яа-яӘәҒғҚқҢңӨөҰұҮүҺһІі]/.test(text)) return "unknown";
  return kazakh ? (russian > kazakh * 3 ? "mixed" : "kk") : "ru";
}

export function decodeText(bytes: Uint8Array): string {
  const prefix = new TextDecoder().decode(bytes.subarray(0, 2_048));
  const declared = prefix.match(/charset\s*=\s*["']?([a-z0-9_-]+)/i)?.[1];
  const charset = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : declared ?? "utf-8";
  try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
}

export interface HtmlExtraction extends DocumentExtraction {
  title: string;
  links: { url: string; text: string; locator: string }[];
  metadata: Record<string, string>;
}

/** Library main-content extraction; networking remains with the checked transport. */
export async function extractReadableHtml(bytes: Uint8Array, sourceUrl: string, maxCharacters = 4_000_000): Promise<HtmlExtraction> {
  const result = await readableHtml(bytes, sourceUrl);
  const fragments: TextFragment[] = [];
  const parts: string[] = [];
  let length = 0;
  let limited = false;
  for (const block of result.blocks) {
    const start = length + (parts.length ? 2 : 0);
    if (start + block.text.length > maxCharacters) { limited = true; break; }
    if (parts.length) parts.push("\n\n");
    parts.push(block.text);
    length = start + block.text.length;
    fragments.push({ text: block.text, start, end: length, locator: `trafilatura:${block.locator}` });
  }
  const text = parts.join("");
  return { status: limited || !text || result.warnings.length ? "partial" : "ready", text,
    pages: [{ number: 1, text, fragments }], needsOcrPages: [], language: detectLanguage(text),
    parserVersion: `trafilatura-${result.version}/readable-html-5`, title: result.metadata.title ?? "",
    metadata: result.metadata, links: extractHtmlLinks(decodeText(bytes), sourceUrl),
    warnings: [...result.warnings, ...(limited ? ["HTML main text character limit reached"] : []),
      ...(!text ? ["Trafilatura did not extract readable main content; original bytes and reference inventory remain available."] : [])] };
}

/** Observed destinations, independent of which content the article extractor retains. */
export function extractHtmlLinks(html: string, sourceUrl: string): HtmlExtraction["links"] {
  const $ = load(html);
  const links: HtmlExtraction["links"] = [];
  $("a[href]").each((index, node) => {
    try {
      const url = new URL($(node).attr("href")!, sourceUrl);
      if (url.protocol === "https:" || url.protocol === "http:") {
        const label = $(node).clone();
        label.find("script, style, noscript, template, svg, [hidden], [aria-hidden='true']").remove();
        links.push({ url: url.toString(), text: normalizeText(label.text() || $(node).attr("title") || ""), locator: `html:a:${index}` });
      }
    } catch { /* An invalid reference does not invalidate other observations. */ }
  });
  return links;
}

/** Synchronous native/discovery fragment helper, not the ordinary acquired HTML main-text path. */
export function extractHtml(html: string, sourceUrl = "https://source.invalid/", maxCharacters = 4_000_000): HtmlExtraction {
  const $ = load(html);
  const title = normalizeText($("meta[property='og:title']").attr("content") ?? $("title").first().text() ?? "");
  const metadata: Record<string, string> = {};
  $("meta[property], meta[name]").each((_index, node) => {
    const key = $(node).attr("property") ?? $(node).attr("name");
    const content = $(node).attr("content");
    if (key && content && /^(?:article:|og:|date|author|description|language)/i.test(key)) metadata[key] = content;
  });
  const links = extractHtmlLinks(html, sourceUrl);
  $("script, style, noscript, template, svg, nav, header, footer, aside, form, [hidden], [aria-hidden='true'], .cookie-banner, .cookie-consent, .view-count, [data-counter], .share-buttons, .social-share").remove();
  let root = $("article, main, [itemprop='articleBody'], .page-content, .article-content").first();
  if (!root.length) root = $("body");
  const fragments: TextFragment[] = [];
  let text = "";
  let limited = false;
  let pending = "";
  let anchor: string | undefined;
  const flush = () => {
    const value = normalizeText(pending);
    pending = "";
    if (!value || limited) return;
    if (text.length + value.length + (text ? 2 : 0) > maxCharacters) { limited = true; return; }
    if (text) text += "\n\n";
    const start = text.length;
    text += value;
    fragments.push({ text: value, start, end: text.length, locator: anchor ? `html:id:${anchor}` : `html:block:${fragments.length}` });
  };
  interface HtmlNode { type: string; data?: string; name?: string; children?: HtmlNode[]; attribs?: Record<string, string> }
  const walk = (nodes: HtmlNode[], depth: number) => {
    if (depth > 256) { limited = true; return; }
    for (const node of nodes) {
      if (limited) break;
      if (node.type === "text") { pending += node.data ?? ""; continue; }
      if (node.type !== "tag") continue;
      const block = /^(?:address|article|blockquote|br|dd|div|dl|dt|figcaption|figure|h[1-6]|hr|li|main|ol|p|pre|section|table|tbody|td|th|thead|tr|ul)$/.test(node.name ?? "");
      if (block) flush();
      const previousAnchor = anchor;
      anchor = node.attribs?.id ?? anchor;
      walk(node.children ?? [], depth + 1);
      if (block) flush();
      anchor = previousAnchor;
    }
  };
  walk(root.contents().toArray(), 0);
  flush();
  return { status: limited || !text ? "partial" : "ready", text, pages: [{ number: 1, text, fragments }], needsOcrPages: [],
    language: detectLanguage(text), parserVersion: EXTRACTION_VERSION, title, links, metadata,
    warnings: [...(limited ? ["HTML text character or nesting limit reached"] : []),
      ...(!text ? ["HTML не содержит извлеченного текста; возможна динамическая страница. Нужен разрешенный браузер или импорт, отсутствие условий не установлено."] : [])] };
}

interface PdfWorkerResult { pages?: ExtractedPage[]; needsOcrPages?: number[]; warnings?: string[]; totalPages?: number; limited?: boolean; error?: string }

export async function extractDocument(input: ExtractDocumentInput): Promise<DocumentExtraction> {
  const mediaType = input.mediaType.split(";")[0]!.toLowerCase().trim();
  const pdf = isPdfDocument({ body: input.bytes, contentType: mediaType });
  const documentMaxBytes = documentByteLimit(input.documentMaxBytes);
  const maxBytes = pdf && documentMaxBytes !== undefined ? documentMaxBytes : Math.min(input.limits?.maxBytes ?? 32 * 1024 * 1024, 32 * 1024 * 1024);
  if (!input.bytes.length || input.bytes.length > maxBytes) throw new RangeError("Document is empty or exceeds the extraction byte limit");
  if (mediaType === "application/pdf" && !pdf) throw new TypeError("PDF document has no PDF signature");
  input.signal?.throwIfAborted();
  const maxPages = Math.max(1, Math.min(500, input.limits?.maxPages ?? 250));
  const maxTextCharacters = Math.max(1, Math.min(8_000_000, input.limits?.maxTextCharacters ?? 4_000_000));
  if (pdf) {
    const copied = Uint8Array.from(input.bytes);
    const worker = new Worker(new URL("./pdf-worker.mjs", import.meta.url), {
      workerData: { bytes: copied, maxPages, maxTextCharacters }, transferList: [copied.buffer],
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    });
    const timeoutMs = Math.max(1, Math.min(120_000, input.limits?.timeoutMs ?? 60_000));
    let result: PdfWorkerResult;
    const completion = Promise.withResolvers<PdfWorkerResult>();
    let received = false;
    const timer = setTimeout(() => { completion.reject(new Error("PDF extraction time limit reached")); }, timeoutMs);
    const abort = () => { completion.reject(input.signal?.reason ?? new Error("PDF extraction aborted")); };
    input.signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (message: PdfWorkerResult) => { received = true; completion.resolve(message); });
    worker.once("error", completion.reject);
    worker.once("exit", (code) => { if (!received) completion.reject(new Error(`PDF parser exited without a result, code ${code}`)); });
    if (input.signal?.aborted) abort();
    try { result = await completion.promise; }
    finally { clearTimeout(timer); input.signal?.removeEventListener("abort", abort); await worker.terminate(); }
    if (result.error) throw new Error(`PDF extraction failed: ${result.error}`);
    const pages = result.pages ?? [];
    const needsOcrPages = result.needsOcrPages ?? [];
    const text = pages.map((page) => page.text).join("\n\f\n");
    const partial = result.limited || (result.totalPages ?? 0) > pages.length;
    return { status: needsOcrPages.length === pages.length ? "needs_ocr" : partial || needsOcrPages.length ? "partial" : "ready",
      text, pages, needsOcrPages, language: detectLanguage(text), parserVersion: EXTRACTION_VERSION, warnings: result.warnings ?? [] };
  }
  if (isXlsxDocument(input)) {
    const result = await readXlsx(input, maxPages, maxTextCharacters);
    let characters = 0;
    let limited = false;
    const pages: ExtractedPage[] = result.sheets.flatMap((sheet, index) => {
      if (limited || characters + (index > 0 ? 3 : 0) > maxTextCharacters) { limited = true; return []; }
      if (index > 0) characters += 3;
      const fragments: TextFragment[] = [];
      const rows: string[] = [];
      let length = 0;
      for (const row of sheet.rows) {
        const added = row.text.length + (rows.length ? 1 : 0);
        if (characters + added > maxTextCharacters) { limited = true; break; }
        const start = length + (rows.length ? 1 : 0);
        rows.push(row.text);
        length += added;
        characters += added;
        fragments.push({ text: row.text, start, end: length, locator: `xlsx:sheet:${encodeURIComponent(sheet.name)}:row:${row.number}` });
      }
      return [{ number: index + 1, text: rows.join("\n"), fragments }];
    });
    const text = pages.map(page => page.text).join("\n\f\n");
    return { status: limited || result.warnings.length || !text.trim() ? "partial" : "ready", text, pages, needsOcrPages: [],
      language: detectLanguage(text), parserVersion: `openpyxl-${result.version}/xlsx-1`,
      warnings: [...result.warnings, ...(limited ? ["XLSX text character limit reached"] : []),
        ...(!text.trim() ? ["XLSX contains no readable cell data; original workbook retained."] : [])] };
  }
  const text = decodeText(input.bytes);
  if (mediaType === "text/html" || mediaType === "application/xhtml+xml") return extractReadableHtml(input.bytes, input.sourceUrl ?? "https://source.invalid/", maxTextCharacters);
  if (mediaType === "text/plain" || mediaType === "text/markdown" || mediaType === "text/csv") {
    const truncated = text.length > maxTextCharacters;
    const value = normalizeText(text.slice(0, maxTextCharacters));
    return { status: truncated || !value ? "partial" : "ready", text: value,
      pages: [{ number: 1, text: value, fragments: value ? [{ text: value, start: 0, end: value.length, locator: "text:0" }] : [] }],
      needsOcrPages: [], language: detectLanguage(value), parserVersion: EXTRACTION_VERSION,
      warnings: [...(truncated ? ["Text character limit reached"] : []), ...(!value ? ["Документ не содержит читаемого текста; отсутствие условий не установлено."] : [])] };
  }
  return { status: "unsupported", text: "", pages: [], needsOcrPages: [], language: "unknown", parserVersion: EXTRACTION_VERSION,
    warnings: [`Unsupported document type: ${mediaType}; import PDF, HTML or plain text`] };
}

export async function extractPdf(bytes: Uint8Array, limits?: ExtractDocumentInput["limits"], signal?: AbortSignal): Promise<DocumentExtraction> {
  return extractDocument({ bytes, mediaType: "application/pdf", limits, signal });
}
