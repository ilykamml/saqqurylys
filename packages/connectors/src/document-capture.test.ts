import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SafeHttpClient } from "./http.js";
import { extractDocument } from "./extraction.js";
import { googleDriveDownloadUrl, MAX_DOCUMENT_BYTES } from "./documents.js";
import { importDocument } from "./adapters/page.js";
import { LocalStorage } from "../../db/src/storage.js";
import { createSources } from "../../domain/src/sources.js";
import { createConnectorContext } from "../../../apps/collector/src/context.js";
import { mockPublicHttp } from "./test-support/http.js";
import { pdfFixture } from "./test-support/pdf.js";

const origin = "https://documents.example.com";
const share = "https://drive.google.com/file/d/AbCdEfGhIjKlMnOpQrStUvWxYz012345/view?usp=sharing";
const exported = "https://drive.google.com/uc?export=download&id=AbCdEfGhIjKlMnOpQrStUvWxYz012345";

// One generated 33-MiB stream exercises all former 15/16/30/32-MiB barriers, not a committed brochure.
test("only explicit PDF capture crosses ordinary HTTP, extraction and original archive limits", async t => {
  const { agent } = mockPublicHttp(t);
  const large = pdfFixture("Corporate portfolio. Other completed projects, not a construction permit.", 33 * 1024 * 1024);
  const pool = agent.get(origin);
  const directory = await mkdtemp(join(tmpdir(), "saq-document-capture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = new LocalStorage(directory);

  await t.test("ordinary HTTP remains 16 MiB and a generic maxBytes cannot cross its 32-MiB ceiling", async () => {
    for (const [path, length, options] of [
      ["/default", 16 * 1024 * 1024 + 1, {}],
      ["/ordinary-ceiling", 33 * 1024 * 1024, { limits: { maxBytes: MAX_DOCUMENT_BYTES } }],
    ] as const) {
      pool.intercept({ path }).reply(200, "%PDF-1.4\n", { headers: { "content-type": "application/pdf", "content-length": String(length) } });
      const result = await new SafeHttpClient().request(`${origin}${path}`, options);
      assert.equal(result.access.status, "error"); assert.match(result.access.message, /response_too_large/);
      assert.equal(result.document, undefined);
    }
  });

  await t.test("a missing response MIME cannot grant the large PDF allowance", async () => {
    pool.intercept({ path: "/missing-mime" }).reply(200, large, { headers: { "content-length": String(large.length) } });
    const response = await new SafeHttpClient().request(`${origin}/missing-mime`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
    assert.equal(response.access.status, "error"); assert.match(response.access.message, /response_too_large/);
    assert.equal(response.document, undefined);
  });

  await t.test("PDF magic permits octet-stream bytes through the real transport and isolated worker", async () => {
    pool.intercept({ path: "/portfolio" }).reply(200, large, { headers: { "content-type": "application/octet-stream", "content-length": String(large.length) } });
    const result = await new SafeHttpClient().request(`${origin}/portfolio`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
    assert.equal(result.access.status, "available", result.access.message);
    assert.equal(result.document?.contentType, "application/pdf");
    assert.equal(result.document?.headers["content-type"], "application/octet-stream", "The server's actual MIME remains original evidence");
    assert.equal(result.document?.body.length, large.length);
    assert.equal(createHash("sha256").update(result.document!.body).digest("hex"), createHash("sha256").update(large).digest("hex"));
    await assert.rejects(extractDocument({ bytes: large, mediaType: "application/pdf", limits: { maxBytes: MAX_DOCUMENT_BYTES } }), RangeError);
    const extracted = await extractDocument({ bytes: result.document!.body, mediaType: result.document!.contentType, documentMaxBytes: MAX_DOCUMENT_BYTES,
      limits: { maxPages: 1, maxTextCharacters: 1_000, timeoutMs: 15_000 } });
    assert.equal(extracted.pages.length, 1); assert.equal(extracted.status, "ready");
    assert.match(extracted.text, /Corporate portfolio/); assert.match(extracted.text, /not a construction permit/);
  });

  await t.test("archive allowance is explicit and PDF-only; uploads keep their former limits", async () => {
    await assert.rejects(storage.put(large), /30 МБ/);
    await assert.rejects(storage.put(large, "public"), /30 МБ/);
    await assert.rejects(importDocument({ bytes: large, mediaType: "application/pdf" }), /32 MiB/);
    const original = await storage.put(large, "private", { documentMaxBytes: large.length });
    assert.match(original.key, /^private\//); assert.equal(original.byteLength, large.length);
    const saved = await storage.get(original.key);
    assert.equal(createHash("sha256").update(saved).digest("hex"), original.hash);
    assert.equal((await stat(join(directory, original.key))).mode & 0o777, 0o600);
    const publicOriginal = await storage.put(large, "public", { documentMaxBytes: MAX_DOCUMENT_BYTES });
    assert.match(publicOriginal.key, /^public\//);
    assert.equal(createHash("sha256").update(await storage.get(publicOriginal.key)).digest("hex"), original.hash);
    const ordinary = await storage.put(Buffer.from("not PDF"), "private", { documentMaxBytes: 1 });
    assert.equal(ordinary.byteLength, 7, "Small non-PDF files retain the ordinary archive contract, not the PDF allowance");
  });

  await t.test("HTML, image and octet-stream impostors cannot borrow a document allowance", async () => {
    for (const [path, type] of [["/html", "text/html"], ["/image", "image/png"]]) {
      pool.intercept({ path }).reply(200, large, { headers: { "content-type": type! } });
      const response = await new SafeHttpClient().request(`${origin}${path}`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
      assert.equal(response.access.status, "error"); assert.match(response.access.message, /response_too_large/); assert.equal(response.document, undefined);
    }
    for (const [path, type] of [["/false-pdf", "application/pdf"], ["/false-binary", "application/octet-stream"], ["/false-binary-alias", "application/octetstream"]]) {
      pool.intercept({ path }).reply(200, "<html><title>Sign in</title></html>", { headers: { "content-type": type! } });
      const response = await new SafeHttpClient().request(`${origin}${path}`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
      assert.equal(response.access.status, "error"); assert.match(response.access.message, /invalid_document/); assert.equal(response.document, undefined);
    }
    await assert.rejects(extractDocument({ bytes: large, mediaType: "text/html", documentMaxBytes: MAX_DOCUMENT_BYTES }), RangeError);
    const binary = Buffer.alloc(31 * 1024 * 1024);
    await assert.rejects(storage.put(binary, "private", { documentMaxBytes: MAX_DOCUMENT_BYTES }), /30 МБ/);
  });

  await t.test("collector context preserves the independent document allowance without raising ordinary responses", async () => {
    const source = createSources().find(source => source.id === "project-documents")!;
    const context = createConnectorContext(source);
    pool.intercept({ path: "/collector-document" }).reply(200, large, { headers: { "content-type": "application/pdf" } });
    const document = await context.http!.request(`${origin}/collector-document`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
    assert.equal(document.access.status, "available", document.access.message); assert.equal(document.document?.body.length, large.length);
    pool.intercept({ path: "/collector-html" }).reply(200, "<html></html>", { headers: { "content-type": "text/html", "content-length": String(16 * 1024 * 1024 + 1) } });
    const html = await context.http!.request(`${origin}/collector-html`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
    assert.equal(html.access.status, "error"); assert.match(html.access.message, /response_too_large/);
  });

  await t.test("explicit lower bounds and the absolute 128-MiB ceiling are enforced", async () => {
    const small = pdfFixture("Bounded document");
    pool.intercept({ path: "/small-limit" }).reply(200, small, { headers: { "content-type": "application/pdf" } });
    const limited = await new SafeHttpClient().request(`${origin}/small-limit`, { documentMaxBytes: small.length - 1 });
    assert.match(limited.access.message, /response_too_large/);
    await assert.rejects(extractDocument({ bytes: small, mediaType: "application/pdf", documentMaxBytes: small.length - 1 }), RangeError);
    await assert.rejects(storage.put(small, "private", { documentMaxBytes: small.length - 1 }), /Файл должен/);
    pool.intercept({ path: "/absolute-ceiling" }).reply(200, "%PDF-1.4\n", { headers: { "content-type": "application/pdf", "content-length": String(MAX_DOCUMENT_BYTES + 1) } });
    const oversized = await new SafeHttpClient().request(`${origin}/absolute-ceiling`, { documentMaxBytes: MAX_DOCUMENT_BYTES * 2 });
    assert.match(oversized.access.message, /response_too_large/);
    // Rejected before decoding/copying/worker creation or disk I/O; no huge PDF fixture is generated.
    const overCeiling = new Uint8Array(MAX_DOCUMENT_BYTES + 1);
    overCeiling.set(Buffer.from("%PDF-1.4\n"));
    await assert.rejects(extractDocument({ bytes: overCeiling, mediaType: "application/pdf", documentMaxBytes: MAX_DOCUMENT_BYTES * 2 }), RangeError);
    await assert.rejects(storage.put(overCeiling, "private", { documentMaxBytes: MAX_DOCUMENT_BYTES * 2 }), /128 МБ/);
  });
  agent.assertNoPendingInterceptors();
});

test("public Drive normalization supports file shares, not other origins, folders or protected-workaround parameters", () => {
  assert.equal(googleDriveDownloadUrl(share), exported);
  assert.equal(googleDriveDownloadUrl("https://drive.google.com/open?id=AbCdEfGhIjKlMnOpQrStUvWxYz012345"), exported);
  assert.equal(googleDriveDownloadUrl(`${share}&resourcekey=public-resource-key`), `${exported}&resourcekey=public-resource-key`);
  assert.equal(googleDriveDownloadUrl(`${share}&confirm=secret&authuser=1`), exported, "No confirmation, session or login parameters are forwarded");
  for (const url of [share.replace("drive.google.com", "drive.google.com.attacker.org"), share.replace("https:", "http:"),
    share.replace("drive.google.com", "user:password@drive.google.com"), "https://drive.google.com/drive/folders/AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    "https://docs.google.com/document/d/AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit", "https://drive.google.com/open?id=one&id=two"]) {
    assert.equal(googleDriveDownloadUrl(url), undefined, url);
  }
});

test("document export redirects retain public DNS, exact-host and HTTPS protections", async t => {
  const { agent, lookups } = mockPublicHttp(t, { "private-relay.example.com": "10.0.0.7" });
  const redirects = [
    ["/private-address", "http://127.0.0.1/private.pdf", /unsafe_address/],
    ["/private-dns", "https://private-relay.example.com/private.pdf", /unsafe_dns/],
    ["/downgrade", "http://documents.example.com/document.pdf", /insecure_redirect/],
  ] as const;
  for (const [path, location, error] of redirects) {
    agent.get(origin).intercept({ path }).reply(303, "", { headers: { location } });
    const result = await new SafeHttpClient().request(`${origin}${path}`, { documentMaxBytes: MAX_DOCUMENT_BYTES });
    assert.equal(result.access.status, "error"); assert.match(result.access.message, error); assert.equal(result.document, undefined);
  }
  agent.get("https://drive.google.com").intercept({ path: "/uc?export=download&id=AbCdEfGhIjKlMnOpQrStUvWxYz012345" }).reply(303, "", {
    headers: { location: "https://drive.usercontent.google.com/download?id=AbCdEfGhIjKlMnOpQrStUvWxYz012345&export=download" },
  });
  const denied = await new SafeHttpClient().request(exported, { allowedHosts: ["drive.google.com"], documentMaxBytes: MAX_DOCUMENT_BYTES });
  assert.equal(denied.access.status, "error"); assert.match(denied.access.message, /unexpected_host/);
  assert.equal(lookups.includes("drive.usercontent.google.com"), false, "Document allowances never implicitly authorize another exact source host");
  assert.ok(lookups.includes("private-relay.example.com"));
  agent.assertNoPendingInterceptors();
});
