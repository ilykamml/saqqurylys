import { createHash } from 'node:crypto';
import type { Material, Project, ProjectPart, RiskAssessment as DomainRiskAssessment } from '../../../packages/domain/src/index.js';
import type { ProjectOverview } from '../../../packages/analysis-contracts/src/project-overview.js';
import type { MicroAnalysisState } from '../../collector/src/micro-analysis.js';
import type { HubResult } from '../../collector/src/micro-search-hub.js';
import type { ProjectPdfImage, ProjectPdfSnapshot } from '../../web/lib/project-pdf.js';
const sectionTitles: Record<string, string> = {
  passport: 'Паспорт проекта', parts: 'Очереди и корпуса', terms: 'Сроки', documents: 'Документы',
  progress: 'Ход строительства', news: 'Новости', risks: 'Риски', contradictions: 'Противоречия', unknowns: 'Неизвестно',
};
const privateId = (kind: string, runId: string, ...parts: string[]) =>
  `private-${kind}:${createHash('sha256').update([runId, ...parts].join('\0')).digest('hex')}`;
const emptyReport = { status: 'missing' as const, lastError: null, report: null, history: [] };

/** Builds the existing A4 renderer DTO from private hub records; it makes no production-domain writes. */
export function buildMicroPdfSnapshot(
  state: MicroAnalysisState,
  hub: HubResult,
  origin: string,
  images: readonly ProjectPdfImage[] = [],
): ProjectPdfSnapshot {
  const identityKey = hub.identity.canonicalKey ?? hub.runId;
  const identity = hub.identity.status === 'resolved' && hub.identity.candidates.length === 1 ? hub.identity.candidates[0]! : null;
  const riskSource = state.validatedRisk.assessment;
  const boundProjectId = state.validatedRisk.scope.projectId
    ?? state.materials.find(item => item.bindingVerified && item.scope.projectId)?.scope.projectId;
  const projectId = boundProjectId ?? privateId('project', hub.runId, identityKey);
  const sourceMaterials: Material[] = [];
  const sourceByEvidence = new Map<string, { material: Material; versionId: string; item: MicroAnalysisState['materials'][number] }>();
  const capturedAt = state.latestAt || hub.checkpointAt;

  for (const item of state.materials) {
    const evidenceByRawHash = new Map<string, typeof item.evidence[number]>();
    for (const evidence of item.evidence) if (!evidenceByRawHash.has(evidence.rawHash)) evidenceByRawHash.set(evidence.rawHash, evidence);
    for (const [rawHash] of evidenceByRawHash) {
      const versionId = privateId('material-version', hub.runId, item.materialId, item.inputKey, rawHash);
      const publishedAt = item.source.publishedAt;
      const material: Material = {
        id: item.materialId, title: item.source.title, kind: 'observation', sourceId: privateId('source', hub.runId, item.sourceVersionId),
        sourceName: item.attribution, url: item.evidence.find(evidence => evidence.rawHash === rawHash)?.sourceUrl ?? null,
        author: item.source.author, language: 'unknown', rights: 'restricted',
        versions: [{ id: versionId, sourceVersionId: item.sourceVersionId, version: 1, title: item.source.title,
          text: item.evidence.filter(evidence => evidence.rawHash === rawHash).map(evidence => evidence.quote).join('\n'),
          extractionVersion: 'micro-analysis-projection', extractionStatus: item.digest ? 'ready' : 'partial',
          fragments: item.evidence.filter(evidence => evidence.rawHash === rawHash).map(evidence => ({ id: evidence.ref, materialId: item.materialId,
            sourceVersionId: item.sourceVersionId, extractionVersion: 'micro-analysis-projection', page: null, locator: evidence.locator,
            text: evidence.quote, public: false })),
          createdAt: item.timing.finishedAt ?? capturedAt,
          sourceCreatedAt: { value: null, precision: 'unknown', provenance: 'not provided' },
          publishedAt: { value: publishedAt, precision: publishedAt ? (publishedAt.includes('T') ? 'instant' : 'day') : 'unknown', provenance: publishedAt ? 'source capture' : 'not provided' },
          fetchedAt: item.timing.finishedAt ?? capturedAt, storageKey: item.inputStoredKey, publicStorageKey: null,
          contentType: 'text/plain', rawHash, significantHash: rawHash, terms: [] }],
        currentVersionId: versionId, links: [], report: emptyReport, timeline: [], synthetic: false, dataset: 'production',
        originalPublicationId: null, repostIds: [], metadata: { privateHubRunId: hub.runId, captureHashes: [...new Set(item.evidence.filter(evidence => evidence.rawHash === rawHash).map(evidence => evidence.captureHash))] },
      };
      sourceMaterials.push(material);
      for (const evidence of item.evidence.filter(evidence => evidence.rawHash === rawHash))
        sourceByEvidence.set(evidence.ref, { material, versionId, item });
    }
  }

  const risk: DomainRiskAssessment | null = riskSource && boundProjectId !== null && boundProjectId !== undefined && boundProjectId === projectId
    && state.validatedRisk.factors.length > 0
    && state.validatedRisk.factors.every(fact => (fact.verifiedBy === 'deterministic' || fact.verifiedBy === 'human')
      && fact.scope.projectId === projectId && fact.evidence.length > 0 && fact.evidence.every(citation => sourceByEvidence.has(citation.evidenceId)))
    ? {
      id: privateId('risk-assessment', hub.runId, projectId, riskSource.rulesVersion), rulesVersion: riskSource.rulesVersion,
      score: riskSource.score, zone: riskSource.zone, unknownCount: riskSource.unknownFactors.length, calculatedAt: capturedAt,
      scope: { projectId, partIds: state.validatedRisk.scope.partIds },
      factors: riskSource.factors.map(factor => ({ code: factor.id, weight: factor.weight,
        state: factor.state === 'confirmed' ? 'confirmed' : factor.state === 'not_confirmed' ? 'refuted' : 'unknown',
        explanation: factor.explanation, evidenceIds: factor.evidence.map(citation => citation.evidenceId) })),
    } : null;

  const report = state.report;
  const overview: ProjectOverview | null = report ? {
    fingerprint: privateId('report', hub.runId, String(report.version), String(report.inputRevision)), policyVersion: 'micro-report-private',
    generatedAt: report.asOf, model: 'gpt-6-luna', usage: report.usage,
    sections: Object.entries(report.sections).flatMap(([section, claims]) => claims?.length ? [{ title: sectionTitles[section] ?? section, claims: claims.map(claim => ({
      text: claim.text,
      sources: claim.references.flatMap(reference => {
        const source = sourceByEvidence.get(reference);
        if (!source || !source.item.bindingVerified || source.item.scope.projectId !== projectId) return [];
        return [{ reference, materialId: source.material.id, materialVersionId: source.versionId,
          sourceVersionId: source.material.versions[0]!.sourceVersionId, title: source.item.source.title, sourceName: source.item.attribution,
          scope: { type: 'project' as const, id: projectId, partIds: source.item.scope.partIds }, attribution: source.item.attribution,
          text: source.item.evidence.find(evidence => evidence.ref === reference)!.quote,
          evidence: [{ page: null, locator: source.item.evidence.find(evidence => evidence.ref === reference)!.locator,
            text: source.item.evidence.find(evidence => evidence.ref === reference)!.quote }], kind: 'source_claim' as const,
          sourceUrl: source.item.evidence.find(evidence => evidence.ref === reference)!.sourceUrl,
          rawHash: source.item.evidence.find(evidence => evidence.ref === reference)!.rawHash,
          captureHash: source.item.evidence.find(evidence => evidence.ref === reference)!.captureHash }];
      }),
    })) }] : []),
    contradictions: [], unknowns: [...report.pending, ...(report.sections.unknowns?.map(claim => claim.text) ?? []),
      ...(!projectId || !state.materials.some(item => item.bindingVerified && item.scope.projectId === projectId) ? ['Производственная привязка объекта не установлена.'] : [])],
    gaps: [...hub.limitations],
  } : null;
  const partIds = [...new Set(state.materials.filter(item => item.bindingVerified && item.scope.projectId === projectId).flatMap(item => item.scope.partIds))];
  const parts: ProjectPart[] = partIds.map(partId => {
    const building = hub.buildings.find(item => privateId('part', hub.runId, item.key) === partId);
    return { id: partId, name: building?.label ?? '', stage: 'unknown', deadlines: [], bases: [], geometries: [] };
  });
  const companyName = hub.materials.flatMap(material => material.observations).find(observation =>
    ['developer', 'authorized_company'].includes(observation.field)
    && typeof observation.value === 'string' && observation.proof.length > 0
    && observation.scope.kind === 'project' && observation.scope.identityKey === identityKey)?.value;
  const projectName = identity?.fullName ?? hub.identity.requested.name;
  const city = identity?.city || hub.identity.requested.city;
  const project: Project = {
    id: projectId, name: projectName, formerNames: [], address: identity?.address ?? '', regionId: '', cityId: '', city,
    stage: 'unknown', companyId: null, companyName: typeof companyName === 'string' ? companyName : '', score: risk?.score ?? null, zone: risk?.zone ?? null,
    unknownCount: risk?.unknownCount ?? overview?.unknowns.length ?? 1, highlights: [], reportAt: report?.asOf ?? null,
    updateStatus: report ? 'ready' : 'missing', point: null, basisKinds: [], dataAvailability: 'partial',
    synthetic: false, dataset: 'production', overview, overviewInputFingerprint: overview?.fingerprint,
    description: 'Проверочный сбор.', parts, participants: [], geometries: [], deadlines: [], bases: [],
    materialIds: sourceMaterials.map(material => material.id), timeline: [], report: emptyReport, risk,
    sourceUrls: [...new Set(state.materials.flatMap(item => item.evidence.map(evidence => evidence.sourceUrl)))],
    identityStatus: 'needs_review', redirectedTo: null, createdAt: hub.startedAt, updatedAt: capturedAt,
  };
  const exportDate = new Date().toISOString();
  return { project, materials: sourceMaterials, images: [...images], origin, capturedAt, reportStamp: {
    exportId: privateId('pdf-export', hub.runId, exportDate), exportDate,
    report: report ? { id: privateId('report', hub.runId, String(report.version)), version: report.version, generatedAt: report.asOf } : null,
    authorName: 'Проверочный запуск', authorRole: 'analyst',
  } };
}
