import { createHash } from "node:crypto";
import { REPORT_SCHEMA_VERSION, RULES_VERSION, scoreRisk, validateEvidenceCitation, validateReport } from "../../../packages/analysis-contracts/src/index.js";
import type { AnalysisContext, AnalysisLimits, AnalysisReport, AnalysisRepository, AnalysisRequest, AnalysisResult, AnalysisRunner, AnalysisUsage, PreparedAnalysis } from "../../../packages/analysis-contracts/src/index.js";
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

/** The only side-effecting analysis entrypoint. UI and domain modules depend on contracts, never eve. */
export async function processAnalysisJob(input: AnalysisRequest, dependencies: { repository: AnalysisRepository; runner: AnalysisRunner; model: string; limits: AnalysisLimits; signal?: AbortSignal }): Promise<PipelineResult> {
  const rulesVersion = input.rulesVersion;
  if (rulesVersion !== RULES_VERSION) throw new Error(`Unsupported scoring rules version: ${rulesVersion}`);
  const context = await dependencies.repository.readAnalysisContext(input.subject, input.sourceVersionIds.length ? input.sourceVersionIds : undefined);
  const request: AnalysisRequest = { ...input, rulesVersion, sourceVersionIds: context.sourceVersions.map((version) => version.id).sort() };
  const keyInput = {
    subject: { type: request.subject.type, id: request.subject.id }, scope: context.scope,
    projects: context.projects.map((project) => [project.id, project.name, project.city]).sort((a, b) => a[0]!.localeCompare(b[0]!)),
    versions: context.sourceVersions.map((version) => [version.id, version.contentHash, version.identityStatus, version.scope, [...new Set(version.subjects.map(subject => `${subject.type}:${subject.id}`))].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    extractions: context.evidence.map((fragment) => [fragment.id, fragment.extractionVersion]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    readings: context.readingContexts.map((reading) => [reading.materialVersionId, reading.sourceVersionId, reading.extractionVersion, reading.contentHash]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    legal: context.legalChunks.map((chunk) => [chunk.id, chunk.contentHash, chunk.validFrom, chunk.validTo]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    riskFacts: context.riskFacts,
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
    for (const fact of context.riskFacts) for (const citation of fact.evidence) {
      const error = validateEvidenceCitation(citation, context.evidence);
      if (error) throw new Error(`Risk evidence ${fact.factor}: ${error}`);
      const source = context.sourceVersions.find((version) => version.id === citation.sourceVersionId);
      if (fact.state === "confirmed" && source?.identityStatus !== "verified") throw new Error(`Risk evidence ${fact.factor}: subject binding is not verified`);
    }
    const risk = scoreRisk(context.riskFacts, rulesVersion);
    let prepared = claim.stages.prepared as PreparedAnalysis | undefined;
    if (!prepared) {
      prepared = prepareAnalysis(context, dependencies.limits);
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
      });
      if (response.status !== "succeeded") {
        await dependencies.repository.saveAnalysisStage(claim.runId, "last_failure", { invocation, result: response });
        // A returned failure ends the attempt. A crash before a result keeps the durable session for resumption.
        await dependencies.repository.saveAnalysisStage(claim.runId, "invocation", null);
        await dependencies.repository.failAnalysisJob(claim.runId, response.status, { code: response.code, message: response.message, ...(response.status === "needs_configuration" ? { missing: response.missing } : {}) });
        return { status: response.status, runId: claim.runId, code: response.code, message: response.message, ...(response.status === "needs_configuration" ? { missing: response.missing } : {}) };
      }
      result = response;
      await dependencies.repository.saveAnalysisStage(claim.runId, "narrative", result);
    }
    const report: AnalysisReport = {
      ...result.narrative,
      schema_version: REPORT_SCHEMA_VERSION, subject: request.subject, scope: context.scope,
      language: "ru", available_languages: ["ru"], source_versions: request.sourceVersionIds,
      generated_at: new Date().toISOString(), observation_cutoff_at: context.observationCutoffAt,
      rules_version: request.rulesVersion, analysis_version: request.analysisVersion, runner_version: dependencies.runner.version, authored_fixture: false,
    };
    try {
      validateReport(report, prepared.context);
    } catch (error) {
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
    const message = error instanceof Error ? error.message : "Analysis processing failed";
    const code = message.startsWith("dependency_missing:") ? "dependency_missing" : "analysis_validation_or_processing_failed";
    await dependencies.repository.failAnalysisJob(claim.runId, "failed", { code, message });
    return { status: "failed", runId: claim.runId, code, message };
  }
}
