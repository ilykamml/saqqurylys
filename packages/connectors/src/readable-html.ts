import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { loadBuffer } from "cheerio";

export interface ReadableHtml {
  version: string;
  metadata: Record<string, string>;
  blocks: { text: string; tag: string; locator: string }[];
  warnings: string[];
}

const root = process.env.SAQ_ROOT_DIR || process.cwd();
const setup = "Create .eve/html-venv with python3 -m venv .eve/html-venv, then .eve/html-venv/bin/python -m pip install -r packages/connectors/requirements.txt; or set HTML_PYTHON_EXECUTABLE to an environment with those pinned requirements.";
// Normalization and material capture share acquired bytes, not target-dependent projections.
const results = new WeakMap<Uint8Array, Map<string, Promise<ReadableHtml>>>();

export function readableHtml(bytes: Uint8Array, url: string): Promise<ReadableHtml> {
  let byUrl = results.get(bytes);
  if (!byUrl) { byUrl = new Map(); results.set(bytes, byUrl); }
  let result = byUrl.get(url);
  if (!result) {
    result = run(bytes, url);
    byUrl.set(url, result);
  }
  return result;
}

async function run(bytes: Uint8Array, url: string): Promise<ReadableHtml> {
  const { promise, resolve: complete, reject } = Promise.withResolvers<ReadableHtml>();
  const child = spawn(process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
    ["-I", resolve(root, "packages/connectors/html_extract.py"), url], { shell: false, stdio: ["pipe", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = "";
  let failure: Error | undefined;
  const stop = (error: Error) => { failure ??= error; child.kill("SIGKILL"); };
  const timer = setTimeout(() => stop(new Error("Trafilatura extraction exceeded 60 seconds")), 60_000);
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) stop(new Error("Trafilatura output exceeded 32 MiB"));
    else chunks.push(chunk);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  child.stdin.on("error", () => { /* Early exit is reported by error/close, not an unhandled EPIPE. */ });
  child.on("error", (error: NodeJS.ErrnoException) => {
    failure ??= error.code === "ENOENT" ? new Error(`HTML_EXTRACTION_DEPENDENCY_MISSING: ${setup}`) : error;
  });
  child.on("close", code => {
    clearTimeout(timer);
    if (failure) { reject(failure); return; }
    if (code !== 0) { reject(new Error(`HTML_EXTRACTION_FAILED: Python exited ${code}. ${stderr.includes("ModuleNotFoundError") ? setup : stderr}`)); return; }
    try { complete({ ...JSON.parse(Buffer.concat(chunks).toString("utf8")) as Omit<ReadableHtml, "warnings">, warnings: [] }); }
    catch { reject(new Error("HTML_EXTRACTION_FAILED: Trafilatura returned unreadable JSON")); }
  });
  // HTML5 tree construction keeps fragment content out of an unclosed implicit head.
  // This changes only parser input; acquired bytes remain the immutable capture.
  child.stdin.end(loadBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { encoding: { defaultEncoding: "utf-8" } }).html());
  try { return await promise; }
  catch (error) {
    // No hand-written scraper substitutes a successful result when the library is unavailable.
    return { version: "unavailable", metadata: {}, blocks: [], warnings: [error instanceof Error ? error.message : String(error)] };
  }
}
