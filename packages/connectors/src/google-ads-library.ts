import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";

const proof = z.object({ url: z.string(), request: z.string().nullable(), body: z.string(), status: z.literal(200), contentType: z.string(), fetchedAt: z.string() });
const entry = z.object({ advertiserId: z.string().regex(/^AR\d{1,30}$/), id: z.string().regex(/^CR\d{1,30}$/), query: z.string().max(253) });
export const googleAdsInventorySchema = z.object({ pending: z.array(entry).max(100), inventoryLimited: z.boolean() });
const resultSchema = googleAdsInventorySchema.extend({ rows: z.array(entry.extend({
  detail: z.record(z.string(), z.unknown()), document: proof })).max(25), evidence: z.array(proof).max(64) });

export type GoogleAdsCollection = z.infer<typeof resultSchema>;

/** Validate collector output identically for child-process and offline replay paths. */
export function parseGoogleAdsCollectorOutput(output: string | Buffer): GoogleAdsCollection {
  const json = typeof output === "string" ? output : output.toString("utf8");
  return resultSchema.parse(JSON.parse(json));
}

export type GoogleAdsCollector = typeof collectGoogleAds;

/** Ready library owns collection; parent enforces finite lifetime and output size. */
export async function collectGoogleAds(queries: string[], limit: number, signal: AbortSignal, inventory?: z.infer<typeof googleAdsInventorySchema>) {
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const child = spawn(process.env.GOOGLE_ADS_PYTHON || process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
    ["-I", resolve(root, "packages/connectors/google_ads_collect.py")], { stdio: ["pipe", "pipe", "pipe"], shell: false });
  let stderr = "";
  let size = 0;
  let failure: Error | undefined;
  const chunks: Buffer[] = [];
  const abort = () => { failure ??= new Error("Google library collection aborted or exceeded 45 seconds"); child.kill("SIGKILL"); };
  signal.addEventListener("abort", abort, { once: true });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  child.stdin.on("error", () => { /* Process close reports early exit. */ });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 48 * 1024 * 1024) { failure ??= new Error("Google library output exceeded 48 MiB"); child.kill("SIGKILL"); }
    else chunks.push(chunk);
  });
  child.on("error", error => { failure ??= error; });
  const closed = new Promise<void>((complete, reject) => child.on("close", code => {
    signal.removeEventListener("abort", abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error(`Google OSS collector failed (${code}): ${stderr}`));
    else complete();
  }));
  child.stdin.end(JSON.stringify({ queries, limit, ...inventory }));
  if (signal.aborted) abort();
  await closed;
  return parseGoogleAdsCollectorOutput(Buffer.concat(chunks));
}
