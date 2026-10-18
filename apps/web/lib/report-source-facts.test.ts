import assert from "node:assert/strict";
import test from "node:test";
import { createDemoData } from "../../../packages/domain/src/demo";
import { snapshotSourceFacts } from "../../../packages/analysis-contracts/src/structured-facts";
import { reportSourceFactViews } from "./report-source-facts";

function savedReport(data: unknown, sourceId = "egkn") {
  const material = structuredClone(createDemoData().materials[0]!);
  material.id = "source-material";
  material.sourceId = sourceId;
  material.sourceName = "Исходный источник";
  material.rights = "public";
  const text = JSON.stringify(data);
  const version = { ...material.versions[0]!, id: "used-material-v1", version: 1, sourceVersionId: "used-capture-v1", extractionVersion: "normalized-1", contentType: "application/json", text,
    fragments: [{ ...material.versions[0]!.fragments[0]!, id: "used-evidence", materialId: material.id, sourceVersionId: "used-capture-v1", extractionVersion: "normalized-1", text, public: true }] };
  material.versions = [version, { ...version, id: "latest-material-v2", version: 2, sourceVersionId: "latest-capture-v2", extractionVersion: "normalized-2", text: JSON.stringify({ address: "Новый адрес", priceSquareFrom: 999999 }) }];
  material.currentVersionId = "latest-material-v2";
  const report = material.report.report!;
  report.id = "saved-project-report";
  report.inputVersionIds = [version.sourceVersionId];
  report.body.summary = "Официальный источник сообщает о споре";
  report.body.findings = [];
  report.body.sourceFacts = snapshotSourceFacts({ sourceId, contentType: version.contentType, extractionVersion: version.extractionVersion, text,
    materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId, scope: { projectId: "project", partIds: ["building-a"], companyBins: [] }, companyBins: [], evidence: version.fragments });
  return { material, report, version };
}

test("land purpose and distinct area labels remain visible despite an unrelated prose summary, and open the exact used version", () => {
  const { material, report } = savedReport({ features: [{ layerRole: "land_parcel", address: "Есенберлина, 56", purpose: "Для строительства жилого комплекса", purposeKk: "Тұрғын үй кешенін салу үшін", statedAreaM2: 5045, polygonAreaM2: 5041 }] });
  const original = JSON.stringify(report);
  for (const language of ["ru", "kz"] as const) {
    const groups = reportSourceFactViews(report, [material], language);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.version, 1);
    assert.ok(groups[0]!.href.includes("version=used-material-v1"));
    assert.ok(groups[0]!.href.includes("report=saved-project-report"));
    const rows = groups.flatMap(group => group.sections.flatMap(section => section.rows));
    assert.ok(rows.some(row => row.value === (language === "ru" ? "Для строительства жилого комплекса" : "Тұрғын үй кешенін салу үшін")));
    assert.equal(rows.filter(row => row.label === (language === "ru" ? "Назначение" : "Мақсаты")).length, 1);
    const stated = rows.find(row => row.value.replace(/\s/gu, "") === "5045")!;
    const polygon = rows.find(row => row.value.replace(/\s/gu, "") === "5041")!;
    assert.notEqual(stated.label, polygon.label);
    assert.equal(JSON.stringify(groups).includes("Новый адрес"), false);
  }
  assert.equal(JSON.stringify(report), original);
});

test("advertised address, price, completion and attributed status survive a report without model findings", () => {
  const { material, report } = savedReport({ address: "Есенберлина, 94", stateText: "Сдан в эксплуатацию", priceSquareFrom: 550000, completion: { value: "2025-Q3" } }, "krisha");
  const rows = reportSourceFactViews(report, [material], "ru").flatMap(group => group.sections.flatMap(section => section.rows));
  assert.ok(rows.some(row => row.value === "Есенберлина, 94"));
  assert.ok(rows.some(row => row.value === "Сдан в эксплуатацию"));
  assert.ok(rows.some(row => /550\s?000/u.test(row.value) && row.value.includes("₸ за м²")));
  assert.ok(rows.some(row => row.label === "Плановое завершение строительства"));
  assert.equal(report.body.findings.length, 0);
  assert.equal(reportSourceFactViews(report, [material], "ru", "building-b").length, 0);
  assert.equal(reportSourceFactViews(report, [material], "ru", "building-a").length, 1);
});

test("old reports are not backfilled; internal facts ignore publication flags but require exact saved originals", () => {
  const { material, report } = savedReport({ address: "Есенберлина, 94", priceSquareFrom: 550000 }, "krisha");
  const historical = structuredClone(report);
  delete historical.body.sourceFacts;
  assert.deepEqual(reportSourceFactViews(historical, [material], "ru"), []);
  assert.deepEqual(reportSourceFactViews(report, [{ ...material, rights: "metadata_only" }], "ru"), reportSourceFactViews(report, [material], "ru"));
  assert.deepEqual(reportSourceFactViews(report, [{ ...material, versions: material.versions.slice(1) }], "ru"), []);
  const hidden = structuredClone(material);
  hidden.versions[0]!.fragments.forEach(fragment => { fragment.public = false; });
  assert.deepEqual(reportSourceFactViews(report, [hidden], "ru"), reportSourceFactViews(report, [material], "ru"));
  const altered = structuredClone(material);
  altered.versions[0]!.fragments[0]!.text = "Другая версия содержимого";
  assert.deepEqual(reportSourceFactViews(report, [altered], "ru"), []);
  assert.deepEqual(reportSourceFactViews({ ...report, inputVersionIds: [] }, [material], "ru"), []);
});
