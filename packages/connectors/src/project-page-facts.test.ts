import test from "node:test";
import assert from "node:assert/strict";
import { extractNamedProjectParticipants, extractProjectPageFacts, extractProjectPageParticipants } from "./adapters/project-page-facts.js";
import type { SourceIdentityMatch, SourceTarget } from "./types.js";

const sourceUrl = "https://example.test/projects/riverside";
const target: SourceTarget = { projectId: "project-riverside", projectName: "ЖК «Riverside»", city: "Оскемен" };
const identity: SourceIdentityMatch = { status: "matched", subject: { type: "project", id: "project-riverside" }, method: "programmatic", evidence: [], reasons: [] };
const developer = "ТОО «North Construction»";
const roleParagraph = `ЖК Riverside в Оскемене. Застройщик ${developer}, БИН 080840001164.`;

function page(body: string, options: { title?: string; meta?: string } = {}): string {
  return `<title>${options.title ?? "Riverside | Оскемен"}</title>${options.meta ?? ""}<main id="project"><h1>Riverside</h1>${body}</main>`;
}

function input(html: string) { return { html, sourceUrl, target, identity }; }

test("dedicated address values and provenance stop before contacts in a location paragraph", () => {
  const astanaTarget: SourceTarget = { ...target, city: "Astana" };
  for (const text of [
    "Astana, ул. Сауран,17; person@example.test,+7 7771234567",
    "Astana, ул. Сауран, 17, person@example.test, +7 777 123 45 67",
    "Адрес проекта: Astana, ул. Сауран, 17; person@example.test",
  ]) {
    const html = page(`<h2>Локация</h2><p id="location">${text}</p>`);
    const addresses = extractProjectPageFacts({ ...input(html), target: astanaTarget }).filter(fact => fact.kind === "address");
    assert.equal(addresses.length, 1, text);
    const address = addresses[0]!;
    const expected = text.includes(",17") ? "Astana, ул. Сауран,17" : "Astana, ул. Сауран, 17";
    assert.equal(address.value, expected);
    assert.equal(address.provenance.quote, expected);
    const start = text.indexOf("Astana");
    assert.match(address.provenance.locator, new RegExp(`^html:id:location:element:\\d+:text:offset:${start}-${start + expected.length}$`));
    assert.doesNotMatch(JSON.stringify(address), /person@|777|example\.test,\+7/u);
  }
});

test("dedicated address extraction preserves a real-shaped plain Riverside street and house", () => {
  const text = "Усть-Каменогорск, ул. Пермитина, 11/3";
  const facts = extractProjectPageFacts(input(page(`<h2>Расположение</h2><p id="location">${text}</p>`)));
  const address = facts.find(fact => fact.kind === "address");
  assert.equal(address?.value, text);
  assert.equal(address?.provenance.quote, text);
  assert.match(address!.provenance.locator, new RegExp(`^html:id:location:element:\\d+:text:offset:0-${text.length}$`));
});

test("inseparable contact text cannot stand in for a street and house", () => {
  for (const text of ["Astana, ул. Сауран person@example.test,+7 7771234567", "Astana, ул. Сауран, person@example.test, 17", "ул. Сауран +7 7771234567"]) {
    assert.deepEqual(extractProjectPageFacts(input(page(`<h2>Локация</h2><p>${text}</p>`))).filter(fact => fact.kind === "address"), [], text);
  }
});

test("a role after the city sentence is recovered from the complete owning paragraph without adjacent contacts", () => {
  const html = page(`<section><p id="owner"><span>ЖК Riverside в Оскемене.</span> Застройщик ${developer}, БИН 080840001164.</p><p>person@example.test, +7 7771234567</p></section>`);
  const participants = extractProjectPageParticipants(input(html));
  assert.equal(participants.length, 1);
  assert.equal(participants[0]!.name, developer);
  assert.equal(participants[0]!.bin, "080840001164");
  assert.equal(participants[0]!.role, "developer");
  assert.deepEqual(participants[0]!.provenance, {
    sourceUrl,
    locator: `html:id:owner:element:3:text:offset:0-${roleParagraph.length}`,
    quote: roleParagraph,
  });
  assert.doesNotMatch(JSON.stringify(participants), /person@|7771234567/u);
});

test("an explicit role before the project city keeps the real paragraph citation", () => {
  const text = `Застройщик ${developer}, БИН 080840001164. ЖК Riverside в Оскемене.`;
  const participants = extractProjectPageParticipants(input(page(`<p id="owner">${text}</p>`)));
  assert.equal(participants.length, 1);
  assert.equal(participants[0]!.role, "developer");
  assert.equal(participants[0]!.provenance.quote, text);
  assert.match(participants[0]!.provenance.locator, new RegExp(`^html:id:owner:element:\\d+:text:offset:0-${text.length}$`));
});

test("explicit name-only construction roles retain bin:null and duplicate blocks do not duplicate candidates", () => {
  for (const [label, role] of [["Застройщик", "developer"], ["Генподрядчик", "general_contractor"], ["Заказчик", "customer"], ["Уполномоченная компания", "authorized_company"]]) {
    const text = `ЖК Riverside в Оскемене. ${label} ${developer}.`;
    const participants = extractProjectPageParticipants(input(page(`<p>${text}</p><p>${text}</p>`)));
    assert.equal(participants.length, 1, label);
    assert.equal(participants[0]!.name, developer);
    assert.equal(participants[0]!.bin, null);
    assert.equal(participants[0]!.role, role);
    assert.equal(participants[0]!.provenance.quote, text);
  }
});

test("each company needs its own explicit construction role in a project-owning paragraph", () => {
  const text = `ЖК Riverside в Оскемене. Застройщик ${developer}. Генподрядчик ТОО «Steppe Foundations». Партнер ТОО «Other Company».`;
  const participants = extractProjectPageParticipants(input(page(`<p>${text}</p>`)));
  assert.deepEqual(participants.map(({ name, role, bin }) => ({ name, role, bin })), [
    { name: developer, role: "developer", bin: null },
    { name: "ТОО «Steppe Foundations»", role: "general_contractor", bin: null },
  ]);
  assert.ok(participants.every(participant => participant.provenance.quote === text));
});

test("participants never inherit project identity from another DOM block or main", () => {
  for (const body of [
    `<p>Riverside в Оскемене.</p><p>Застройщик ${developer}, БИН 080840001164.</p>`,
    `<div><p>Riverside в Оскемене.</p><div>Застройщик ${developer}.</div></div>`,
    `Riverside в Оскемене. Застройщик ${developer}.`,
    `<p>Riverside. Застройщик ${developer}.</p><p>Оскемен</p>`,
    `<p>Riverside в Оскемене. Партнер ${developer}.</p>`,
  ]) assert.deepEqual(extractProjectPageParticipants(input(page(body))), [], body);
});

test("footer, foreign project, phase and contact roles are not dedicated project participants", () => {
  for (const body of [
    `<p>Riverside в Оскемене.</p><footer><p>${roleParagraph}</p></footer>`,
    `<div role="contentinfo"><p>${roleParagraph}</p></div>`,
    `<p>ЖК «Foreign Park» в Оскемене. Застройщик ${developer}.</p>`,
    `<p>Riverside в Алматы. Застройщик ${developer}.</p>`,
    `<p>Riverside в Оскемене и ЖК «Foreign Park». Застройщик ${developer}.</p>`,
    `<p>Riverside в Оскемене, вторая очередь. Застройщик ${developer}.</p>`,
    `<p>Контакты Riverside в Оскемене. Застройщик ${developer}.</p>`,
    `<h2>Контакты</h2><p>${roleParagraph}</p>`,
    `<p>${roleParagraph} person@example.test, +7 7771234567</p>`,
    `<p>Портфолио: ${roleParagraph}</p>`,
  ]) assert.deepEqual(extractProjectPageParticipants(input(page(body))), [], body);
});

test("dedicated participants use the same identity and article/portfolio gate as dedicated facts", () => {
  const body = `<p>${roleParagraph}</p>`;
  for (const candidate of [
    { ...input(page(body)), identity: undefined },
    { ...input(page(body)), identity: { ...identity, subject: { type: "company" as const, id: "company-north" } } },
    { ...input(page(body)), identity: { ...identity, subject: { type: "project" as const, id: "another-project" } } },
    input(page(body, { title: "Riverside — новости" })),
    input(page(body, { title: "Riverside — portfolio" })),
    input(page(body, { meta: '<meta property="og:type" content="article">' })),
    input(page(`<article>${body}</article>`)),
    { ...input(page(body)), sourceUrl: "https://example.test/news/riverside" },
    { ...input(page(body)), sourceUrl: "https://example.test/portfolio/riverside" },
  ]) {
    assert.deepEqual(extractProjectPageParticipants(candidate), []);
    assert.deepEqual(extractProjectPageFacts(candidate), []);
  }
});

test("named source assertions keep a legal name without BIN and never promote an unknown role", () => {
  for (const name of ['ТОО «Northern Habitat»', "ТОО Northern Habitat"]) {
    const html = `<title>Официальное сообщение</title><main><p>Оскемен</p><p>${name} по ЖК «Riverside»;</p></main>`;
    const participants = extractNamedProjectParticipants(input(html));
    assert.equal(participants.length, 1);
    assert.equal(participants[0]!.name, name);
    assert.equal(participants[0]!.bin, null);
    assert.equal(participants[0]!.role, "mentioned");
    assert.equal(participants[0]!.provenance.quote, name);
    assert.match(participants[0]!.provenance.locator, /^html:element:\d+:row:0:text:offset:0-\d+$/u);
  }
});

test("a matched source's paragraph and br list rows never borrow neighboring companies or source roles", () => {
  const html = `<title>Сообщение</title><main><p>Оскемен</p>
    <p>Застройщик ТОО «Neighbor Builder» по ЖК «Foreign Park»;<br>ТОО Cronus Stroy по ЖК «Riverside»;</p>
    <p>ТОО «Separate Builder» по ЖК «Other Park»;</p>
    <p>Riverside и ЖК «Foreign Park»: Застройщик ТОО «Ambiguous Builder».</p></main>`;
  const participants = extractNamedProjectParticipants(input(html));
  assert.deepEqual(participants.map(({ name, bin, role }) => ({ name, bin, role })), [{ name: "ТОО Cronus Stroy", bin: null, role: "mentioned" }]);
  assert.equal(participants[0]!.provenance.quote, "ТОО Cronus Stroy");
  assert.match(participants[0]!.provenance.locator, /:row:1:text:offset:0-16$/u);
  assert.doesNotMatch(JSON.stringify(participants), /Neighbor|Separate|Ambiguous|Foreign/u);
});

test("named role evidence is a minimal exact assertion, not a copied private paragraph", () => {
  const html = page(`<p>Riverside в Оскемене. Оригинальное авторское описание благоустройства. Застройщик ${developer}.</p>`);
  const participants = extractNamedProjectParticipants(input(html));
  assert.equal(participants[0]!.role, "developer");
  assert.equal(participants[0]!.provenance.quote, `Застройщик ${developer}`);
  assert.doesNotMatch(JSON.stringify(participants), /авторское|благоустройства/u);
});

test("named assertions exclude footer privacy operators, contacts, adjacent identity blocks and unmatched sources", () => {
  for (const body of [
    `<p>Riverside в Оскемене.</p><p>ТОО «No Project Scope»</p>`,
    `<footer><p>Riverside в Оскемене. Застройщик ${developer}.</p></footer>`,
    `<p>Оператор персональных данных Riverside в Оскемене: ${developer}.</p>`,
    `<h2>Контакты</h2><p>Riverside в Оскемене. Застройщик ${developer}.</p>`,
    `<p>Riverside в Алматы. Застройщик ${developer}.</p>`,
    `<p>Riverside в Оскемене. Застройщик ${developer}. person@example.test</p>`,
  ]) assert.deepEqual(extractNamedProjectParticipants(input(page(body))), [], body);
  assert.deepEqual(extractNamedProjectParticipants({ ...input(page(`<p>${roleParagraph}</p>`)), identity: { ...identity, status: "ambiguous", subject: null } }), []);
});

test("a namesake hotel's company cannot become a residential participant on a mixed matched page", () => {
  const html = page(`<p>Эко-отель «Riverside» в селе Кедровое. Застройщик ТОО «Hotel Builder», БИН 240140009999.</p>
    <p>${roleParagraph}</p>`);
  for (const participants of [extractProjectPageParticipants(input(html)), extractNamedProjectParticipants(input(html))]) {
    assert.ok(participants.some(participant => participant.name === developer));
    assert.equal(participants.some(participant => participant.name?.includes("Hotel Builder") || participant.bin === "240140009999"), false);
  }
});
