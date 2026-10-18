import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { ExtractDocumentInput } from "./types.js";

export function isXlsxDocument(input: Pick<ExtractDocumentInput, "mediaType" | "filename" | "sourceUrl">): boolean {
  return input.mediaType.split(";")[0]!.trim().toLowerCase() === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    /\.xlsx$/iu.test(input.filename ?? "") || /\.xlsx(?:$|[?#])/iu.test(input.sourceUrl ?? "");
}

interface XlsxRead {
  version: string;
  sheets: { name: string; rows: { number: number; text: string }[] }[];
  warnings: string[];
}

export async function readXlsx(input: ExtractDocumentInput, maxSheets: number, maxCharacters: number): Promise<XlsxRead> {
  input.signal?.throwIfAborted();
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const child = spawn(process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
    ["-I", "-B", resolve(root, "packages/connectors/xlsx_extract.py"), String(maxSheets), String(maxCharacters)],
    { shell: false, stdio: ["pipe", "pipe", "pipe"] });
  const { promise, resolve: complete, reject } = Promise.withResolvers<XlsxRead>();
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = "";
  let failure: Error | undefined;
  const stop = (error: Error) => { failure ??= error; child.kill("SIGKILL"); };
  const abort = () => stop(new Error("XLSX extraction aborted"));
  input.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => stop(new Error("XLSX extraction time limit reached")), Math.max(1, Math.min(60_000, input.limits?.timeoutMs ?? 60_000)));
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) stop(new Error("XLSX extraction output limit reached"));
    else chunks.push(chunk);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  child.stdin.on("error", () => { /* Early exit is reported by close/error. */ });
  child.on("error", error => { failure ??= error; });
  child.on("close", code => {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
    if (failure) { reject(failure); return; }
    if (code !== 0) {
      reject(new Error(`XLSX reader exited ${code}: ${stderr}. Requires packages/connectors/requirements.txt in HTML_PYTHON_EXECUTABLE or .eve/html-venv.`));
      return;
    }
    try { complete(JSON.parse(Buffer.concat(chunks).toString("utf8")) as XlsxRead); }
    catch { reject(new Error("XLSX reader returned invalid JSON")); }
  });
  child.stdin.end(input.bytes);
  if (input.signal?.aborted) abort();
  return promise;
}
