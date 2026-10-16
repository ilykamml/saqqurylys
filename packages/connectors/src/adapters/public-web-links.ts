import { load } from "cheerio";
import { z } from "zod";
import { googleDriveDownloadUrl, isPdfDocument } from "../documents.js";
import { cityAliases, projectSearchName } from "../entity-match.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalJson, canonicalUrl, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import type { ConnectorContext, FetchedDocument, Provenance, SourceIdentityMatch, SourceTarget } from "../types.js";
import type { PageReviewResult } from "../page-review.js";
import { isDedicatedProjectPage } from "./project-page-facts.js";
import { projectContactHash, type NativeProjectContact } from "../project-contact.js";

const DOCUMENT_HINTS = /(разреш|декларац|лиценз|экспертиз|заключен|документ|презентац|скачат|сертификат|договор|смета|сараптама|рұқсат|permit|licen[cs]e|declaration|expertise|document|download|attachment|presentation|brochure|certificate|contract)/iu;
const DEVELOPER_HINTS = /^(?:о\s+(?:застройщике|девелопере)|(?:сайт|веб-сайт)\s+(?:застройщика|девелопера)|(?:застройщик|девелопер)|about\s+(?:the\s+)?developer|developer(?:\s+(?:website|site))?|құрылыс\s+салушы\s+туралы)(?![\p{L}\p{N}])/iu;
const PROJECT_WEBSITE_HINTS = /^(?:(?:перейти|переход|посетить|открыть)\s+(?:на\s+)?)?(?:(?:официальный\s+)?(?:сайт|веб-сайт)\s+(?:ЖК|МЖК|жилого\s+комплекса|проекта)|(?:project|residential\s+complex)\s+(?:web\s*)?site|(?:visit|open|go\s+to)\s+(?:the\s+)?project\s+(?:web\s*)?site|(?:тұрғын\s+үй\s+кешенінің|жобаның)\s+сайты)(?![\p{L}\p{N}])/iu;
const DOCUMENT_FILE = /\.(?:pdf|txt|md|csv|rtf|docx?|xlsx?|pptx?|od[tpst])(?:$|[?#])/iu;
const DOCUMENT_FILE_TYPES = ["application/pdf", "application/octet-stream", "text/plain", "text/markdown", "text/csv", "application/rtf", "text/rtf",
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.oasis.opendocument.text",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/vnd.oasis.opendocument.presentation",
  "image/png", "image/jpeg", "image/tiff", "image/webp"];
export const PUBLIC_WEB_DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", ...DOCUMENT_FILE_TYPES];
const projectWebsiteOriginSchema = z.object({ originRawHash: z.string().regex(/^[a-f0-9]{64}$/u), selection: z.literal("page_review").optional(),
  provenance: z.object({ sourceUrl: z.string(), locator: z.string().regex(/^html:a:\d+$/u), quote: z.string().min(1) }) });

export interface PageLink {
  url: string;
  text: string;
  locator: string;
  kind: "document" | "project" | "developer";
  projectWebsite?: true;
  documentIndex?: true;
  selection?: "page_review";
}
export interface ProjectWebsiteOrigin { provenance: Provenance; originRawHash: string; selection?: "page_review" }
export interface ProjectWebsitePresence extends ProjectWebsiteOrigin {
  role: "project";
  nativeContactSupport?: { sourceId: string; sourceVersionId: string; scope: "whole_complex" };
  selfIdentification: {
    sourceId?: string;
    sourceVersionId?: string;
    contact?: { hash: string; locator: string };
    sourceUrl: string;
    requestedUrl: string;
    rawHash: string;
    fetchedAt: string;
    identity: SourceIdentityMatch;
    provenance: Provenance[];
  };
}

export function safeUrl(value: string, base?: string): string | null {
  try { return canonicalUrl(validatePublicUrl(new URL(value, base).toString(), undefined, 4_096).toString()); }
  catch { return null; }
}

export function isDocumentFileLink(url: string): boolean { return DOCUMENT_FILE.test(url) || Boolean(googleDriveDownloadUrl(url)); }

/** Explicit project-site anchors can point at an unrelated root path, not just /projects/<name>. */
export function pageLinks(document: FetchedDocument): PageLink[] {
  if (!document.contentType.includes("html")) return [];
  const html = decodeText(document.body);
  const links = extractHtml(html, document.url).links;
  const $ = load(html);
  const developerAnchors = new Map<string, string>();
  const websiteAnchors = new Map<string, string>();
  const downloadAnchors = new Set<string>();
  $("a[href]").slice(0, 1_000).each((index, node) => {
    const element = $(node);
    const locator = `html:a:${index}`;
    const quote = normalizeText(element.text() || element.attr("title") || element.attr("aria-label") || "");
    if (DEVELOPER_HINTS.test(quote) || /^(?:developer|realEstateDeveloper)$/iu.test(element.attr("itemprop") ?? "")) developerAnchors.set(locator, quote);
    if (PROJECT_WEBSITE_HINTS.test(quote)) websiteAnchors.set(locator, quote);
    const mediaType = (element.attr("type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (element.attr("download") !== undefined || DOCUMENT_FILE_TYPES.includes(mediaType)) downloadAnchors.add(locator);
  });
  $("object[data], embed[src], iframe[src], link[type][href]").slice(0, 50).each((index, node) => {
    const element = $(node);
    const raw = element.attr("data") ?? element.attr("src") ?? element.attr("href");
    const mediaType = (element.attr("type") ?? "").split(";")[0]!.trim().toLowerCase();
    const asset = element.is("link") && /\b(?:icon|stylesheet|preload|prefetch|preconnect)\b/iu.test(element.attr("rel") ?? "");
    if (raw && !asset && (DOCUMENT_FILE_TYPES.includes(mediaType) || isDocumentFileLink(raw))) {
      links.push({ url: raw, text: element.attr("title") ?? "", locator: `html:document-embed:${index}` });
    }
  });
  const found = new Map<string, PageLink>();
  for (const link of links) {
    const url = safeUrl(link.url, document.url);
    if (!url || found.has(url)) continue;
    let path = new URL(url).pathname;
    try { path = decodeURIComponent(path); } catch { /* Malformed escapes are not URL overrides. */ }
    const documentLink = isDocumentFileLink(url) || DOCUMENT_HINTS.test(`${link.text} ${path}`) || downloadAnchors.has(link.locator) || link.locator.startsWith("html:document-embed:");
    const kind = documentLink ? "document" : developerAnchors.has(link.locator) ? "developer" : websiteAnchors.has(link.locator) ||
      /\/(?:projects?|zhk|residential|complex|новостройки|жилые-комплексы)(?:[/-]|$)/iu.test(path) ? "project" : undefined;
    if (!kind) continue;
    const quote = developerAnchors.get(link.locator) ?? websiteAnchors.get(link.locator) ?? link.text;
    const documentIndex = kind === "document" && !isDocumentFileLink(url) && !downloadAnchors.has(link.locator) && !link.locator.startsWith("html:document-embed:") &&
      (/\/(?:documents?|docs|documentation|документы|документация)\/?$/iu.test(path) || /^(?:все\s+)?(?:документы|документация|documents|documentation)(?:\s+(?:ЖК|проекта))?$/iu.test(quote));
    found.set(url, { url, text: quote.slice(0, 500), locator: link.locator, kind,
      ...(websiteAnchors.has(link.locator) ? { projectWebsite: true } : {}), ...(documentIndex ? { documentIndex: true } : {}) });
    if (found.size >= 50) break;
  }
  return [...found.values()];
}

/** Portfolio links to a different project do not buy another crawl hop. */
export function namesProject(link: PageLink, target: SourceTarget): boolean {
  const words = ` ${(link.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;
  return [target.projectName ?? "", ...(target.projectAliases ?? [])].map(projectSearchName).some(name => {
    const key = (name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
    return Boolean(key && words.includes(` ${key} `));
  });
}

/** Obtained means real non-HTML file bytes, independently of unsupported extraction or OCR. */
export function capturedDocument(document: FetchedDocument): boolean {
  const mediaType = document.contentType.split(";")[0]!.trim().toLowerCase();
  return document.body.length > 0 && (isPdfDocument(document) || DOCUMENT_FILE_TYPES.includes(mediaType));
}

export function projectWebsitePresence(document: FetchedDocument, target: SourceTarget, identity: SourceIdentityMatch | undefined, origin: unknown): ProjectWebsitePresence | undefined {
  const parsed = projectWebsiteOriginSchema.safeParse(origin);
  if (!parsed.success || !identity) return undefined;
  const verified = parsed.data;
  const provenance = verified.provenance;
  if (!safeUrl(provenance.sourceUrl) || !provenance.quote.trim() || !PROJECT_WEBSITE_HINTS.test(provenance.quote) && verified.selection !== "page_review") return undefined;
  const html = document.contentType.includes("html") ? decodeText(document.body) : undefined;
  if (html === undefined || !isDedicatedProjectPage({ html, sourceUrl: document.url, target, identity })) return undefined;
  const $ = load(html);
  const title = normalizeText($("title").first().text());
  const h1 = normalizeText($("main,[role='main'],[data-hook='blocks-collection-content-node']").find("h1").first().text());
  return { role: "project", provenance, originRawHash: verified.originRawHash,
    ...(verified.selection ? { selection: verified.selection } : {}),
    selfIdentification: { sourceUrl: document.url, requestedUrl: document.requestedUrl, rawHash: sha256(document.body), fetchedAt: document.fetchedAt, identity,
      provenance: [{ sourceUrl: document.url, locator: "html:title", quote: title }, { sourceUrl: document.url, locator: "html:h1:0", quote: h1 }] } };
}

function contactCityKey(value: string): string {
  return normalizeText(value).toLocaleLowerCase("ru").replace(/^(?:г\.\s*|г\s+|город\s+)/u,"")
    .replace(/\s+(?:қ\.?|қаласы|c\.?|city)$/u,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
}

/** Association with this project, not domain ownership or proof for an individual parcel. */
export function nativeContactWebsitePresence(document: FetchedDocument, target: SourceTarget, identity: SourceIdentityMatch | undefined,
  contacts: NativeProjectContact[]): ProjectWebsitePresence | undefined {
  if (!target.projectId || !target.city || identity?.status !== "matched" || identity.subject?.type !== "project" || identity.subject.id !== target.projectId ||
    !document.contentType.includes("html") || document.status < 200 || document.status >= 300) return undefined;
  const html = decodeText(document.body);
  const $ = load(html);
  // Website association does not inherit body-wide facts. CMS pages can have several real content containers.
  const name = projectSearchName(target.projectName ?? "").toLocaleLowerCase("ru");
  if (!name ||
    !normalizeText($("title").first().text()).toLocaleLowerCase("ru").includes(name) ||
    $("[itemprop='articleBody'],[role='article'],body>article,main>article").length ||
    $("meta[property='og:type']").toArray().some(node => /article|news/iu.test($(node).attr("content") ?? "")) ||
    $("[itemtype$='/Article'],[itemtype$='/NewsArticle'],[itemtype$='/BlogPosting']").length ||
    /\/(?:news|novosti|blog|press|articles?)(?:[/.+-]|$)/iu.test(new URL(document.url).pathname) ||
    $("script[type='application/ld+json']").slice(0,32).toArray().some(node =>
      /"@type"\s*:\s*(?:"(?:Article|NewsArticle|BlogPosting)"|\[[^\]]*"(?:Article|NewsArticle|BlogPosting)")/iu.test($(node).text()))) return undefined;
  const ownContacts: { hash: string; locator: string }[] = [];
  $("a[href]").slice(0,1_000).each((index,node) => {
    try {
      const link = new URL($(node).attr("href")!,document.url);
      const value = link.protocol === "tel:" ? decodeURIComponent(link.pathname) :
        link.protocol === "https:" && link.hostname === "wa.me" ? link.pathname.slice(1) :
          link.protocol === "https:" && link.hostname === "api.whatsapp.com" && link.pathname === "/send" ? link.searchParams.get("phone") : null;
      const hash = projectContactHash(value);
      if (hash) ownContacts.push({ hash,locator: `html:a:${index}` });
    } catch { /* Malformed or unrelated contacts provide no proof. */ }
  });
  const selector = "main,[role='main'],[data-hook='blocks-collection-content-node']";
  const containers = $(selector).filter((_index,node) => !$(node).parents(selector).length);
  const root = containers.length === 1 ? containers.first() : $("body");
  root.find("script,style,noscript,template,svg,nav,aside,form,[hidden],[aria-hidden='true']").remove();
  const text = extractHtml(root.toString(),document.url).text;
  const nameMention = text.match(new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/gu,"\\$&")}(?![\\p{L}\\p{N}])`,"iu"));
  if (!nameMention) return undefined;
  const cities = cityAliases(target.city);
  const expectedCities = new Set(cities.map(contactCityKey));
  for (const support of contacts) {
    if (support.projectId !== target.projectId || !["homeportal-search","homeportal-detail"].includes(support.sourceId) ||
      !/^[a-f0-9]{64}$/u.test(support.rawHash) || !support.sourceVersionId ||
      !support.cityNames.some(city => expectedCities.has(contactCityKey(city)))) continue;
    const nativeUrl = safeUrl(support.sourceUrl);
    if (!nativeUrl || new URL(nativeUrl).origin !== "https://api.homeportal.kz" || !/^\/api\/v1\/objects-detail\/\d+$/u.test(new URL(nativeUrl).pathname)) continue;
    const contact = ownContacts.find(own => own.hash === support.hash);
    if (!contact) continue;
    const city = cities.map(value => text.match(new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^${}()|[\]\\]/gu,"\\$&")}(?![\\p{L}\\p{N}])`,"iu"))).find(Boolean);
    if (!city) continue;
    return { role: "project",originRawHash: support.rawHash,
      provenance: { sourceUrl: support.sourceUrl,locator: support.locator },
      nativeContactSupport: { sourceId: support.sourceId,sourceVersionId: support.sourceVersionId,scope: "whole_complex" },
      selfIdentification: { sourceUrl: document.url,requestedUrl: document.requestedUrl,rawHash: sha256(document.body),fetchedAt: document.fetchedAt,
        identity: identity!,contact,
        provenance: [{ sourceUrl: document.url,locator: "html:title",quote: normalizeText($("title").first().text()) },
          { sourceUrl: document.url,locator: `html:project-root:text:offset:${nameMention.index}-${nameMention.index!+nameMention[0].length}`,quote: nameMention[0] },
          { sourceUrl: document.url,locator: `html:project-root:text:offset:${city.index}-${city.index!+city[0].length}`,quote: city[0] }] } };
  }
  return undefined;
}

export interface PageReviewCapture extends PageReviewResult {
  sourceUrl: string;
  rawHash: string;
  target: SourceTarget;
  provenance: Provenance[];
}
const storedReviewSchema = z.object({ sourceUrl: z.string(), rawHash: z.string().regex(/^[a-f0-9]{64}$/u), target: z.unknown(),
  status: z.enum(["reviewed", "unavailable"]), summary: z.string(), reason: z.string().optional(),
  facts: z.array(z.object({ quote: z.string() })), links: z.array(z.object({ url: z.string(), locator: z.string(), relation: z.enum(["project", "document", "developer"]) })) });

/** The model can select only observed DOM links; it neither supplies source facts nor expands the crawl budget. */
export async function reviewedPageLinks(input: { document: FetchedDocument; target?: SourceTarget; identity?: SourceIdentityMatch; context?: ConnectorContext; linkedProjectPage?: boolean; previous?: unknown }): Promise<{ links: PageLink[]; review?: PageReviewCapture }> {
  const { document, target, identity, context } = input;
  const candidates = pageLinks(document);
  if (!target || !document.contentType.includes("html") || !context?.selectPageLinks || context.permissions?.automatedCollection !== true ||
    context.permissions.aiUse !== true || !input.linkedProjectPage && (!identity || identity.status === "unrelated" || !identity.evidence.length)) return { links: candidates };
  const rawHash = sha256(document.body);
  const extracted = extractHtml(decodeText(document.body), document.url);
  const $ = load(decodeText(document.body));
  const observed = extracted.links.slice(0, 300).flatMap(link => {
    const url = safeUrl(link.url, document.url);
    if (!url) return [];
    const index = /^html:a:(\d+)$/u.exec(link.locator)?.[1];
    const text = normalizeText(link.text || (index ? $("a[href]").eq(Number(index)).attr("aria-label") : "") || "");
    return [{ ...link, url, text: text.slice(0, 500) }];
  });
  let result: PageReviewResult;
  const parsedPrevious = storedReviewSchema.safeParse(input.previous);
  const previous = parsedPrevious.success ? parsedPrevious.data : undefined;
  if (previous?.rawHash === rawHash && previous.sourceUrl === document.url && canonicalJson(previous.target) === canonicalJson(target)) result = previous;
  else {
    try { result = await context.selectPageLinks({ sourceUrl: document.url, rawHash, text: extracted.text.slice(0, 48_000), target, links: observed, signal: context.signal }); }
    catch {
      context.signal?.throwIfAborted();
      result = { status: "unavailable", summary: "", facts: [], links: [], reason: "Краткий разбор полученной страницы недоступен; детерминированные ссылки сохранены." };
    }
  }
  context.signal?.throwIfAborted();
  const facts = result.status === "reviewed" ? result.facts.slice(0, 12).filter(fact => fact.quote.trim() && fact.quote.length <= 600 && extracted.text.includes(fact.quote)) : [];
  const chosen = result.status === "reviewed" ? result.links.slice(0, 8).flatMap(link => {
    const source = observed.find(candidate => candidate.url === link.url && candidate.locator === link.locator);
    return source && ["project", "document", "developer"].includes(link.relation) ? [{ source, relation: link.relation }] : [];
  }) : [];
  const merged = new Map(candidates.map(link => [link.url, link]));
  for (const { source, relation } of chosen) {
    merged.set(source.url, { ...source, kind: relation, selection: "page_review",
      ...(relation === "project" ? { projectWebsite: true } : {}),
      ...(relation === "document" && !isDocumentFileLink(source.url) ? { documentIndex: true } : {}) });
  }
  const provenance = [...facts.map(fact => {
    const start = extracted.text.indexOf(fact.quote);
    return { sourceUrl: document.url, locator: `text:offset:${start}-${start + fact.quote.length}`, quote: fact.quote };
  }), ...chosen.map(({ source }) => ({ sourceUrl: document.url, locator: source.locator, ...(source.text ? { quote: source.text } : {}) }))];
  return { links: [...merged.values()], review: { ...result, facts, links: chosen.map(({ source, relation }) => ({ url: source.url, locator: source.locator, relation })),
    sourceUrl: document.url, rawHash, target, provenance } };
}
