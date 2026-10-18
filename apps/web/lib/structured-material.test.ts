import assert from "node:assert/strict";
import test from "node:test";
import type { MaterialVersion } from "@saq/domain";
import { createDemoData } from "../../../packages/domain/src/demo";
import { date } from "./i18n";
import { isDocumentMedia, isStructuredMaterial, isStructuredMaterialFragment, mapStructuredMaterialFields } from "./structured-material";

function version(overrides: Partial<MaterialVersion>): MaterialVersion {
  return { ...createDemoData().materials[0]!.versions[0]!, contentType: "text/plain; charset=utf-8", extractionVersion: "homeportal-json-2:public-facts-1:test", metadata: { publicTextOnly: true }, ...overrides };
}

for (const lang of ["ru", "kz"] as const) {
  test(`known Homeportal facts become labelled building sections without changing evidence (${lang})`, () => {
    const source = version({ text: [
      'ЖК "Проверка"', 'basicData.name: ЖК "Проверка"', "basicData.address: Тестовый адрес",
      "basicData.warranty_number: KZ-TEST", "objectData.no_of_floors: 7", "objectData.unknown_internal_key: PRIVATE",
      "apartmentData[0].spot_number: Здание 1", "apartmentData[0].no_of_apartments: 69", "apartmentData[1].no_of_apartments: 20",
      "issued_at: 17.08.2026", "planned_completion: 30.01.2027",
    ].join("\n") });
    const original = JSON.stringify(source);
    const groups = mapStructuredMaterialFields({ sourceId: "homeportal-detail" }, source, lang);
    const rows = groups.flatMap(group => group.rows);
    assert.equal(groups.length, 3);
    for (const value of ["7", "69", "20", "KZ-TEST", "Тестовый адрес", date("2026-08-17", lang), date("2027-01-30", lang)]) assert.ok(rows.some(row => row.value === value));
    assert.equal(/basicData|objectData|apartmentData|unknown_internal_key|PRIVATE/.test(JSON.stringify(groups)), false);
    assert.equal(JSON.stringify(source), original);
  });

  test(`conflicting registration rows remain separate and retain both source statuses (${lang})`, () => {
    const source = version({ extractionVersion: "data-egov-gbd-ul-3:public-facts-1:test", text: "Запись ГБД ЮЛ aaaa:\nbin: 060540000988\ndatereg: 2006-05-02+06:00\nstatusru: Зарегистрирован\n\nЗапись ГБД ЮЛ bbbb:\nbin: 060540000988\ndatereg: 2007-05-02+06:00\nstatusru: Перерегистрирован" });
    const groups = mapStructuredMaterialFields({ sourceId: "data-egov" }, source, lang);
    assert.equal(groups.length, 2);
    assert.ok(groups[0]!.rows.some(row => row.value === "Зарегистрирован"));
    assert.ok(groups[1]!.rows.some(row => row.value === "Перерегистрирован"));
    assert.ok(groups[0]!.rows.some(row => row.value === date("2006-05-02", lang)));
    assert.equal(JSON.stringify(groups).includes("aaaa"), false);
  });
}

test("JSON media and title-prefixed public factual projections show only recognized scalar facts", () => {
  const source = version({ extractionVersion: "generic", text: 'Название источника\n{"name":"Объект","address":"Адрес","unknownSecret":"hidden","dates":[{"kind":"issued_at","value":"2026-08-17"}]}', metadata: { publicTextOnly: true } });
  assert.equal(isStructuredMaterial({ sourceId: "official-page" }, source), true);
  const rows = mapStructuredMaterialFields({ sourceId: "official-page" }, source, "ru").flatMap(group => group.rows);
  assert.ok(rows.some(row => row.value === "Объект"));
  assert.ok(rows.some(row => row.value === "Адрес"));
  assert.equal(JSON.stringify(rows).includes("hidden"), false);
  source.contentType = "application/json";
  source.metadata = {};
  assert.equal(isStructuredMaterial({ sourceId: "unknown-api" }, source), true);
});

test("CSV recognizes known columns, quoted commas and separate records without exposing unknown fields", () => {
  const source = version({ contentType: "text/csv", extractionVersion: "csv", text: 'bin,name,unknown\n060540000988,"Название, первое",hidden\n060540000989,Второе,hidden-too' });
  const groups = mapStructuredMaterialFields({ sourceId: "unknown-api" }, source, "ru");
  assert.equal(groups.length, 2);
  assert.ok(groups[0]!.rows.some(row => row.value === "Название, первое"));
  assert.equal(JSON.stringify(groups).includes("hidden"), false);
});

test("malformed or quotation-only JSON reports a visible parse problem instead of crashing or exposing raw payload", () => {
  for (const text of ['{"name":"unfinished', 'Источник\n[{"name":"excerpt"}']) {
    const source = version({ contentType: "application/json", extractionVersion: "generic", text });
    const groups = mapStructuredMaterialFields({ sourceId: "unknown-api" }, source, "ru");
    assert.equal(groups.length, 1);
    assert.ok(groups[0]!.notice);
    assert.deepEqual(groups[0]!.rows, []);
    assert.equal(JSON.stringify(groups).includes(text), false);
  }
});

test("actual document media retain document reader eligibility while HTML and API projections do not", () => {
  for (const contentType of ["application/pdf", "image/tiff", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]) {
    const source = version({ contentType });
    assert.equal(isDocumentMedia(source), true);
    assert.equal(isStructuredMaterial({ sourceId: "homeportal-detail" }, source), false);
  }
  assert.equal(isDocumentMedia(version({ contentType: "text/html" })), false);
  assert.equal(isDocumentMedia(version({ contentType: "application/json" })), false);
  assert.equal(isStructuredMaterial({ sourceId: "news" }, version({ extractionVersion: "html", text: "Обычный текст публикации", metadata: { publicTextOnly: true } })), false);
});

for (const lang of ["ru", "kz"] as const) {
  test(`cadastral records stay separate and expose only published facts in the selected language (${lang})`, () => {
    const source = version({ contentType: "application/json", text: JSON.stringify({ features: [
      { layerRole: "land_parcel", cadastralId: "050850911463", address: "Адрес участка", purpose: "Назначение RU", purposeKk: "Мақсаты KZ", polygonAreaM2: 5041.583604, statedAreaM2: 5045, owner: "PRIVATE OWNER", geometry: { coordinates: [82.6, 49.9] } },
      { layerRole: "cadastral_quarter", cadastralId: "05085091", address: "Адрес квартала" },
      { layerRole: "internal-secret-layer", cadastralId: "PRIVATE IDENTIFIER", address: "PRIVATE ADDRESS" },
    ] }) });
    const original = JSON.stringify(source);
    const groups = mapStructuredMaterialFields({ sourceId: "egkn" }, source, lang);
    assert.equal(groups.length, 2);
    assert.ok(groups[0]!.rows.some(row => row.value === "050850911463"));
    assert.equal(groups[0]!.rows.some(row => row.value === "05085091"), false);
    assert.ok(groups[1]!.rows.some(row => row.value === "05085091"));
    const displayed = JSON.stringify(groups);
    assert.ok(displayed.includes(lang === "kz" ? "Мақсаты KZ" : "Назначение RU"));
    assert.equal(displayed.includes(lang === "kz" ? "Назначение RU" : "Мақсаты KZ"), false);
    assert.doesNotMatch(displayed, /PRIVATE|coordinates|82\.6|5041\.583604/u);
    assert.equal(JSON.stringify(source), original);
  });
}

for (const lang of ["ru", "kz"] as const) {
  test(`advertising extraction states stay distinct without publishing candidate media or creative text (${lang})`, () => {
    const facts = { creativeId: "1549679196454906", advertiserId: "100088242949424", country: "KZ", identityVerification: "candidate_account" };
    const source = version({ contentType: "application/json", extractionVersion: "ad-library-public-facts", text: JSON.stringify(facts) });
    source.fragments = [{ ...source.fragments[0]!, locator: "public-facts:text", text: source.text, public: true,
      sourceVersionId: source.sourceVersionId, extractionVersion: source.extractionVersion }];
    const baseline = mapStructuredMaterialFields({ sourceId: "meta-ads" }, source, lang)[0]!.rows;
    const displayedStates = new Set<string>();
    for (const creativeTextStatus of ["not_extracted", "ocr_frame_text", "preview_payload_text", "frame_dom_text", "source_text"]) {
      source.fragments[0]!.text = JSON.stringify({ ...facts, creativeTextStatus, creativeImageStatus: "source_candidates", creativeText: "PRIVATE CREATIVE TEXT", images: ["https://private.example.test/candidate.jpg"] });
      source.text = `${source.fragments[0]!.text}\n\nДословная опубликованная цитата из рекламы.`;
      const groups = mapStructuredMaterialFields({ sourceId: "meta-ads" }, source, lang);
      const rows = groups[0]!.rows;
      assert.equal(rows.length, baseline.length + 2);
      displayedStates.add(rows[baseline.length]!.value);
      assert.doesNotMatch(JSON.stringify(groups), /PRIVATE CREATIVE TEXT|private\.example\.test|source_candidates|ocr_frame_text|preview_payload_text|frame_dom_text|source_text|not_extracted/);
    }
    assert.equal(displayedStates.size, 5);
    source.fragments[0]!.text = JSON.stringify({ ...facts, creativeTextStatus: "__proto__", creativeImageStatus: "PRIVATE UNRECOGNIZED STATUS" });
    source.text = `${source.fragments[0]!.text}\n\nДословная опубликованная цитата из рекламы.`;
    assert.deepEqual(mapStructuredMaterialFields({ sourceId: "meta-ads" }, source, lang)[0]!.rows, baseline);
  });
}

for (const sourceId of ["google-ads", "meta-ads"]) {
  test(`${sourceId} facts use the selected immutable extraction regardless of publication flags`, () => {
    const facts = sourceId === "google-ads"
      ? { creativeId: "CR1234567890123456789", advertiserId: "AR1234567890123456789", country: "KZ" }
      : { creativeId: "1549679196454906", advertiserId: "100088242949424", country: "KZ" };
    const text = JSON.stringify(facts);
    const source = version({ contentType: "application/json", extractionVersion: "native-ad-public-facts",
      text: `${text}\n\nДословная опубликованная цитата из рекламы.`, metadata: { publicTextOnly: true, text: "PRIVATE METADATA" } });
    const fragment = { ...source.fragments[0]!, locator: "public-facts:text", text, public: true,
      sourceVersionId: source.sourceVersionId, extractionVersion: source.extractionVersion };
    source.fragments = [fragment];
    const original = JSON.stringify(source);
    const groups = mapStructuredMaterialFields({ sourceId }, source, "ru");
    const displayed = JSON.stringify(groups);
    assert.ok(groups.flatMap(group => group.rows).some(row => row.value === facts.creativeId));
    assert.doesNotMatch(displayed, /PRIVATE METADATA|Дословная опубликованная цитата/);
    assert.equal(JSON.stringify(source), original);
    source.fragments = [{ ...fragment, public: false }];
    assert.deepEqual(mapStructuredMaterialFields({ sourceId }, source, "ru"), groups);
    source.fragments = [];
    const savedVersionFallback = mapStructuredMaterialFields({ sourceId }, source, "ru");
    for (const invalid of [
      { ...fragment, sourceVersionId: "another-capture" },
      { ...fragment, extractionVersion: "another-extraction" },
      { ...fragment, locator: "public-native-ad-quotation:text:0-10" },
    ]) {
      source.fragments = [invalid];
      assert.deepEqual(mapStructuredMaterialFields({ sourceId }, source, "ru"), savedVersionFallback);
    }
    source.fragments = [];
    assert.deepEqual(mapStructuredMaterialFields({ sourceId }, source, "ru"), savedVersionFallback);
  });
}

test("structured factual evidence suppresses quotes without reinterpreting publication or separately admitted literal origins", () => {
  const material = createDemoData().materials[0]!;
  material.kind = "official_notice"; material.sourceId = "homeportal-detail";
  const source = version({ text: "objectData.no_of_floors: 9" });
  const fragment = { ...source.fragments[0]!, text: source.text, locator: "public-facts:text" };
  assert.equal(isStructuredMaterialFragment(material, source, fragment), true);
  for (const kind of ["news", "telegram"] as const) {
    const publication = { ...material, kind, sourceId: "publication" };
    const json = { ...source, contentType: "application/json", text: '{"name":"Обычный текст публикации"}' };
    assert.equal(isStructuredMaterial(publication, json), false);
    assert.equal(isStructuredMaterialFragment(publication, json, { ...fragment, text: json.text }), true);
  }
  assert.equal(isStructuredMaterialFragment(material, source, { ...fragment, origin: "article_quotation" }), false);
  for (const locator of ["public-native-ad-quotation:text:0-24", "public-native-ad-image-quotation:image:sha:text:0-24"]) {
    assert.equal(isStructuredMaterialFragment({ ...material, kind: "advertisement", sourceId: "meta-ads" },
      { ...source, contentType: "application/json" }, { ...fragment, locator }), false);
  }
});

test("authenticated native publisher evidence stays literal only for its exact saved descriptor", () => {
  const material = { ...createDemoData().materials[0]!, kind: "advertisement" as const, sourceId: "meta-ads" };
  const source = version({ id: "native-version", contentType: "application/json", metadata: { id: "1549679196454906" } });
  const text = "Узнайте условия покупки квартир.";
  const fragment = { ...source.fragments[0]!, id: `${source.id}-native-publisher-body`, sourceVersionId: source.sourceVersionId,
    extractionVersion: source.extractionVersion, locator: `json:meta-ad:1549679196454906/text:offset:0-${text.length}`, text, public: false };
  source.metadata = { ...source.metadata, internalSourceReading: { versionId: source.id, fragments: [fragment] } };
  assert.equal(isStructuredMaterialFragment(material, source, fragment), false);
  for (const invalid of [
    { ...fragment, sourceVersionId: "foreign-capture" },
    { ...fragment, extractionVersion: "foreign-extraction" },
    { ...fragment, locator: `json:meta-ad:2511074262746069/text:offset:0-${text.length}` },
    { ...fragment, text: "Другой текст такой же длины......" },
  ]) assert.equal(isStructuredMaterialFragment(material, source, invalid), true);
  delete source.metadata.internalSourceReading;
  assert.equal(isStructuredMaterialFragment(material, source, fragment), true);
});
