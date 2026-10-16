import type { ReportBody, ReportVersion } from '../../domain/src/index.js';
import { MAX_ARTICLE_QUOTATION_CHARACTERS } from '../../analysis-contracts/src/types.js';
import type { StoreState } from './state.js';

export interface ReportProjectionSource {
  unknowns?: ReportBody['unknowns'] | null;
  source_facts?: ReportBody['sourceFacts'] | null;
  findings?: { id: string; scope: { projectId: string | null }; evidence?: ReportBody['findings'][number]['evidenceCitations'] }[] | null;
}

/** Restore immutable analysis links/scopes and canonicalize legacy strings only in the read projection. */
export function projectReport(report: ReportVersion, analysis: ReportProjectionSource | null | undefined): ReportVersion {
  const savedFindings = analysis?.findings ? new Map(analysis.findings.map(finding => [finding.id, finding])) : null;
  let changedScopes = false;
  const findings = report.body.findings.map(finding => {
    const saved = savedFindings?.get(finding.id);
    const projectId = saved ? saved.scope.projectId : finding.projectId === undefined ? finding.subject.type === 'project' ? finding.subject.id : null : finding.projectId;
    const citations = (saved?.evidence ?? finding.evidenceCitations)?.filter(citation => citation.quote.length <= MAX_ARTICLE_QUOTATION_CHARACTERS);
    if (projectId === finding.projectId && JSON.stringify(citations) === JSON.stringify(finding.evidenceCitations)) return finding;
    changedScopes = true;
    return { ...finding, projectId, ...(citations ? { evidenceCitations: citations.map(citation => ({ ...citation })) } : {}) };
  });
  const unknowns = analysis?.unknowns ?? (report.body.unknowns.some(statement => typeof statement === 'string')
    ? report.body.unknowns.map(statement => typeof statement === 'string' ? { text: statement, finding_ids: [] } : statement)
    : report.body.unknowns);
  const sourceFacts = analysis?.source_facts ?? report.body.sourceFacts;
  const changedFacts = JSON.stringify(sourceFacts) !== JSON.stringify(report.body.sourceFacts);
  if (!changedScopes && !changedFacts && unknowns === report.body.unknowns) return report;
  return { ...report, body: { ...report.body, findings: changedScopes ? findings : report.body.findings, unknowns,
    ...(changedFacts ? { sourceFacts: structuredClone(sourceFacts) } : {}) } };
}

export function projectStateReports(state: Pick<StoreState, 'reportArchive' | 'analysisBodies' | 'projects' | 'companies' | 'materials'>): void {
  state.reportArchive = state.reportArchive.map(report => projectReport(report, state.analysisBodies[report.id]));
  for (const entity of [...state.projects, ...state.companies, ...state.materials]) {
    const report = entity.report.report;
    if (report) entity.report.report = projectReport(report, state.analysisBodies[report.id]);
  }
}
