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

function nativeStageFixture() {
  const value = fixture();
  value.material.sourceId = "krisha-projects";
  value.material.versions.forEach((version, index) => {
    version.contentType = "text/plain; charset=utf-8";
    version.extractionVersion = `krisha-projects-native-${index + 2}:public-facts-1:test`;
    version.metadata = { publicTextOnly: true };
    version.text = JSON.stringify({ stateText: index ? "Строящийся" : "Приостановлен" });
    version.fragments[0]!.id = index ? "current-proof" : "saved-proof";
    version.fragments[0]!.text = version.text;
    version.sourceVersionId = value.saved.sourceVersionId;
    version.fragments[0]!.sourceVersionId = value.saved.sourceVersionId;
  });
  return value;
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
    assert.equal(factor.microReason, lang === "ru" ? "Нет данных" : "Деректер жоқ");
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

test("the short advertising claim keeps the selected extraction and its source caveat", () => {
  const { report, material, saved, risk } = nativeStageFixture();
  const stored = risk.factors.find(factor => factor.code === "R3")!;
  stored.explanation = "Источник сообщает о приостановке. Это заявление рекламодателя, а не официальное подтверждение стадии.";
  const before = JSON.stringify({ report, material });
  for (const lang of ["ru", "kz"] as const) {
    const factor = reportRiskViews(report, [material], lang).find(factor => factor.code === "R3")!;
    assert.equal(factor.points, 10);
    assert.match(factor.microReason, /Krisha.*«Приостановлен»/u);
    assert.doesNotMatch(factor.microReason, /Строящийся/u);
    assert.ok(factor.microReason.split(/\s+/u).length >= 3 && factor.microReason.split(/\s+/u).length <= 8);
    assert.equal(factor.explanation, stored.explanation);
    assert.equal(new URL(factor.evidence[0]!.href, "https://example.test").searchParams.get("version"), saved.id);
  }
  assert.equal(JSON.stringify({ report, material }), before);
});

test("unavailable or mismatched proof cannot supply a new factual short reason", () => {
  for (const unavailable of ["rights", "private_fragment", "source_version"] as const) {
    const { report, material, saved } = nativeStageFixture();
    if (unavailable === "rights") material.rights = "restricted";
    if (unavailable === "private_fragment") saved.fragments[0]!.public = false;
    if (unavailable === "source_version") saved.fragments[0]!.sourceVersionId = "unrelated-capture";
    const factor = reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!;
    assert.equal(factor.points, 10);
    assert.deepEqual(factor.evidence, []);
    assert.doesNotMatch(factor.microReason, /Krisha|Приостановлен|Строящийся/u);
  }
});

test("a partial historical assessment leaves missing categories unknown", () => {
  const { report, material, risk } = fixture();
  risk.factors = risk.factors.filter(factor => factor.code === "R3");
  const factors = reportRiskViews(report, [material], "ru");
  assert.deepEqual(factors.map(factor => factor.code), ["R1", "R2", "R3", "R4", "R5", "R6"]);
  assert.equal(factors.find(factor => factor.code === "R3")!.points, 10);
  for (const factor of factors.filter(factor => factor.code !== "R3")) {
    assert.equal(factor.points, null);
    assert.equal(factor.microReason, "Нет данных");
    assert.deepEqual(factor.evidence, []);
  }
});

test("refutation is not presented as an independently confirmed construction stage", () => {
  const { report, material, risk } = nativeStageFixture();
  const stored = risk.factors.find(factor => factor.code === "R3")!;
  stored.state = "refuted";
  stored.explanation = "Основание начисления опровергнуто, прежняя рекламная стадия не доказывает текущее состояние.";
  const factor = reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!;
  assert.equal(factor.points, 0);
  assert.doesNotMatch(factor.microReason, /Приостановлен|Строящийся/u);
  assert.equal(factor.explanation, stored.explanation);
  assert.equal(factor.evidence.length, 1);
});

test("one source heading retains every historical R4 fragment without merging a different article with the same title", () => {
  const { report, material, saved, risk } = fixture();
  saved.version = 1;
  saved.fragments.push({ ...saved.fragments[0]!, id: "second-proof" });
  const newer = structuredClone(saved);
  newer.id = "second-extraction";
  newer.version = 2;
  newer.fragments = [{ ...newer.fragments[0]!, id: "third-proof" }];
  material.versions.push(newer);
  const other = structuredClone(material);
  other.id = "different-article";
  other.versions = [{ ...structuredClone(saved), id: "other-extraction", sourceVersionId: "other-capture", fragments: [{ ...saved.fragments[0]!, id: "other-proof", sourceVersionId: "other-capture" }] }];
  report.inputVersionIds.push("other-capture");
  risk.score = 15;
  risk.factors.find(factor => factor.code === "R3")!.state = "unknown";
  const stored = risk.factors.find(factor => factor.code === "R4")!;
  stored.state = "confirmed";
  stored.evidenceIds = ["saved-proof", "second-proof", "third-proof", "saved-proof", "other-proof"];
  const before = JSON.stringify({ report, material, other });
  const factor = reportRiskViews(report, [material, other], "ru").find(factor => factor.code === "R4")!;
  assert.deepEqual(factor.evidence.map(source => source.materialId), [material.id, other.id]);
  assert.deepEqual(factor.evidence.map(source => source.title), [saved.title, saved.title]);
  assert.deepEqual(factor.evidence[0]!.selections.map(selection => {
    const target = new URL(selection.href, "https://example.test");
    return [target.searchParams.get("version"), target.hash];
  }), [
    [saved.id, "#fragment-saved-proof"],
    [saved.id, "#fragment-second-proof"],
    [newer.id, "#fragment-third-proof"],
  ]);
  assert.equal(factor.points, 15);
  assert.equal(JSON.stringify({ report, material, other }), before);
});

test("R3 resolves an authenticated native publisher passage without making arbitrary private fragments visible", () => {
  const { report, material, saved, risk } = fixture();
  material.kind = "advertisement"; material.sourceId = "meta-ads";
  const text = "Узнайте условия покупки квартир.";
  const fragment = { ...saved.fragments[0]!, id: `${saved.id}-native-publisher-body`, public: false, text,
    extractionVersion: saved.extractionVersion, locator: `json:meta-ad:1549679196454906/text:offset:0-${text.length}` };
  saved.fragments = [fragment];
  saved.metadata = { id: "1549679196454906", internalSourceReading: { versionId: saved.id, fragments: [fragment] } };
  risk.factors.find(factor => factor.code === "R3")!.evidenceIds = [fragment.id];
  const factor = reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!;
  assert.equal(factor.evidence.length, 1);
  const link = new URL(factor.evidence[0]!.href, "https://example.test");
  assert.equal(link.searchParams.get("version"), saved.id);
  assert.equal(link.searchParams.get("report"), report.id);
  assert.equal(link.hash, `#fragment-${fragment.id}`);
  for (const invalid of [
    { ...fragment, sourceVersionId: "foreign-capture" },
    { ...fragment, extractionVersion: "foreign-extraction" },
    { ...fragment, locator: `json:meta-ad:2511074262746069/text:offset:0-${text.length}` },
    { ...fragment, text: "Другой текст такой же длины......" },
  ]) {
    saved.fragments = [invalid];
    assert.deepEqual(reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!.evidence, []);
  }
  saved.fragments = [fragment]; delete saved.metadata.internalSourceReading;
  assert.deepEqual(reportRiskViews(report, [material], "ru").find(factor => factor.code === "R3")!.evidence, []);
});
