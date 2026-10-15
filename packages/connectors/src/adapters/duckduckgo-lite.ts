import { load } from "cheerio";
import { defaultHttpClient, sourceAccess } from "../common.js";
import { decodeText } from "../extraction.js";
import { canonicalUrl, normalizeText } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import type { ConnectorContext, HttpResult } from "../types.js";

const INDEX_URL = "https://lite.duckduckgo.com/lite/";
const LIMITS = { maxBytes: 3 * 1024 * 1024, maxRedirects: 5, timeoutMs: 25_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };

export interface DuckDuckGoLiteHit { url: string; title: string; description: string; locator: string }

function targetUrl(value: string, base: string): string | null {
  try {
    const url = validatePublicUrl(new URL(value, base).toString(), undefined, LIMITS.maxUrlLength);
    // Direct organic URLs only: do not follow search navigation, ad click-throughs or index redirects.
    if (/(?:^|\.)(?:duckduckgo\.com|duck\.com|bing\.com|google\.com|googleadservices\.com|doubleclick\.net|seznam\.cz)$/iu.test(url.hostname.replace(/\.$/u, ""))) return null;
    return canonicalUrl(url.toString());
  } catch { return null; }
}

/** Keyless index candidates, never publisher evidence. The original response carries its URL/time. */
export async function searchDuckDuckGoLite(query: string, context?: ConnectorContext): Promise<HttpResult & { indexUrl: string; hits: DuckDuckGoLiteHit[] }> {
  let result: HttpResult | undefined;
  let indexUrl = INDEX_URL;
  try {
    result = await (context?.http ?? defaultHttpClient).request(INDEX_URL, {
      method: "POST", body: new URLSearchParams({ q: query }).toString(), allowedHosts: ["lite.duckduckgo.com"],
      signal: context?.signal, limits: LIMITS, acceptedMediaTypes: ["text/html", "application/xhtml+xml"],
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml",
        "accept-language": "ru-RU,ru;q=0.9,kk;q=0.7,en;q=0.5",
      },
    });
    if (result.access.status !== "available") return { ...result, hits: [], indexUrl };
    if (!result.document) throw new Error("DuckDuckGo Lite transport returned no document.");
    const document = result.document;
    indexUrl = validatePublicUrl(document.url, ["lite.duckduckgo.com"], LIMITS.maxUrlLength).toString();
    if (!["text/html", "application/xhtml+xml"].includes(document.contentType)) throw new Error("DuckDuckGo Lite did not return HTML.");
    const $ = load(decodeText(document.body));
    if ($("#challenge-form, form[action*='anomaly.js'], [data-testid='anomaly-modal']").length ||
      /bots use DuckDuckGo too|please complete the following challenge/iu.test($(".anomaly-modal__title, .anomaly-modal__description").text())) {
      return { ...result, access: sourceAccess("needs_user_action", "DuckDuckGo Lite requires a human challenge; it was not bypassed and is not empty search coverage.",
        { checkedAt: document.fetchedAt, httpStatus: document.status }), hits: [], indexUrl };
    }
    const anchors = $("a.result-link");
    if (!anchors.length) {
      const empty = $(".no-results").toArray().some(node => /^No results(?: found)?(?:[.!]|\s+for\b|$)/iu.test(normalizeText($(node).text())));
      if (empty) return { ...result, hits: [], indexUrl };
      throw new Error("DuckDuckGo Lite exposed neither recognized results nor an explicit no-results state; the response may be blocked or its markup changed.");
    }
    const hits: DuckDuckGoLiteHit[] = [];
    const seen = new Set<string>();
    anchors.each((index, node) => {
      if (hits.length >= 12) return false;
      const anchor = $(node);
      const row = anchor.closest("tr");
      if (!row.length || !row.closest("table").length) return;
      const following = row.nextUntil("tr:has(a.result-link)");
      if (anchor.is("[rel~='sponsored'], .result-link--ad") || row.find(".result-sponsored, .result--ad").length || following.find(".result-sponsored, .result--ad").length) return;
      const raw = anchor.attr("href");
      const url = raw ? targetUrl(raw, indexUrl) : null;
      const title = normalizeText(anchor.text()).slice(0, 600);
      if (!url || !title || seen.has(url)) return;
      const snippet = following.find("td.result-snippet").first().clone();
      snippet.find("script, style, nav, form").remove();
      hits.push({ url, title, description: normalizeText(snippet.text()).slice(0, 1_200), locator: `html:a.result-link:${index}` });
      seen.add(url);
    });
    if (!hits.length) throw new Error("DuckDuckGo Lite result links exposed no valid external public URLs/titles.");
    return { ...result, hits, indexUrl };
  } catch (error) {
    return { ...result, access: sourceAccess("error", error instanceof Error ? error.message : "DuckDuckGo Lite request failed.",
      result?.document ? { checkedAt: result.document.fetchedAt, httpStatus: result.document.status } : {}), hits: [], indexUrl };
  }
}
