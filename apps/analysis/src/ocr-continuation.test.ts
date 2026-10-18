import assert from "node:assert/strict";
import test from "node:test";
import { preprocessDocument } from "./preprocess.js";
import type { PreprocessedDocument, PreviousDocumentExtraction } from "./preprocess.js";
import type { OcrEngine, OcrPage } from "./ocr.js";

// Authored blank PDF: exercise real extraction without binaries, providers or storage.
function blankPdf(count: number, nativeText?: string): Buffer {
  const content = nativeText === undefined ? null : `BT /F1 12 Tf 20 20 Td (${nativeText}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, index) => `${index + 3} 0 R`).join(" ")}] /Count ${count} >>`,
    ...Array.from({ length: count }, () => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources ${content === null ? "<< >>" : `<< /Font << /F1 ${count + 3} 0 R >> >>`} ${content === null ? "" : `/Contents ${count + 4} 0 R`} >>`),
    ...(content === null ? [] : ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`])];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  return Buffer.from(`${pdf}xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
}

const imageInput = { bytes: Buffer.from("isolated-image-fixture"), mediaType: "image/png", materialId: "fixture", sourceVersionId: "fixture-version" };
function continuation(result: PreprocessedDocument) {
  return { ...result.extraction, ocrAttemptedPages: result.ocrAttemptedPages, ocrFailures: result.ocrFailures };
}
function readPages(numbers: number[]): OcrPage[] {
  return numbers.map(number => ({ number, text: `Authored OCR fixture page ${number}`, fragments: [] }));
}

test("failed OCR with no pages stops after three failures and retains its reason", async () => {
  let calls = 0;
  const engine: OcrEngine = { id: "fixture", async extract() {
    calls++;
    return { status: "failed", pages: [], parserVersion: this.id, warnings: [], message: "pdftoppm time limit exceeded" };
  } };
  let previousExtraction: PreviousDocumentExtraction | undefined;
  for (let run = 0; run < 5; run++) {
    const result = await preprocessDocument({ ...imageInput, previousExtraction }, engine);
    previousExtraction = continuation(result);
    assert.equal(result.configurationIssue, null);
    assert.equal(result.extraction.status, "partial");
    assert.deepEqual(result.extraction.needsOcrPages, [1]);
    assert.match(result.ocrFailureIssue!, /pdftoppm time limit exceeded/);
    assert.deepEqual(result.ocrAttemptedPages, []);
    if (run >= 2) {
      assert.deepEqual(result.ocrPendingPages, []);
      assert.match(result.ocrFailureIssue!, /3\/3.*лимит исчерпан/);
      assert.ok(result.extraction.warnings.some(warning => warning.includes("pdftoppm time limit exceeded")));
    }
  }
  assert.equal(calls, 3);
});

test("two normal OCR batches advance without re-reading successful pages", async () => {
  const calls: number[][] = [];
  const engine: OcrEngine = { id: "fixture", async extract(input) {
    calls.push(input.pageNumbers);
    return { status: "ready", pages: readPages(input.pageNumbers), parserVersion: this.id, warnings: [] };
  } };
  const input = { bytes: blankPdf(4), mediaType: "application/pdf", materialId: "fixture", sourceVersionId: "fixture-version", ocrMaxPages: 2 };
  const first = await preprocessDocument(input, engine);
  assert.deepEqual(first.ocrPendingPages, [3, 4]);
  const second = await preprocessDocument({ ...input, previousExtraction: continuation(first) }, engine);
  assert.deepEqual(calls, [[1, 2], [3, 4]]);
  assert.deepEqual(second.ocrPendingPages, []);
  assert.deepEqual(second.extraction.needsOcrPages, []);
  assert.equal(second.extraction.pages[0]!.text, first.extraction.pages[0]!.text);
  assert.equal(second.evidence.length, 4);
});

test("a failing page neither consumes untouched pages' budgets nor loses an earlier success", async () => {
  const calls: number[][] = [];
  const engine: OcrEngine = { id: "fixture", async extract(input) {
    calls.push(input.pageNumbers);
    if (calls.length <= 3) return { status: "failed", pages: calls.length === 1 ? readPages([1]) : [],
      parserVersion: this.id, warnings: [], message: "tesseract time limit exceeded", failedPageNumber: 2 };
    return { status: "ready", pages: readPages(input.pageNumbers), parserVersion: this.id, warnings: [] };
  } };
  const input = { bytes: blankPdf(4), mediaType: "application/pdf", materialId: "fixture", sourceVersionId: "fixture-version", ocrMaxPages: 2 };
  let previousExtraction: PreviousDocumentExtraction | undefined;
  let result: PreprocessedDocument;
  for (let run = 0; run < 4; run++) {
    result = await preprocessDocument({ ...input, previousExtraction }, engine);
    previousExtraction = continuation(result);
    assert.equal(result.extraction.pages[0]!.text, "Authored OCR fixture page 1");
  }
  assert.deepEqual(calls, [[1, 2], [2, 3], [2, 3], [3, 4]]);
  assert.deepEqual(result!.ocrFailures, [{ page: 2, attempts: 3, message: "tesseract time limit exceeded" }]);
  assert.deepEqual(result!.ocrPendingPages, []);
  assert.deepEqual(result!.extraction.needsOcrPages, [2]);
  assert.equal(result!.extraction.status, "partial");
  assert.deepEqual(result!.ocrAttemptedPages, [1, 3, 4]);
});

test("missing configuration consumes no failure budget; a successful image is reused", async () => {
  let previousExtraction: PreviousDocumentExtraction | undefined;
  const unavailable: OcrEngine = { id: "fixture", async extract() {
    return { status: "needs_configuration", pages: [], parserVersion: this.id, warnings: [], message: "Install OCR languages" };
  } };
  for (let run = 0; run < 4; run++) {
    const result = await preprocessDocument({ ...imageInput, previousExtraction }, unavailable);
    assert.equal(result.configurationIssue, "Install OCR languages");
    assert.deepEqual(result.ocrFailures, []);
    assert.deepEqual(result.ocrPendingPages, [1]);
    previousExtraction = continuation(result);
  }
  let calls = 0;
  const ready: OcrEngine = { id: "fixture", async extract(input) {
    calls++;
    return { status: "ready", pages: readPages(input.pageNumbers), parserVersion: this.id, warnings: [] };
  } };
  const success = await preprocessDocument({ ...imageInput, previousExtraction }, ready);
  const reused = await preprocessDocument({ ...imageInput, previousExtraction: continuation(success) }, ready);
  assert.equal(calls, 1);
  assert.deepEqual(reused.extraction.needsOcrPages, []);
  assert.equal(reused.extraction.text, success.extraction.text);
});

test("fresh and retained OCR preserve native source text, exact offsets and bounds without duplicates", async () => {
  const input = { bytes: blankPdf(1, "2026"), mediaType: "application/pdf", materialId: "fixture", sourceVersionId: "fixture-version" };
  const savedPage: OcrPage = { number: 1, text: "West\n", width: 600, height: 400,
    fragments: [{ text: "West", start: 0, end: 4, bounds: [40, 60, 80, 20] }] };
  let calls = 0;
  const engine: OcrEngine = { id: "fixture", async extract() {
    calls++;
    return { status: "ready", pages: [savedPage], parserVersion: this.id, warnings: [] };
  } };
  const fresh = await preprocessDocument(input, engine);
  const retained = await preprocessDocument({ ...input, previousExtraction: {
    pages: [savedPage], needsOcrPages: [], ocrAttemptedPages: [1],
  } }, engine);
  const repeated = await preprocessDocument({ ...input, previousExtraction: continuation(fresh) }, engine);
  assert.equal(calls, 1);
  assert.deepEqual(retained.extraction.pages, fresh.extraction.pages);
  assert.deepEqual(repeated.extraction.pages, fresh.extraction.pages);
  const page = fresh.extraction.pages[0]!;
  assert.equal(page.text, "West\n2026");
  assert.deepEqual([page.width, page.height], [300, 200]);
  assert.deepEqual(page.fragments.find(fragment => fragment.text === "West")!.bounds, [20, 30, 40, 10]);
  const native = page.fragments.find(fragment => fragment.text === "2026")!;
  assert.ok(native.bounds);
  assert.equal(native.locator, `page:1:text:${native.start}-${native.end}`);
  assert.equal(page.fragments.filter(fragment => fragment.text === "2026").length, 1);
  for (const fragment of page.fragments) assert.equal(page.text.slice(fragment.start, fragment.end), fragment.text);
  assert.equal(fresh.evidence[0]!.text, page.text);
});
