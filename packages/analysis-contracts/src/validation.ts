import { reportSchema } from "./schema.js";
import type { AnalysisContext, AnalysisReport, AnalysisScope, ArticleQuotationSelection, EvidenceCitation, EvidenceFragment, Finding, LegalChunk, LegalCitation, ReportNarrative, SourceReadingContext, Subject } from "./types.js";

/** Snapshot values are JSON; object key order is not part of their meaning. */
function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((value, index) => sameJsonValue(value, right[index]));
  if (Array.isArray(right)) return false;
  const leftObject = left as Record<string, unknown>;
  const rightObject = right as Record<string, unknown>;
  const keys = Object.keys(leftObject);
  return keys.length === Object.keys(rightObject).length && keys.every(key => Object.hasOwn(rightObject, key) && sameJsonValue(leftObject[key], rightObject[key]));
}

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
/** Shared by generation and publication: narrower identities never broaden a source's claims. */
export function sourceScopeIssues(scope: AnalysisScope, source: AnalysisContext["sourceVersions"][number]): string[] {
  const verified = source.scope.projectId === null && scope.projectId !== null && source.subjects.some(subject => subject.type === "project" && subject.id === scope.projectId)
    ? { ...source.scope, projectId: scope.projectId } : source.scope;
  const issues: string[] = [];
  if (!scopeWithin(scope, verified)) issues.push("source does not support the asserted block or company scope");
  if (source.scope.partIds.length && !scope.partIds.length) issues.push("block evidence generalized to the whole project");
  if (source.scope.companyBins.length && !scope.companyBins.length) issues.push("legal-entity evidence generalized to the entire brand");
  if (source.scope.projectId && scope.projectId === null) issues.push("project-specific evidence generalized to the entire company");
  return issues;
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
  if (isOperationalReportText(`${finding.title}\n${finding.explanation}`)) issues.push(`${prefix}: technical request status is not a substantive finding`);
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
    if (source) for (const issue of sourceScopeIssues(finding.scope, source)) issues.push(`${prefix}: ${issue}`);
  }
  for (const citation of finding.legal) {
    const error = validateLegalCitation(citation, context.legalChunks);
    if (error) issues.push(`${prefix}: ${error}`);
    if (!finding.event_at || finding.event_at !== citation.applicableAt) issues.push(`${prefix}: legal applicability must use the finding's established event date`);
  }
  if (finding.legal_conclusion && (finding.legal.length === 0 || finding.evidence.length === 0 || !finding.event_at)) issues.push(`${prefix}: legal conclusion requires material evidence, event date and applicable legal text`);
}
export function redactSensitiveText(text: string, companyBins: readonly string[]): string {
  return text.replace(/(?<!\d)\d{12}(?!\d)/g, (value) => companyBins.includes(value) ? value : "█".repeat(value.length))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, (value) => "█".repeat(value.length))
    .replace(/(?:\+7|8)[ ()-]*\d{3}[ ()-]*\d{3}[ ()-]*\d{2}[ ()-]*\d{2}(?!\d)/g, (value) => "█".repeat(value.length));
}
/** Machine payloads and parser locators are never quotations from an article. */
export function isTechnicalSourceText(text: string): boolean {
  return /^\s*[\[{]/u.test(text) || /<\/?[a-z][\w:-]*(?:\s[^<>]*)?>/iu.test(text)
    || /(?:^|\n)\s*(?:json:|html:|text:offset:|window\.\w+\s*=|(?:GET|POST)\s+https?:)/iu.test(text)
    || /(?:^|\n)\s*["'][^"'\n]+["']\s*:/u.test(text);
}

/** Transport success describes collection, not a building, company or legal advantage. */
export function isOperationalReportText(text: string): boolean {
  return /\bHTTP(?:\/[\d.]+)?\s+2\d\d\b|(?:код|статус)\s+(?:ответа|запроса|API|HTTP|результата(?:\s+проверки)?)\s*[:=—-]?\s*[«"']?(?:2\d\d|0+|1(?!\d)|ok\b|success\b)|\b(?:code|status|success)\b\s*["']?\s*[:=]\s*["']?(?:2\d\d|0+|1(?!\d)|true\b|ok\b|success\b)|успешн[\p{L}]*\s+(?:(?:обработк|выполнен)[\p{L}]*\s+)?(?:API[- ]?)?(?:запрос|ответ)|запрос[\p{L}\s]{0,50}(?:успешно|выполнен\s+без\s+ошибок)/iu.test(text);
}

/** Exact UTF-16 lineage and privacy are checked against the full original, before any clipping. */
export function articleQuotationSpan(selection: ArticleQuotationSelection, reading: SourceReadingContext, companyBins: readonly string[]): { start: number; end: number } {
  if (!reading.quotationPolicy || selection.materialId !== reading.materialId || selection.materialVersionId !== reading.materialVersionId
    || selection.sourceVersionId !== reading.sourceVersionId || selection.extractionVersion !== reading.extractionVersion || selection.contentHash !== reading.contentHash)
    throw new Error("Article quotation does not match its permitted source reading/version");
  const quote = selection.quote;
  if (quote !== quote.trim() || quote.length < 20 || quote.length > reading.quotationPolicy.maxCharacters || (quote.match(/\p{L}+/gu)?.length ?? 0) < 3)
    throw new Error("Article quotation must be a short supporting passage within the character limit");
  const start = reading.text.indexOf(quote);
  if (start < 0) throw new Error("Article quotation is not an exact match in the saved source reading");
  const end = start + quote.length;
  const paragraphStart = reading.text.lastIndexOf("\n\n", start);
  const paragraphEnd = reading.text.indexOf("\n\n", end);
  const paragraph = reading.text.slice(paragraphStart < 0 ? 0 : paragraphStart + 2, paragraphEnd < 0 ? reading.text.length : paragraphEnd);
  if (isTechnicalSourceText(reading.text) || isTechnicalSourceText(paragraph) || isTechnicalSourceText(quote) || /https?:\/\/|█/iu.test(quote))
    throw new Error("Technical structured data is not an article quotation");
  if (redactSensitiveText(reading.text, companyBins).slice(start, end) !== quote || redactSensitiveText(quote, companyBins) !== quote)
    throw new Error("Article quotation includes non-public personal data");
  return { start, end };
}

/** Only current, exactly cited input establishes that an aggregate has facts to retain. */
export function hasReportableFacts(context: AnalysisContext): boolean {
  if (context.sourceFacts?.length) return true;
  const citedFinding = (report: AnalysisReport) => report.findings.some(finding => finding.type !== "uncertainty"
    && finding.evidence.length > 0 && finding.evidence.every(citation => !validateEvidenceCitation(citation, context.evidence)));
  return context.materialReports.some(citedFinding) || !!context.projectReports?.some(citedFinding);
}

/** Abstention needs a concrete explanation; known facts cannot disappear behind an empty success. */
export function reportContentIssues(report: ReportNarrative, context: AnalysisContext): string[] {
  const issues: string[] = [];
  const hasSummary = report.summary.some(statement => statement.text.trim());
  const hasGap = report.coverage.gaps.some(gap => gap.trim());
  if (hasReportableFacts(context) && !report.findings.some(finding => finding.type !== "uncertainty" && finding.evidence.length))
    issues.push("report omits available cited source facts");
  if (report.findings.length && !hasSummary) issues.push("report findings have no substantive summary");
  if (!report.findings.length && (!hasGap || report.coverage.extraction_complete))
    issues.push("report has no findings or explicit incomplete-data explanation");
  if (!report.coverage.extraction_complete && !hasGap && !report.unknowns.some(statement => statement.text.trim()))
    issues.push("incomplete extraction has no missing-data explanation");
  const checked = new Set(report.coverage.checked_source_version_ids);
  if (context.sourceVersions.length && !checked.size) issues.push("report does not identify checked sources");
  if (report.findings.some(finding => finding.evidence.some(citation => !checked.has(citation.sourceVersionId))))
    issues.push("cited source is missing from checked coverage");
  return issues;
}

/** All checks run before a single publication transaction. The model never authorizes publication itself. */
export function validateReport(value: unknown, context: AnalysisContext): AnalysisReport {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) throw new ReportValidationError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  const report = parsed.data as AnalysisReport;
  const issues: string[] = reportContentIssues(report, context);
  if (!sameSubject(report.subject, context.subject) || !sameScope(report.scope, context.scope)) issues.push("report subject or scope differs from the trusted snapshot");
  if (report.authored_fixture) issues.push("runner output may not masquerade as an authored demo fixture");
  const sourceIds = context.sourceVersions.map((entry) => entry.id).sort();
  if (JSON.stringify([...report.source_versions].sort()) !== JSON.stringify(sourceIds)) issues.push("report input versions differ from the immutable snapshot");
  if (report.observation_cutoff_at !== context.observationCutoffAt) issues.push("observation cutoff differs from the trusted snapshot");
  if (!sameJsonValue(report.source_facts ?? [], context.sourceFacts ?? [])) issues.push("source facts differ from the trusted machine snapshot");
  if (!sameJsonValue(report.registry_checks ?? [], context.registryChecks ?? [])) issues.push("registry checks differ from the trusted machine snapshot");
  for (const check of report.registry_checks ?? []) {
    if (check.state !== "not_checked" && (!check.provenance || !check.checkedAt)) issues.push("performed registry check has no immutable provenance");
    if (check.checkedAt && (!dateRange(check.checkedAt) || check.checkedAt > context.observationCutoffAt)) issues.push("registry check date exceeds the trusted snapshot");
  }
  for (const fact of report.source_facts ?? []) {
    const source = context.sourceVersions.find(source => source.id === fact.sourceVersionId && source.materialId === fact.materialId);
    if (!source || source.identityStatus !== "verified" || !sameScope(fact.scope, source.scope)) issues.push("source fact identity or scope differs from its selected version");
    const identifiers = ["cadastralId", "locationData.cadastral_number"].includes(fact.key) && /^[\d: -]+$/u.test(fact.value)
      ? [...context.scope.companyBins, fact.value] : context.scope.companyBins;
    if ([fact.value, ...fact.evidence.map(citation => citation.quote)].some(text => redactSensitiveText(text, identifiers) !== text)) issues.push("public source fact exposes personal identifiers or contacts");
    for (const citation of fact.evidence) {
      const error = validateEvidenceCitation(citation, context.evidence);
      const fragment = context.evidence.find(fragment => fragment.id === citation.evidenceId);
      if (error) issues.push(`source fact ${fact.key}: ${error}`);
      if (citation.sourceVersionId !== fact.sourceVersionId || fragment?.extractionVersion !== fact.extractionVersion) issues.push("source fact evidence differs from its selected extraction");
    }
  }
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
    for (const item of section) if (isOperationalReportText(item.text)) issues.push("technical request status is not a report conclusion or advantage");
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
  // The source-fact checks above bind these typed public parcel numbers to the
  // immutable, verified capture. They are not arbitrary 12-digit personal IDs.
  const publicIdentifiers = [...context.scope.companyBins, ...(context.sourceFacts ?? [])
    .filter(fact => ["cadastralId", "locationData.cadastral_number"].includes(fact.key) && /^[\d: -]+$/u.test(fact.value))
    .map(fact => fact.value)];
  if (publicTexts.some(text => redactSensitiveText(text, publicIdentifiers) !== text)) issues.push("public report exposes personal identifiers or contacts");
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
