import { deriveVerifiedCollectiveAppealFactors, inferCollectiveAppealOrigin, selectCollectiveAppealQuotations } from '../../analysis-contracts/src/collective-appeal-factors.js';
import { MAX_ARTICLE_QUOTATION_CHARACTERS, type ArticleQuotationSelection, type EvidenceFragment, type SourceReadingContext, type SourceVersionInput, type VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import type { Material, MaterialVersion, Project } from '../../domain/src/index.js';

/** Uses only the caller's selected, rights-admitted captures. No storage reads or publication occur here. */
export function deriveSelectedCollectiveAppealEvidence(input: {
  selected: { material: Material; version: MaterialVersion; source: SourceVersionInput }[];
  projects: Project[];
  readingContexts: SourceReadingContext[];
  evidence: EvidenceFragment[];
}): { facts: VerifiedRiskFact[]; selections: ArticleQuotationSelection[] } {
  const facts: VerifiedRiskFact[] = [];
  const selections: ArticleQuotationSelection[] = [];
  const seen = new Set<string>();
  const selected = [...input.selected].sort((left, right) => left.material.id.localeCompare(right.material.id)
    || left.version.id.localeCompare(right.version.id) || left.source.id.localeCompare(right.source.id));
  for (const { material, version, source } of selected) {
    const key = JSON.stringify([material.id, version.id, source.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (material.rights !== 'public' || material.metadata.aiUsePermitted === false || material.metadata.supersededByMaterialId
      || version.metadata?.aiUsePermitted === false || version.metadata?.publicQuotation
      || source.materialId !== material.id || source.id !== version.sourceVersionId || source.kind !== material.kind
      || source.identityStatus !== 'verified' || !['ready', 'partial'].includes(version.extractionStatus)
      || source.extractionStatus !== version.extractionStatus) continue;
    // An ingestion-created public copy retains its original identity and is not a publisher repost.
    if (material.originalPublicationId && material.metadata.originalMaterialId !== material.originalPublicationId) continue;
    const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
    if (links.length !== 1) continue;
    const link = links[0]!;
    const project = input.projects.find(project => project.id === link.subject.id && project.identityStatus === 'confirmed' && !project.redirectedTo);
    if (!project || source.scope.projectId !== project.id || !source.subjects.some(subject => subject.type === 'project' && subject.id === project.id)) continue;
    const partIds = [...new Set(link.partIds)].sort();
    const parts = partIds.map(id => project.parts.find(part => part.id === id));
    if (parts.some(part => !part?.name.trim())) continue;
    const reading = input.readingContexts.find(reading => reading.materialId === material.id && reading.materialVersionId === version.id && reading.sourceVersionId === source.id);
    const publicIds = new Set(version.fragments.filter(fragment => fragment.public && fragment.materialId === material.id
      && fragment.sourceVersionId === source.id && fragment.extractionVersion === version.extractionVersion).map(fragment => fragment.id));
    const fragments = input.evidence.filter(fragment => fragment.materialId === material.id && fragment.sourceVersionId === source.id
      && (fragment.origin === 'article_quotation' || fragment.extractionVersion === version.extractionVersion && publicIds.has(fragment.id)));
    const origin = inferCollectiveAppealOrigin({ source, reading, fragments });
    if (!origin) continue;
    const leaf = {
      subject: { bindingVerified: true, projectNames: [project.name, ...new Set(project.formerNames)].filter(name => name.trim()),
        partNames: parts.map(part => part!.name), scope: { projectId: project.id, partIds, companyBins: [...new Set(source.scope.companyBins)].sort() } },
      source, materialVersionId: version.id, extractionVersion: version.extractionVersion, origin,
    };
    facts.push(...deriveVerifiedCollectiveAppealFactors({ ...leaf, reading, fragments }));
    if (reading?.quotationPolicy) {
      // A stable candidate plan is not a fresh grant. The side-effecting pipeline checks the REAL remaining
      // allowance before publication; existing public quotations must not change this immutable plan.
      const planningReading = { ...reading, quotationPolicy: { ...reading.quotationPolicy,
        remainingCharacters: Math.min(MAX_ARTICLE_QUOTATION_CHARACTERS, reading.quotationPolicy.maxCharacters) } };
      selections.push(...selectCollectiveAppealQuotations({ ...leaf, reading: planningReading }));
    }
  }
  return { facts, selections };
}
