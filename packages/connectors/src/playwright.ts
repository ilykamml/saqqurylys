import { chromium } from "playwright";
import { SafeHttpClient, SourceHttpError, validatePublicUrl } from "./http.js";
import { sourceAccess } from "./common.js";
import type { BrowserBridge, SourceAccess } from "./types.js";

export interface PlaywrightBridgeOptions {
  executablePath?: string;
  minIntervalMs?: number;
  /** Exact approved CDN hostnames, not wildcard suffixes. No personal browser profile is loaded. */
  resourceHosts?: string[];
}

/** All browser requests are fulfilled by the bounded, DNS-pinned HTTP client; the browser has no direct source transport. */
export function createPlaywrightBrowserBridge(options: PlaywrightBridgeOptions = {}): BrowserBridge {
  const http = new SafeHttpClient();
  return {
    securityPolicy: "public-network-only",
    async capture(input) {
      const target = validatePublicUrl(input.url, ["www.facebook.com", "facebook.com", "adstransparency.google.com"]);
      const hosts = [...new Set([target.hostname, ...(options.resourceHosts ?? [
        "www.facebook.com", "facebook.com", "static.xx.fbcdn.net", "scontent.xx.fbcdn.net",
        "adstransparency.google.com", "www.gstatic.com", "fonts.gstatic.com", "fonts.googleapis.com", "www.google.com",
      ])])];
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
        await context.route("**/*", async (route) => {
          const request = route.request();
          const type = request.resourceType();
          const method = request.method();
          requests += 1;
          if (signal.aborted || requests > 64 || bytes >= 32 * 1024 * 1024 || !["document", "script", "stylesheet", "xhr", "fetch"].includes(type) || !["GET", "POST"].includes(method)) {
            if (requests > 64 || bytes >= 32 * 1024 * 1024) resourceLimit = true;
            await route.abort("blockedbyclient").catch(() => {});
            return;
          }
          try {
            validatePublicUrl(request.url(), hosts);
            const browserHeaders = request.headers();
            const headers: Record<string, string> = {};
            for (const key of ["accept", "accept-language", "content-type", "origin", "referer", "x-fb-friendly-name", "x-asbd-id", "x-fb-lsd", "x-requested-with"]) {
              if (browserHeaders[key]) headers[key] = browserHeaders[key]!;
            }
            const result = await http.request(request.url(), { method: method as "GET" | "POST", body: request.postDataBuffer() ?? undefined, headers,
              allowedHosts: hosts, limits: { maxBytes: type === "document" ? input.maxBytes : 4 * 1024 * 1024, timeoutMs: Math.min(20_000, input.timeoutMs), minIntervalMs: Math.max(250, options.minIntervalMs ?? 250) }, signal });
            const primary = request.isNavigationRequest() && request.frame().parentFrame() === null;
            if (primary) primaryAccess = result.access;
            if (!result.document || result.access.status !== "available") {
              if (["document", "script", "xhr", "fetch"].includes(type)) resourceAccess ??= result.access;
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
            if (!(error instanceof SourceHttpError && error.code === "unexpected_host") && ["document", "script", "xhr", "fetch"].includes(type)) {
              resourceAccess ??= sourceAccess("needs_user_action", `Ресурс публичной страницы ${new URL(request.url()).hostname} недоступен в разрешенных пределах: ${error instanceof Error ? error.message : "ошибка запроса"}`);
            }
            await route.abort("blockedbyclient").catch(() => {});
          }
        });
        await context.routeWebSocket("**/*", (socket) => socket.close());
        const page = await context.newPage();
        page.setDefaultTimeout(Math.min(15_000, input.timeoutMs));
        await page.goto(target.toString(), { waitUntil: "domcontentloaded", timeout: Math.min(45_000, input.timeoutMs) });
        await page.locator("body").waitFor();
        // A bounded wait permits the public SPA to finish; there is no search crawl or consent bypass.
        await page.waitForTimeout(1_500);
        signal.throwIfAborted();
        const captured = await page.evaluate(() => {
          const text = document.body.innerText;
          const countryLabel = /^(?:(?:Страна|Country|Местоположение|Location|Регион|Region|Ел)\s*[:：]?\s*)?(?:Казахстан|Kazakhstan|Қазақстан)\s*[▼⌄▾]?$/i;
          const countryVerified = [...document.querySelectorAll<HTMLElement>("button, [role='combobox'], select, material-button")]
            .filter((element) => !element.closest("[role='listbox'], [role='menu'], [role='option']"))
            .some((element) => {
              const values = element instanceof HTMLSelectElement ? [...element.selectedOptions].map((option) => option.textContent ?? "") :
                [element.innerText, element.getAttribute("aria-label") ?? ""];
              return values.some((value) => countryLabel.test(value.replace(/\s+/g, " ").trim()));
            });
          const records: { id: string; url: string; text: string; advertiserId: string; advertiserName?: string; destinationUrls: string[];
            firstShownAt?: string; lastShownAt?: string; provenance: { sourceUrl: string; locator: string; quote: string } }[] = [];
          const seen = new Set<string>();
          for (const anchor of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
            let url: URL;
            try { url = new URL(anchor.href); } catch { continue; }
            const google = url.hostname === "adstransparency.google.com" ? url.pathname.match(/^\/advertiser\/([^/]+)\/creative\/([^/]+)\/?$/) : null;
            const metaId = /^(?:www\.)?facebook\.com$/.test(url.hostname) && url.pathname === "/ads/library/" ? url.searchParams.get("id") : null;
            if (!google && !metaId) continue;
            const id = google?.[2] ?? metaId!;
            if (seen.has(id)) continue;
            seen.add(id);
            let card: HTMLElement = anchor;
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
            const cardText = card.innerText.trim();
            const links = [...card.querySelectorAll<HTMLAnchorElement>("a[href]")];
            const advertiser = links.find((link) => google ? link.hostname === "adstransparency.google.com" && link.pathname.replace(/\/$/, "") === `/advertiser/${google[1]}` :
              /^(?:www\.)?facebook\.com$/.test(link.hostname) && !/^\/(?:ads|login|l\.php|share|sharer|help|privacy|policies)(?:\/|\.|$)/.test(link.pathname));
            const advertiserUrl = advertiser ? new URL(advertiser.href) : undefined;
            const advertiserId = google?.[1] ?? advertiserUrl?.searchParams.get("id") ?? advertiserUrl?.pathname.split("/").filter(Boolean)[0] ?? "";
            const destinations = links.flatMap((link) => {
              let destination = link.href;
              if (/^(?:www\.|l\.)?facebook\.com$/.test(link.hostname) && link.pathname === "/l.php") destination = new URL(link.href).searchParams.get("u") ?? "";
              try {
                const target = new URL(destination);
                return /^https?:$/.test(target.protocol) && !/^(?:(?:www|l)\.)?facebook\.com$/.test(target.hostname) && target.hostname !== "adstransparency.google.com" ? [target.toString()] : [];
              } catch { return []; }
            });
            const firstShownAt = cardText.match(/(?:Started running on|First shown|Начало показа рекламы|Начало показа|Первый показ)\s*:?\s*([^\n]{4,50})/i)?.[1]?.trim();
            const lastShownAt = cardText.match(/(?:Last shown|Последний показ)\s*:?\s*([^\n]{4,50})/i)?.[1]?.trim();
            records.push({ id, url: url.toString(), text: cardText, advertiserId, ...(advertiser?.innerText ? { advertiserName: advertiser.innerText } : {}),
              destinationUrls: [...new Set(destinations)], ...(firstShownAt ? { firstShownAt } : {}), ...(lastShownAt ? { lastShownAt } : {}),
              provenance: { sourceUrl: location.href, locator: `html:a[href='${anchor.getAttribute("href")}']`, quote: cardText } });
            if (records.length >= 100) break;
          }
          return { countryVerified, records,
            emptyResultsVerified: /(?:^|\n)\s*(?:No (?:ads|results) (?:found|match[^\n]*)|No ads to show|Ничего не найдено|Объявления не найдены|По вашему запросу (?:ничего|объявлений) не найдено)\s*[.!]?\s*(?:\n|$)/i.test(text),
            challenge: /captcha|провер[а-я]*.{0,20}человек|verify.{0,20}human/i.test(text),
            authentication: /\/(?:login|checkpoint)(?:\/|$)/.test(location.pathname) || /(?:Log in|Sign in) to continue|Войдите, чтобы продолжить/i.test(text),
            consent: [...document.querySelectorAll("[role='dialog']")].some((element) => /cookies|файлы cookie|файлов cookie/i.test(element.textContent ?? "")) };
        });
        const html = await page.content();
        if (Buffer.byteLength(html) > Math.min(8 * 1024 * 1024, input.maxBytes)) throw new Error("Browser HTML exceeds capture byte limit");
        const access = captured.challenge ? sourceAccess("needs_user_action", "Источник запросил CAPTCHA или проверку человека; обход не выполняется.") :
          captured.authentication ? sourceAccess("needs_authentication", "Источник запросил вход; личная сессия не подключается.") :
          captured.consent ? sourceAccess("needs_user_action", "Источник запросил действие с условиями cookie; автоматическое согласие не выполняется.") :
          primaryAccess?.status !== "available" ? primaryAccess ?? sourceAccess("error", "Статус основной страницы не подтвержден.") :
          resourceAccess ?? (resourceLimit ? sourceAccess("needs_user_action", "Достигнут лимит браузерных ресурсов; выдача не считается полной.") :
          sourceAccess("available", "Публичная страница прочитана ограниченным браузером. Сессия и защищенная история не подключены.", { httpStatus: primaryAccess.httpStatus }));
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
