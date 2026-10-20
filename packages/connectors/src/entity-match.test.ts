import assert from "node:assert/strict";
import test from "node:test";
import { matchSourceTarget, rankMaterialSemantics, sourceTargetFromRecord } from "./entity-match.js";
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

test("own Oskemen grammatical forms establish locality without inventing a street or borrowing another city", () => {
  for (const text of ["PARK LINE - Өскемендегі көптен күткен жобалардың бірі.",
    "PARK LINE - один из самых ожидаемых проектов Өскемена."]) {
    const matched = matchSourceTarget(text, target, sourceUrl, "publication");
    assert.deepEqual(matched.subject, { type: "project", id: target.projectId! });
    assert.ok(matched.evidence.every(evidence => evidence.quote && text.includes(evidence.quote)));
    const otherCity = matchSourceTarget(text, { ...target, city: "Алматы" }, sourceUrl, "publication");
    assert.equal(otherCity.subject, null, "A recognized Oskemen form cannot establish an Almaty namesake");
    assert.equal(otherCity.status, "unrelated");
  }
  assert.notEqual(matchSourceTarget("ЖК PARK LINE в Өскемендегіжаңа.", target, sourceUrl, "publication").status, "matched",
    "A city alias is a complete token, not an arbitrary prefix");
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

test("publication identity distinguishes the named residential object from publisher geography and namesakes", () => {
  const publicationTarget: SourceTarget = { projectId: "cedar", projectName: "CEDAR CREST", city: "Оскемен" };
  const tourism = "Усть-Каменогорск — городские новости.\n\nИз нового аэропорта планируются рейсы в Усть-Каменогорск.\n\nСтроительство ресторана на территории эко-отеля «Cedar Crest» в селе Кедровое.";
  const unrelated = matchSourceTarget(tourism, publicationTarget, sourceUrl, "publication");
  assert.equal(unrelated.status, "unrelated");
  assert.equal(unrelated.subject, null);
  assert.ok(unrelated.evidence.some(entry => entry.quote?.includes("эко-отеля")));
  for (const body of [
    "Усть-Каменогорск — городские новости.\n\nЖК CEDAR CREST объявил о начале продаж.",
    "В Усть-Каменогорске прошёл брифинг.\n\nCEDAR CREST объявил о начале строительства.",
  ]) {
    const candidate = matchSourceTarget(body, publicationTarget, sourceUrl, "publication");
    assert.equal(candidate.status, "ambiguous");
    assert.equal(candidate.subject, null);
    assert.ok(candidate.evidence.some(entry => entry.quote?.includes("CEDAR CREST")));
  }
  const relevant = matchSourceTarget(`${tourism}\n\nВ Усть-Каменогорске проверили ЖК «CEDAR CREST».\n\nВ Алматы строят ЖК «Другой».`, publicationTarget, sourceUrl, "publication");
  assert.equal(relevant.status, "matched", "A namesake hotel does not reject an independent actual residential mention");
  assert.deepEqual(relevant.subject, { type: "project", id: "cedar" });
  assert.ok(relevant.evidence.every(entry => !entry.quote?.includes("эко-отеля")), "Matched project evidence excludes the distinct hotel's scope");
});

test("publication context preserves exact-address project and exact-BIN company scopes", () => {
  const address = matchSourceTarget("В Усть-Каменогорске выдано разрешение по адресу пр. И. Есенберлина, 56.", target, sourceUrl, "publication");
  assert.deepEqual(address.subject, { type: "project", id: target.projectId });
  const company = matchSourceTarget("В Усть-Каменогорске ТОО «PARK LINE» обсуждает гостиницу. ТОО «Elit Stroy group», БИН 190740008285.", target, sourceUrl, "publication");
  assert.deepEqual(company.subject, { type: "company", id: "elit-company" });
});

test("an ordinary project name with its own local city needs no repeated residential label", () => {
  for (const body of ["PARK LINE в Оскемене.", "PARK LINE in Oskemen. Permit issued.", "В Усть-Каменогорске PARK LINE объявил о начале строительства."]) {
    const match = matchSourceTarget(body, target, sourceUrl, "publication");
    assert.equal(match.status, "matched");
    assert.deepEqual(match.subject, { type: "project", id: target.projectId });
  }
});

test("an explicit housing heading scopes only its consecutive housing-company rows", () => {
  const row = 'ТОО «Mercury Construction» по ЖК «PARK LINE»;';
  const heading = "Долевое строительство в Оскемене";
  const body = `${heading}\n\n-ТОО «Neighbor» по ЖК «Другой»;\n\n– ${row}`;
  const match = matchSourceTarget(body, target, sourceUrl, "publication");
  assert.equal(match.status, "matched");
  assert.ok(match.evidence.some(item => item.quote === heading));
  assert.ok(match.evidence.some(item => item.quote?.includes(row.slice(0, -1))));
  assert.ok(match.evidence.every(item => !item.quote?.includes("Neighbor")));
  for (const interrupted of [
    `Оскемен\n\n${row}`,
    `${heading}\n\nДругие города\n\n${row}`,
    `${heading}\n\nАлматы\n\n${row}`,
    `${heading}\n\nТОО «Mercury Construction» по ЖК «PARK LINE» в селе Кедровое;`,
  ]) {
    assert.notEqual(matchSourceTarget(interrupted, target, sourceUrl, "publication").status, "matched");
  }
  assert.equal(matchSourceTarget(`Жилищное строительство в Алматы\n\n${row}`, target, sourceUrl, "publication").status, "unrelated");
});

test("independent complete address rows bind only the matching native ad address, not all advertised homes", () => {
  const nativeTarget: SourceTarget = { projectId: "renesans", projectName: 'МЖК "Renesans"', city: "Оскемен",
    address: "г. Усть-Каменогорск, пр. а И. Есенберлина, д. 20/1" };
  // Literal address paragraph from native Meta ad 4730320957132829; not a model verdict or stage proof.
  const own = "📍 Усть-Каменогорск, пр. Есенберлина, 20/1";
  const other = "📍 Усть-Каменогорск, пр. Есенберлина, 58";
  for (const rows of [`${own}\n${other}`, `${other}\n${own}`]) {
    const match = matchSourceTarget(`Доступны квартиры в готовом доме.\n\n${rows}\n\nНапишите нам.`, nativeTarget, sourceUrl, "publication");
    assert.equal(match.status, "matched");
    assert.deepEqual(match.subject, { type: "project", id: nativeTarget.projectId });
    assert.deepEqual(match.evidence.map(item => item.quote), [own]);
    for (const proof of match.evidence) {
      const [, start, end] = /^text:offset:(\d+)-(\d+)$/.exec(proof.locator)!;
      assert.equal(`Доступны квартиры в готовом доме.\n\n${rows}\n\nНапишите нам.`.slice(Number(start), Number(end)), proof.quote);
    }
  }
  assert.equal(matchSourceTarget(other, nativeTarget, sourceUrl, "publication").status, "unrelated");
});

test("line breaks never turn conflicting prose, a named other project or a different developer into an address list", () => {
  const nativeTarget: SourceTarget = { projectId: "renesans", projectName: 'МЖК "Renesans"', city: "Оскемен",
    address: "Есенберлина, 20/1", developerNames: ["Mercury Construction"] };
  const own = "Усть-Каменогорск, пр. Есенберлина, 20/1";
  const other = "Усть-Каменогорск, пр. Есенберлина, 58";
  for (const text of [
    `${own}, прежний адрес этого дома: ${other}`,
    `${own}\nУточнение адреса этого дома: ${other}`,
    `ЖК «Другой»:\n${own}\n${other}`,
    `Застройщик: ТОО «Other Builder»\n${own}\n${other}`,
    `${own}\nпр. Есенберлина, 58`,
    `${own}\nАлматы, пр. Есенберлина, 58`,
    `${own}\n${other}, строится вторая очередь`,
  ]) assert.notEqual(matchSourceTarget(text, nativeTarget, sourceUrl, "publication").status, "matched", text);
  assert.equal(matchSourceTarget(`${own}\n${other}`, nativeTarget, sourceUrl, "record").status, "unrelated",
    "Native record matching is unchanged; only independently complete publication rows may be separated");
});
test("semantic queue hint recognizes normalized project, developer, and exact address mentions without binding", () => {
  assert.equal(rankMaterialSemantics({ text: 'Новости о «park-line» без метки ЖК.' }, target), "high");
  assert.equal(rankMaterialSemantics({ text: "PARK LINE" }, { ...target, projectName: "Different", projectAliases: ["Park Line"] }), "high");
  assert.equal(rankMaterialSemantics({ title: 'Mercury Construction: новые дома' }, target), "high");
  assert.equal(rankMaterialSemantics({ text: 'Проспект Есенберлина, 56' }, target), "high");
  assert.equal(rankMaterialSemantics({ text: 'Проспект Есенберлина, 58' }, target), "normal");
  assert.equal(rankMaterialSemantics({ text: 'PARK LINEWAY и Mercury' }, target), "normal");
  assert.equal(rankMaterialSemantics({ text: 'Mio сообщает о старте продаж' }, { developerNames: ["Mio"] }), "high");
  assert.equal(rankMaterialSemantics({ text: 'Q предлагает квартиры' }, { developerNames: ["Q"] }), "normal");
});

test("an address hint requires the target street phrase and house without needing a repeated city", () => {
  const streetTarget: SourceTarget = { projectName: "Other", city: "Оскемен", address: "г. Оскемен, ул. Аль-Фараби, д. 56" };
  assert.equal(rankMaterialSemantics({ text: "На улице Аль-Фараби, дом 56 началась реконструкция." }, streetTarget), "high");
  assert.equal(rankMaterialSemantics({ text: "На улице Фараби, дом 56 началась реконструкция." }, streetTarget), "normal");
});
