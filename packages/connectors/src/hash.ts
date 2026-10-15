import { createHash } from "node:crypto";

export function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeText(value: string): string {
  return value.normalize("NFC").replace(/\u00ad/g, "").replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\r\n?/g, "\n").replace(/[\t \u00a0]+/g, " ")
    .replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Object key order is incidental; array order remains significant unless the caller declares a set. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(normalizeText(value));
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).filter((key) => object[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  throw new TypeError("Unsupported value in source content");
}

export function canonicalUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|fbclid|gclid|_ga|yclid)$/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.toString();
}

export function contentHashes(raw: Uint8Array, normalized: unknown, significant: unknown = normalized): {
  rawHash: string; normalizedHash: string; significantHash: string;
} {
  return { rawHash: sha256(raw), normalizedHash: sha256(canonicalJson(normalized)), significantHash: sha256(canonicalJson(significant)) };
}
