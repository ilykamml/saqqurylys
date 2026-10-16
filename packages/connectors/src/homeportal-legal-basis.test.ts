import assert from "node:assert/strict";
import test from "node:test";
import { HomeportalAdapter } from "./adapters/homeportal.js";
import type { FetchResult, NormalizedSourceRecord } from "./types.js";

const sourceUrl = "https://api.homeportal.kz/api/v1/objects-detail/1505";
const adapter = new HomeportalAdapter("homeportal-detail");
function capture(basicData: Record<string, unknown>, extra: Record<string, unknown> = {}): FetchResult {
  return { access: { status: "available", checkedAt: "2026-10-16T09:00:00Z", message: "OK" },
    record: { externalId: "1505", url: "https://homeportal.kz/ru/projects/1505", kind: "project" },
    document: { url: sourceUrl, requestedUrl: sourceUrl, contentType: "application/json", fetchedAt: "2026-10-16T09:00:00Z", status: 200, headers: {},
      body: new TextEncoder().encode(JSON.stringify({ success: true, data: { basicData: { name: 'МЖК "PARK LINE"', address: "г. Усть-Каменогорск, пр. И. Есенберлина, д. 56", ...basicData }, ...extra } })) } };
}

function plannedCard(result: NormalizedSourceRecord) {
  const completion = result.metadata.completionCard;
  assert.ok(completion && typeof completion === "object" && "planned" in completion);
  const planned = completion.planned;
  assert.ok(planned && typeof planned === "object" && "value" in planned && "precision" in planned);
  return planned;
}

test("PARK LINE PDD is an equity permit identifier, not an inferred after-frame subtype", async () => {
  const result = await adapter.normalize(capture({ authority: { name: "Разрешение МИО" }, warranty_number: "KZ25PDD00004205", issue_date: "07.10.2026", name_of_stb: null }, { objectData: { building_type: "Каркасное" } }));
  assert.deepEqual(result.metadata.legalBasis, { documentKind: "equity_fundraising_permit", sourceReportedRoute: "mio_unspecified",
    rawNumber: "KZ25PDD00004205", rawAuthorityLabel: "Разрешение МИО", rawIssueDate: "07.10.2026", bankNameRu: null, bankNameKz: null });
  assert.equal(result.dates.find(date => date.kind === "issued_at")?.value, "2026-10-07");
  assert.ok(!result.text.includes("equity_fundraising_permit"));
});

test("AINALAIYN and Asyl Tau VWE remain construction notifications despite route labels", async () => {
  for (const [number, authority, bank] of [
    ["KZ40VWE00002526", "Разрешение МИО", null],
    ["KZ62VWE00002712", "Участие БВУ", { name_ru: 'АО "Bereke Bank"', name_kz: "«Береке Банк» АҚ" }],
  ] as const) {
    const result = await adapter.normalize(capture({ warranty_number: number, authority: { name: authority }, name_of_stb: bank }));
    const legalBasis = result.metadata.legalBasis as Record<string, unknown>;
    assert.equal(legalBasis.documentKind, "construction_notification");
    assert.equal(legalBasis.sourceReportedRoute, authority === "Разрешение МИО" ? "mio_unspecified" : "bank_participation");
    assert.ok(result.provenance.some(item => item.locator === "json:$.data.basicData.warranty_number" && item.quote === number));
  }
});

test("non-PDD bank route preserves unknown document kind and exact institutional names without contacts", async () => {
  const bank = { name_ru: 'АО "Евразийский банк"', name_kz: "«Еуразиялық банк» АҚ", phone: "private-bank-phone", email: "private-bank-email" };
  const result = await adapter.normalize(capture({ warranty_number: "597/МҚЗТ-К-83у", authority: { name: "Участие БВУ" }, issue_date: "08.05.2026", name_of_stb: bank }, {
    companyData: { authorizedData: { name: "ТОО CRONUS STROY", bin: "210540016344", email: "private-contact", phone: "private-phone" } },
    images: [{ image_link: "https://api.homeportal.kz/storage/object-images/private.jpg" }],
  }));
  assert.deepEqual(result.metadata.legalBasis, { documentKind: "unknown", sourceReportedRoute: "bank_participation", rawNumber: "597/МҚЗТ-К-83у",
    rawAuthorityLabel: "Участие БВУ", rawIssueDate: "08.05.2026", bankNameRu: bank.name_ru, bankNameKz: bank.name_kz });
  for (const language of ["name_ru", "name_kz"] as const) {
    assert.ok(result.text.includes(`basicData.name_of_stb.${language}: ${bank[language]}`));
    assert.ok(result.provenance.some(item => item.locator === `json:$.data.basicData.name_of_stb.${language}` && item.quote === bank[language] && item.sourceUrl === sourceUrl));
  }
  assert.doesNotMatch(result.text, /private-contact|private-phone|private-bank|private\.jpg/u);
  assert.equal(result.metadata.publicFactsPermitted, true);
  assert.equal(result.metadata.rawPublicDisplay, false);
});

test("bank-name changes affect semantic identity, contact-only changes do not", async () => {
  const fields = { authority: { name: "Участие БВУ" }, warranty_number: "597/МҚЗТ-К-83у", name_of_stb: { name_ru: "Банк А", name_kz: "А банкі", phone: "one" } };
  const original = await adapter.normalize(capture(fields));
  const contactOnly = await adapter.normalize(capture({ ...fields, name_of_stb: { ...fields.name_of_stb, phone: "two" } }));
  const changedBank = await adapter.normalize(capture({ ...fields, name_of_stb: { ...fields.name_of_stb, name_ru: "Банк Б" } }));
  assert.equal(original.significantHash, contactOnly.significantHash);
  assert.notEqual(original.rawHash, contactOnly.rawHash);
  assert.notEqual(original.significantHash, changedBank.significantHash);
});

test("an unfamiliar number or label remains unknown instead of gaining a legal route", async () => {
  const result = await adapter.normalize(capture({ warranty_number: "KZ25OTHER00004205", authority: { name: "Без гарантии" }, name_of_stb: null }));
  const basis = result.metadata.legalBasis as Record<string, unknown>;
  assert.equal(basis.documentKind, "unknown");
  assert.equal(basis.sourceReportedRoute, "unknown");
});

test("AINALAIYN explicit blank actual date differs from unavailable and valid dates without assigning dates to its spot", async () => {
  const fields = { commissioning_date: "31.12.2025", act_date: "" };
  const extra = { apartmentData: [{ spot_number: "Пятно 1" }] };
  const absent = await adapter.normalize(capture(fields, extra));
  const completion = absent.metadata.completionCard as { scope: string; partNames: string[]; planned: Record<string, unknown>; actualCompletion: Record<string, unknown> };
  assert.equal(completion.scope, "object_card");
  assert.deepEqual(completion.partNames, ["Пятно 1"]);
  assert.equal(completion.planned.value, "2025-12-31");
  assert.equal(completion.planned.precision, "day");
  assert.deepEqual(completion.actualCompletion, { state: "absent", raw: "", value: null, precision: null,
    provenance: { sourceUrl, locator: "json:$.data.basicData.act_date", quote: "" } });
  assert.doesNotMatch(absent.text, /actualCompletion|дата ввода отсутствует/u);
  assert.equal(absent.dates.some(date => date.kind === "commissioning_act_date"), false);
  for (const [raw, state, value] of [[null, "absent", null], ["31.02.2026", "unavailable", null], ["not a date", "unavailable", null], ["15.09.2026", "present", "2026-09-15"]] as const) {
    const result = await adapter.normalize(capture({ ...fields, act_date: raw }, extra));
    const actual = (result.metadata.completionCard as typeof completion).actualCompletion;
    assert.equal(actual.state, state);
    assert.equal(actual.value, value);
    assert.notEqual(absent.significantHash, result.significantHash);
  }
  const missing = await adapter.normalize(capture({ commissioning_date: fields.commissioning_date }, extra));
  assert.equal((missing.metadata.completionCard as typeof completion).actualCompletion.state, "unavailable");
});

test("an official whole-card act establishes commissioned stage with the exact act number and day provenance", async () => {
  const result = await adapter.normalize(capture({ act_number: "  Акт № 37/К — 2022  ", act_date: " 12.04.2022 ", construction_progress: "0" },
    { objectData: { no_of_houses: "1" }, apartmentData: [{ spot_number: "Единственный дом" }] }));
  assert.equal(result.project?.stage, "commissioned");
  assert.equal(result.parserVersion, "homeportal-json-4");
  assert.ok(result.provenance.some(item => item.sourceUrl === sourceUrl && item.locator === "json:$.data.basicData.act_number" && item.quote === "  Акт № 37/К — 2022  "));
  const actDate = result.dates.find(date => date.kind === "commissioning_act_date");
  assert.ok(actDate);
  assert.equal(actDate.value, "2022-04-12");
  assert.equal(actDate.precision, "day");
  assert.equal(actDate.provenance.quote, " 12.04.2022 ");
  assert.equal(result.metadata.constructionProgressInterpretation, "not_established");
});

test("act validity uses the captured Almaty calendar day, not the UTC day or the running clock", async () => {
  const fetched = capture({ act_number: "Акт 38", act_date: "17.10.2026" }, { objectData: { no_of_houses: 1 } });
  fetched.document!.fetchedAt = "2026-10-16T20:30:00.000Z";
  const today = await adapter.normalize(fetched);
  assert.equal(today.project?.stage, "commissioned");
  const futureCapture = capture({ act_number: "Акт 38", act_date: "18.10.2026" }, { objectData: { no_of_houses: 1 } });
  futureCapture.document!.fetchedAt = fetched.document!.fetchedAt;
  assert.equal((await adapter.normalize(futureCapture)).project?.stage, "unknown");
  const earlierCapture = capture({ act_number: "Акт 38", act_date: "17.10.2026" }, { objectData: { no_of_houses: 1 } });
  earlierCapture.document!.fetchedAt = "2026-10-16T18:30:00.000Z";
  const earlier = await adapter.normalize(earlierCapture);
  assert.equal(earlier.project?.stage, "unknown");
  assert.notEqual(earlier.significantHash, today.significantHash, "A changed source-backed stage must invalidate the semantic capture");
});

test("missing, invalid, imprecise or future act fields never infer either commissioned or construction stage", async t => {
  for (const [name, fields] of [
    ["no act fields, expired plan", { commissioning_date: "31.12.2020", construction_progress: "0" }],
    ["blank act number", { act_number: "  ", act_date: "12.04.2022" }],
    ["missing act number", { act_date: "12.04.2022" }],
    ["missing act date", { act_number: "Акт 39" }],
    ["blank act date", { act_number: "Акт 39", act_date: "" }],
    ["impossible calendar day", { act_number: "Акт 39", act_date: "31.02.2022" }],
    ["month-only act date", { act_number: "Акт 39", act_date: "2022-04" }],
    ["year-only act date", { act_number: "Акт 39", act_date: "2022" }],
    ["timestamp rather than exact source day", { act_number: "Акт 39", act_date: "2022-04-12T00:00:00Z" }],
    ["future exact day", { act_number: "Акт 39", act_date: "17.10.2026" }],
  ] as const) await t.test(name, async () => {
    const result = await adapter.normalize(capture(fields, { objectData: { no_of_houses: 1 } }));
    assert.equal(result.project?.stage, "unknown");
  });
  const invalidCapture = capture({ act_number: "Акт 39", act_date: "12.04.2022" });
  invalidCapture.document!.fetchedAt = "not a capture timestamp";
  assert.equal((await adapter.normalize(invalidCapture)).project?.stage, "unknown");
});

test("an object-card act cannot promote multiple houses or a partial part to whole-project completion", async t => {
  for (const [name, extra] of [
    ["two named parts", { apartmentData: [{ spot_number: "Корпус 1" }, { spot_number: "Корпус 2" }] }],
    ["two houses despite one named part", { objectData: { no_of_houses: "2" }, apartmentData: [{ spot_number: "Корпус 1" }] }],
    ["unnamed second part", { apartmentData: [{ spot_number: "Корпус 1" }, { no_of_apartments: 40 }] }],
    ["malformed part scope", { apartmentData: { spot_number: "Корпус 1" } }],
    ["unknown house count", { objectData: { no_of_houses: "не установлено" } }],
  ] as const) await t.test(name, async () => {
    const result = await adapter.normalize(capture({ act_number: "Акт первой очереди 40", act_date: "12.04.2022" }, extra));
    assert.equal(result.project?.stage, "unknown");
    assert.ok(result.provenance.some(item => item.locator === "json:$.data.basicData.act_number" && item.quote === "Акт первой очереди 40"));
  });
});

test("flagged listings and non-detail captures cannot gain commissioned stage from act-shaped fields", async () => {
  const fields = { id: 1505, name: "Архивный дом", act_number: "Акт 41", act_date: "12.04.2022" };
  const flagged = new HomeportalAdapter("homeportal-flagged");
  const fetched = capture(fields);
  fetched.payload = fields;
  assert.equal((await flagged.normalize(fetched)).project?.stage, "unknown");
  const otherEndpoint = capture(fields);
  otherEndpoint.document!.url = "https://api.homeportal.kz/api/v1/getobjects";
  assert.equal((await adapter.normalize(otherEndpoint)).project?.stage, "unknown");
});

test("a mixed multi-phase commissioning field remains exact source facts without a whole-card deadline", async () => {
  const raw = "1 очередь — IV квартал 2025; 2 очередь — IV квартал 2027";
  const result = await adapter.normalize(capture({ commissioning_date: raw, act_date: "" },
    { apartmentData: [{ spot_number: "Очередь 1" }, { spot_number: "Очередь 2" }] }));
  const planned = plannedCard(result);
  assert.deepEqual(planned, { raw, value: null, precision: null,
    provenance: { sourceUrl, locator: "json:$.data.basicData.commissioning_date", quote: raw } });
  assert.equal(result.dates.some(date => date.kind === "planned_completion"), false);
  assert.ok(result.text.includes(raw));
  assert.ok(result.provenance.some(item => item.sourceUrl === sourceUrl && item.locator === "json:$.data.basicData.commissioning_date" && item.quote === raw));
  assert.equal(result.project?.stage, "unknown");
});

test("one complete native quarter, year or exact day remains a usable card deadline", async t => {
  for (const [raw, value, precision] of [
    ["IV квартал 2025", "2025-Q4", "quarter"],
    ["I тоқсан 2027", "2027-Q1", "quarter"],
    ["2025", "2025", "year"],
    ["31.12.2025", "2025-12-31", "day"],
  ] as const) await t.test(raw, async () => {
    const result = await adapter.normalize(capture({ commissioning_date: raw }));
    const planned = plannedCard(result);
    assert.equal(planned.value, value);
    assert.equal(planned.precision, precision);
    assert.equal(result.dates.find(date => date.kind === "planned_completion")?.value, value);
    assert.equal(result.project?.stage, "unknown");
  });
  for (const raw of ["Сроки очередей: IV квартал 2025", "IV квартал 2025 или IV квартал 2027", "IV квартал 0000"]) {
    const result = await adapter.normalize(capture({ commissioning_date: raw }));
    assert.equal(plannedCard(result).value, null);
    assert.equal(result.dates.some(date => date.kind === "planned_completion"), false);
  }
});
