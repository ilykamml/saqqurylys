import assert from "node:assert/strict";
import test from "node:test";
import {
  materialDigestSchema,
  type MaterialDigest,
  type MaterialTextInput,
} from "../../../packages/analysis-contracts/src/index.js";
import { evaluateMicroMaterialRisk } from "./micro-risk.js";
import { validateDigest } from "./micro-material.js";
import { restoreWireDigest, toWireInput, wireMaterialDigestSchema, WIRE_INPUT_KEY } from "./micro-material-wire.js";

const input: MaterialTextInput = {
  key: "input-easton-v1",
  source: { ref: "source", name: "Источник", title: "Easton", author: null, dates: [] },
  object: { name: "Easton", city: "Оскемен", scope: { projectId: "project-easton", partIds: ["part-a"], companyBins: ["123456789012"] } },
  segments: [
    { ref: "00", text: "Строительство Easton продолжается.", kind: "prose" },
    { ref: "01", text: "Другой объект принадлежит иной компании.", kind: "prose" },
    { ref: "02", text: "Easton предлагается покупателям.", kind: "prose" },
  ],
  coverage: { complete: true, reason: null },
  alreadyCovered: [],
};

function digest(overrides: Partial<MaterialDigest> = {}): MaterialDigest {
  return {
    inputKey: input.key,
    status: "read",
    summary: "Easton строится, также описана другая компания.",
    category: "news",
    recommendations: [
      { factor: "R3", direction: "supports", reason: "Поддерживается буквальными сведениями об Easton.", references: ["00"] },
      { factor: "R2", direction: "supports", reason: "Утверждение относится к другой компании.", references: ["01"] },
    ],
    reportImpact: { value: true, reason: "Новые сведения об Easton и иной компании.", references: ["00", "01"] },
    statements: [
      { key: "easton-progress", text: "Строительство Easton продолжается.", references: ["00"], scope: { projectId: "project-easton", partIds: ["part-a"], companyBins: ["123456789012"] } },
      { key: "other-company", text: "Другой объект принадлежит иной компании.", references: ["01"], scope: { projectId: "project-easton", partIds: [], companyBins: ["999999999999"] } },
    ],
    unknowns: [],
    ...overrides,
  };
}

test("scope-invalid statements are isolated while independent project evidence survives", () => {
  const result = validateDigest(digest(), input);

  assert.equal(result.status, "partial");
  assert.deepEqual(result.statements.map(statement => statement.key), ["easton-progress"]);
  assert.deepEqual(result.recommendations.map(item => item.factor), ["R3"]);
  assert.deepEqual(result.reportImpact.references, ["00"]);
  assert.deepEqual(result.scopeExcludedReferences, ["01"]);
  assert.ok(!JSON.stringify(result).includes("иной компании"));
});
test("reordered part and company IDs match the same scope sets", () => {
  const reorderedInput: MaterialTextInput = {
    ...input,
    object: {
      ...input.object,
      scope: { projectId: "project-easton", partIds: ["part-a", "part-b"], companyBins: ["123456789012", "987654321098"] },
    },
  };
  const result = validateDigest(digest({
    recommendations: [],
    reportImpact: { value: true, reason: "Есть изменения.", references: ["00"] },
    statements: [
      { key: "same-scope", text: "Сведения относятся к тем же частям и компании.", references: ["00"], scope: { projectId: "project-easton", partIds: ["part-b", "part-a"], companyBins: ["987654321098", "123456789012"] } },
    ],
  }), reorderedInput);

  assert.equal(result.status, "read");
  assert.deepEqual(result.statements.map(statement => statement.key), ["same-scope"]);
  assert.deepEqual(result.scopeExcludedReferences, []);
});


test("project and part scope mismatches are excluded without widening to the input scope", () => {
  const result = validateDigest(digest({
    statements: [
      { key: "other-project", text: "Сведения относятся к другому проекту.", references: ["01"], scope: { projectId: "project-other", partIds: [], companyBins: [] } },
      { key: "other-part", text: "Сведения относятся к другой части.", references: ["02"], scope: { projectId: "project-easton", partIds: ["part-b"], companyBins: [] } },
    ],
    recommendations: [{ factor: "R3", direction: "supports", reason: "Сведения о другой части.", references: ["02"] }],
    reportImpact: { value: true, reason: "Есть изменения.", references: ["02"] },
  }), input);

  assert.equal(result.status, "partial");
  assert.deepEqual(result.statements, []);
  assert.deepEqual(result.recommendations, []);
  assert.equal(result.reportImpact.value, false);
  assert.deepEqual(result.reportImpact.references, []);
  assert.deepEqual(result.scopeExcludedReferences, ["01", "02"]);
});

test("company-omitting project scope is rejected at statement refs", () => {
  const result = validateDigest(digest({
    recommendations: [],
    reportImpact: { value: true, reason: "Есть сведения.", references: ["01"] },
    statements: [
      { key: "project-only", text: "Оплата относится к другому застройщику.", references: ["01"], scope: { projectId: "project-easton", partIds: ["part-a"], companyBins: [] } },
    ],
  }), input);

  assert.deepEqual(result.statements, []);
  assert.deepEqual(result.scopeExcludedReferences, ["01"]);
  assert.deepEqual(result.reportImpact.references, []);
});

test("unisolatable digest corruption remains rejected", () => {
  assert.throws(() => validateDigest(digest({ inputKey: "other-input" }), input), /inputKey does not match/);
  assert.throws(() => validateDigest(digest({
    statements: [{ key: "bad-ref", text: "Недопустимая ссылка.", references: ["99"], scope: { projectId: "project-easton", partIds: [], companyBins: [] } }],
  }), input), /unknown segment reference 99/);
  assert.throws(() => materialDigestSchema.parse({ ...digest(), scopeExcludedReferences: ["01"] }), /Unrecognized key/);
  assert.throws(() => materialDigestSchema.parse({ ...digest(), status: "invalid" }), /status/);
});

test("scope-excluded prose cannot establish payment risk while an independent target offer remains eligible", () => {
  const scope = input.object.scope;
  const riskInput: MaterialTextInput = { ...input, segments: [
    { ref: "00", text: "Строительство Easton продолжается.", kind: "prose" },
    { ref: "01", text: "Внесите первоначальный взнос 20% за квартиру другого застройщика.", kind: "prose" },
    { ref: "02", text: "Easton продает квартиры.", kind: "prose" },
  ] };
  const assess = (targetText: string) => {
    const scenarioInput: MaterialTextInput = { ...riskInput, segments: riskInput.segments.map(segment =>
      segment.ref === "02" ? { ...segment, text: targetText } : segment) };
    const validated = validateDigest(digest({
      category: "advertising",
      recommendations: [],
      reportImpact: { value: true, reason: "Есть сведения.", references: ["00", "01", "02"] },
      statements: [
        { key: "other-company-offer", text: "Предложение другого застройщика.", references: ["01"], scope: { projectId: scope.projectId, partIds: ["part-a"], companyBins: ["999999999999"] } },
        { key: "easton", text: targetText, references: ["02"], scope: { projectId: scope.projectId, partIds: ["part-a"], companyBins: ["123456789012"] } },
      ],
    }), scenarioInput);
    const evidence = scenarioInput.segments.map(segment => ({
      ref: segment.ref, materialId: "material-1", sourceVersionId: "version-1", extractionVersion: "extract-1",
      text: segment.text, locator: `text:${segment.ref}`, sourceUrl: "https://example.test/easton", kind: segment.kind,
    }));
    return evaluateMicroMaterialRisk({
      input: scenarioInput,
      digest: validated,
      evidence,
      binding: {
        verified: true,
        materialKind: "advertisement",
        projectStage: "construction",
        scope,
        scopeExcludedReferences: validated.scopeExcludedReferences,
      },
    });
  };

  assert.deepEqual(assess("Easton продает квартиры.").factors.map(fact => fact.factor), []);
  const independentOffer = assess("Внесите первоначальный взнос 15% за квартиру Easton.");
  assert.deepEqual(independentOffer.factors.map(fact => fact.factor), ["R2"]);
  assert.deepEqual(independentOffer.factors[0]?.evidence.map(citation => citation.evidenceId), ["02"]);
});

test("wire codec round-trips 12-digit BIN scopes and rejects malformed or unknown aliases", () => {
  const wire = toWireInput(input);
  const base = digest();
  const wireRef = wire.input.segments[0]!.ref;
  const wireDigest = wireMaterialDigestSchema.parse({
    ...base,
    inputKey: WIRE_INPUT_KEY,
    recommendations: base.recommendations.map(item => ({ ...item, references: [wireRef] })),
    reportImpact: { ...base.reportImpact, references: [wireRef] },
    statements: [{
      ...base.statements[0]!,
      references: [wireRef],
      scope: wire.input.object.scope,
    }],
  });
  const restored = restoreWireDigest(wireDigest, input, wire.map);

  assert.deepEqual(restored.statements[0]?.scope, input.object.scope);
  assert.deepEqual(restored.statements[0]?.references, [input.segments[0]!.ref]);
  assert.throws(() => wireMaterialDigestSchema.parse({
    ...wireDigest,
    statements: [{ ...wireDigest.statements[0]!, scope: { ...wireDigest.statements[0]!.scope, companyBins: ["123456789012"] } }],
  }));
  const unknownAlias = wireMaterialDigestSchema.parse({
    ...wireDigest,
    statements: [{ ...wireDigest.statements[0]!, scope: { ...wireDigest.statements[0]!.scope, companyBins: ["01"] } }],
  });
  assert.throws(() => restoreWireDigest(unknownAlias, input, wire.map), /unknown company scope alias 01/);
});

test("host native stage is available without a digest and cannot produce advertising or payment factors", () => {
  const scope = input.object.scope;
  const text = "stateText (string): Строящийся";
  const offer = "Внесите первоначальный взнос 15% за квартиру Easton.";
  const stageInput: MaterialTextInput = { ...input, segments: [
    { ref: "00", text, kind: "source_fields" }, { ref: "01", text: offer, kind: "prose" },
  ] };
  const evidence = stageInput.segments.map(segment => ({
    ref: segment.ref, materialId: "catalogue", sourceVersionId: "catalogue-version", extractionVersion: "native-1",
    text: segment.text, locator: segment.ref === "00" ? "json:window.data.complex.stateText" : "text:offer",
    sourceUrl: "https://example.test/project", kind: segment.kind,
  }));
  const binding = { verified: true, materialKind: "project", projectStage: "construction", scope,
    projectStageEvidence: [{ sourceUrl: evidence[0]!.sourceUrl, locator: evidence[0]!.locator, quote: "Строящийся" }] };
  const result = evaluateMicroMaterialRisk({ input: stageInput, digest: null, evidence, binding });
  assert.deepEqual(result.factors, []);
  assert.equal(result.assessment, null);
  assert.equal(result.advertisementR3Candidate, undefined);
  assert.deepEqual(result.boundProjectStage, { projectStage: "construction", scope, evidence: [{
    evidenceId: "00", sourceVersionId: "catalogue-version", quote: "Строящийся",
    start: text.indexOf("Строящийся"), end: text.length,
  }] });
  assert.deepEqual(result.boundProjectStage!.scope.partIds, ["part-a"]);
  assert.equal(evaluateMicroMaterialRisk({ input: stageInput, digest: null, evidence,
    binding: { ...binding, verified: false } }).boundProjectStage, undefined);
  assert.equal(evaluateMicroMaterialRisk({ input: stageInput, digest: null, evidence,
    binding: { ...binding, scope: { ...scope, projectId: "other-project" } } }).boundProjectStage, undefined);
  const invalidQuote = evaluateMicroMaterialRisk({ input: stageInput, digest: null, evidence,
    binding: { ...binding, projectStageEvidence: [{ ...binding.projectStageEvidence[0]!, quote: "Не сохранённая цитата" }] } });
  assert.deepEqual(invalidQuote.boundProjectStage?.evidence, []);
  const excluded = evaluateMicroMaterialRisk({ input: stageInput, digest: null, evidence,
    binding: { ...binding, scopeExcludedReferences: ["00"] } });
  assert.deepEqual(excluded.boundProjectStage?.evidence, []);
});
