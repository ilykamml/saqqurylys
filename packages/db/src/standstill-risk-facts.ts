import { dateRange, sourceScopeIssues, validateEvidenceCitation } from '../../analysis-contracts/src/validation.js';
import type { AnalysisReport, AnalysisScope, EvidenceCitation, EvidenceFragment, SourceFact, SourceReadingContext, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import type { Project } from '../../domain/src/index.js';
import { selectedCommissioningClaims, type SelectedCommissioningClaim, type SelectedOfferSource } from './offer-facts.js';

const METHOD = 'selected_documented_standstill_v1';
type Observation = NonNullable<AnalysisReport['findings'][number]['constructionObservation']>;
type Claim = { observation: Observation; scope: AnalysisScope; publishedAt: string | null; findingId: string | null; reportVersion: string | null; materialId: string; materialVersionId: string; sourceVersionId: string; sourceUrl: string | null; extractionVersion: string; citations: EvidenceCitation[]; provenance?: SelectedCommissioningClaim['provenance'] };
const unique = (values: readonly string[]) => [...new Set(values)].sort();
const isDateAtOrBefore = (value: string, cutoff: string) => {
  const range = dateRange(value); const cutoffRange = dateRange(cutoff);
  return !!range && !!cutoffRange && range[1] <= cutoffRange[1];
};
const intersects = (left: AnalysisScope, right: AnalysisScope) => left.projectId === right.projectId &&
  (!left.partIds.length || !right.partIds.length || left.partIds.some(id => right.partIds.includes(id)));
const covers = (cover: AnalysisScope, target: AnalysisScope) => cover.projectId === target.projectId &&
  (!cover.partIds.length || target.partIds.length > 0 && target.partIds.every(id => cover.partIds.includes(id)));
const sameParts = (left: readonly string[], right: readonly string[]) => left.length === right.length && new Set(left).size === left.length && left.every(id => right.includes(id));

function admittedClaims(input: { selected: SelectedOfferSource[]; projects: Project[]; materialReports: AnalysisReport[]; evidence: EvidenceFragment[];
  readingContexts: SourceReadingContext[]; observationCutoffAt: string }): Claim[] {
  const cutoff = dateRange(input.observationCutoffAt);
  if (!cutoff) return [];
  const claims: Claim[] = [];
  for (const selected of input.selected) {
    const { material, version, source } = selected;
    const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
    const project = input.projects.find(item => item.id === source.scope.projectId && item.identityStatus === 'confirmed' && !item.redirectedTo);
    if (!project || links.length !== 1 || links[0]!.subject.id !== project.id || source.identityStatus !== 'verified' ||
      material.rights !== 'public' || source.materialId !== material.id || source.id !== version.sourceVersionId || material.currentVersionId !== version.id ||
      !sameParts(links[0]!.partIds, source.scope.partIds) || source.scope.partIds.some(id => !project.parts.some(part => part.id === id)) ||
      !['ready', 'partial'].includes(version.extractionStatus) || !['ready', 'partial'].includes(source.extractionStatus) ||
      !material.versions.some(candidate => candidate.id === version.id && candidate.sourceVersionId === source.id && candidate.extractionVersion === version.extractionVersion && candidate.text === version.text) ||
      !source.publishedAt || !isDateAtOrBefore(source.publishedAt, input.observationCutoffAt)) continue;
    const reading = input.readingContexts.find(candidate => {
      if (candidate.materialId !== material.id || candidate.materialVersionId !== version.id || candidate.sourceVersionId !== source.id) return false;
      const stored = version.metadata?.analysisInput;
      if (!stored || typeof stored !== 'object' || Array.isArray(stored) ||
        !('sourceVersionId' in stored) || stored.sourceVersionId !== source.id ||
        !('rawHash' in stored) || stored.rawHash !== version.rawHash ||
        !('significantHash' in stored) || stored.significantHash !== version.significantHash ||
        !('extractionVersion' in stored) || stored.extractionVersion !== candidate.extractionVersion ||
        !('contentHash' in stored) || stored.contentHash !== candidate.contentHash ||
        !/^[a-f0-9]{64}$/u.test(candidate.contentHash)) return false;
      const suffix = `:private-reading-1:${candidate.contentHash}`;
      return version.extractionVersion.startsWith(`${candidate.extractionVersion}:`) && version.extractionVersion.endsWith(suffix);
    });
    const publicFragments = material.versions.flatMap(candidate => {
      const binding = candidate.metadata?.publicQuotation;
      const selectedQuotation = !!reading && typeof binding === 'object' && binding !== null && !Array.isArray(binding) &&
        'materialVersionId' in binding && binding.materialVersionId === version.id &&
        'sourceVersionId' in binding && binding.sourceVersionId === source.id &&
        'contentHash' in binding && binding.contentHash === reading.contentHash &&
        'extractionVersion' in binding && binding.extractionVersion === reading.extractionVersion &&
        candidate.rawHash === version.rawHash && candidate.significantHash === version.significantHash;
      return candidate.fragments.filter(fragment => fragment.public && fragment.sourceVersionId === source.id &&
        (candidate.id === version.id && candidate.extractionVersion === version.extractionVersion ||
          selectedQuotation && fragment.origin === 'article_quotation'));
    });
    const selectedEvidence = input.evidence.filter(fragment => fragment.materialId === material.id && fragment.sourceVersionId === source.id &&
      publicFragments.some(original => original.id === fragment.id && original.materialId === fragment.materialId &&
        original.sourceVersionId === fragment.sourceVersionId && original.extractionVersion === fragment.extractionVersion &&
        original.locator === fragment.locator && original.text === fragment.text));
    if (!selectedEvidence.length) continue;
    for (const report of input.materialReports.filter(candidate => candidate.subject.type === 'material' && candidate.subject.id === material.id && candidate.source_versions.includes(source.id))) {
      for (const finding of report.findings) {
        const observation = finding.constructionObservation;
        if (!observation || finding.type === 'analysis_inference' || finding.type === 'uncertainty' ||
          finding.subject.type !== 'material' || finding.subject.id !== material.id ||
          finding.scope.projectId !== project.id || sourceScopeIssues(finding.scope, source).length ||
          observation.temporal !== 'current_at_source_date' || !observation.materialityBasis.trim() || !finding.evidence.length) continue;
        if (observation.extent === 'whole_project' && (source.scope.partIds.length || finding.scope.partIds.length) ||
          observation.extent === 'part_set' && !finding.scope.partIds.length ||
          observation.extent === 'unqualified' && !finding.scope.partIds.length) continue;
        const citations = finding.evidence;
        if (citations.some(citation => validateEvidenceCitation(citation, selectedEvidence) ||
          !selectedEvidence.some(fragment => fragment.id === citation.evidenceId && fragment.sourceVersionId === source.id))) continue;
        claims.push({ observation, scope: { ...finding.scope, partIds: unique(finding.scope.partIds), companyBins: [] }, publishedAt: source.publishedAt,
          findingId: finding.id, reportVersion: report.analysis_version, materialId: material.id, materialVersionId: version.id,
          sourceVersionId: source.id, sourceUrl: source.sourceUrl, extractionVersion: version.extractionVersion, citations });
      }
    }
  }
  return claims;
}

function admittedCommissioningClaims(input: { selected: SelectedOfferSource[]; projects: Project[]; evidence: EvidenceFragment[];
  sourceFacts: SourceFact[]; readingContexts: SourceReadingContext[]; observationCutoffAt: string }): Claim[] {
  return selectedCommissioningClaims(input).flatMap((claim): Claim[] => {
    const selected = input.selected.find(item => item.material.id === claim.materialId && item.version.id === claim.materialVersionId &&
      item.source.id === claim.sourceVersionId);
    if (!selected || !claim.scope.projectId || claim.publishedAt && dateRange(claim.publishedAt) &&
      !isDateAtOrBefore(claim.publishedAt, input.observationCutoffAt)) return [];
    return [{
      observation: { state: 'commissioned', temporal: 'current_at_source_date', extent: claim.scope.partIds.length ? 'part_set' : 'whole_project', materialityBasis: '' },
      scope: { ...claim.scope, partIds: unique(claim.scope.partIds), companyBins: [] }, publishedAt: claim.publishedAt,
      findingId: null, reportVersion: null, materialId: claim.materialId, materialVersionId: claim.materialVersionId,
      sourceVersionId: claim.sourceVersionId, sourceUrl: claim.sourceUrl, extractionVersion: selected.version.extractionVersion,
      citations: claim.evidence, provenance: claim.provenance,
    }];
  });
}

/** Derive dated standstill only from exact, selected, publicly admitted material-report evidence. */
export function deriveSelectedStandstillFactors(input: { selected: SelectedOfferSource[]; projects: Project[]; materialReports: AnalysisReport[];
  evidence: EvidenceFragment[]; sourceFacts: SourceFact[]; readingContexts: SourceReadingContext[]; observationCutoffAt: string }): VerifiedRiskFact[] {
  // Only these selected captures and admitted report citations are inputs; snapshots are never read from mutable material state.
  const claims = [...admittedClaims(input), ...admittedCommissioningClaims(input)];
  const positive = claims.filter((claim): claim is Claim & { publishedAt: string } =>
    claim.observation.state === 'ongoing_standstill' && !!claim.publishedAt && !!dateRange(claim.publishedAt));
  const counter = claims.filter(claim => claim.observation.state === 'works_in_progress' || claim.observation.state === 'commissioned');
  const active: Claim[] = [];
  for (const claim of positive) {
    const claimRange = dateRange(claim.publishedAt)!;
    const counters = counter.filter(candidate => {
      const range = candidate.publishedAt ? dateRange(candidate.publishedAt) : null;
      return candidate.scope.projectId === claim.scope.projectId && intersects(candidate.scope, claim.scope) && (!range || range[1] >= claimRange[0]);
    });
    const newer = counters.filter(candidate => {
      const range = candidate.publishedAt ? dateRange(candidate.publishedAt) : null;
      return !!range && range[0] > claimRange[1];
    });
    const disputed = counters.filter(candidate => {
      const range = candidate.publishedAt ? dateRange(candidate.publishedAt) : null;
      return !range || !newer.includes(candidate);
    });
    if (!claim.scope.partIds.length) {
      if (newer.some(candidate => !candidate.scope.partIds.length && covers(candidate.scope, claim.scope)) ||
        disputed.some(candidate => !candidate.scope.partIds.length && covers(candidate.scope, claim.scope))) continue;
      active.push(claim);
      continue;
    }
    const removed = new Set([
      ...newer.flatMap(candidate => candidate.scope.partIds.length ? candidate.scope.partIds.filter(id => claim.scope.partIds.includes(id)) : claim.scope.partIds),
      ...disputed.flatMap(candidate => candidate.scope.partIds.length ? candidate.scope.partIds.filter(id => claim.scope.partIds.includes(id)) : claim.scope.partIds),
    ]);
    const remaining = claim.scope.partIds.filter(id => !removed.has(id));
    if (!remaining.length) continue;
    active.push({ ...claim, scope: { ...claim.scope, partIds: remaining } });
  }
  if (!active.length) return [];
  const projectId = active[0]!.scope.projectId!;
  const hasWholeScope = active.some(claim => !claim.scope.partIds.length);
  const partIds = unique(active.flatMap(claim => claim.scope.partIds));
  const scope: AnalysisScope = { projectId, partIds: hasWholeScope ? [] : partIds, companyBins: [] };
  const relevantCounters = counter.filter(candidate => positive.some(claim => {
    const range = candidate.publishedAt ? dateRange(candidate.publishedAt) : null;
    return candidate.scope.projectId === claim.scope.projectId && intersects(candidate.scope, claim.scope) &&
      (!range || range[1] >= dateRange(claim.publishedAt)![0]);
  }));
  const citations = [...new Map([...active, ...relevantCounters].flatMap(claim => claim.citations)
    .map(citation => [JSON.stringify(citation), citation])).values()];
  const basis = [...new Set(active.map(claim => claim.observation.materialityBasis.trim()))].join('; ');
  const lineages = active.map(claim => ({ reportAnalysisVersion: claim.reportVersion, findingId: claim.findingId, materialId: claim.materialId,
    materialVersionId: claim.materialVersionId, sourceVersionId: claim.sourceVersionId, sourceUrl: claim.sourceUrl,
    extractionVersion: claim.extractionVersion, publishedAt: claim.publishedAt, state: claim.observation.state,
    extent: claim.observation.extent, scope: claim.scope, citations: claim.citations }));
  const counterNotes = relevantCounters.map(item => `${item.observation.state} ${item.scope.partIds.length ? item.scope.partIds.join(',') : 'whole project'}; дата публикации ${item.publishedAt ?? 'не установлена'}`);
  const dates = active.map(claim => claim.publishedAt).join(', ');
  const counterExplanation = !counterNotes.length ? '' : hasWholeScope
    ? ` По отдельным частям проекта сообщены продолжающиеся работы или ввод (${counterNotes.join('; ')}); они не отменяют датированное сообщение об объёме всего проекта, но оно не подтверждает состояние всего проекта на дату получения материалов.`
    : ` Пересекающиеся сведения о продолжающихся работах или вводе: ${counterNotes.join('; ')}; спорный объём исключён из подтверждённого standstill.`;
  const explanation = `Источники сообщили о standstill по указанному объёму на даты публикации ${dates}; это даты сообщений источников, не осмотр на дату получения материалов. Основание существенности: ${basis}.${counterExplanation}`;
  return [{ factor: 'R6', state: 'confirmed', evidence: citations, scope, explanation, verifiedBy: 'deterministic', criterion: 'documented_material_delay_or_idle',
    details: { verificationMethod: METHOD, temporal: 'current_at_source_date', observationAt: active.map(claim => claim.publishedAt).sort().at(-1),
      extent: hasWholeScope ? 'whole_project' : 'part_set', materialityBasis: basis, lineage: [...lineages,
        ...relevantCounters.map(item => ({ reportAnalysisVersion: item.reportVersion, findingId: item.findingId, materialId: item.materialId,
          materialVersionId: item.materialVersionId, sourceVersionId: item.sourceVersionId, sourceUrl: item.sourceUrl,
          extractionVersion: item.extractionVersion, publishedAt: item.publishedAt, state: item.observation.state,
          scope: item.scope, citations: item.citations }))] } }];
}
