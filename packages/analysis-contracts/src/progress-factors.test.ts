import assert from "node:assert/strict";
import test from "node:test";
import { deriveVerifiedProgressFactors } from "./progress-factors.js";
import type { ProgressReading, VerifiedProgressInput } from "./progress-factors.js";
import type { EvidenceCitation, EvidenceFragment, SourceVersionInput } from "./types.js";
import { scoreRisk } from "./scoring.js";

function inspectionFixture(claim = 80, actual = 40, differentDates = false): VerifiedProgressInput {
  const claimedAt = differentDates ? "2025-03-01" : "2025-03-10";
  const observedAt = "2025-03-10";
  const text = `ЖК «Учебный», блок А. По состоянию на ${claimedAt} по заявлению застройщика строительная готовность блока А составляет ${claim}%. Независимая проверка на дату ${observedAt} установила: фактическая строительная готовность блока А ${actual}%. Проверка сопоставляет заявленную и фактическую строительную готовность одного блока.`;
  const scope = { projectId: "project", partIds: ["part-a"], companyBins: [] };
  const fragment: EvidenceFragment = { id: "inspection-fragment", materialId: "inspection", sourceVersionId: "inspection-v1", extractionVersion: "native-1", text, page: 3, locator: "page:3:text:0" };
  const proof: EvidenceCitation = { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: text, start: 0, end: text.length };
  const source: SourceVersionInput = { id: fragment.sourceVersionId, materialId: fragment.materialId, contentHash: "retained-pdf-hash", fetchedAt: "2025-03-12T00:00:00Z", issuedAt: "2025-03-11", eventAt: observedAt, publishedAt: null,
    mediaType: "application/pdf", sourceUrl: "https://example.test/inspection.pdf", extractionStatus: "ready", identityStatus: "verified", subjects: [{ type: "project", id: "project" }], scope, kind: "official_notice" };
  const reading = (role: ProgressReading["attribution"]["role"], readyPercent: number, measuredAt: string): ProgressReading => ({ materialId: source.materialId, sourceVersionId: source.id, extractionVersion: fragment.extractionVersion,
    scope, extent: "part_set", objectLabel: "ЖК «Учебный»", partLabel: "блок А", readyPercent, metricKind: "overall_physical_readiness", measurementBasisId: "physical-readiness-of-block",
    metricLabel: "строительная готовность", denominatorLabel: "готовность блока А", measuredAt, dateBasis: "explicit_measurement",
    attribution: { role, label: role === "developer_statement" ? "по заявлению застройщика" : "Независимая проверка", evidence: [proof] },
    evidence: { value: [proof], date: [proof], metric: [proof], object: [proof] } });
  return { scope, bindingVerified: true, claimed: reading("developer_statement", claim, claimedAt), observed: reading("independent_measurement", actual, observedAt), sourceVersions: [source], fragments: [fragment], observationCutoffAt: "2025-03-15T00:00:00Z",
    ...(differentDates ? { comparison: { kind: "explicit_inspection_comparison", basis: text, evidence: [proof] } } : {}) };
}

function replaceText(input: VerifiedProgressInput, before: string, after: string): void {
  for (const fragment of input.fragments) fragment.text = fragment.text.replaceAll(before, after);
  const citations = [...Object.values(input.claimed!.evidence).flat(), ...input.claimed!.attribution.evidence, ...Object.values(input.observed!.evidence).flat(), ...input.observed!.attribution.evidence, ...(input.comparison?.evidence ?? [])];
  for (const citation of new Set(citations)) { citation.quote = citation.quote.replaceAll(before, after); citation.end = citation.start + citation.quote.length; }
  if (input.comparison) input.comparison.basis = input.comparison.basis.replaceAll(before, after);
}

test("one retained inspection can attribute both readings without publisher BIN, developer-domain ownership or two URLs", () => {
  const input = inspectionFixture(80, 60, true);
  const facts = deriveVerifiedProgressFactors(input);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.criterion, "comparable_progress_gap");
  assert.deepEqual(facts[0]!.details?.sourceVersionIds, ["inspection-v1"]);
  assert.equal(scoreRisk(facts).score, 10);
  for (const citation of facts[0]!.evidence) assert.equal(input.fragments[0]!.text.slice(citation.start, citation.end), citation.quote);
});

test("different observation dates need a documented comparison, not a blanket time tolerance", () => {
  const input = inspectionFixture(80, 40, true);
  assert.equal(deriveVerifiedProgressFactors(input).length, 1);
  delete input.comparison;
  assert.deepEqual(deriveVerifiedProgressFactors(input), []);
  input.observed!.measuredAt = "2026-03-10";
  assert.deepEqual(deriveVerifiedProgressFactors(input), []);
});

test("an equal named month without a common reporting cutoff is not an invented same-day measurement", () => {
  const input = inspectionFixture();
  input.claimed!.measuredAt = input.observed!.measuredAt = "2025-03";
  assert.deepEqual(deriveVerifiedProgressFactors(input), []);
});

test("source binding, exact part identity and extraction lineage are required even for a large gap", () => {
  for (const mutate of [
    (input: VerifiedProgressInput) => { input.bindingVerified = false; },
    (input: VerifiedProgressInput) => { input.observed!.scope = { ...input.scope, partIds: ["part-b"] }; },
    (input: VerifiedProgressInput) => { input.observed!.extent = "whole_project"; },
    (input: VerifiedProgressInput) => { input.observed!.extractionVersion = "another-extraction"; },
    (input: VerifiedProgressInput) => { input.observed!.evidence.value = [{ ...input.observed!.evidence.value[0]!, sourceVersionId: "obsolete-version" }]; },
    (input: VerifiedProgressInput) => { input.sourceVersions[0]!.identityStatus = "uncertain"; },
    (input: VerifiedProgressInput) => { input.sourceVersions[0]!.extractionStatus = "needs_ocr"; },
  ]) {
    const input = inspectionFixture(); mutate(input);
    assert.deepEqual(deriveVerifiedProgressFactors(input), []);
  }
});

test("distinct source denominators, financial usage, work sections and a developer repost cannot become an independent pair", () => {
  for (const mutate of [
    (input: VerifiedProgressInput) => { input.observed!.metricKind = "cumulative_smr"; input.observed!.measurementBasisId = "khc_table3:cumulative_smr"; },
    (input: VerifiedProgressInput) => { input.observed!.denominatorLabel = "другая база"; },
    (input: VerifiedProgressInput) => { input.claimed!.metricKind = input.observed!.metricKind = "financial_utilization"; },
    (input: VerifiedProgressInput) => { input.claimed!.metricKind = input.observed!.metricKind = "work_section"; },
    (input: VerifiedProgressInput) => { input.observed!.attribution.role = "developer_statement"; },
    (input: VerifiedProgressInput) => { input.observed!.attribution.label = input.claimed!.attribution.label; },
    (input: VerifiedProgressInput) => { replaceText(input, "строительная готовность", "готовность фундамента"); input.claimed!.metricLabel = input.observed!.metricLabel = "готовность фундамента"; },
  ]) {
    const input = inspectionFixture(); mutate(input);
    assert.deepEqual(deriveVerifiedProgressFactors(input), []);
  }
});

test("a publication date or capture date, a future target and an undated value do not substitute for source observation dates", () => {
  const published = inspectionFixture();
  replaceText(published, "По состоянию на", "Опубликовано"); replaceText(published, "на дату", "опубликовано");
  assert.deepEqual(deriveVerifiedProgressFactors(published), []);
  const planned = inspectionFixture(); replaceText(planned, "составляет 80%", "будет составлять 80%");
  assert.deepEqual(deriveVerifiedProgressFactors(planned), []);
  const undated = inspectionFixture(); undated.claimed!.measuredAt = "2025-02-28";
  assert.deepEqual(deriveVerifiedProgressFactors(undated), []);
  const afterCapture = inspectionFixture(); afterCapture.sourceVersions[0]!.fetchedAt = "2025-03-01T00:00:00Z";
  assert.deepEqual(deriveVerifiedProgressFactors(afterCapture), []);
});

test("newer or conflicting admitted observations prevent stale-history gap selection", () => {
  const input = inspectionFixture();
  const text = "ЖК «Учебный», блок А. Независимая проверка: на дату 2025-03-11 строительная готовность блока А составляет 75%.";
  const fragment: EvidenceFragment = { ...input.fragments[0]!, id: "new-evidence", text, sourceVersionId: "new-version", materialId: "new-material" };
  const proof: EvidenceCitation = { evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: text, start: 0, end: text.length };
  input.fragments = [...input.fragments, fragment];
  input.sourceVersions = [...input.sourceVersions, { ...input.sourceVersions[0]!, id: fragment.sourceVersionId, materialId: fragment.materialId }];
  input.otherReadings = [{ ...input.observed!, sourceVersionId: fragment.sourceVersionId, materialId: fragment.materialId, measuredAt: "2025-03-11", readyPercent: 75,
    attribution: { ...input.observed!.attribution, evidence: [proof] }, evidence: { value: [proof], date: [proof], metric: [proof], object: [proof] } }];
  assert.deepEqual(deriveVerifiedProgressFactors(input), []);
});

test("a supported below-threshold gap stays unknown, while an independently supported reversed discrepancy still qualifies", () => {
  assert.deepEqual(deriveVerifiedProgressFactors(inspectionFixture(80, 60.001)), []);
  assert.equal(deriveVerifiedProgressFactors(inspectionFixture(40, 80)).length, 1);
});
