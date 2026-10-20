import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import { decodeText, extractDocument } from "./extraction.js";
import { resolvePublicAddresses } from "./http.js";
import type { FetchedDocument, HttpResult } from "./types.js";
import { acquireInstagramInventory, instagramMediaSchema, type InstagramInventory } from "./instagram-gallery.js";

import { INSTAGRAM_POST_TYPE } from "../../analysis-contracts/src/structured-facts.js";
const snapshotSchema = z.object({
  schema: z.literal("instagram-post-1"), tool: z.enum(["yt-dlp", "gallery-dl"]), toolVersion: z.string(),
  sourceUrl: z.string().url(), id: z.string(), title: z.string(), caption: z.string(),
  channel: z.string().nullable(), uploader: z.string().nullable(), uploaderId: z.string().nullable(),
  timestamp: z.number().nullable(),
  cover: z.object({ url: z.string().url().nullable(), width: z.number().nullable(), height: z.number().nullable() }),
  media: z.array(instagramMediaSchema).max(100).optional(),
}).superRefine((snapshot, context) => {
  if (snapshot.tool === "gallery-dl" && !snapshot.media) context.addIssue({ code: "custom", message: "gallery-dl snapshot requires ordered media" });
});
const resultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), snapshot: snapshotSchema }),
  z.object({ status: z.enum(["error", "needs_configuration"]), message: z.string().max(500) }),
]);

/** Match native Instagram post IDs across the source's profile-prefixed anchor URL and canonical post URL. */
export function instagramPostLinkMatches(postUrl: string, linkUrl: string, profileUrl: string): boolean {
  const postIdentity = (value: string) => {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(url.hostname)
        || url.port || url.username || url.password) return;
      const path = url.pathname.replace(/\/$/u, "").split("/").filter(Boolean);
      if (path.length === 2 && ["p", "reel"].includes(path[0]!) && /^[A-Za-z0-9_-]{5,64}$/u.test(path[1]!))
        return { kind: path[0], id: path[1], username: undefined as string | undefined };
      if (path.length === 3 && /^[A-Za-z0-9_.]{1,30}$/u.test(path[0]!) && ["p", "reel"].includes(path[1]!)
        && /^[A-Za-z0-9_-]{5,64}$/u.test(path[2]!))
        return { kind: path[1], id: path[2], username: path[0] };
    } catch { /* Invalid URLs cannot identify a retained post. */ }
  };
  try {
    const profile = new URL(profileUrl);
    if (profile.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(profile.hostname)
      || profile.port || profile.username || profile.password || profile.search || profile.hash
      || !/^\/[A-Za-z0-9_.]{1,30}\/?$/u.test(profile.pathname)) return false;
    const post = postIdentity(postUrl);
    const link = postIdentity(linkUrl);
    const username = profile.pathname.split("/").filter(Boolean)[0]!;
    return !!post && !post.username && !!link && link.id === post.id
      && (!link.username || link.username.toLowerCase() === username.toLowerCase());
  } catch { return false; }
}

/** Only source-discovered explicit posts enter this readable material transport. */
export function isInstagramPost(url: string): boolean {
  const parsed = new URL(url);
  return parsed.protocol === "https:" && ["instagram.com", "www.instagram.com"].includes(parsed.hostname) &&
    !parsed.port && !parsed.username && !parsed.password && /^\/(?:reel|p)\/[A-Za-z0-9_-]{5,64}\/?$/u.test(parsed.pathname);
}

export async function acquireInstagramPost(url: string, signal?: AbortSignal): Promise<HttpResult> {
  if (!isInstagramPost(url)) throw new Error("Not a single Instagram post URL");
  if (process.env.INSTAGRAM_COOKIES_FILE) {
    const acquired = await acquireInstagramInventory(url, { signal });
    if (!acquired.inventory) return { access: acquired.access };
    if (acquired.inventory.posts.length !== 1) return { access: { status: "error", checkedAt: new Date().toISOString(), message: "gallery-dl did not return exactly one requested post" } };
    const post = acquired.inventory.posts[0]!;
    if (new URL(post.sourceUrl).pathname.split("/").filter(Boolean).at(-1) !== new URL(url).pathname.split("/").filter(Boolean).at(-1)) {
      return { access: { status: "error", checkedAt: acquired.access.checkedAt, message: "gallery-dl returned a different post" } };
    }
    const first = post.media[0];
    const snapshot = snapshotSchema.parse({
      schema: "instagram-post-1", tool: "gallery-dl", toolVersion: acquired.inventory.toolVersion,
      sourceUrl: url, id: post.id, title: "", caption: post.caption, channel: post.uploader,
      uploader: post.uploader, uploaderId: null, timestamp: post.date ? Date.parse(post.date) / 1000 : null,
      cover: { url: first ? first.kind === "image" ? first.url : first.previewUrl : null,
        width: first?.width ?? null, height: first?.height ?? null }, media: post.media,
    });
    return { access: acquired.access, document: { body: Buffer.from(JSON.stringify(snapshot)), contentType: INSTAGRAM_POST_TYPE,
      url, requestedUrl: url, fetchedAt: acquired.access.checkedAt, status: 200,
      headers: { "x-saq-capture-origin": "gallery-dl", "x-saq-status-origin": "tool-success-not-publisher-http" } } };
  }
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

/** Native inventory posts retain tool-provided source URLs and ordering, never inferred project identity. */
export function instagramInventoryDocuments(inventory: InstagramInventory, fetchedAt: string): FetchedDocument[] {
  return inventory.posts.map(post => {
    const first = post.media[0];
    const snapshot = snapshotSchema.parse({
      schema: "instagram-post-1", tool: "gallery-dl", toolVersion: inventory.toolVersion,
      sourceUrl: post.sourceUrl, id: post.id, title: "", caption: post.caption, channel: post.uploader,
      uploader: post.uploader, uploaderId: null, timestamp: post.date ? Date.parse(post.date) / 1000 : null,
      cover: { url: first ? first.kind === "image" ? first.url : first.previewUrl : null,
        width: first?.width ?? null, height: first?.height ?? null }, media: post.media,
    });
    return { body: Buffer.from(JSON.stringify(snapshot)), contentType: INSTAGRAM_POST_TYPE, url: post.sourceUrl,
      requestedUrl: inventory.sourceUrl, fetchedAt, status: 200,
      headers: { "x-saq-capture-origin": "gallery-dl", "x-saq-status-origin": "tool-success-not-publisher-http" } };
  });
}

export async function instagramPostExtraction(document: FetchedDocument) {
  if (document.contentType !== INSTAGRAM_POST_TYPE) return undefined;
  const source = new URL(document.url);
  const story = source.protocol === "https:" && ["instagram.com", "www.instagram.com"].includes(source.host)
    && !source.username && !source.password && /^\/stories\/[A-Za-z0-9_.]+\/(?:\d+\/)?$/u.test(source.pathname);
  if ((!isInstagramPost(document.url) && !story) || !["yt-dlp", "gallery-dl"].includes(document.headers["x-saq-capture-origin"] ?? "") ||
    document.headers["x-saq-status-origin"] !== "tool-success-not-publisher-http") {
    throw new Error("Instagram tool snapshot provenance mismatch");
  }
  const snapshot = snapshotSchema.parse(JSON.parse(decodeText(document.body)));
  if (story && snapshot.tool !== "gallery-dl") throw new Error("Stories require native gallery-dl provenance");
  if (snapshot.sourceUrl !== document.url || snapshot.tool !== document.headers["x-saq-capture-origin"]) throw new Error("Instagram tool snapshot provenance mismatch");
  const extraction = await extractDocument({ bytes: Buffer.from(snapshot.caption || " "), mediaType: "text/plain", sourceUrl: document.url });
  extraction.parserVersion = `instagram-post-1/${snapshot.tool}`;
  extraction.warnings.push(snapshot.tool === "gallery-dl"
    ? "Single-post caption and ordered tool-reported media only; no video bytes or full profile completeness established."
    : "Single-post caption and cover only; no video, carousel, profile or full gallery collected. Tool projection, not publisher HTML/API response.");
  for (const page of extraction.pages) for (const fragment of page.fragments) fragment.locator = `tool:${snapshot.tool}:description`;
  return { snapshot, extraction };
}
