import type { ReportBody, ReportVersion } from '../../domain/src/index.js';
import type { StoreState } from './state.js';

export interface ReportProjectionSource {
  unknowns?: ReportBody['unknowns'] | null;
  findings?: { id: string; scope: { projectId: string | null } }[] | null;
}

/** Restore immutable analysis links/scopes and canonicalize legacy strings only in the read projection. */
export function projectReport(report: ReportVersion, analysis: ReportProjectionSource | null | undefined): ReportVersion {
  const scopes = analysis?.findings ? new Map(analysis.findings.map(finding => [finding.id, finding.scope])) : null;
  let changedScopes = false;
  const findings = report.body.findings.map(finding => {
    const saved = scopes?.get(finding.id);
    const projectId = saved ? saved.projectId : finding.projectId === undefined ? finding.subject.type === 'project' ? finding.subject.id : null : finding.projectId;
    if (projectId === finding.projectId) return finding;
    changedScopes = true;
    return { ...finding, projectId };
  });
  const unknowns = analysis?.unknowns ?? (report.body.unknowns.some(statement => typeof statement === 'string')
    ? report.body.unknowns.map(statement => typeof statement === 'string' ? { text: statement, finding_ids: [] } : statement)
    : report.body.unknowns);
  if (!changedScopes && unknowns === report.body.unknowns) return report;
  return { ...report, body: { ...report.body, findings: changedScopes ? findings : report.body.findings, unknowns } };
}

export function projectStateReports(state: Pick<StoreState, 'reportArchive' | 'analysisBodies' | 'projects' | 'companies' | 'materials'>): void {
  state.reportArchive = state.reportArchive.map(report => projectReport(report, state.analysisBodies[report.id]));
  for (const entity of [...state.projects, ...state.companies, ...state.materials]) {
    const report = entity.report.report;
    if (report) entity.report.report = projectReport(report, state.analysisBodies[report.id]);
  }
}
