import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { qazreestrAdapter } from "./adapters/permits.js";
import { SafeHttpClient } from "./http.js";
import { kazreestrTlsOptions } from "./kazreestr-tls.js";
import { mockPublicHttp } from "./test-support/http.js";
import type { HttpRequestOptions } from "./types.js";

const host = "magda-minio-web.data.gov.kz";
const origin = `https://${host}`;
const csvUrl = `${origin}/magda-datasets/miir_kazreestr_du_objects/${encodeURIComponent("Объекты с долевым участием в жилищном строительстве.csv")}`;
const csvPath = new URL(csvUrl).pathname;

test("Kazreestr accepts only the observed exact leaf together with its bound public hostname", () => {
  const options = kazreestrTlsOptions(new URL(csvUrl), "GET");
  assert.ok(options);
  assert.equal(options.rejectUnauthorized, true, "OpenSSL chain, signature and validity checks remain enabled");
  assert.equal(typeof options.ca, "string");
  const certificate = new X509Certificate(options.ca as string);
  assert.equal(certificate.fingerprint256, "35:6B:09:12:4A:EE:C0:45:C0:45:12:7D:4A:E2:88:3F:47:B6:45:57:8D:AA:04:1C:B9:70:72:E8:69:73:DC:CE");
  assert.equal(certificate.checkHost(host), undefined, "The observed hostname defect is explicit, not mistaken for a valid public certificate");
  assert.equal(certificate.checkHost("ingress.local"), "ingress.local");
  assert.ok(options.checkServerIdentity);
  assert.equal(options.checkServerIdentity(host, certificate.toLegacyObject()), undefined);
  for (const wrongHost of ["ingress.local", "ashyq.data.gov.kz", `${host}.attacker.org`, `${host}.`]) {
    assert.ok(options.checkServerIdentity(wrongHost, certificate.toLegacyObject()) instanceof Error, wrongHost);
  }
  const replacement = new X509Certificate(rootCertificates[0]!).toLegacyObject();
  assert.ok(options.checkServerIdentity(host, replacement) instanceof Error, "A different real certificate cannot inherit the hostname exception");
  const altered = certificate.toLegacyObject();
  altered.raw = Buffer.from(altered.raw);
  altered.raw[altered.raw.length - 1] = altered.raw[altered.raw.length - 1]! ^ 1;
  assert.ok(options.checkServerIdentity(host, altered) instanceof Error, "The exact DER bytes, not caller-supplied fingerprint or subject strings, are pinned");
});

test("Kazreestr trust is absent for every other origin, route, query and request method", () => {
  for (const value of [
    csvUrl.replace("https:", "http:"),
    csvUrl.replace(host, "ashyq.data.gov.kz"),
    csvUrl.replace(host, `${host}.attacker.org`),
    csvUrl.replace(host, `${host}.`),
    csvUrl.replace(".csv", "_preview.csv"),
    `${csvUrl}/`,
    `${csvUrl}?download=1`,
    `${origin}/`,
    "https://example.org/document.csv",
  ]) assert.equal(kazreestrTlsOptions(new URL(value), "GET"), undefined, value);
  for (const method of ["POST", "HEAD", "PUT", "DELETE"]) assert.equal(kazreestrTlsOptions(new URL(csvUrl), method), undefined, method);
});

test("the pinned Kazreestr response cannot redirect even to the same exact URL", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const statuses = [301, 302, 303, 307, 308];
  for (const status of statuses) {
    agent.get(origin).intercept({ path: csvPath }).reply(status, "", { headers: { location: status === 301 ? csvUrl : "https://another.example.org/dataset.csv" } });
    const result = await new SafeHttpClient().request(csvUrl);
    assert.equal(result.access.status, "error");
    assert.match(result.access.message, /pinned_source_redirect/);
    assert.equal(result.document, undefined);
  }
  assert.deepEqual(lookups, statuses.map(() => host), "No redirect destination reaches DNS or transport");
  agent.assertNoPendingInterceptors();
});

test("a redirect cannot acquire the Kazreestr certificate exception", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const statuses = [301, 302, 303, 307, 308];
  for (const status of statuses) {
    const path = `/dataset-${status}`;
    agent.get("https://ashyq.data.gov.kz").intercept({ path }).reply(status, "", { headers: { location: csvUrl } });
    const result = await new SafeHttpClient().request(`https://ashyq.data.gov.kz${path}`);
    assert.equal(result.access.status, "error");
    assert.match(result.access.message, /pinned_source_redirect/);
    assert.equal(result.document, undefined);
  }
  assert.deepEqual(lookups, statuses.map(() => "ashyq.data.gov.kz"));
  agent.assertNoPendingInterceptors();
});

test("Kazreestr certificate trust does not relax public DNS or explicit host policy", async t => {
  const { lookups } = mockPublicHttp(t, { [host]: "10.0.0.7" });
  const unexpected = await new SafeHttpClient().request(csvUrl, { allowedHosts: ["ashyq.data.gov.kz"] });
  assert.match(unexpected.access.message, /unexpected_host/);
  assert.deepEqual(lookups, []);
  const privateDns = await new SafeHttpClient().request(csvUrl, { allowedHosts: [host] });
  assert.match(privateDns.access.message, /unsafe_dns/);
  assert.equal(privateDns.document, undefined);
  assert.deepEqual(lookups, [host]);
});

test("Kazreestr responses retain normal media, byte bounds and exact source bytes", async t => {
  const { agent } = mockPublicHttp(t);
  const bytes = Buffer.from("id,object_name\r\n1,Published object\r\n");
  for (const [headers, options, expected] of [
    [{ "content-type": "text/html" }, { acceptedMediaTypes: ["text/csv"] }, /unsupported_media_type/],
    [{ "content-type": "text/csv", "content-length": String(bytes.length) }, { limits: { maxBytes: 4 } }, /response_too_large/],
  ] satisfies [Record<string, string>, HttpRequestOptions, RegExp][]) {
    agent.get(origin).intercept({ path: csvPath }).reply(200, bytes, { headers });
    const result = await new SafeHttpClient().request(csvUrl, options);
    assert.match(result.access.message, expected);
    assert.equal(result.document, undefined);
  }
  agent.get(origin).intercept({ path: csvPath }).reply(200, bytes, { headers: { "content-type": "text/csv" } });
  const result = await new SafeHttpClient().request(csvUrl, { acceptedMediaTypes: ["text/csv"] });
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.document?.body, bytes);
  assert.equal(result.document?.requestedUrl, csvUrl);
  assert.equal(result.document?.url, csvUrl);
  agent.assertNoPendingInterceptors();
});

test("Kazreestr discovery still requires current official metadata to authorize that exact distribution", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const metadataPath = "/api/v0/registry/records/magda-ds-b80110e9-218a-42ba-b8c8-01fa5e4c82c8?aspect=dataset-distributions&dereference=true";
  const wrongDistributions = [
    csvUrl.replace(host, "ashyq.data.gov.kz"),
    csvUrl.replace(host, "unrelated.example.org"),
    csvUrl.replace(".csv", "_preview.csv"),
    csvUrl.replace("https:", "http:"),
    `${csvUrl}?replacement=1`,
  ];
  for (const downloadURL of wrongDistributions) {
    agent.get("https://ashyq.data.gov.kz").intercept({ path: metadataPath }).reply(200, {
      aspects: { "dataset-distributions": { distributions: [{ aspects: { "dcat-distribution-strings": { downloadURL } } }] } },
    }, { headers: { "content-type": "application/json" } });
    const result = await qazreestrAdapter.discover({ query: "Published object" }, { http: new SafeHttpClient() });
    assert.equal(result.access.status, "error");
    assert.match(result.access.message, /no longer listed/);
    assert.equal(result.records.length, 0);
  }
  assert.deepEqual(lookups, wrongDistributions.map(() => "ashyq.data.gov.kz"), "A matching path alone never authorizes a download");
  agent.assertNoPendingInterceptors();
});

test("only opted-in anonymous browsers receive error documents and separate original cookies", async t => {
  const { agent } = mockPublicHttp(t);
  const url = "https://www.facebook.com/ads/library/?country=KZ&q=transport";
  const body = Buffer.from("<!doctype html><script>document.body.dataset.executed = 'yes'</script><body>Source restriction</body>");
  const cookies = [
    "first=one; Path=/; Secure; HttpOnly",
    "second=two; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/; Secure; SameSite=Lax",
  ];
  agent.get("https://www.facebook.com").intercept({ path: new URL(url).pathname + new URL(url).search })
    .reply(403, body, { headers: { "content-type": "text/html", "set-cookie": cookies } }).times(2);
  const normal = await new SafeHttpClient().request(url);
  assert.equal(normal.access.status, "forbidden");
  assert.equal(normal.access.httpStatus, 403);
  assert.equal(normal.document, undefined);
  const browser = await new SafeHttpClient().request(url, { allowedHosts: ["www.facebook.com"], browser: { origin: "https://www.facebook.com" } });
  assert.equal(browser.access.status, "forbidden");
  assert.equal(browser.access.httpStatus, 403);
  assert.equal(browser.document?.status, 403);
  assert.equal(browser.document?.url, url);
  assert.deepEqual(browser.document?.body, body);
  assert.deepEqual(browser.document?.setCookieHeaders, cookies, "Expires commas do not join or split distinct Set-Cookie fields");
  agent.assertNoPendingInterceptors();
});

test("browser error bodies retain original access classifications and Retry-After", async t => {
  const { agent } = mockPublicHttp(t);
  for (const [status, access] of [[401, "needs_authentication"], [403, "forbidden"], [404, "not_found"], [410, "not_found"], [429, "rate_limited"], [503, "unavailable"], [500, "error"]] as const) {
    agent.get("https://example.org").intercept({ path: `/error-${status}` }).reply(status, `<main>HTTP ${status}</main>`,
      { headers: { "content-type": "text/html", ...(status === 429 ? { "retry-after": "120" } : {}) } });
    const result = await new SafeHttpClient().request(`https://example.org/error-${status}`, {
      allowedHosts: ["example.org"], browser: { origin: "https://example.org" },
    });
    assert.equal(result.access.status, access);
    assert.equal(result.access.httpStatus, status);
    assert.equal(result.document?.status, status);
    assert.equal(Buffer.from(result.document!.body).toString(), `<main>HTTP ${status}</main>`);
    if (status === 429) assert.equal(result.access.retryAfterSeconds, 120);
  }
  agent.assertNoPendingInterceptors();
});

test("opted-in error documents use the same compressed, decompressed, media and timeout bounds", async t => {
  const { agent } = mockPublicHttp(t);
  const expanded = Buffer.from("<main>" + "source ".repeat(1_000) + "</main>");
  const gzip = gzipSync(expanded);
  const settings = { allowedHosts: ["example.org"], browser: { origin: "https://example.org" } };
  agent.get("https://example.org").intercept({ path: "/gzip-error" }).reply(403, gzip,
    { headers: { "content-type": "text/html", "content-encoding": "gzip" } });
  const received = await new SafeHttpClient().request("https://example.org/gzip-error", { ...settings, limits: { maxBytes: expanded.length } });
  assert.equal(received.access.status, "forbidden");
  assert.deepEqual(received.document?.body, expanded);
  for (const [path, body, headers, options, expected] of [
    ["/compressed-overflow", gzip, { "content-type": "text/html", "content-encoding": "gzip" }, { limits: { maxBytes: gzip.length - 1 } }, /response_too_large/],
    ["/decompressed-overflow", gzip, { "content-type": "text/html", "content-encoding": "gzip" }, { limits: { maxBytes: gzip.length } }, /response_too_large/],
    ["/declared-overflow", "small", { "content-type": "text/html", "content-length": "100" }, { limits: { maxBytes: 10 } }, /response_too_large/],
    ["/wrong-media", "not html", { "content-type": "text/plain" }, { acceptedMediaTypes: ["text/html"] }, /unsupported_media_type/],
  ] satisfies [string, Buffer | string, Record<string, string>, HttpRequestOptions, RegExp][]) {
    agent.get("https://example.org").intercept({ path }).reply(403, body, { headers });
    const result = await new SafeHttpClient().request(`https://example.org${path}`, { ...settings, ...options });
    assert.equal(result.access.status, "error");
    assert.equal(result.access.httpStatus, 403);
    assert.equal(result.document, undefined);
    assert.match(result.access.message, expected);
  }
  agent.get("https://example.org").intercept({ path: "/timeout" }).reply(403, "<main>Too late</main>", { headers: { "content-type": "text/html" } }).delay(100);
  const timedOut = await new SafeHttpClient().request("https://example.org/timeout", { ...settings, limits: { timeoutMs: 10 } });
  assert.equal(timedOut.access.status, "error");
  assert.equal(timedOut.document, undefined);
  agent.assertNoPendingInterceptors();
});

test("browser Cookie requires the current explicitly admitted HTTPS origin and never becomes a public header", async t => {
  const { lookups } = mockPublicHttp(t);
  for (const options of [
    { browser: { origin: "https://example.org", cookie: "source=own" } },
    { allowedHosts: ["example.org"], browser: { origin: "https://another.example.org", cookie: "source=own" } },
    { allowedHosts: ["example.org"], browser: { origin: "https://example.org/path", cookie: "source=own" } },
    { allowedHosts: ["example.org"], browser: { origin: "https://example.org", cookie: "source=own\r\nInjected: yes" } },
    { allowedHosts: ["example.org"], headers: { cookie: "source=own" } },
    { allowedHosts: ["example.org"], browser: { origin: "https://example.org" }, authentication: { origin: "https://example.org", headers: { authorization: "Bearer configured" } } },
  ] satisfies HttpRequestOptions[]) {
    const result = await new SafeHttpClient().request("https://example.org/page", options);
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
  }
  const insecure = await new SafeHttpClient().request("http://example.org/page", {
    allowedHosts: ["example.org"], browser: { origin: "http://example.org", cookie: "source=own" },
  });
  assert.equal(insecure.access.status, "error");
  assert.match(insecure.access.message, /unsafe_authentication/);
  assert.deepEqual(lookups, [], "Invalid browser capabilities are rejected before DNS or source requests");
});

test("browser redirects expose one admitted step without sending cookies or making a hidden next-hop request", async t => {
  const { agent, lookups } = mockPublicHttp(t);
  const headers = (cookie?: string) => (values: Record<string, string>) => { assert.equal(values.cookie, cookie); return true; };
  const cookies = ["source=renewed; Path=/; Secure; HttpOnly", "other=value; Path=/; Secure"];
  agent.get("https://example.org").intercept({ path: "/start", headers: headers("source=own") })
    .reply(302, "", { headers: { location: "/same-origin", "set-cookie": cookies } });
  agent.get("https://example.org").intercept({ path: "/same-origin", headers: headers("source=own") })
    .reply(302, "", { headers: { location: "https://another.example.org/final" } });
  agent.get("https://another.example.org").intercept({ path: "/final", headers: headers() })
    .reply(403, "<main>Restricted</main>", { headers: { "content-type": "text/html" } });
  const client = new SafeHttpClient();
  const options = { allowedHosts: ["example.org", "another.example.org"], browser: { origin: "https://example.org", cookie: "source=own" }, limits: { minIntervalMs: 250 } };
  const first = await client.request("https://example.org/start", options);
  assert.equal(first.access.httpStatus, 302);
  assert.equal(first.document, undefined);
  assert.deepEqual(first.redirect, { url: "https://example.org/same-origin", setCookieHeaders: cookies });
  assert.deepEqual(lookups, ["example.org"], "Only the responding step reaches DNS and transport");
  const second = await client.request(first.redirect!.url, options);
  assert.equal(second.access.httpStatus, 302);
  assert.equal(second.redirect?.url, "https://another.example.org/final");
  assert.deepEqual(lookups, ["example.org", "example.org"]);
  const terminal = await client.request(second.redirect!.url, { ...options, browser: { origin: "https://another.example.org" } });
  assert.equal(terminal.access.status, "forbidden");
  assert.equal(terminal.document?.url, "https://another.example.org/final");
  assert.deepEqual(lookups, ["example.org", "example.org", "another.example.org"]);
  agent.assertNoPendingInterceptors();
});

test("browser error-document capability cannot relax redirects or destination DNS", async t => {
  const { agent, lookups } = mockPublicHttp(t, { "private.example.org": "127.0.0.1" });
  for (const [path, location, expected] of [
    ["/downgrade", "http://example.org/plain", /insecure_redirect/],
    ["/unapproved", "https://unapproved.example.org/page", /unexpected_host/],
    ["/credentials", "https://user:secret@example.org/page", /credentials_in_url/],
    ["/loop", "https://example.org/loop", /redirect_limit/],
  ] as const) {
    agent.get("https://example.org").intercept({ path }).reply(302, "", { headers: { location } });
    const result = await new SafeHttpClient().request(`https://example.org${path}`, {
      allowedHosts: ["example.org", "private.example.org"], browser: { origin: "https://example.org", cookie: "source=own" },
      ...(path === "/loop" ? { limits: { maxRedirects: 0 } } : {}),
    });
    assert.equal(result.access.status, "error");
    assert.equal(result.document, undefined);
    assert.match(result.access.message, expected);
  }
  agent.get("https://example.org").intercept({ path: "/private" }).reply(302, "", { headers: { location: "https://private.example.org/page" } });
  const first = await new SafeHttpClient().request("https://example.org/private", {
    allowedHosts: ["example.org", "private.example.org"], browser: { origin: "https://example.org", cookie: "source=own" },
  });
  assert.equal(first.redirect?.url, "https://private.example.org/page");
  const destination = await new SafeHttpClient().request(first.redirect!.url, {
    allowedHosts: ["example.org", "private.example.org"], browser: { origin: "https://private.example.org" },
  });
  assert.equal(destination.access.status, "error");
  assert.equal(destination.document, undefined);
  assert.match(destination.access.message, /unsafe_dns/);
  assert.deepEqual(lookups, ["example.org", "example.org", "example.org", "example.org", "example.org", "private.example.org"]);
  agent.assertNoPendingInterceptors();
});

test("a browser error-document request rechecks public DNS rather than retaining a prior public admission", async t => {
  const addresses = { "example.org": "8.8.8.8" };
  const { agent, lookups } = mockPublicHttp(t, addresses);
  agent.get("https://example.org").intercept({ path: "/restricted" }).reply(403, "<main>Restricted</main>", { headers: { "content-type": "text/html" } });
  const client = new SafeHttpClient();
  const options = { allowedHosts: ["example.org"], browser: { origin: "https://example.org" }, limits: { minIntervalMs: 250 } };
  const first = await client.request("https://example.org/restricted", options);
  assert.equal(first.access.status, "forbidden");
  assert.ok(first.document);
  addresses["example.org"] = "127.0.0.1";
  const rebound = await client.request("https://example.org/restricted", options);
  assert.equal(rebound.access.status, "error");
  assert.equal(rebound.document, undefined);
  assert.match(rebound.access.message, /unsafe_dns/);
  assert.deepEqual(lookups, ["example.org", "example.org"]);
  agent.assertNoPendingInterceptors();
});

test("document filenames decode UTF-8 header bytes and RFC 8187 before retaining a safe basename", async t => {
  const { agent } = mockPublicHttp(t);
  const original = "Каталог Айналайн Mobile.pdf";
  const cases: [string, string][] = [
    [`attachment; filename="${original}"`, original.normalize("NFC")],
    [`attachment; filename="fallback.pdf"; filename*=UTF-8'ru'${encodeURIComponent("Официальный документ.pdf")}`, "Официальный документ.pdf"],
    ["attachment; filename=\"plain.pdf\"; filename*=UTF-8''%FF", "plain.pdf"],
    ['attachment; filename="report; final.pdf"', "report; final.pdf"],
    ['attachment; filename="caf%C3%A9.pdf"', "café.pdf"],
    ['attachment; filename="café.pdf"', "café.pdf"],
    ["attachment; filename*=ISO-8859-1''caf%E9.pdf", "café.pdf"],
    ["attachment; filename*=UTF-8''..%2F..%2F%D0%90%D0%BA%D1%82.pdf", "Акт.pdf"],
  ];
  for (const [index, [disposition, expected]] of cases.entries()) {
    const path = `/file-${index}.pdf`;
    agent.get("https://example.org").intercept({ path }).reply(200, "%PDF-1.4\nsource", {
      headers: { "content-type": "application/pdf", "content-disposition": disposition },
    });
    const result = await new SafeHttpClient().request(`https://example.org${path}`);
    assert.equal(result.access.status, "available");
    assert.equal(result.document?.filename, expected);
    assert.equal(result.document?.headers["content-disposition"], Buffer.from(disposition, "utf8").toString("latin1"), "Original wire header remains the name's source witness");
    assert.equal(new TextDecoder().decode(result.document?.body), "%PDF-1.4\nsource");
  }
  agent.assertNoPendingInterceptors();
});
