import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import { load } from "cheerio";
import { isPublicAddress, parseRetryAfter, SourceHttpError, validatePublicUrl } from "./http.js";
import { sourceAccess } from "./common.js";
import type { HttpClient, HttpRequestOptions, HttpResult, SourceAccess } from "./types.js";

const ORIGIN = "https://adstransparency.google.com";
const HOST = "adstransparency.google.com";
const RPC_PATHS = new Set(["/anji/_/rpc/SearchService/SearchSuggestions", "/anji/_/rpc/SearchService/SearchCreatives", "/anji/_/rpc/LookupService/GetCreativeById"]);
const MAX_BYTES = 8 * 1024 * 1024;
const TOTAL_BYTES = 32 * 1024 * 1024;
// Chromium's Accept-CH/Critical-CH negotiation can restart one navigation with a second
// Fetch id and extra native client hints. That is not an explicit, caller-budgeted request.
// Disable only those automatic restarts; never admit a duplicate through the body/URL guard.
// --disable-features overrides the launcher switch: retain Playwright 1.64.1's defaults.
// Reconcile this list when upgrading that pinned dependency, not by removing network guards.
const DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync", "DestroyProfileOnBrowserClose", "DialMediaRouteProvider", "GlobalMediaControls",
  "HttpsUpgrades", "LensOverlay", "MediaRouter", "PaintHolding", "ThirdPartyStoragePartitioning",
  "BlockOriginHeaderModificationOnRedirect", "AvoidCorsURLLoaderRestartOnRedirect", "Translate", "AutoDeElevate",
  "OptimizationHints", "NetworkTimeServiceQuerying", "AimEnabled", "msForceBrowserSignIn", "msEdgeUpdateLaunchServicesPreferredVersion",
  "AcceptCHFrame", "CriticalClientHint",
].join(",");
// Shared by fresh contexts, including concurrent collector and preview operations.
const sourceSchedule = { tail: Promise.resolve(), startedAt: 0, retryAt: 0 };

interface NativeOptions { executablePath?: string; minIntervalMs?: number; signal?: AbortSignal }
interface PausedRequest {
  requestId: string; networkId?: string; frameId: string; resourceType: string;
  request: { url: string; method: string; headers: Record<string, string>; postData?: string; hasPostData?: boolean; postDataEntries?: { bytes?: string }[] };
  responseStatusCode?: number; responseErrorReason?: string; responseHeaders?: { name: string; value: string }[];
}
interface PendingRequest {
  url: string; method: "GET" | "POST"; root: boolean; body?: string; headers: Record<string, string>; maxBytes: number; interval: number; signal: AbortSignal;
  acceptedMediaTypes?: string[];
  networkId?: string; fetchId?: string; result: ReturnType<typeof Promise.withResolvers<HttpResult>>;
  settled: boolean; networkFailurePending?: boolean;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<T>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  return Promise.race([promise, stopped.promise]).finally(() => signal.removeEventListener("abort", abort));
}

function admittedRequest(value: string, options: HttpRequestOptions) {
  const url = validatePublicUrl(value, [HOST], Math.max(1, Math.min(4096, options.limits?.maxUrlLength ?? 2048)));
  if (url.origin !== ORIGIN || value.includes("#") || options.authentication || options.browser?.cookie !== undefined || options.browser && options.browser.origin !== ORIGIN || options.json !== undefined) {
    throw new SourceHttpError("native_google_scope", "Нативная сессия принимает только фиксированный публичный Google origin без импортированных cookie или авторизации.");
  }
  if (options.allowedHosts?.length && !options.allowedHosts.includes(HOST)) throw new SourceHttpError("unexpected_host", "Google отсутствует в разрешённых узлах запроса.");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (!["accept", "accept-language", "content-type"].includes(name.toLowerCase()) || /[\r\n\u0000]/u.test(value)) throw new SourceHttpError("unsafe_header", "Нативный Google не принимает подмену браузерных заголовков или авторизацию.");
    headers[name.toLowerCase()] = value;
  }
  const method = options.method ?? "GET";
  const root = url.pathname === "/";
  if (root) {
    if (method !== "GET" || options.body !== undefined || url.searchParams.getAll("region").length !== 1 || url.searchParams.get("region") !== "KZ" ||
      [...url.searchParams.keys()].some(key => key !== "region" && key !== "domain") || url.searchParams.getAll("domain").length > 1) throw new SourceHttpError("native_google_scope", "Нативная главная Google требует один фильтр region=KZ и не принимает POST.");
    if (url.searchParams.has("domain")) {
      const domain = url.searchParams.get("domain")!;
      const website = validatePublicUrl(`https://${domain}`);
      if (!domain || website.pathname !== "/" || website.search || website.hash || website.port) throw new SourceHttpError("native_google_scope", "Нативный доменный фильтр Google не является доменом.");
    }
  } else if (!RPC_PATHS.has(url.pathname) || url.search !== "?authuser=0" || method !== "POST" || typeof options.body !== "string" || !options.body || Buffer.byteLength(options.body) > 64 * 1024) {
    throw new SourceHttpError("native_google_scope", "Нативная сессия допускает только три фиксированных Google POST RPC и тело до 64 KiB.");
  }
  return { url: url.toString(), method, root, headers, ...(typeof options.body === "string" ? { body: options.body } : {}) };
}

function interactiveGate(body: Buffer): SourceAccess["status"] | undefined {
  const $ = load(body.toString("utf8"));
  if ($("input[type='password'],input[name='Passwd'],form[action*='ServiceLogin'],form[action*='accounts.google.com']").length) return "needs_authentication";
  if ($(".g-recaptcha,iframe[src*='recaptcha'],input[name='captcha'],form[action*='consent'],meta[http-equiv='refresh' i]").length) return "needs_user_action";
  $("script,style,noscript,template").remove();
  const text = $("body").text().replace(/\s+/gu, " ");
  if (/(?:log in|sign in) to continue|войдите, чтобы продолжить/iu.test(text)) return "needs_authentication";
  if (/unusual traffic|not a robot|verify.{0,20}human|не робот|(?:необычн|подозрительн).{0,35}трафик|before you continue to google|прежде чем перейти к google/iu.test(text)) return "needs_user_action";
  if ($("[role='dialog'],dialog,form").toArray().some(node => /cookies|файл.{0,8}cookie/iu.test($(node).text()) &&
    /accept|reject|consent|agree|принять|отклонить|соглас/iu.test($(node).text()))) return "needs_user_action";
}

/** Only Google root and three public RPCs use this session; creative bytes keep the existing SafeHTTP path. */
export async function withNativeGoogleAdsHttp<T>(options: NativeOptions, use: (http: HttpClient) => Promise<T>): Promise<T> {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(45_000), lifetime.signal, ...(options.signal ? [options.signal] : [])]);
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let cdp: CDPSession | undefined;
  let browserCdp: CDPSession | undefined;
  let initialization: Promise<void> | undefined;
  let proxy: Server | undefined;
  let peerVerified = false;
  let closing: Promise<void> | undefined;
  const sockets = new Set<Duplex>();
  let pinned = "";
  let frameId = "";
  let ownTargetId = "";
  let pending: PendingRequest | undefined;
  let stopped: SourceAccess | undefined;
  let closed = false;
  let rootRead = false;
  let requests = 0;
  let bytes = 0;
  const routes = new Set<Promise<void>>();
  const close = () => {
    closed = true;
    return closing ??= (async () => {
      for (const socket of sockets) socket.destroy();
      const proxyClosed = proxy ? new Promise<void>(resolve => { proxy!.close(() => resolve()); }) : undefined;
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await proxyClosed;
    })();
  };
  const stop = (access: SourceAccess) => { stopped ??= access; };
  const cancel = (reason: unknown) => {
    // Record the primary cause before closing CDP: teardown can synchronously reject pending work.
    stop(sourceAccess("unavailable", `Нативный Google HTTP отменён: ${reason instanceof Error ? reason.message : "отмена или истечение срока"}`));
    pending?.result.reject(reason);
    void close();
  };
  const abort = () => cancel(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const fail = (id: string) => cdp!.send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }).catch(() => {});
  const reject = (error: unknown) => {
    stop(sourceAccess("error", `Нативный Google HTTP не выполнен: ${error instanceof Error ? error.message : "ошибка транспорта"}`));
    pending?.result.reject(error);
  };
  const trackSocket = (socket: Duplex) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", error => { if (!closed) { reject(error); void close(); } });
  };
  const pause = async (event: PausedRequest) => {
    const active = pending;
    try {
      if (!active || closed || stopped || active.signal.aborted) { await fail(event.requestId); return; }
      const requestUrl = validatePublicUrl(event.request.url, [HOST], 4096);
      const rootDocument = event.resourceType === "Document";
      // Fetch.requestPaused calls Chromium fetch() "XHR" even when Network calls it "Fetch".
      if (requestUrl.toString() !== active.url || event.request.method !== active.method || event.frameId !== frameId || active.root !== rootDocument ||
        !active.root && event.resourceType !== "Fetch" && event.resourceType !== "XHR" || !event.networkId || active.networkId && active.networkId !== event.networkId) {
        await fail(event.requestId); return;
      }
      if (event.responseErrorReason) {
        // Resume the already-failed load, not a new request: failRequest would replace the
        // original Chromium cause with ERR_BLOCKED_BY_CLIENT before loadingFailed arrives.
        active.networkFailurePending = true;
        await cdp!.send("Fetch.continueRequest", { requestId: event.requestId });
        return;
      }
      if (event.responseStatusCode === undefined) {
        if (active.fetchId || (active.body ?? "") !== (event.request.postData ?? "") ||
          event.request.postDataEntries?.some(entry => entry.bytes && Buffer.byteLength(entry.bytes, "base64") > 64 * 1024)) throw new SourceHttpError("native_google_request", "Нативный запрос не совпал с ограниченным запросом клиента.");
        const addresses = await abortable(lookup(HOST, { all: true, verbatim: true }), active.signal);
        if (!addresses.length || addresses.some(address => !isPublicAddress(address.address))) throw new SourceHttpError("unsafe_dns", "Повторная DNS-проверка Google обнаружила непубличный адрес.");
        active.signal.throwIfAborted();
        if (sourceSchedule.retryAt > Date.now()) throw new SourceHttpError("retry_after", "Google просит дождаться окончания Retry-After.");
        const wait = Math.max(0, sourceSchedule.startedAt + active.interval - Date.now());
        if (wait) await delay(wait, undefined, { signal: active.signal });
        active.signal.throwIfAborted();
        active.networkId = event.networkId;
        active.fetchId = event.requestId;
        const headers = Object.entries(event.request.headers).filter(([name]) => name.toLowerCase() !== "accept-encoding" && !(name.toLowerCase() in active.headers)).map(([name, value]) => ({ name, value }));
        headers.push(...Object.entries(active.headers).map(([name, value]) => ({ name, value })), { name: "Accept-Encoding", value: "identity" });
        if (headers.reduce((size, header) => size + Buffer.byteLength(header.name) + Buffer.byteLength(header.value) + 4, 2) > 32 * 1024) throw new SourceHttpError("native_google_headers", "Заголовки нативного запроса превышают 32 KiB.");
        sourceSchedule.startedAt = Date.now();
        await cdp!.send("Fetch.continueRequest", { requestId: event.requestId, headers });
        return;
      }
      if (!active.fetchId || active.networkId !== event.networkId) throw new SourceHttpError("native_google_response", "Нативный ответ не имеет подтверждённого исходного запроса.");
      const status = event.responseStatusCode;
      const fields = event.responseHeaders ?? [];
      // Intentional Google-only tradeoff: this 32 KiB check is AFTER Chromium's network header parser,
      // but BEFORE any body stream/read/forwarding or source JavaScript. It is NOT Undici maxHeaderSize parity.
      if (fields.reduce((size, header) => size + Buffer.byteLength(header.name) + Buffer.byteLength(header.value) + 4, 32) > 32 * 1024) throw new SourceHttpError("native_google_headers", "Заголовки ответа Google превышают 32 KiB после парсера Chromium; тело не прочитано.");
      const header = (name: string) => fields.filter(field => field.name.toLowerCase() === name).map(field => field.value).join(", ");
      const retryAfterSeconds = parseRetryAfter(header("retry-after") || undefined);
      if ((status === 429 || status === 503) && retryAfterSeconds !== undefined) sourceSchedule.retryAt = Math.max(sourceSchedule.retryAt, Date.now() + retryAfterSeconds * 1000);
      if (status < 200 || status >= 300) {
        const statuses: Record<number, SourceAccess["status"]> = { 401: "needs_authentication", 403: "forbidden", 404: "not_found", 410: "not_found", 429: "rate_limited", 503: "unavailable" };
        let statusAccess: SourceAccess["status"] = status >= 300 && status < 400 ? "needs_user_action" : statuses[status] ?? "error";
        if (status >= 300 && status < 400 && header("location")) {
          const target = validatePublicUrl(new URL(header("location"), active.url).toString(), [HOST, "www.google.com", "accounts.google.com", "consent.google.com"], 4096);
          if (target.protocol !== "https:") throw new SourceHttpError("native_google_redirect", "Google перенаправил запрос вне фиксированного HTTPS-доступа.");
          if (target.hostname === "accounts.google.com") statusAccess = "needs_authentication";
        }
        const access = sourceAccess(statusAccess, `Google вернул HTTP ${status}; переходы, CAPTCHA, вход и согласие автоматически не выполняются.`, { httpStatus: status, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) });
        stop(access);
        active.settled = true;
        active.result.resolve({ access });
        await fail(event.requestId);
        return;
      }
      const encoding = header("content-encoding").trim().toLowerCase();
      if (encoding && encoding !== "identity") throw new SourceHttpError("unsupported_encoding", "Google не подтвердил identity encoding; сжатое тело нативной сессией не читается.");
      const contentType = header("content-type").split(";")[0]!.trim().toLowerCase();
      if (active.root ? contentType !== "text/html" : contentType !== "application/json" && contentType !== "text/html") throw new SourceHttpError("unsupported_media_type", "Нативный Google вернул неподходящий тип исходного документа.");
      const length = header("content-length");
      if (length && (!/^\d+$/u.test(length) || Number(length) > active.maxBytes || Number(length) > TOTAL_BYTES - bytes)) throw new SourceHttpError("response_too_large", "Исходный Google-ответ превышает ограничение тела.");
      const { stream } = await cdp!.send("Fetch.takeResponseBodyAsStream", { requestId: event.requestId });
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for (;;) {
          active.signal.throwIfAborted();
          const read = await cdp!.send("IO.read", { handle: stream, size: Math.min(64 * 1024, active.maxBytes - size + 1, TOTAL_BYTES - bytes + 1) });
          const chunk = Buffer.from(read.data, read.base64Encoded ? "base64" : "utf8");
          size += chunk.length; bytes += chunk.length;
          if (size > active.maxBytes || bytes > TOTAL_BYTES) throw new SourceHttpError("response_too_large", "Google превысил ограничение потока или общий предел 32 MiB.");
          chunks.push(chunk);
          if (read.eof) break;
        }
      } finally { await cdp!.send("IO.close", { handle: stream }).catch(() => {}); }
      active.signal.throwIfAborted();
      if (stopped || closed) throw new SourceHttpError("native_google_stopped", "Нативный ответ не передаётся после остановки или отказа peer-проверки.");
      const body = Buffer.concat(chunks, size);
      const gate = contentType === "text/html" ? interactiveGate(body) : undefined;
      if (gate || header("refresh")) {
        const access = sourceAccess(gate ?? "needs_user_action", "Нативный Google запросил проверку человека, вход, согласие или переход; исходная программа не исполняется.", { httpStatus: status });
        stop(access); active.settled = true; active.result.resolve({ access });
        await fail(event.requestId); return;
      }
      if (!active.root && contentType !== "application/json") throw new SourceHttpError("unsupported_media_type", "Google RPC вернул HTML вместо исходного JSON.");
      if (active.acceptedMediaTypes?.length && !active.acceptedMediaTypes.includes(contentType)) throw new SourceHttpError("unsupported_media_type", "Тип Google-ответа не разрешён клиентом.");
      // The original body is returned only to the HTTP consumer, never to Chromium's renderer.
      // A blank same-origin document permits only our explicit RPC fetch; no source JS/markup is loaded.
      const responseHeaders = fields.filter(field => field.name.toLowerCase() === "set-cookie");
      responseHeaders.push({ name: "Content-Type", value: contentType });
      if (active.root) responseHeaders.push({ name: "Content-Security-Policy", value: `default-src 'none'; script-src 'none'; connect-src ${ORIGIN}; worker-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin allow-scripts` });
      await cdp!.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: status, responseHeaders, body: "" });
      const headers: Record<string, string> = {};
      for (const field of fields) if (field.name.toLowerCase() !== "set-cookie") headers[field.name.toLowerCase()] = field.value;
      active.settled = true;
      active.result.resolve({ access: sourceAccess("available", "Получен ограниченный исходный Google-ответ настоящего Chromium.", { httpStatus: status }),
        document: { url: active.url, requestedUrl: active.url, body, contentType, status, fetchedAt: new Date().toISOString(), headers } });
    } catch (error) { reject(error); await fail(event.requestId); }
  };
  const initialize = async (requestSignal: AbortSignal) => {
    const addresses = await abortable(lookup(HOST, { all: true, verbatim: true }), requestSignal);
    if (!addresses.length || addresses.some(address => !isPublicAddress(address.address))) throw new SourceHttpError("unsafe_dns", "Google DNS содержит непубличный адрес.");
    pinned = (addresses.find(address => address.family === 4) ?? addresses[0]!).address;
    requestSignal.throwIfAborted();
    // Fetch.fulfillRequest replaces the network response's CDP peer with an empty synthetic
    // peer. Validate the actual upstream socket instead, before Chromium receives CONNECT
    // 200 or any TLS bytes. Chromium still owns end-to-end Google TLS and HTTP unchanged.
    proxy = createServer({ maxHeaderSize: 32 * 1024, headersTimeout: 20_000, requestTimeout: 20_000 });
    proxy.on("request", (_request, response) => { response.writeHead(403, { Connection: "close" }); response.end(); });
    proxy.on("clientError", (_error, socket) => socket.destroy());
    proxy.on("connection", trackSocket);
    proxy.on("connect", (request, socket, head) => {
      const active = pending;
      if (closed || stopped || !active || active.signal.aborted || request.url !== `${HOST}:443`) { socket.destroy(); return; }
      const upstream = connect({ host: pinned, port: 443, family: pinned.includes(":") ? 6 : 4 });
      trackSocket(upstream);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => { if (!socket.destroyed) socket.end(); });
      upstream.once("connect", () => {
        if (closed || stopped || active.signal.aborted || socket.destroyed) { upstream.destroy(); socket.destroy(); return; }
        if (!upstream.remoteAddress || !isPublicAddress(upstream.remoteAddress) || upstream.remoteAddress !== pinned || upstream.remotePort !== 443) {
          reject(new SourceHttpError("native_google_peer", "Фактический Google peer не совпал с закреплённым публичным адресом."));
          void close(); return;
        }
        peerVerified = true;
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
    });
    proxy.on("error", error => { if (!closed) { reject(error); void close(); } });
    await abortable(new Promise<void>((resolve, failed) => {
      proxy!.once("error", failed);
      proxy!.listen({ host: "127.0.0.1", port: 0 }, () => { proxy!.removeListener("error", failed); resolve(); });
    }), requestSignal);
    if (closed || requestSignal.aborted) { requestSignal.throwIfAborted(); throw new Error("Нативная сессия закрыта до запуска."); }
    const proxyAddress = proxy.address();
    if (!proxyAddress || typeof proxyAddress === "string") throw new SourceHttpError("native_google_proxy", "Не удалось открыть локальный Google tunnel.");
    browser = await chromium.launch({ headless: true, executablePath: options.executablePath, timeout: 20_000,
      proxy: { server: `http://127.0.0.1:${proxyAddress.port}` },
      // Only the literal loopback proxy is resolved by Chromium; the tunnel owns Google's DNS pin.
      args: ["--disable-background-networking", "--disable-quic", "--disable-component-update", "--disable-sync", `--disable-features=${DISABLED_FEATURES}`, "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1"] });
    if (closed || requestSignal.aborted) { await browser.close(); requestSignal.throwIfAborted(); throw new Error("Нативная сессия закрыта до запуска."); }
    context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [], locale: "ru-RU", timezoneId: "Asia/Almaty" });
    await context.routeWebSocket("**/*", socket => socket.close());
    page = await context.newPage();
    context.on("page", other => { if (other !== page) { reject(new Error("Дополнительные страницы Google не разрешены.")); void other.close().catch(() => {}); } });
    cdp = await context.newCDPSession(page);
    browserCdp = await browser.newBrowserCDPSession();
    const ownTarget = (await cdp.send("Target.getTargetInfo")).targetInfo;
    ownTargetId = ownTarget.targetId;
    const allowedTargets = new Set([ownTargetId]);
    for (const target of (await browserCdp.send("Target.getTargets")).targetInfos) {
      // Recent Chromium versions expose the already-created page's enclosing tab separately.
      if (target.type === "tab" && target.browserContextId === ownTarget.browserContextId) allowedTargets.add(target.targetId);
    }
    const denyTarget = (event: { targetInfo: { targetId: string; type: string } }) => {
      if (allowedTargets.has(event.targetInfo.targetId) || event.targetInfo.type === "browser") return;
      reject(new Error("Дополнительный CDP target Google не разрешён."));
      void browserCdp!.send("Target.closeTarget", { targetId: event.targetInfo.targetId }).catch(() => {});
    };
    browserCdp.on("Target.targetCreated", denyTarget);
    browserCdp.on("Target.attachedToTarget", denyTarget);
    cdp.on("Target.attachedToTarget", denyTarget);
    await browserCdp.send("Target.setDiscoverTargets", { discover: true });
    await browserCdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    frameId = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
    await cdp.send("Network.enable", { maxPostDataSize: 64 * 1024 });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    cdp.on("Network.loadingFailed", event => {
      const active = pending;
      if (!active || closed || stopped || active.settled || event.requestId !== active.networkId) return;
      active.settled = true;
      reject(new SourceHttpError("native_google_network", `Chromium не выполнил Google-запрос: ${event.errorText}`));
    });
    cdp.on("Fetch.requestPaused", event => {
      const task = pause(event); routes.add(task);
      void task.finally(() => routes.delete(task));
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }, { urlPattern: "*", requestStage: "Response" }] });
    requestSignal.throwIfAborted();
  };
  const http: HttpClient = { async request(value, requestOptions = {}) {
    if (stopped) return { access: stopped };
    if (closed || signal.aborted) return { access: sourceAccess("unavailable", "Нативная Google-сессия закрыта или остановлена по сроку.") };
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(20_000, requestOptions.limits?.timeoutMs ?? 20_000))), ...(requestOptions.signal ? [requestOptions.signal] : [])]);
    const requestAborted = () => cancel(requestSignal.reason);
    requestSignal.addEventListener("abort", requestAborted, { once: true });
    let release: (() => void) | undefined;
    let ownPending: PendingRequest | undefined;
    try {
      const admitted = admittedRequest(value, requestOptions);
      if (admitted.root === rootRead || pending) throw new SourceHttpError("native_google_order", "Нативная сессия требует один последовательный Root, затем фиксированные RPC.");
      if (++requests > 64 || bytes >= TOTAL_BYTES) throw new SourceHttpError("request_limit", "Нативная Google-сессия исчерпала 64 запроса или 32 MiB.");
      if (sourceSchedule.retryAt > Date.now()) return { access: sourceAccess("rate_limited", "Google просит дождаться окончания Retry-After.", { retryAfterSeconds: Math.ceil((sourceSchedule.retryAt - Date.now()) / 1000) }) };
      initialization ??= initialize(requestSignal);
      await abortable(initialization, requestSignal);
      const previous = sourceSchedule.tail;
      const next = Promise.withResolvers<void>();
      sourceSchedule.tail = next.promise;
      try { await abortable(previous, requestSignal); release = next.resolve; }
      catch (error) { void previous.finally(next.resolve); throw error; }
      requestSignal.throwIfAborted();
      if (stopped || closed || admitted.root === rootRead) throw new SourceHttpError("native_google_order", "Нативная Google-сессия больше не принимает этот запрос.");
      if (sourceSchedule.retryAt > Date.now()) return { access: sourceAccess("rate_limited", "Google просит дождаться окончания Retry-After.", { retryAfterSeconds: Math.ceil((sourceSchedule.retryAt - Date.now()) / 1000) }) };
      const active: PendingRequest = { ...admitted, signal: requestSignal, interval: Math.max(250, options.minIntervalMs ?? 250, requestOptions.limits?.minIntervalMs ?? 1200),
        maxBytes: Math.max(1, Math.min(MAX_BYTES, requestOptions.limits?.maxBytes ?? MAX_BYTES)), acceptedMediaTypes: requestOptions.acceptedMediaTypes,
        result: Promise.withResolvers<HttpResult>(), settled: false };
      // Observe rejection even if a CDP command fails before its matching event arrives.
      void active.result.promise.catch(() => {});
      ownPending = active;
      pending = active;
      const operation = active.root ? page!.goto(active.url, { waitUntil: "domcontentloaded", timeout: 20_000 }).then(() => {}) : page!.evaluate(async input => {
        const response = await fetch(input.url, { method: "POST", credentials: "same-origin", headers: input.headers, body: input.body, redirect: "error" });
        await response.body?.cancel();
      }, { url: active.url, body: active.body!, headers: { "content-type": "application/x-www-form-urlencoded", ...active.headers } });
      void operation.catch(error => { if (!active.settled && !active.networkFailurePending) active.result.reject(error); });
      const result = await abortable(active.result.promise, requestSignal);
      if (result.access.status === "available") {
        if (!peerVerified) throw new SourceHttpError("native_google_peer", "Фактический Google peer не подтверждён локальным tunnel.");
        await abortable(operation, requestSignal);
        const cookies = await context!.cookies();
        if (cookies.length > 32 || cookies.reduce((size, cookie) => size + cookie.name.length + cookie.value.length + 2, 0) > 8192) throw new SourceHttpError("native_google_cookies", "Source-owned Google cookie превысили ограничение свежей сессии.");
        rootRead ||= active.root;
      }
      return result;
    } catch (error) {
      const access = stopped ?? sourceAccess(requestSignal.aborted ? "unavailable" : /executable.*exist|browser.*install|ENOENT/iu.test(String(error)) ? "needs_configuration" : "error", `Нативный Google HTTP не выполнен: ${error instanceof Error ? error.message : "ошибка транспорта"}`);
      stop(access);
      return { access };
    } finally { if (pending === ownPending) pending = undefined; release?.(); requestSignal.removeEventListener("abort", requestAborted); }
  } };
  try { signal.throwIfAborted(); return await abortable(use(http), signal); }
  finally {
    signal.removeEventListener("abort", abort);
    lifetime.abort();
    await close();
    await Promise.allSettled(routes);
  }
}
