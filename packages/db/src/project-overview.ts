import { createHash } from 'node:crypto';
import { PROJECT_OVERVIEW_POLICY_VERSION, type ProjectOverview, type ProjectOverviewInput } from '../../analysis-contracts/src/project-overview.js';
import { canonicalJson } from '../../connectors/src/hash.js';
import { relevantMaterials, contextFromState, companyLinkSupportsProject, materialWithActiveProjectLinks } from './analysis-repository.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { isNativeHousingCatalogueCard, type NativeHousingCatalogue, type NativeCataloguePart } from '../../connectors/src/adapters/project-page-facts.js';
import type { Provenance } from '../../connectors/src/types.js';
import type { CaptureEvidence, MaterialCapture } from '../../connectors/src/page-review.js';
import { materialEvidence } from './source-links.js';
import { readArchivedMaterialReview } from './ingest.js';
import { createJobInState } from './queue.js';
import { mutateState, readState, type StoreState } from './state.js';
import { storage } from './storage.js';
import { projectSearchName } from '../../connectors/src/entity-match.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';

type OverviewAdditiveProof = {
  contextHash: string;
  bindings: Record<string, string>;
};
type CapturedOverviewInput = { input: ProjectOverviewInput; proof: OverviewAdditiveProof };
type OverviewSnapshotReference = { key: string; sha256: string };


function capturedQuote(capture: MaterialCapture, provenance: Pick<Provenance, 'sourceUrl' | 'quote'>): Provenance | undefined {
  if (provenance.sourceUrl !== capture.origin.sourceUrl || !provenance.quote) return undefined;
  for (const block of capture.blocks) {
    const text = capture.text.slice(block.start, block.end);
    const start = text.indexOf(provenance.quote);
    if (start >= 0) {
      const proof: CaptureEvidence = { kind: 'block', index: block.index, start, end: start + provenance.quote.length, quote: provenance.quote };
      return materialEvidence(capture, proof);
    }
  }
  for (const field of capture.metadata) {
    const start = field.rawValue.indexOf(provenance.quote);
    if (start >= 0) {
      const proof: CaptureEvidence = { kind: 'metadata', index: field.index, start, end: start + provenance.quote.length, quote: provenance.quote };
      return materialEvidence(capture, proof);
    }
  }
  return undefined;
}

function nativePartId(projectId: string, provider: string, sourcePartId: string): string {
  return `${projectId}-part-${createHash('sha256').update(`${provider}:${sourcePartId}`).digest('hex').slice(0, 16)}`;
}

function nativePartClaims(part: NativeCataloguePart): { fact: string; value: unknown; provenance: Provenance }[] {
  return [
    ...(part.name && part.nameProvenance ? [{ fact: 'sourceReportedPartName', value: part.name, provenance: part.nameProvenance }] : []),
    ...(part.address && part.addressProvenance ? [{ fact: 'sourceReportedAddress', value: part.address, provenance: part.addressProvenance }] : []),
    ...(part.status && part.statusProvenance ? [{ fact: 'sourceReportedStatus', value: part.status, provenance: part.statusProvenance }] : []),
    ...(part.completion && part.completionProvenance
      ? [{ fact: 'sourceReportedCompletion', value: part.completion, provenance: part.completionProvenance }] : []),
  ];
}

/** Current saved readings only: unresolved acquisitions are coverage gaps, never evidence. */
async function buildProjectOverviewSnapshot(state: StoreState, projectId: string): Promise<CapturedOverviewInput> {
  const project = state.projects.find(project => project.id === projectId);
  if (!project || project.redirectedTo) throw new Error('Проект не найден');
  const sources: ProjectOverviewInput['sources'] = [];
  const parts = project.parts.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id));
  const gaps = ['Полнота сбора материалов не установлена.'];
  const materials = relevantMaterials(state, { type: 'project', id: projectId }).sort((a, b) => a.id.localeCompare(b.id));
  const acquired = new Set(state.jobs.filter(job => job.payload.operation === 'research-request' && job.payload.projectId === projectId)
    .flatMap(job => { const result = job.result as { materialIds?: unknown } | null; return Array.isArray(result?.materialIds) ? result.materialIds.filter((id): id is string => typeof id === 'string') : []; }));
  for (const material of state.materials) if (!materials.includes(material) && !material.metadata.supersededByMaterialId
    && (acquired.has(material.id) || material.links.some(link => link.subject.type === 'project' && link.subject.id === projectId && !link.confirmed)))
    gaps.push(`«${material.versions.find(version => version.id === material.currentVersionId)?.title || material.title || material.sourceName}» (${material.sourceName}): связь с проектом не подтверждена; содержание не использовано.`);
  const bindings: { materialId: string; [key: string]: unknown }[] = [];
  for (const storedMaterial of materials) {
    const material = materialWithActiveProjectLinks(state, storedMaterial);
    const version = material.versions.find(version => version.id === material.currentVersionId);
    const materialLabel = `«${version?.title || material.title || material.sourceName}» (${material.sourceName})`;
    const source = state.sources.find(source => source.id === material.sourceId);
    const permitted = !!version && !!source && material.metadata.aiUsePermitted !== false
      && mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata }) && (!version.metadata?.analysisInput || source.config.aiUse === true);
    const reading = version?.metadata?.pageReview as { fingerprint?: string; captureHash?: string } | undefined;
    bindings.push({ materialId: material.id, sourceId: material.sourceId, materialVersionId: version?.id,
      sourceVersionId: version?.sourceVersionId, rawHash: version?.rawHash, significantHash: version?.significantHash,
      extractionVersion: version?.extractionVersion, permitted, materialRights: material.rights,
      aiUsePermitted: material.metadata.aiUsePermitted, sourceAiUse: source?.config.aiUse,
      readingFingerprint: reading?.fingerprint, captureHash: reading?.captureHash,
      pending: version?.metadata?.materialReadingPending === true,
      riskFacts: state.riskFacts.filter(fact => fact.subject.type === 'material' && fact.subject.id === material.id)
        .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))),
      links: material.links.map(link => ({ subject: link.subject, partIds: [...link.partIds].sort(), legalEntityId: link.legalEntityId,
        confirmed: link.confirmed, validFrom: link.validFrom, validTo: link.validTo })).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))) });
    if (!version || !source || !permitted) {
      gaps.push(`${materialLabel}: передача в ИИ не разрешена или текущая версия недоступна.`); continue;
    }
    const projectLink = [...material.links].sort((a, b) => a.id.localeCompare(b.id)).find(link => link.confirmed && link.subject.type === 'project' && link.subject.id === projectId);
    const companyLink = [...material.links].sort((a, b) => a.id.localeCompare(b.id)).find(link => companyLinkSupportsProject(state, project, link));
    if (!projectLink && !companyLink) {
      gaps.push(`${materialLabel}: после исключения исторических привязок связь с текущим предметом не подтверждена.`);
      continue;
    }
    const scope: ProjectOverviewInput['sources'][number]['scope'] = projectLink
      ? { type: 'project', id: projectId, partIds: [...projectLink.partIds].sort() }
      : { type: 'company', id: companyLink!.subject.id, partIds: [...companyLink!.partIds].sort() };
    const base = { materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
      title: version.title, sourceName: material.sourceName, scope, rawHash: version.rawHash, significantHash: version.significantHash,
      extractionVersion: version.extractionVersion, sourceUrl: material.url ?? undefined };
    if (version.metadata?.materialReadingPending === true) { gaps.push(`${materialLabel}: семантическое чтение ожидается.`); continue; }
    if (!version.metadata?.pageReview) { gaps.push(`${materialLabel}: сохранённое семантическое чтение отсутствует.`); continue; }
    try {
      const { capture, review, pointer } = await readArchivedMaterialReview(version.metadata.pageReview);
      if (capture.origin.rawHash !== version.rawHash) throw new Error('MATERIAL_REVIEW_VERSION_MISMATCH');
      if (review.status === 'unavailable') { gaps.push(`${materialLabel}: чтение недоступно (${review.reason ?? 'причина не указана'}).`); continue; }
      if (review.status === 'partial' || capture.completeness.text !== 'complete' || capture.origin.textOrigin === 'index_only' || capture.completeness.missingPages.length)
        gaps.push(`${materialLabel}: неполное чтение. ${[...new Set([review.reason, ...review.coverage.limitations].filter((text): text is string => !!text?.trim()).map(text => text.trim()))].join('; ')}`.trim());
      const processed = new Set(review.coverage.blocks.filter(block => block.status === 'processed').map(block => block.index));
      const storedCatalogue = version.metadata?.nativeCatalogue;
      const nativeCatalogue = isNativeHousingCatalogueCard(material.url ?? '', storedCatalogue)
        ? storedCatalogue as NativeHousingCatalogue : undefined;
      if (nativeCatalogue && scope.type === 'project') {
        for (const part of nativeCatalogue.parts) {
          const partId = nativePartId(projectId, nativeCatalogue.provider, part.sourcePartId);
          if (!scope.partIds.includes(partId)) continue;
          for (const claim of nativePartClaims(part)) {
            const exact = capturedQuote(capture, claim.provenance);
            if (!exact?.quote) {
              gaps.push(`${materialLabel}: утверждение ${claim.fact} об источниковой части «${part.address ?? part.name ?? part.sourcePartId}» не удалось связать с точной цитатой.`);
              continue;
            }
            sources.push({ ...base, scope: { type: 'project', id: projectId, partIds: [partId] },
              reference: `s${sources.length + 1}`, captureHash: pointer.captureHash, semanticFingerprint: pointer.fingerprint,
              attribution: review.material.publisher?.name ?? material.author ?? material.sourceName,
              text: JSON.stringify({ fact: claim.fact, value: claim.value, provider: nativeCatalogue.provider,
                sourcePartId: part.sourcePartId }), evidence: [{ page: exact.page ?? null, locator: exact.locator, text: exact.quote }],
              kind: 'source_claim' });
          }
        }
      }
      const projectNames = [project.name, ...project.formerNames].map(name => projectSearchName(name).normalize('NFKC').toLowerCase());
      const isCurrentProject = (name: string) => projectNames.includes(projectSearchName(name).normalize('NFKC').toLowerCase());
      const hasOtherProject = review.entities.some(entity => entity.kind === 'project' && !isCurrentProject(entity.name));
      const participantLegalIds = new Set(project.participants.filter(participant => participant.confirmed).map(participant => participant.legalEntityId));
      const participantCompanies = state.companies.flatMap(company => {
        const legalIds = company.relations.filter(relation => relation.confirmed && participantLegalIds.has(relation.legalEntityId)).map(relation => relation.legalEntityId);
        if (!legalIds.length) return [];
        const legalEntities = company.legalEntities.filter(entity => legalIds.includes(entity.id));
        return [{ id: company.id, legalEntities,
          names: [company.name, ...company.formerNames, ...legalEntities.flatMap(entity => [entity.name, ...entity.formerNames])].map(legalNameKey) }];
      });
      for (const statement of review.statements) {
        const mentionedEntities = review.entities.filter(entity =>
          statement.subjectEntityIndices.includes(entity.index) || statement.objectEntityIndices.includes(entity.index));
        const mentionedProjects = mentionedEntities.filter(entity => entity.kind === 'project');
        const partEntities = mentionedEntities.filter(entity => entity.kind === 'project_part');
        const companyOnly = !mentionedProjects.length && !partEntities.length && mentionedEntities.length > 0
          && mentionedEntities.filter(entity => statement.subjectEntityIndices.includes(entity.index)).length > 0
          && mentionedEntities.filter(entity => statement.subjectEntityIndices.includes(entity.index))
            .every(entity => entity.kind === 'company' || entity.kind === 'legal_entity');
        const companies = companyOnly ? participantCompanies.filter(company => mentionedEntities
          .filter(entity => statement.subjectEntityIndices.includes(entity.index))
          .every(entity => {
            const bins = entity.identifiers.filter(identifier => /^(?:бин|bin|бсн)$/iu.test(identifier.kind.trim())).map(identifier => identifier.value);
            return company.names.includes(legalNameKey(entity.name))
              && (!bins.length || bins.every(bin => company.legalEntities.some(legal => legal.bin === bin)));
          })) : [];
        if (companyOnly && companies.length !== 1) {
          gaps.push(`${materialLabel}: сведения о компании исключены — её однозначная связь с подтверждённым участником проекта не установлена.`); continue;
        }
        const partIds = [...new Set(partEntities.flatMap(entity => {
          const key = projectSearchName(entity.name).normalize('NFKC').toLowerCase();
          const nativePart = nativeCatalogue?.parts.find(part =>
            [part.name, part.address].some(name => !!name && projectSearchName(name).normalize('NFKC').toLowerCase() === key));
          const nativeId = nativePart ? nativePartId(projectId, nativeCatalogue!.provider, nativePart.sourcePartId) : undefined;
          if (nativeId && scope.type === 'project' && scope.partIds.includes(nativeId)) return [nativeId];
          return project.parts.filter(part => scope.type === 'project' && scope.partIds.includes(part.id)
            && projectSearchName(part.name).normalize('NFKC').toLowerCase() === key).map(part => part.id);
        }))].sort();
        if (partEntities.length && (!partIds.length || partEntities.some(entity => {
          const key = projectSearchName(entity.name).normalize('NFKC').toLowerCase();
          const nativePart = nativeCatalogue?.parts.find(part =>
            [part.name, part.address].some(name => !!name && projectSearchName(name).normalize('NFKC').toLowerCase() === key));
          const nativeId = nativePart ? nativePartId(projectId, nativeCatalogue!.provider, nativePart.sourcePartId) : undefined;
          return !(nativeId && scope.type === 'project' && scope.partIds.includes(nativeId))
            && !project.parts.some(part => scope.type === 'project' && scope.partIds.includes(part.id)
              && projectSearchName(part.name).normalize('NFKC').toLowerCase() === key);
        }))) {
          const names = partEntities.map(entity => `«${entity.name}»`).join(', ');
          gaps.push(`${materialLabel}: утверждение${partEntities.length > 1 ? 'я' : ''} об ${names} сохранено как неатрибутированное — эта часть не подтверждена собственным источником; текст: ${statement.text}`);
          continue;
        }
        const normalizedStatement = projectSearchName(statement.text).normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/gu, 'е')
          .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const unboundNativeParts = nativeCatalogue && scope.type === 'project' && scope.partIds.length > 1 && !partEntities.length
          ? nativeCatalogue.parts.filter(part => [part.name, part.address].some(name => {
            if (!name) return false;
            const key = projectSearchName(name).normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/gu, 'е')
              .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
            return !!key && ` ${normalizedStatement} `.includes(` ${key} `);
          }))
          : [];
        if (unboundNativeParts.length > 1) {
          gaps.push(`${materialLabel}: утверждение сохранено как неатрибутированное — текст соответствует нескольким источниковым частям; текст: ${statement.text}`);
          continue;
        }
        const addressOrStatus = /(?:адрес|улиц|проспект|статус|сдан|сдач|ввод|эксплуатац|завершен|построен)/iu.test(statement.text);
        if (nativeCatalogue && scope.type === 'project' && scope.partIds.length > 1 && !partEntities.length
          && !unboundNativeParts.length && (statement.kind === 'status' || addressOrStatus)) {
          gaps.push(`${materialLabel}: утверждение об адресе или статусе не привязано к отдельной источниковой части и сохранено как неатрибутированное; текст: ${statement.text}`);
          continue;
        }
        const statementScope = companyOnly ? { type: 'company' as const, id: companies[0]!.id, partIds: [] }
          : partEntities.length || unboundNativeParts.length ? { type: 'project' as const, id: projectId,
            partIds: partEntities.length ? partIds : unboundNativeParts.map(part => nativePartId(projectId, nativeCatalogue!.provider, part.sourcePartId)) }
            : scope;
        if (statementScope.type === 'project' && (mentionedProjects.some(entity => !isCurrentProject(entity.name))
          || hasOtherProject && !mentionedProjects.some(entity => isCurrentProject(entity.name)))) {
          gaps.push(`${materialLabel}: часть утверждений исключена из-за иной или неоднозначной проектной области.`); continue;
        }
        const evidence = statement.evidence.flatMap(proof => {
          if (proof.kind === 'block' && !processed.has(proof.index)) return [];
          const exact = materialEvidence(capture, proof);
          return exact?.quote ? [{ page: exact.page ?? null, locator: exact.locator, text: exact.quote }] : [];
        });
        if (!evidence.length || evidence.length !== statement.evidence.length) continue;
        const attributed = review.entities.find(entity => entity.index === statement.attributedToEntityIndex)?.name;
        sources.push({ ...base, scope: statementScope, reference: `s${sources.length + 1}`, captureHash: pointer.captureHash, semanticFingerprint: pointer.fingerprint,
          attribution: attributed ?? review.material.publisher?.name ?? material.author ?? material.sourceName,
          text: JSON.stringify({ statement: statement.text, kind: statement.kind,
            dates: review.dates.filter(date => statement.dateIndices.includes(date.index))
              .map(({ raw, value, end, precision, timezone, role }) => ({ raw, value, end, precision, timezone, role })),
            entities: review.entities.filter(entity => statement.subjectEntityIndices.includes(entity.index) || statement.objectEntityIndices.includes(entity.index))
              .map(({ kind, name, identifiers, city, address }) => ({ kind, name,
                identifiers: identifiers.map(({ kind, value }) => ({ kind, value })), city, address })) }),
          evidence, kind: material.kind === 'news' ? 'news_statement' : material.kind === 'document' ? 'document_statement' : 'source_claim' });
      }
      gaps.push(...review.unknowns.filter(unknown => unknown.status !== 'not_applicable')
        .map(unknown => `${materialLabel}: не установлено — ${unknown.question.trim()}`));
    } catch { gaps.push(`${materialLabel}: архив чтения не прошёл проверку точной версии.`); }
  }
  const context = await contextFromState(state, { type: 'project', id: projectId });
  for (const fact of [...(context.sourceFacts ?? [])].sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)))) {
    const material = materials.find(material => material.id === fact.materialId);
    const version = material?.versions.find(version => version.id === material.currentVersionId && version.id === fact.materialVersionId && version.sourceVersionId === fact.sourceVersionId);
    if (!material || !version || version.metadata?.materialReadingPending === true || !fact.evidence.length) continue;
    const source = state.sources.find(source => source.id === material.sourceId);
    if (!source || material.metadata.aiUsePermitted === false || !mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })
      || version.metadata?.analysisInput && source.config.aiUse !== true) continue;
    if (fact.scope.projectId !== projectId || material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id !== projectId)) {
      gaps.push(`«${version.title || material.title || material.sourceName}» (${material.sourceName}): нормализованные сведения исключены из-за неоднозначной проектной области.`); continue;
    }
    const selected = sources.find(source => source.materialVersionId === version.id && source.scope.type === 'project' && source.scope.id === projectId);
    const projectLink = [...material.links].sort((a, b) => a.id.localeCompare(b.id)).find(link => link.confirmed && link.subject.type === 'project' && link.subject.id === projectId);
    if (!projectLink) continue;
    const evidence = fact.evidence.flatMap(citation => {
      const fragment = version.fragments.find(fragment => fragment.id === citation.evidenceId && fragment.sourceVersionId === citation.sourceVersionId);
      return fragment && fragment.text.slice(citation.start, citation.end) === citation.quote
        ? [{ page: fragment.page, locator: `${fragment.locator}:offset:${citation.start}-${citation.end}`, text: citation.quote }] : [];
    });
    if (evidence.length !== fact.evidence.length) continue;
    const { evidence: _factEvidence, ...semanticFact } = fact;
    sources.push({ ...(selected ?? { materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
      title: version.title, sourceName: material.sourceName, scope: { type: 'project' as const, id: projectId, partIds: [...projectLink.partIds].sort() },
      rawHash: version.rawHash, significantHash: version.significantHash, extractionVersion: version.extractionVersion, sourceUrl: material.url ?? undefined }),
      reference: `s${sources.length + 1}`, attribution: material.sourceName, text: JSON.stringify(semanticFact), evidence, kind: 'document_statement' });
  }
  for (const check of context.registryChecks ?? []) {
    const proof = check.provenance;
    const material = proof && state.materials.find(material => material.id === proof.materialId);
    const version = material?.versions.find(version => version.id === material.currentVersionId && version.id === proof?.materialVersionId
      && version.sourceVersionId === proof.sourceVersionId && version.rawHash === proof.rawHash);
    const source = material && state.sources.find(source => source.id === material.sourceId);
    if (!proof || !material || !version || !source || material.metadata.aiUsePermitted === false
      || version.metadata?.materialReadingPending === true || !mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })
      || version.metadata?.analysisInput && source.config.aiUse !== true || !['found', 'not_found'].includes(check.state)) { gaps.push(`Реестр: ${check.state}; точное разрешённое наблюдение недоступно.`); continue; }
    const original = state.sourceVersions.find(original => original.id === version.sourceVersionId && original.rawHash === version.rawHash);
    if (!original?.storageKey) { gaps.push(`Реестр: ${check.state}; оригинал недоступен.`); continue; }
    const raw = await storage.get(original.storageKey);
    if (createHash('sha256').update(raw).digest('hex') !== version.rawHash) throw new Error('REGISTRY_OVERVIEW_HASH_MISMATCH');
    const json = JSON.parse(Buffer.from(raw).toString('utf8')) as { data?: { objects?: unknown; basicData?: unknown } };
    const exact = proof.locator === 'json:$.data.objects' ? json.data?.objects : proof.locator === 'json:$.data.basicData' ? json.data?.basicData : undefined;
    if (exact === undefined) { gaps.push(`Реестр: ${check.state}; исходное поле отсутствует.`); continue; }
    sources.push({ reference: `s${sources.length + 1}`, materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
      title: version.title, sourceName: material.sourceName, scope: { type: 'project', id: projectId, partIds: [] }, attribution: material.sourceName,
      rawHash: version.rawHash, significantHash: version.significantHash, extractionVersion: version.extractionVersion, sourceUrl: check.sourceUrl,
      text: JSON.stringify(check), evidence: [{ page: null, locator: proof.locator, text: JSON.stringify(exact) }], kind: 'registry_observation' });
  }
  const uniqueGaps = [...new Set(gaps)].sort();
  sources.sort((a, b) => a.materialId.localeCompare(b.materialId) || a.materialVersionId.localeCompare(b.materialVersionId)
    || a.kind.localeCompare(b.kind) || a.text.localeCompare(b.text) || canonicalJson(a.evidence).localeCompare(canonicalJson(b.evidence)));
  for (let index = 0; index < sources.length; index++) sources[index]!.reference = `s${index + 1}`;
  const projectContext = { policy: PROJECT_OVERVIEW_POLICY_VERSION, model: process.env.ANALYSIS_MODEL || 'gpt-6-luna',
    project: { id: project.id, name: project.name, parts, participants: project.participants
      .map(({ legalEntityId, legalEntityName, bin, role, partIds, validFrom, validTo, confirmed }) =>
        ({ legalEntityId, legalEntityName, bin, role, partIds: [...partIds].sort(), validFrom, validTo, confirmed }))
      .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))), identityStatus: project.identityStatus } };
  const fingerprint = createHash('sha256').update(canonicalJson({ ...projectContext, bindings, sources, gaps: uniqueGaps })).digest('hex');
  const input: ProjectOverviewInput = { projectId, projectName: project.name, parts, fingerprint, sources, gaps: uniqueGaps };
  const additiveContext = { projectContext, city: project.city, address: project.address, formerNames: [...project.formerNames].sort() };
  const contextHash = createHash('sha256').update(canonicalJson(additiveContext)).digest('hex');
  const proof: OverviewAdditiveProof = { contextHash,
    bindings: Object.fromEntries(bindings.map(({ riskFacts: _riskFacts, ...binding }) =>
      [binding.materialId as string, createHash('sha256').update(canonicalJson(binding)).digest('hex')] as const)) };
  return { input, proof };
}

export async function buildProjectOverviewInput(state: StoreState, projectId: string): Promise<ProjectOverviewInput> {
  return (await buildProjectOverviewSnapshot(state, projectId)).input;
}

function sameSourcePayload(left: ProjectOverviewInput['sources'][number], right: ProjectOverviewInput['sources'][number]): boolean {
  const { reference: _leftReference, ...leftPayload } = left;
  const { reference: _rightReference, ...rightPayload } = right;
  return canonicalJson(leftPayload) === canonicalJson(rightPayload);
}
function canPublishIntermediate(previous: CapturedOverviewInput, current: CapturedOverviewInput, overview: ProjectOverview): boolean {
  if (previous.proof.contextHash !== current.proof.contextHash) return false;
  const cited = [...overview.sections.flatMap(section => section.claims), ...overview.contradictions]
    .flatMap(claim => claim.sources);
  return cited.every(source => previous.input.sources.some(candidate => sameSourcePayload(source, candidate))
    && current.input.sources.some(candidate => sameSourcePayload(source, candidate))
    && previous.proof.bindings[source.materialId] === current.proof.bindings[source.materialId]);
}
function isSameOverviewSnapshot(left: OverviewAdditiveProof, right: OverviewAdditiveProof): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function overviewSnapshotReference(value: unknown): OverviewSnapshotReference | null {
  if (!value || typeof value !== 'object' || !('key' in value) || !('sha256' in value)
    || typeof value.key !== 'string' || typeof value.sha256 !== 'string') return null;
  return { key: value.key, sha256: value.sha256 };
}

async function readCapturedOverview(job: { payload: Record<string, unknown> }): Promise<CapturedOverviewInput | null> {
  const reference = overviewSnapshotReference(job.payload.overviewSnapshot);
  if (!reference) return null;
  const bytes = await storage.get(reference.key);
  if (createHash('sha256').update(bytes).digest('hex') !== reference.sha256) throw new Error('PROJECT_OVERVIEW_SNAPSHOT_HASH_MISMATCH');
  const snapshot = JSON.parse(Buffer.from(bytes).toString('utf8')) as CapturedOverviewInput;
  if (!snapshot?.input || !snapshot?.proof || typeof snapshot.input.fingerprint !== 'string') throw new Error('PROJECT_OVERVIEW_SNAPSHOT_INVALID');
  return snapshot;
}

async function persistOverviewSnapshot(snapshot: CapturedOverviewInput): Promise<OverviewSnapshotReference> {
  const bytes = Buffer.from(JSON.stringify(snapshot), 'utf8');
  const stored = await storage.put(bytes, 'private');
  return { key: stored.key, sha256: stored.hash };
}


export async function enqueueProjectOverviewInState(state: StoreState, projectId: string): Promise<void> {
  const snapshot = await buildProjectOverviewSnapshot(state, projectId);
  const input = snapshot.input;
  const project = state.projects.find(project => project.id === projectId)!;
  project.overviewInputFingerprint = input.fingerprint;
  const pending = state.jobs.filter(job => job.kind === 'project_overview' && job.subject?.id === projectId
    && !job.cancelRequested && ['queued', 'waiting'].includes(job.status))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const supersede = (job: (typeof pending)[number]) => {
    job.status = 'cancelled'; job.cancelRequested = true; job.stage = 'superseded'; job.finishedAt = new Date().toISOString();
  };
  const retained = state.jobs.some(job => job.kind === 'project_overview' && job.subject?.id === projectId
    && job.status === 'completed' && !job.cancelRequested && job.payload.fingerprint === input.fingerprint
    && typeof job.payload.retainedMicroOverviewFingerprint === 'string'
    && job.payload.retainedMicroOverviewFingerprint === project.overview?.fingerprint);
  if (project.overview?.fingerprint === input.fingerprint || retained || !input.sources.length) {
    for (const job of pending) supersede(job);
    return;
  }
  const currentReference = (job: (typeof pending)[number]) => job.payload.fingerprint === input.fingerprint
    ? overviewSnapshotReference(job.payload.overviewSnapshot) : null;
  const updatePending = async (job: (typeof pending)[number]) => {
    const reference = currentReference(job) ?? await persistOverviewSnapshot(snapshot);
    job.payload = { ...job.payload, fingerprint: input.fingerprint, overviewSnapshot: reference };
    job.inputVersionIds = [...new Set(input.sources.map(source => source.sourceVersionId))].sort();
    if (job.status === 'waiting' && !job.dependencies.length) {
      job.status = 'queued'; job.finishedAt = null; job.nextRunAt = new Date().toISOString();
    }
  };
  if (pending.length) {
    await updatePending(pending[0]!);
    for (const duplicate of pending.slice(1)) supersede(duplicate);
    return;
  }
  const key = `project-overview-${projectId}-${input.fingerprint}`;
  const existing = state.jobs.find(job => job.idempotencyKey === key);
  if (existing?.status === 'running') return;
  const reference = overviewSnapshotReference(existing?.payload.overviewSnapshot) ?? await persistOverviewSnapshot(snapshot);
  const job = createJobInState(state, { kind: 'project_overview', key,
    subject: { type: 'project', id: projectId }, inputVersionIds: input.sources.map(source => source.sourceVersionId),
    payload: { fingerprint: input.fingerprint, overviewSnapshot: reference } });
  job.payload = { ...job.payload, fingerprint: input.fingerprint, overviewSnapshot: reference };
  job.inputVersionIds = [...new Set(input.sources.map(source => source.sourceVersionId))].sort();
  if (job.status === 'cancelled' && job.stage === 'superseded' || job.status === 'completed' && !job.cancelRequested) {
    job.status = 'queued'; job.cancelRequested = false; job.finishedAt = null; job.startedAt = null;
    job.stage = null; job.progress = 0; job.error = null; job.result = null; job.costUsd = null; job.attempts = 0; job.nextRunAt = new Date().toISOString();
  }
}

export async function readProjectOverviewInput(projectId: string): Promise<ProjectOverviewInput> {
  return buildProjectOverviewInput(await readState({ subjects: [{ type: 'project', id: projectId }], projectIds: [projectId], expandSubjects: true, projectOverview: true }), projectId);
}

/** Claim the latest queued snapshot and transition to running under the project lock. Retries keep their immutable generation. */
export async function claimProjectOverviewJobInput(jobId: string): Promise<ProjectOverviewInput | 'deferred' | null> {
  const initial = await readState({ jobIds: [jobId] });
  const initialJob = initial.jobs.find(job => job.id === jobId);
  if (!initialJob || initialJob.kind !== 'project_overview' || initialJob.subject?.type !== 'project') throw new Error('Overview job not found');
  const projectId = initialJob.subject.id;
  return mutateState(async state => {
    const job = state.jobs.find(candidate => candidate.id === jobId);
    const project = state.projects.find(candidate => candidate.id === projectId);
    if (!job || job.kind !== 'project_overview' || job.subject?.type !== 'project' || !project) throw new Error('Overview job not found');
    if (job.cancelRequested || job.status === 'cancelled') return null;
    if (!['queued', 'waiting', 'running', 'failed'].includes(job.status)) return null;
    if (state.jobs.some(candidate => candidate.id !== jobId && candidate.kind === 'project_overview'
      && candidate.subject?.id === projectId && candidate.status === 'running' && !candidate.cancelRequested)) return 'deferred';
    const current = await buildProjectOverviewSnapshot(state, projectId);
    project.overviewInputFingerprint = current.input.fingerprint;
    if (project.overview?.fingerprint === current.input.fingerprint || !current.input.sources.length) {
      await enqueueProjectOverviewInState(state, projectId);
      return null;
    }
    let input: ProjectOverviewInput;
    if (job.status === 'queued' || job.status === 'waiting') {
      const captured = job.payload.fingerprint === current.input.fingerprint ? await readCapturedOverview(job) : null;
      const capturedReference = captured && isSameOverviewSnapshot(captured.proof, current.proof)
        ? overviewSnapshotReference(job.payload.overviewSnapshot) : null;
      const reference = capturedReference ?? await persistOverviewSnapshot(current);
      job.payload = { ...job.payload, fingerprint: current.input.fingerprint, overviewSnapshot: reference };
      input = current.input;
    } else {
      const captured = await readCapturedOverview(job);
      const capturedMatches = captured
        ? captured.input.fingerprint === job.payload.fingerprint && captured.proof.contextHash === current.proof.contextHash
        : current.input.fingerprint === job.payload.fingerprint;
      if (!capturedMatches) {
        await enqueueProjectOverviewInState(state, projectId);
        return null;
      }
      input = captured?.input ?? current.input;
    }
    job.status = 'running'; job.attempts++; job.startedAt ||= new Date().toISOString();
    job.progress = 5; job.stage = 'analysis'; job.error = null; job.finishedAt = null;
    return input;
  }, { scope: { subjects: [{ type: 'project', id: projectId }], projectIds: [projectId], expandSubjects: true, projectOverview: true } });
}


/** Recompute under the normal project lock. No stale generation can overwrite the current overview. */
export async function publishProjectOverview(jobId: string, overview: ProjectOverview): Promise<{ status: 'published' | 'superseded' | 'cancelled' }> {
  const initial = await readState({ jobIds: [jobId] });
  const job = initial.jobs.find(job => job.id === jobId);
  if (!job || job.kind !== 'project_overview' || job.subject?.type !== 'project') throw new Error('Overview job not found');
  const projectId = job.subject.id;
  return mutateState(async state => {
    const currentJob = state.jobs.find(job => job.id === jobId);
    if (!currentJob || currentJob.cancelRequested || currentJob.status === 'cancelled') return { status: 'cancelled' as const };
    const captured = await readCapturedOverview(currentJob);
    const current = await buildProjectOverviewSnapshot(state, projectId);
    const fingerprint = captured?.input.fingerprint ?? currentJob.payload.fingerprint;
    const canPublishCurrent = current.input.fingerprint === fingerprint
      && (!captured || isSameOverviewSnapshot(captured.proof, current.proof));
    const canPublishWithCitedSources = !!captured && canPublishIntermediate(captured, current, overview);
    if (currentJob.payload.fingerprint !== overview.fingerprint || fingerprint !== overview.fingerprint
      || (!canPublishCurrent && !canPublishWithCitedSources) || overview.policyVersion !== PROJECT_OVERVIEW_POLICY_VERSION) {
      await enqueueProjectOverviewInState(state, projectId);
      return { status: 'superseded' as const };
    }
    const project = state.projects.find(project => project.id === projectId)!;
    const previous = project.overview;
    const retainedSources = previous?.policyVersion === 'micro-report-private'
      ? [...previous.sections.flatMap(section => section.claims), ...previous.contradictions].flatMap(claim => claim.sources) : [];
    const retainMicroOverview = !overview.sections.some(section => section.claims.length) && !overview.contradictions.length
      && retainedSources.length > 0 && retainedSources.every(source => {
        const material = state.materials.find(material => material.id === source.materialId);
        const version = material?.versions.find(version => version.id === material.currentVersionId);
        const publisher = material && state.sources.find(publisher => publisher.id === material.sourceId);
        const projectLinks = material && materialWithActiveProjectLinks(state, material).links
          .filter(link => link.confirmed && link.subject.type === 'project');
        return material && version && publisher && version.id === source.materialVersionId
          && version.sourceVersionId === source.sourceVersionId && version.rawHash === source.rawHash
          && material.rights !== 'restricted' && version.extractionStatus !== 'restricted'
          && mayUseMaterialInAi(publisher, { ...material.metadata, ...version.metadata })
          && source.scope.type === 'project' && source.scope.id === projectId && source.scope.partIds.length === 0
          && projectLinks?.length === 1 && projectLinks[0]!.subject.id === projectId && projectLinks[0]!.partIds.length === 0;
      });
    if (!retainMicroOverview) project.overview = structuredClone(overview);
    if (retainMicroOverview) currentJob.payload.retainedMicroOverviewFingerprint = previous!.fingerprint;
    await enqueueProjectOverviewInState(state, projectId);
    return { status: 'published' as const };
  }, { scope: { subjects: [{ type: 'project', id: projectId }], projectIds: [projectId], expandSubjects: true, projectOverview: true } });
}
