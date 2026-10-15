import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface OcrPage { number: number; text: string; width?: number; height?: number; fragments: { text: string; start: number; end: number; bounds?: [number, number, number, number] }[]; }
export type OcrResult = { status: "ready" | "partial"; pages: OcrPage[]; parserVersion: string; warnings: string[] } | { status: "needs_configuration" | "failed"; pages: OcrPage[]; parserVersion: string; warnings: string[]; message: string };
export interface OcrEngine {
  readonly id: string;
  extract(input: { bytes: Uint8Array; mediaType: string; pageNumbers: number[]; signal?: AbortSignal; maxDurationMs?: number }): Promise<OcrResult>;
}

async function runBinary(binary: string, args: string[], options: { cwd: string; signal?: AbortSignal; timeoutMs: number; maxBytes?: number }): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(binary, args, { cwd: options.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_ENV: "production", LANG: "C.UTF-8", OMP_THREAD_LIMIT: "1" } });
  let stdout = ""; let stderr = ""; let failure: Error | null = null;
  const stop = (reason: Error) => { failure = reason; child.kill("SIGKILL"); };
  const abort = () => stop(new Error("OCR cancelled"));
  const timer = setTimeout(() => stop(new Error("OCR time limit exceeded")), options.timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (data: string) => {
    stdout += data;
    if (Buffer.byteLength(stdout) > (options.maxBytes ?? 3_000_000)) stop(new Error("OCR output limit exceeded"));
  });
  child.stderr.on("data", (data: string) => { stderr = (stderr + data).slice(-16_000); });
  child.on("error", (error) => { failure = error; });
  child.on("close", (code) => {
    clearTimeout(timer); options.signal?.removeEventListener("abort", abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error(`${binary} failed (${code}): ${stderr.slice(0, 800)}`));
    else resolve(stdout);
  });
  if (options.signal?.aborted) abort();
  return promise;
}

/** Fixed binaries and fixed arguments only. The model cannot run processes or select paths. */
export class TesseractOcrEngine implements OcrEngine {
  readonly id = "tesseract-rus-kaz-1";
  async extract(input: { bytes: Uint8Array; mediaType: string; pageNumbers: number[]; signal?: AbortSignal; maxDurationMs?: number }): Promise<OcrResult> {
    if (input.bytes.byteLength > 25 * 1024 * 1024) return { status: "failed", pages: [], parserVersion: this.id, warnings: [], message: "OCR file exceeds 25 MiB" };
    const pages = [...new Set(input.pageNumbers)].sort((a, b) => a - b);
    if (pages.length > 20 || pages.some((page) => !Number.isInteger(page) || page < 1 || page > 500)) return { status: "failed", pages: [], parserVersion: this.id, warnings: [], message: "OCR accepts at most 20 requested pages numbered 1 through 500" };
    const directory = await mkdtemp(join(tmpdir(), "saq-ocr-"));
    const results: OcrPage[] = [];
    const deadline = Date.now() + Math.min(180_000, Math.max(1_000, input.maxDurationMs ?? 120_000));
    try {
      if (!["application/pdf", "image/png", "image/jpeg", "image/tiff"].includes(input.mediaType)) throw new Error("OCR supports PDF, PNG, JPEG and TIFF only");
      const original = join(directory, input.mediaType === "application/pdf" ? "document.pdf" : "document.image");
      await writeFile(original, input.bytes, { mode: 0o600 });
      for (const number of pages) {
        input.signal?.throwIfAborted();
        if (Date.now() >= deadline) throw new Error("OCR time limit exceeded");
        let image = original;
        if (input.mediaType === "application/pdf") {
          const prefix = join(directory, `page-${number}`);
          await runBinary("pdftoppm", ["-f", String(number), "-l", String(number), "-singlefile", "-scale-to", "2400", "-png", original, prefix], { cwd: directory, signal: input.signal, timeoutMs: Math.min(30_000, deadline - Date.now()), maxBytes: 20_000 });
          image = `${prefix}.png`;
        }
        const tsv = await runBinary("tesseract", [image, "stdout", "-l", "rus+kaz", "--psm", "3", "tsv"], { cwd: directory, signal: input.signal, timeoutMs: Math.min(45_000, deadline - Date.now()) });
        const lines: { key: string; words: string[]; left: number; top: number; right: number; bottom: number }[] = [];
        let pageWidth: number | undefined;
        let pageHeight: number | undefined;
        for (const row of tsv.split("\n").slice(1)) {
          const columns = row.split("\t");
          if (columns[0] === "1") {
            const width = Number(columns[8]); const height = Number(columns[9]);
            if (width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)) { pageWidth = width; pageHeight = height; }
            continue;
          }
          if (columns[0] !== "5") continue;
          const word = columns.slice(11).join("\t").trim();
          if (!word) continue;
          const left = Number(columns[6]); const top = Number(columns[7]); const width = Number(columns[8]); const height = Number(columns[9]);
          if (![left, top, width, height].every(Number.isFinite)) continue;
          const key = columns.slice(1, 5).join(":");
          let line = lines.at(-1);
          if (!line || line.key !== key) { line = { key, words: [], left, top, right: left + width, bottom: top + height }; lines.push(line); }
          line.words.push(word); line.left = Math.min(line.left, left); line.top = Math.min(line.top, top); line.right = Math.max(line.right, left + width); line.bottom = Math.max(line.bottom, top + height);
        }
        let text = "";
        const fragments: OcrPage["fragments"] = [];
        for (const line of lines) {
          const value = line.words.join(" "); const start = text.length;
          text += value;
          fragments.push({ text: value, start, end: text.length, bounds: [line.left, line.top, line.right, line.bottom] });
          text += "\n";
        }
        results.push({ number, text, width: pageWidth, height: pageHeight, fragments });
      }
      const empty = results.filter((page) => !page.text.trim()).map((page) => page.number);
      return { status: empty.length ? "partial" : "ready", pages: results, parserVersion: this.id, warnings: empty.length ? [`OCR не прочитал страницы: ${empty.join(", ")}. Отсутствие текста не доказывает отсутствие условия.`] : [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "OCR failed";
      const needsConfiguration = /ENOENT|Error opening data file|Failed loading language|couldn.t load any languages/i.test(message);
      return { status: needsConfiguration ? "needs_configuration" : "failed", pages: results, parserVersion: this.id, warnings: ["Недоступные страницы нельзя считать проверенными."], message: needsConfiguration ? "Нужны poppler-utils, tesseract-ocr, tesseract-ocr-rus и tesseract-ocr-kaz." : message };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
}
