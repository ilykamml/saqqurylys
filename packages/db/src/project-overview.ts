import { createHash } from 'node:crypto';
import { PROJECT_OVERVIEW_POLICY_VERSION, type ProjectOverview, type ProjectOverviewInput } from '../../analysis-contracts/src/project-overview.js';
import { canonicalJson } from '../../connectors/src/hash.js';
import { relevantMaterials, contextFromState, companyLinkSupportsProject } from './analysis-repository.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { readArchivedMaterialReview } from './ingest.js';
import { materialEvidence } from './source-links.js';
import { createJobInState } from './queue.js';
import { mutateState, readState, type StoreState } from './state.js';
import { storage } from './storage.js';
import { projectSearchName } from '../../connectors/src/entity-match.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';

/** Current saved readings only: unresolved acquisitions are coverage gaps, never evidence. */
export async function buildProjectOverviewInput(state: StoreState, projectId: string): Promise<ProjectOverviewInput> {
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
  const bindings: unknown[] = [];
  for (const material of materials) {
    const version = material.versions.find(version => version.id === material.currentVersionId);
    const materialLabel = `«${version?.title || material.title || material.sourceName}» (${material.sourceName})`;
    const source = state.sources.find(source => source.id === material.sourceId);
    const permitted = !!version && !!source && material.metadata.aiUsePermitted !== false
      && mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata }) && (!version.metadata?.analysisInput || source.config.aiUse === true);
    const reading = version?.metadata?.pageReview as { fingerprint?: string; captureHash?: string } | undefined;
    bindings.push({ materialId: material.id, sourceId: material.sourceId, materialVersionId: version?.id,
      sourceVersionId: version?.sourceVersionId, rawHash: version?.rawHash, significantHash: version?.significantHash,
      extractionVersion: version?.extractionVersion, permitted, readingFingerprint: reading?.fingerprint, captureHash: reading?.captureHash,
      pending: version?.metadata?.materialReadingPending === true,
      links: material.links.map(link => ({ subject: link.subject, partIds: [...link.partIds].sort(), legalEntityId: link.legalEntityId,
        confirmed: link.confirmed, validFrom: link.validFrom, validTo: link.validTo })).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))) });
    if (!version || !source || !permitted) {
      gaps.push(`${materialLabel}: передача в ИИ не разрешена или текущая версия недоступна.`); continue;
    }
    const projectLink = [...material.links].sort((a, b) => a.id.localeCompare(b.id)).find(link => link.confirmed && link.subject.type === 'project' && link.subject.id === projectId);
    const companyLink = [...material.links].sort((a, b) => a.id.localeCompare(b.id)).find(link => companyLinkSupportsProject(state, project, link));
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
        const mentionedProjects = review.entities.filter(entity => entity.kind === 'project'
          && (statement.subjectEntityIndices.includes(entity.index) || statement.objectEntityIndices.includes(entity.index)));
        const subjects = review.entities.filter(entity => statement.subjectEntityIndices.includes(entity.index));
        const mentionedParts = review.entities.some(entity => entity.kind === 'project_part'
          && (statement.subjectEntityIndices.includes(entity.index) || statement.objectEntityIndices.includes(entity.index)));
        const companyOnly = !mentionedProjects.length && !mentionedParts && subjects.length > 0
          && subjects.every(entity => entity.kind === 'company' || entity.kind === 'legal_entity');
        const companies = companyOnly ? participantCompanies.filter(company => subjects.every(entity => {
          const bins = entity.identifiers.filter(identifier => /^(?:бин|bin|бсн)$/iu.test(identifier.kind.trim())).map(identifier => identifier.value);
          return company.names.includes(legalNameKey(entity.name))
            && (!bins.length || bins.every(bin => company.legalEntities.some(legal => legal.bin === bin)));
        })) : [];
        if (companyOnly && companies.length !== 1) {
          gaps.push(`${materialLabel}: сведения о компании исключены — её однозначная связь с подтверждённым участником проекта не установлена.`); continue;
        }
        const statementScope = companyOnly ? { type: 'company' as const, id: companies[0]!.id, partIds: [] } : scope;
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
  const fingerprint = createHash('sha256').update(canonicalJson({ policy: PROJECT_OVERVIEW_POLICY_VERSION,
    model: process.env.ANALYSIS_MODEL || 'gpt-6-luna', project: { id: project.id, name: project.name,
      parts,
      participants: project.participants.map(({ legalEntityId, legalEntityName, bin, role, partIds, validFrom, validTo, confirmed }) =>
        ({ legalEntityId, legalEntityName, bin, role, partIds: [...partIds].sort(), validFrom, validTo, confirmed }))
        .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))), identityStatus: project.identityStatus },
    bindings, sources, gaps: uniqueGaps })).digest('hex');
  return { projectId, projectName: project.name, parts, fingerprint, sources, gaps: uniqueGaps };
}

export async function enqueueProjectOverviewInState(state: StoreState, projectId: string): Promise<void> {
  const input = await buildProjectOverviewInput(state, projectId);
  const project = state.projects.find(project => project.id === projectId)!;
  project.overviewInputFingerprint = input.fingerprint;
  for (const job of state.jobs) if (job.kind === 'project_overview' && job.subject?.id === projectId
    && job.payload.fingerprint !== input.fingerprint && ['queued', 'waiting'].includes(job.status)) {
    job.status = 'cancelled'; job.cancelRequested = true; job.stage = 'superseded'; job.finishedAt = new Date().toISOString();
  }
  if (project.overview?.fingerprint === input.fingerprint || !input.sources.length) return;
  const job = createJobInState(state, { kind: 'project_overview', key: `project-overview-${projectId}-${input.fingerprint}`,
    subject: { type: 'project', id: projectId }, inputVersionIds: input.sources.map(source => source.sourceVersionId), payload: { fingerprint: input.fingerprint } });
  if (job.status === 'cancelled' && job.stage === 'superseded' || job.status === 'completed' && !job.cancelRequested) {
    job.status = 'queued'; job.cancelRequested = false; job.finishedAt = null; job.startedAt = null;
    job.stage = null; job.progress = 0; job.error = null; job.result = null; job.costUsd = null; job.attempts = 0; job.nextRunAt = new Date().toISOString();
  }
}

export async function readProjectOverviewInput(projectId: string): Promise<ProjectOverviewInput> {
  return buildProjectOverviewInput(await readState({ subjects: [{ type: 'project', id: projectId }], projectIds: [projectId], expandSubjects: true, projectOverview: true }), projectId);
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
    const input = await buildProjectOverviewInput(state, projectId);
    if (currentJob.payload.fingerprint !== overview.fingerprint || input.fingerprint !== overview.fingerprint
      || overview.policyVersion !== PROJECT_OVERVIEW_POLICY_VERSION) return { status: 'superseded' as const };
    state.projects.find(project => project.id === projectId)!.overview = structuredClone(overview);
    return { status: 'published' as const };
  }, { scope: { subjects: [{ type: 'project', id: projectId }], projectIds: [projectId], jobIds: [jobId], expandSubjects: true, projectOverview: true } });
}
