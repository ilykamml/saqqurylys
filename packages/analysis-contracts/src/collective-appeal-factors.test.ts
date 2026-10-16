import assert from "node:assert/strict";
import test from "node:test";
import { deriveVerifiedCollectiveAppealFactors, inferCollectiveAppealOrigin, selectCollectiveAppealQuotations, type CollectiveAppealInput } from "./collective-appeal-factors.js";
import { articleQuotationSpan, validateEvidenceCitation } from "./validation.js";
import type { ArticleQuotationSelection, EvidenceFragment, SourceReadingContext } from "./types.js";

function fixture(text: string, name = "Тестовый"): { input: CollectiveAppealInput; reading: SourceReadingContext; fragments: EvidenceFragment[] } {
  const scope = { projectId: "project", partIds: [] as string[], companyBins: [] as string[] };
  const url = "https://www.gov.kz/memleket/entities/test/press/records/appeal";
  const input: CollectiveAppealInput = {
    subject: { scope, bindingVerified: true, projectNames: [name], partNames: [] }, materialVersionId: "material-v4", extractionVersion: "text-4:public-projection",
    source: { id: "capture", materialId: "material", contentHash: "selected-source-fingerprint", fetchedAt: "2026-10-16T00:00:00.000Z",
      issuedAt: null, eventAt: null, publishedAt: "2023-11-24T12:56:00.000Z", mediaType: "text/html", sourceUrl: url,
      extractionStatus: "ready", identityStatus: "verified", subjects: [{ type: "project", id: "project" }], scope: structuredClone(scope), kind: "document" },
    origin: { sourceVersionId: "capture", kind: "authority_record", verifiedBy: "deterministic", originalClaimKey: "original-appeal" },
  };
  const reading: SourceReadingContext = { materialId: "material", materialVersionId: "material-v4", sourceVersionId: "capture", extractionVersion: "text-4",
    contentHash: "private-reading-hash", sourceUrl: url, title: "Проверка обращения", authors: ["Автор публикации"], text,
    quotationPolicy: { maxCharacters: 600, remainingCharacters: 600, attribution: { publisher: "Публикация", title: "Проверка обращения", sourceUrl: url, authors: ["Автор публикации"] } } };
  const fragments: EvidenceFragment[] = [{ id: "public-evidence", materialId: "material", sourceVersionId: "capture", text, locator: "html:block:1", extractionVersion: input.extractionVersion }];
  return { input, reading, fragments };
}

/** Represents quotations already admitted by the existing persistence boundary, not proof from a private reading. */
function published(reading: SourceReadingContext, selections: readonly ArticleQuotationSelection[]): EvidenceFragment[] {
  return selections.map((selection, index) => {
    const position = articleQuotationSpan(selection, reading, []);
    return { id: `quotation-${index}`, materialId: reading.materialId, sourceVersionId: reading.sourceVersionId,
      extractionVersion: "independently-admitted-public-quotation-extraction", locator: `text:offset:${position.start}-${position.end}`,
      text: selection.quote, origin: "article_quotation", attribution: reading.quotationPolicy!.attribution };
  });
}

const officialAppeal = "В управление поступило коллективное обращение дольщиков ЖК «Тестовый» по вопросу привлечения денежных средств покупателей на строительство.";

test("an official response confirms one exact project appeal with an honest minimum, not an invented exact count", () => {
  const { input, fragments } = fixture(officialAppeal);
  const facts = deriveVerifiedCollectiveAppealFactors({ ...input, fragments: [...fragments, ...fragments] });
  assert.equal(facts.length, 1);
  const fact = facts[0]!;
  assert.equal(fact.factor, "R4");
  assert.equal(fact.state, "confirmed");
  assert.equal(fact.details?.verifiedCollective, true);
  assert.equal(fact.details?.minimumParticipantCount, 2);
  assert.equal(fact.details?.participantCountBasis, "explicit_collective_appeal");
  assert.equal(Object.hasOwn(fact.details!, "participantCount"), false);
  assert.notEqual(fact.scope, input.subject.scope);
  for (const citation of fact.evidence) assert.equal(validateEvidenceCitation(citation, fragments), null);
});

test("explicitly acting together establishes one appeal without merely treating a plural noun as joint authorship", () => {
  const { input, fragments } = fixture("Дольщики ЖК «Тестовый» совместно подали заявление о привлечении денежных средств покупателей на строительство.");
  const facts = deriveVerifiedCollectiveAppealFactors({ ...input, fragments });
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.details?.minimumParticipantCount, 2);
});

test("authority records include court acts and original public appeals are not restricted to news or construction stage", () => {
  for (const kind of ["court_act", "authority_response", "petition"]) {
    const text = kind === "petition"
      ? "Мы, дольщики ЖК «Тестовый», обращаемся к акиму и просим вернуть деньги, внесенные за квартиры."
      : "Судом рассмотрено коллективное обращение дольщиков ЖК «Тестовый» о возврате денежных средств покупателей.";
    const { input, fragments } = fixture(text);
    input.source.kind = kind;
    input.source.mediaType = kind === "court_act" ? "application/pdf" : "text/html";
    input.source.publishedAt = "2017-01-01T00:00:00.000Z";
    if (kind === "petition") input.origin!.kind = "public_original_appeal";
    assert.equal(deriveVerifiedCollectiveAppealFactors({ ...input, fragments }).length, 1);
  }
});

test("a public original petition can carry its project identity in the immediately preceding title", () => {
  const { input, reading } = fixture("Коллективная петиция дольщиков ЖК «Тестовый»\n\nПросим вернуть вложенные деньги за квартиры и завершить строительство.");
  input.origin!.kind = "public_original_appeal";
  const selections = selectCollectiveAppealQuotations({ ...input, reading });
  assert.equal(selections.length, 2);
  const fragments = published(reading, selections);
  assert.equal(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments }).length, 1);
});

test("a source-attributed joint public demand does not require a signature register or a video transcript", () => {
  const quote = "В связи с вышеизложенным просим взять ситуацию по ЖК «Жаксылык» на особый контроль, принять конкретные и законные меры по завершению строительства либо возврату денег, обеспечить привлечение виновных лиц к ответственности в рамках действующего законодательства, - обратились дольщики.";
  const { input, reading } = fixture(quote, "Жаксылык");
  input.origin!.kind = "firsthand_publication";
  const selections = selectCollectiveAppealQuotations({ ...input, reading });
  assert.equal(selections.length, 1);
  assert.equal(selections[0]!.quote, quote);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: [] }), []);
  const fragments = published(reading, selections);
  const facts = deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments });
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.details?.minimumParticipantCount, 2);
});

test("real Emeralds passages preserve local reference, exact canonical identity and original plural attribution without a global alias", () => {
  // Independently read source excerpts, not an end-to-end acquisition or publication acceptance claim.
  const text = [
    "Люди сетуют на то, что государственные органы не слышат их, передает корреспондент inbusiness.kz.",
    'Жилой комплекс "Емеralds" строится в 19 микрорайоне Усть-Каменогорска.',
    "Строительство данного жилого комплекса целиком и полностью финансируется за счёт денежных средств дольщиков, - пишут в своем обращении люди.",
    'по объекту "Строительство и размещение многоэтажного жилого дома в 19 жилом районе, в районе аллеи Өскемен (ЖК Emeralds)"',
  ].join("\n\n");
  const { input, reading } = fixture(text, "Emeralds");
  const url = "https://inbusiness.kz/ru/last/dolshiki-eshe-odnogo-zhilogo-kompleksa-dobivayutsya-vozvrata-vlozhennyh-deneg-v-vko";
  input.source.sourceUrl = url;
  input.source.kind = "news";
  reading.sourceUrl = url;
  reading.authors = ["Жанар Асылханова"];
  reading.quotationPolicy!.attribution = { publisher: "Inbusiness.kz", sourceUrl: url, title: reading.title, authors: reading.authors };
  input.origin = inferCollectiveAppealOrigin({ source: input.source, reading, fragments: [] });
  assert.equal(input.origin?.kind, "firsthand_publication");
  const selections = selectCollectiveAppealQuotations({ ...input, reading });
  assert.equal(selections.length, 3);
  assert.ok(selections.some(selection => selection.quote.includes('"Емеralds"')));
  assert.ok(selections.some(selection => selection.quote.includes("(ЖК Emeralds)")));
  assert.ok(selections.some(selection => selection.quote.includes("пишут в своем обращении люди")));
  assert.deepEqual(input.subject.projectNames, ["Emeralds"]);
  assert.ok(selections.reduce((sum, selection) => sum + selection.quote.length, 0) <= 600);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: [] }), []);
  const fragments = published(reading, selections);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: fragments.slice(0, 2) }), []);
  const factors = deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments });
  assert.equal(factors.length, 1);
  assert.equal(factors[0]!.details?.minimumParticipantCount, 2);
  for (const citation of factors[0]!.evidence) assert.equal(validateEvidenceCitation(citation, fragments), null);
  const noCanonical = { ...reading, text: text.slice(0, text.lastIndexOf("\n\n")) };
  assert.deepEqual(selectCollectiveAppealQuotations({ ...input, reading: noCanonical }), []);
});

test("only explicit appeal signatories yield an exact participant count; affected buyers and families do not", () => {
  for (const text of [
    "ЖК «Тестовый» затрагивает 300 семей. Дольщики направили коллективное обращение о возврате денег за квартиры.",
    "Дольщики ЖК «Тестовый» направили коллективное обращение о возврате денег за квартиры, пострадало 300 покупателей.",
  ]) {
    const { input, fragments } = fixture(text);
    const fact = deriveVerifiedCollectiveAppealFactors({ ...input, fragments })[0]!;
    assert.ok(fact);
    assert.equal(fact.details?.minimumParticipantCount, 2);
    assert.equal(Object.hasOwn(fact.details!, "participantCount"), false);
  }
  const { input, fragments } = fixture("12 дольщиков подписали коллективное обращение о возврате денег за квартиры в ЖК «Тестовый».");
  assert.equal(deriveVerifiedCollectiveAppealFactors({ ...input, fragments })[0]!.details?.participantCount, 12);
  for (const text of [
    "Коллективное обращение подписал 1 человек, требуя возврата денег за квартиры в ЖК «Тестовый».",
    "Дольщики ЖК «Тестовый» направили коллективное обращение о возврате денег. Число подписантов составило 1.",
  ]) {
    const single = fixture(text);
    assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...single.input, fragments: single.fragments }), []);
  }
});

test("individual applicants, plural complaints, plans and quality-only appeals remain unknown", () => {
  const negative = [
    "Дольщик ЖК «Тестовый» подал заявление о возврате денежных средств покупателей.",
    "Дольщики ЖК «Тестовый» направили 65 отдельных заявлений о возврате денег за квартиры.",
    "Дольщики ЖК «Тестовый» подали индивидуальные обращения о привлечении денежных средств.",
    "Жители ЖК «Тестовый» пожаловались на привлечение денежных средств покупателей.",
    "Дольщики ЖК «Тестовый» написали заявления о возврате денег.",
    "Дольщики ЖК «Тестовый» собираются подать коллективное обращение о возврате денег.",
    "Дольщики ЖК «Тестовый» призывают подписать коллективную петицию о возврате денег.",
    "По ЖК «Тестовый» не поступало коллективное обращение дольщиков о возврате денег.",
    "Дольщики ЖК «Тестовый» оплатили квартиры. Они направили коллективное обращение о ремонте подъезда и парковке.",
    "Дольщики ЖК «Тестовый» направили коллективное обращение о возврате денег за ремонт подъезда.",
    "Дольщики ЖК «Тестовый» направили коллективное обращение о сборе денег на текущий ремонт.",
    "Просим вернуть деньги за квартиры в ЖК «Тестовый», - обратилась дольщица.",
  ];
  for (const text of negative) {
    const { input, fragments, reading } = fixture(text);
    assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, fragments }), [], text);
    assert.deepEqual(selectCollectiveAppealQuotations({ ...input, reading }), [], text);
  }
});

test("fundraising and collectivity cannot be combined across projects or phases", () => {
  const mixed = fixture("Жители первой очереди ЖК «M.Park» направили коллективное обращение о детской площадке и парковке. Покупатели второй очереди ЖК «M.Park» внесли деньги и подали отдельные заявления в прокуратуру.", "M.Park");
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...mixed.input, fragments: mixed.fragments }), []);
  const scoped = fixture("Дольщики второй очереди ЖК «M.Park» направили коллективное обращение о возврате денег за квартиры.", "M.Park");
  scoped.input.source.scope.partIds = ["phase-1", "phase-2"];
  scoped.input.subject.scope.partIds = ["phase-2"];
  scoped.input.subject.partNames = ["Вторая очередь"];
  const facts = deriveVerifiedCollectiveAppealFactors({ ...scoped.input, fragments: scoped.fragments });
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0]!.scope.partIds, ["phase-2"]);
  scoped.input.subject.scope.partIds = ["phase-1"];
  scoped.input.subject.partNames = ["Первая очередь"];
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...scoped.input, fragments: scoped.fragments }), []);
  scoped.input.subject.scope.partIds = [];
  scoped.input.subject.partNames = [];
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...scoped.input, fragments: scoped.fragments }), []);
  for (const text of [
    "Дольщики ЖК «Другой» направили коллективное обращение о возврате денег, а в ЖК «Тестовый» открылась парковка.",
    "Дольщики ЖК «Другой» направили коллективное обращение о возврате денег за квартиры.",
    'Жилой комплекс "Other" находится в городе. Строительство данного жилого комплекса финансируется за счёт средств дольщиков, - пишут в своем обращении люди. В другом районе расположен ЖК Emeralds.',
  ]) {
    const other = fixture(text, text.includes("Emeralds") ? "Emeralds" : "Тестовый");
    assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...other.input, fragments: other.fragments }), []);
  }
});

test("origin inference requires an official capture or actual own-publication attribution, not genre, a repost or a petition-looking page", () => {
  const official = fixture(officialAppeal);
  assert.equal(inferCollectiveAppealOrigin({ source: official.input.source, fragments: official.fragments })?.kind, "authority_record");
  const unverified = structuredClone(official.input.source);
  unverified.identityStatus = "uncertain";
  assert.equal(inferCollectiveAppealOrigin({ source: unverified, fragments: official.fragments }), null);
  for (const url of ["https://gov.kz.example.test/appeal", "https://example.test/public-petition"]) {
    const source = { ...official.input.source, sourceUrl: url, kind: "public_original_appeal" };
    assert.equal(inferCollectiveAppealOrigin({ source, fragments: official.fragments }), null);
  }
  const copied = fixture("Передает корреспондент inbusiness.kz. Дольщики ЖК «Тестовый» направили коллективное обращение о возврате денег.");
  copied.input.source.sourceUrl = "https://copy.example.test/news/appeal";
  copied.reading.sourceUrl = copied.input.source.sourceUrl;
  assert.equal(inferCollectiveAppealOrigin({ source: copied.input.source, reading: copied.reading, fragments: [] }), null);
  copied.reading.text = "Передает корреспондент copy.example.test со ссылкой на чужую публикацию.";
  assert.equal(inferCollectiveAppealOrigin({ source: copied.input.source, reading: copied.reading, fragments: [] }), null);
  copied.input.origin = null;
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...copied.input, fragments: copied.fragments }), []);
});

test("the selected material version, extraction, immutable span and attribution must all match", () => {
  const { input, reading, fragments } = fixture(officialAppeal);
  assert.notEqual(input.source.contentHash, reading.contentHash);
  assert.notEqual(input.extractionVersion, reading.extractionVersion);
  assert.equal(selectCollectiveAppealQuotations({ ...input, reading }).length, 1);
  assert.deepEqual(selectCollectiveAppealQuotations({ ...input, reading: { ...reading, materialVersionId: "old-material-version" } }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading: { ...reading, sourceVersionId: "other-capture" }, fragments }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, extractionVersion: "old-extraction", fragments }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, origin: { ...input.origin!, sourceVersionId: "other-capture" }, fragments }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, subject: { ...input.subject, bindingVerified: false }, fragments }), []);
  for (const changed of [
    fragments.map(fragment => ({ ...fragment, sourceVersionId: "other-capture" })),
    fragments.map(fragment => ({ ...fragment, materialId: "other-material" })),
    fragments.map(fragment => ({ ...fragment, extractionVersion: "old-extraction" })),
  ]) assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, fragments: changed }), []);
  const selections = selectCollectiveAppealQuotations({ ...input, reading });
  const quotes = published(reading, selections);
  assert.equal(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: quotes }).length, 1);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: quotes.map(fragment => ({ ...fragment, locator: "text:offset:1-2" })) }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: quotes.map(fragment => ({ ...fragment, attribution: { ...fragment.attribution!, publisher: "Другой издатель" } })) }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, fragments: quotes }), []);
});

test("private, rights-limited or sensitive passages cannot become a public R4 by clipping or invented quotations", () => {
  const { input, reading } = fixture(officialAppeal);
  assert.deepEqual(selectCollectiveAppealQuotations({ ...input, reading: { ...reading, quotationPolicy: undefined } }), []);
  assert.deepEqual(selectCollectiveAppealQuotations({ ...input, reading: { ...reading, quotationPolicy: { ...reading.quotationPolicy!, remainingCharacters: 10 } } }), []);
  const sensitive = fixture("Дольщики ЖК «Тестовый», ИИН 990101123456, направили коллективное обращение о возврате денег.");
  assert.deepEqual(selectCollectiveAppealQuotations({ ...sensitive.input, reading: sensitive.reading }), []);
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...sensitive.input, fragments: sensitive.fragments }), []);
  const selected = selectCollectiveAppealQuotations({ ...input, reading });
  const changed = published(reading, selected).map(fragment => ({ ...fragment, text: fragment.text.replace("покупателей", "вкладчиков") }));
  assert.deepEqual(deriveVerifiedCollectiveAppealFactors({ ...input, reading, fragments: changed }), []);
});
