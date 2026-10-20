import type { ReportBody, ReportVersion, Source } from '../../domain/src/index.js';
import { homeportalRegistryCheckSchema } from '../../analysis-contracts/src/schema.js';
import type { StoreState } from './state.js';

export interface ReportProjectionSource {
  unknowns?: ReportBody['unknowns'] | null;
  source_facts?: ReportBody['sourceFacts'] | null;
  registry_checks?: ReportBody['registryChecks'] | null;
  findings?: { id: string; scope: { projectId: string | null }; evidence?: ReportBody['findings'][number]['evidenceCitations'] }[] | null;
}


/** Restore immutable analysis links/scopes and canonicalize legacy strings only in the read projection. */
export function projectReport(report: ReportVersion, analysis: ReportProjectionSource | null | undefined, currentSources?: readonly Source[]): ReportVersion {
  const savedFindings = analysis?.findings ? new Map(analysis.findings.map(finding => [finding.id, finding])) : null;
  let changedScopes = false;
  const findings = report.body.findings.map(finding => {
    const saved = savedFindings?.get(finding.id);
    const projectId = saved ? saved.scope.projectId : finding.projectId === undefined ? finding.subject.type === 'project' ? finding.subject.id : null : finding.projectId;
    const citations = saved?.evidence ?? finding.evidenceCitations;
    if (projectId === finding.projectId && JSON.stringify(citations) === JSON.stringify(finding.evidenceCitations)) return finding;
    changedScopes = true;
    return { ...finding, projectId, ...(citations ? { evidenceCitations: citations.map(citation => ({ ...citation })) } : {}) };
  });
  const unknowns = analysis?.unknowns ?? (report.body.unknowns.some(statement => typeof statement === 'string')
    ? report.body.unknowns.map(statement => typeof statement === 'string' ? { text: statement, finding_ids: [] } : statement)
    : report.body.unknowns);
  const sourceFacts = analysis?.source_facts ?? report.body.sourceFacts;
  const changedFacts = JSON.stringify(sourceFacts) !== JSON.stringify(report.body.sourceFacts);
  const savedChecks = analysis?.registry_checks ?? report.body.registryChecks;
  const canPublishRegistryChecks = currentSources === undefined || currentSources.some(source =>
    source.id === 'homeportal-search' && source.adapterId === 'homeportal-search' && source.config.publicFacts === true);
  const registryChecks = canPublishRegistryChecks ? savedChecks?.map(check => homeportalRegistryCheckSchema.parse(check)) : undefined;
  const changedChecks = JSON.stringify(registryChecks) !== JSON.stringify(report.body.registryChecks);
  if (!changedScopes && !changedFacts && !changedChecks && unknowns === report.body.unknowns) return report;
  const body = { ...report.body, findings: changedScopes ? findings : report.body.findings, unknowns,
    ...(changedFacts ? { sourceFacts: structuredClone(sourceFacts) } : {}) };
  if (registryChecks === undefined) delete body.registryChecks;
  else if (changedChecks) body.registryChecks = structuredClone(registryChecks);
  return { ...report, body };
}

export function projectStateReports(state: Pick<StoreState, 'reportArchive' | 'analysisBodies' | 'projects' | 'companies' | 'materials'> & Partial<Pick<StoreState, 'sources'>>): void {
  state.reportArchive = state.reportArchive.map(report => projectReport(report, state.analysisBodies[report.id]));
  for (const entity of [...state.projects, ...state.companies, ...state.materials]) {
    const report = entity.report.report;
    if (report) entity.report.report = projectReport(report, state.analysisBodies[report.id]);
  }
}
