import test from "node:test";
import assert from "node:assert/strict";
import { dataEgovAdapter } from "./adapters/permits.js";
import { legalNameKey, selectNamedRegistration } from "./legal-identity.js";
import type { HttpClient, NormalizedSourceRecord } from "./types.js";

const query = "ТОО «Cronus Stroy»";
const registered = { bin: "210540016344", nameru: 'Товарищество с ограниченной ответственностью "CRONUS STROY"', id: "fixture-row" };

async function registrations(rows: Record<string, unknown>[], name = query): Promise<NormalizedSourceRecord[]> {
  const http: HttpClient = { async request(url) {
    return { access: { status: "available", message: "Fixture response", checkedAt: "2026-10-16T00:00:00Z" }, document: {
      url, requestedUrl: url, body: new TextEncoder().encode(JSON.stringify(rows)), contentType: "application/json", status: 200,
      headers: {}, fetchedAt: "2026-10-16T00:00:00Z",
    } };
  } };
  const discovered = await dataEgovAdapter.discover({ query: name }, { http, credentials: { apiKey: "private-fixture" } });
  assert.equal(discovered.access.status, "available");
  return Promise.all(discovered.records.map(async record => dataEgovAdapter.normalize(await dataEgovAdapter.fetch(record))));
}

test("legal-name keys equate quoted, unquoted and full legal forms without fuzzy or transliterated matching", () => {
  for (const name of [query, "ТОО Cronus Stroy", 'Товарищество с ограниченной ответственностью "CRONUS STROY"', '"Cronus Stroy" ЖШС', "Cronus Stroy LLP"]) {
    assert.equal(legalNameKey(name), "cronus stroy", name);
  }
  for (const name of ["Cronus Stroy Group", "Cronus", "Кронус Строй"]) assert.notEqual(legalNameKey(name), legalNameKey(query), name);
});

test("abbreviated and translated legal forms find the registered company without selecting a longer neighboring name", async () => {
  const rows: Record<string, string>[] = [registered, { bin: "190740008285", nameru: 'Товарищество с ограниченной ответственностью "Cronus Stroy Group"' }];
  const terms = (value: string) => value.normalize("NFKC").toLocaleLowerCase("ru").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const http: HttpClient = { async request(url) {
    const source = JSON.parse(new URL(url).searchParams.get("source")!);
    const clauses: { match_phrase: Record<string, string> }[] = source.query.bool.should;
    const matching = rows.filter(row => clauses.some(({ match_phrase }) => Object.entries(match_phrase).some(([field, phrase]) =>
      ` ${terms(row[field] ?? "")} `.includes(` ${terms(phrase)} `))));
    return { access: { status: "available", message: "Bounded phrase-index response", checkedAt: "2026-10-16T00:00:00Z" }, document: {
      url, requestedUrl: url, body: new TextEncoder().encode(JSON.stringify(matching)), contentType: "application/json", status: 200,
      headers: {}, fetchedAt: "2026-10-16T00:00:00Z",
    } };
  } };
  for (const name of [query, "ТОО Cronus Stroy", registered.nameru, '"Cronus Stroy" ЖШС', "Cronus Stroy LLP"]) {
    const discovered = await dataEgovAdapter.discover({ query: name }, { http, credentials: { apiKey: "private-fixture" } });
    const records = await Promise.all(discovered.records.map(async record => dataEgovAdapter.normalize(await dataEgovAdapter.fetch(record))));
    assert.equal(selectNamedRegistration(name, records)?.bin, registered.bin, name);
    assert.equal(selectNamedRegistration("Cronus", records), null);
  }
});

test("a complete unsaturated name response selects the sole exact legal identity, not a fuzzy neighbor", async () => {
  const records = await registrations([registered, { bin: "190740008285", nameru: 'ТОО "Cronus Stroy Group"' }]);
  assert.deepEqual(records.map(record => record.metadata.nameLookup), [{ query, returnedRows: 2 }, { query, returnedRows: 2 }]);
  assert.deepEqual(selectNamedRegistration(query, records), { record: records[0], name: registered.nameru, bin: registered.bin });
  assert.equal(selectNamedRegistration("Cronus", records), null);
  assert.equal(selectNamedRegistration(query, records.slice(0, 1)), null, "A partially inspected grouped response is not unique evidence");
  assert.equal(selectNamedRegistration(query, await registrations([{ bin: "190740008285", nameru: 'ТОО "Cronus Stroy Group"' }])), null);
});

test("five raw rows grouped into one BIN remain saturated and cannot resolve a legal name", async () => {
  const records = await registrations(Array.from({ length: 5 }, () => registered));
  assert.equal(records.length, 1);
  assert.equal((records[0]!.metadata.sourceReportedRows as unknown[]).length, 1);
  assert.deepEqual(records[0]!.metadata.nameLookup, { query, returnedRows: 5 });
  assert.equal(selectNamedRegistration(query, records), null);
});

test("identical unsaturated duplicates retain raw row evidence without manufacturing ambiguity", async () => {
  const records = await registrations([registered, { ...registered, director: "PRIVATE PERSON" }]);
  assert.deepEqual(records[0]!.metadata.nameLookup, { query, returnedRows: 2 });
  assert.equal(selectNamedRegistration(query, records)?.bin, registered.bin);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE PERSON|director|private-fixture/u);
});

test("competing exact BINs, conflicting registration variants and personal identifiers stay unresolved", async () => {
  for (const rows of [
    [registered, { ...registered, bin: "190740008285" }],
    [{ ...registered, statusru: "Зарегистрирован" }, { ...registered, statusru: "Ликвидирован" }],
    [registered, { ...registered, nameru: 'ТОО "Cronus Stroy Previous"' }],
    [registered, { ...registered, nameru: 'ТОО "Cronus Stroy Previous"' }, { ...registered, bin: "190740008285" }],
    [{ ...registered, bin: "900101123456" }],
  ]) assert.equal(selectNamedRegistration(query, await registrations(rows)), null);
});

test("old or mismatched lookup observations never imply an unsaturated exact-name response", async () => {
  const records = await registrations([registered]);
  const record = records[0]!;
  const { nameLookup: _nameLookup, ...metadata } = record.metadata;
  assert.equal(selectNamedRegistration(query, [{ ...record, metadata }]), null);
  assert.equal(selectNamedRegistration(query, [{ ...record, metadata: { ...record.metadata, nameLookup: { query: "Another Company", returnedRows: 1 } } }]), null);
  assert.equal(selectNamedRegistration(query, [{ ...record, extractionStatus: "partial" }]), null);
});

test("name lookup revisions retain the complete institutional response without rewriting raw captures", async () => {
  const initial = (await registrations([registered]))[0]!;
  const neighbor = (await registrations([registered, { bin: "190740008285", nameru: 'ТОО "Cronus Stroy Group"' }]))[0]!;
  const changedNeighbor = (await registrations([registered, { bin: "190740008285", nameru: 'ТОО "Cronus Stroy Holdings"' }]))[0]!;
  const privateDifference = (await registrations([{ ...registered, director: "PRIVATE PERSON" }]))[0]!;
  assert.notEqual(initial.significantHash, neighbor.significantHash, "A changed raw saturation observation needs its own immutable version");
  assert.notEqual(neighbor.significantHash, changedNeighbor.significantHash, "Other bounded candidates belong to the selected lookup's evidence");
  assert.equal(initial.significantHash, privateDifference.significantHash, "Private response fields never become institutional significance");
  assert.notEqual(initial.rawHash, privateDifference.rawHash, "Raw hashes still describe the exact preserved bytes");
  assert.deepEqual(initial.metadata.sourceReported, neighbor.metadata.sourceReported);
});
