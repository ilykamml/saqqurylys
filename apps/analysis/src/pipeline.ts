import { createHash } from "node:crypto";
import { REPORT_SCHEMA_VERSION, RULES_VERSION, scoreRisk, validateEvidenceCitation, validateReport } from "../../../packages/analysis-contracts/src/index.js";
import type { AnalysisContext, AnalysisLimits, AnalysisReport, AnalysisRepository, AnalysisRequest, AnalysisResult, AnalysisRunner, AnalysisUsage, ArticleQuotationSelection, PreparedAnalysis } from "../../../packages/analysis-contracts/src/index.js";
import { isDatabaseConnectionError } from "../../../packages/db/src/client.js";
import { prepareAnalysis } from "./preprocess.js";

export type PipelineResult =
  | { status: "published" | "already_published" | "superseded"; reportId: string; runId: string; usage?: AnalysisUsage }
  | { status: "busy"; runId: string }
  | { status: "failed" | "needs_configuration" | "limit_exceeded"; runId: string; code: string; message: string; missing?: string[] };

function assertDependencies(context: AnalysisContext): void {
  if (context.subject.type === "material") return;
  for (const material of context.materials) {
    const versions = context.sourceVersions.filter((version) => version.materialId === material.id).map((version) => version.id).sort();
    if (!versions.length) continue;
    const ready = context.materialReports.some((report) => report.subject.type === "material" && report.subject.id === material.id && JSON.stringify([...report.source_versions].sort()) === JSON.stringify(versions) && report.findings.every((finding) => finding.evidence.every((citation) => !validateEvidenceCitation(citation, context.evidence))));
    if (!ready) throw new Error(`dependency_missing: material ${material.id} has no published analysis for the selected immutable versions`);
  }
  if (context.subject.type === "company") {
    for (const projectId of new Set(context.materials.flatMap((material) => material.projectIds))) {
      const expectedVersions = context.sourceVersions.filter((version) => context.materials.some((material) => material.id === version.materialId && material.projectIds.includes(projectId))).map((version) => version.id);
      if (!context.projectReports?.some((report) => report.subject.type === "project" && report.subject.id === projectId && expectedVersions.every((id) => report.source_versions.includes(id)))) throw new Error(`dependency_missing: project ${projectId} has no published project report for the current material versions`);
    }
  }
}

function assertRiskEvidence(context: AnalysisContext): void {
  for (const fact of context.riskFacts) for (const citation of fact.evidence) {
    const error = validateEvidenceCitation(citation, context.evidence);
    if (error) throw new Error(`Risk evidence ${fact.factor}: ${error}`);
    const source = context.sourceVersions.find((version) => version.id === citation.sourceVersionId);
    if (fact.state === "confirmed" && source?.identityStatus !== "verified") throw new Error(`Risk evidence ${fact.factor}: subject binding is not verified`);
  }
}

/** Proposals do not extend source rights: admit each complete missing group only within its real allowance. */
async function admitRiskQuotations(context: AnalysisContext, repository: AnalysisRepository, runId: string): Promise<AnalysisContext> {
  const groups = new Map<string, ArticleQuotationSelection[]>();
  for (const selection of context.riskQuotationSelections ?? []) {
    const key = JSON.stringify([selection.materialId, selection.materialVersionId, selection.sourceVersionId, selection.extractionVersion, selection.contentHash]);
    const group = groups.get(key);
    if (group) {
      if (!group.some(previous => previous.quote === selection.quote)) group.push(selection);
    } else groups.set(key, [selection]);
  }
  for (const selections of groups.values()) {
    const selected = selections[0]!;
    // A preceding group can have consumed allowance; always consult the rebuilt, real policy.
    const reading = context.readingContexts.find(reading => reading.materialId === selected.materialId
      && reading.materialVersionId === selected.materialVersionId && reading.sourceVersionId === selected.sourceVersionId
      && reading.extractionVersion === selected.extractionVersion && reading.contentHash === selected.contentHash);
    if (!reading?.quotationPolicy || !Number.isFinite(reading.quotationPolicy.remainingCharacters)) continue;
    const published = context.evidence.filter(fragment => fragment.materialId === selected.materialId && fragment.sourceVersionId === selected.sourceVersionId);
    const missing = selections.filter(selection => !published.some(fragment => fragment.text.includes(selection.quote)));
    if (!missing.length) continue;
    const characters = missing.reduce((sum, selection) => sum + selection.quote.length, 0)
      + Math.max(0, missing.length - (published.length ? 0 : 1)) * 2;
    if (characters > reading.quotationPolicy.remainingCharacters) continue;
    context = (await repository.persistArticleQuotations({ runId, subject: context.subject, selections: missing })).context;
  }
  return context;
}

/** The only side-effecting analysis entrypoint. UI and domain modules depend on contracts, never eve. */
export async function processAnalysisJob(input: AnalysisRequest, dependencies: { repository: AnalysisRepository; runner: AnalysisRunner; model: string; limits: AnalysisLimits; signal?: AbortSignal }): Promise<PipelineResult> {
  dependencies.signal?.throwIfAborted();
  const rulesVersion = input.rulesVersion;
  if (rulesVersion !== RULES_VERSION) throw new Error(`Unsupported scoring rules version: ${rulesVersion}`);
  let context = await dependencies.repository.readAnalysisContext(input.subject, input.sourceVersionIds.length ? input.sourceVersionIds : undefined);
  const request: AnalysisRequest = { ...input, rulesVersion, sourceVersionIds: context.sourceVersions.map((version) => version.id).sort() };
  const keyInput = {
    subject: { type: request.subject.type, id: request.subject.id }, scope: context.scope,
    projects: context.projects.map((project) => [project.id, project.name, project.city, [...(project.formerNames ?? [])].sort(),
      (project.parts ?? []).map(part => [part.id, part.name]).sort((a, b) => a[0]!.localeCompare(b[0]!))]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    versions: context.sourceVersions.map((version) => [version.id, version.contentHash, version.identityStatus, version.scope, [...new Set(version.subjects.map(subject => `${subject.type}:${subject.id}`))].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    extractions: context.evidence.filter(fragment => fragment.origin !== "article_quotation").map((fragment) => [fragment.id, fragment.extractionVersion]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    readings: context.readingContexts.map((reading) => [reading.materialVersionId, reading.sourceVersionId, reading.extractionVersion, reading.contentHash]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    sourceFacts: context.sourceFacts,
    registryChecks: context.registryChecks,
    legal: context.legalChunks.map((chunk) => [chunk.id, chunk.contentHash, chunk.validFrom, chunk.validTo]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    riskFacts: context.riskFacts.filter(fact => !(fact.factor === "R4" && fact.verifiedBy === "deterministic" && fact.details?.verificationMethod === "literal_collective_fundraising_appeal_v1")),
    riskQuotationSelections: context.riskQuotationSelections ?? [],
    rulesVersion: request.rulesVersion, analysisVersion: request.analysisVersion, runnerVersion: dependencies.runner.version, model: dependencies.model,
  };
  const idempotencyKey = createHash("sha256").update(JSON.stringify(keyInput)).digest("hex");
  const claim = await dependencies.repository.claimAnalysisJob({ ...request, idempotencyKey, runnerVersion: dependencies.runner.version, model: dependencies.model });
  request.jobId = claim.jobId;
  if (claim.status === "busy") return { status: "busy", runId: claim.runId };
  if (claim.status === "already_published") {
    await dependencies.repository.enqueueDependentAnalysis(request.subject, request.sourceVersionIds, request.rulesVersion);
    return { status: "already_published", reportId: claim.reportId!, runId: claim.runId };
  }
  try {
    assertDependencies(context);
    context = await admitRiskQuotations(context, dependencies.repository, claim.runId);
    assertRiskEvidence(context);
    let prepared = claim.stages.prepared as PreparedAnalysis | undefined;
    if (!prepared) {
      prepared = prepareAnalysis(context, dependencies.limits);
      await dependencies.repository.saveAnalysisStage(claim.runId, "prepared", prepared);
    } else {
      // Resume the same invocation with a current evidence allowlist; admission alone is not a new model call.
      Object.assign(prepared.context, context);
      await dependencies.repository.saveAnalysisStage(claim.runId, "prepared", prepared);
    }
    let invocation = claim.stages.invocation as { startedAt: number; sessionId?: string } | undefined;
    let result = claim.stages.narrative as Extract<AnalysisResult, { status: "succeeded" }> | undefined;
    if (!result) {
      if (!invocation) {
        invocation = { startedAt: Date.now() };
        await dependencies.repository.saveAnalysisStage(claim.runId, "invocation", invocation);
      }
      const response = await dependencies.runner.run(request, prepared, {
        limits: dependencies.limits, signal: dependencies.signal, startedAt: invocation.startedAt, resumeSessionId: invocation.sessionId,
        onSession: async (sessionId) => { invocation = { startedAt: invocation!.startedAt, sessionId }; await dependencies.repository.saveAnalysisStage(claim.runId, "invocation", invocation); },
        selectArticleQuotations: async selections => {
          const persisted = await dependencies.repository.persistArticleQuotations({ runId: claim.runId, subject: request.subject, selections });
          context = persisted.context;
          assertRiskEvidence(context);
          // Keep the runner's allowlist object current as well as the durable prepared stage.
          Object.assign(prepared!.context, persisted.context);
          await dependencies.repository.saveAnalysisStage(claim.runId, "prepared", prepared);
          return persisted.citations;
        },
      });
      dependencies.signal?.throwIfAborted();
      if (response.status !== "succeeded") {
        await dependencies.repository.saveAnalysisStage(claim.runId, "last_failure", { invocation, result: response });
        dependencies.signal?.throwIfAborted();
        // A returned failure ends the attempt. A crash before a result keeps the durable session for resumption.
        await dependencies.repository.saveAnalysisStage(claim.runId, "invocation", null);
        await dependencies.repository.failAnalysisJob(claim.runId, response.status, { code: response.code, message: response.message, ...(response.status === "needs_configuration" ? { missing: response.missing } : {}) });
        return { status: response.status, runId: claim.runId, code: response.code, message: response.message, ...(response.status === "needs_configuration" ? { missing: response.missing } : {}) };
      }
      result = response;
      await dependencies.repository.saveAnalysisStage(claim.runId, "narrative", result);
    }
    // A model-selected quotation can establish a factor absent before the invocation.
    assertRiskEvidence(context);
    const risk = scoreRisk(context.riskFacts, rulesVersion);
    const report: AnalysisReport = {
      ...result.narrative,
      schema_version: REPORT_SCHEMA_VERSION, subject: request.subject, scope: context.scope,
      language: "ru", available_languages: ["ru"], source_versions: request.sourceVersionIds,
      source_facts: structuredClone(context.sourceFacts ?? []),
      registry_checks: structuredClone(context.registryChecks ?? []),
      generated_at: new Date().toISOString(), observation_cutoff_at: context.observationCutoffAt,
      rules_version: request.rulesVersion, analysis_version: request.analysisVersion, runner_version: dependencies.runner.version, authored_fixture: false,
    };
    try {
      validateReport(report, prepared.context);
    } catch (error) {
      await dependencies.repository.saveAnalysisStage(claim.runId, "last_failure", { invocation, result, validationError: error instanceof Error ? error.message : "Report validation failed" });
      await dependencies.repository.saveAnalysisStage(claim.runId, "narrative", null);
      await dependencies.repository.saveAnalysisStage(claim.runId, "invocation", null);
      throw error;
    }
    await dependencies.repository.saveAnalysisStage(claim.runId, "validated", { body: report, risk });
    dependencies.signal?.throwIfAborted();
    const publication = await dependencies.repository.publishAnalysisAtomically({ runId: claim.runId, jobId: request.jobId, subject: request.subject, inputVersionIds: request.sourceVersionIds, rulesVersion: request.rulesVersion, body: report, risk, usage: result.usage });
    if (publication.status !== "superseded") await dependencies.repository.enqueueDependentAnalysis(request.subject, request.sourceVersionIds, request.rulesVersion);
    return { ...publication, runId: claim.runId, usage: result.usage };
  } catch (error) {
    // A stopped worker or a disconnected database is not a completed analysis attempt.
    dependencies.signal?.throwIfAborted();
    if (isDatabaseConnectionError(error)) throw error;
    const message = error instanceof Error ? error.message : "Analysis processing failed";
    const code = message.startsWith("dependency_missing:") ? "dependency_missing" : "analysis_validation_or_processing_failed";
    await dependencies.repository.failAnalysisJob(claim.runId, "failed", { code, message });
    return { status: "failed", runId: claim.runId, code, message };
  }
}
