import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeImageFingerprint,
  findVisualMatches,
  prepareImageForReview,
  verifyVisualDuplicate,
  type ImageFingerprint,
  type VisualMatch,
} from "./index.js";

const python = process.env.IMAGE_PYTHON_EXECUTABLE || fileURLToPath(new URL("../../../.eve/images-venv/bin/python", import.meta.url));
const fixtureTransform = fileURLToPath(new URL("../fixtures/transform.py", import.meta.url));
let original: Buffer;
let independentPhoto: Buffer;
let originalFingerprint: ImageFingerprint;
let exact: VisualMatch;

async function transform(bytes: Uint8Array, operation: string): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const child = spawn(python, ["-I", fixtureTransform, operation], { stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) child.kill("SIGKILL");
    else chunks.push(chunk);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  child.stdin.on("error", () => {});
  child.on("error", reject);
  child.on("close", (code) => {
    if (code === 0 && size <= 2 * 1024 * 1024) resolve(Buffer.concat(chunks, size));
    else reject(new Error(`Fixture transform failed (${code}): ${stderr}`));
  });
  child.stdin.end(bytes);
  return promise;
}

before(async () => {
  original = await readFile(new URL("../fixtures/empire-state-2017.jpg", import.meta.url));
  independentPhoto = await readFile(new URL("../fixtures/empire-state-2015.jpg", import.meta.url));
  originalFingerprint = await computeImageFingerprint(original);
  [exact] = await findVisualMatches(originalFingerprint, [{ id: "original", fingerprint: originalFingerprint }]);
});

test("raw SHA-256 matches are found before Python/features and retain deterministic id ordering", async () => {
  assert.equal(originalFingerprint.sha256, createHash("sha256").update(original).digest("hex"));
  const previous = process.env.IMAGE_PYTHON_EXECUTABLE;
  process.env.IMAGE_PYTHON_EXECUTABLE = "/nonexistent/image-test-python";
  try {
    const matches = await findVisualMatches(originalFingerprint, [
      { id: "z", fingerprint: originalFingerprint }, { id: "a", fingerprint: originalFingerprint },
    ]);
    assert.deepEqual(matches.map((match) => [match.id, match.method, match.score]), [["a", "sha256", 1], ["z", "sha256", 1]]);
  } finally {
    if (previous === undefined) delete process.env.IMAGE_PYTHON_EXECUTABLE;
    else process.env.IMAGE_PYTHON_EXECUTABLE = previous;
  }
  assert.deepEqual(await verifyVisualDuplicate(original, original, exact), { duplicate: true, score: 1, method: "sha256" });
});

for (const operation of ["jpeg", "mirror", "crop", "colour", "resize", "combined"]) {
  test(`identifies ${operation === "combined" ? "combined crop + mirror + colour + resize + JPEG" : operation} as the same photograph`, async () => {
    const transformed = await transform(original, operation);
    // Persisted fingerprints must behave identically after a JSON round-trip.
    const fingerprint = JSON.parse(JSON.stringify(await computeImageFingerprint(transformed))) as ImageFingerprint;
    assert.notEqual(fingerprint.sha256, originalFingerprint.sha256);
    const matches = await findVisualMatches(fingerprint, [{ id: "original", fingerprint: originalFingerprint }]);
    assert.equal(matches.length, 1, `No transformed duplicate hypothesis for ${operation}`);
    if (operation === "mirror" || operation === "combined") assert.equal(matches[0].orientation, "mirrored");
    const result = await verifyVisualDuplicate(transformed, original, matches[0]);
    assert.equal(result.duplicate, true, `${operation}: ${JSON.stringify(result)}`);
    assert.equal(result.method, "opencv-geometric-pixels");
    assert.ok(result.score >= 0.85);
  });
}

test("rejects a genuinely different photograph/date/view of the same Empire State Building", async () => {
  const other = await computeImageFingerprint(independentPhoto);
  const matches = await findVisualMatches(other, [{ id: "same-building-not-same-photo", fingerprint: originalFingerprint }]);
  for (const match of matches) assert.equal((await verifyVisualDuplicate(independentPhoto, original, match)).duplicate, false);
  // Even a supplied geometric hypothesis cannot bypass original-pixel verification.
  const alignedDimensions = await transform(independentPhoto, "portrait");
  const portrait = await computeImageFingerprint(alignedDimensions);
  const hypothesis: VisualMatch = {
    ...exact, method: "opencv-sift-ransac", existingSha256: portrait.sha256,
    existingSize: [portrait.sampleWidth, portrait.sampleHeight],
  };
  const result = await verifyVisualDuplicate(original, alignedDimensions, hypothesis);
  assert.equal(result.duplicate, false);
  assert.equal(result.method, "opencv-geometric-pixels");
});

test("geometric agreement does not conceal a large local edit", async () => {
  const edited = await transform(original, "edited");
  const fingerprint = await computeImageFingerprint(edited);
  const hypothesis: VisualMatch = { ...exact, method: "opencv-sift-ransac", existingSha256: fingerprint.sha256 };
  assert.equal((await verifyVisualDuplicate(original, edited, hypothesis)).duplicate, false);
});

test("verification rejects stale or reversed candidate/existing bytes", async () => {
  const changed = await transform(original, "jpeg");
  const fingerprint = await computeImageFingerprint(changed);
  const [match] = await findVisualMatches(fingerprint, [{ id: "original", fingerprint: originalFingerprint }]);
  assert.ok(match);
  await assert.rejects(verifyVisualDuplicate(original, changed, match), /IMAGE_MATCH_MISMATCH/);
  await assert.rejects(verifyVisualDuplicate(changed, independentPhoto, match), /IMAGE_MATCH_MISMATCH/);
  await assert.rejects(verifyVisualDuplicate(changed, original, { ...match, homography: [Number.NaN] }), /IMAGE_MATCH_INVALID/);
});

test("fingerprinting and review preparation reject invalid/truncated images and size bombs", async () => {
  for (const bytes of [new Uint8Array(), Buffer.from("this is not an image"), original.subarray(0, 128)]) {
    await assert.rejects(computeImageFingerprint(bytes), /IMAGE_INVALID/);
    await assert.rejects(prepareImageForReview(bytes), /IMAGE_INVALID/);
  }
  await assert.rejects(computeImageFingerprint(new Uint8Array(20 * 1024 * 1024 + 1)), /IMAGE_LIMIT_EXCEEDED/);
  const oversized = await transform(original, "oversized");
  await assert.rejects(computeImageFingerprint(oversized), /IMAGE_LIMIT_EXCEEDED/);
  await assert.rejects(prepareImageForReview(oversized), /IMAGE_LIMIT_EXCEEDED/);
});

test("all public operations preserve an already-aborted caller reason", async () => {
  const controller = new AbortController();
  const reason = new Error("consumer cancelled image operation");
  controller.abort(reason);
  for (const operation of [
    () => computeImageFingerprint(original, controller.signal),
    () => findVisualMatches(originalFingerprint, [], controller.signal),
    () => verifyVisualDuplicate(original, original, exact, controller.signal),
    () => prepareImageForReview(original, controller.signal),
  ]) await assert.rejects(operation(), (error) => error === reason);
});

test("active cancellation kills the worker and releases its process slot", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel active image decode");
  const pending = computeImageFingerprint(original, controller.signal);
  queueMicrotask(() => controller.abort(reason));
  await assert.rejects(pending, (error) => error === reason);
  assert.equal((await computeImageFingerprint(original)).sha256, originalFingerprint.sha256);
});

test("queued cancellation removes only that caller and does not block the running decode", async () => {
  const running = computeImageFingerprint(original);
  const controller = new AbortController();
  const reason = new Error("cancel queued image decode");
  const queued = computeImageFingerprint(original, controller.signal);
  controller.abort(reason);
  await assert.rejects(queued, (error) => error === reason);
  assert.equal((await running).sha256, originalFingerprint.sha256);
});

test("missing Python produces actionable dependency setup instructions", async () => {
  const previous = process.env.IMAGE_PYTHON_EXECUTABLE;
  process.env.IMAGE_PYTHON_EXECUTABLE = "/nonexistent/image-test-python";
  try {
    await assert.rejects(computeImageFingerprint(original), /IMAGE_DEPENDENCY_MISSING:.*requirements\.txt.*IMAGE_PYTHON_EXECUTABLE/);
  } finally {
    if (previous === undefined) delete process.env.IMAGE_PYTHON_EXECUTABLE;
    else process.env.IMAGE_PYTHON_EXECUTABLE = previous;
  }
});

test("review JPEGs are bounded, metadata-free and byte-for-byte deterministic", async () => {
  const enlarged = await transform(original, "upscale");
  const first = await prepareImageForReview(enlarged);
  const second = await prepareImageForReview(enlarged);
  assert.equal(first.mediaType, "image/jpeg");
  assert.equal(Math.max(first.width, first.height), 1280);
  assert.ok(first.bytes.byteLength <= 2 * 1024 * 1024);
  assert.deepEqual(first.bytes, second.bytes);
  assert.deepEqual([...first.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const fingerprint = await computeImageFingerprint(first.bytes);
  assert.equal(fingerprint.width, first.width);
  assert.equal(fingerprint.height, first.height);
});

test("review preprocessing applies EXIF orientation once and strips private EXIF", async () => {
  const oriented = await transform(original, "exif");
  const fingerprint = await computeImageFingerprint(oriented);
  assert.deepEqual([fingerprint.width, fingerprint.height], [512, 320]);
  const prepared = await prepareImageForReview(oriented);
  assert.deepEqual([prepared.width, prepared.height], [512, 320]);
  const inspected = JSON.parse((await transform(prepared.bytes, "inspect")).toString("utf8")) as { exifCount: number; format: string };
  assert.equal(inspected.exifCount, 0);
  assert.equal(inspected.format, "JPEG");
});

test("transparent source images are composited onto a deterministic white matte", async () => {
  const alpha = await transform(original, "alpha");
  const prepared = await prepareImageForReview(alpha);
  assert.deepEqual([prepared.width, prepared.height], [128, 64]);
  const inspected = JSON.parse((await transform(prepared.bytes, "inspect")).toString("utf8")) as { pixel: number[] };
  assert.ok(inspected.pixel.every((channel) => channel >= 250), JSON.stringify(inspected));
});
