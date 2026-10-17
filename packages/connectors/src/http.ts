import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, request } from "undici";
import { documentByteLimit } from "./documents.js";
import { kazreestrTlsOptions } from "./kazreestr-tls.js";
import type { FetchedDocument, HttpClient, HttpLimits, HttpRequestOptions, HttpResult, SourceAccess } from "./types.js";

export const DEFAULT_HTTP_LIMITS: Required<HttpLimits> = {
  maxBytes: 16 * 1024 * 1024,
  maxRedirects: 3,
  timeoutMs: 30_000,
  minIntervalMs: 1_000,
  maxUrlLength: 2_048,
};

export class SourceHttpError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "SourceHttpError"; }
}

/** Conservatively accepts globally routed addresses, never translated or special-use ranges. */
export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number) as [number, number, number, number];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  }
  if (family === 6) {
    if (address.includes(".")) return false;
    const words = address.toLowerCase().split(":");
    const first = Number.parseInt(words[0] || "0", 16);
    const second = Number.parseInt(words[1] || "0", 16);
    return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff &&
      !(first === 0x2001 && (second <= 0x1ff || second === 0xdb8));
  }
  return false;
}

export function validatePublicUrl(value: string, allowedHosts?: readonly string[], maxLength = 2_048): URL {
  if (value.length > maxLength || /[\u0000-\u0020\u007f]/u.test(value)) throw new SourceHttpError("invalid_url", "URL contains whitespace, control characters or is too long");
  let url: URL;
  try { url = new URL(value); } catch { throw new SourceHttpError("invalid_url", "A valid absolute HTTP(S) URL is required"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SourceHttpError("invalid_scheme", "Only HTTP(S) is allowed");
  if (url.username || url.password) throw new SourceHttpError("credentials_in_url", "Credentials in URLs are not allowed");
  if (url.port && !((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80"))) {
    throw new SourceHttpError("unsafe_port", "Only standard HTTP(S) ports are allowed");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|onion)$/.test(hostname) || !hostname.includes(".") && !isIP(hostname)) {
    throw new SourceHttpError("unsafe_host", "Local and non-public hostnames are not allowed");
  }
  if (isIP(hostname) && !isPublicAddress(hostname)) throw new SourceHttpError("unsafe_address", "Non-public IP addresses are not allowed");
  if (allowedHosts?.length && !allowedHosts.some((host) => host.toLowerCase().replace(/\.$/, "") === hostname)) {
    throw new SourceHttpError("unexpected_host", "URL is outside the configured source domains");
  }
  url.hash = "";
  return url;
}

export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Math.min(86_400, Number(value.trim()));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(86_400, Math.max(0, Math.ceil((date - now) / 1_000))) : undefined;
}

/** RFC 6266/8187 filename* wins over the ASCII fallback; decode bytes before removing controls. */
export function responseFilename(disposition: string | undefined): string | undefined {
  if (!disposition) return undefined;
  let plain: string | undefined;
  let extended: string | undefined;
  for (const match of disposition.matchAll(/(?:^|;)\s*(filename\*?)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/giu)) {
    const token = match[2]!.trim();
    const raw = token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1).replace(/\\(["\\])/gu, "$1") : token;
    if (match[1]!.endsWith("*")) {
      const encoded = /^(utf-8|iso-8859-1)'[^']*'(.*)$/iu.exec(raw);
      if (!encoded || /%(?![a-f0-9]{2})/iu.test(encoded[2]!)) continue;
      try {
        const bytes = Uint8Array.from(encoded[2]!.match(/%[a-f0-9]{2}|[^%]/giu) ?? [], part => part.startsWith("%") ? Number.parseInt(part.slice(1), 16) : part.charCodeAt(0));
        extended ??= new TextDecoder(encoded[1]!, { fatal: true }).decode(bytes);
      } catch { /* An invalid extended value may use the independently supplied plain fallback. */ }
    } else plain ??= raw;
  }
  let filename = extended ?? plain;
  if (filename === undefined) return undefined;
  if (extended === undefined) {
    if (/%[a-f0-9]{2}/iu.test(filename)) {
      try { filename = decodeURIComponent(filename); } catch { /* A literal or malformed percent escape is retained. */ }
    }
    // Node exposes legacy UTF-8 header octets as Latin-1. Genuine Latin-1 names do not pass fatal UTF-8.
    if (/[\u0080-\u00ff]/u.test(filename) && [...filename].every(character => character.charCodeAt(0) <= 255)) {
      try { filename = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(filename, "latin1")); }
      catch { /* Already valid Latin-1, not reversible UTF-8 mojibake. */ }
    }
  }
  filename = filename.split(/[\\/]/u).at(-1)!.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "").trim().slice(0, 180);
  return filename && filename !== "." && filename !== ".." ? filename : undefined;
}

interface HostQueue { tail: Promise<void>; pending: number; startedAt: number; retryAt: number }

async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const cancellation = Promise.withResolvers<never>();
  const abort = () => { cancellation.reject(signal.reason); };
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([pending, cancellation.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Admit every resolved address before a transport pins its connection to one. */
export async function resolvePublicAddresses(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await abortable(lookup(host, { all: true, verbatim: true }), signal);
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new SourceHttpError("unsafe_dns", "Source DNS resolves to a non-public address");
  }
  return addresses;
}

export class SafeHttpClient implements HttpClient {
  private readonly hosts = new Map<string, HostQueue>();

  private async acquire(host: string, interval: number, signal: AbortSignal): Promise<() => void> {
    let queue = this.hosts.get(host);
    if (!queue) {
      if (this.hosts.size >= 256) {
        for (const [key, item] of this.hosts) if (item.pending === 0 && item.retryAt <= Date.now()) { this.hosts.delete(key); break; }
        if (this.hosts.size >= 256) throw new SourceHttpError("busy", "Too many active source domains");
      }
      queue = { tail: Promise.resolve(), pending: 0, startedAt: 0, retryAt: 0 };
      this.hosts.set(host, queue);
    }
    if (queue.pending >= 32) throw new SourceHttpError("busy", "Source request queue is full");
    const current = queue;
    const prior = current.tail;
    const { promise, resolve: release } = Promise.withResolvers<void>();
    current.tail = promise;
    current.pending += 1;
    try {
      await abortable(prior, signal);
      signal.throwIfAborted();
      if (current.retryAt > Date.now()) throw new SourceHttpError("retry_after", `Source asks to wait ${Math.ceil((current.retryAt - Date.now()) / 1_000)} seconds`);
      const waitMs = Math.max(0, current.startedAt + interval - Date.now());
      if (waitMs) await delay(waitMs, undefined, { signal });
      current.startedAt = Date.now();
      return () => { current.pending -= 1; release(); };
    } catch (error) { current.pending -= 1; void prior.then(release); throw error; }
  }

  async request(value: string, options: HttpRequestOptions = {}): Promise<HttpResult> {
    const limits = { ...DEFAULT_HTTP_LIMITS, ...options.limits };
    limits.maxBytes = Math.min(Math.max(1, limits.maxBytes), 32 * 1024 * 1024);
    limits.timeoutMs = Math.min(Math.max(1, limits.timeoutMs), 120_000);
    limits.maxRedirects = Math.min(Math.max(0, limits.maxRedirects), 5);
    limits.minIntervalMs = Math.max(250, limits.minIntervalMs);
    limits.maxUrlLength = Math.min(Math.max(1, limits.maxUrlLength), 4_096);
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let responseStatus: number | undefined;
    try {
      const documentMaxBytes = documentByteLimit(options.documentMaxBytes);
      let url = validatePublicUrl(value, options.allowedHosts, limits.maxUrlLength);
      const requestedUrl = url.toString();
      let method = options.method ?? "GET";
      if (options.json !== undefined && options.body !== undefined) throw new SourceHttpError("invalid_body", "Specify either JSON or a raw body");
      let body = options.json === undefined ? options.body : JSON.stringify(options.json);
      if (body && Buffer.byteLength(body) > 64 * 1024) throw new SourceHttpError("large_request", "Source request body exceeds 64 KiB");
      const headers: Record<string, string> = {
        "user-agent": "SAQ-QURYLYS/1.0 (public-source-collector)",
        accept: "application/json, application/pdf, text/html, application/xml, text/plain;q=0.8",
        "accept-encoding": "gzip, deflate, br",
      };
      for (const [key, val] of Object.entries(options.headers ?? {})) {
        if (!["accept", "accept-language", "user-agent", "content-type", "origin", "referer", "x-fb-friendly-name", "x-asbd-id", "x-fb-lsd", "x-requested-with"].includes(key.toLowerCase()) || /[\r\n]/.test(val)) {
          throw new SourceHttpError("unsafe_header", "Only public content negotiation headers are allowed");
        }
        headers[key.toLowerCase()] = val;
      }
      if (options.json !== undefined) headers["content-type"] = "application/json";
      if (options.browser && options.authentication) throw new SourceHttpError("unsafe_authentication", "Browser cookies cannot be combined with configured source credentials");
      const authentication = options.browser ? { origin: options.browser.origin, headers: options.browser.cookie === undefined ? {} : { cookie: options.browser.cookie } } : options.authentication;
      const privateHeaders: Record<string, string> = {};
      if (authentication) {
        const origin = validatePublicUrl(authentication.origin, options.allowedHosts, limits.maxUrlLength);
        if (origin.protocol !== "https:" || origin.origin !== url.origin || authentication.origin !== origin.origin || !options.allowedHosts?.length) {
          throw new SourceHttpError("unsafe_authentication", "Source credentials require an explicitly allowed HTTPS origin");
        }
        for (const [name, value] of Object.entries(authentication.headers)) {
          const key = name.toLowerCase();
          if (!["authorization", "cookie", "x-api-key", "apikey", "x-portal-token"].includes(key) || !value || /[\r\n\u0000]/.test(value)) {
            throw new SourceHttpError("unsafe_authentication", "Unsupported source authentication header");
          }
          privateHeaders[key] = value;
        }
      }
      for (let redirects = 0; ; redirects += 1) {
        signal.throwIfAborted();
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const release = await this.acquire(host, limits.minIntervalMs, signal);
        let agent: Agent | undefined;
        try {
          const addresses = await resolvePublicAddresses(host, signal);
          const pinned = addresses[0]!;
          const sourceTls = !options.browser && redirects === 0 ? kazreestrTlsOptions(url, method) : undefined;
          agent = new Agent({ maxHeaderSize: 32 * 1024, connect: { ...sourceTls, timeout: Math.min(limits.timeoutMs, 15_000), lookup: (_name, lookupOptions, callback) => {
            if (lookupOptions.all) callback(null, [{ address: pinned.address, family: pinned.family as 4 | 6 }]);
            else callback(null, pinned.address, pinned.family as 4 | 6);
          } } });
          const requestHeaders = authentication && url.origin === authentication.origin ? { ...headers, ...privateHeaders } : headers;
          const response = await request(url, { method, body, headers: requestHeaders, dispatcher: agent, signal,
            headersTimeout: limits.timeoutMs, bodyTimeout: limits.timeoutMs });
          responseStatus = response.statusCode;
          const responseHeaders: Record<string, string> = {};
          for (const [key, val] of Object.entries(response.headers)) if (val !== undefined) responseHeaders[key] = Array.isArray(val) ? val.join(", ") : String(val);
          const cookies = response.headers["set-cookie"];
          const setCookieHeaders = cookies === undefined ? undefined : Array.isArray(cookies) ? cookies : [cookies];
          const checkedAt = new Date().toISOString();
          const retryAfterSeconds = parseRetryAfter(responseHeaders["retry-after"]);
          if (retryAfterSeconds !== undefined && (response.statusCode === 429 || response.statusCode === 503)) {
            this.hosts.get(host)!.retryAt = Date.now() + retryAfterSeconds * 1_000;
          }
          let access: SourceAccess = { status: "available", message: "Source content received", checkedAt, httpStatus: response.statusCode };
          if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
            await response.body.dump({ limit: 1, signal });
            if (sourceTls) throw new SourceHttpError("pinned_source_redirect", "The pinned Kazreestr CSV does not permit redirects");
            if (redirects >= limits.maxRedirects) throw new SourceHttpError("redirect_limit", "Source exceeded redirect limit");
            const location = responseHeaders.location;
            if (!location) throw new SourceHttpError("invalid_redirect", "Redirect has no Location header");
            const next = validatePublicUrl(new URL(location, url).toString(), options.allowedHosts, limits.maxUrlLength);
            if (kazreestrTlsOptions(next, "GET")) throw new SourceHttpError("pinned_source_redirect", "Redirects cannot acquire the Kazreestr certificate exception");
            if (url.protocol === "https:" && next.protocol !== "https:") throw new SourceHttpError("insecure_redirect", "HTTPS downgrade redirects are not allowed");
            if (options.browser) return { access: { ...access, message: "Browser redirect requires an independently admitted request" },
              redirect: { url: next.toString(), ...(setCookieHeaders ? { setCookieHeaders } : {}) } };
            if ((response.statusCode === 301 || response.statusCode === 302 || response.statusCode === 303) && method === "POST") { method = "GET"; body = undefined; delete headers["content-type"]; }
            url = next;
            continue;
          }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            const statuses: Record<number, SourceAccess["status"]> = { 401: "needs_authentication", 403: "forbidden", 404: "not_found", 410: "not_found", 429: "rate_limited", 503: "unavailable" };
            access = { status: statuses[response.statusCode] ?? "error", message: `Source returned HTTP ${response.statusCode}`, checkedAt,
              httpStatus: response.statusCode, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
            if (!options.browser) {
              await response.body.dump({ limit: 1, signal });
              return { access };
            }
          }
          const responseMediaType = (responseHeaders["content-type"] ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
          // Some attachment servers omit the hyphen. Preserve the wire header and
          // admit this alias only when the bounded body has a supported signature.
          const binaryAttachmentAlias = responseMediaType === "application/octetstream";
          const contentType = binaryAttachmentAlias ? "application/octet-stream" : responseMediaType;
          if (options.acceptedMediaTypes?.length && !options.acceptedMediaTypes.includes(contentType)) {
            await response.body.dump({ limit: 1, signal });
            throw new SourceHttpError("unsupported_media_type", `Unsupported source media type: ${contentType}`);
          }
          // A document request does not lend its larger allowance to HTML, images or other binaries.
          const pdfResponse = documentMaxBytes !== undefined && responseHeaders["content-type"] !== undefined && (contentType === "application/pdf" || contentType === "application/octet-stream");
          const maxBytes = pdfResponse ? documentMaxBytes! : limits.maxBytes;
          if (Number(responseHeaders["content-length"]) > maxBytes) {
            await response.body.dump({ limit: 1, signal });
            throw new SourceHttpError("response_too_large", "Source response exceeds byte limit");
          }
          let compressedBytes = 0;
          const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
            compressedBytes += chunk.length;
            callback(compressedBytes > maxBytes ? new SourceHttpError("response_too_large", "Compressed source exceeds byte limit") : null, chunk);
          } });
          const encoding = (responseHeaders["content-encoding"] ?? "identity").toLowerCase();
          const decoder = encoding === "gzip" ? createGunzip() : encoding === "br" ? createBrotliDecompress() : encoding === "deflate" ? createInflate() : undefined;
          if (encoding !== "identity" && !decoder) { await response.body.dump({ limit: 1, signal }); throw new SourceHttpError("unsupported_encoding", "Unsupported content encoding"); }
          const metered = response.body.pipe(meter);
          response.body.on("error", (error) => meter.destroy(error));
          const stream: Readable = decoder ? metered.pipe(decoder) : metered;
          if (decoder) meter.on("error", (error) => decoder.destroy(error));
          const chunks: Buffer[] = [];
          let size = 0;
          let pdfPrefixBytes = 0;
          try {
            for await (const chunk of stream) {
              signal.throwIfAborted();
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
              size += bytes.length;
              if (size > maxBytes) throw new SourceHttpError("response_too_large", "Decompressed source exceeds byte limit");
              if (pdfResponse) {
                for (let index = 0; index < bytes.length && pdfPrefixBytes < 5; index += 1, pdfPrefixBytes += 1) {
                  if (bytes[index] !== "%PDF-".charCodeAt(pdfPrefixBytes)) throw new SourceHttpError("invalid_document", "PDF response has no PDF signature");
                }
              }
              chunks.push(bytes);
            }
          } finally { stream.destroy(); meter.destroy(); response.body.destroy(); }
          if (pdfResponse && pdfPrefixBytes < 5) throw new SourceHttpError("invalid_document", "PDF response has no PDF signature");
          const filename = responseFilename(responseHeaders["content-disposition"]);
          const responseBody = Buffer.concat(chunks, size);
          if (binaryAttachmentAlias && !(
            responseBody.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
            responseBody.subarray(0, 7).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])) ||
            responseBody.subarray(0, 8).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])) ||
            responseBody.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
            responseBody.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
          )) throw new SourceHttpError("invalid_document", "Binary attachment MIME alias has no supported PDF, RAR or ZIP signature");
          const document: FetchedDocument = { body: responseBody, url: url.toString(), requestedUrl, contentType: pdfResponse ? "application/pdf" : contentType,
            fetchedAt: checkedAt, status: response.statusCode, headers: responseHeaders,
            ...(options.browser && setCookieHeaders ? { setCookieHeaders } : {}), ...(filename ? { filename } : {}) };
          return { access, document };
        } finally { if (agent) await agent.destroy(); release(); }
      }
    } catch (error) {
      const code = error instanceof SourceHttpError ? error.code : "request_failed";
      return { access: { status: code === "retry_after" ? "rate_limited" : "error", message: `${code}: ${error instanceof Error ? error.message : "Source request failed"}`,
        checkedAt: new Date().toISOString(), ...(responseStatus === undefined ? {} : { httpStatus: responseStatus }) } };
    }
  }
}

export const defaultHttpClient: HttpClient = new SafeHttpClient();
