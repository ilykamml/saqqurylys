import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { listAdapters, getAdapter } from "./registry.js";
import { importDocument } from "./adapters/page.js";
import { createPlaywrightBrowserBridge } from "./playwright.js";
import type { ConnectorContext, NormalizedSourceRecord } from "./types.js";

const discoveryInputSchema = z.object({
  region: z.object({ id: z.string().optional(), name: z.string().optional(), externalIds: z.record(z.string(), z.union([z.string(), z.number()])).optional() }).optional(),
  externalIds: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  cursor: z.string().max(300).optional(), limit: z.number().int().min(1).max(100).optional(),
  url: z.string().max(2_048).optional(), query: z.string().max(200).optional(), domain: z.string().max(253).optional(),
  advertiserId: z.string().max(200).optional(), typeName: z.string().max(120).optional(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
}).strict();

function summary(record: NormalizedSourceRecord) {
  return { sourceId: record.sourceId, externalId: record.externalId, url: record.url, title: record.title, kind: record.kind,
    rawHash: record.rawHash, normalizedHash: record.normalizedHash, significantHash: record.significantHash, parserVersion: record.parserVersion,
    fetchedAt: record.fetchedAt, extractionStatus: record.extractionStatus, pages: record.pages.length, textCharacters: record.text.length,
    dates: record.dates.slice(0, 12), participants: record.participants.slice(0, 12), geometryKinds: record.geometries.map((geometry) => geometry.kind),
    provenance: record.provenance.slice(0, 3), warnings: record.warnings, extractedRowCount: record.metadata.extractedRowCount ?? null,
    asOf: record.metadata.asOf ?? null, identityVerification: record.metadata.identityVerification ?? null, aiUsePermitted: record.metadata.aiUsePermitted ?? null };
}

export async function runConnectorCli(args = process.argv.slice(2)): Promise<void> {
  const [command = "list", sourceId, rawInput = "{}"] = args;
  if (command === "list") {
    console.log(JSON.stringify(listAdapters().map(({ id, name, capabilities }) => ({ id, name, capabilities })), null, 2));
    return;
  }
  const context: ConnectorContext = { permissions: { automatedCollection: process.env.CONNECTOR_COLLECTION_PERMITTED === "true",
    aiUse: process.env.CONNECTOR_AI_USE_PERMITTED === "true", publicDisplay: process.env.CONNECTOR_PUBLIC_DISPLAY_PERMITTED === "true" },
    confirmedAdvertiserIds: process.env.CONNECTOR_ADVERTISER_IDS?.split(",").map((id) => id.trim()).filter(Boolean),
    confirmedDomains: process.env.CONNECTOR_CONFIRMED_DOMAINS?.split(",").map((domain) => domain.trim()).filter(Boolean),
    ...(process.env.CONNECTOR_BROWSER === "true" ? { browser: createPlaywrightBrowserBridge({ executablePath: process.env.CONNECTOR_BROWSER_EXECUTABLE,
      ...(sourceId === "google-ads" ? { googleAdsNativeHttp: true } : {}) }) } : {}) };
  if (command === "import") {
    const filename = sourceId;
    if (!filename) throw new Error("Usage: import FILE MEDIA_TYPE [SOURCE_URL]");
    const information = await stat(filename);
    if (!information.isFile() || information.size < 1 || information.size > 32 * 1024 * 1024) throw new Error("Import must be a regular file no larger than 32 MiB");
    const { normalized } = await importDocument({ bytes: await readFile(filename), filename, mediaType: args[2] ?? "application/pdf", sourceUrl: args[3] }, context);
    console.log(JSON.stringify(summary(normalized), null, 2));
    return;
  }
  if (!sourceId || !["discover", "collect"].includes(command)) throw new Error("Usage: list | discover SOURCE [JSON] | collect SOURCE [JSON] | import FILE MEDIA_TYPE [SOURCE_URL]");
  const input = discoveryInputSchema.parse(JSON.parse(rawInput));
  const adapter = getAdapter(sourceId);
  const result = await adapter.discover({ ...input, limit: input.limit ?? 2 }, context);
  if (command === "discover") {
    console.log(JSON.stringify({ ...result, records: result.records.map(({ document, ...record }) => ({ ...record, ...(document ? { capturedBytes: document.body.length } : {}) })) }, null, 2));
    if (result.access.status !== "available") process.exitCode = 2;
    return;
  }
  console.log(JSON.stringify({ access: result.access, coverage: result.coverage, nextCursor: result.nextCursor ?? null }, null, 2));
  if (result.access.status !== "available") process.exitCode = 2;
  for (const record of result.records.slice(0, input.limit ?? 2)) {
    const fetched = await adapter.fetch(record, context);
    if (fetched.access.status !== "available") { console.log(JSON.stringify({ externalId: record.externalId, access: fetched.access }, null, 2)); process.exitCode = 2; continue; }
    const normalized = await adapter.normalize(fetched, context);
    console.log(JSON.stringify(summary(normalized), null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runConnectorCli().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
