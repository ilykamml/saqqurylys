import test from "node:test";
import assert from "node:assert/strict";
import { extractBuildingFacts, extractStructuredFacts, parseSourceDate } from "./facts.js";

const sourceUrl = "https://example.com/project";

test("abbreviated and full source quarters keep quarter precision and local source offsets", () => {
  for (const [quote, value] of [
    ["4 кв. 2026 года", "2026-Q4"],
    ["III кв.2026", "2026-Q3"],
    ["2 кв 2026", "2026-Q2"],
    ["IV квартал 2026", "2026-Q4"],
    ["1 тоқсан 2026", "2026-Q1"],
  ]) {
    assert.deepEqual(parseSourceDate(quote!), { value, precision: "quarter", timeZone: null });
    const text = `Срок сдачи ${quote}.`;
    const dates = extractStructuredFacts({ text, sourceUrl }).dates;
    assert.equal(dates.length, 1, quote);
    const date = dates[0]!;
    assert.equal(date.kind, "planned_completion");
    assert.equal(date.value, value);
    assert.equal(date.precision, "quarter");
    const token = quote!.replace(/ года$/, "");
    const start = text.indexOf(token);
    assert.deepEqual(date.provenance, { sourceUrl, page: 1, locator: `page:1:text:${start}-${start + token.length}`, quote: token });
  }
});

test("square metres, missing years and invalid quarters never become completion dates", () => {
  for (const token of ["56 кв. м", "4 кв. м 2026", "4 квадратных метра", "4 кв.", "0 кв.2026", "5 кв.2026", "14 кв 2026", "V кв.2026", "VIV кв.2026", "IIII кв.2026", "4 кв.20260"]) {
    assert.equal(parseSourceDate(token), null, token);
    assert.deepEqual(extractStructuredFacts({ text: `Срок сдачи ${token}`, sourceUrl }).dates, [], token);
  }
  for (const [token, value, precision] of [
    ["2026-10-15", "2026-10-15", "day"],
    ["октябрь 2026", "2026-10", "month"],
    ["2026", "2026", "year"],
    ["2026-10-15T10:00:00Z", "2026-10-15T10:00:00.000Z", "instant"],
  ]) {
    const date = parseSourceDate(token!);
    assert.equal(date?.value, value);
    assert.equal(date?.precision, precision);
  }
});

test("shared building facts preserve Telegram values, units, ordering and original local provenance", () => {
  const excluded = "ЖК Өзге в Алматы. 30 этажей; 999 квартир.\n";
  const local = "ЖК Сынақ в Астане. площадь 56,5 м²; 240 квартир; 12 этажей.";
  const original = excluded + local;
  const text = excluded.replace(/[^\n]/g, "\uFFFC") + local;
  const facts = extractBuildingFacts({ text, sourceUrl });
  assert.deepEqual(facts.map(({ kind, value, unit }) => [kind, value, unit]), [
    ["floors", 12, "floor"], ["apartments", 240, "apartment"], ["area", 56.5, "m2"],
  ]);
  for (const [index, quote] of ["12 этажей", "240 квартир", "площадь 56,5 м²"].entries()) {
    const start = original.indexOf(quote);
    assert.deepEqual(facts[index]!.provenance, { sourceUrl, locator: `text:offset:${start}-${start + quote.length}`, quote });
  }
  assert.equal(extractBuildingFacts({ text: local })[0]!.provenance.sourceUrl, "urn:import:unknown");
});

test("shared building grammars preserve Russian and Kazakh forms and numeric ranges", () => {
  const text = [
    "этажность: 1; қабаттылық: 200; 0 этажей; 201 этаж; 1000 этажей",
    "1 квартира; 100000 пәтер; 0 квартир; 100001 квартир; 1000000 квартир",
    "общая площадь: 0,01 кв. м; ауданы: 9999999 м2; площадь 0 м²; площадь 10000000 м²",
    "16-этажный; 9 қабатты; площадь квартиры 42.25 м²",
  ].join("\n");
  assert.deepEqual(extractBuildingFacts({ text }).map(({ kind, value, unit }) => [kind, value, unit]), [
    ["floors", 1, "floor"], ["floors", 200, "floor"], ["floors", 16, "floor"], ["floors", 9, "floor"],
    ["apartments", 1, "apartment"], ["apartments", 100000, "apartment"],
    ["area", 0.01, "m2"], ["area", 9999999, "m2"], ["area", 42.25, "m2"],
  ]);
});

test("shared building extraction retains the 100-fact cap and per-kind ordering across calls", () => {
  const text = `240 квартир; ${Array.from({ length: 101 }, (_, index) => `${index + 1} этажей`).join("; ")}`;
  const facts = extractBuildingFacts({ text, sourceUrl });
  assert.equal(facts.length, 100);
  assert.ok(facts.every(fact => fact.kind === "floors" && fact.unit === "floor"));
  assert.deepEqual(facts.map(fact => fact.value), Array.from({ length: 100 }, (_, index) => index + 1));
  assert.deepEqual(extractBuildingFacts({ text, sourceUrl }), facts);
});

test("quoted and bare legal names stop at signalled project, address and source clauses", () => {
  for (const [text, name] of [
    ['ТОО «Cronus Stroy» по ЖК «Viva Park»;', 'ТОО «Cronus Stroy»'],
    ['ТОО «JSC Company» по ЖК «Cedar Meadow»;', 'ТОО «JSC Company»'],
    ["ТОО Cronus Stroy по ЖК Viva Park;", "ТОО Cronus Stroy"],
    ["ТОО Northern Habitat по адресу: Astana, ул. Сауран, 17.", "ТОО Northern Habitat"],
    ["ТОО Steppe Foundations, ул. Сауран, 17.", "ТОО Steppe Foundations"],
    ["ТОО Another Builder осуществляет строительство ЖК Cedar Meadow.", "ТОО Another Builder"],
    ["ТОО Other Builder. ЖК Cedar Meadow расположен в Astana.", "ТОО Other Builder"],
  ]) {
    const participants = extractStructuredFacts({ text: text!, sourceUrl }).participants;
    assert.equal(participants.length, 1, text);
    assert.equal(participants[0]!.name, name, text);
    assert.equal(participants[0]!.bin, null, text);
    assert.equal(participants[0]!.role, "mentioned", text);
  }
});

test("a company's role belongs to its own explicit source label, never a preceding company's role", () => {
  const participants = extractStructuredFacts({ sourceUrl, text: 'Застройщик: ТОО «First Builder». Партнер ТОО Second Company по ЖК Cedar Meadow; генподрядчик ТОО Third Company.' }).participants;
  assert.deepEqual(participants.map(({ name, role }) => ({ name, role })), [
    { name: 'ТОО «First Builder»', role: "developer" },
    { name: "ТОО Second Company", role: "mentioned" },
    { name: "ТОО Third Company", role: "general_contractor" },
  ]);
  assert.equal(extractStructuredFacts({ text: 'Не застройщик ТОО «Other Builder»', sourceUrl }).participants[0]!.role, "mentioned");
});
