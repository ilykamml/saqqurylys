import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createDemoData } from "../../../packages/domain/src/demo";
import { projectReport } from "../../../packages/db/src/report-projection";
import test from "node:test";
import { date, dictionary } from "./i18n";
import { MAX_ARTICLE_QUOTATION_CHARACTERS } from "../../../packages/analysis-contracts/src/types";
import { snapshotSourceFacts } from "../../../packages/analysis-contracts/src/structured-facts";
import { groupReportEvidence } from "./report-evidence";
import { reportSourceFactViews } from "./report-source-facts";

// Presentation functions run on the server; isolate indexed project reads without loading a database.
const dbStubUrl = `data:text/javascript,${encodeURIComponent(`
  export const projects = new Map();
  export const projectReads = [];
  export const reports = new Map();
  export async function getProject(id) { projectReads.push(id); return projects.get(id) ?? null; }
  export const getMaterial = () => { throw new Error("Unexpected material read"); };
  export const getMaterialsForReport = () => { throw new Error("Unexpected report materials read"); };
  export const getReport = id => { if (!reports.has(id)) throw new Error("Unexpected report read"); return reports.get(id); };
`)}`;
const { projects: projectFixtures, projectReads, reports: reportFixtures } = await import(dbStubUrl);
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "@saq/db") return { url: dbStubUrl, shortCircuit: true };
  return nextResolve(specifier, context);
} });
// Static loading would evaluate the server-only marker before the test hook is installed.
const { evidenceViews, materialReport, preliminaryRegistryChecks, projectTimelineSources, publicMaterialCitation, reportView, sourcedDate, timelineViews } = await import("./present");
hooks.deregister();

for (const lang of ["ru", "kz"] as const) {
  test(`historical findings in one article show their own confirmed project names (${lang})`, async () => {
    const { materials, projects } = createDemoData();
    const report = structuredClone(materials[0]!.report.report!);
    const original = report.body.findings[0]!;
    const owner = structuredClone(projects[0]!.report.report!.body.projectSnapshot!);
    owner.name = "PARK LINE";
    const other = { ...structuredClone(projects[1]!), name: "Viva Park" };
    report.body.projectSnapshot = owner;
    report.body.findings = [
      { ...original, id: "park" },
      { ...original, id: "viva" },
      { ...original, id: "viva-unknown", kind: "unknown" },
    ];
    for (const finding of report.body.findings) Reflect.deleteProperty(finding, "projectId");
    const analysis = {
      findings: [
        { id: "viva-unknown", scope: { projectId: other.id } },
        { id: "viva", scope: { projectId: other.id } },
        { id: "park", scope: { projectId: owner.id } },
      ],
      unknowns: [{ text: "Нужен документ Viva Park", finding_ids: ["viva-unknown"] }],
    };
    projectFixtures.clear();
    projectReads.length = 0;
    projectFixtures.set(other.id, other);
    // Owner labels come from the immutable snapshot, not today's catalogue.
    projectFixtures.set(owner.id, { ...projects[0], name: "Changed current name" });
    const before = JSON.stringify(report);
    const projected = projectReport(report, analysis);
    const view = await reportView(projected, materials, lang);
    assert.deepEqual(view.findings.map(finding => finding.scope), ["PARK LINE", "Viva Park", "Viva Park"]);
    assert.equal(view.unknownGroups[0]!.findings[0]!.scope, "Viva Park");
    assert.deepEqual(projectReads, [other.id]);
    assert.equal(JSON.stringify(report), before);
  });

  test(`explicit project scopes never expose unconfirmed, redirected or missing labels (${lang})`, async () => {
    const { materials, projects } = createDemoData();
    const report = structuredClone(materials[0]!.report.report!);
    const original = report.body.findings[0]!;
    report.body.findings = [{ ...original, projectId: "opaque-project-id" }];
    for (const project of [
      { ...projects[0]!, id: "opaque-project-id", identityStatus: "draft" },
      { ...projects[0]!, id: "opaque-project-id", identityStatus: "needs_review" },
      { ...projects[0]!, id: "opaque-project-id", redirectedTo: "other-opaque-id" },
      null,
    ]) {
      projectFixtures.clear();
      if (project) projectFixtures.set("opaque-project-id", project);
      const view = await reportView(report, materials, lang);
      assert.equal(view.findings[0]!.scope, dictionary(lang).notEstablished);
    }
    const snapshot = structuredClone(projects[0]!.report.report!.body.projectSnapshot!);
    snapshot.redirectedTo = "other-opaque-id";
    report.body.projectSnapshot = snapshot;
    report.body.findings[0]!.projectId = snapshot.id;
    projectReads.length = 0;
    assert.equal((await reportView(report, materials, lang)).findings[0]!.scope, dictionary(lang).notEstablished);
    assert.deepEqual(projectReads, []);
  });
  test(`uncertainties are grouped by explicit links without moving substantive findings (${lang})`, async () => {
    const { materials } = createDemoData();
    const report = structuredClone(materials[0]!.report.report!);
    const original = report.body.findings[0]!;
    report.body.findings = [original, { ...original, id: "unknown-a", kind: "unknown" }, { ...original, id: "unknown-b", kind: "unknown" }, { ...original, id: "unlinked", kind: "unknown" }];
    report.body.unknowns = [
      { text: "one", finding_ids: [original.id, "unknown-a"] },
      { text: "two", finding_ids: ["unknown-b"] },
      { text: "three", finding_ids: ["unknown-a", "unknown-b"] },
      { text: "unlinked text", finding_ids: [original.id] },
    ];
    const view = await reportView(report, materials, lang);
    assert.equal(view.unknownGroups.length, 2);
    const moved = view.unknownGroups.flatMap(group => group.findings.map(finding => finding.id));
    assert.deepEqual(moved, ["unknown-a", "unknown-b"]);
    assert.equal(new Set(moved).size, moved.length);
    assert.deepEqual(view.findings.filter(finding => !moved.includes(finding.id)).map(finding => finding.id), [original.id, "unlinked"]);
    assert.deepEqual(view.unknownGroups[0]!.findings[0]!.evidence.map(item => item.id), original.evidenceIds);
    assert.equal(view.unknownGroups.flatMap(group => group.texts).length, report.body.unknowns.length);
    report.body.unknowns = report.body.unknowns.map(statement => ({ ...statement, finding_ids: [] }));
    assert.equal((await reportView(report, materials, lang)).unknownGroups.flatMap(group => group.findings).length, 0);
  });

  test(`selected-part uncertainty text is scoped before overlapping links are grouped (${lang})`, async () => {
    const { materials } = createDemoData();
    const report = structuredClone(materials[0]!.report.report!);
    const original = report.body.findings[0]!;
    report.body.findings = [
      { ...original, partIds: ["part-a"] },
      { ...original, id: "unknown-a", kind: "unknown", partIds: ["part-a"] },
      { ...original, id: "unknown-b", kind: "unknown", partIds: ["part-b"] },
      { ...original, id: "global", kind: "unknown", partIds: [] },
      { ...original, id: "unlinked", kind: "unknown", partIds: ["part-a"] },
    ];
    report.body.unknowns = [
      { text: "A-only assertion", finding_ids: ["unknown-a"] },
      { text: "B-only assertion", finding_ids: ["unknown-b"] },
      { text: "Shared assertion", finding_ids: ["unknown-a", "unknown-b"] },
      { text: "Project-wide assertion", finding_ids: ["global"] },
      { text: "Substantive link", finding_ids: [original.id] },
      { text: "Unlinked text", finding_ids: [] },
    ];
    const before = JSON.stringify(report);
    const full = await reportView(report, materials, lang);
    assert.deepEqual(full.unknownGroups[0]!.texts, ["A-only assertion", "B-only assertion", "Shared assertion"]);
    assert.deepEqual(full.unknowns, report.body.unknowns.map(statement => statement.text));
    for (const [partId, expectedTexts, expectedMoved] of [
      ["part-a", ["A-only assertion", "Shared assertion", "Project-wide assertion", "Substantive link"], ["unknown-a", "global"]],
      ["part-b", ["B-only assertion", "Shared assertion", "Project-wide assertion"], ["unknown-b", "global"]],
    ] as const) {
      const view = await reportView(report, materials, lang, partId);
      assert.deepEqual(view.unknowns, expectedTexts);
      assert.deepEqual(view.unknownGroups.flatMap(group => group.texts), expectedTexts);
      const moved = view.unknownGroups.flatMap(group => group.findings);
      assert.deepEqual(moved.map(finding => finding.id), expectedMoved);
      assert.equal(new Set(moved.map(finding => finding.id)).size, moved.length);
      assert.deepEqual(view.findings.filter(finding => !moved.some(item => item.id === finding.id)).map(finding => finding.id), partId === "part-a" ? [original.id, "unlinked"] : []);
      for (const finding of moved) {
        assert.deepEqual(finding.evidence.map(item => item.id), original.evidenceIds);
        for (const evidence of finding.evidence) {
          const target = new URL(evidence.href, "https://example.test");
          assert.equal(target.searchParams.get("report"), report.id);
          assert.equal(decodeURIComponent(target.hash), `#fragment-${evidence.id}`);
        }
      }
    }
    assert.equal(JSON.stringify(report), before);
  });

  test(`historical string reports without analysis bodies remain readable with their findings and citations (${lang})`, async () => {
    const { materials } = createDemoData();
    const report = structuredClone(materials[0]!.report.report!);
    report.body.language = lang === "kz" ? "kk" : "ru";
    const texts = report.body.unknowns.map(statement => statement.text);
    Object.assign(report.body, { unknowns: texts });
    const before = JSON.stringify(report);
    const projected = projectReport(report, undefined);
    const view = await reportView(projected, materials, lang);
    assert.deepEqual(view.unknowns, texts);
    assert.deepEqual(view.unknownGroups.map(group => group.texts), texts.map(text => [text]));
    assert.deepEqual(view.unknownGroups.flatMap(group => group.findings), []);
    assert.deepEqual(view.findings.map(finding => finding.id), report.body.findings.map(finding => finding.id));
    assert.deepEqual(view.findings[0]!.evidence.map(item => item.id), report.body.findings[0]!.evidenceIds);
    assert.equal(projected.body.language, lang === "kz" ? "kk" : "ru");
    assert.equal(JSON.stringify(report), before);
  });

  test(`HTML evidence retains historical links without exposing parser locators or extraction IDs (${lang})`, () => {
    const { materials } = createDemoData();
    const material = materials[0]!;
    material.kind = "news";
    const version = material.versions[0]!;
    version.contentType = "text/html; charset=utf-8";
    version.fragments[0]!.page = 1;
    version.fragments[0]!.locator = "public-quotation:text";
    const item = evidenceViews([material], lang, "historical-report")[0]!;
    const target = new URL(item.href, "https://example.test");
    assert.equal(target.searchParams.get("version"), version.id);
    assert.equal(target.searchParams.get("report"), "historical-report");
    assert.equal(decodeURIComponent(target.hash), `#fragment-${version.fragments[0]!.id}`);
    for (const technical of [version.extractionVersion, version.sourceVersionId, version.fragments[0]!.locator]) {
      assert.equal(`${item.locator} ${item.version}`.includes(technical), false);
    }
    assert.equal(/\b1\b/.test(item.locator), false);
    version.contentType = "text/plain; charset=utf-8";
    version.metadata = { ...version.metadata, publicTextOnly: true };
    assert.equal(evidenceViews([material], lang, "historical-report")[0]!.locator, item.locator);
    version.contentType = "application/json";
    version.metadata = { ...version.metadata, publicTextOnly: false };
    const jsonMedia = evidenceViews([material], lang, "historical-report")[0]!;
    assert.equal(jsonMedia.href, item.href);
    assert.equal(jsonMedia.id, item.id);
    version.contentType = "application/pdf";
    assert.match(evidenceViews([material], lang, "historical-report")[0]!.locator, /\b1\b/);
    assert.equal(sourcedDate(version.publishedAt, lang, false), date(version.publishedAt.value, lang));
  });

  test(`reports show the exact selected short quotation with its captured publisher rather than a whole news fragment (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    material.kind = "news";
    const version = material.versions[0]!;
    material.versions = [version];
    version.contentType = "text/plain; charset=utf-8";
    const quote = "Редакция приводит ответ управления о сроках строительства и позицию подрядчика.";
    const prefix = "Предыстория статьи. ".repeat(90);
    const text = `${prefix}${quote} Продолжение сохранённой статьи. `.repeat(3);
    version.text = text;
    version.metadata = { publicTextOnly: true };
    version.fragments = [{ ...version.fragments[0]!, text, locator: "html:private-root:offset:120-9000",
      attribution: { publisher: "Издание «Пример»", title: "Заголовок выбранной статьи", sourceUrl: "https://publisher.example.test/captured-article", authors: ["Редакция"] } }];
    const fragment = version.fragments[0]!;
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    const finding = report.body.findings[0]!;
    finding.evidenceIds = [fragment.id];
    finding.evidenceCitations = [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start: prefix.length, end: prefix.length + quote.length }];
    const before = JSON.stringify(material);
    const view = await reportView(report, [material], lang);
    const item = view.findings[0]!.evidence[0]!;
    assert.equal(item.quote, quote);
    assert.equal(item.title, "Заголовок выбранной статьи");
    assert.equal(item.publisher, "Издание «Пример»");
    assert.equal(item.sourceUrl, "https://publisher.example.test/captured-article");
    assert.deepEqual(item.authors, ["Редакция"]);
    assert.equal(item.locator.includes("html:"), false);
    assert.equal(JSON.stringify(material), before);
    finding.evidenceCitations[0]!.quote = quote.replace("сроках", "условиях");
    assert.equal((await reportView(report, [material], lang)).findings[0]!.evidence[0]!.quote, "");
    delete finding.evidenceCitations;
    assert.equal((await reportView(report, [material], lang)).findings[0]!.evidence[0]!.quote, "");
  });

  test(`structured source citations keep exact public ranges, distinct anchors and capture identity (${lang})`, async () => {
    const { materials, projects } = createDemoData();
    const material = materials[0]!;
    material.rights = "public";
    const version = material.versions[0]!;
    material.versions = [version];
    version.contentType = "application/json";
    version.metadata = { publicTextOnly: false };
    const quotes = ["Городская больница", "Областная больница"];
    version.text = JSON.stringify({ institutions: quotes, distanceMeasure: "not_computed" });
    const fragment = { ...version.fragments[0]!, text: version.text, public: true };
    version.fragments = [fragment];
    const citations = quotes.map(quote => ({ evidenceId: fragment.id, sourceVersionId: version.sourceVersionId, quote, start: version.text.indexOf(quote), end: version.text.indexOf(quote) + quote.length }));
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    const finding = report.body.findings[0]!;
    finding.evidenceIds = [fragment.id];
    finding.evidenceCitations = citations;
    const before = JSON.stringify(material);
    const view = await reportView(report, [material], lang);
    const selections = view.findings[0]!.evidence;
    assert.deepEqual(selections.map(item => item.quote), ["", ""]);
    assert.equal(new Set(selections.map(item => item.href)).size, quotes.length);
    for (const [index, citation] of citations.entries()) {
      const visible = publicMaterialCitation(material, version, citation)!;
      const target = new URL(selections[index]!.href, "https://example.test");
      assert.equal(decodeURIComponent(target.hash.slice(1)), visible.anchor);
      assert.equal(target.searchParams.get("version"), version.id);
      assert.equal(target.searchParams.get("report"), report.id);
      assert.equal(visible.quote, fragment.text.slice(citation.start, citation.end));
    }
    assert.equal(evidenceViews([material], lang)[0]!.quote, "");
    const event = { ...projects[0]!.timeline[0]!, id: version.sourceVersionId, materialIds: [material.id], evidenceIds: [fragment.id] };
    assert.equal(projectTimelineSources(event, [material], selections, lang, "/projects/project-a?tab=history")[0]!.quote, undefined);
    assert.equal(JSON.stringify(material), before);
    const citation = citations[0]!;
    for (const invalid of [
      { ...citation, sourceVersionId: "another-capture" },
      { ...citation, evidenceId: "another-fragment" },
      { ...citation, start: -1 },
      { ...citation, start: citation.start + 0.5 },
      { ...citation, end: fragment.text.length + 1 },
      { ...citation, quote: "Несуществующая больница" },
    ]) assert.equal(publicMaterialCitation(material, version, invalid), null);
    fragment.public = false;
    assert.equal(publicMaterialCitation(material, version, citation)?.quote, citation.quote);
    fragment.public = true;
    material.rights = "metadata_only";
    assert.equal(publicMaterialCitation(material, version, citation)?.quote, citation.quote);
  });

  test(`structured report quotations stay hidden while readable saved facts and exact historical links remain (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    material.kind = "official_notice"; material.sourceId = "homeportal-detail"; material.rights = "public";
    const version = material.versions[0]!;
    version.contentType = "text/plain; charset=utf-8";
    version.extractionVersion = "homeportal-json-2:public-facts-1:historical";
    version.metadata = { publicTextOnly: true };
    version.text = "basicData.address: Не выбранный адрес\nobjectData.no_of_houses: 1\nobjectData.no_of_floors: 9\napartmentData[0].no_of_apartments: 112\nobjectData.internal_payload: Неизвестное техническое значение";
    const fragment = { ...version.fragments[0]!, materialId: material.id, text: version.text, public: true,
      sourceVersionId: version.sourceVersionId, extractionVersion: version.extractionVersion, locator: "public-facts:text" };
    version.fragments = [fragment];
    material.versions = [version, { ...version, id: `${version.id}-later`, extractionVersion: "new-extraction", text: "objectData.no_of_floors: 30", fragments: [] }];
    material.currentVersionId = material.versions[1]!.id;
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    const finding = report.body.findings[0]!;
    report.body.findings = [finding];
    finding.evidenceIds = [fragment.id];
    const quotes = ["objectData.no_of_houses: 1\nobjectData.no_of_floors: 9", "apartmentData[0].no_of_apartments: 112"];
    finding.evidenceCitations = quotes.map(quote => ({ evidenceId: fragment.id, sourceVersionId: version.sourceVersionId,
      quote, start: version.text.indexOf(quote), end: version.text.indexOf(quote) + quote.length }));
    report.body.sourceFacts = snapshotSourceFacts({ sourceId: material.sourceId, contentType: version.contentType, extractionVersion: version.extractionVersion,
      text: version.text, metadata: version.metadata, materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
      scope: { projectId: finding.projectId, partIds: finding.partIds, companyBins: [] }, evidence: [fragment], companyBins: [] });
    assert.ok(report.body.sourceFacts.length);
    for (const legacy of [false, true]) {
      const captured = structuredClone(report);
      if (legacy) delete captured.body.sourceFacts;
      const before = JSON.stringify({ captured, material });
      const view = await reportView(captured, [material], lang);
      const selections = groupReportEvidence(view.findings[0]!.evidence).flatMap(group => group.selections);
      assert.equal(selections.length, 2);
      assert.deepEqual(selections.map(item => item.quote), ["", ""]);
      assert.deepEqual(captured.body.findings[0]!.evidenceCitations!.map(citation => citation.quote), quotes);
      const facts = reportSourceFactViews(captured, [material], lang);
      const rows = facts.flatMap(item => item.sections.flatMap(section => section.rows));
      if (legacy) assert.deepEqual(rows, [], "Never invent an immutable report's missing factual snapshot from current data");
      else for (const value of ["1", "9", "112"]) assert.ok(rows.some(row => row.value === value));
      assert.doesNotMatch(JSON.stringify(rows), /objectData|apartmentData|new-extraction|Неизвестное техническое значение/u);
      for (const [index, citation] of finding.evidenceCitations.entries()) {
        const target = new URL(selections[index]!.href, "https://example.test");
        assert.equal(target.searchParams.get("version"), version.id);
        assert.equal(target.searchParams.get("report"), report.id);
        assert.equal(decodeURIComponent(target.hash.slice(1)), publicMaterialCitation(material, version, citation)!.anchor);
      }
      assert.equal(JSON.stringify({ captured, material }), before);
    }
    for (const invalid of [{ ...fragment, materialId: "another-material" }, { ...fragment, extractionVersion: "another-extraction" }]) {
      assert.equal(publicMaterialCitation(material, { ...version, fragments: [invalid] }, finding.evidenceCitations[0]!), null);
    }
  });

  for (const sourceId of ["meta-ads", "google-ads"]) test(`separately admitted native caption and image quotations remain literal beside API facts (${sourceId}, ${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    material.sourceId = sourceId; material.kind = "advertisement"; material.rights = "public";
    const version = material.versions[0]!;
    version.contentType = "application/json"; version.metadata = { publicTextOnly: true };
    const factText = '{"creativeId":"12345","country":"KZ"}';
    const caption = "Авторская подпись рекламодателя.";
    const imageQuote = "Фрагмент, подтверждённый изображением.";
    const original = { ...version.fragments[0]!, materialId: material.id, sourceVersionId: version.sourceVersionId,
      extractionVersion: version.extractionVersion, public: true };
    const facts = { ...original, text: factText, locator: "public-facts:text" };
    const captionFragment = { ...original, id: `${original.id}-caption`, text: caption, locator: `public-native-ad-quotation:text:0-${caption.length}` };
    const imageFragment = { ...original, id: `${original.id}-image`, text: imageQuote, locator: `public-native-ad-image-quotation:image:observed-sha:text:0-${imageQuote.length}` };
    version.fragments = [facts, captionFragment, imageFragment]; version.text = `${factText}\n\n${caption}\n\n${imageQuote}`;
    material.versions = [version]; material.currentVersionId = version.id;
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    const finding = report.body.findings[0]!;
    report.body.findings = [finding];
    finding.evidenceIds = version.fragments.map(fragment => fragment.id);
    finding.evidenceCitations = version.fragments.map(fragment => ({ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId,
      quote: fragment.text, start: 0, end: fragment.text.length }));
    const before = JSON.stringify(material);
    assert.deepEqual(evidenceViews([material], lang).map(item => item.quote), ["", caption, imageQuote]);
    const view = await reportView(report, [material], lang);
    assert.deepEqual(view.findings[0]!.evidence.map(item => item.quote), ["", caption, imageQuote]);
    assert.equal(JSON.stringify(material), before);
  });

  test(`authenticated native publisher support remains a literal report quotation without public admission (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    material.sourceId = "meta-ads"; material.kind = "advertisement";
    const version = material.versions[0]!;
    const quote = "Узнайте условия покупки квартир.";
    const text = `Сохранённое объявление.\n${quote}`;
    const fragment = { ...version.fragments[0]!, id: `${version.id}-native-publisher-body`, materialId: material.id,
      sourceVersionId: version.sourceVersionId, extractionVersion: version.extractionVersion, public: false, text,
      locator: `json:meta-ad:1549679196454906/text:offset:0-${text.length}` };
    version.contentType = "application/json"; version.fragments = [fragment];
    version.metadata = { id: "1549679196454906", internalSourceReading: { versionId: version.id, fragments: [fragment] } };
    material.versions = [version]; material.currentVersionId = version.id;
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    const finding = report.body.findings[0]!;
    report.body.findings = [finding]; finding.evidenceIds = [fragment.id];
    finding.evidenceCitations = [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote,
      start: text.indexOf(quote), end: text.length }];
    const view = await reportView(report, [material], lang);
    assert.equal(view.findings[0]!.evidence[0]!.quote, quote);
    const link = new URL(view.findings[0]!.evidence[0]!.href, "https://example.test");
    assert.equal(link.searchParams.get("version"), version.id);
    assert.equal(link.hash, `#fragment-${fragment.id}`);
    finding.evidenceCitations[0]!.quote = "Чужое предложение покупки.";
    assert.equal((await reportView(report, [material], lang)).findings[0]!.evidence[0]!.quote, "");
  });

  test(`internal HTML quotations retain exact selections beyond publication caps and reject empty selections (${lang})`, () => {
    const material = createDemoData().materials[0]!;
    material.kind = "news";
    material.rights = "public";
    material.sourceId = "fixture-news";
    material.sourceName = "Издание «Пример»";
    material.url = "https://publisher.example.test/captured-article";
    const version = material.versions[0]!;
    material.versions = [version];
    material.currentVersionId = version.id;
    version.contentType = "text/html; charset=utf-8";
    version.metadata = { publicTextOnly: true };
    const quote = "а".repeat(MAX_ARTICLE_QUOTATION_CHARACTERS);
    version.text = quote;
    const fragment = { ...version.fragments[0]!, text: quote, public: true, origin: "article_quotation" as const,
      locator: "public-quotation:text",
      attribution: { publisher: material.sourceName, title: "Заголовок выбранной статьи", sourceUrl: material.url, authors: ["Редакция"] } };
    version.fragments = [fragment];
    const citation = { evidenceId: fragment.id, sourceVersionId: version.sourceVersionId, quote, start: 0, end: quote.length };
    assert.equal(publicMaterialCitation(material, version, citation)?.quote, quote);
    assert.equal(evidenceViews([material], lang)[0]!.quote, quote);
    version.text = fragment.text = "а".repeat(MAX_ARTICLE_QUOTATION_CHARACTERS + 1);
    assert.equal(publicMaterialCitation(material, version, { ...citation, quote: fragment.text, end: fragment.text.length })?.quote, fragment.text);
    assert.equal(evidenceViews([material], lang)[0]!.quote, fragment.text);
    version.text = fragment.text = " ";
    assert.equal(publicMaterialCitation(material, version, { ...citation, quote: " ", end: 1 }), null);
  });

  test(`re-extracting one capture cannot replace an older material version's own report (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    const version = material.versions[0]!;
    const next = { ...structuredClone(version), id: `${version.id}-next`, version: version.version + 1,
      extractionVersion: `${version.extractionVersion}-next`,
      fragments: version.fragments.map(fragment => ({ ...fragment, id: `${fragment.id}-next` })) };
    material.versions = [version, next];
    const previous = structuredClone(material.report.report!);
    previous.inputVersionIds = [version.sourceVersionId];
    previous.body.sourceFacts = [];
    previous.body.findings = [{ ...previous.body.findings[0]!, evidenceIds: [version.fragments[0]!.id], evidenceCitations: undefined }];
    const current = structuredClone(previous);
    current.id = `${previous.id}-next`; current.version++;
    current.body.findings[0]!.evidenceIds = [next.fragments[0]!.id];
    material.report.report = current;
    material.report.history = [{ id: previous.id, version: previous.version, publishedAt: previous.publishedAt }];
    reportFixtures.clear(); reportFixtures.set(previous.id, previous);
    assert.equal((await materialReport(material, version.id))?.id, previous.id);
    assert.equal((await materialReport(material, next.id))?.id, current.id);
  });

  test(`an empty latest extraction never inherits a historical article quote or its report (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    material.kind = "news"; material.sourceId = "fixture-news"; material.rights = "public";
    const historical = material.versions[0]!;
    historical.contentType = "text/plain; charset=utf-8";
    const mention = "По его данным, речь идет о ЖК «Первый», «Второй» и «Третий».";
    const cause = "По жилищному комплексу «Второй» вынесено решение первой судебной инстанции о запрете рекламировать продажу и бронирование квартир.";
    historical.text = `${mention}\n\n${cause}`;
    historical.fragments = [{ ...historical.fragments[0]!, materialId: material.id, sourceVersionId: historical.sourceVersionId,
      extractionVersion: historical.extractionVersion, text: historical.text, public: true, origin: "article_quotation" }];
    const latest = { ...historical, id: `${historical.id}-empty`, version: historical.version + 1, extractionVersion: "new-programmatic-extraction", text: "", fragments: [] };
    material.versions = [historical, latest]; material.currentVersionId = latest.id;
    const citation = { evidenceId: historical.fragments[0]!.id, sourceVersionId: historical.sourceVersionId,
      quote: cause, start: mention.length + 2, end: historical.text.length };
    const report = material.report.report!;
    report.inputVersionIds = [historical.sourceVersionId]; report.body.sourceFacts = [];
    report.body.findings = [{ ...report.body.findings[0]!, evidenceIds: [citation.evidenceId], evidenceCitations: [citation] }];
    material.report.history = [];
    const before = JSON.stringify(material);
    assert.equal(await materialReport(material, latest.id), null);
    assert.equal(publicMaterialCitation(material, latest, citation), null);
    assert.equal((await materialReport(material, historical.id))?.id, report.id);
    assert.equal(publicMaterialCitation(material, historical, citation)?.quote, cause);
    const view = await reportView(report, [material], lang);
    assert.equal(view.findings[0]!.evidence[0]!.quote, cause);
    assert.equal(new URL(view.findings[0]!.evidence[0]!.href, "https://example.test").searchParams.get("version"), historical.id);
    assert.equal(evidenceViews([{ ...material, versions: [latest] }], lang, report.id).length, 0);
    assert.equal(JSON.stringify(material), before);
  });

  test(`a source fact from another extraction cannot label an older material version as analysed (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    const version = material.versions[0]!;
    const next = { ...structuredClone(version), id: `${version.id}-next`, version: version.version + 1,
      extractionVersion: `${version.extractionVersion}-next`,
      fragments: version.fragments.map(fragment => ({ ...fragment, id: `${fragment.id}-next` })) };
    material.versions = [version, next];
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    report.body.findings = [];
    const fragment = next.fragments[0]!;
    report.body.sourceFacts = [{ key: "description", value: fragment.text, group: { kind: "source", index: 0 },
      scope: { projectId: null, partIds: [], companyBins: [] }, sourceId: material.sourceId, materialId: material.id,
      materialVersionId: next.id, sourceVersionId: next.sourceVersionId, extractionVersion: next.extractionVersion,
      evidence: [{ evidenceId: fragment.id, sourceVersionId: next.sourceVersionId, quote: fragment.text, start: 0, end: fragment.text.length }] }];
    material.report.history = [];
    assert.equal(await materialReport(material, version.id), null);
    assert.equal((await materialReport(material, next.id))?.id, report.id);
  });

  test(`a current material report can still compare its evidence with an older independent capture (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    const older = material.versions[0]!;
    const current = { ...structuredClone(older), id: `${older.id}-current`, version: older.version + 1,
      sourceVersionId: `${older.sourceVersionId}-current`, extractionVersion: `${older.extractionVersion}-current`,
      fragments: older.fragments.map(fragment => ({ ...fragment, id: `${fragment.id}-current` })) };
    material.versions = [older, current];
    const report = material.report.report!;
    report.inputVersionIds = [older.sourceVersionId, current.sourceVersionId];
    report.body.sourceFacts = [];
    report.body.findings = [{ ...report.body.findings[0]!, evidenceIds: [older.fragments[0]!.id, current.fragments[0]!.id], evidenceCitations: undefined }];
    material.report.history = [];
    assert.equal((await materialReport(material, current.id))?.id, report.id);
    assert.equal(await materialReport(material, older.id), null);
  });

  test(`a supplementary quote version does not hide the report for its unchanged current capture (${lang})`, async () => {
    const material = createDemoData().materials[0]!;
    const version = material.versions[0]!;
    material.versions = [version, { ...structuredClone(version), id: "supplementary-quote", version: version.version + 1,
      fragments: [{ ...version.fragments[0]!, id: "supplementary-evidence", origin: "article_quotation" }] }];
    const report = material.report.report!;
    report.inputVersionIds = [version.sourceVersionId];
    assert.equal((await materialReport(material, version.id))?.id, report.id);
  });

  test(`chronology opens the immutable material and literal published quotation rather than another capture (${lang})`, () => {
    const { materials, projects } = createDemoData();
    const material = materials[0]!;
    material.kind = "news";
    material.rights = "public";
    const version = material.versions[0]!;
    const fragment = version.fragments[0]!;
    const quote = "В источнике назван нужный жилой комплекс.";
    Object.assign(version, { contentType: "text/plain", metadata: { publicTextOnly: true }, text: quote, fragments: [{ ...fragment, text: quote, public: true }] });
    const newer = { ...structuredClone(version), id: "different-capture", sourceVersionId: "different-source-version",
      fragments: [{ ...version.fragments[0]!, id: "different-evidence", text: "Совсем другая публикация." }] };
    material.versions = [version, newer];
    material.currentVersionId = newer.id;
    const event = { ...projects[0]!.timeline[0]!, id: version.sourceVersionId, materialIds: [material.id, material.id], evidenceIds: [fragment.id] };
    const candidates = evidenceViews([material], lang, "current-project-report").reverse();
    const from = `/projects/project-a?lang=${lang}&tab=history&from=%2F%3Fview%3Dmap#event-capture`;
    const before = JSON.stringify(material);
    const source = projectTimelineSources(event, [material], candidates, lang, from)[0]!;
    assert.equal(projectTimelineSources(event, [material], candidates, lang, from).length, 1);
    assert.equal(source.quote, quote);
    const target = new URL(source.href, "https://example.test");
    assert.equal(target.searchParams.get("version"), version.id);
    assert.equal(target.searchParams.get("report"), "current-project-report");
    assert.equal(target.searchParams.get("from"), from);
    assert.equal(decodeURIComponent(target.hash), `#fragment-${fragment.id}`);
    assert.equal(JSON.stringify(material), before);
    assert.equal(projectTimelineSources(event, [material], candidates.map(item => ({ ...item, quote: "Несуществующая цитата" })), lang, from)[0]!.quote, undefined);
  });

  test(`chronology uses an actually published quote of the same capture and keeps missing public data distinct from extraction (${lang})`, () => {
    const { materials, projects } = createDemoData();
    const material = materials[0]!;
    material.kind = "news";
    material.rights = "public";
    const original = material.versions[0]!;
    const fragment = original.fragments[0]!;
    const published = { ...structuredClone(original), id: "published-quote-version", contentType: "text/plain", metadata: { publicTextOnly: true },
      fragments: [{ ...fragment, id: "published-quote", origin: "article_quotation" as const, text: "Опубликованная точная короткая цитата.", public: true }] };
    material.versions = [{ ...original, fragments: [] }, published];
    material.report = { report: null, status: "missing", history: [], lastError: null };
    const event = { ...projects[0]!.timeline[0]!, id: original.sourceVersionId, materialIds: [material.id], evidenceIds: [fragment.id] };
    const candidates = evidenceViews([material], lang);
    const quoted = projectTimelineSources(event, [material], candidates, lang, "/projects/project-a?tab=history")[0]!;
    assert.equal(quoted.quote, published.fragments[0]!.text);
    assert.equal(new URL(quoted.href, "https://example.test").searchParams.get("version"), published.id);
    material.rights = "metadata_only";
    const absent = projectTimelineSources(event, [material], candidates, lang, "/projects/project-a?tab=history")[0]!;
    assert.equal(absent.quote, published.fragments[0]!.text);
    assert.equal(absent.extractionStatus, original.extractionStatus);
    assert.equal(absent.reportStatus, "missing");
    assert.equal(absent.reportHref, undefined);
    assert.equal(projectTimelineSources(event, [{ ...material, rights: "public" }], [], lang, "/projects/project-a?tab=history")[0]!.quote, undefined);
  });

  test(`source publication time keeps its recorded zone while collection time stays a separate clock (${lang})`, () => {
    const { materials, projects } = createDemoData();
    const material = materials[0]!;
    const version = material.versions[0]!;
    version.publishedAt = { value: "2024-10-16T15:53:40.762Z", precision: "instant", timezone: "+00:00", provenance: "API created_date: 2024-10-16T15:53:40.762+00:00" };
    const sourceTime = sourcedDate(version.publishedAt, lang);
    assert.match(sourceTime, /15:53/);
    assert.match(sourceTime, /UTC\+00:00/);
    assert.match(sourcedDate({ ...version.publishedAt, timezone: "+05:00" }, lang), /20:53.*UTC\+05:00/);
    const event = { ...projects[0]!.timeline[0]!, materialIds: [material.id], eventDate: { value: null, precision: "unknown" as const, provenance: "not established" },
      publishedAt: version.publishedAt.value, observedAt: "2026-10-16T18:00:00.000Z" };
    const before = JSON.stringify([material, event]);
    const view = timelineViews([event], lang, [material])[0]!;
    assert.equal(view.date, "");
    assert.equal(view.published, sourceTime);
    assert.equal(view.observed, date(event.observedAt, lang));
    assert.equal(JSON.stringify([material, event]), before);
    assert.equal(sourcedDate({ value: "2024-10-17", precision: "day", provenance: "17 October 2024, 11:00 without a zone" }, lang), date("2024-10-17", lang));
  });
}

test("only a frozen, project-scoped not-found lookup becomes a preliminary check without changing risk", () => {
  const project = createDemoData().projects[0]!;
  const report = structuredClone(project.report.report!);
  const risk = report.body.riskAssessment ?? report.body.projectSnapshot!.risk!;
  risk.factors.find(factor => factor.code === "R1")!.state = "unknown";
  const check = { registry: "khc_housing_portal" as const, projectId: project.id, checkedAt: "2026-10-16T20:00:00Z", sourceUrl: "https://homeportal.kz/ru/projects", query: project.name, cityId: project.cityId, reason: "Complete selected lookup", provenance: null };
  for (const state of ["found", "not_found", "incomplete", "blocked", "failed", "not_checked"] as const) {
    report.body.registryChecks = [{ ...check, state }];
    const before = JSON.stringify(report);
    const reads = projectReads.length;
    assert.deepEqual(preliminaryRegistryChecks(report), state === "not_found" ? report.body.registryChecks : []);
    assert.equal(JSON.stringify(report), before);
    assert.equal(projectReads.length, reads);
  }
  report.body.registryChecks = [{ ...check, state: "not_found", projectId: "another-project" }];
  assert.deepEqual(preliminaryRegistryChecks(report), []);
  delete report.body.registryChecks;
  assert.deepEqual(preliminaryRegistryChecks(report), []);
});

test("confirmed R1 in the report's selected assessment suppresses a duplicate preliminary warning", () => {
  const project = createDemoData().projects[0]!;
  const report = structuredClone(project.report.report!);
  const snapshotRisk = report.body.projectSnapshot!.risk!;
  snapshotRisk.factors.find(factor => factor.code === "R1")!.state = "unknown";
  report.body.registryChecks = [{ registry: "khc_housing_portal", projectId: project.id, state: "not_found", checkedAt: null, sourceUrl: "https://homeportal.kz/ru/projects", query: project.name, cityId: project.cityId, reason: "", provenance: null }];
  report.body.riskAssessment = structuredClone(snapshotRisk);
  report.body.riskAssessment.factors.find(factor => factor.code === "R1")!.state = "confirmed";
  const before = JSON.stringify(report);
  assert.deepEqual(preliminaryRegistryChecks(report), []);
  assert.equal(JSON.stringify(report), before);
  delete report.body.riskAssessment;
  assert.equal(preliminaryRegistryChecks(report).length, 1);
});
