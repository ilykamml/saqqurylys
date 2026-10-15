import { spawn } from "node:child_process";
import { resolve } from "node:path";

interface LocalFeatures {
  count: number;
  /** Base64 little-endian float32 (x,y) coordinates in the sampled image. */
  keypoints: string;
  /** Base64 quantized OpenCV SIFT descriptors; 128 bytes per keypoint. */
  descriptors: string;
}

export interface ImageFingerprint {
  version: string;
  sha256: string;
  /** EXIF-oriented original dimensions, before bounded sampling. */
  width: number;
  height: number;
  sampleWidth: number;
  sampleHeight: number;
  features: LocalFeatures;
  mirroredFeatures: LocalFeatures;
  preview: { width: number; height: number; gray: string };
}

export interface VisualMatch {
  id: string;
  /** A retrieval score, not a duplicate decision. Always verify original bytes. */
  score: number;
  method: "sha256" | "opencv-sift-ransac" | "opencv-pixel-preview";
  candidateSha256: string;
  existingSha256: string;
  /** Mirror the candidate first, then apply homography to obtain existing coordinates. */
  orientation: "normal" | "mirrored";
  /** Row-major 3x3 matrix in sampled pixel coordinates, candidate (left) -> existing (right). */
  homography: number[];
  candidateSize: [number, number];
  existingSize: [number, number];
  inlierCount: number;
  inlierRatio: number;
}

const VERSION = "opencv-sift-pixels-v1";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 8 * 1024 * 1024;
const MAX_FEATURES = 700;
const MAX_PENDING = 16;
const runtimeRoot = process.env.SAQ_ROOT_DIR || process.cwd();
const pythonScript = resolve(runtimeRoot, "packages/images/image_engine.py");
const defaultPython = resolve(runtimeRoot, ".eve/images-venv/bin/python");
const setupInstruction = "Create .eve/images-venv with python3 -m venv .eve/images-venv, then .eve/images-venv/bin/python -m pip install -r packages/images/requirements.txt; or set IMAGE_PYTHON_EXECUTABLE to an environment with those pinned requirements.";

function imageError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function assertBytes(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw imageError("IMAGE_INVALID", "A nonempty Uint8Array is required.");
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw imageError("IMAGE_LIMIT_EXCEEDED", "Image exceeds 20 MiB.");
}

function assertSize(width: number, height: number, maxSide: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > maxSide || height > maxSide || width * height > 32_000_000) {
    throw imageError("IMAGE_FINGERPRINT_INVALID", "Image dimensions are outside the supported bounds.");
  }
}

function assertBase64(value: string, bytes: number): void {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(bytes / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw imageError("IMAGE_FINGERPRINT_INVALID", "Stored fingerprint data has an invalid encoding or length.");
  }
}

function assertIdentity(value: ImageFingerprint): void {
  if (!value || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) throw imageError("IMAGE_FINGERPRINT_INVALID", "A lowercase SHA-256 fingerprint is required.");
  assertSize(value.width, value.height, 16_000);
  assertSize(value.sampleWidth, value.sampleHeight, 1280);
}

function assertFingerprint(value: ImageFingerprint): void {
  assertIdentity(value);
  if (value.version !== VERSION) throw imageError("IMAGE_FINGERPRINT_VERSION", `Expected ${VERSION}; recompute this image fingerprint from its original bytes.`);
  for (const features of [value.features, value.mirroredFeatures]) {
    if (!features || !Number.isInteger(features.count) || features.count < 0 || features.count > MAX_FEATURES) throw imageError("IMAGE_FINGERPRINT_INVALID", "Stored local-feature count is invalid.");
    assertBase64(features.keypoints, features.count * 8);
    assertBase64(features.descriptors, features.count * 128);
  }
  if (!value.preview) throw imageError("IMAGE_FINGERPRINT_INVALID", "Stored preview is missing.");
  assertSize(value.preview.width, value.preview.height, 96);
  assertBase64(value.preview.gray, value.preview.width * value.preview.height);
}

interface Waiter {
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (reason: unknown) => void;
  abort: () => void;
}

// One native process per Node process: SIFT and image decoding never fan out with callers.
let active = false;
const waiting: Waiter[] = [];

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) {
    next.signal.removeEventListener("abort", next.abort);
    next.resolve(releaseSlot);
  } else active = false;
}

async function acquireSlot(signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  if (!active) {
    active = true;
    return releaseSlot;
  }
  if (waiting.length >= MAX_PENDING) throw imageError("IMAGE_BUSY", "Image process queue is full (16 waiting operations).");
  const { promise, resolve, reject } = Promise.withResolvers<() => void>();
  const waiter: Waiter = {
    signal, resolve, reject,
    abort: () => {
      const index = waiting.indexOf(waiter);
      if (index !== -1) waiting.splice(index, 1);
      reject(signal.reason);
    },
  };
  waiting.push(waiter);
  signal.addEventListener("abort", waiter.abort, { once: true });
  return promise;
}

interface EngineResponse<T> { value: T; binary: Buffer; }

async function runEngine<T>(metadata: Record<string, unknown>, images: Uint8Array[], parentSignal?: AbortSignal): Promise<EngineResponse<T>> {
  parentSignal?.throwIfAborted();
  images.forEach(assertBytes);
  const signal = parentSignal ? AbortSignal.any([parentSignal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000);
  const release = await acquireSlot(signal);
  try {
    signal.throwIfAborted();
    const header = Buffer.from(JSON.stringify({ ...metadata, lengths: images.map((image) => image.byteLength) }));
    if (header.byteLength > MAX_HEADER_BYTES) throw imageError("IMAGE_LIMIT_EXCEEDED", "Image request metadata exceeds 8 MiB.");
    const prefix = Buffer.allocUnsafe(4);
    prefix.writeUInt32BE(header.byteLength);
    const executable = process.env.IMAGE_PYTHON_EXECUTABLE || defaultPython;
    const { promise, resolve, reject } = Promise.withResolvers<EngineResponse<T>>();
    const child = spawn(executable, ["-I", pythonScript], {
      shell: false, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1" },
    });
    let failure: unknown;
    let outputSize = 0;
    let stderr = "";
    const chunks: Buffer[] = [];
    const stop = (reason: unknown) => {
      failure ??= reason;
      child.kill("SIGKILL");
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      outputSize += chunk.byteLength;
      if (outputSize > MAX_OUTPUT_BYTES) stop(imageError("IMAGE_LIMIT_EXCEEDED", "Image process output exceeds 4 MiB."));
      else chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_192); });
    // Early worker rejection may close stdin before all bytes are consumed. Its exit
    // status/stderr is authoritative; EPIPE must not become an unhandled event.
    child.stdin.on("error", () => {});
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure ??= error.code === "ENOENT" ? imageError("IMAGE_DEPENDENCY_MISSING", `Python executable is unavailable. ${setupInstruction}`) : error;
    });
    child.on("close", (code, killedBy) => {
      signal.removeEventListener("abort", abort);
      if (failure !== undefined) { reject(failure); return; }
      if (code !== 0) {
        let detail: { code?: string; message?: string } = {};
        try { detail = JSON.parse(stderr) as typeof detail; } catch { /* Interpreter/native failures need a readable bounded error too. */ }
        const dependency = detail.code === "IMAGE_DEPENDENCY_MISSING";
        reject(imageError(detail.code ?? "IMAGE_PROCESS_FAILED", dependency ? setupInstruction : detail.message ?? `Image process exited ${code ?? killedBy}: ${stderr.slice(0, 800)}`));
        return;
      }
      try {
        const output = Buffer.concat(chunks, outputSize);
        if (output.byteLength < 4) throw imageError("IMAGE_PROTOCOL_ERROR", "Image process returned an incomplete response.");
        const metadataSize = output.readUInt32BE(0);
        if (metadataSize > MAX_OUTPUT_BYTES || 4 + metadataSize > output.byteLength) throw imageError("IMAGE_PROTOCOL_ERROR", "Image process returned invalid response framing.");
        const value = JSON.parse(output.toString("utf8", 4, 4 + metadataSize)) as T;
        resolve({ value, binary: output.subarray(4 + metadataSize) });
      } catch (error) { reject(error); }
    });
    if (signal.aborted) abort();
    child.stdin.write(prefix);
    child.stdin.write(header);
    for (const image of images) child.stdin.write(Buffer.from(image.buffer, image.byteOffset, image.byteLength));
    child.stdin.end();
    return await promise;
  } finally { release(); }
}

/** OpenCV SIFT + bounded grayscale preview; no network access, temporary image files or ML weights. */
export async function computeImageFingerprint(bytes: Uint8Array, signal?: AbortSignal): Promise<ImageFingerprint> {
  const { value } = await runEngine<ImageFingerprint>({ operation: "fingerprint" }, [bytes], signal);
  assertFingerprint(value);
  return value;
}

function exactMatch(candidate: ImageFingerprint, existing: ImageFingerprint, id: string): VisualMatch {
  return {
    id, score: 1, method: "sha256", candidateSha256: candidate.sha256, existingSha256: existing.sha256,
    orientation: "normal", homography: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    candidateSize: [candidate.sampleWidth, candidate.sampleHeight], existingSize: [existing.sampleWidth, existing.sampleHeight], inlierCount: 0, inlierRatio: 1,
  };
}

/**
 * Exact raw hashes are checked before any native matching. Remaining entries are
 * processed in batches of 12. Page larger catalogues at <=4096 entries per call.
 * Returned hypotheses MUST pass verifyVisualDuplicate before collapsing origins.
 */
export async function findVisualMatches(candidate: ImageFingerprint, existing: { id: string; fingerprint: ImageFingerprint }[], signal?: AbortSignal): Promise<VisualMatch[]> {
  signal?.throwIfAborted();
  assertIdentity(candidate);
  if (!Array.isArray(existing) || existing.length > 4096) throw imageError("IMAGE_LIMIT_EXCEEDED", "Page image catalogues at no more than 4096 fingerprints per call.");
  const matches: VisualMatch[] = [];
  const remaining: typeof existing = [];
  for (const entry of existing) {
    signal?.throwIfAborted();
    if (typeof entry.id !== "string" || entry.id.length > 512) throw imageError("IMAGE_FINGERPRINT_INVALID", "Stored image id must be a string no longer than 512 characters.");
    assertIdentity(entry.fingerprint);
    if (entry.fingerprint.sha256 === candidate.sha256) matches.push(exactMatch(candidate, entry.fingerprint, entry.id));
    else remaining.push(entry);
  }
  if (remaining.length) assertFingerprint(candidate);
  for (let offset = 0; offset < remaining.length; offset += 12) {
    signal?.throwIfAborted();
    const batch = remaining.slice(offset, offset + 12);
    batch.forEach((entry) => assertFingerprint(entry.fingerprint));
    const { value } = await runEngine<VisualMatch[]>({ operation: "match", candidate, existing: batch }, [], signal);
    matches.push(...value);
  }
  return matches.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** Verify registered original pixels, reusing the retrieved matrix, never re-extracting SIFT. */
export async function verifyVisualDuplicate(left: Uint8Array, right: Uint8Array, match: VisualMatch, signal?: AbortSignal): Promise<{ duplicate: boolean; score: number; method: string }> {
  signal?.throwIfAborted();
  if (!match || !["sha256", "opencv-sift-ransac", "opencv-pixel-preview"].includes(match.method) || !["normal", "mirrored"].includes(match.orientation)
    || !/^[a-f0-9]{64}$/.test(match.candidateSha256) || !/^[a-f0-9]{64}$/.test(match.existingSha256)
    || !Array.isArray(match.homography) || match.homography.length !== 9 || !match.homography.every(Number.isFinite)
    || !Array.isArray(match.candidateSize) || !Array.isArray(match.existingSize) || match.candidateSize.length !== 2 || match.existingSize.length !== 2) {
    throw imageError("IMAGE_MATCH_INVALID", "VisualMatch must contain bound hashes, orientation, sampled dimensions and a finite 3x3 homography.");
  }
  assertSize(...match.candidateSize, 1280);
  assertSize(...match.existingSize, 1280);
  const { value } = await runEngine<{ duplicate: boolean; score: number; method: string }>({ operation: "verify", match }, [left, right], signal);
  return value;
}

/** EXIF-oriented, white alpha matte, metadata-free JPEG <=1280px and <=2MiB. */
export async function prepareImageForReview(bytes: Uint8Array, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mediaType: "image/jpeg"; width: number; height: number }> {
  const { value, binary } = await runEngine<{ mediaType: "image/jpeg"; width: number; height: number }>({ operation: "prepare" }, [bytes], signal);
  if (value.mediaType !== "image/jpeg" || binary.byteLength === 0 || binary.byteLength > 2 * 1024 * 1024) throw imageError("IMAGE_PROTOCOL_ERROR", "Image process returned an invalid review JPEG.");
  assertSize(value.width, value.height, 1280);
  return { ...value, bytes: binary };
}
