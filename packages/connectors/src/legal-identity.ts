import type { NormalizedSourceRecord } from "./types.js";

const CORPORATE_BIN = /^\d{4}[4-6]\d{7}$/;

/** Exact legal-name comparison only: no substring, transliteration or fuzzy matching. */
export function legalNameKey(name: string): string {
  return name.normalize("NFKC").toLocaleLowerCase("ru").replace(/\s+/gu, " ").trim()
    .replace(/товарищество с ограниченной ответственностью|акционерное общество|жауапкершілігі шектеулі серіктестігі|жауапкершілігі шектеулі серіктестік/gu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/^(?:тоо|нао|ао|ақ|жшс|llp|jsc)\s+|\s+(?:тоо|нао|ао|ақ|жшс|llp|jsc)$/gu, "")
    .replace(/\s+/gu, " ").trim();
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Select one registration from a complete, available data-egov name response.
 * Normalization accepts available fetches only; callers must also retain discovery access.
 * Raw response saturation is never inferred from the BIN-grouped record count.
 */
export function selectNamedRegistration(query: string, records: NormalizedSourceRecord[]): { record: NormalizedSourceRecord; name: string; bin: string } | null {
  const key = legalNameKey(query);
  if (!key || !records.length) return null;
  let returnedRows: number | undefined;
  const exact: { record: NormalizedSourceRecord; name: string; bin: string }[] = [];
  const inspectedRows: number[] = [];
  for (const record of records) {
    const lookup = record.metadata.nameLookup;
    if (record.sourceId !== "data-egov" || record.extractionStatus !== "ready" || !object(lookup) || typeof lookup.query !== "string" ||
      legalNameKey(lookup.query) !== key || typeof lookup.returnedRows !== "number" || !Number.isInteger(lookup.returnedRows) ||
      lookup.returnedRows < 1 || lookup.returnedRows >= 5 || returnedRows !== undefined && returnedRows !== lookup.returnedRows) return null;
    returnedRows = lookup.returnedRows;
    const rowCount = lookup.returnedRows;
    const reported = record.metadata.sourceReported;
    const variants = record.metadata.sourceReportedRows;
    if (!object(reported) || !Array.isArray(variants)) return null;
    let matchingVariant = false;
    for (const variant of variants) {
      if (!object(variant) || !object(variant.fields) || !Array.isArray(variant.sourceRowIndices) || !variant.sourceRowIndices.length ||
        variant.sourceRowIndices.some(index => typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= rowCount)) return null;
      inspectedRows.push(...variant.sourceRowIndices);
      matchingVariant ||= [variant.fields.nameru, variant.fields.namekz].some(value => typeof value === "string" && legalNameKey(value) === key);
    }
    const names = [reported.nameru, reported.namekz].filter((name): name is string => typeof name === "string" && Boolean(name.trim()));
    const name = names.find(value => legalNameKey(value) === key);
    if (matchingVariant && (!name || variants.length !== 1)) return null;
    if (!name) continue;
    const conflicts = record.metadata.conflictingFields;
    if (variants.length !== 1 || !Array.isArray(conflicts) || conflicts.length ||
      typeof reported.bin !== "string" || !CORPORATE_BIN.test(reported.bin) || reported.bin !== record.externalId ||
      !record.participants.some(participant => participant.bin === reported.bin && participant.role === "legal_entity")) return null;
    exact.push({ record, name, bin: reported.bin });
  }
  // Missing BIN-grouped candidates indicate that the bounded response was not inspected in full.
  if (records.length > returnedRows! || exact.length !== 1) return null;
  if (inspectedRows.length !== returnedRows || new Set(inspectedRows).size !== returnedRows) return null;
  return exact[0]!;
}
