import assert from "node:assert/strict";
import test from "node:test";
import { deriveVerifiedOverdueFactors, type OverdueCompletionCard } from "./overdue-factors.js";
import { RISK_CRITERIA } from "./scoring.js";
import type { AnalysisScope, EvidenceFragment } from "./types.js";
import { validateEvidenceCitation } from "./validation.js";

const wholeProject: AnalysisScope = { projectId: "project-ainalaiyn", partIds: [], companyBins: [] };

interface CardFixture {
  card: OverdueCompletionCard;
  fragment: EvidenceFragment;
}

function cardFixture(value: string, sourceVersionId = "homeportal-1241", scope: AnalysisScope = wholeProject): CardFixture {
  const quote = `planned_completion: ${value}`;
  const text = `ЖК\n${quote}\nКонец карточки`;
  const fragment: EvidenceFragment = { id: `${sourceVersionId}-evidence`, materialId: `${sourceVersionId}-material`, sourceVersionId,
    text, locator: "normalized:planned_completion", extractionVersion: "normalized-test-1" };
  const card: OverdueCompletionCard = { sourceVersionId, scope, plannedCompletion: { value,
    evidence: { evidenceId: fragment.id, sourceVersionId, quote, start: 3, end: 3 + quote.length } }, actualCompletion: { state: "absent" } };
  return { card, fragment };
}

function derive(fixtures: CardFixture[], asOf = "2026-10-16", scope = wholeProject) {
  return deriveVerifiedOverdueFactors({ asOf, scope, bindingVerified: true, cards: fixtures.map(item => item.card), fragments: fixtures.map(item => item.fragment) });
}

test("sanitized AINALAIYN whole-project assertion confirms calendar R6, preserving the raw public quotation", () => {
  const item = cardFixture("2025-12-31");
  // The real public source quotes the local date, while normalization supplies the canonical value.
  const quote = "planned_completion: 31.12.2025";
  item.fragment.text = `ЖК\n${quote}\nКонец карточки`;
  item.card.plannedCompletion!.evidence = { ...item.card.plannedCompletion!.evidence, quote, end: 3 + quote.length };
  const [fact] = derive([item]);
  assert.ok(fact);
  assert.equal(fact.factor, "R6");
  assert.equal(fact.state, "confirmed");
  assert.equal(fact.verifiedBy, "deterministic");
  assert.equal(fact.criterion, RISK_CRITERIA.R6);
  assert.deepEqual(fact.scope, wholeProject);
  assert.deepEqual(fact.evidence, [item.card.plannedCompletion!.evidence]);
  assert.equal(validateEvidenceCitation(fact.evidence[0]!, [item.fragment]), null);
  assert.equal(fact.details?.asOf, "2026-10-16");
  assert.equal(fact.details?.plannedCompletion, "2025-12-31");
  assert.equal(fact.details?.deadlineEnd, "2025-12-31");
  assert.equal(fact.details?.delayDays, 289);
  assert.equal(fact.details?.actualCommissioningDate, null);
  assert.equal(fact.details?.deadlineDisagreement, false);
  assert.ok(String(fact.details?.materialityBasis).includes("5127"));
});

test("Asyl Tau's Homeportal July 2027 and Krisha Q4 2026 are both future negatives", () => {
  const scope = { ...wholeProject, projectId: "project-asyl-tau" };
  assert.deepEqual(derive([cardFixture("2027-07-31", "homeportal-1375", scope), cardFixture("2026-Q4", "krisha-asyl", scope)], "2026-10-16", scope), []);
});

test("a deadline is overdue only after its complete calendar range", () => {
  for (const [value, endpoint, following] of [
    ["2026-10-16", "2026-10-16", "2026-10-17"],
    ["2026-02", "2026-02-28", "2026-03-01"],
    ["2024-02", "2024-02-29", "2024-03-01"],
    ["2026-Q1", "2026-03-31", "2026-04-01"],
    ["2026-Q2", "2026-06-30", "2026-07-01"],
    ["2026-Q3", "2026-09-30", "2026-10-01"],
    ["2026-Q4", "2026-12-31", "2027-01-01"],
    ["2026", "2026-12-31", "2027-01-01"],
    ["0099-02", "0099-02-28", "0099-03-01"],
    ["9999", "9999-12-31", "9999-12-31"],
  ]) {
    const item = cardFixture(value!);
    assert.deepEqual(derive([item], endpoint!), [], value);
    if (following !== endpoint) {
      const [fact] = derive([item], following!);
      assert.equal(fact?.details?.deadlineEnd, endpoint, value);
      assert.equal(fact?.details?.delayDays, 1, value);
      assert.equal(fact?.details?.plannedCompletion, value);
    }
  }
});

test("elapsed calendar days do not drift across DST transitions", () => {
  assert.equal(derive([cardFixture("2026-03-28")], "2026-03-30")[0]?.details?.delayDays, 2);
  assert.equal(derive([cardFixture("2026-10-24")], "2026-10-26")[0]?.details?.delayDays, 2);
});

test("strict canonical endpoints reject invalid dates, timestamps and multi-phase prose", () => {
  for (const value of ["2026-02-29", "2025-04-31", "2026-00", "2026-13", "2026-Q0", "2026-Q5", "2026-Q01", "0000", "2026-1", "2026-01-1", "2026-01-00", "31.12.2025", "2025-12-31T00:00:00Z", "2025-Q4; 2026-Q4", "1 очередь — IV квартал 2025, 2 очередь — IV квартал 2026", " 2025 "]) {
    assert.deepEqual(derive([cardFixture(value)]), [], value);
  }
  for (const asOf of ["2026", "2026-10", "2026-02-29", "2026-10-16T00:00:00Z", "0000-10-16", "2026-13-01", ""]) {
    assert.deepEqual(derive([cardFixture("2025")], asOf), [], asOf);
  }
});

test("binding and exact project, part and company assertion scope are required", () => {
  const item = cardFixture("2025");
  assert.deepEqual(deriveVerifiedOverdueFactors({ asOf: "2026-10-16", bindingVerified: false, scope: wholeProject, cards: [item.card], fragments: [item.fragment] }), []);
  for (const scope of [
    { ...wholeProject, projectId: "other-project" },
    { ...wholeProject, projectId: null },
    { ...wholeProject, partIds: ["Пятно 1"] },
    { ...wholeProject, companyBins: ["220740026935"] },
  ]) assert.deepEqual(derive([item], "2026-10-16", scope), []);
  const partScope = { ...wholeProject, partIds: ["building-a", "building-b"], companyBins: ["220740026935", "220740026936"] };
  const part = cardFixture("2025", "part-source", partScope);
  assert.deepEqual(derive([part]), []);
  assert.deepEqual(derive([part], "2026-10-16", { ...partScope, partIds: ["building-a"] }), []);
  const reordered = { ...partScope, partIds: [...partScope.partIds].reverse(), companyBins: [...partScope.companyBins].reverse() };
  assert.deepEqual(derive([part], "2026-10-16", reordered)[0]?.scope, reordered);
});

test("actual commissioning evidence from the same card or a different current card suppresses R6", () => {
  const planned = cardFixture("2025");
  const actual = cardFixture("2024", "actual-source");
  actual.fragment.text = "commissioning_act_date: 2026-01-15";
  actual.card.actualCompletion = { state: "present", value: "2026-01-15", evidence: {
    evidenceId: actual.fragment.id, sourceVersionId: actual.card.sourceVersionId, quote: actual.fragment.text, start: 0, end: actual.fragment.text.length,
  } };
  actual.card.plannedCompletion = null;
  assert.deepEqual(derive([planned, actual]), []);
  planned.card.actualCompletion = actual.card.actualCompletion;
  assert.deepEqual(derive([planned]), []);
});

test("unavailable or invalid actual data is never fabricated into absence", () => {
  const planned = cardFixture("2025");
  planned.card.actualCompletion = { state: "unavailable" };
  assert.deepEqual(derive([planned]), []);
  const other = cardFixture("2024", "other");
  other.card.plannedCompletion = null;
  assert.equal(derive([other, planned]).length, 1);
  planned.card.actualCompletion = { state: "present", value: "not-a-date", evidence: { evidenceId: "missing", sourceVersionId: "missing", quote: "invalid", start: 0, end: 7 } };
  assert.deepEqual(derive([other, planned]), []);
});

test("wrong-scope actual counterevidence is not generalized to another assertion", () => {
  const planned = cardFixture("2025");
  const other = cardFixture("2025", "other", { ...wholeProject, partIds: ["Пятно 1"] });
  other.card.actualCompletion = { state: "unavailable" };
  assert.equal(derive([planned, other]).length, 1);
});

test("a current or future alternative blocks confirmation regardless of card order", () => {
  const expired = cardFixture("2025", "earlier");
  for (const value of ["2026-10-16", "2026-10", "2026-Q4", "2027"]) {
    const alternative = cardFixture(value, "alternative");
    assert.deepEqual(derive([expired, alternative]), []);
    assert.deepEqual(derive([alternative, expired]), []);
  }
});

test("explicit authoritative absence tolerates generic missing actual fields but not a future planned alternative", () => {
  const authoritative = cardFixture("2025-12-31", "homeportal");
  const generic = cardFixture("2026-Q3", "krisha");
  generic.card.actualCompletion = { state: "unavailable" };
  const [fact] = derive([authoritative, generic]);
  assert.equal(fact?.details?.deadlineDisagreement, true);
  assert.equal(fact?.details?.delayDays, 16);
  assert.equal(fact?.evidence.length, 2);
  generic.card.plannedCompletion!.value = "2026-Q4";
  generic.fragment.text = generic.fragment.text.replace("2026-Q3", "2026-Q4");
  generic.card.plannedCompletion!.evidence.quote = generic.card.plannedCompletion!.evidence.quote.replace("2026-Q3", "2026-Q4");
  assert.deepEqual(derive([authoritative, generic]), []);
});

test("all elapsed conflicting assertions confirm only a conservative minimum, with every exact citation", () => {
  const earlier = cardFixture("2025-03-31", "earlier-source");
  const later = cardFixture("2026-Q3", "later-source");
  const [fact] = derive([earlier, later]);
  assert.ok(fact);
  assert.equal(fact.details?.deadlineDisagreement, true);
  assert.equal(fact.details?.plannedCompletion, "2026-Q3");
  assert.equal(fact.details?.deadlineEnd, "2026-09-30");
  assert.equal(fact.details?.delayDays, 16);
  assert.equal(fact.evidence.length, 2);
  for (const citation of fact.evidence) assert.equal(validateEvidenceCitation(citation, [earlier.fragment, later.fragment]), null);
  assert.match(fact.explanation, /расходятся/);
  assert.match(fact.explanation, /официальное изменение срока не установлено/);
  assert.deepEqual(derive([later, earlier]), [fact]);
});

test("repeat assertions deduplicate without inventing revisions or dropping independent evidence", () => {
  const first = cardFixture("2025-Q4", "first");
  const second = cardFixture("2025-Q4", "second");
  const [fact] = derive([first, first, second, second]);
  assert.equal(fact?.evidence.length, 2);
  assert.equal(fact?.details?.deadlineDisagreement, false);
  assert.equal((fact?.details?.plannedAssertions as unknown[]).length, 2);
  assert.deepEqual(fact?.details?.sourceVersionIds, ["first", "second"]);
  assert.equal(JSON.stringify(fact).includes("supersedes"), false);
});

test("citations must match the public evidence, source version and exact range", () => {
  for (const damage of ["quote", "start", "end", "evidenceId", "sourceVersionId", "cardVersion"] as const) {
    const item = cardFixture("2025");
    const evidence = item.card.plannedCompletion!.evidence;
    if (damage === "quote") evidence.quote = "fabricated";
    if (damage === "start") evidence.start += 1;
    if (damage === "end") evidence.end += 1;
    if (damage === "evidenceId") evidence.evidenceId = "missing";
    if (damage === "sourceVersionId") evidence.sourceVersionId = "foreign";
    if (damage === "cardVersion") item.card.sourceVersionId = "foreign";
    assert.deepEqual(derive([item]), [], damage);
  }
  const item = cardFixture("2025");
  assert.deepEqual(deriveVerifiedOverdueFactors({ asOf: "2026-10-16", bindingVerified: true, scope: wholeProject, cards: [item.card], fragments: [] }), []);
});
