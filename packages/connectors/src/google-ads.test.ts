import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAdvertisingAdapter } from "./adapters/browser.js";
import { parseGoogleAdsCollectorOutput } from "./google-ads-library.js";
import type { GoogleAdsCollection, GoogleAdsCollector } from "./google-ads-library.js";
import { sha256 } from "./hash.js";
import type { ConnectorContext, DiscoveryInput, SourceRecord, SourceTarget } from "./types.js";

// Retained RPC evidence was reconstructed into this schema; it is not untouched collector stdout.
const sourceEvidenceOutput = readFileSync(new URL("./fixtures/google-ads-source-evidence.json", import.meta.url));
const actualCollection = (): GoogleAdsCollection => parseGoogleAdsCollectorOutput(sourceEvidenceOutput);
const target: SourceTarget = { projectId: "offline-fixture-project", projectName: "Offline fixture project" };
const discoveryInput: DiscoveryInput = { query: "tumar-group.kz", target, limit: 1 };

function offlineContext() {
  const continuation = new Map<string, unknown>();
  let networkCalls = 0;
  const context: ConnectorContext = {
    permissions: { automatedCollection: true },
    settings: { browser: { ocr: false } },
    http: { async request() { networkCalls += 1; throw new Error("Offline Google collector fixture attempted network access."); } },
    saveDiscoveryContinuation: async value => {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new Error("Private continuation values must be serializable.");
      const digest = sha256(serialized);
      const key = `private/${digest.slice(0, 2)}/${digest}`;
      continuation.set(key, JSON.parse(serialized));
      return key;
    },
    loadDiscoveryContinuation: async key => continuation.get(key),
  };
  return { context, continuation, networkCalls: () => networkCalls };
}

function offlineCollector(load: () => GoogleAdsCollection, onCall: () => void = () => {}): GoogleAdsCollector {
  return async (queries, limit, _signal, inventory) => {
    onCall();
    assert.deepEqual(queries, ["tumar-group.kz"]);
    assert.equal(limit, 1);
    assert.equal(inventory, undefined);
    return load();
  };
}

function roundTripRecord(record: SourceRecord): SourceRecord {
  return JSON.parse(JSON.stringify(record), (_key, value: unknown) => {
    if (value && typeof value === "object" && "type" in value && value.type === "Buffer" &&
      "data" in value && Array.isArray(value.data)) return Buffer.from(value.data);
    return value;
  }) as SourceRecord;
}

test("native Google source evidence replays through the collector schema and rejects malformed output", () => {
  const collected = actualCollection();
  assert.equal(collected.rows.length, 2);
  assert.equal(collected.evidence.length, 6);
  assert.equal(collected.rows[0]?.id, "CR16391197241517277185");
  assert.equal(collected.rows[1]?.id, "CR16325738916269260801");
  assert.throws(() => parseGoogleAdsCollectorOutput('{"rows":[]}'));
});

test("Google collector continuation preserves every captured ID and archive proof at limit one", async () => {
  const { context, continuation, networkCalls } = offlineContext();
  let collectionCalls = 0;
  const collector = offlineCollector(actualCollection, () => { collectionCalls += 1; });
  const adapter = createAdvertisingAdapter("google-ads", { googleAdsCollector: collector });

  const firstPage = await adapter.discover(discoveryInput, context);
  assert.equal(firstPage.access.status, "available");
  assert.equal(firstPage.records.length, 1);
  assert.ok(firstPage.nextCursor);

  const secondPage = await adapter.discover({ ...discoveryInput, cursor: firstPage.nextCursor }, context);
  assert.equal(secondPage.access.status, "available");
  assert.equal(secondPage.records.length, 1);
  assert.equal(secondPage.nextCursor, undefined);
  assert.equal(collectionCalls, 1, "continuation must use the captured tail without another collector request");
  assert.equal(networkCalls(), 0, "offline replay must not use HTTP or spawn a live collection");

  const records = [...firstPage.records, ...secondPage.records];
  assert.deepEqual(records.map(record => record.externalId), ["CR16391197241517277185", "CR16325738916269260801"]);
  const references = records.map(record => (record.data?.googleNative as { discovery: { key: string; digest: string; scopeHash: string; count: number } }).discovery);
  assert.deepEqual(references[0], references[1], "each creative must independently reference the shared discovery archive");
  const reference = references[0]!;
  assert.match(reference.key, /^private\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
  assert.equal(reference.count, 6);
  const archived = continuation.get(reference.key) as { evidence: { bodyRecordId?: string; bodyBase64?: string }[] };
  assert.equal(archived.evidence.length, 6);
  assert.deepEqual(archived.evidence.filter(proof => proof.bodyRecordId).map(proof => proof.bodyRecordId).sort(),
    ["CR16325738916269260801", "CR16391197241517277185"]);
  assert.ok(archived.evidence.some(proof => proof.bodyBase64), "non-lookup source evidence remains archived as response bytes");

  for (const record of [...records].reverse()) {
    const isolatedAdapter = createAdvertisingAdapter("google-ads");
    const restoredRecord = roundTripRecord(record);
    const fetched = await isolatedAdapter.fetch(restoredRecord, context);
    assert.equal(fetched.access.status, "available");
    const normalized = await isolatedAdapter.normalize(fetched, context);
    assert.equal(normalized.externalId, record.externalId);
    assert.equal((normalized.metadata.verifiedFilters as { country: string }).country, "KZ");
    assert.equal((normalized.metadata.googleNative as { discovery: { key: string } }).discovery.key, reference.key);
    assert.ok(normalized.dates.some(date => date.kind === "last_shown_at"));
  }

  const tamperedRecord = roundTripRecord(records[0]!);
  tamperedRecord.document!.body[0] = (tamperedRecord.document!.body[0] ?? 0) ^ 1;
  const hashGuard = createAdvertisingAdapter("google-ads");
  const rejected = await hashGuard.fetch(tamperedRecord, context);
  assert.equal(rejected.access.status, "error", "a changed native response must not pass its captured hash");

  continuation.set(reference.key, { ...archived, evidence: [] });
  const archiveGuard = createAdvertisingAdapter("google-ads");
  const fetched = await archiveGuard.fetch(roundTripRecord(records[0]!), context);
  await assert.rejects(archiveGuard.normalize(fetched, context), /archive reference failed digest validation/i);
});

test("Google creative ID and Kazakhstan proof must match the captured lookup", async t => {
  await t.test("rejects a lookup response for a different creative ID", async () => {
    const collected = actualCollection();
    collected.rows[0]!.id = "CR99999999999999999999";
    const { context } = offlineContext();
    const adapter = createAdvertisingAdapter("google-ads", { googleAdsCollector: offlineCollector(() => collected) });
    const result = await adapter.discover(discoveryInput, context);
    assert.equal(result.access.status, "error");
    assert.equal(result.records.length, 0);
  });

  await t.test("rejects a lookup without Kazakhstan's native country entry", async () => {
    const collected = actualCollection();
    const row = collected.rows[0]!;
    const body = JSON.parse(Buffer.from(row.document.body, "base64").toString("utf8")) as { "1": { "17": { "1": number; "5"?: number }[] } };
    body["1"]["17"][0]!["1"] = 2840;
    const rewritten = Buffer.from(JSON.stringify(body)).toString("base64");
    row.document.body = rewritten;
    const proof = collected.evidence.find(item => item.url === row.document.url && item.fetchedAt === row.document.fetchedAt);
    assert.ok(proof);
    proof.body = rewritten;

    const { context } = offlineContext();
    const adapter = createAdvertisingAdapter("google-ads", { googleAdsCollector: offlineCollector(() => collected) });
    const result = await adapter.discover(discoveryInput, context);
    assert.equal(result.access.status, "error");
    assert.equal(result.records.length, 0);
  });
});
