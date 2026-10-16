import { sha256 } from "./hash.js";

/** Compare a native contact without copying the phone into model, report or public metadata. */
export function projectContactHash(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64 || !/^\+?[\d ()\s.-]+$/u.test(value.trim())) return null;
  let digits = value.replace(/\D/gu, "");
  if (digits.length === 10) digits = `7${digits}`;
  if (digits.length !== 11 || !/^[78][3467]\d{9}$/u.test(digits)) return null;
  return sha256(`project-contact:kz:7${digits.slice(1)}`);
}

/** A current confirmed native capture, not a self-reported contact or domain ownership claim. */
export interface NativeProjectContact {
  projectId: string;
  sourceId: string;
  sourceVersionId: string;
  sourceUrl: string;
  rawHash: string;
  locator: string;
  hash: string;
  cityNames: string[];
}
