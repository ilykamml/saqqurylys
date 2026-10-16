import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSources } from "../../domain/src/sources.js";
import { prepareSourcePublication } from "../../db/src/publication.js";
import { capturePublicDocumentPermission, publicDocumentPermission } from "./public-documents.js";
import { pdfFixture } from "./test-support/pdf.js";
import { getAdapter } from "./registry.js";
import type { FetchedDocument, NormalizedSourceRecord } from "./types.js";

function fixture(url = "https://www.gov.kz/uploads/public-notice.pdf") {
  const text = "Public construction monitoring notice.";
  const body = pdfFixture(text);
  const hash = createHash("sha256").update(body).digest("hex");
  const document: FetchedDocument = { body, url, requestedUrl: url, contentType: "application/pdf", fetchedAt: "2026-01-02T03:04:05Z", status: 200, headers: {} };
  const normalized: NormalizedSourceRecord = { sourceId: "gov-publications", externalId: url, url, title: "Public notice.pdf", kind: "document", fetchedAt: document.fetchedAt,
    rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: "public-document-fixture", text,
    pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "page:1" }] }], extractionStatus: "ready", dates: [], participants: [], geometries: [], provenance: [], warnings: [],
    metadata: { requestedUrl: url, finalUrl: url, publicDisplayPermitted: false } };
  return { document, normalized };
}

test("an anonymous official PDF has its own byte-bound permission without opening source HTML", () => {
  const { document, normalized } = fixture();
  const source = createSources().find(source => source.id === normalized.sourceId)!;
  source.enabled = true;
  source.config.publicDisplay = false;
  source.config.publicFacts = false;
  source.config.publicQuotations = false;
  normalized.metadata.publicDocument = capturePublicDocumentPermission(normalized, document);
  const publication = prepareSourcePublication(source, normalized, document);
  assert.equal(publication?.textOnly, false);
  assert.equal(publication?.text, normalized.text);
  assert.equal(prepareSourcePublication(source, normalized, { ...document, contentType: "application/octet-stream" })?.textOnly, false);
  assert.equal(prepareSourcePublication(source, normalized), null);
  assert.equal(prepareSourcePublication(source, normalized, { ...document, body: pdfFixture("Different bytes") }), null);
  assert.equal(prepareSourcePublication(source, { ...normalized, kind: "news" }, document), null);
  source.config.publicDocuments = false;
  assert.equal(prepareSourcePublication(source, normalized, document), null);
  source.config.publicDocuments = true;
  source.enabled = false;
  assert.equal(prepareSourcePublication(source, normalized, document), null);
});

test("a brochure needs a confirmed linking project site, and domain withdrawal invalidates the saved permission", () => {
  const { document, normalized } = fixture("https://drive.google.com/uc?export=download&id=PublicBrochure");
  normalized.title = "Каталог проекта.pdf";
  const incoming = { sourceUrl: "https://builder.example.com/project", locator: "html:document-link:4", quote: "СКАЧАТЬ БУКЛЕТ" };
  assert.equal(capturePublicDocumentPermission(normalized, document, { confirmedDomains: [] }, incoming), undefined);
  assert.equal(capturePublicDocumentPermission(normalized, document, { confirmedDomains: ["builder.example.com"] }), undefined);
  normalized.metadata.publicDocument = capturePublicDocumentPermission(normalized, document, { confirmedDomains: ["builder.example.com"] }, incoming);
  assert.equal(capturePublicDocumentPermission({ ...normalized, extractionStatus: "partial" }, document, { confirmedDomains: ["builder.example.com"] }, incoming)?.kind, "project_brochure",
    "Incomplete OCR does not hide a verified public marketing brochure's original");
  assert.equal(publicDocumentPermission(normalized.metadata, normalized.rawHash, document.contentType, normalized.url, ["builder.example.com"])?.kind, "project_brochure");
  assert.equal(publicDocumentPermission(normalized.metadata, normalized.rawHash, document.contentType, normalized.url, []), undefined);
  assert.equal(publicDocumentPermission(normalized.metadata, normalized.rawHash, "text/html", normalized.url, ["builder.example.com"]), undefined);
  assert.equal(publicDocumentPermission(normalized.metadata, normalized.rawHash, document.contentType, "https://other.example.com/document.pdf", ["builder.example.com"]), undefined);
  normalized.metadata.publicDocument = { kind: "project_brochure", anonymous: true, provenance: { ...incoming, locator: "search:result" } };
  assert.equal(publicDocumentPermission(normalized.metadata, normalized.rawHash, document.contentType, normalized.url, ["builder.example.com"]), undefined);
});

test("public PDF permission cannot originate from uploads, credentials, personal documents or non-public URLs", () => {
  for (const url of ["https://www.gov.kz/account/document.pdf", "https://www.gov.kz/document.pdf?token=secret", "https://127.0.0.1/document.pdf", "https://www.gov.kz.evil.example/document.pdf"]) {
    const { normalized, document } = fixture(url);
    assert.equal(capturePublicDocumentPermission(normalized, document), undefined);
  }
  const { normalized, document } = fixture();
  assert.equal(capturePublicDocumentPermission(normalized, document, { credentials: { cookie: "private-session" } }), undefined);
  assert.equal(capturePublicDocumentPermission(normalized, { ...document, status: 403 }), undefined);
  assert.equal(capturePublicDocumentPermission(normalized, { ...document, body: Buffer.from("HTML login page"), contentType: "text/html" }), undefined);
  for (const changes of [{ sourceId: "document-import" }, { metadata: { ...normalized.metadata, transport: "manual_import" } }, { metadata: { ...normalized.metadata, private: true } }, { text: "ИИН 990101123456" }]) {
    assert.equal(capturePublicDocumentPermission({ ...normalized, ...changes }, document), undefined);
  }
});

test("ordinary PDF normalization reuses the saved incoming link instead of requiring another provenance entity", async () => {
  const { normalized, document } = fixture("https://files.example.com/project-brochure.pdf");
  const adapter = getAdapter("project-documents");
  const context = { confirmedDomains: ["builder.example.com"] };
  const result = await adapter.normalize({ access: { status: "available", message: "Authored anonymous PDF transport", checkedAt: document.fetchedAt },
    record: { externalId: "public-brochure-fixture", url: document.url, kind: "document",
      data: { discoveredOn: "https://builder.example.com/project", linkLocator: "html:a:7", linkText: "СКАЧАТЬ БУКЛЕТ" } }, document }, context);
  assert.equal(result.kind, "document");
  assert.equal(publicDocumentPermission(result.metadata, result.rawHash, "application/pdf", result.url, context.confirmedDomains)?.kind, "project_brochure");
  assert.equal(result.rawHash, normalized.rawHash);
});
