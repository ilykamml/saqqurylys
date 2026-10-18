import { parentPort, workerData } from "node:worker_threads";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const { bytes, maxPages, maxTextCharacters } = workerData;
const normalize = (value) => value.normalize("NFC").replace(/\u00ad/g, "").replace(/[\u200b-\u200d\ufeff]/g, "");
const task = getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false,
  disableFontFace: true, useWorkerFetch: false, enableXfa: false, stopAtErrors: true,
  maxImageSize: 0, useWasm: false, verbosity: 0 });
let pdf;
try {
  pdf = await task.promise;
  const pages = [];
  const warnings = [];
  const needsOcrPages = [];
  let characters = 0;
  let limited = false;
  if (pdf.numPages > maxPages) warnings.push(`PDF has ${pdf.numPages} pages; only the first ${maxPages} were extracted`);
  for (let number = 1; number <= Math.min(pdf.numPages, maxPages); number += 1) {
    let page;
    let viewport;
    const fragments = [];
    let text = "";
    let previous;
    try {
      page = await pdf.getPage(number);
      viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
      for (const item of content.items) {
        if (!("str" in item) || !item.str) continue;
        const value = normalize(item.str);
        const x = item.transform[4];
        const y = viewport.height - item.transform[5] - Math.abs(item.height);
        const bounds = [x, y, Math.abs(item.width), Math.abs(item.height)];
        // PDF.js emits zero-height whitespace items. Their top edge is not a new baseline.
        const baseline = item.transform[5];
        const newLine = previous && (Math.abs(previous.baseline - baseline) > Math.max(2, Math.abs(item.height) * 0.6) || x < previous.x - 2);
        // Separate words by their actual horizontal gap, not by PDF font-run
        // boundaries: a single printed word may contain several adjacent items.
        const wordGap = previous && x - previous.endX > Math.max(0.5, Math.abs(item.height) * 0.12);
        const separator = text ? newLine && !text.endsWith("\n") ? "\n"
          : wordGap && !/\s$/.test(text) && !/^\s/.test(value) ? " " : "" : "";
        if (characters + text.length + separator.length + value.length > maxTextCharacters) { limited = true; break; }
        text += separator;
        const start = text.length;
        text += value;
        fragments.push({ text: value, start, end: text.length, bounds, locator: `page:${number}:text:${start}-${text.length}` });
        if (item.hasEOL && !text.endsWith("\n")) text += "\n";
        previous = { x, baseline, endX: x + Math.abs(item.width) };
      }
      const visible = text.replace(/\s/g, "");
      const damaged = (text.match(/\ufffd/g) ?? []).length;
      if (visible.length < 12 || damaged > Math.max(3, visible.length * 0.02)) {
        needsOcrPages.push(number);
        warnings.push(`Page ${number} has missing or damaged text; OCR is required before absence claims`);
      }
    } catch (error) {
      needsOcrPages.push(number);
      warnings.push(`Page ${number} text extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    pages.push({ number, text, ...(viewport ? { width: viewport.width, height: viewport.height } : {}), fragments });
    characters += text.length;
    page?.cleanup();
    if (limited) { warnings.push("PDF text character limit reached"); break; }
  }
  parentPort.postMessage({ pages, needsOcrPages, warnings, totalPages: pdf.numPages, limited });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
} finally {
  await task.destroy();
}
