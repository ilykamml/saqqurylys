import assert from "node:assert/strict";
import test from "node:test";
import { matchSourceTarget, sourceTargetFromRecord } from "./entity-match.js";
import type { SourceTarget } from "./types.js";

const sourceUrl = "https://example.com/news/article";
const target: SourceTarget = { projectId: "park-project", companyId: "mercury-company", projectName: 'МЖК "PARK LINE"', projectAliases: ["Парк Лайн"],
  city: "Оскемен", address: "пр. И. Есенберлина56", developerNames: ["Mercury Construction", "Elit Stroy group"], bins: ["220740026935", "190740008285"],
  companies: [{ id: "mercury-company", names: ["Mercury Construction"], bins: ["220740026935"] }, { id: "elit-company", names: ["Elit Stroy group"], bins: ["190740008285"] }] };

test("project city aliases, punctuation and exact source offsets establish the project", () => {
  for (const city of ["Усть-Каменогорске", "Өскемен", "Оскемен", "Oskemen"]) {
    const text = `В ${city} проверили ЖК «Park Line».`;
    const match = matchSourceTarget(text, target, sourceUrl);
    assert.equal(match.status, "matched");
    assert.deepEqual(match.subject, { type: "project", id: "park-project" });
    assert.equal(match.method, "programmatic");
    for (const evidence of match.evidence) {
      const offsets = evidence.locator.match(/text:offset:(\d+)-(\d+)/)!;
      assert.equal(evidence.sourceUrl, sourceUrl);
      assert.equal(evidence.quote, text.slice(Number(offsets[1]), Number(offsets[2])));
    }
  }
});

test("the same generic ЖК name alone stays available for automatic adjudication", () => {
  const match = matchSourceTarget("ЖК PARK LINE объявил о начале продаж.", target, sourceUrl);
  assert.equal(match.status, "ambiguous");
  assert.equal(match.subject, null);
  assert.ok(match.evidence.some((entry) => entry.quote?.includes("PARK LINE")));
});

test("a same-name project in another city does not absorb target city elsewhere", () => {
  for (const text of ["ЖК PARK LINE находится в Алматы.", "В Астане строят ЖК Парк Лайн. В Усть-Каменогорске строится другой комплекс."]) {
    const match = matchSourceTarget(text, target, sourceUrl);
    assert.equal(match.status, "unrelated");
    assert.equal(match.subject, null);
  }
});


test("an unfamiliar explicitly named city cannot borrow the target city from another sentence", () => {
  const match = matchSourceTarget("ЖК PARK LINE находится в Минске. В Усть-Каменогорске строится другой комплекс.", target, sourceUrl);
  assert.equal(match.status, "unrelated");
  assert.equal(match.subject, null);
});
test("competing same-name projects within one article cannot receive one automatic binding", () => {
  const text = "В Усть-Каменогорске проверяют ЖК Park Line.\n\nВ Алматы строится ЖК Park Line другого застройщика.";
  const match = matchSourceTarget(text, target, sourceUrl);
  assert.equal(match.status, "ambiguous");
  assert.equal(match.subject, null);
});

test("same city and generic name with a different declared developer or BIN are not auto-bound", () => {
  for (const text of ['ЖК PARK LINE в Усть-Каменогорске, застройщик: ТОО «Other Construction».',
    'ЖК PARK LINE в Усть-Каменогорске, БИН 001040000001.']) {
    const match = matchSourceTarget(text, target, sourceUrl);
    assert.equal(match.status, "unrelated");
    assert.equal(match.subject, null);
  }
});

test("exact street and house with a city can identify an unnamed official construction object", () => {
  const match = matchSourceTarget("В Усть-Каменогорске выдано разрешение на строительство по адресу: пр. И. Есенберлина, 56.", target, sourceUrl);
  assert.equal(match.status, "matched");
  assert.deepEqual(match.subject, { type: "project", id: "park-project" });
  assert.equal(matchSourceTarget("Разрешение по адресу Есенберлина56.", target, sourceUrl).status, "ambiguous");
});

test("building numbers and letter/slash suffixes are identity boundaries, not prefix matches", () => {
  for (const house of ["560", "56А", "56/1"]) {
    const match = matchSourceTarget(`ЖК PARK LINE в Усть-Каменогорске, пр. Есенберлина ${house}.`, target, sourceUrl);
    assert.equal(match.status, "unrelated");
    assert.equal(match.subject, null);
  }
});

test("exact BIN maps the authorized company to its own internal ID, never to the developer or project", () => {
  const match = matchSourceTarget('Уполномоченная компания ТОО «Elit Stroy group», БИН 190740008285.', target, sourceUrl);
  assert.equal(match.status, "matched");
  assert.deepEqual(match.subject, { type: "company", id: "elit-company" });
  assert.equal(matchSourceTarget("PARK LINEAR, Оскемен", target, sourceUrl).status, "unrelated");
  assert.notEqual(matchSourceTarget("БИН 11907400082855", target, sourceUrl).status, "matched");
});

test("generic company names and multiple company BINs cannot silently select a legal entity", () => {
  assert.equal(matchSourceTarget("Mercury Construction строит новый дом.", target, sourceUrl).status, "ambiguous");
  assert.equal(matchSourceTarget("БИН 190740008285 и БИН 220740026935.", target, sourceUrl).status, "ambiguous");
  const legacy: SourceTarget = { companyId: "mercury-company", bins: ["220740026935", "190740008285"] };
  assert.equal(matchSourceTarget("БИН 190740008285", legacy, sourceUrl).status, "ambiguous");
  assert.deepEqual(matchSourceTarget("БИН 220740026935", { companyId: "mercury-company", bins: ["220740026935"] }, sourceUrl).subject, { type: "company", id: "mercury-company" });
});

test("different real project uses supplied identifiers rather than a PARK LINE special case", () => {
  const other: SourceTarget = { projectId: "tumar-project", projectName: "Tumar Towers", city: "Усть-Каменогорск" };
  assert.deepEqual(matchSourceTarget('В Усть-Каменогорске ЖК «Tumar Towers» получил разрешение.', other, sourceUrl).subject, { type: "project", id: "tumar-project" });
});

test("persisted target validation preserves company maps and detaches mutable arrays", () => {
  const parsed = sourceTargetFromRecord({ externalId: "1", url: sourceUrl, data: { target } });
  assert.deepEqual(parsed, target);
  assert.notEqual(parsed, target);
  assert.notEqual(parsed!.companies, target.companies);
  assert.notEqual(parsed!.companies![0]!.bins, target.companies![0]!.bins);
  assert.equal(sourceTargetFromRecord({ externalId: "1", url: sourceUrl, data: { query: "PARK LINE" } }), undefined);
  for (const invalid of [null, [], {}, { projectName: 5 }, { bins: [220740026935] }, { bins: ["220"] }, { projectAliases: ["PARK LINE", null] },
    { companies: [{ id: "company", names: "Mercury", bins: ["220740026935"] }] }, { companies: [{ id: "company", names: [], bins: ["invalid"] }] }]) {
    assert.equal(sourceTargetFromRecord({ externalId: "1", url: sourceUrl, data: { target: invalid } }), undefined);
  }
});

test("query context alone never becomes article identity evidence", () => {
  const match = matchSourceTarget("В городе прошла выставка цветов.", target, sourceUrl);
  assert.equal(match.status, "unrelated");
  assert.deepEqual(match.evidence, []);
});

test("a confirmed supervisor is not accepted as the project's declared developer", () => {
  const supervisor = { id: "supervisor-company", names: ["Надзор Восток"], bins: ["190640018576"] };
  const scoped = { ...target, companies: [...target.companies!, supervisor] };
  const mistakenRole = matchSourceTarget('ЖК PARK LINE в Усть-Каменогорске, застройщик: ТОО «Надзор Восток», БИН 190640018576.', scoped, sourceUrl);
  assert.deepEqual(mistakenRole.subject, { type: "company", id: supervisor.id });
  const correctRoles = matchSourceTarget('ЖК PARK LINE в Усть-Каменогорске, застройщик: ТОО «Mercury Construction»; технический надзор: ТОО «Надзор Восток».', scoped, sourceUrl);
  assert.deepEqual(correctRoles.subject, { type: "project", id: target.projectId });
  const company = matchSourceTarget('ТОО «Надзор Восток», БИН 190640018576.', { companies: [supervisor] }, sourceUrl);
  assert.deepEqual(company.subject, { type: "company", id: supervisor.id });
  const namedCompany = matchSourceTarget('ТОО «Надзор Восток» сообщает об обсуждении.', scoped, sourceUrl);
  assert.equal(namedCompany.status, "ambiguous");
  assert.equal(namedCompany.subject, null);
});
