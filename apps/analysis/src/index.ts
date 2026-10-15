import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ANALYSIS_VERSION, RULES_VERSION, subjectSchema } from "../../../packages/analysis-contracts/src/index.js";
import { getConfig } from "../../../packages/config/src/index.js";
import * as db from "../../../packages/db/src/index.js";
import { checkAnalysisReadiness, getAnalysisConfiguration } from "./config.js";
import { EveAnalysisRunner, EVE_RUNNER_VERSION } from "./eve-runner.js";
import { chunkLegalDocument } from "./legal.js";
import { processAnalysisJob } from "./pipeline.js";
import { preprocessDocument } from "./preprocess.js";
import { startAnalysisWorker } from "./worker.js";

async function main(): Promise<void> {
  const command = process.argv[2] ?? "status";
  if ((command === "worker" || command === "run") && getConfig().demoMode) throw new Error("Для реального анализа укажите DEMO_MODE=false.");
  if (command === "status") {
    const readiness = await checkAnalysisReadiness();
    const config = await getAnalysisConfiguration();
    console.log(JSON.stringify({ ...readiness, runner: EVE_RUNNER_VERSION, limits: config.limits }, null, 2));
    process.exitCode = readiness.status === "ready" ? 0 : 2;
    return;
  }
  if (command === "worker") {
    await startAnalysisWorker();
    return;
  }
  try {
    if (command === "run") {
      const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, strict: true, options: { "source-version": { type: "string", multiple: true } } });
      const subject = subjectSchema.parse({ type: positionals[0], id: positionals[1] });
      if (positionals.length !== 2) throw new Error("Use: analysis run material|project|company SUBJECT_ID [--source-version ID]");
      const config = await getAnalysisConfiguration();
      const result = await processAnalysisJob({ jobId: `manual-${randomUUID()}`, subject, sourceVersionIds: values["source-version"] ?? [], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: db.analysisRepository, runner: new EveAnalysisRunner(), model: config.model, limits: config.limits });
      console.log(JSON.stringify(result, null, 2));
      if (result.status !== "published" && result.status !== "already_published") process.exitCode = 2;
      return;
    }
    if (command === "import-law") {
      const { values } = parseArgs({ args: process.argv.slice(3), strict: true, options: {
        file: { type: "string" }, act: { type: "string" }, version: { type: "string" }, title: { type: "string" }, url: { type: "string" },
        "valid-from": { type: "string" }, "valid-to": { type: "string" }, topics: { type: "string" },
      } });
      if (!values.file || !values.act || !values.version || !values.title || !values.url) throw new Error("Use: analysis import-law --file FILE --act ACT_ID --version VERSION_ID --title TITLE --url OFFICIAL_HTTPS_URL [--valid-from YYYY-MM-DD] [--valid-to YYYY-MM-DD] [--topics housing,land]");
      const file = resolve(values.file);
      const metadata = await stat(file);
      if (!metadata.isFile() || metadata.size === 0 || metadata.size > 25 * 1024 * 1024) throw new Error("Law file must be a nonempty regular file at most 25 MiB");
      const mediaTypes: Record<string, string> = { ".pdf": "application/pdf", ".html": "text/html", ".htm": "text/html", ".txt": "text/plain" };
      const mediaType = mediaTypes[extname(file).toLowerCase()];
      if (!mediaType) throw new Error("Law import accepts PDF, HTML and UTF-8 text");
      const bytes = await readFile(file);
      const extracted = await preprocessDocument({ bytes, mediaType, filename: file, sourceUrl: values.url, materialId: values.act, sourceVersionId: values.version, limits: { maxPages: 300, maxTextCharacters: 1_000_000 } });
      if (extracted.configurationIssue) { console.log(JSON.stringify({ status: "needs_configuration", message: extracted.configurationIssue })); process.exitCode = 2; return; }
      const original = await db.storage.put(bytes, "private");
      const chunks = chunkLegalDocument({
        actId: values.act, lawVersionId: values.version, title: values.title, officialUrl: values.url,
        validFrom: values["valid-from"] ?? null, validTo: values["valid-to"] ?? null,
        versionEstablished: !!values["valid-from"], textComplete: extracted.extraction.status === "ready",
        topics: values.topics?.split(",").map((topic) => topic.trim()).filter(Boolean) ?? [],
        retrievedAt: new Date().toISOString(), originalStorageKey: original.key, originalHash: original.hash,
        pages: extracted.extraction.pages.flatMap<{ number: number | null; text: string; anchor: string | null }>((page) => mediaType === "text/html" && page.fragments.length
          ? page.fragments.map((fragment) => ({ number: null, text: fragment.text, anchor: fragment.locator?.startsWith("html:id:") ? fragment.locator.slice(8) : null }))
          : [{ number: mediaType === "application/pdf" ? page.number : null, text: page.text, anchor: null }]),
      });
      await db.legalCorpusRepository.upsertLegalChunks(chunks);
      console.log(JSON.stringify({ status: "imported", actId: values.act, lawVersionId: values.version, chunks: chunks.length, editionEstablished: !!values["valid-from"], textComplete: extracted.extraction.status === "ready", warnings: extracted.extraction.warnings }, null, 2));
      return;
    }
    throw new Error("Use: analysis status, worker, run or import-law");
  } finally { await db.closeQueues(); await db.closeDatabase(); }
}

main().catch((error: unknown) => { console.error(JSON.stringify({ status: "failed", message: error instanceof Error ? error.message : "Analysis command failed" })); process.exitCode = 1; });
