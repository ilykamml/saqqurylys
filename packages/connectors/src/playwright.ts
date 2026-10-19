import { chromium, type Page, type Route, type Request } from "playwright";
import { load } from "cheerio";
import { parseCookie } from "undici";
import { SafeHttpClient, SourceHttpError, validatePublicUrl } from "./http.js";
import { sourceAccess } from "./common.js";
import type { BrowserBridge, BrowserCaptureResult, BrowserFacebookPost, HttpClient, SourceAccess } from "./types.js";
import { recognizeAdvertisementImage } from "./advertising-ocr.js";
import { withNativeGoogleAdsHttp } from "./google-native-http.js";

export interface PlaywrightBridgeOptions {
  executablePath?: string;
  minIntervalMs?: number;
  /** Google root and three public RPCs only; general capture remains SafeHTTP-mediated. */
  googleAdsNativeHttp?: boolean;
  /** Exact approved CDN hostnames, not wildcard suffixes. No personal browser profile is loaded. */
  resourceHosts?: string[];
  /** Exact approved page hosts for developer/official HTML rendering. No wildcard or personal session. */
  pageHosts?: string[];
  /** Restrict this bridge to the approved Google HTTPS search page. */
  googleSearch?: boolean;
  /** Deterministic OCR of the visible creative only; never a video/audio transcript. Requires local traineddata. */
  ocr?: boolean;
  ocrExecutablePath?: string;
  ocrLanguages?: string;
}

const JAVASCRIPT_ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "0": "\0" };

// Entire non-interactive source program observed on Meta /ads/library/ on 2026-10-16.
// Only the nonce varies: extra markup, code, controls, redirects or another fetch target fail closed.
const META_ANONYMOUS_BOOTSTRAP_DOCUMENT = `<!DOCTYPE html>
<html>
<head>
<title>Ad Library</title>
</head>
<body>
<script>
(function() {
  if (document.readyState !== 'loading') {
    executeChallenge();
  } else {
    document.addEventListener('DOMContentLoaded', executeChallenge);
  }
  function executeChallenge() {
    fetch('__SAQ_META_BOOTSTRAP_URL__', {
      method: 'POST',
    })
    .finally(() => window.location.reload());
  }
})();
</script>
</body>
</html>`.replace(/\s/g, "");

function metaAnonymousBootstrapUrl(body: Uint8Array, source: URL): string | undefined {
  if (body.byteLength > 1_024 || source.protocol !== "https:" || !/^(?:www\.)?facebook\.com$/.test(source.hostname) ||
    source.pathname !== "/ads/library/" || source.searchParams.getAll("country").length !== 1 || source.searchParams.get("country") !== "KZ") return;
  const html = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
  const path = /fetch\('([^']+)',/.exec(html)?.[1];
  if (!path || !/^\/__rd_verify_[A-Za-z0-9_-]{1,128}\?challenge=3$/.test(path) ||
    html.replace(path, "__SAQ_META_BOOTSTRAP_URL__").replace(/\s/g, "") !== META_ANONYMOUS_BOOTSTRAP_DOCUMENT) return;
  return new URL(path, source).toString();
}

function quotedJavaScriptValue(source: string, start: number): { value: string; end: number } {
  const quote = source[start];
  for (let end = start + 1; end < source.length; end += 1) {
    if (source[end] === "\\") { end += 1; continue; }
    if (source[end] !== quote) continue;
    const value = source.slice(start + 1, end).replace(/\\(?:x([\da-f]{2})|u([\da-f]{4})|(\r?\n)|([\s\S]))/gi, (_match, hex: string | undefined, unicode: string | undefined, continuation: string | undefined, escaped: string | undefined) => {
      if (hex || unicode) return String.fromCharCode(Number.parseInt(hex ?? unicode!, 16));
      if (continuation) return "";
      return JAVASCRIPT_ESCAPES[escaped!] ?? escaped!;
    });
    return { value, end: end + 1 };
  }
  throw new Error("Unterminated creative string literal");
}

/** Reads only literal adData fields from the public safe-frame payload; never evaluates JavaScript or clicks an ad. */
export function parseGoogleCreativePayload(payload: string): { text: string; destinationUrls: string[] } {
  if (Buffer.byteLength(payload) > 2 * 1024 * 1024) throw new Error("Creative payload exceeds 2 MiB");
  const $ = load(payload.slice(Math.max(0, payload.indexOf("<"))));
  const text: string[] = [];
  const destinations: string[] = [];
  const textKeys = new Set(["headline", "longHeadline", "description", "callToActionText"]);
  const urlKeys = new Set(["destination_url", "final_url", "redirect_url"]);
  $("script:not([src])").each((_index, node) => {
    const script = $(node).text();
    const assignment = /\b(?:var|let|const)\s+adData\s*=\s*\{/.exec(script);
    if (!assignment) return;
    let cursor = script.indexOf("{", assignment.index);
    let depth = 0;
    while (cursor < script.length) {
      const character = script[cursor]!;
      if (character === "{") { depth += 1; cursor += 1; continue; }
      if (character === "}" && --depth === 0) break;
      if (character === "}") { cursor += 1; continue; }
      if (script.startsWith("//", cursor)) { const end = script.indexOf("\n", cursor + 2); cursor = end < 0 ? script.length : end + 1; continue; }
      if (script.startsWith("/*", cursor)) { const end = script.indexOf("*/", cursor + 2); if (end < 0) throw new Error("Unterminated creative comment"); cursor = end + 2; continue; }
      let key: string;
      if (character === "'" || character === '"') {
        const token = quotedJavaScriptValue(script, cursor);
        key = token.value; cursor = token.end;
      } else if (/[A-Za-z_$]/.test(character)) {
        const token = /^[A-Za-z_$][\w$]*/.exec(script.slice(cursor))!;
        key = token[0]; cursor += key.length;
      } else { cursor += 1; continue; }
      while (/\s/.test(script[cursor] ?? "") && cursor < script.length) cursor += 1;
      if (script[cursor] !== ":") continue;
      cursor += 1;
      while (/\s/.test(script[cursor] ?? "") && cursor < script.length) cursor += 1;
      if (script[cursor] !== "'" && script[cursor] !== '"') continue;
      const value = quotedJavaScriptValue(script, cursor);
      cursor = value.end;
      if (textKeys.has(key) && value.value.trim()) text.push(value.value.trim());
      if (urlKeys.has(key) && value.value.trim()) {
        try {
          const wrapper = validatePublicUrl(value.value);
          const destination = validatePublicUrl(wrapper.searchParams.get("adurl") ?? wrapper.toString());
          if (!/(?:^|\.)(?:google\.com|googleusercontent\.com|googleadservices\.com|doubleclick\.net|youtube\.com)$/.test(destination.hostname)) destinations.push(destination.toString());
        } catch { /* A displayed domain is not a destination, and unsafe URLs never become links. */ }
      }
    }
  });
  return { text: [...new Set(text)].join("\n"), destinationUrls: [...new Set(destinations)] };
}

/** Runs in the source page, using visible cards and source-disclosed IDs rather than portal-specific CSS classes. */
export function extractAdvertisingPage(isAdvertisement: boolean) {
  const text = document.body.innerText;
  if (isAdvertisement) for (const element of document.querySelectorAll("[data-saq-advertisement-id]")) element.removeAttribute("data-saq-advertisement-id");
  const countryLabel = /^(?:(?:Страна(?:\/регион)?|Country(?:\/region)?|Где показано|Shown in|Местоположение|Location|Регион|Region|Ел)\s*[:：]?\s*)?(?:Казахстан|Kazakhstan|Қазақстан)\s*[▼⌄▾]?$/i;
  const countryVerified = [...document.querySelectorAll<HTMLElement>("button, [role='button'], [role='combobox'], select, material-button, mat-select, region-filter, location-filter")]
    .filter((element) => element.getClientRects().length > 0 && !element.closest("[role='listbox'], [role='menu'], [role='option']"))
    .some((element) => {
      const values = element instanceof HTMLSelectElement ? [...element.selectedOptions].map((option) => option.textContent ?? "") :
        [element.innerText, element.getAttribute("aria-label") ?? "", ...[...element.querySelectorAll(".button-text")].map((child) => child.textContent ?? "")];
      return values.some((value) => countryLabel.test(value.replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim()));
    });
  const records: { id: string; url: string; text: string; creativeText?: string; advertiserId: string; advertiserName?: string; destinationUrls: string[];
    firstShownAt?: string; lastShownAt?: string; provenance: { sourceUrl: string; locator: string; quote: string } }[] = [];
  const challenge = /captcha|провер[а-я]*.{0,20}человек|verify.{0,20}human/i.test(text);
  const authentication = /\/(?:login|checkpoint)(?:\/|$)/.test(location.pathname) || /(?:Log in|Sign in) to continue|Войдите, чтобы продолжить/i.test(text);
  const consent = [...document.querySelectorAll<HTMLElement>("[role='dialog']")].some((element) => element.getClientRects().length > 0 &&
    /cookies|файлы cookie|файлов cookie/i.test(element.innerText) &&
    /(?:allow|accept|reject|decline|manage|choose|control)[^\n]{0,80}cookies|cookies[^\n]{0,80}(?:choices|settings|essential|necessary)|(?:разрешить|принять|отклонить|использовать|настроить)[^\n]{0,80}(?:cookie|файл)/i.test(element.innerText));
  const candidates: { url: URL; anchor: HTMLAnchorElement | null; card?: HTMLElement }[] = [];
  const libraryId = /^(?:Library ID|ID в Библиотеке|ID Библиотеки|Идентификатор библиотеки)\s*:\s*(\d{3,30})$/i;
  const cardIds = /(?:Library ID|ID в Библиотеке|ID Библиотеки|Идентификатор библиотеки)\s*:\s*(\d{3,30})/gi;
  if (isAdvertisement && !challenge && !authentication && !consent) {
    const meta = /^(?:www\.)?facebook\.com$/.test(location.hostname) && location.pathname === "/ads/library/";
    const metaUrl = meta ? new URL(location.href) : undefined;
    const requestedMetaId = metaUrl?.searchParams.get("id");
    const metaDetail = metaUrl?.searchParams.has("id") ?? false;
    const googleDetail = location.hostname === "adstransparency.google.com" && /^\/advertiser\/[^/]+\/creative\/[^/]+\/?$/.test(location.pathname);
    const detailPage = googleDetail || metaDetail;
    if (googleDetail) candidates.push({ url: new URL(location.href), anchor: null });
    // A creative URL is not identity evidence. Locate its disclosed ID in the visible card, preferring its own dialog over the retained listing.
    if (meta) {
      const cards = new Map<string, { card: HTMLElement; dialog: HTMLElement | null; ambiguous: boolean }>();
      for (const label of document.querySelectorAll<HTMLElement>("span, div")) {
        if (!label.getClientRects().length || label.closest("[hidden], [inert], [aria-hidden='true'], footer, nav, [role='navigation']")) continue;
        const id = libraryId.exec(label.innerText.replace(/[\u200b-\u200d\ufeff]/g, "").trim())?.[1];
        if (!id || metaDetail && id !== requestedMetaId || cards.size >= 100 && !cards.has(id)) continue;
        let card = label;
        for (let depth = 0; depth < 14 && card.parentElement; depth += 1) {
          const parent = card.parentElement;
          if (parent === document.body || parent.innerText.length > 18_000 ||
            new Set([...parent.innerText.matchAll(cardIds)].map((match) => match[1])).size !== 1) break;
          card = parent;
          if (card.matches("article, [role='article'], [role='dialog']")) break;
        }
        if (!/(?:Started running|Начало показа|Показ начат)/i.test(card.innerText) || !card.querySelector("a[href]")) continue;
        const dialog = card.closest<HTMLElement>("[role='dialog']");
        const previous = cards.get(id);
        if (!previous || dialog && !previous.dialog) cards.set(id, { card, dialog, ambiguous: false });
        else if (previous.dialog && !dialog || previous.card.contains(card)) continue;
        else if (card.contains(previous.card)) previous.card = card;
        else previous.ambiguous = true;
      }
      for (const [id, { card, ambiguous }] of cards) {
        if (!ambiguous) candidates.push({ url: new URL(`/ads/library/?id=${id}&country=KZ`, location.origin), anchor: null, card });
      }
    }
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      if (meta || detailPage || !anchor.getClientRects().length) continue;
      try { candidates.push({ url: new URL(anchor.href), anchor }); } catch { /* Non-URL href. */ }
    }
  }
  const seen = new Set<string>();
  for (const { url, anchor, card: disclosedCard } of candidates) {
    const google = url.hostname === "adstransparency.google.com" ? url.pathname.match(/^\/advertiser\/([^/]+)\/creative\/([^/]+)\/?$/) : null;
    const metaId = /^(?:www\.)?facebook\.com$/.test(url.hostname) && url.pathname === "/ads/library/" ? url.searchParams.get("id") : null;
    if (!google && !metaId) continue;
    const id = google?.[2] ?? metaId!;
    if (seen.has(id)) continue;
    let card: HTMLElement;
    if (disclosedCard) card = disclosedCard;
    else if (anchor) {
      card = anchor;
      for (let depth = 0; depth < 7 && card.parentElement; depth += 1) {
        const parent = card.parentElement;
        if (parent.innerText.length > 18_000) break;
        const cardIds = new Set([...parent.querySelectorAll<HTMLAnchorElement>("a[href]")].flatMap((link) => {
          const creative = link.hostname === "adstransparency.google.com" ? link.pathname.match(/^\/advertiser\/[^/]+\/creative\/([^/]+)\/?$/)?.[1] :
            /^(?:www\.)?facebook\.com$/.test(link.hostname) && link.pathname === "/ads/library/" ? new URL(link.href).searchParams.get("id") : null;
          return creative ? [creative] : [];
        }));
        if (cardIds.size > 1) break;
        card = parent;
        if (/(?:Library ID|ID в Библиотеке|Идентификатор библиотеки|Started running|First shown|Начало показа|Первый показ|Last shown|Последний показ)/i.test(card.innerText)) break;
      }
    } else {
      card = document.querySelector<HTMLElement>("creative-details") ?? document.querySelector<HTMLElement>("creative-detail") ??
        document.querySelector<HTMLElement>("[role='dialog']") ?? document.querySelector<HTMLElement>("main, [role='main']") ?? document.body;
      // A generic library shell or error page at a creative URL is not a captured ad.
      if (!/(?:Library ID|ID в Библиотеке|Идентификатор библиотеки|Started running|First shown|Начало показа|Первый показ|Last shown|Последний показ|Advertiser|Рекламодатель)/i.test(card.innerText)) continue;
    }
    if (metaId) {
      const disclosedIds = new Set([...card.innerText.matchAll(cardIds)].map((match) => match[1]));
      if (disclosedIds.size !== 1 || !disclosedIds.has(metaId)) continue;
    }
    const ignoredText = new Set([...card.querySelectorAll<HTMLElement>("material-icon, svg, footer, nav, [role='navigation']")]
      .flatMap((element) => (element.innerText ?? "").split("\n").map((line) => line.trim()).filter(Boolean)));
    const cardText = card.innerText.split("\n").filter((line) => !ignoredText.has(line.trim())).join("\n").trim();
    if (!cardText) continue;
    seen.add(id);
    const cardLinks = [...card.querySelectorAll<HTMLAnchorElement>("a[href]")].filter((link) => link.getClientRects().length > 0 &&
      !link.closest("[hidden], [inert], [aria-hidden='true'], footer, nav, [role='navigation']"));
    const advertiser = cardLinks.find((link) => google ? link.hostname === "adstransparency.google.com" && link.pathname.replace(/\/$/, "") === `/advertiser/${google[1]}` :
      /^(?:www\.)?facebook\.com$/.test(link.hostname) && !/^\/(?:ads|login|l\.php|share|sharer|help|privacy|policies)(?:\/|\.|$)/.test(link.pathname));
    const advertiserUrl = advertiser ? new URL(advertiser.href) : undefined;
    const advertiserName = advertiser?.innerText.trim() || (google ? card.querySelector(".advertiser-name, .advertiser-title")?.textContent?.trim() : undefined);
    // Only a source-disclosed numeric Page ID is retained; a vanity slug is never promoted.
    const metaPageIds = new Set<string>();
    if (metaId) {
      for (const link of cardLinks) {
        if (!/^(?:www\.)?facebook\.com$/.test(link.hostname)) continue;
        const pageId = !/^\/(?:ads|login|l\.php|share|sharer|help|privacy|policies)(?:\/|\.|$)/.test(link.pathname) ?
          new URL(link.href).searchParams.get("id") ?? link.pathname.match(/^\/(\d+)\/?$/)?.[1] ?? link.pathname.match(/\/pages\/[^/]+\/(\d+)\/?$/)?.[1] :
          link.pathname === "/ads/library/" ? new URL(link.href).searchParams.get("view_all_page_id") : undefined;
        if (pageId && /^\d+$/.test(pageId)) metaPageIds.add(pageId);
      }
    }
    const advertiserId = google?.[1] ?? (metaPageIds.size === 1 ? metaPageIds.values().next().value! : "");
    const destinations = cardLinks.flatMap((link) => {
      let destination = link.href;
      if (/^(?:www\.|l\.)?facebook\.com$/.test(link.hostname) && link.pathname === "/l.php") destination = new URL(link.href).searchParams.get("u") ?? "";
      try {
        const target = new URL(destination);
        return /^https?:$/.test(target.protocol) && !/^(?:(?:www|l)\.)?facebook\.com$/.test(target.hostname) &&
          !/^(?:adstransparency|support|accounts)\.google\.com$/.test(target.hostname) ? [target.toString()] : [];
      } catch { return []; }
    });
    const firstShownAt = cardText.match(/(?:Started running on|First shown|Начало показа рекламы|Начало показа|Первый показ|Показ начат)\s*:?\s*([^\n]{4,80})/i)?.[1]?.trim();
    const lastShownAt = cardText.match(/(?:Last shown|Последний показ)\s*:?\s*([^\n]{4,80})/i)?.[1]?.trim();
    const creativeText = metaId ? cardText.split(/\n[^\S\n]*(?:Sponsored|Реклама|Демеушілік)[^\S\n]*\n/i)[1]?.replace(/(?:^|\n)[^\S\n]*(?:Learn More|Подробнее|Толығырақ)\s*$/i, "").trim() :
      [...card.querySelectorAll<HTMLElement>("creative .creative-container:not(.hidden-in-dom)")]
        .filter((element) => element.getClientRects().length > 0).map((element) => element.innerText.trim()).filter(Boolean).join("\n\n");
    if (metaId) card.setAttribute("data-saq-advertisement-id", metaId);
    records.push({ id, url: url.toString(), text: cardText, ...(creativeText ? { creativeText } : {}), advertiserId, ...(advertiserName ? { advertiserName } : {}),
      destinationUrls: [...new Set(destinations)], ...(firstShownAt ? { firstShownAt } : {}), ...(lastShownAt ? { lastShownAt } : {}),
      provenance: { sourceUrl: location.href, locator: disclosedCard ? `html:library-id:${id}` : anchor ? `html:a[href='${anchor.getAttribute("href")}']` : "html:creative-detail", quote: cardText } });
    if (records.length >= 100) break;
  }
  return { countryVerified, records, readableText: text.trim(),
    emptyResultsVerified: /(?:^|\n)\s*(?:No (?:ads|advertisers|results) (?:found|match[^\n]*)|No ads to show|Ничего не найдено|(?:Объявления|Рекламодатели) не найдены|По вашему запросу (?:ничего|объявлений) не найдено)\s*[.!]?\s*(?:\n|$)/i.test(text),
    challenge, authentication, consent };
}

/** Runs in the source DOM. Selectors are observations, not proof of ownership or ad content. */
function facebookWallSnapshot() {
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(element => element.getClientRects().length > 0);
  const articleSelector = document.querySelector('[role="article"]') ? '[role="article"]' : '[data-ft]';
  const articles = [...document.querySelectorAll(articleSelector)]
    .filter(element => !element.parentElement?.closest(articleSelector)).slice(0, 30);
  const gate: "login" | "challenge" | "consent" | undefined =
    /\/checkpoint(?:\/|$)/.test(location.pathname) || [...document.querySelectorAll('iframe[src*="captcha"],input[name*="captcha"]')].some(element => element.getClientRects().length > 0) ? "challenge" :
    /\/login(?:\/|\.php|$)/.test(location.pathname) ||
      dialogs.some(dialog => !!dialog.querySelector('input[type="password"],a[href*="/login"]')) ||
      !articles.length && [...document.querySelectorAll('input[type="password"]')].some(element => element.getClientRects().length > 0) ? "login" :
    dialogs.some(dialog => /cookie|файл[ыа]? cookie/i.test((dialog as HTMLElement).innerText)) ? "consent" : undefined;
  const posts: BrowserFacebookPost[] = [];
  let unidentifiedCards = 0;
  for (const article of articles) {
    if (!article.getClientRects().length) continue;
    const anchors = [...article.querySelectorAll<HTMLAnchorElement>('a[href]')];
    const candidates: { id: string; kind: BrowserFacebookPost["kind"]; url: string; anchor: HTMLAnchorElement }[] = [];
    for (const anchor of anchors) {
      const url = new URL(anchor.href, location.href);
      if (url.protocol !== "https:" || !/^(?:www\.)?facebook\.com$/.test(url.hostname)) continue;
      const post = /\/posts\/([^/?#]{1,200})\/?$/.exec(url.pathname);
      const video = /\/videos\/(\d{1,30})\/?$/.exec(url.pathname);
      const story = /\/(?:permalink|story)\.php$/.test(url.pathname) ? url.searchParams.get("story_fbid") : null;
      const photo = /\/photo(?:\.php)?\/?$/.test(url.pathname) ? url.searchParams.get("fbid") : null;
      const id = post?.[1] ?? story ?? video?.[1] ?? photo;
      if (!id || !/^[\w.-]{1,200}$/.test(id)) continue;
      const kind = post || story ? "post" : video ? "video" : "photo";
      const canonical = new URL(url.pathname, "https://www.facebook.com");
      if (story) { canonical.searchParams.set("story_fbid", story); const owner = url.searchParams.get("id"); if (owner) canonical.searchParams.set("id", owner); }
      if (photo) canonical.searchParams.set("fbid", photo);
      candidates.push({ id, kind, url: canonical.toString(), anchor });
    }
    const native = candidates.find(candidate => candidate.kind === "post") ?? candidates[0];
    if (!native) { unidentifiedCards++; continue; }
    const message = article.querySelector<HTMLElement>('[data-ad-preview="message"],[data-ad-comet-preview="message"]');
    const time = article.querySelector('time[datetime],abbr[data-utime]');
    const locator = time?.hasAttribute("datetime") ? "time@datetime" : time ? "abbr@data-utime" : "permalink@aria-label";
    const rawDate = time?.getAttribute("datetime") ?? time?.getAttribute("data-utime") ?? native.anchor.getAttribute("aria-label");
    const media: BrowserFacebookPost["media"] = [];
    for (const image of [...article.querySelectorAll<HTMLImageElement>("img[src]")].slice(0, 20)) {
      const box = image.getBoundingClientRect();
      if (Math.max(image.naturalWidth, image.width, box.width) < 160 || Math.max(image.naturalHeight, image.height, box.height) < 120) continue;
      const url = new URL(image.currentSrc || image.src, location.href);
      if (url.protocol === "https:") media.push({ url: url.toString(), kind: "unverified_image" });
    }
    for (const video of [...article.querySelectorAll<HTMLVideoElement>("video[src]")].slice(0, 4)) {
      const url = new URL(video.currentSrc || video.src, location.href);
      if (url.protocol === "https:") media.push({ url: url.toString(), kind: "video" });
    }
    const outboundUrls: string[] = [];
    for (const anchor of anchors.slice(0, 100)) {
      let url = new URL(anchor.href, location.href);
      if (url.hostname === "l.facebook.com" && url.pathname === "/l.php" && url.searchParams.get("u")) {
        try { url = new URL(url.searchParams.get("u")!); } catch { continue; }
      }
      if (["http:", "https:"].includes(url.protocol) && !/(?:^|\.)facebook\.com$/.test(url.hostname) && !url.username && !url.password) outboundUrls.push(url.toString());
    }
    posts.push({ id: native.id, kind: native.kind, url: native.url,
      text: (message?.innerText ?? (article as HTMLElement).innerText).trim().slice(0, 16_000),
      date: rawDate && /\d|yesterday|today|вчера|сегодня/i.test(rawDate) ? { raw: rawDate, locator } : null,
      media: media.slice(0, 12), outboundUrls: [...new Set(outboundUrls)],
      provenance: { sourceUrl: location.href, locator: `dom:article:permalink:${native.url}`, quote: native.url } });
  }
  const signature = JSON.stringify([...document.querySelectorAll<HTMLAnchorElement>('[role="article"] a[href],[data-ft] a[href]')].slice(0, 100).map(anchor => anchor.href)) + document.body.scrollHeight;
  return { posts, gate, unidentifiedCards, signature };
}

async function captureFacebookWall(page: Page, limits: { maxPosts: number; maxScrolls: number }): Promise<NonNullable<BrowserCaptureResult["facebookWall"]>> {
  const posts = new Map<string, BrowserFacebookPost>();
  let scrolls = 0, noGrowth = 0, unidentifiedCards = 0;
  let stopReason: NonNullable<BrowserCaptureResult["facebookWall"]>["stopReason"] = "max_scrolls";
  for (;;) {
    const snapshot = await page.evaluate(facebookWallSnapshot);
    unidentifiedCards = Math.max(unidentifiedCards, snapshot.unidentifiedCards);
    const before = posts.size;
    for (const post of snapshot.posts) {
      if (posts.size >= limits.maxPosts) break;
      posts.set(`${post.kind}:${post.url}`, post);
    }
    if (snapshot.gate) { stopReason = snapshot.gate; break; }
    if (posts.size >= limits.maxPosts) { stopReason = "max_posts"; break; }
    noGrowth = posts.size === before ? noGrowth + 1 : 0;
    if (noGrowth >= 2) { stopReason = "no_progress"; break; }
    if (scrolls >= limits.maxScrolls) break;
    await page.evaluate(() => window.scrollBy(0, Math.max(1, window.innerHeight * 0.8)));
    scrolls++;
    await page.waitForFunction(previous => JSON.stringify([...document.querySelectorAll<HTMLAnchorElement>('[role="article"] a[href],[data-ft] a[href]')].slice(0, 100).map(anchor => anchor.href)) + document.body.scrollHeight !== previous,
      snapshot.signature, { timeout: 1200 }).catch((error: unknown) => { if (!(error instanceof Error) || error.name !== "TimeoutError") throw error; });
  }
  return { posts: [...posts.values()], scrolls, unidentifiedCards, complete: false, stopReason };
}

/** General capture remains SafeHTTP-mediated; the separately opted-in Google HTTP scope uses pinned native HTTPS. */
export function createPlaywrightBrowserBridge(options: PlaywrightBridgeOptions = {}): BrowserBridge {
  const http = new SafeHttpClient();
  return {
    securityPolicy: "public-network-only",
    ...(options.googleAdsNativeHttp === true ? {
      withGoogleAdsHttp: <T>(input: { signal?: AbortSignal }, use: (http: HttpClient) => Promise<T>) =>
        withNativeGoogleAdsHttp({ executablePath: options.executablePath, minIntervalMs: options.minIntervalMs, signal: input.signal }, use),
    } : {}),
    async capture(input) {
      const advertisement = input.purpose === "advertisement";
      const facebookWall = input.purpose === "facebook_wall";
      const sourceSession = advertisement || facebookWall;
      const wallLimits = input.facebookWall ?? { maxPosts: 10, maxScrolls: 5 };
      const googleSearch = options.googleSearch === true;
      const pageHosts = googleSearch ? ["www.google.com", "google.com"] :
        facebookWall ? ["www.facebook.com", "facebook.com"] : advertisement ? ["www.facebook.com", "facebook.com", "adstransparency.google.com"] : options.pageHosts;
      if (!pageHosts?.length) return { finalUrl: input.url, html: "", capturedAt: new Date().toISOString(), verifiedFilters: {},
        access: sourceAccess("needs_configuration", "Для браузерной страницы нужны явно разрешенные pageHosts.") };
      const target = validatePublicUrl(input.url, pageHosts);
      if (facebookWall && (target.protocol !== "https:" || target.search || target.hash || !/^\/[\w.]{1,100}\/?$/.test(target.pathname) ||
        /^\/(?:login|checkpoint|ads|groups|watch|settings|photo\.php|permalink\.php|story\.php)\/?$/.test(target.pathname) ||
        !Number.isInteger(wallLimits.maxPosts) || wallLimits.maxPosts < 1 || wallLimits.maxPosts > 10 ||
        !Number.isInteger(wallLimits.maxScrolls) || wallLimits.maxScrolls < 0 || wallLimits.maxScrolls > 5)) return {
        finalUrl: input.url, html: "", capturedAt: new Date().toISOString(), verifiedFilters: {},
        access: sourceAccess("needs_configuration", "Facebook wall принимает HTTPS-профиль, максимум10 публикаций и5 прокруток.") };
      if (advertisement && target.protocol !== "https:") return { finalUrl: input.url, html: "", capturedAt: new Date().toISOString(), verifiedFilters: {},
        access: sourceAccess("needs_configuration", "Рекламный браузер принимает только явно разрешенный HTTPS-источник.") };
      if (googleSearch && (advertisement || target.origin !== "https://www.google.com" || target.pathname !== "/search")) return {
        finalUrl: input.url, html: "", capturedAt: new Date().toISOString(), verifiedFilters: {},
        access: sourceAccess("needs_configuration", "Браузер Google разрешён только для обычной HTTPS-страницы поиска www.google.com/search.") };
      const googleDetail = advertisement && target.hostname === "adstransparency.google.com" && /\/creative\/[^/]+\/?$/.test(target.pathname);
      const metaLibrary = advertisement && /^(?:www\.)?facebook\.com$/.test(target.hostname) && target.pathname === "/ads/library/";
      if (input.advertiserQuery !== undefined && (!advertisement || googleSearch || target.origin !== "https://adstransparency.google.com" ||
        target.pathname !== "/" || target.searchParams.getAll("region").length !== 1 || target.searchParams.get("region") !== "KZ" ||
        !input.advertiserQuery.trim() || input.advertiserQuery.length > 200 || /[\u0000-\u001f]/.test(input.advertiserQuery))) {
        return { finalUrl: input.url, html: "", capturedAt: new Date().toISOString(), verifiedFilters: {},
          access: sourceAccess("needs_configuration", "Поиск рекламодателя принимает ограниченное имя и только главную страницу Google с region=KZ.") };
      }
      const hosts = [...new Set([target.hostname, ...pageHosts, ...(sourceSession ? ["static.xx.fbcdn.net", "scontent.xx.fbcdn.net"] : []), ...(advertisement ? [
        "www.gstatic.com", "fonts.gstatic.com", "fonts.googleapis.com", "www.google.com",
        ...(target.hostname === "adstransparency.google.com" ? ["displayads-formats.googleusercontent.com", "tpc.googlesyndication.com"] : []),
      ] : []), ...(options.resourceHosts ?? [])])];
      for (const host of hosts) validatePublicUrl(`https://${host}`);
      const timeout = AbortSignal.timeout(Math.min(facebookWall ? 45_000 : 60_000, input.timeoutMs));
      const lifetime = new AbortController();
      const signal = AbortSignal.any([timeout, lifetime.signal, ...(input.signal ? [input.signal] : [])]);
      let browser;
      const activeRoutes = new Set<Promise<void>>();
      let primaryAccess: SourceAccess | undefined;
      let primaryAttemptAccess: SourceAccess | undefined;
      const navigationAccess = new WeakMap<Request, SourceAccess>();
      let latestPrimaryResponse: { url: string; access: SourceAccess } | undefined;
      let resourceAccess: SourceAccess | undefined;
      let closeOnAbort: (() => void) | undefined;
      let advertiserSearch: BrowserCaptureResult["advertiserSearch"];
      let advertiserSearchEvidence: { sourceUrl: string; locator: string; quote: string }[] = [];
      let metaBootstrapUrl: string | undefined;
      let metaBootstrapPostSent = false;
      try {
        signal.throwIfAborted();
        browser = await chromium.launch({ headless: true, executablePath: options.executablePath, timeout: Math.min(30_000, input.timeoutMs),
          args: ["--disable-background-networking", "--disable-quic", "--disable-component-update", "--disable-sync", "--no-proxy-server", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] });
        const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [], locale: "ru-RU", timezoneId: "Asia/Almaty" });
        signal.throwIfAborted();
        closeOnAbort = () => { void context.close().catch(() => {}); };
        signal.addEventListener("abort", closeOnAbort, { once: true });
        let requests = 0;
        let bytes = 0;
        let resourceLimit = false;
        const blockedHosts = new Set<string>();
        const pendingNavigations: string[] = [];
        let mainRedirects = 0;
        const handleRoute = async (route: Route) => {
          const request = route.request();
          const type = request.resourceType();
          const method = request.method();
          const primary = request.isNavigationRequest() && request.frame().parentFrame() === null;
          if (signal.aborted || googleSearch && primaryAttemptAccess && primaryAttemptAccess.status !== "available" ||
            !["document", "script", "stylesheet", "xhr", "fetch"].includes(type) && !(googleDetail && type === "image") || !["GET", "POST"].includes(method)) {
            await route.abort("blockedbyclient").catch(() => {});
            return;
          }
          try {
            const admittedUrl = validatePublicUrl(request.url(), hosts);
            const metaVerification = advertisement && /^(?:www\.)?facebook\.com$/.test(admittedUrl.hostname) && admittedUrl.pathname.startsWith("/__rd_verify_");
            if (metaVerification && (!metaLibrary || primary || type !== "fetch" || method !== "POST" ||
              request.postDataBuffer()?.length || admittedUrl.toString() !== metaBootstrapUrl || metaBootstrapPostSent)) {
              resourceAccess ??= sourceAccess("forbidden", "Неподтверждённый или повторный запрос анонимного bootstrap не исполняется.");
              await route.abort("blockedbyclient").catch(() => {});
              return;
            }
            if (metaVerification) metaBootstrapPostSent = true;
            requests += 1;
            if (requests > 64 || bytes >= 32 * 1024 * 1024) {
              resourceLimit = true;
              await route.abort("blockedbyclient").catch(() => {});
              return;
            }
            const browserHeaders = sourceSession ? await request.allHeaders() : request.headers();
            const headers: Record<string, string> = {};
            for (const key of ["accept", "accept-language", "content-type", "origin", "referer", "x-fb-friendly-name", "x-asbd-id", "x-fb-lsd", "x-requested-with"]) {
              if (browserHeaders[key]) headers[key] = browserHeaders[key]!;
            }
            const result = await http.request(request.url(), { method: method as "GET" | "POST", body: request.postDataBuffer() ?? undefined, headers,
              allowedHosts: hosts, ...(sourceSession ? { browser: { origin: admittedUrl.origin, ...(browserHeaders.cookie ? { cookie: browserHeaders.cookie } : {}) } } : {}),
              limits: { maxBytes: type === "document" ? input.maxBytes : type === "script" ? 8 * 1024 * 1024 : 4 * 1024 * 1024,
                maxRedirects: primary ? Math.max(0, 3 - mainRedirects) : 3, timeoutMs: Math.min(20_000, input.timeoutMs), minIntervalMs: Math.max(250, options.minIntervalMs ?? 250) }, signal });
            if (primary) {
              primaryAttemptAccess = result.access;
              navigationAccess.set(request, result.access);
            } else if (result.access.status !== "available" && ["document", "script", "xhr", "fetch"].includes(type)) {
              resourceAccess ??= { ...result.access,
                message: `Ресурс ${admittedUrl.origin}${metaVerification ? "/__rd_verify_[redacted]" : admittedUrl.pathname.slice(0, 300)}: ${result.access.message}` };
            }
            const redirectUrl = result.redirect?.url ?? (result.document?.url !== request.url() ? result.document?.url : undefined);
            if (redirectUrl) {
              // Playwright automatically continues native HTTP redirects without re-entering this route.
              // Abort this step and admit a separate GET navigation instead; subresources never escape the mediator.
              if (!primary || method === "POST" && ![301, 302, 303].includes(result.access.httpStatus ?? 0)) {
                const access = sourceAccess("error", !primary ? "browser_resource_redirect: Перенаправление ресурса нельзя безопасно продолжить через текущий браузерный посредник." :
                  "browser_redirect_method: Перенаправление с сохранением POST нельзя безопасно заменить отдельной GET-навигацией.", { httpStatus: result.access.httpStatus });
                if (primary) primaryAttemptAccess = access; else resourceAccess ??= access;
                await route.abort("blockedbyclient").catch(() => {});
                return;
              }
              mainRedirects += 1;
              if (mainRedirects > 3) throw new SourceHttpError("redirect_limit", "Source exceeded browser navigation redirect limit");
              for (const header of result.redirect?.setCookieHeaders ?? []) {
                const cookie = parseCookie(header);
                if (!cookie) continue;
                const domain = cookie.domain?.toLowerCase().replace(/^\./, "");
                if (domain && domain !== admittedUrl.hostname && !admittedUrl.hostname.endsWith(`.${domain}`)) continue;
                // Only the fixed advertising first-party roots may widen a host-only redirect cookie.
                if (domain && domain !== admittedUrl.hostname && ![...pageHosts, "google.com"].includes(domain)) {
                  throw new SourceHttpError("browser_redirect_cookie", "Redirect cookie requires an unadmitted parent-domain scope");
                }
                if (cookie.unparsed?.some((attribute) => /^partitioned(?:=|$)/i.test(attribute))) {
                  throw new SourceHttpError("browser_redirect_cookie", "Partitioned redirect cookies require browser response handling not provided by this transport");
                }
                const path = cookie.path?.startsWith("/") ? cookie.path : admittedUrl.pathname.slice(0, admittedUrl.pathname.lastIndexOf("/")) || "/";
                if (cookie.name.startsWith("__Secure-") && !cookie.secure ||
                  cookie.name.startsWith("__Host-") && (!cookie.secure || cookie.domain !== undefined || path !== "/") ||
                  cookie.sameSite === "None" && !cookie.secure) continue;
                const expires = cookie.maxAge !== undefined ? cookie.maxAge <= 0 ? 0 : Date.now() / 1_000 + cookie.maxAge :
                  cookie.expires === undefined ? undefined : cookie.expires instanceof Date ? cookie.expires.getTime() / 1_000 : cookie.expires / 1_000;
                await context.addCookies([{ name: cookie.name, value: cookie.value, domain: domain ? `.${domain}` : admittedUrl.hostname, path,
                  secure: cookie.secure ?? false, httpOnly: cookie.httpOnly ?? false, ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
                  ...(expires !== undefined && Number.isFinite(expires) ? { expires } : {}) }]);
              }
              pendingNavigations.push(validatePublicUrl(redirectUrl, hosts).toString());
              await route.abort("aborted").catch(() => {});
              return;
            }
            if (!result.document || result.access.status !== "available" && !advertisement) {
              await route.abort("failed").catch(() => {});
              return;
            }
            bytes += result.document.body.length;
            if (bytes > 32 * 1024 * 1024) {
              resourceLimit = true;
              await route.abort("blockedbyclient").catch(() => {});
              return;
            }
            const responseHeaders = { ...result.document.headers };
            for (const key of ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]) delete responseHeaders[key];
            if (sourceSession && result.document.setCookieHeaders?.length) responseHeaders["set-cookie"] = result.document.setCookieHeaders.join("\n");
            const bootstrapUrl = metaLibrary && primary && method === "GET" && result.document.status === 403 ?
              metaAnonymousBootstrapUrl(result.document.body, admittedUrl) : undefined;
            const allowBootstrap = bootstrapUrl !== undefined && metaBootstrapUrl === undefined;
            if (allowBootstrap) metaBootstrapUrl = bootstrapUrl;
            // Let only the complete known Meta program run once in its fresh native context; never solve it ourselves.
            if (result.access.status !== "available" && !allowBootstrap) responseHeaders["content-security-policy"] = "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox";
            await route.fulfill({ status: result.document.status, headers: responseHeaders, body: Buffer.from(result.document.body) });
          } catch (error) {
            // Unapproved third-party resources (including analytics) stay blocked. Only parsed cards with a verified country can be accepted by the adapter.
            if (error instanceof SourceHttpError && error.code === "unexpected_host" && ["document", "script", "xhr", "fetch", "image"].includes(type)) blockedHosts.add(new URL(request.url()).hostname);
            if (["document", "script", "xhr", "fetch"].includes(type)) {
              const access = sourceAccess("error", `browser_transport: Ресурс публичной страницы ${new URL(request.url()).hostname} недоступен в разрешенных пределах: ${error instanceof Error ? error.message : "ошибка запроса"}`);
              if (primary) primaryAttemptAccess = access; else if (!(error instanceof SourceHttpError && error.code === "unexpected_host")) resourceAccess ??= access;
            }
            await route.abort("blockedbyclient").catch(() => {});
          }
        };
        await context.route("**/*", (route) => {
          const pending = handleRoute(route);
          activeRoutes.add(pending);
          const release = () => { activeRoutes.delete(pending); };
          void pending.then(release, release);
          return pending;
        });
        await context.routeWebSocket("**/*", (socket) => socket.close());
        const page = await context.newPage();
        page.setDefaultTimeout(Math.min(15_000, input.timeoutMs));
        page.on("response", (response) => {
          const request = response.request();
          if (!request.isNavigationRequest() || request.frame() !== page.mainFrame() || [301, 302, 303, 307, 308].includes(response.status())) return;
          const access = navigationAccess.get(request);
          if (access) latestPrimaryResponse = { url: response.url(), access };
        });
        page.on("framenavigated", (frame) => {
          if (frame === page.mainFrame() && latestPrimaryResponse?.url === frame.url()) primaryAccess = latestPrimaryResponse.access;
        });
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => { if (pageErrors.length < 5) pageErrors.push(error.message.slice(0, 1_000)); });
        const navigate = async (url?: string) => {
          let next = url;
          for (;;) {
            signal.throwIfAborted();
            if (next) {
              try { await page.goto(next, { waitUntil: "domcontentloaded", timeout: Math.min(45_000, input.timeoutMs) }); }
              catch (error) { if (!pendingNavigations.length) throw error; }
            }
            next = pendingNavigations.shift();
            if (next) continue;
            await page.locator("body").waitFor({ state: !googleSearch && (primaryAccess ?? primaryAttemptAccess)?.status === "available" ? "visible" : "attached" });
            // Only ordinary source execution runs; no consent, challenge or login controls are activated.
            await page.waitForLoadState("networkidle", { timeout: Math.min(8_000, input.timeoutMs) }).catch((error: unknown) => {
              if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
            });
            await page.waitForTimeout(500);
            next = pendingNavigations.shift();
            if (!next) return;
          }
        };
        await navigate(target.toString());
        if (facebookWall) {
          const wall = await captureFacebookWall(page, wallLimits);
          const html = await page.content();
          if (Buffer.byteLength(html) > Math.min(8 * 1024 * 1024, input.maxBytes)) throw new Error("Browser HTML exceeds capture byte limit");
          const blocked = [...blockedHosts].sort();
          const policyFailure = resourceAccess || resourceLimit || blocked.length > 0;
          if (policyFailure && !wall.posts.length) wall.stopReason = "network_policy";
          const diagnostic = [
            blocked.length ? `Не разрешены узлы: ${blocked.join(", ")}.` : "",
            resourceLimit ? "Достигнут прежний лимит ресурсов браузера." : "",
            resourceAccess ? `Ресурс: ${resourceAccess.status}; ${resourceAccess.message}` : "",
          ].filter(Boolean).join(" ");
          const access = (primaryAccess ?? primaryAttemptAccess)?.status !== "available" ? primaryAccess ?? primaryAttemptAccess ?? sourceAccess("error", "Статус страницы не подтвержден.") :
            wall.stopReason === "network_policy" ? sourceAccess("needs_configuration", diagnostic) :
            wall.stopReason === "login" ? sourceAccess("needs_authentication", "Источник показал вход: нужна отдельная FB-сессия; личные и Instagram cookies не подключались.") :
            wall.stopReason === "challenge" || wall.stopReason === "consent" ? sourceAccess("needs_user_action", `Источник требует действие: ${wall.stopReason}; обход не выполняется.`) :
            sourceAccess("available", "Сохранены только наблюдавшиеся публичные DOM-публикации, не вся история. Media URLs не подтверждают рекламный баннер.", diagnostic ? { action: diagnostic } : {});
          return { finalUrl: page.url(), html, capturedAt: new Date().toISOString(), verifiedFilters: {}, records: [], facebookWall: wall, access };
        }
        const searchGate = advertisement ? await page.evaluate(extractAdvertisingPage, false) : undefined;
        if (input.advertiserQuery !== undefined && (primaryAccess ?? primaryAttemptAccess)?.status === "available" &&
          !searchGate?.challenge && !searchGate?.authentication && !searchGate?.consent) {
          const query = input.advertiserQuery.trim();
          const searchInput = page.getByRole("textbox", { name: /имени рекламодателя|advertiser (?:name|or website)|жарнама беруші/i });
          await searchInput.fill(query);
          // Read and activate the public controls. No unpublished RPC response or numeric field schema is consumed.
          await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>("[role='option'], [role='listbox'] a[href], a[href*='/advertiser/']")]
            .some((element) => element.getClientRects().length > 0 && !!element.innerText.trim()) ||
            /(?:^|\n)\s*(?:No (?:advertisers|results) (?:found|match[^\n]*)|Ничего не найдено|Рекламодатели не найдены)\s*[.!]?\s*(?:\n|$)/i.test(document.body.innerText),
          undefined, { timeout: Math.min(15_000, input.timeoutMs) });
          if (await searchInput.inputValue() !== query) throw new Error("Интерфейс изменил поисковую фразу рекламодателя.");
          const suggestions = page.locator("[role='option']:visible, [role='listbox'] a[href]:visible, a[href*='/advertiser/']:visible");
          const candidateCount = Math.min(10, await suggestions.count());
          advertiserSearchEvidence = await suggestions.evaluateAll((elements) => elements.slice(0, 10).map((element, index) => ({
            sourceUrl: location.href, locator: `html:advertiser-suggestion:${index + 1}`, quote: (element as HTMLElement).innerText.trim().slice(0, 500),
          })));
          if (candidateCount) {
            await suggestions.first().click();
            await page.waitForURL((url) => url.origin === target.origin && /^\/advertiser\/AR\d{1,30}\/?$/.test(url.pathname),
              { timeout: Math.min(15_000, input.timeoutMs) });
            await navigate();
            const selectedAdvertiserId = new URL(page.url()).pathname.match(/^\/advertiser\/(AR\d{1,30})\/?$/)?.[1];
            if (!selectedAdvertiserId) throw new Error("Публичный поиск не раскрыл ID выбранного рекламодателя.");
            advertiserSearch = { query, candidateCount, selectedAdvertiserId };
          } else {
            const emptySearch = await page.evaluate(extractAdvertisingPage, false);
            if (!emptySearch.emptyResultsVerified) throw new Error("Пустая выдача рекламодателей не подтверждена интерфейсом.");
            advertiserSearch = { query, candidateCount: 0 };
          }
        }
        if (advertisement && (primaryAccess ?? primaryAttemptAccess)?.status === "available" &&
          !searchGate?.challenge && !searchGate?.authentication && !searchGate?.consent) {
          await page.waitForFunction(() => {
            if (document.querySelector("creative-preview")?.textContent?.trim()) return true;
            if ([...document.querySelectorAll<HTMLElement>("creative-details creative .creative-container:not(.hidden-in-dom)")].some((element) => element.getClientRects().length > 0)) return true;
            if ([...document.querySelectorAll<HTMLAnchorElement>("a[href]")].some((link) =>
              link.hostname === "adstransparency.google.com" && /^\/advertiser\/[^/]+\/creative\//.test(link.pathname) ||
              /^(?:www\.)?facebook\.com$/.test(link.hostname) && link.pathname === "/ads/library/" && new URL(link.href).searchParams.has("id"))) return true;
            const text = document.body.innerText;
            return /Library ID|ID в Библиотеке|ID Библиотеки|Идентификатор библиотеки|Started running|Начало показа|Показ начат|First shown|Last shown|Первый показ|Последний показ|captcha|verify.{0,20}human/i.test(text) ||
              /(?:^|\n)\s*(?:No (?:ads|advertisers|results) (?:found|match[^\n]*)|No ads to show|Ничего не найдено|(?:Объявления|Рекламодатели) не найдены|По вашему запросу (?:ничего|объявлений) не найдено)\s*[.!]?\s*(?:\n|$)/i.test(text);
          }, undefined, { timeout: Math.min(25_000, input.timeoutMs) }).catch((error: unknown) => {
            if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
          });
        }
        if (pendingNavigations.length) await navigate();
        signal.throwIfAborted();
        const captured = await page.evaluate(extractAdvertisingPage, advertisement);
        const frameSnapshots: { url: string; html: string; text: string; destinationUrls: string[] }[] = [];
        let visualSnapshot: { mediaType: string; base64: string; ocrText: string; languages: string } | undefined;
        let extractionAction: string | undefined;
        if (googleDetail && captured.records.length && !captured.challenge && !captured.authentication && !captured.consent &&
          (hosts.includes("displayads-formats.googleusercontent.com") || hosts.includes("tpc.googlesyndication.com"))) {
          await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>("creative .creative-container:not(.hidden-in-dom)")].some((element) => element.getClientRects().length > 0),
            undefined, { timeout: Math.min(8_000, input.timeoutMs) }).catch((error: unknown) => {
            if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
          });
          const previewPayloads = await page.locator("creative-details iframe[name]").evaluateAll((elements) => elements
            .filter((element): element is HTMLIFrameElement => element instanceof HTMLIFrameElement).slice(0, 4).map((element) => ({
              url: element.src, payload: element.getAttribute("name") ?? "",
            })));
          for (const preview of previewPayloads) {
            try {
              validatePublicUrl(preview.url, hosts);
              if (!/^\d+-\d+-\d+;\d+;<!doctype html>/i.test(preview.payload)) continue;
              const content = parseGoogleCreativePayload(preview.payload);
              for (const record of captured.records) {
                record.destinationUrls = [...new Set([...record.destinationUrls, ...content.destinationUrls])];
                if (content.text) {
                  if (!record.creativeText?.includes(content.text)) record.creativeText = [record.creativeText, content.text].filter(Boolean).join("\n\n");
                  if (record.creativeText && record.creativeText.length > 200_000) throw new Error("Creative payload text exceeds extraction character limit");
                  record.provenance = { ...record.provenance, locator: record.provenance.locator.includes("/preview-payload") ? record.provenance.locator : `${record.provenance.locator}/preview-payload`, quote: record.text };
                }
              }
            } catch (error) {
              extractionAction = `Поля публичного preview не извлечены: ${error instanceof Error ? error.message : "ошибка разбора"}.`;
            }
          }
          for (const frame of page.frames()) {
            if (frame === page.mainFrame() || frame.parentFrame() !== page.mainFrame() || frameSnapshots.length >= 4) continue;
            const frameElement = await frame.frameElement();
            const creativeFrame = await frameElement.evaluate((element) => element instanceof Element && Boolean(element.closest("creative-details creative")) && element.getClientRects().length > 0);
            if (!creativeFrame) continue;
            if (frame.url() !== "about:blank") {
              try { validatePublicUrl(frame.url(), hosts); } catch { continue; }
            }
            const content = await frame.evaluate(() => {
              const text = document.body?.innerText.trim() ?? "";
              const altText = [...document.querySelectorAll<HTMLImageElement>("img[alt]")].map((image) => image.alt.trim()).filter(Boolean);
              return { text: [text, ...altText.filter((alt) => !text.includes(alt))].filter(Boolean).join("\n"),
                links: [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].map((link) => link.href) };
            });
            const frameHtml = await frame.content();
            if (Buffer.byteLength(frameHtml) > 2 * 1024 * 1024) throw new Error("Creative frame exceeds snapshot byte limit");
            const destinationUrls: string[] = [];
            for (const link of content.links) {
              try {
                const wrapper = new URL(link);
                const destination = validatePublicUrl(wrapper.searchParams.get("adurl") ?? wrapper.toString());
                if (!/(?:^|\.)(?:google\.com|googleusercontent\.com|googleadservices\.com|doubleclick\.net|youtube\.com)$/.test(destination.hostname)) destinationUrls.push(destination.toString());
              } catch { /* Only actual public creative links are retained; no domain-to-destination inference. */ }
            }
            frameSnapshots.push({ url: frame.url(), html: frameHtml, text: content.text, destinationUrls });
          }
          const creativeText = frameSnapshots.map((frame) => frame.text).filter(Boolean).join("\n\n");
          for (const record of captured.records) {
            record.destinationUrls = [...new Set([...record.destinationUrls, ...frameSnapshots.flatMap((frame) => frame.destinationUrls)])];
            if (creativeText) {
              if (!record.creativeText?.includes(creativeText)) record.creativeText = [record.creativeText, creativeText].filter(Boolean).join("\n\n");
              if (record.creativeText && record.creativeText.length > 200_000) throw new Error("Creative text exceeds extraction character limit");
              record.provenance = { ...record.provenance, locator: `${record.provenance.locator}/frame-dom`, quote: record.text };
            }
          }
          if (options.ocr) {
            try {
              const creative = page.locator("creative-details creative .creative-container:not(.hidden-in-dom):visible").first();
              const png = await creative.screenshot({ type: "png", animations: "disabled", timeout: 8_000 });
              if (png.length > 2 * 1024 * 1024) throw new Error("Creative PNG exceeds 2 MiB");
              const languages = options.ocrLanguages ?? "rus+kaz+eng";
              const pendingOcr = recognizeAdvertisementImage(png, { languages, executablePath: options.ocrExecutablePath, signal });
              visualSnapshot = { mediaType: "image/png", base64: png.toString("base64"), ocrText: "", languages };
              const ocrText = await pendingOcr;
              visualSnapshot.ocrText = ocrText;
              if (ocrText) {
                for (const record of captured.records) {
                  if (!record.creativeText?.includes(ocrText)) record.creativeText = [record.creativeText, ocrText].filter(Boolean).join("\n\n");
                  if (record.creativeText && record.creativeText.length > 200_000) throw new Error("Creative OCR exceeds extraction character limit");
                  record.provenance = { ...record.provenance, locator: `${record.provenance.locator}/ocr:tesseract`, quote: record.text };
                }
              }
            } catch (error) {
              extractionAction = `OCR видимого креатива не выполнен: ${error instanceof Error ? error.message : "ошибка OCR"}. Требуются Tesseract и выбранные traineddata; личная сессия и модель не используются.`;
            }
          }
        }
        for (const record of captured.records) {
          if (record.creativeText && !record.text.includes(record.creativeText)) record.text += `\n\n${record.creativeText}`;
          if (record.text.length > 200_000) throw new Error("Creative and card text exceed extraction character limit");
          record.provenance.quote = record.text;
        }
        signal.throwIfAborted();
        const html = `${await page.content()}${advertiserSearch ? `\n<script type="application/json" data-saq-advertiser-search>${JSON.stringify({ ...advertiserSearch, evidence: advertiserSearchEvidence }).replace(/</g, "\\u003c")}</script>` : ""}${frameSnapshots.length || visualSnapshot ? `\n<script type="application/json" data-saq-captured-frames>${JSON.stringify({ frames: frameSnapshots, visual: visualSnapshot ?? null }).replace(/</g, "\\u003c")}</script>` : ""}`;
        if (Buffer.byteLength(html) > Math.min(8 * 1024 * 1024, input.maxBytes)) throw new Error("Browser HTML exceeds capture byte limit");
        const verifiedCards = advertisement && captured.countryVerified && captured.records.length > 0;
        // A later search navigation may fail after an earlier bootstrap committed HTTP 200.
        // Do not retry that failure or treat Chromium's internal error document as search results.
        const currentPrimaryAccess = googleSearch ? primaryAttemptAccess ?? primaryAccess : primaryAccess ?? primaryAttemptAccess;
        const invalidSearchPage = googleSearch && !/^https:\/\/(?:www\.)?google\.com\/search(?:\?|$)/.test(page.url());
        const gateStatus = { httpStatus: currentPrimaryAccess?.httpStatus, ...(currentPrimaryAccess?.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: currentPrimaryAccess.retryAfterSeconds }) };
        const access = captured.challenge ? sourceAccess("needs_user_action", "Источник запросил CAPTCHA или проверку человека; обход не выполняется.", gateStatus) :
          captured.authentication ? sourceAccess("needs_authentication", "Источник запросил вход; личная сессия не подключается.", gateStatus) :
          captured.consent ? sourceAccess("needs_user_action", "Источник запросил действие с условиями cookie; автоматическое согласие не выполняется.", gateStatus) :
          currentPrimaryAccess?.status !== "available" ? currentPrimaryAccess ?? sourceAccess("error", "Статус основной страницы не подтвержден.") :
          invalidSearchPage ? sourceAccess("error", "google_navigation: Google не вернул разрешённую HTTPS-страницу поиска; внутренняя страница браузера не является выдачей.") :
          resourceAccess && !verifiedCards ? resourceAccess : resourceLimit && !verifiedCards ? sourceAccess("needs_user_action", "Достигнут лимит браузерных ресурсов; выдача не считается полной.") :
          advertisement && !captured.records.length && !captured.emptyResultsVerified && pageErrors.length ?
            sourceAccess("error", `Публичный рекламный интерфейс не выполнил код: ${pageErrors.join("; ")}`) :
          !captured.readableText && blockedHosts.size ? sourceAccess("needs_configuration", `Материал не прочитан; страница запросила неразрешенные script/API-узлы: ${[...blockedHosts].sort().join(", ")}. Их доступ не расширяется автоматически.`) :
          sourceAccess("available", "Публичная страница прочитана ограниченным браузером. Личная сессия и защищенная история не подключены.", { httpStatus: currentPrimaryAccess.httpStatus,
            ...((resourceAccess || resourceLimit || blockedHosts.size || extractionAction) ? { action: [
              resourceAccess ? `Часть ресурсов недоступна (${resourceAccess.status}${resourceAccess.httpStatus ? `, HTTP ${resourceAccess.httpStatus}` : ""}): ${resourceAccess.message} Сохранены только фактически прочитанные карточки.` : "",
              resourceLimit ? "Достигнут лимит браузерных ресурсов; сохраненные карточки не являются полной выдачей." : "", extractionAction,
              blockedHosts.size ? `Не загружены неразрешенные узлы: ${[...blockedHosts].sort().join(", ")}. Разрешения не расширяются автоматически.` : "",
            ].filter(Boolean).join(" ") } : {}) });
        const verifiedFilters: Record<string, string> = captured.countryVerified ? { country: "KZ" } : {};
        return { finalUrl: page.url(), html, capturedAt: new Date().toISOString(), verifiedFilters, records: captured.records,
          ...(advertiserSearch ? { advertiserSearch } : {}), emptyResultsVerified: captured.emptyResultsVerified, access };
      } catch (error) {
        const failedAccess = primaryAttemptAccess?.status !== "available" ? primaryAttemptAccess : primaryAccess?.status !== "available" ? primaryAccess : undefined;
        return { finalUrl: target.toString(), html: "", capturedAt: new Date().toISOString(), verifiedFilters: {}, records: [],
          access: failedAccess ??
            sourceAccess(/executable.*exist|browser.*install|ENOENT/i.test(String(error)) ? "needs_configuration" : signal.aborted ? "unavailable" : "error",
              `Браузерный доступ не выполнен: ${error instanceof Error ? error.message : "неизвестная ошибка"}`,
              { action: "Проверить отдельный Chromium и доступ источника. Личные профили не подключаются; для закрытых материалов использовать разрешенный импорт." }) };
      } finally {
        if (closeOnAbort) signal.removeEventListener("abort", closeOnAbort);
        lifetime.abort();
        try { await Promise.allSettled(activeRoutes); }
        finally { await browser?.close(); }
      }
    },
  };
}
