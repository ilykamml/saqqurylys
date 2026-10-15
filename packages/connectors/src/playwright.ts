import { execFile } from "node:child_process";
import { chromium } from "playwright";
import { load } from "cheerio";
import { SafeHttpClient, SourceHttpError, validatePublicUrl } from "./http.js";
import { sourceAccess } from "./common.js";
import type { BrowserBridge, SourceAccess } from "./types.js";

export interface PlaywrightBridgeOptions {
  executablePath?: string;
  minIntervalMs?: number;
  /** Exact approved CDN hostnames, not wildcard suffixes. No personal browser profile is loaded. */
  resourceHosts?: string[];
  /** Exact approved page hosts for developer/official HTML rendering. No wildcard or personal session. */
  pageHosts?: string[];
  /** Deterministic OCR of the visible creative only; never a video/audio transcript. Requires local traineddata. */
  ocr?: boolean;
  ocrExecutablePath?: string;
  ocrLanguages?: string;
}

const JAVASCRIPT_ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "0": "\0" };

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

/** All browser requests are fulfilled by the bounded, DNS-pinned HTTP client; the browser has no direct source transport. */
export function createPlaywrightBrowserBridge(options: PlaywrightBridgeOptions = {}): BrowserBridge {
  const http = new SafeHttpClient();
  return {
    securityPolicy: "public-network-only",
    async capture(input) {
      const advertisement = input.purpose === "advertisement";
      const pageHosts = advertisement ? ["www.facebook.com", "facebook.com", "adstransparency.google.com"] : options.pageHosts;
      if (!pageHosts?.length) return { finalUrl: input.url, html: "", capturedAt: new Date().toISOString(), verifiedFilters: {},
        access: sourceAccess("needs_configuration", "Для браузерной страницы нужны явно разрешенные pageHosts.") };
      const target = validatePublicUrl(input.url, pageHosts);
      const googleDetail = advertisement && target.hostname === "adstransparency.google.com" && /\/creative\/[^/]+\/?$/.test(target.pathname);
      const hosts = [...new Set([target.hostname, ...pageHosts, ...(advertisement ? [
        "static.xx.fbcdn.net", "scontent.xx.fbcdn.net", "www.gstatic.com", "fonts.gstatic.com", "fonts.googleapis.com", "www.google.com",
      ] : []), ...(options.resourceHosts ?? [])])];
      for (const host of hosts) validatePublicUrl(`https://${host}`);
      const timeout = AbortSignal.timeout(Math.min(60_000, input.timeoutMs));
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      let browser;
      let primaryAccess: SourceAccess | undefined;
      let resourceAccess: SourceAccess | undefined;
      let closeOnAbort: (() => void) | undefined;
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
        await context.route("**/*", async (route) => {
          const request = route.request();
          const type = request.resourceType();
          const method = request.method();
          if (signal.aborted || !["document", "script", "stylesheet", "xhr", "fetch"].includes(type) && !(googleDetail && type === "image") || !["GET", "POST"].includes(method)) {
            await route.abort("blockedbyclient").catch(() => {});
            return;
          }
          try {
            validatePublicUrl(request.url(), hosts);
            requests += 1;
            if (requests > 64 || bytes >= 32 * 1024 * 1024) {
              resourceLimit = true;
              await route.abort("blockedbyclient").catch(() => {});
              return;
            }
            const browserHeaders = request.headers();
            const headers: Record<string, string> = {};
            for (const key of ["accept", "accept-language", "content-type", "origin", "referer", "x-fb-friendly-name", "x-asbd-id", "x-fb-lsd", "x-requested-with"]) {
              if (browserHeaders[key]) headers[key] = browserHeaders[key]!;
            }
            const result = await http.request(request.url(), { method: method as "GET" | "POST", body: request.postDataBuffer() ?? undefined, headers,
              allowedHosts: hosts, limits: { maxBytes: type === "document" ? input.maxBytes : type === "script" ? 8 * 1024 * 1024 : 4 * 1024 * 1024, timeoutMs: Math.min(20_000, input.timeoutMs), minIntervalMs: Math.max(250, options.minIntervalMs ?? 250) }, signal });
            const primary = request.isNavigationRequest() && request.frame().parentFrame() === null;
            if (primary) primaryAccess = result.access;
            if (!result.document || result.access.status !== "available") {
              if (["document", "script", "xhr", "fetch"].includes(type)) resourceAccess ??= { ...result.access,
                message: `Ресурс ${new URL(request.url()).origin}${new URL(request.url()).pathname.slice(0, 300)}: ${result.access.message}` };
              await route.abort("failed").catch(() => {});
              return;
            }
            bytes += result.document.body.length;
            if (result.document.url !== request.url()) {
              await route.fulfill({ status: 302, headers: { location: result.document.url }, body: "" });
              return;
            }
            const responseHeaders = { ...result.document.headers };
            for (const key of ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]) delete responseHeaders[key];
            await route.fulfill({ status: result.document.status, headers: responseHeaders, body: Buffer.from(result.document.body) });
          } catch (error) {
            // Unapproved third-party resources (including analytics) stay blocked. Only parsed cards with a verified country can be accepted by the adapter.
            if (error instanceof SourceHttpError && error.code === "unexpected_host" && ["document", "script", "xhr", "fetch", "image"].includes(type)) blockedHosts.add(new URL(request.url()).hostname);
            if (!(error instanceof SourceHttpError && error.code === "unexpected_host") && ["document", "script", "xhr", "fetch"].includes(type)) {
              resourceAccess ??= sourceAccess("needs_user_action", `Ресурс публичной страницы ${new URL(request.url()).hostname} недоступен в разрешенных пределах: ${error instanceof Error ? error.message : "ошибка запроса"}`);
            }
            await route.abort("blockedbyclient").catch(() => {});
          }
        });
        await context.routeWebSocket("**/*", (socket) => socket.close());
        const page = await context.newPage();
        page.setDefaultTimeout(Math.min(15_000, input.timeoutMs));
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => { if (pageErrors.length < 5) pageErrors.push(error.message.slice(0, 1_000)); });
        await page.goto(target.toString(), { waitUntil: "domcontentloaded", timeout: Math.min(45_000, input.timeoutMs) });
        await page.locator("body").waitFor();
        // Wait only for the public page to settle. No consent, challenge, login, or search button is clicked.
        await page.waitForLoadState("networkidle", { timeout: Math.min(8_000, input.timeoutMs) }).catch((error: unknown) => {
          if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        });
        await page.waitForTimeout(500);
        if (advertisement) {
          await page.waitForFunction(() => {
            if (document.querySelector("creative-preview")?.textContent?.trim()) return true;
            if ([...document.querySelectorAll<HTMLAnchorElement>("a[href]")].some((link) =>
              link.hostname === "adstransparency.google.com" && /^\/advertiser\/[^/]+\/creative\//.test(link.pathname) ||
              /^(?:www\.)?facebook\.com$/.test(link.hostname) && link.pathname === "/ads/library/" && new URL(link.href).searchParams.has("id"))) return true;
            return /No ads (?:found|to show)|Объявления не найдены|По вашему запросу ничего не найдено|First shown|Last shown|Первый показ|Последний показ|captcha|verify.{0,20}human/i.test(document.body.innerText);
          }, undefined, { timeout: Math.min(25_000, input.timeoutMs) }).catch((error: unknown) => {
            if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
          });
        }
        signal.throwIfAborted();
        const captured = await page.evaluate((isAdvertisement) => {
          const text = document.body.innerText;
          const countryLabel = /^(?:(?:Страна(?:\/регион)?|Country(?:\/region)?|Где показано|Shown in|Местоположение|Location|Регион|Region|Ел)\s*[:：]?\s*)?(?:Казахстан|Kazakhstan|Қазақстан)\s*[▼⌄▾]?$/i;
          const countryVerified = [...document.querySelectorAll<HTMLElement>("button, [role='button'], [role='combobox'], select, material-button, mat-select, region-filter, location-filter")]
            .filter((element) => element.getClientRects().length > 0 && !element.closest("[role='listbox'], [role='menu'], [role='option']"))
            .some((element) => {
              const values = element instanceof HTMLSelectElement ? [...element.selectedOptions].map((option) => option.textContent ?? "") :
                [element.innerText, element.getAttribute("aria-label") ?? "", ...[...element.querySelectorAll(".button-text")].map((child) => child.textContent ?? "")];
              return values.some((value) => countryLabel.test(value.replace(/\s+/g, " ").trim()));
            });
          const records: { id: string; url: string; text: string; advertiserId: string; advertiserName?: string; destinationUrls: string[];
            firstShownAt?: string; lastShownAt?: string; provenance: { sourceUrl: string; locator: string; quote: string } }[] = [];
          const challenge = /captcha|провер[а-я]*.{0,20}человек|verify.{0,20}human/i.test(text);
          const authentication = /\/(?:login|checkpoint)(?:\/|$)/.test(location.pathname) || /(?:Log in|Sign in) to continue|Войдите, чтобы продолжить/i.test(text);
          const consent = [...document.querySelectorAll("[role='dialog']")].some((element) => /cookies|файлы cookie|файлов cookie/i.test(element.textContent ?? ""));
          const links = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")];
          const candidates: { url: URL; anchor: HTMLAnchorElement | null }[] = [];
          if (isAdvertisement && !challenge && !authentication && !consent) {
            for (const anchor of links) {
              try { candidates.push({ url: new URL(anchor.href), anchor }); } catch { /* Non-URL href. */ }
            }
            // Creative detail pages need not contain a link to themselves.
            candidates.push({ url: new URL(location.href), anchor: null });
          }
          const seen = new Set<string>();
          for (const { url, anchor } of candidates) {
            const google = url.hostname === "adstransparency.google.com" ? url.pathname.match(/^\/advertiser\/([^/]+)\/creative\/([^/]+)\/?$/) : null;
            const metaId = /^(?:www\.)?facebook\.com$/.test(url.hostname) && url.pathname === "/ads/library/" ? url.searchParams.get("id") : null;
            if (!google && !metaId) continue;
            const id = google?.[2] ?? metaId!;
            if (seen.has(id)) continue;
            let card: HTMLElement;
            if (anchor) {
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
            const ignoredText = new Set([...card.querySelectorAll<HTMLElement>("material-icon, svg, footer, nav, [role='navigation']")]
              .flatMap((element) => (element.innerText ?? "").split("\n").map((line) => line.trim()).filter(Boolean)));
            const cardText = card.innerText.split("\n").filter((line) => !ignoredText.has(line.trim())).join("\n").trim();
            if (!cardText) continue;
            seen.add(id);
            const cardLinks = [...card.querySelectorAll<HTMLAnchorElement>("a[href]")].filter((link) => !link.closest("footer, nav, [role='navigation']"));
            const advertiser = cardLinks.find((link) => google ? link.hostname === "adstransparency.google.com" && link.pathname.replace(/\/$/, "") === `/advertiser/${google[1]}` :
              /^(?:www\.)?facebook\.com$/.test(link.hostname) && !/^\/(?:ads|login|l\.php|share|sharer|help|privacy|policies)(?:\/|\.|$)/.test(link.pathname));
            const advertiserUrl = advertiser ? new URL(advertiser.href) : undefined;
            const advertiserName = advertiser?.innerText.trim() || (google ? card.querySelector(".advertiser-name, .advertiser-title")?.textContent?.trim() : undefined);
            // A vanity slug is not evidence of a Facebook Page ID.
            const metaPageId = advertiserUrl?.searchParams.get("id") ?? advertiserUrl?.pathname.match(/\/pages\/[^/]+\/(\d+)\/?$/)?.[1] ??
              cardLinks.map((link) => new URL(link.href).searchParams.get("view_all_page_id")).find((value) => value && /^\d+$/.test(value)) ?? "";
            const advertiserId = google?.[1] ?? (/^\d+$/.test(metaPageId) ? metaPageId : "");
            const destinations = cardLinks.flatMap((link) => {
              let destination = link.href;
              if (/^(?:www\.|l\.)?facebook\.com$/.test(link.hostname) && link.pathname === "/l.php") destination = new URL(link.href).searchParams.get("u") ?? "";
              try {
                const target = new URL(destination);
                return /^https?:$/.test(target.protocol) && !/^(?:(?:www|l)\.)?facebook\.com$/.test(target.hostname) &&
                  !/^(?:adstransparency|support|accounts)\.google\.com$/.test(target.hostname) ? [target.toString()] : [];
              } catch { return []; }
            });
            const firstShownAt = cardText.match(/(?:Started running on|First shown|Начало показа рекламы|Начало показа|Первый показ)\s*:?\s*([^\n]{4,80})/i)?.[1]?.trim();
            const lastShownAt = cardText.match(/(?:Last shown|Последний показ)\s*:?\s*([^\n]{4,80})/i)?.[1]?.trim();
            records.push({ id, url: url.toString(), text: cardText, advertiserId, ...(advertiserName ? { advertiserName } : {}),
              destinationUrls: [...new Set(destinations)], ...(firstShownAt ? { firstShownAt } : {}), ...(lastShownAt ? { lastShownAt } : {}),
              provenance: { sourceUrl: location.href, locator: anchor ? `html:a[href='${anchor.getAttribute("href")}']` : "html:creative-detail", quote: cardText } });
            if (records.length >= 100) break;
          }
          return { countryVerified, records, readableText: text.trim(),
            emptyResultsVerified: /(?:^|\n)\s*(?:No (?:ads|results) (?:found|match[^\n]*)|No ads to show|Ничего не найдено|Объявления не найдены|По вашему запросу (?:ничего|объявлений) не найдено)\s*[.!]?\s*(?:\n|$)/i.test(text),
            challenge, authentication, consent };
        }, advertisement);
        const frameSnapshots: { url: string; html: string; text: string; destinationUrls: string[] }[] = [];
        let visualSnapshot: { mediaType: string; base64: string; ocrText: string; languages: string } | undefined;
        let extractionAction: string | undefined;
        if (googleDetail && captured.records.length && !captured.challenge && !captured.authentication && !captured.consent &&
          hosts.includes("displayads-formats.googleusercontent.com")) {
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
                  const previousLines = new Set(record.text.split("\n"));
                  const additional = content.text.split("\n").filter((line) => !previousLines.has(line)).join("\n");
                  if (additional) record.text += `\n\n${additional}`;
                  if (record.text.length > 200_000) throw new Error("Creative payload text exceeds extraction character limit");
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
              record.text += `\n\n${creativeText}`;
              if (record.text.length > 200_000) throw new Error("Creative text exceeds extraction character limit");
              record.provenance = { ...record.provenance, locator: `${record.provenance.locator}/frame-dom`, quote: record.text };
            }
          }
          if (options.ocr && frameSnapshots.length) {
            try {
              const creative = page.locator("creative-details creative .creative-container:not(.hidden-in-dom):visible").first();
              const png = await creative.screenshot({ type: "png", animations: "disabled", timeout: 8_000 });
              if (png.length > 2 * 1024 * 1024) throw new Error("Creative PNG exceeds 2 MiB");
              const languages = options.ocrLanguages ?? "rus+kaz+eng";
              if (!/^[a-z_]{3,20}(?:\+[a-z_]{3,20}){0,7}$/.test(languages)) throw new Error("Invalid OCR language selection");
              visualSnapshot = { mediaType: "image/png", base64: png.toString("base64"), ocrText: "", languages };
              const ocrText = await new Promise<string>((resolve, reject) => {
                const child = execFile(options.ocrExecutablePath ?? "tesseract", ["stdin", "stdout", "-l", languages, "--psm", "6"],
                  { encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024, signal }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
                child.stdin?.on("error", reject);
                child.stdin?.end(png);
              });
              visualSnapshot.ocrText = ocrText;
              if (ocrText) {
                for (const record of captured.records) {
                  if (!record.text.includes(ocrText)) record.text += `\n\n${ocrText}`;
                  if (record.text.length > 200_000) throw new Error("Creative OCR exceeds extraction character limit");
                  record.provenance = { ...record.provenance, locator: `${record.provenance.locator}/ocr:tesseract`, quote: record.text };
                }
              }
            } catch (error) {
              extractionAction = `OCR видимого креатива не выполнен: ${error instanceof Error ? error.message : "ошибка OCR"}. Требуются Tesseract и выбранные traineddata; личная сессия и модель не используются.`;
            }
          }
        }
        signal.throwIfAborted();
        const html = `${await page.content()}${frameSnapshots.length || visualSnapshot ? `\n<script type="application/json" data-saq-captured-frames>${JSON.stringify({ frames: frameSnapshots, visual: visualSnapshot ?? null }).replace(/</g, "\\u003c")}</script>` : ""}`;
        if (Buffer.byteLength(html) > Math.min(8 * 1024 * 1024, input.maxBytes)) throw new Error("Browser HTML exceeds capture byte limit");
        const access = captured.challenge ? sourceAccess("needs_user_action", "Источник запросил CAPTCHA или проверку человека; обход не выполняется.") :
          captured.authentication ? sourceAccess("needs_authentication", "Источник запросил вход; личная сессия не подключается.") :
          captured.consent ? sourceAccess("needs_user_action", "Источник запросил действие с условиями cookie; автоматическое согласие не выполняется.") :
          primaryAccess?.status !== "available" ? primaryAccess ?? sourceAccess("error", "Статус основной страницы не подтвержден.") :
          resourceAccess ?? (resourceLimit ? sourceAccess("needs_user_action", "Достигнут лимит браузерных ресурсов; выдача не считается полной.") :
          advertisement && !captured.records.length && !captured.emptyResultsVerified && pageErrors.length ?
            sourceAccess("error", `Публичный рекламный интерфейс не выполнил код: ${pageErrors.join("; ")}`) :
          !captured.readableText && blockedHosts.size ? sourceAccess("needs_configuration", `Материал не прочитан; страница запросила неразрешенные script/API-узлы: ${[...blockedHosts].sort().join(", ")}. Их доступ не расширяется автоматически.`) :
          sourceAccess("available", "Публичная страница прочитана ограниченным браузером. Сессия и защищенная история не подключены.", { httpStatus: primaryAccess.httpStatus,
            ...((blockedHosts.size || extractionAction) ? { action: [extractionAction, blockedHosts.size ? `Не загружены неразрешенные узлы: ${[...blockedHosts].sort().join(", ")}. Разрешения не расширяются автоматически.` : ""].filter(Boolean).join(" ") } : {}) }));
        const verifiedFilters: Record<string, string> = captured.countryVerified ? { country: "KZ" } : {};
        return { finalUrl: page.url(), html, capturedAt: new Date().toISOString(), verifiedFilters, records: captured.records, emptyResultsVerified: captured.emptyResultsVerified, access };
      } catch (error) {
        return { finalUrl: target.toString(), html: "", capturedAt: new Date().toISOString(), verifiedFilters: {}, records: [],
          access: primaryAccess && primaryAccess.status !== "available" ? primaryAccess :
            sourceAccess(/executable.*exist|browser.*install|ENOENT/i.test(String(error)) ? "needs_configuration" : signal.aborted ? "unavailable" : "error",
              `Браузерный доступ не выполнен: ${error instanceof Error ? error.message : "неизвестная ошибка"}`,
              { action: "Проверить отдельный Chromium и доступ источника. Личные профили не подключаются; для закрытых материалов использовать разрешенный импорт." }) };
      } finally {
        if (closeOnAbort) signal.removeEventListener("abort", closeOnAbort);
        await browser?.close();
      }
    },
  };
}
