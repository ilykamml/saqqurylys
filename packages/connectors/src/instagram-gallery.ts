import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import { resolvePublicAddresses } from "./http.js";
import type { SourceAccess } from "./types.js";

const httpsUrl = z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.port;
});
export const instagramMediaSchema = z.object({
  url: httpsUrl, previewUrl: httpsUrl.nullable(), order: z.number().int().positive(), id: z.string(),
  kind: z.enum(["image", "video"]), width: z.number().nullable(), height: z.number().nullable(),
});
const inventorySchema = z.object({
  schema: z.literal("instagram-inventory-1"), tool: z.literal("gallery-dl"), toolVersion: z.string(),
  sourceUrl: httpsUrl, posts: z.array(z.object({
    id: z.string(), sourceUrl: httpsUrl, caption: z.string(), uploader: z.string().nullable(),
    date: z.string().datetime().nullable(), expectedMediaCount: z.number().int().nullable(),
    media: z.array(instagramMediaSchema).max(100),
  })).max(100), nextCursor: z.string().max(8192).nullable(), complete: z.literal(false), scope: z.string(), requests: z.number().int(),
});
const resultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), inventory: inventorySchema }),
  z.object({ status: z.enum(["needs_configuration", "error"]), message: z.string().max(500) }),
]);
export type InstagramInventory = z.infer<typeof inventorySchema>;

export function isInstagramInventoryUrl(value: string): boolean {
  const url = new URL(value);
  return url.protocol === "https:" && ["instagram.com", "www.instagram.com"].includes(url.hostname) &&
    !url.port && !url.username && !url.password && !url.search && !url.hash &&
    /^\/(?:[A-Za-z0-9_.]+(?:\/posts)?|(?:[A-Za-z0-9_.]{1,30}\/)?(?:p|reel)\/[A-Za-z0-9_-]{5,64}|stories\/[A-Za-z0-9_.]+)\/?$/u.test(url.pathname);
}

/** One gallery-dl native page; only an explicitly configured Instagram-only cookie file is admitted. */
export async function acquireInstagramInventory(url: string, options: { cursor?: string; signal?: AbortSignal } = {}): Promise<{
  access: SourceAccess; inventory?: InstagramInventory;
}> {
  if (!isInstagramInventoryUrl(url)) throw new Error("Unsupported Instagram inventory URL");
  const checkedAt = new Date().toISOString();
  const cookieFile = process.env.INSTAGRAM_COOKIES_FILE;
  if (!cookieFile) return { access: { status: "needs_configuration", checkedAt,
    message: "Configure INSTAGRAM_COOKIES_FILE with an explicit Instagram-only Netscape cookie file; no password or browser-profile access is used" } };
  if (options.cursor && options.cursor.length > 8192) throw new Error("Instagram native cursor exceeds 8192 characters");
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000);
    signal.throwIfAborted();
    const publicAddresses = Object.fromEntries(await Promise.all(["instagram.com", "www.instagram.com", "i.instagram.com", "static.cdninstagram.com"].map(async host =>
      [host, (await resolvePublicAddresses(host, signal))[0]!.address])));
    const root = process.env.SAQ_ROOT_DIR || process.cwd();
    const child = spawn(process.env.INSTAGRAM_PYTHON_EXECUTABLE || process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
      ["-I", "-B", resolve(root, "packages/connectors/instagram_gallery.py")], { stdio: ["pipe", "pipe", "pipe"], shell: false });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    const abort = () => { failure ??= new Error("Instagram gallery metadata acquisition cancelled or exceeded 45 seconds"); child.kill("SIGKILL"); };
    signal.addEventListener("abort", abort, { once: true });
    child.stderr.resume();
    child.stdin.on("error", () => { /* Close reports an early exit. */ });
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { failure ??= new Error("Instagram gallery metadata exceeds 2 MiB"); child.kill("SIGKILL"); }
      else chunks.push(chunk);
    });
    child.on("error", () => { failure ??= new Error("Instagram Python runtime unavailable; configure INSTAGRAM_PYTHON_EXECUTABLE"); });
    child.stdin.end(JSON.stringify({ url, cookieFile, publicAddresses, cursor: options.cursor,
      updateCookies: process.env.INSTAGRAM_COOKIES_UPDATE === "true", credentialFile: process.env.INSTAGRAM_CREDENTIALS_FILE }));
    if (signal.aborted) abort();
    try {
      await new Promise<void>((complete, reject) => child.on("close", code => failure ? reject(failure) : code !== 0 ? reject(new Error("Instagram gallery wrapper failed")) : complete()));
    } finally {
      signal.removeEventListener("abort", abort);
    }
    const result = resultSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (result.status !== "available") return { access: { ...result, checkedAt } };
    if (result.inventory.sourceUrl !== url) throw new Error("Instagram inventory source mismatch");
    return { access: { status: "available", checkedAt, message: "gallery-dl metadata obtained; no media downloaded; full inventory not asserted" }, inventory: result.inventory };
  } catch {
    return { access: { status: "error", checkedAt, message: "Instagram gallery transport failed; no empty inventory or anonymous fallback substituted" } };
  }
}
