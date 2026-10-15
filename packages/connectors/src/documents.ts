import type { FetchedDocument } from "./types.js";

/** An explicit PDF allowance, never the ordinary page, image or upload limit. */
export const MAX_DOCUMENT_BYTES = 128 * 1024 * 1024;
export const DOCUMENT_CAPTURE_TIMEOUT_MS = 120_000;

export function documentByteLimit(requested: number | undefined): number | undefined {
  if (requested === undefined) return undefined;
  if (!Number.isSafeInteger(requested) || requested < 1) throw new RangeError("Document byte allowance must be a positive safe integer");
  return Math.min(requested, MAX_DOCUMENT_BYTES);
}

export function hasPdfSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

export function isPdfDocument(document: Pick<FetchedDocument, "body" | "contentType">): boolean {
  const type = document.contentType.split(";")[0]!.trim().toLowerCase();
  return (type === "application/pdf" || type === "application/octet-stream") && hasPdfSignature(document.body);
}

/** Normalize public file-share routes only; callers still validate the share and every HTTP redirect. */
export function googleDriveDownloadUrl(value: string): string | undefined {
  let share: URL;
  try { share = new URL(value); } catch { return undefined; }
  if (share.protocol !== "https:" || share.hostname !== "drive.google.com" || share.port || share.username || share.password) return undefined;
  const pathId = /^\/file\/d\/([A-Za-z0-9_-]{10,200})(?:\/(?:view|preview|edit))?\/?$/u.exec(share.pathname)?.[1];
  const queryRoute = /^\/(?:open|uc)\/?$/u.test(share.pathname) && share.searchParams.getAll("id").length === 1;
  const id = pathId ?? (queryRoute ? share.searchParams.get("id") : undefined);
  if (!id || !/^[A-Za-z0-9_-]{10,200}$/u.test(id)) return undefined;
  const resourceKeys = share.searchParams.getAll("resourcekey");
  if (resourceKeys.length > 1 || resourceKeys[0] !== undefined && !/^[A-Za-z0-9_-]{1,200}$/u.test(resourceKeys[0])) return undefined;
  const download = new URL("https://drive.google.com/uc");
  download.search = new URLSearchParams({ export: "download", id, ...(resourceKeys[0] ? { resourcekey: resourceKeys[0] } : {}) }).toString();
  return download.toString();
}
