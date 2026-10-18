import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { detectLanguage, extractDocument } from "./extraction.js";
import { sha256 } from "./hash.js";
import type { DocumentExtraction, FetchedDocument, Provenance } from "./types.js";
import { isXlsxDocument } from "./xlsx.js";
import { responseFilename } from "./http.js";

interface ArchiveMember {
  index: number;
  path: string;
  status: string;
  reason?: string;
  sha256?: string;
  byteLength?: number;
  mediaType?: string;
  body?: string;
  locator?: string;
  pageStart?: number;
  pageCount?: number;
  textCharacters?: number;
}
interface ArchiveRead { members: ArchiveMember[]; warnings: string[]; complete: boolean }

export function isArchiveDocument(document: FetchedDocument): boolean {
  if (isXlsxDocument({ mediaType: document.contentType, filename: responseFilename(document.headers["content-disposition"]) ?? document.filename, sourceUrl: document.url })) return false;
  const prefix = Buffer.from(document.body.buffer, document.body.byteOffset, Math.min(8, document.body.byteLength));
  return prefix.subarray(0, 7).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])) ||
    prefix.equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])) ||
    /^application\/(?:x-rar(?:-compressed)?|vnd\.rar|rar|zip|x-zip-compressed)$/i.test(document.contentType.split(";")[0]!) ||
    prefix.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
}

async function readArchive(bytes: Uint8Array, signal: AbortSignal): Promise<ArchiveRead> {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > 16 * 1024 * 1024) throw new RangeError("Archive input exceeds 16 MiB or is empty");
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const child = spawn(process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
    ["-I", "-B", resolve(root, "packages/connectors/archive_extract.py")], { shell: false, stdio: ["pipe", "pipe", "pipe"] });
  const { promise, resolve: complete, reject } = Promise.withResolvers<ArchiveRead>();
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = "";
  let failure: Error | undefined;
  const stop = (error: Error) => { failure ??= error; child.kill("SIGKILL"); };
  const abort = () => stop(new Error("Archive extraction aborted or exceeded total time budget"));
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => stop(new Error("Archive reading exceeded 60 seconds")), 60_000);
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 92 * 1024 * 1024) stop(new Error("Archive reader output limit reached"));
    else chunks.push(chunk);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  child.stdin.on("error", () => { /* Early exit is reported by close/error. */ });
  child.on("error", error => { failure ??= error; });
  child.on("close", code => {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (failure) { reject(failure); return; }
    if (code !== 0) {
      reject(new Error(`Archive reader exited ${code}: ${stderr}. Requires libarchive.so and libarchive-c from packages/connectors/requirements.txt in HTML_PYTHON_EXECUTABLE or .eve/html-venv.`));
      return;
    }
    try { complete(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ArchiveRead); }
    catch { reject(new Error("Archive reader returned invalid JSON")); }
  });
  child.stdin.end(bytes);
  if (signal.aborted) abort();
  return promise;
}

/** One normalized aggregate, with member-qualified locators and no invented download URLs. */
export async function extractArchiveDocument(document: FetchedDocument, signal?: AbortSignal) {
  const parentHash = sha256(document.body);
  const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);
  let result: ArchiveRead;
  try { result = await readArchive(document.body, boundedSignal); }
  catch (error) {
    signal?.throwIfAborted();
    result = { members: [], complete: false, warnings: [error instanceof Error ? error.message : String(error)] };
  }
  const extraction: DocumentExtraction = { status: "partial", text: "", pages: [], needsOcrPages: [], language: "unknown",
    parserVersion: "libarchive-documents-2", warnings: [...result.warnings] };
  const provenance: Provenance[] = [];
  let characters = 0;
  const texts: string[] = [];
  for (const member of result.members) {
    const body = member.body;
    delete member.body;
    const locator = `archive:${parentHash}:entry:${member.index}:${encodeURIComponent(member.path)}${member.sha256 ? `:sha256:${member.sha256}` : ""}`;
    member.locator = locator;
    if (member.status === "directory") continue;
    provenance.push({ sourceUrl: document.url, locator });
    if (member.status !== "read" || !body || !member.mediaType) { result.complete = false; continue; }
    if (extraction.pages.length >= 250 || characters >= 4_000_000 || boundedSignal.aborted) {
      member.status = "budget_limited";
      member.reason = "Aggregate page, text or time budget reached";
      result.complete = false;
      continue;
    }
    try {
      const extracted = await extractDocument({ bytes: Buffer.from(body, "base64"), mediaType: member.mediaType, filename: member.path,
        sourceUrl: document.url, signal: boundedSignal,
        limits: { maxPages: 250 - extraction.pages.length, maxTextCharacters: 4_000_000 - characters } });
      member.status = extracted.status;
      member.pageStart = extraction.pages.length + 1;
      member.pageCount = extracted.pages.length;
      member.textCharacters = extracted.text.length;
      if (extracted.status !== "ready") result.complete = false;
      extraction.warnings.push(...extracted.warnings.map(warning => `${member.path}: ${warning}`));
      const offset = extraction.pages.length;
      extraction.needsOcrPages.push(...extracted.needsOcrPages.map(page => page + offset));
      extraction.pages.push(...extracted.pages.map((page, index) => ({ ...page, number: offset + index + 1,
        fragments: page.fragments.map(fragment => ({ ...fragment, locator: `${locator}:page:${page.number}:${fragment.locator ?? "text"}` })) })));
      characters += extracted.text.length;
      if (extracted.text) texts.push(extracted.text);
    } catch (error) {
      signal?.throwIfAborted();
      member.status = "unreadable";
      member.reason = error instanceof Error ? error.message : String(error);
      result.complete = false;
    }
  }
  for (const member of result.members) {
    if (!["ready", "directory"].includes(member.status)) extraction.warnings.push(`${member.path}: ${member.status}${member.reason ? ` — ${member.reason}` : ""}`);
  }
  extraction.text = texts.join("\n\f\n");
  extraction.language = detectLanguage(extraction.text);
  extraction.status = result.complete && !!extraction.text ? "ready" : "partial";
  if (!result.members.length) extraction.warnings.push("Archive contains no readable member inventory; original archive retained, contents not established.");
  return { extraction, provenance, archive: { sourceUrl: document.url, sha256: parentHash, byteLength: document.body.length,
    complete: result.complete && extraction.status === "ready", members: result.members,
    limits: { maxInputBytes: 16 * 1024 * 1024, maxMemberBytes: 32 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
      maxEntries: 64, maxPathDepth: 12, nestedArchiveDepth: 0, maxPages: 250, maxTextCharacters: 4_000_000, timeoutMs: 120_000 } } };
}
