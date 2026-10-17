import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AnalysisLimits, AnalysisRequest, PreparedAnalysis } from "../../../packages/analysis-contracts/src/index.js";
import { getConfig } from "../../../packages/config/src/index.js";
import type { IdentityInput } from "./identity-contracts.js";
import { PAGE_REVIEW_INSTRUCTION_FINGERPRINT, PAGE_REVIEW_MODEL, PAGE_REVIEW_VERSION, type PageReviewInput, type PageReviewScope } from './page-review-contracts.js';

export type AnalysisSnapshot = { request: AnalysisRequest; prepared: PreparedAnalysis; limits: AnalysisLimits; createdAt: number; expiresAt: number };
export type IdentitySnapshot = { identity: IdentityInput; limits: AnalysisLimits; createdAt: number; expiresAt: number };
export type PageReviewSnapshot = { pageReview: Omit<PageReviewInput, 'signal'>; pageReviewScope: PageReviewScope; model: typeof PAGE_REVIEW_MODEL; contractVersion: typeof PAGE_REVIEW_VERSION; instructionFingerprint: string; limits: AnalysisLimits; createdAt: number; expiresAt: number };
export type ExecutionSnapshot = AnalysisSnapshot | IdentitySnapshot | PageReviewSnapshot;

/** A snapshot is an immutable allowlist, never a model-selected filesystem path or DB query. */
export async function storeSnapshot(snapshot: ExecutionSnapshot): Promise<string> {
  const encoded = JSON.stringify(snapshot);
  if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error("Analysis snapshot exceeds 16 MiB");
  const id = createHash("sha256").update(encoded).digest("hex");
  const directory = join(getConfig().storageDir, "analysis-snapshots");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try { await writeFile(join(directory, `${id}.json`), encoded, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return id;
}

export async function loadSnapshot(snapshotId: unknown): Promise<ExecutionSnapshot> {
  if (typeof snapshotId !== "string" || !/^[a-f0-9]{64}$/.test(snapshotId)) throw new Error("Authenticated analysis snapshot is missing");
  const encoded = await readFile(join(getConfig().storageDir, "analysis-snapshots", `${snapshotId}.json`), "utf8");
  if (Buffer.byteLength(encoded) > 16 * 1024 * 1024 || createHash("sha256").update(encoded).digest("hex") !== snapshotId) throw new Error("Analysis snapshot integrity check failed");
  const snapshot = JSON.parse(encoded) as ExecutionSnapshot;
  if ("pageReview" in snapshot && (snapshot.model !== PAGE_REVIEW_MODEL || snapshot.contractVersion !== PAGE_REVIEW_VERSION || snapshot.instructionFingerprint !== PAGE_REVIEW_INSTRUCTION_FINGERPRINT)) throw new Error("PAGE_REVIEW_CONTRACT_MISMATCH: obsolete snapshot or substituted model");
  if (Date.now() > snapshot.expiresAt) throw new Error("ANALYSIS_TIME_LIMIT: immutable snapshot deadline expired");
  return snapshot;
}
