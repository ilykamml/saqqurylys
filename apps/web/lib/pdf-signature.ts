import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = process.cwd();
const python = join(root, ".eve", "pdf-signature-venv", "bin", "python");
const helper = join(root, "packages", "pdf-signature", "pdf_signature.py");
const storage = resolve(process.env.STORAGE_DIR || "./storage");
const signingDir = join(storage, "private", "pdf-signing");
const certificate = join(signingDir, "service-cert.pem");
const privateKey = join(signingDir, "service-key.pem");

export class PdfSignatureServiceError extends Error {
  constructor(message = "PDF signing or verification service is unavailable") { super(message); this.name = "PdfSignatureServiceError"; }
}

function runHelper(args: string[]): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const child = spawn(python, [helper, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const stdout: Buffer[] = [];
  let stdoutSize = 0;
  let stderrSize = 0;
  let failed = false;
  child.stdout.on("data", (part: Buffer) => {
    stdoutSize += part.byteLength;
    if (stdoutSize > 1024 * 1024) {
      failed = true;
      child.kill();
      return;
    }
    stdout.push(part);
  });
  child.stderr.on("data", (part: Buffer) => {
    stderrSize += part.byteLength;
    if (stderrSize > 64 * 1024) {
      failed = true;
      child.kill();
    }
  });
  child.once("error", () => reject(new PdfSignatureServiceError()));
  child.once("close", code => {
    if (failed || code !== 0) reject(new PdfSignatureServiceError());
    else resolve(Buffer.concat(stdout, stdoutSize));
  });
  return promise;
}

async function withPdfFile<T>(bytes: Uint8Array, operation: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "saq-pdf-signature-"));
  const path = join(directory, "document.pdf");
  try {
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    return await operation(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function signPdf(bytes: Uint8Array, exportId: string): Promise<Buffer> {
  return withPdfFile(bytes, async inputPath => {
    const outputPath = join(dirname(inputPath), "signed.pdf");
    await runHelper(["sign", inputPath, outputPath, certificate, privateKey, exportId]);
    return readFile(outputPath);
  });
}

export async function verifyPdfSignature(bytes: Uint8Array): Promise<boolean> {
  return withPdfFile(bytes, async inputPath => {
    const output = await runHelper(["verify", inputPath, certificate]);
    let result: unknown;
    try { result = JSON.parse(output.toString("utf8")); }
    catch { throw new PdfSignatureServiceError(); }
    if (!result || typeof result !== "object" || !("valid" in result) || typeof result.valid !== "boolean") throw new PdfSignatureServiceError();
    return result.valid;
  });
}
