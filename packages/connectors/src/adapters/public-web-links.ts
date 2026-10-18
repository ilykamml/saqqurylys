import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { googleDriveDownloadUrl, isPdfDocument } from "../documents.js";
import { cityAliases, projectSearchName } from "../entity-match.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalUrl, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import type { ConnectorContext, FetchedDocument, Provenance, SourceIdentityMatch, SourceTarget } from "../types.js";
import type { PageReviewResult } from "../page-review.js";
import { buildMaterialCapture } from "../material-capture.js";
import { unavailablePageReview, validateStoredPageReview } from "../../../../apps/analysis/src/page-review-contracts.js";
import { isDedicatedProjectPage } from "./project-page-facts.js";
import { projectContactHash, type NativeProjectContact } from "../project-contact.js";
import { INSTAGRAM_POST_TYPE } from "../../../analysis-contracts/src/structured-facts.js";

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
  provenance: z.object({ sourceUrl: z.string(), locator: z.string().regex(/^html:(?:a:\d+|[a-z][a-z0-9-]*:nth-child\([1-9]\d*\)(?: > [a-z][a-z0-9-]*:nth-child\([1-9]\d*\))* > a:nth-child\([1-9]\d*\)@href)$/u), quote: z.string().min(1) }) });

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

/** Site/platform policies are not construction documents, even when linked from a project card. */
export function isServiceNavigationLink(url: string, label = ""): boolean {
  let path: string;
  try { path = decodeURIComponent(new URL(url).pathname); }
  catch { return false; }
  const policyPath = /(?:^|\/)(?:privacy(?:[-_](?:policy|notice))?|terms(?:[-_](?:of[-_](?:use|service)|conditions))?|licen[cs](?:e|ing)[-_]agreement|user[-_]agreement|cookie(?:s|[-_]policy)?|personal[-_]data|politika[-_]konfidencialnosti|polzovatelskoe[-_]soglashenie)(?:\/|\.|$)/iu;
  const policyLabel = /(?:лицензионн[\p{L}]*\s+соглашен|пользовательск[\p{L}]*\s+соглашен|(?:политик[\p{L}]*|саясат[\p{L}]*)\s+(?:конфиденциальност|обработк[\p{L}]*\s+персональн)|(?:обработк[\p{L}]*|защит[\p{L}]*)\s+персональн[\p{L}]*\s+данн|құпиялылық\s+саясат|лицензиялық\s+келісім|пайдаланушы\s+келісім|(?:licen[cs](?:e|ing)|user)\s+agreement|privacy\s+(?:policy|notice)|terms\s+(?:of\s+(?:use|service)|and\s+conditions)|cookie\s+policy|правила\s+(?:использования|пользования|сервиса)|сервистерін\s+пайдалану)/iu;
  const navigationLabel = /^(?:войти|вход|регистрация|личный\s+кабинет|избранное|служба\s+(?:заботы|поддержки)|обратная\s+связь|дополнительные\s+услуги|additional\s+services|sign\s*(?:in|up)|log\s*in|register|кіру|тіркелу|қосымша\s+қызметтер)$/iu;
  return policyPath.test(path) || policyLabel.test(normalizeText(label)) || navigationLabel.test(normalizeText(label));
}

/** A document-like path alone does not make unrelated site navigation relevant. */
function navigationDocumentLink($: CheerioAPI, locator: string, url: string, label: string, target?: SourceTarget): boolean {
  const anchor = /^html:a:(\d+)$/u.exec(locator);
  const embed = /^html:document-embed:(\d+)$/u.exec(locator);
  const element = anchor ? $("a[href]").eq(Number(anchor[1])) :
    embed ? $("object[data], embed[src], iframe[src], link[type][href]").eq(Number(embed[1])) :
    locator.startsWith("html:") ? $(locator.slice(5).replace(/@(?:href|src|data)$/u, "")) : $();
  if (!element.closest("footer,header,nav,[role='contentinfo'],[role='banner'],[role='navigation']").length) return false;
  const mediaType = (element.attr("type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (isDocumentFileLink(url) || element.attr("download") !== undefined || DOCUMENT_FILE_TYPES.includes(mediaType)) return false;
  // Keep explicit document navigation, including generic developer "Documents"
  // indices. Reject only non-content links inferred from their path alone.
  if (DOCUMENT_HINTS.test(label) || /гаранти|буклет|guarantee/iu.test(label)) return false;
  if (target && (namesProject({ url, text: label, locator, kind: "document" }, target) ||
    [...(target.developerNames ?? []), ...(target.companies ?? []).flatMap(company => company.names)]
      .some(name => normalizeText(label).toLocaleLowerCase("ru").includes(normalizeText(name).toLocaleLowerCase("ru"))))) return false;
  return true;
}

/** Explicit project-site anchors can point at an unrelated root path, not just /projects/<name>. */
export function pageLinks(document: FetchedDocument, target?: SourceTarget): PageLink[] {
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
    if (!url || found.has(url) || isServiceNavigationLink(url, link.text)) continue;
    let path = new URL(url).pathname;
    try { path = decodeURIComponent(path); } catch { /* Malformed escapes are not URL overrides. */ }
    const documentLink = isDocumentFileLink(url) || DOCUMENT_HINTS.test(`${link.text} ${path}`) || downloadAnchors.has(link.locator) || link.locator.startsWith("html:document-embed:");
    const kind = documentLink ? "document" : developerAnchors.has(link.locator) ? "developer" : websiteAnchors.has(link.locator) ||
      /\/(?:projects?|zhk|residential|complex|новостройки|жилые-комплексы)(?:[/-]|$)/iu.test(path) ? "project" : undefined;
    if (!kind) continue;
    if (kind === "document" && navigationDocumentLink($, link.locator, url, link.text, target)) continue;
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
  provenance: Provenance[];
}

/** Reuse the full target-free extraction, selecting only literal captured link indices for the existing bounded traversal. */
export async function reviewedPageLinks(input: { document: FetchedDocument; target?: SourceTarget; identity?: SourceIdentityMatch; context?: ConnectorContext; linkedProjectPage?: boolean; previous?: unknown }): Promise<{ links: PageLink[]; review?: PageReviewCapture }> {
  const { document, context } = input;
  const candidates = pageLinks(document, input.target);
  if ((!document.contentType.includes("html") && document.contentType !== INSTAGRAM_POST_TYPE) || !context?.extractMaterial || context.permissions?.automatedCollection !== true ||
    context.permissions.aiUse !== true) return { links: candidates };
  const capture = await buildMaterialCapture({ document });
  let result: PageReviewResult | undefined;
  if (input.previous) {
    try {
      const { sourceUrl: _sourceUrl, rawHash: _rawHash, provenance: _provenance, ...previous } = input.previous as PageReviewCapture;
      result = validateStoredPageReview({ capture }, previous);
    }
    catch { /* A target-bound/changed/obsolete capture is not a semantic cache hit. */ }
  }
  if (!result || result.status === "unavailable") {
    try { result = validateStoredPageReview({ capture }, await context.extractMaterial({ capture, signal: context.signal })); }
    catch { context.signal?.throwIfAborted(); result = unavailablePageReview({ capture }, "Полный семантический разбор полученного материала недоступен; исходный capture сохранён отдельно."); }
  }
  const merged = new Map(candidates.map(link => [link.url, link]));
  const provenance: Provenance[] = [];
  const $ = document.contentType.includes("html") ? load(decodeText(document.body)) : undefined;
  for (const link of result.links) {
    if (link.relation !== "project" && link.relation !== "document" && link.relation !== "developer") continue;
    const observed = capture.links.find(candidate => candidate.index === link.linkIndex);
    if (!observed?.fetchAllowed || !observed.resolvedUrl) continue;
    const url = safeUrl(observed.resolvedUrl, document.url);
    if (!url || isServiceNavigationLink(url, observed.text)) continue;
    if (link.relation === "document" && $ && navigationDocumentLink($, observed.locator, url, observed.text, input.target)) continue;
    merged.set(url, { url, text: observed.text, locator: observed.locator, kind: link.relation, selection: "page_review",
      ...(link.relation === "project" ? { projectWebsite: true } : {}),
      ...(link.relation === "document" && !isDocumentFileLink(url) ? { documentIndex: true } : {}) });
    provenance.push({ sourceUrl: document.url, locator: observed.locator, ...(observed.text ? { quote: observed.text } : {}) });
  }
  return { links: [...merged.values()], review: { ...result, sourceUrl: document.url, rawHash: capture.origin.rawHash, provenance } };
}
