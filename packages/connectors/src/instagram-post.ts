import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import { decodeText, extractDocument } from "./extraction.js";
import { resolvePublicAddresses } from "./http.js";
import type { FetchedDocument, HttpResult } from "./types.js";

import { INSTAGRAM_POST_TYPE } from "../../analysis-contracts/src/structured-facts.js";
const snapshotSchema = z.object({
  schema: z.literal("instagram-post-1"), tool: z.literal("yt-dlp"), toolVersion: z.string(),
  sourceUrl: z.string().url(), id: z.string(), title: z.string(), caption: z.string(),
  channel: z.string().nullable(), uploader: z.string().nullable(), uploaderId: z.string().nullable(),
  timestamp: z.number().nullable(),
  cover: z.object({ url: z.string().url().nullable(), width: z.number().nullable(), height: z.number().nullable() }),
});
const resultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), snapshot: snapshotSchema }),
  z.object({ status: z.enum(["error", "needs_configuration"]), message: z.string().max(500) }),
]);

/** Only source-discovered explicit posts; profiles/history never enter this transport. */
export function isInstagramPost(url: string): boolean {
  const parsed = new URL(url);
  return parsed.protocol === "https:" && ["instagram.com", "www.instagram.com"].includes(parsed.hostname) &&
    !parsed.port && !parsed.username && !parsed.password && /^\/(?:reel|p)\/[A-Za-z0-9_-]{5,64}\/?$/u.test(parsed.pathname);
}

export async function acquireInstagramPost(url: string, signal?: AbortSignal): Promise<HttpResult> {
  if (!isInstagramPost(url)) throw new Error("Not a single Instagram post URL");
  const admissionSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
  const publicAddresses = Object.fromEntries(await Promise.all(["instagram.com", "www.instagram.com", "i.instagram.com"].map(async host =>
    [host, (await resolvePublicAddresses(host, admissionSignal))[0]!.address])));
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const child = spawn(process.env.INSTAGRAM_PYTHON_EXECUTABLE || process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
    ["-I", "-B", resolve(root, "packages/connectors/instagram_post.py")], { stdio: ["pipe", "pipe", "pipe"], shell: false });
  const chunks: Buffer[] = [];
  let size = 0;
  let failure: Error | undefined;
  const abort = () => { failure ??= new Error("Instagram post extraction cancelled or exceeded 45 seconds"); child.kill("SIGKILL"); };
  const timer = setTimeout(abort, 45_000);
  signal?.addEventListener("abort", abort, { once: true });
  child.stderr.resume();
  child.stdin.on("error", () => { /* Close reports an early exit. */ });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) { failure ??= new Error("Instagram tool snapshot exceeds 2 MiB"); child.kill("SIGKILL"); }
    else chunks.push(chunk);
  });
  child.on("error", () => { failure ??= new Error("Instagram Python runtime unavailable; configure INSTAGRAM_PYTHON_EXECUTABLE"); });
  const closed = new Promise<void>((complete, reject) => child.on("close", code => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error("Instagram metadata wrapper failed"));
    else complete();
  }));
  child.stdin.end(JSON.stringify({ url, publicAddresses }));
  if (signal?.aborted) abort();
  await closed;
  const result = resultSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  const fetchedAt = new Date().toISOString();
  if (result.status !== "available") return { access: { ...result, checkedAt: fetchedAt } };
  return { access: { status: "available", checkedAt: fetchedAt, message: "Anonymous yt-dlp single-post metadata obtained; video not downloaded." },
    document: { body: Buffer.from(JSON.stringify(result.snapshot)), contentType: INSTAGRAM_POST_TYPE, url, requestedUrl: url,
      fetchedAt, status: 200, headers: { "x-saq-capture-origin": "yt-dlp", "x-saq-status-origin": "tool-success-not-publisher-http" } } };
}

export async function instagramPostExtraction(document: FetchedDocument) {
  if (document.contentType !== INSTAGRAM_POST_TYPE) return undefined;
  if (!isInstagramPost(document.url) || document.headers["x-saq-capture-origin"] !== "yt-dlp" ||
    document.headers["x-saq-status-origin"] !== "tool-success-not-publisher-http") {
    throw new Error("Instagram tool snapshot provenance mismatch");
  }
  const snapshot = snapshotSchema.parse(JSON.parse(decodeText(document.body)));
  if (snapshot.sourceUrl !== document.url) throw new Error("Instagram tool snapshot provenance mismatch");
  const extraction = await extractDocument({ bytes: Buffer.from(snapshot.caption || " "), mediaType: "text/plain", sourceUrl: document.url });
  extraction.parserVersion = "instagram-post-1/yt-dlp";
  extraction.warnings.push("Single-post caption and cover only; no video, carousel, profile or full gallery collected. Tool projection, not publisher HTML/API response.");
  for (const page of extraction.pages) for (const fragment of page.fragments) fragment.locator = "tool:yt-dlp:description";
  return { snapshot, extraction };
}
