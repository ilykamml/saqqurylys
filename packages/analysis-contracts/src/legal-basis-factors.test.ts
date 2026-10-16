import assert from "node:assert/strict";
import test from "node:test";
import { deriveVerifiedLegalBasisFactors, type LegalBasisCapture, type LegalBasisTarget } from "./legal-basis-factors.js";
import type { AnalysisScope } from "./types.js";

const scope: AnalysisScope = { projectId: "project-test", partIds: [], companyBins: [] };
const target: LegalBasisTarget = { name: "Сынақ", aliases: ["SYNAQ"], city: "Усть-Каменогорск", address: null,
  parts: [{ id: "queue-1", name: "Очередь 1" }, { id: "queue-2", name: "Очередь 2" }] };
const assessmentAt = "2026-10-16T10:00:00Z";
function official(text: string, id = "absence", sourceScope = scope): LegalBasisCapture {
  return { sourceId: "gov-publications", extractionVersion: "html-1/gov-publications-3", metadata: { publicFactsPermitted: true },
    version: { id, materialId: `material-${id}`, contentHash: id, sourceUrl: "https://www.gov.kz/org/vko-gask/press/news/details/937534?lang=ru",
      fetchedAt: assessmentAt, issuedAt: null, eventAt: null, publishedAt: "2026-10-16", mediaType: "text/html", extractionStatus: "ready", identityStatus: "verified",
      subjects: [{ type: "project", id: scope.projectId! }], scope: sourceScope, kind: "official_notice" },
    fragments: [{ id: `evidence-${id}`, materialId: `material-${id}`, sourceVersionId: id, extractionVersion: "html-1/gov-publications-3", locator: "html:main", text }] };
}
function homeportal(number: string, label: string, issuedAt: string, bank: string | null = null, sourceScope = scope): LegalBasisCapture {
  const text = `basicData.name: ЖК «Сынақ»\nbasicData.warranty_number: ${number}\nbasicData.authority.name: ${label}\nissued_at: ${issuedAt}${bank ? `\nbasicData.name_of_stb.name_ru: ${bank}` : ""}`;
  const capture = official(text, `homeportal-${number}`, sourceScope);
  capture.sourceId = "homeportal-detail";
  capture.extractionVersion = "homeportal-json-3";
  capture.version.sourceUrl = "https://homeportal.kz/ru/projects/1505";
  capture.version.kind = "project";
  capture.version.mediaType = "application/json";
  capture.version.issuedAt = issuedAt;
  capture.metadata = { publicFactsPermitted: true, sourceCity: { name_ru: "г. Усть-Каменогорск" }, legalBasis: { rawNumber: number, rawAuthorityLabel: label } };
  capture.fragments = capture.fragments.map(fragment => ({ ...fragment, extractionVersion: capture.extractionVersion }));
  return capture;
}
function derive(captures: LegalBasisCapture[], overrides: Partial<Parameters<typeof deriveVerifiedLegalBasisFactors>[0]> = {}) {
  return deriveVerifiedLegalBasisFactors({ bindingVerified: true, scope, assessmentAt, target, captures, ...overrides });
}
const deniedAll = "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет гарантии АО «КЖК» и разрешения МИО на привлечение денег дольщиков.";

// Synthetic behavioral cases exercise the verifier, not acceptance against current real objects.
test("affirmative all-route denial needs exact public citations, not an address when binding is confirmed", () => {
  const source = official(deniedAll);
  const facts = derive([source]);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.state, "confirmed");
  assert.deepEqual(facts[0]!.details?.absentRoutes, ["khc_guarantee", "mio_bank_participation", "mio_after_frame"]);
  assert.equal(facts[0]!.details?.alternativeBasisChecked, true);
  for (const evidence of facts[0]!.evidence) assert.equal(source.fragments[0]!.text.slice(evidence.start, evidence.end), evidence.quote);
  assert.deepEqual(derive([source], { bindingVerified: false }), []);
});

test("one missing permit, empty search, registry failure and construction notification are not all-route absence", () => {
  for (const text of [
    "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет разрешения на привлечение денег дольщиков.",
    "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет гарантии КЖК.",
    "По состоянию на 16.10.2026 у ЖК «Сынақ» нет сведений о гарантии КЖК и разрешении на привлечение денег дольщиков.",
    "По состоянию на 16.10.2026 у ЖК «Сынақ» разрешение № KZ25PDD00004205 на привлечение денег дольщиков отсутствует. Гарантия КЖК отсутствует.",
    "ЖК «Сынақ»: поиск не дал результатов, реестр недоступен.",
  ]) assert.deepEqual(derive([official(text)]), [], text);
  for (const [number, label, bank] of [["KZ40VWE00002526", "Разрешение МИО", null], ["KZ62VWE00002712", "Участие БВУ", 'АО "Bereke Bank"']] as const) {
    assert.deepEqual(derive([homeportal(number, label, "2026-04-10", bank)]), []);
  }
});

test("absence of the bank route cannot stand in for the after-frame route", () => {
  const base = official("По состоянию на 16.10.2026 ЖК «Сынақ» не имеет гарантии КЖК и разрешения на привлечение денег дольщиков с участием БВУ.");
  assert.deepEqual(derive([base]), []);
  const frame = official("По состоянию на 16.10.2026 ЖК «Сынақ» не имеет разрешения на привлечение денег дольщиков после возведения каркаса.", "frame");
  assert.equal(derive([base, frame])[0]?.state, "confirmed");
});

test("article propositions remain on their own consecutive list and include heading plus target row", () => {
  const article = official([
    "По состоянию на 16.10.2026 гарантия КЖК и разрешение на привлечение денег дольщиков отсутствуют у следующих жилых комплексов:",
    "1. ЖК «Другой»;",
    "2. ЖК «Сынақ»;",
    "Неполный пакет документов на строительство имеют:",
    "1. ЖК «Asyl Tau».\n",
  ].join("\n"));
  const facts = derive([article]);
  assert.equal(facts[0]?.state, "confirmed");
  assert.equal(facts[0]!.evidence.length, 2);
  assert.ok(facts[0]!.evidence.some(evidence => evidence.quote.includes("отсутствуют")));
  assert.ok(facts[0]!.evidence.some(evidence => evidence.quote.includes("Сынақ")));
  assert.deepEqual(derive([article], { target: { ...target, name: "Asyl Tau", aliases: [] } }), []);
  const rowOnly = official("2. ЖК «Сынақ»;");
  assert.deepEqual(derive([rowOnly]), []);
});

test("a dated complete city-only guarantee list can combine with independent MIO denial, not a partial search or application list", () => {
  const text = [
    "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет разрешения на привлечение денег дольщиков.",
    "На сегодняшний день на территории города Усть-Каменогорск гарантия АО «КЖК» для привлечения средств дольщиков имеется только по ЖК «Жаным», по ЖК «Sparkle Diamond» объявлен гарантийный случай.",
  ].join("\n" );
  assert.equal(derive([official(text)])[0]?.state, "confirmed");
  for (const replacement of ["предварительно по ЖК", "по некоторым ЖК", "по заявкам только по ЖК"]) {
    assert.deepEqual(derive([official(text.replace("только по ЖК", replacement))]), []);
  }
  const incomplete = official(text);
  incomplete.version.extractionStatus = "partial";
  assert.deepEqual(derive([incomplete]), []);
  assert.equal(derive([official(text)], { target: { ...target, name: "Sparkle Diamond", aliases: [] } })[0]?.state, "not_confirmed");
});

test("historical findings do not become current through a fresh fetch, but explicit assessment periods remain reproducible", () => {
  const historical = official(deniedAll.replace("16.10.2026", "13.02.2025"));
  historical.version.publishedAt = "2025-02-13";
  assert.deepEqual(derive([historical]), []);
  assert.equal(derive([historical], { assessmentAt: "2025-02-13T12:00:00Z" })[0]?.state, "confirmed");
  const interval = official("В период с 01.10.2026 по 31.10.2026 ЖК «Сынақ» не имеет гарантии КЖК и разрешения на привлечение денег дольщиков.");
  assert.equal(derive([interval])[0]?.state, "confirmed");
  assert.deepEqual(derive([interval], { assessmentAt: "2026-11-01" }), []);
  const pastEnforcement = official("В декабре прошлого года ЖК «Сынақ» привлечен к ответственности без гарантии КЖК и без разрешения на привлечение денег дольщиков.");
  assert.deepEqual(derive([pastEnforcement]), []);
});

test("PARK LINE October PDD defeats older warnings without retroactively authorizing the earlier period or inventing a subtype", () => {
  const warning = official(deniedAll.replace("16.10.2026", "13.02.2025"));
  warning.version.publishedAt = "2025-02-13";
  const permit = homeportal("KZ25PDD00004205", "Разрешение МИО", "07.10.2026");
  const facts = derive([warning, permit]);
  assert.equal(facts[0]?.state, "not_confirmed");
  assert.deepEqual(facts[0]!.details?.presentAlternativeBases, ["mio_unspecified"]);
  assert.equal(derive([warning, permit], { assessmentAt: "2025-02-13" })[0]?.state, "confirmed");
  const conflict = derive([official(deniedAll), permit]);
  assert.deepEqual(conflict, []);
});

test("positive bank-route documents need no PDD syntax, while a bank label alone stays unresolved", () => {
  const number = "597/МҚЗТ-К-83у";
  const bankRecord = homeportal(number, "Участие БВУ", "08.05.2026", 'АО "Евразийский банк"');
  assert.deepEqual(derive([bankRecord]), []);
  assert.deepEqual(derive([official(deniedAll), bankRecord]), []);
  const permit = official(`По состоянию на 16.10.2026 ЖК «Сынақ» имеет разрешение МИО на привлечение денег дольщиков с участием БВУ № ${number}.`, "bank-permit");
  assert.equal(derive([permit])[0]?.state, "not_confirmed");
  assert.deepEqual(derive([permit])[0]!.details?.presentAlternativeBases, ["mio_bank_participation"]);
  const alternative = official("По состоянию на 16.10.2026 ЖК «Сынақ» не имеет разрешения на привлечение денег дольщиков, но имеет гарантию КЖК.");
  assert.equal(derive([alternative])[0]?.state, "not_confirmed");
});

test("PIONEER queue 2 matched guarantee survives unrelated missing PDF rows and does not transfer to another queue", () => {
  const queue2 = { ...scope, partIds: ["queue-2"] };
  const source = official("", "guarantee", queue2);
  source.sourceId = "khc-guarantee-register";
  source.version.sourceUrl = "https://khc.kz/upload/sprint.editor/c25/ow5xv10xtplffwlzezegbfjydfm4e5bs.pdf";
  source.version.extractionStatus = "partial";
  const cells = ["22", "Дополнительное соглашение №1 к ДПГ-24-17-073/178 от 30.12.2024г.", "18.08.2025", "ТОО PIONEER INVEST", "ТОО PIONEER CITY", "МЖК PIONEER CITY, 2 ОЧЕРЕДЬ\nСтроительство многоэтажного жилого дома по ул. К. Тулеметова №20А г. Шымкент, 2 очередь строительства", "100", "10", "20", "16.04.2027"];
  source.fragments = source.fragments.map(fragment => ({ ...fragment, text: cells.join("\n") }));
  source.metadata = { publicFactsPermitted: true, complete: false, missingRowNumbers: [1, 2, 3], rows: [{ status: "extracted", contractNumber: "ДПГ-24-17-073/178", signedAt: "2025-08-18", projectName: "PIONEER CITY", projectDescription: cells[5], cells }] };
  const pioneer = { ...target, name: "PIONEER CITY", aliases: [], city: "Шымкент" };
  const facts = derive([source], { scope: queue2, target: pioneer });
  assert.equal(facts[0]?.state, "not_confirmed");
  assert.deepEqual(facts[0]!.scope.partIds, ["queue-2"]);
  assert.deepEqual(derive([source], { scope: { ...scope, partIds: ["queue-1"] }, target: pioneer }), []);
  assert.deepEqual(derive([source], { target: pioneer }), []);
  assert.deepEqual(derive([source], { scope: queue2, target: { ...pioneer, city: "Усть-Каменогорск" } }), []);
  const ambiguous = cells.map((cell, index) => index === 5 ? cell.replace("2 очередь строительства", "1 очередь строительства") : cell);
  source.fragments = source.fragments.map(fragment => ({ ...fragment, text: ambiguous.join("\n") }));
  source.metadata = { publicFactsPermitted: true, rows: [{ status: "extracted", contractNumber: "ДПГ-24-17-073/178", signedAt: "2025-08-18", projectName: "PIONEER CITY", projectDescription: ambiguous[5], cells: ambiguous }] };
  assert.deepEqual(derive([source], { scope: queue2, target: pioneer }), []);
  const absence = official(deniedAll.replace("Сынақ", "PIONEER CITY"), "pioneer-absence", queue2);
  assert.deepEqual(derive([absence, source], { scope: queue2, target: pioneer }), []);
});

test("part-limited absence cannot become project-wide and all selected parts need every route", () => {
  const first = official(deniedAll, "first", { ...scope, partIds: ["queue-1"] });
  const second = official(deniedAll, "second", { ...scope, partIds: ["queue-2"] });
  assert.deepEqual(derive([first, second]), []);
  assert.deepEqual(derive([first], { scope: { ...scope, partIds: ["queue-1", "queue-2"] } }), []);
  assert.equal(derive([first, second], { scope: { ...scope, partIds: ["queue-1", "queue-2"] } })[0]?.state, "confirmed");
  assert.deepEqual(derive([official(deniedAll.replace("ЖК «Сынақ»", "ЖК «Сынақ», Очередь 2,"))]), []);
});

test("unsupported URLs, wrong identity, private evidence and mismatched extraction lineage cannot confirm absence", () => {
  const mutations: ((capture: LegalBasisCapture) => void)[] = [
    capture => { capture.version.sourceUrl = "https://www.gov.kz.attacker.test/org/vko-gask/press/news/details/937534"; },
    capture => { capture.version.identityStatus = "uncertain"; },
    capture => { capture.version.subjects = [{ type: "material", id: capture.version.materialId }]; },
    capture => { capture.metadata = { publicFactsPermitted: false }; },
    capture => { capture.fragments = capture.fragments.map(fragment => ({ ...fragment, extractionVersion: "different-extraction" })); },
    capture => { capture.fragments = capture.fragments.map(fragment => ({ ...fragment, materialId: "another-material" })); },
    capture => { capture.version.scope = { ...scope, projectId: "another-project" }; },
  ];
  for (const mutate of mutations) {
    const capture = official(deniedAll);
    mutate(capture);
    assert.deepEqual(derive([capture]), []);
  }
});

test("the 2025 monitoring list retains its real dated finding without turning it into current absence", () => {
  const text = [
    "В ходе мониторинга социальных сетей совместно с ГУ «Управление строительства, архитектуры и градостроительства ВКО» установлено, что по средствам массовой информации размещается реклама по продаже квартир путем прямого бронирования без разрешения на привлечение средств дольщиков. По данному факту Управлением по 8-ми Жилым комплексам, застройщики привлечены к административной ответственности по статье 320 Кодекса РК «Об административных правонарушениях», за нарушения требований Закона Республики Казахстан «О долевом участии в жилищном строительстве», а именно:",
    "- ЖК «Crystal»",
    "- ЖК «VIVA PARK»",
    "- ЖК «Park Line»",
    "- ЖК «Renesans»",
    "- ЖК «Tumar Towers»",
    "- ЖК «Grand Residence»",
    "- ЖК «Ray Residence»",
    "- ЖК «Мұзтау»",
    "В настоящее время на территории города Усть-Каменогорск гарантия АО «КЖК» для привлечения средств дольщиков имеется только по ЖК «Жаным», по ЖК «Sparkle Diamond» объявлен гарантийный случай.",
  ].join("\n\n");
  const source = official(text, "historical-monitoring");
  source.version.publishedAt = "2025-02-13";
  const parkLine = { ...target, name: "PARK LINE", aliases: [] };
  assert.equal(derive([source], { target: parkLine, assessmentAt: "2025-02-13" })[0]?.state, "confirmed");
  assert.deepEqual(derive([source], { target: parkLine }), []);
});

test("unfamiliar or undated possible permissions block a confident denial and exact later revocation resolves the old document", () => {
  const possiblePermissions = [["unfamiliar-number", "2026-01-01"], ["KZ25PDD00004205", "не указана"]] as const;
  for (const [number, issuedAt] of possiblePermissions) {
    const possible = homeportal(number, "Разрешение МИО", issuedAt);
    assert.deepEqual(derive([official(deniedAll), possible]), []);
  }
  const permit = homeportal("KZ25PDD00004205", "Разрешение МИО", "07.10.2026");
  const revocation = official("По состоянию на 16.10.2026 ЖК «Сынақ»: разрешение № KZ25PDD00004205 на привлечение денег дольщиков аннулировано.", "revocation");
  assert.equal(derive([official(deniedAll), permit, revocation])[0]?.state, "confirmed");
  assert.deepEqual(derive([permit, revocation]), []);
  for (const [number, issuedAt] of possiblePermissions) {
    const possible = homeportal(number, "Разрешение МИО", issuedAt);
    const matching = official(`По состоянию на 16.10.2026 ЖК «Сынақ»: разрешение № ${number} аннулировано.`, "possible-revocation");
    assert.deepEqual(derive([official(deniedAll), possible, matching]), []);
  }
  const different = official(revocation.fragments[0]!.text.replace("KZ25PDD00004205", "KZ25PDD00004206"), "different-revocation");
  assert.deepEqual(derive([official(deniedAll), permit, different]), []);
  const undated = official(revocation.fragments[0]!.text.replace("По состоянию на 16.10.2026 ", ""), "undated-revocation");
  undated.version.publishedAt = null;
  assert.deepEqual(derive([official(deniedAll), permit, undated]), []);
  const earlier = official(revocation.fragments[0]!.text.replace("16.10.2026", "06.10.2026"), "earlier-revocation");
  assert.deepEqual(derive([official(deniedAll), permit, earlier]), []);
});

test("a shared subject keeps positive and negative predicates on their own legal routes", () => {
  for (const text of [
    "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет гарантии КЖК и имеет разрешение на привлечение денег дольщиков.",
    "По состоянию на 16.10.2026 ЖК «Сынақ»: гарантия КЖК имеется и разрешение на привлечение денег дольщиков отсутствует.",
    "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет разрешения на привлечение денег дольщиков; гарантия КЖК имеется.",
  ]) assert.equal(derive([official(text)])[0]?.state, "not_confirmed", text);
});

test("a positive heading applies only to its own list and an exhaustive city heading covers its complete following list", () => {
  const positive = official([
    "По состоянию на 16.10.2026 гарантия КЖК имеется у следующих жилых комплексов:",
    "- ЖК «Сынақ»",
    "Неполный пакет документов на строительство имеют:",
    "- ЖК «Другой»",
  ].join("\n"));
  const facts = derive([positive]);
  assert.equal(facts[0]?.state, "not_confirmed");
  assert.equal(facts[0]?.evidence.length, 2);
  assert.deepEqual(derive([positive], { target: { ...target, name: "Другой", aliases: [] } }), []);
  const exhaustive = official([
    "По состоянию на 16.10.2026 ЖК «Сынақ» не имеет разрешения на привлечение денег дольщиков.",
    "По состоянию на 16.10.2026 на территории города Усть-Каменогорск гарантия КЖК имеется только по ЖК:",
    "- ЖК «Другой»",
  ].join("\n"));
  assert.equal(derive([exhaustive])[0]?.state, "confirmed");
});

test("a genuine event date preserves historical findings without redating a separate present-tense status", () => {
  const historical = official("Ранее ЖК «Сынақ» привлечен к ответственности за продажи без гарантии КЖК и без разрешения на привлечение денег дольщиков.", "dated-event");
  historical.version.eventAt = "2025-01-15";
  historical.version.publishedAt = "2025-02-13";
  assert.equal(derive([historical], { assessmentAt: "2025-01-15" })[0]?.state, "confirmed");
  assert.deepEqual(derive([historical]), []);
  const current = official("В настоящее время ЖК «Сынақ» не имеет гарантии КЖК и разрешения на привлечение денег дольщиков.", "current-finding");
  current.version.eventAt = "2025-01-15";
  assert.equal(derive([current])[0]?.state, "confirmed");
  assert.deepEqual(derive([current], { assessmentAt: "2025-01-15" }), []);
});
