import assert from "node:assert/strict";
import test from "node:test";
import { snapshotSourceFacts, type SourceFactSnapshotInput } from "./structured-facts.js";
import { validateEvidenceCitation, validateReport } from "./validation.js";
import { ANALYSIS_VERSION, REPORT_SCHEMA_VERSION, RULES_VERSION, type AnalysisContext, type AnalysisReport, type SourceFact } from "./types.js";

function sourceInput(data: unknown, sourceId = "egkn"): SourceFactSnapshotInput {
  const text = JSON.stringify(data);
  return { sourceId, contentType: "application/json", extractionVersion: "normalized-2", text,
    materialId: "material", materialVersionId: "material-v2", sourceVersionId: "capture-v1",
    scope: { projectId: "project", partIds: ["building-a"], companyBins: ["220740026935"] }, companyBins: ["220740026935"],
    evidence: [{ id: "evidence-v2", materialId: "material", sourceVersionId: "capture-v1", extractionVersion: "normalized-2", text, page: 1, locator: "json" }] };
}

function reportInput(input: SourceFactSnapshotInput, facts: SourceFact[]): { report: AnalysisReport; context: AnalysisContext } {
  const subject = { type: "project" as const, id: "project" };
  const cutoff = "2026-10-15T00:00:00.000Z";
  const context: AnalysisContext = { subject, scope: input.scope, observationCutoffAt: cutoff,
    sourceVersions: [{ id: input.sourceVersionId, materialId: input.materialId, contentHash: "capture-hash", fetchedAt: cutoff, issuedAt: null, eventAt: null, publishedAt: null,
      mediaType: input.contentType, sourceUrl: null, extractionStatus: "ready", identityStatus: "verified", subjects: [subject], scope: input.scope, kind: "advertisement" }],
    materials: [], projects: [{ id: "project", name: "Тестовый ЖК", city: "Астана" }], evidence: [...input.evidence], readingContexts: [], sourceFacts: facts, legalChunks: [], materialReports: [], projectReports: [], riskFacts: [], previousReport: null };
  const text = "В источнике указан адрес объекта";
  const report: AnalysisReport = { schema_version: REPORT_SCHEMA_VERSION, subject, scope: input.scope, language: "ru", available_languages: ["ru"],
    findings: [{ id: "address", type: "source_fact", subject, scope: input.scope, event_at: null, title: text, explanation: text,
      evidence: facts.find(fact => fact.key === "address")?.evidence ?? [], legal: [], legal_conclusion: false, extraction_confidence: "high" }],
    summary: [{ text, finding_ids: ["address"] }], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [], timeline: [],
    coverage: { checked_source_version_ids: [input.sourceVersionId], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false },
    source_versions: [input.sourceVersionId], source_facts: structuredClone(facts), generated_at: cutoff, observation_cutoff_at: cutoff,
    rules_version: RULES_VERSION, analysis_version: ANALYSIS_VERSION, runner_version: "source-facts-test", authored_fixture: false };
  return { context, report };
}

test("source facts retain composed extraction recipes without relaxing material identity limits", () => {
  const input = sourceInput({ address: "Есенберлина, 56", stateText: "1 дом сдан в 2024" }, "public-web-search");
  const recipe = `trafilatura-2.3.1/readable-html-5/source-dates-1/social-profiles-1/public-web-14:public-facts-1:0123456789abcdef:website-association-1:${"a".repeat(64)}:private-reading-1:${"b".repeat(64)}`;
  input.extractionVersion = recipe;
  input.evidence = input.evidence.map(fragment => ({ ...fragment, extractionVersion: recipe }));
  const { report, context } = reportInput(input, snapshotSourceFacts(input));
  assert.equal(validateReport(report, context).source_facts!.find(fact => fact.key === "stateText")!.extractionVersion, recipe);
  const wrongRecipe = structuredClone(report);
  wrongRecipe.source_facts![0]!.extractionVersion += ":different";
  assert.throws(() => validateReport(wrongRecipe, context));
  const wrongIdentity = structuredClone(report);
  wrongIdentity.source_facts![0]!.materialId = "m".repeat(241);
  assert.throws(() => validateReport(wrongIdentity, context));
});

test("land snapshots preserve purpose and two distinct areas with exact extraction lineage, without unknown owner fields", () => {
  const input = sourceInput({ features: [{ layerRole: "land_parcel", cadastralId: "050850911463", address: "Есенберлина, 56",
    purpose: "Для строительства многоквартирного жилого комплекса", purposeKk: "Көппәтерлі тұрғын үй кешенін салу үшін", statedAreaM2: 5045, polygonAreaM2: 5041,
    owner: "private@example.test", privateIdentifier: "990101123456" }, { layerRole: "building_footprint", polygonAreaM2: 430 }] });
  const facts = snapshotSourceFacts(input);
  assert.equal(facts.find(fact => fact.key === "purpose")?.value, "Для строительства многоквартирного жилого комплекса");
  assert.equal(facts.find(fact => fact.key === "statedAreaM2")?.value, "5045");
  assert.deepEqual(facts.filter(fact => fact.key === "polygonAreaM2").map(fact => [fact.group.kind, fact.value]), [["land_parcel", "5041"], ["building_footprint", "430"]]);
  assert.equal(facts.find(fact => fact.key === "cadastralId")?.value, "050850911463");
  for (const fact of facts) {
    assert.equal(fact.materialVersionId, "material-v2");
    assert.equal(fact.sourceVersionId, "capture-v1");
    assert.equal(fact.extractionVersion, "normalized-2");
    assert.deepEqual(fact.scope, input.scope);
    for (const citation of fact.evidence) assert.equal(validateEvidenceCitation(citation, [...input.evidence]), null);
  }
  assert.equal(JSON.stringify(facts).includes("private@example.test"), false);
  assert.equal(JSON.stringify(facts).includes("990101123456"), false);
  assert.notEqual(facts[0]!.scope, input.scope);
});

test("verified public cadastral numbers can appear in cited findings and their summaries", () => {
  const number = "050850911463";
  for (const data of [{ cadastralId: number }, { locationData: { cadastral_number: number } }]) {
    const input = sourceInput({ address: "Есенберлина, 56", ...data });
    const facts = snapshotSourceFacts(input);
    const { report, context } = reportInput(input, facts);
    const cadastral = facts.find(fact => fact.value === number)!;
    const text = `Участок ${number} указан по адресу Есенберлина, 56.`;
    report.findings[0]!.explanation = text;
    report.findings[0]!.evidence = [...report.findings[0]!.evidence, ...cadastral.evidence];
    report.summary[0]!.text = text;
    const accepted = validateReport(report, context);
    assert.equal(accepted.findings[0]!.explanation, text);
    assert.equal(accepted.summary[0]!.text, text);
    const unverified = structuredClone(context);
    unverified.sourceVersions[0]!.identityStatus = "uncertain";
    assert.throws(() => validateReport(report, unverified), /identity/);
  }
});

test("a known public parcel number never authorizes another identifier, contacts or a model-invented parcel fact", () => {
  const input = sourceInput({ address: "Есенберлина, 56", cadastralId: "050850911463" });
  const { report, context } = reportInput(input, snapshotSourceFacts(input));
  for (const text of ["ИИН 736694320447", "Напишите person@example.test", "Телефон +7 777 123 45 67"]) {
    const privateReport = structuredClone(report);
    privateReport.findings[0]!.explanation = text;
    assert.throws(() => validateReport(privateReport, context), /personal identifiers or contacts/);
  }
  const invented = structuredClone(report);
  invented.source_facts!.find(fact => fact.key === "cadastralId")!.value = "736694320447";
  invented.findings[0]!.explanation = "Участок 736694320447.";
  assert.throws(() => validateReport(invented, context), /source facts differ from the trusted machine snapshot/);
});

test("advertised status, address, price, completion and building parameters survive a source snapshot without service success fields", () => {
  const input = sourceInput({ address: "Есенберлина, 94", stateText: "Сдан в эксплуатацию", priceSquareFrom: 550000,
    completion: { value: "2025-Q3" }, parameters: [{ key: "count.of.floors", value: "9–12" }],
    commercial: [{ kind: "price", value: 550000, unit: "KZT/m2" }], code: 1, status: "Запрос обработан успешно", source_modified_at: "2026-10-01" }, "krisha");
  const facts = snapshotSourceFacts(input);
  assert.deepEqual(facts.map(fact => fact.key).sort(), ["address", "stateText", "priceSquareFrom", "planned_completion", "parameter.count.of.floors", "commercial.price"].sort());
  assert.equal(facts.find(fact => fact.key === "stateText")?.value, "Сдан в эксплуатацию");
  assert.equal(facts.find(fact => fact.key === "planned_completion")?.value, "2025-Q3");
  const price = facts.find(fact => fact.key === "commercial.price")!;
  assert.equal(price.unit, "KZT/m2");
  assert.deepEqual(price.evidence.map(citation => citation.quote), ['"value":550000', '"unit":"KZT/m2"']);
  for (const citation of price.evidence) assert.equal(validateEvidenceCitation(citation, [...input.evidence]), null);
});

test("fact snapshots require the exact public extraction and never reuse article quotations or expose sensitive whitelisted values", () => {
  const input = sourceInput({ address: "Есенберлина, 56", name: "Контакт private@example.test", purpose: "ИИН 990101123456" });
  assert.deepEqual(snapshotSourceFacts(input).map(fact => fact.key), ["address"]);
  assert.deepEqual(snapshotSourceFacts({ ...input, evidence: [] }), []);
  assert.deepEqual(snapshotSourceFacts({ ...input, extractionVersion: "normalized-3" }), []);
  assert.deepEqual(snapshotSourceFacts({ ...input, sourceVersionId: "other-capture" }), []);
  assert.deepEqual(snapshotSourceFacts({ ...input, evidence: input.evidence.map(fragment => ({ ...fragment, origin: "article_quotation" })) }), []);
});

test("a report retains land and price independently of prose, while changed or dropped machine facts are rejected", () => {
  const input = sourceInput({ address: "Есенберлина, 56", purpose: "Для жилого комплекса", statedAreaM2: 5045, polygonAreaM2: 5041, priceSquareFrom: 550000 });
  const facts = snapshotSourceFacts(input);
  const { report, context } = reportInput(input, facts);
  const accepted = validateReport(report, context);
  assert.deepEqual(accepted.source_facts, facts);
  assert.equal(accepted.summary[0]!.text.includes("5045"), false);
  assert.equal(accepted.source_facts?.find(fact => fact.key === "priceSquareFrom")?.value, "550000");
  const changed = structuredClone(report);
  changed.source_facts![0]!.value = "Другое значение";
  assert.throws(() => validateReport(changed, context), /source facts differ from the trusted machine snapshot/);
  const dropped = structuredClone(report);
  delete dropped.source_facts;
  assert.throws(() => validateReport(dropped, context), /source facts differ from the trusted machine snapshot/);
  const historical = structuredClone(report);
  delete historical.source_facts;
  assert.equal(validateReport(historical, { ...context, sourceFacts: undefined }).source_facts, undefined);
});

test("a restored source-fact snapshot preserves report values despite nested JSON object-key reordering", () => {
  const input = sourceInput({ address: "Есенберлина, 56", purpose: "Для жилого комплекса", priceSquareFrom: 550000 });
  const facts = snapshotSourceFacts(input);
  const { report, context } = reportInput(input, facts);
  const restoredFacts: SourceFact[] = JSON.parse(JSON.stringify(facts, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse())
      : value));
  const accepted = validateReport(report, { ...context, sourceFacts: restoredFacts });
  assert.deepEqual(accepted.source_facts, facts);
});

test("technical request success cannot become a finding or advantage, but an attributed building status remains substantive", () => {
  const input = sourceInput({ address: "Есенберлина, 94", stateText: "Сдан в эксплуатацию", status: "Запрос обработан успешно" }, "krisha");
  const facts = snapshotSourceFacts(input);
  const { report, context } = reportInput(input, facts);
  const technical = structuredClone(report);
  technical.findings[0]!.title = "Сервис сообщает об успешной обработке запроса";
  technical.findings[0]!.explanation = "Запрос обработан успешно";
  assert.throws(() => validateReport(technical, context), /technical request status is not a substantive finding/);
  const advantage = structuredClone(report);
  advantage.strengths = [{ text: "HTTP 200 — запрос выполнен успешно", finding_ids: ["address"] }];
  assert.throws(() => validateReport(advantage, context), /technical request status is not a report conclusion or advantage/);
  const substantive = structuredClone(report);
  substantive.findings[0]!.type = "author_claim";
  substantive.findings[0]!.title = "Застройщик сообщает о сдаче объекта";
  substantive.findings[0]!.explanation = "В карточке застройщик сообщает: сдан в эксплуатацию";
  substantive.findings[0]!.evidence = facts.find(fact => fact.key === "stateText")!.evidence;
  assert.doesNotThrow(() => validateReport(substantive, context));
});

test("registry BIN and returned company name remain usable with exact retained excerpts beside service diagnostics", () => {
  const input = sourceInput(null, "gov4c-legal");
  const bin = input.scope.companyBins[0]!;
  const binQuote = `БИН запроса: ${bin}`;
  const nameQuote = 'Наименование: ТОО "Тестовая компания"';
  input.text = `${binQuote}\n${nameQuote}\nКод результата проверки: 1\nРезультат проверки: Запрос обработан успешно`;
  input.evidence = input.evidence.map(fragment => ({ ...fragment, text: input.text }));
  const { report, context } = reportInput(input, []);
  const retainedEvidence = structuredClone(context.evidence);
  const finding = report.findings[0]!;
  finding.id = "registry-name";
  finding.title = "Наименование компании по БИН";
  finding.explanation = `По данным реестра, БИН ${bin} соответствует ТОО «Тестовая компания».`;
  finding.evidence = [binQuote, nameQuote].map(quote => ({
    evidenceId: input.evidence[0]!.id, sourceVersionId: input.sourceVersionId, quote,
    start: input.text.indexOf(quote), end: input.text.indexOf(quote) + quote.length,
  }));
  report.summary = [{ text: finding.explanation, finding_ids: [finding.id] }];
  const accepted = validateReport(report, context);
  assert.deepEqual(accepted.findings[0]!.evidence.map(citation => citation.quote), [binQuote, nameQuote]);
  assert.deepEqual(accepted.strengths, []);
  assert.deepEqual(context.evidence, retainedEvidence);
  for (const citation of accepted.findings[0]!.evidence) assert.equal(validateEvidenceCitation(citation, context.evidence), null);
  const fabricated = structuredClone(report);
  fabricated.findings[0]!.evidence[1]!.quote = 'Наименование: ТОО "Другая компания"';
  assert.throws(() => validateReport(fabricated, context), /fabricated or mismatched evidence quote/);
});

test("service result codes and successful-response caveats cannot become findings or report conclusions", () => {
  const input = sourceInput({ address: "Есенберлина, 94" });
  const { report, context } = reportInput(input, snapshotSourceFacts(input));
  const diagnostics = [
    "HTTP 200", "code=success", "success=true", "status=0", "status=1", '"status":1',
    "Код результата проверки: 0", "Код результата проверки: 1", "Статус ответа: 1",
    "Успешный ответ сервиса",
    "Сервис указал, что запрос обработан успешно. Это подтверждает выполнение запроса, но не правовой статус компании.",
  ];
  for (const text of diagnostics) {
    const technical = structuredClone(report);
    technical.findings[0]!.title = "Результат проверки";
    technical.findings[0]!.explanation = text;
    assert.throws(() => validateReport(technical, context), /technical request status is not a substantive finding/, text);
    for (const section of ["summary", "strengths", "concerns", "unknowns", "contradictions", "changes_since_previous"] as const) {
      const conclusion = structuredClone(report);
      conclusion[section] = [{ text, finding_ids: ["address"] }];
      assert.throws(() => validateReport(conclusion, context), /technical request status is not a report conclusion or advantage/, `${section}: ${text}`);
    }
  }
});

test("an empty registry response may publish no substantive findings or manufactured advantage", () => {
  const input = sourceInput({ code: 1, status: "Запрос обработан успешно", data: [] }, "gov4c-legal");
  const facts = snapshotSourceFacts(input);
  assert.deepEqual(facts, []);
  const { report, context } = reportInput(input, facts);
  report.findings = [];
  report.summary = [];
  assert.throws(() => validateReport(report, context), /no findings or explicit incomplete-data explanation/);
  report.coverage.extraction_complete = false;
  report.coverage.gaps = ["Реестр вернул пустой набор данных; установить сведения о компании по этому ответу нельзя."];
  const accepted = validateReport(report, context);
  assert.deepEqual(accepted.findings, []);
  assert.deepEqual(accepted.summary, []);
  assert.deepEqual(accepted.strengths, []);
  assert.deepEqual(accepted.source_facts, []);
  assert.equal(accepted.coverage.extraction_complete, false);
  assert.deepEqual(accepted.coverage.gaps, report.coverage.gaps);
});
