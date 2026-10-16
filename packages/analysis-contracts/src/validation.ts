import { reportSchema } from "./schema.js";
import type { AnalysisContext, AnalysisReport, AnalysisScope, EvidenceCitation, EvidenceFragment, Finding, LegalChunk, LegalCitation, Subject } from "./types.js";

export class ReportValidationError extends Error {
  constructor(readonly issues: string[]) { super(`Report rejected: ${issues.join("; ")}`); this.name = "ReportValidationError"; }
}
export function sameSubject(left: Subject, right: Subject): boolean { return left.type === right.type && left.id === right.id; }
function scopeWithin(inner: AnalysisScope, outer: AnalysisScope): boolean {
  return (inner.projectId === null || inner.projectId === outer.projectId) && inner.partIds.every((id) => outer.partIds.includes(id)) && inner.companyBins.every((bin) => outer.companyBins.includes(bin));
}
function sameScope(left: AnalysisScope, right: AnalysisScope): boolean {
  return scopeWithin(left, right) && scopeWithin(right, left);
}
/** Date precision stays a range: a year is not silently converted into an exact event timestamp. */
export function dateRange(value: string): [number, number] | null {
  let start: number;
  let end: number;
  if (/^\d{4}$/.test(value)) { start = Date.parse(`${value}-01-01T00:00:00.000Z`); end = Date.parse(`${Number(value) + 1}-01-01T00:00:00.000Z`) - 1; }
  else if (/^\d{4}-\d{2}$/.test(value)) { const [year, month] = value.split("-").map(Number); if (!year || !month || month > 12) return null; start = Date.UTC(year, month - 1, 1); end = Date.UTC(year, month, 1) - 1; }
  else if (/^\d{4}-\d{2}-\d{2}$/.test(value)) { start = Date.parse(`${value}T00:00:00.000Z`); if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== value) return null; end = start + 86_400_000 - 1; }
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) { start = Date.parse(value); end = start; }
  else return null;
  return Number.isFinite(start) && Number.isFinite(end) ? [start, end] : null;
}
export function lawAppliesAt(chunk: LegalChunk, at: string): boolean {
  const range = dateRange(at);
  const from = chunk.validFrom ? dateRange(chunk.validFrom) : null;
  const to = chunk.validTo ? dateRange(chunk.validTo) : null;
  return !!range && chunk.versionEstablished && chunk.textComplete && !!from && range[0] >= from[0] && (!to || range[1] <= to[1]);
}
export function validateEvidenceCitation(citation: EvidenceCitation, fragments: readonly EvidenceFragment[]): string | null {
  const fragment = fragments.find((entry) => entry.id === citation.evidenceId);
  if (!fragment || fragment.sourceVersionId !== citation.sourceVersionId) return "unknown evidence fragment or source version";
  if (!citation.quote.trim() || !Number.isInteger(citation.start) || !Number.isInteger(citation.end) || citation.start < 0 || citation.end > fragment.text.length || citation.end <= citation.start || fragment.text.slice(citation.start, citation.end) !== citation.quote) return "fabricated or mismatched evidence quote";
  return null;
}
export function validateLegalCitation(citation: LegalCitation, chunks: readonly LegalChunk[]): string | null {
  const chunk = chunks.find((entry) => entry.id === citation.chunkId);
  if (!chunk || chunk.lawVersionId !== citation.lawVersionId) return "unknown legal edition, article or chunk";
  if (!citation.quote.trim() || citation.start < 0 || citation.end <= citation.start || citation.end > chunk.text.length || chunk.text.slice(citation.start, citation.end) !== citation.quote) return "fabricated legal quote";
  if (!lawAppliesAt(chunk, citation.applicableAt)) return "legal edition is not established, incomplete or does not cover the event date";
  return null;
}
function validateFinding(finding: Finding, context: AnalysisContext, issues: string[]): void {
  const prefix = finding.id;
  if (!sameSubject(finding.subject, context.subject)) issues.push(`${prefix}: subject mismatch`);
  if (finding.scope.projectId !== null && !context.projects.some(project => project.id === finding.scope.projectId)) issues.push(`${prefix}: project identity is not verified for this scope`);
  const referencedProjectScope = context.subject.type !== "project" && context.scope.projectId === null && finding.scope.projectId !== null && context.materials.some((material) => (context.subject.type !== "material" || material.id === context.subject.id) && material.projectIds.includes(finding.scope.projectId!));
  if (!scopeWithin(finding.scope, referencedProjectScope ? { ...context.scope, projectId: finding.scope.projectId } : context.scope)) issues.push(`${prefix}: scope exceeds the verified subject`);
  if (finding.type !== "uncertainty" && finding.evidence.length === 0) issues.push(`${prefix}: material assertion has no evidence`);
  if (finding.event_at !== null && !dateRange(finding.event_at)) issues.push(`${prefix}: invalid event date`);
  if (finding.event_at !== null && !finding.evidence.some((citation) => {
    const source = context.sourceVersions.find((entry) => entry.id === citation.sourceVersionId);
    return source?.eventAt === finding.event_at || source?.issuedAt === finding.event_at;
  })) issues.push(`${prefix}: event date is not established by the cited source metadata; fetchedAt cannot substitute for it`);
  for (const citation of finding.evidence) {
    const error = validateEvidenceCitation(citation, context.evidence);
    if (error) { issues.push(`${prefix}: ${error}`); continue; }
    const source = context.sourceVersions.find((entry) => entry.id === citation.sourceVersionId);
    if (!source || source.identityStatus !== "verified" || !source.subjects.some((subject) => sameSubject(subject, context.subject))) issues.push(`${prefix}: evidence identity is not verified for this subject`);
    else {
      const verifiedSourceScope = source.scope.projectId === null && finding.scope.projectId !== null && source.subjects.some((subject) => subject.type === "project" && subject.id === finding.scope.projectId)
        ? { ...source.scope, projectId: finding.scope.projectId }
        : source.scope;
      if (!scopeWithin(finding.scope, verifiedSourceScope)) issues.push(`${prefix}: source does not support the asserted block or company scope`);
    }
    // A part-specific source may not be generalized to the whole project.
    if (source?.scope.partIds.length && finding.scope.partIds.length === 0) issues.push(`${prefix}: block evidence generalized to the whole project`);
    if (source?.scope.companyBins.length && finding.scope.companyBins.length === 0) issues.push(`${prefix}: legal-entity evidence generalized to the entire brand`);
    if (source?.scope.projectId && finding.scope.projectId === null) issues.push(`${prefix}: project-specific evidence generalized to the entire company`);
  }
  for (const citation of finding.legal) {
    const error = validateLegalCitation(citation, context.legalChunks);
    if (error) issues.push(`${prefix}: ${error}`);
    if (!finding.event_at || finding.event_at !== citation.applicableAt) issues.push(`${prefix}: legal applicability must use the finding's established event date`);
  }
  if (finding.legal_conclusion && (finding.legal.length === 0 || finding.evidence.length === 0 || !finding.event_at)) issues.push(`${prefix}: legal conclusion requires material evidence, event date and applicable legal text`);
}
function hasSensitiveData(value: string, companyBins: readonly string[]): boolean {
  const numericIds = value.match(/(?<!\d)\d{12}(?!\d)/g) ?? [];
  return numericIds.some((id) => !companyBins.includes(id)) || /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value) || /(?:\+7|8)[ ()-]*\d{3}[ ()-]*\d{3}[ ()-]*\d{2}[ ()-]*\d{2}(?!\d)/.test(value);
}

/** All checks run before a single publication transaction. The model never authorizes publication itself. */
export function validateReport(value: unknown, context: AnalysisContext): AnalysisReport {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) throw new ReportValidationError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  const report = parsed.data as AnalysisReport;
  const issues: string[] = [];
  if (!sameSubject(report.subject, context.subject) || !sameScope(report.scope, context.scope)) issues.push("report subject or scope differs from the trusted snapshot");
  if (report.authored_fixture) issues.push("runner output may not masquerade as an authored demo fixture");
  const sourceIds = context.sourceVersions.map((entry) => entry.id).sort();
  if (JSON.stringify([...report.source_versions].sort()) !== JSON.stringify(sourceIds)) issues.push("report input versions differ from the immutable snapshot");
  if (report.observation_cutoff_at !== context.observationCutoffAt) issues.push("observation cutoff differs from the trusted snapshot");
  const generated = dateRange(report.generated_at);
  const cutoff = dateRange(report.observation_cutoff_at);
  if (!generated || !cutoff || generated[1] < cutoff[0]) issues.push("invalid generated date or observation cutoff");
  for (const source of context.sourceVersions) {
    const fetched = dateRange(source.fetchedAt);
    if (!fetched || !cutoff || fetched[0] > cutoff[1]) issues.push(`source ${source.id}: fetched after observation cutoff`);
  }
  const findingIds = new Set<string>();
  for (const finding of report.findings) {
    if (findingIds.has(finding.id)) issues.push(`duplicate finding ${finding.id}`);
    findingIds.add(finding.id);
    validateFinding(finding, context, issues);
  }
  for (const section of [report.summary, report.strengths, report.concerns, report.unknowns, report.contradictions, report.changes_since_previous, report.timeline]) {
    for (const item of section) for (const id of item.finding_ids) if (!findingIds.has(id)) issues.push(`section refers to nonexistent finding ${id}`);
  }
  for (const event of report.timeline) {
    if (event.event_at !== null && !dateRange(event.event_at)) issues.push("timeline contains invalid event date");
    if (event.event_at !== null && !report.findings.some((finding) => event.finding_ids.includes(finding.id) && finding.event_at === event.event_at)) issues.push("timeline date has no matching cited finding");
    if (event.resolves_finding_id && !findingIds.has(event.resolves_finding_id) && !context.previousReport?.findings.some((entry) => entry.id === event.resolves_finding_id)) issues.push("resolution refers to nonexistent historical finding");
  }
  for (const id of report.coverage.checked_source_version_ids) if (!sourceIds.includes(id)) issues.push("coverage includes an unknown source version");
  if (report.coverage.extraction_complete && context.sourceVersions.some((entry) => entry.extractionStatus !== "ready")) issues.push("partial or missing extraction reported as complete");
  if (report.coverage.legal_corpus_complete) issues.push("complete legal corpus coverage is not established by a retrieved selection");
  // Subject, scope and citation identifiers are already matched against the trusted snapshot.
  // Inspect authored text, not serialized technical IDs that can contain a 12-digit hash run.
  const publicTexts = [
    ...report.findings.flatMap(finding => [finding.id, finding.title, finding.explanation, ...finding.evidence.map(citation => citation.quote), ...finding.legal.map(citation => citation.quote)]),
    ...[report.summary, report.timeline, report.strengths, report.concerns, report.unknowns, report.contradictions, report.changes_since_previous].flatMap(section => section.map(item => item.text)),
    ...report.coverage.gaps,
  ];
  if (report.coverage.earliest_event_at !== null) {
    if (!dateRange(report.coverage.earliest_event_at)) issues.push("coverage contains an invalid earliest event date");
    publicTexts.push(report.coverage.earliest_event_at);
  }
  if (publicTexts.some(text => hasSensitiveData(text, context.scope.companyBins))) issues.push("public report exposes personal identifiers or contacts");
  // Only already-valid cited sources authorize reproduction; publication separately checks that evidence is public.
  const citedEvidenceIds = new Set(report.findings.flatMap(finding => finding.evidence.filter(citation => !validateEvidenceCitation(citation, context.evidence)).map(citation => citation.evidenceId)));
  const citedLegalIds = new Set(report.findings.flatMap(finding => finding.legal.filter(citation => !validateLegalCitation(citation, context.legalChunks)).map(citation => citation.chunkId)));
  const allowed = [
    ...context.evidence.filter(fragment => citedEvidenceIds.has(fragment.id)).map(fragment => fragment.text),
    ...context.legalChunks.filter(chunk => citedLegalIds.has(chunk.id)).map(chunk => chunk.text),
  ].map(text => text.replace(/\s+/gu, " "));
  // Entries can split in the middle of a word or at whitespace; neither boundary grants reproduction rights.
  const authoredTexts = [...publicTexts, publicTexts.join(" "), publicTexts.join("")].map(text => text.replace(/\s+/gu, " "));
  for (const reading of context.readingContexts) {
    const original = reading.text.replace(/\s+/gu, " ");
    const copied = authoredTexts.some(authored => {
      for (let start = 0; start + 120 <= authored.length; start += 60) {
        const passage = authored.slice(start, start + 120);
        // A report-field separator beside a permitted excerpt is not private source wording.
        if (original.includes(passage) && !allowed.some(quote => quote.includes(passage.trim()))) return true;
      }
      return false;
    });
    if (copied) issues.push("public report reproduces non-public source reading text");
  }
  if (issues.length) throw new ReportValidationError(issues);
  return report;
}
