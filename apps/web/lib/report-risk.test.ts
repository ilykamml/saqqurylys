import assert from "node:assert/strict";
import test from "node:test";
import { createDemoData } from "../../../packages/domain/src/demo";
import { reportRiskViews } from "./report-risk";

function fixture() {
  const data = createDemoData();
  const report = structuredClone(data.projects[0]!.report.report!);
  const material = structuredClone(data.materials[0]!);
  const saved = structuredClone(material.versions[0]!);
  saved.id = "saved-material-version";
  saved.sourceVersionId = "saved-source-version";
  saved.title = "Сохранённая реклама";
  saved.fragments = [{ ...saved.fragments[0]!, id: "saved-proof", sourceVersionId: saved.sourceVersionId, public: true }];
  const current = structuredClone(saved);
  current.id = "current-material-version";
  current.sourceVersionId = "current-source-version";
  current.title = "Изменившаяся реклама";
  current.fragments[0]!.sourceVersionId = current.sourceVersionId;
  material.rights = "public";
  material.versions = [saved, current];
  material.currentVersionId = current.id;
  report.inputVersionIds = [saved.sourceVersionId];
  const risk = report.body.projectSnapshot!.risk!;
  risk.score = 10;
  for (const factor of risk.factors) {
    factor.state = "unknown";
    factor.explanation = "Служебное объяснение не должно заменять отсутствие данных";
    factor.evidenceIds = [];
  }
  const confirmed = risk.factors.find(factor => factor.code === "R3")!;
  confirmed.state = "confirmed";
  confirmed.weight = 10;
  confirmed.explanation = "Сохранена реклама строящегося ЖК";
  confirmed.evidenceIds = ["saved-proof"];
  return { report, material, saved, risk };
}

test("score evidence links to the report's saved capture, not the current material", () => {
  const { report, material, saved } = fixture();
  const factor = reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!;
  assert.equal(factor.points, 10);
  assert.equal(factor.explanation, "Сохранена реклама строящегося ЖК");
  assert.deepEqual(factor.evidence.map(source => source.title), [saved.title]);
  const target = new URL(factor.evidence[0]!.href, "https://example.test");
  assert.equal(target.searchParams.get("version"), saved.id);
  assert.equal(target.searchParams.get("report"), report.id);
  assert.equal(target.hash, "#fragment-saved-proof");
});

test("unknown is no data, not zero points or an invented evidence link", () => {
  const { report, material, risk } = fixture();
  risk.factors.find(factor => factor.code === "R1")!.evidenceIds = ["saved-proof"];
  for (const lang of ["ru", "kz"] as const) {
    const factor = reportRiskViews(report, [material], lang).find(factor => factor.code === "R1")!;
    assert.equal(factor.points, null);
    assert.equal(factor.explanation, lang === "ru" ? "Нет данных" : "Деректер жоқ");
    assert.deepEqual(factor.evidence, []);
  }
});

test("current rights restrictions hide proof without rewriting historical awarded points", () => {
  const { report, material, saved } = fixture();
  material.rights = "restricted";
  let factor = reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!;
  assert.equal(factor.points, 10);
  assert.deepEqual(factor.evidence, []);
  material.rights = "public";
  saved.fragments[0]!.public = false;
  factor = reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!;
  assert.equal(factor.points, 10);
  assert.deepEqual(factor.evidence, []);
});

test("a material report uses its saved assessment and never invents a missing historical score", () => {
  const { report, material, risk } = fixture();
  report.subject = { type: "material", id: material.id };
  report.body.subject = report.subject;
  report.body.riskAssessment = structuredClone(risk);
  delete report.body.projectSnapshot;
  let factors = reportRiskViews(report, [material], "ru");
  const confirmed = factors.find(factor => factor.code === "R3")!;
  assert.equal(confirmed.points, 10);
  assert.deepEqual(confirmed.evidence.map(source => source.title), ["Сохранённая реклама"]);
  delete report.body.riskAssessment;
  factors = reportRiskViews(report, [material], "ru");
  assert.deepEqual(factors.map(factor => [factor.code, factor.points, factor.explanation, factor.evidence]), [
    ["R1", null, "Нет данных", []], ["R2", null, "Нет данных", []], ["R3", null, "Нет данных", []],
    ["R4", null, "Нет данных", []], ["R5", null, "Нет данных", []], ["R6", null, "Нет данных", []],
  ]);
});
