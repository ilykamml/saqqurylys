import { execFile } from "node:child_process";

/** The caller supplies bounded creative bytes; this is the same deterministic local OCR used by the browser capture. */
export function recognizeAdvertisementImage(image: Uint8Array, input: { languages: string; executablePath?: string; signal?: AbortSignal }): Promise<string> {
  if (!/^[a-z_]{3,20}(?:\+[a-z_]{3,20}){0,7}$/.test(input.languages)) throw new Error("Invalid OCR language selection");
  return new Promise<string>((resolve, reject) => {
    const child = execFile(input.executablePath ?? "tesseract", ["stdin", "stdout", "-l", input.languages, "--psm", "6"],
      { encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024, signal: input.signal }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
    child.stdin?.on("error", reject);
    child.stdin?.end(image);
  });
}
