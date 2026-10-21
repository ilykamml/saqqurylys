import { load } from "cheerio";
import { defaultHttpClient, sourceAccess } from "../common.js";
import { googleDriveDownloadUrl, isPdfDocument } from "../documents.js";
import { canonicalUrl, normalizeText } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import type { ConnectorContext, FetchedDocument, SourceAccess } from "../types.js";

export const GOOGLE_SEARCH_PAGE_HOSTS = ["www.google.com", "google.com"] as const;
const GOOGLE_ORGANIC_SELECTOR = "#search a:has(h3), #rso a:has(h3)";
const MAX_GOOGLE_ORGANIC_RESULTS = 5;
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_URL_LENGTH = 4_096;

interface GoogleOrganicCandidate {
  href: string;
  title: string;
  description: string;
  locator: string;
  url: string | null;
  navigationUrl: string | null;
}
interface GoogleSearchHit { url: string; title: string; description: string; locator: string; href: string; resolution: "href" | "http-redirect"; document?: FetchedDocument }

/** Search navigation, account prompts and advertising redirects are not organic destinations. */
function googleOrganicDestination(value: string): string | null {
  try {
    const url = validatePublicUrl(value, undefined, MAX_URL_LENGTH);
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    if (/(?:^|\.)(?:googleadservices\.com|doubleclick\.net|googlesyndication\.com|googleusercontent\.com|duckduckgo\.com|bing\.com|seznam\.cz)$/u.test(host) ||
      /(?:^|\.)google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/u.test(host) && !["drive.google.com", "docs.google.com"].includes(host)) return null;
    return canonicalUrl(url.toString());
  } catch { return null; }
}

function candidateUrl(value: string, indexUrl: string): { url: string | null; navigationUrl: string | null } {
  try {
    const url = validatePublicUrl(new URL(value, indexUrl).toString(), undefined, MAX_URL_LENGTH);
    if (GOOGLE_SEARCH_PAGE_HOSTS.some(host => host === url.hostname) && url.protocol === "https:") {
      if (url.pathname === "/url") return { url: googleOrganicDestination(url.searchParams.get("q") ?? url.searchParams.get("url") ?? ""), navigationUrl: null };
      // The observed /goto token is opaque ciphertext, not a URL or a cite. Only
      // the real public redirect response can establish its final destination.
      if (url.pathname === "/goto" && /^[A-Za-z0-9_-]{16,2048}={0,2}$/u.test(url.searchParams.get("url") ?? "")) return { url: null, navigationUrl: url.toString() };
      return { url: null, navigationUrl: null };
    }
    return { url: googleOrganicDestination(url.toString()), navigationUrl: null };
  } catch { return { url: null, navigationUrl: null }; }
}

/** Parse only observed organic headings/snippets. Displayed cite text is never a destination. */
function parseGoogleOrganicPage(html: string, indexUrl: string, checkedAt: string): { access: SourceAccess; candidates: GoogleOrganicCandidate[] } {
  const $ = load(html);
  const visible = $("body").clone();
  visible.find("script,style,noscript,template,svg,nav,header,footer").remove();
  const content = normalizeText(visible.text());
  const access = (status: SourceAccess["status"], message: string) => ({ access: sourceAccess(status, message, { checkedAt }), candidates: [] });
  if (new URL(indexUrl).pathname.startsWith("/sorry") || $("#captcha-form, form[action*='/sorry/'], #recaptcha, .g-recaptcha, iframe[src*='/recaptcha/']").length ||
    /(?:unusual traffic from your computer network|our systems have detected unusual traffic|подозрительный трафик|системы обнаружили (?:необычный|подозрительный) трафик|подтвердите,? что вы не робот)/iu.test(content)) {
    return access("needs_user_action", "Google запросил проверку человека; она не обходилась и не считается пустой выдачей.");
  }
  if ($("form[action*='consent.google.'], [role='dialog']").toArray().some(node => /cookie|файл[ыов]* cookie|before you continue|прежде чем/iu.test($(node).text())) ||
    /(?:before you continue to Google|прежде чем (?:перейти|продолжить).{0,40}Google)/iu.test(content)) {
    return access("needs_user_action", "Google запросил согласие; автоматическое принятие условий не выполняется.");
  }
  if ($("input[type='password']").length) return access("needs_authentication", "Google вернул страницу входа вместо публичной выдачи.");
  const candidates: GoogleOrganicCandidate[] = [];
  const anchors = $(GOOGLE_ORGANIC_SELECTOR);
  anchors.each((anchorIndex, node) => {
    if (candidates.length >= MAX_GOOGLE_ORGANIC_RESULTS) return false;
    const anchor = $(node);
    if (anchor.is("[rel~='sponsored']") || anchor.closest("#tads, #bottomads, #taw, .uEierd, [data-text-ad], [data-ad-client], [data-ad-slot], [data-ad='1'], [data-ad='true']").length) return;
    const href = anchor.attr("href") ?? "";
    const destination = candidateUrl(href, indexUrl);
    const title = normalizeText(anchor.find("h3").first().text()).slice(0, 600);
    if (!title || !destination.url && !destination.navigationUrl) return;
    let card = anchor.parent();
    for (let depth = 0; depth < 6 && card.parent().length; depth += 1) {
      if (card.find("a:has(h3)").length > 1) break;
      if (card.is(".g, .MjjYud, .b8lM7, .tF2Cxc") && card.find(".VwiC3b, .IsZvec, [data-sncf]").length) break;
      const parent = card.parent();
      if (parent.is("#search, #rso") || parent.find("a:has(h3)").length > 1) break;
      card = parent;
    }
    const snippet = card.find(".VwiC3b, .IsZvec, [data-sncf]").first().clone();
    snippet.find("script,style,form,nav").remove();
    candidates.push({ href, title, description: normalizeText(snippet.text()).slice(0, 1_200), locator: `html:google:organic:${anchorIndex}`, ...destination });
  });
  if (candidates.length) return { access: sourceAccess("available", "Публичные органические ссылки Google прочитаны; это кандидаты, не факты целевых страниц.", { checkedAt }), candidates };
  const empty = !anchors.length && /(?:did not match any documents|no results found for|по (?:вашему )?запросу.{0,500}(?:ничего не найдено|не найдено (?:ни одного|документов|результатов))|ничего не найдено по (?:вашему )?запросу)/iu.test(normalizeText($("#topstuff, #search, #rso").text()));
  if (empty) return { access: sourceAccess("available", "Google явно показал отсутствие результатов ограниченного запроса; отсутствие документов не установлено.", { checkedAt }), candidates };
  return access("error", "Google не показал распознанные органические ссылки или явное отсутствие результатов; выдача недоступна или её разметка изменилась.");
}

export async function searchGoogleWeb(query: string, context?: ConnectorContext): Promise<{ access: SourceAccess; hits: GoogleSearchHit[]; indexUrl: string; fetchedAt: string }> {
  const url = new URL("https://www.google.com/search");
  url.search = new URLSearchParams({ q: query, hl: "ru", gl: "kz" }).toString();
  const indexUrl = url.toString();
  let fetchedAt = new Date().toISOString();
  const failure = (status: SourceAccess["status"], message: string) => ({ access: sourceAccess(status, message, { checkedAt: fetchedAt }), hits: [], indexUrl, fetchedAt });
  if (!context?.browser) return failure("needs_configuration", "Отдельный безопасный браузер поиска Google не настроен; HTTP-выдача не подменяется пустым успехом.");
  if (!context.permissions?.automatedCollection) return failure("permission_required", "Браузерный поиск не разрешён в настройках источника.");
  if (context.browser.securityPolicy !== "public-network-only") return failure("error", "Браузер поиска не ограничен публичной сетью.");
  try {
    const timeout = AbortSignal.timeout(60_000);
    const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
    const capture = await context.browser.capture({ url: indexUrl, purpose: "official_document", maxBytes: MAX_BYTES, timeoutMs: 35_000, signal });
    fetchedAt = capture.capturedAt;
    if (capture.access.status !== "available") return { access: capture.access, hits: [], indexUrl, fetchedAt };
    let final: URL;
    try { final = validatePublicUrl(capture.finalUrl, [...GOOGLE_SEARCH_PAGE_HOSTS], MAX_URL_LENGTH); }
    catch { return failure("error", "google_navigation: Браузер Google не вернул разрешённую публичную страницу; внутренняя ошибка браузера не является пустой выдачей."); }
    if (final.protocol !== "https:" || final.pathname !== "/search") return failure("needs_user_action", "Google вернул переход/проверку вместо обычной поисковой страницы.");
    // Cite the real requested public query, not per-capture session parameters
    // which Google may add during its own client-side navigation.
    if (Buffer.byteLength(capture.html) > MAX_BYTES) return failure("error", "Снимок Google превышает ограничение размера.");
    const parsed = parseGoogleOrganicPage(capture.html, final.toString(), fetchedAt);
    if (parsed.access.status !== "available") return { access: parsed.access, hits: [], indexUrl, fetchedAt };
    const hits: GoogleSearchHit[] = [];
    const failures: SourceAccess[] = [];
    let redirectsUnavailable = false;
    for (const candidate of parsed.candidates) {
      if (signal.aborted) { failures.push(sourceAccess("unavailable", "Браузерный поиск остановлен по сигналу или ограничению времени.")); break; }
      let destination = candidate.url;
      let document: FetchedDocument | undefined;
      if (!destination && candidate.navigationUrl) {
        if (redirectsUnavailable) continue;
        // Only a real organic /goto anchor enters this bounded public redirect
        // request. SafeHttpClient still checks every DNS answer and redirect;
        // its final document URL, never the displayed cite, identifies the target.
        const result = await (context.http ?? defaultHttpClient).request(candidate.navigationUrl, {
          signal, limits: { maxBytes: MAX_BYTES, maxRedirects: 3, timeoutMs: 10_000, minIntervalMs: 1_000, maxUrlLength: MAX_URL_LENGTH },
          acceptedMediaTypes: ["text/html", "application/xhtml+xml", "application/pdf", "application/octet-stream", "text/plain", "text/markdown"],
        }).catch(error => ({ access: sourceAccess(signal.aborted ? "unavailable" : "error", error instanceof Error ? error.message : "Органический переход Google не выполнен."), document: undefined }));
        if (result.access.status !== "available" || !result.document) {
          failures.push(result.access.status === "available" ? sourceAccess("error", `${candidate.navigationUrl}: органический переход не вернул материал.`) :
            { ...result.access, message: `${candidate.navigationUrl}: ${result.access.message}` });
          if (["needs_user_action", "rate_limited", "forbidden", "no_coverage"].includes(result.access.status)) redirectsUnavailable = true;
          continue;
        }
        destination = googleOrganicDestination(result.document.url);
        if (!destination) { failures.push(sourceAccess("needs_user_action", `${candidate.navigationUrl}: переход остался на Google, странице входа или рекламном перенаправлении; адрес издателя не установлен.`)); continue; }
        // A Drive viewer/PDF-named HTML response must still enter the existing
        // file acquisition path, not become a retained document snapshot.
        document = isPdfDocument(result.document) ? { ...result.document, contentType: "application/pdf" } :
          !googleDriveDownloadUrl(destination) && !/\.pdf(?:$|[?#])/iu.test(destination) ? result.document : undefined;
      }
      if (destination) hits.push({ url: destination, title: candidate.title, description: candidate.description, locator: candidate.locator, href: candidate.href,
        resolution: candidate.url ? "href" : "http-redirect", ...(document ? { document } : {}) });
    }
    return { access: failures.length ? { ...failures[0]!, message: `${failures.map(failure => `${failure.status}: ${failure.message}`).join("; ")} Часть органических переходов Google не разрешена; поиск неполон.` } : parsed.access, hits, indexUrl, fetchedAt };
  } catch (error) { return failure(context.signal?.aborted ? "unavailable" : "error", error instanceof Error ? error.message : "Браузерный поиск Google не выполнен."); }
}
