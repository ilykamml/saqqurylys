import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceView } from "@saq/ui";
import { groupReportEvidence } from "./report-evidence";

const source: EvidenceView = { id: "fragment-v1-page1", href: "/materials/document?version=v1&report=report#fragment-v1-page1", title: "Исторический документ", locator: "Страница 1", version: "Версия 1",
  quote: "Первая точная выдержка", publisher: "Официальный источник", sourceUrl: "https://example.test/original", authors: ["Редакция"] };

test("repeated citations from one immutable fragment share attribution while separate quotations are not stitched", () => {
  const later = { ...source, quote: "Другая, несмежная выдержка" };
  const original = JSON.stringify([source, later]);
  const groups = groupReportEvidence([source, later, { ...source }]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.source.href, source.href);
  assert.deepEqual(groups[0]!.selections.map(item => item.quote), [source.quote, later.quote]);
  assert.equal(groups[0]!.source.publisher, source.publisher);
  assert.deepEqual(groups[0]!.source.authors, ["Редакция"]);
  assert.equal(JSON.stringify([source, later]), original);
});

test("different pages of one version share attribution without losing their quotations or page locations", () => {
  const nextVersion = { ...source, id: "fragment-v2-page1", href: "/materials/document?version=v2&report=report#fragment-v2-page1", version: "Версия 2" };
  const nextPage = { ...source, id: "fragment-v1-page2", href: "/materials/document?version=v1&report=report#fragment-v1-page2", locator: "Страница 2" };
  const otherSource = { ...source, id: "other-evidence", href: "/materials/other?version=v1&report=report#other-evidence", sourceUrl: "https://example.test/other" };
  const groups = groupReportEvidence([source, nextVersion, nextPage, otherSource]);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0]!.selections.map(item => [item.id, item.quote, item.locator, item.href]), [
    [source.id, source.quote, source.locator, source.href],
    [nextPage.id, nextPage.quote, nextPage.locator, nextPage.href],
  ]);
  assert.equal(groups[0]!.source.href, "/materials/document?version=v1&report=report");
  assert.equal(groups[1]!.source.href, nextVersion.href);
  assert.equal(groups[2]!.source.href, otherSource.href);
  assert.deepEqual(groupReportEvidence([]), []);
});

test("structured selections retain separate exact range links without quotation previews", () => {
  const first: EvidenceView = { ...source, quote: "", href: "/materials/document?version=v1&report=report#citation-fragment-v1-page1-10-20" };
  const second: EvidenceView = { ...first, href: "/materials/document?version=v1&report=report#citation-fragment-v1-page1-30-40" };
  const before = JSON.stringify([first, second]);
  const groups = groupReportEvidence([first, second, first]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.selections, [first, second]);
  assert.equal(JSON.stringify([first, second]), before);
});
