import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import type { Region, Source } from '../../../packages/domain/src/index.js';
import { ingestSourceRecord, type IngestSourceResult } from '../../../packages/db/src/ingest.js';
import { applySourceIdentity, guardResearchPhase } from '../../../packages/db/src/source-links.js';
import { refreshProjectRisk, materialWithActiveProjectLinks } from '../../../packages/db/src/analysis-repository.js';
import { mutateState, readState } from '../../../packages/db/src/state.js';
import type { Storage } from '../../../packages/db/src/storage.js';
import type { FetchedDocument, NormalizedSourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import type { MaterialCapture } from '../../../packages/connectors/src/page-review.js';
import { enqueueImageCandidates } from './images.js';
import { prepareResearchNormalized } from './research-requests.js';
import type { AcquiredMaterial, HubResult } from './micro-search-hub.js';
import type { MicroAnalysisState } from './micro-analysis.js';
import { reportSchema } from '../../../packages/analysis-contracts/src/schema.js';
import { MAX_ARTICLE_QUOTATION_CHARACTERS, type AnalysisReport, type EvidenceCitation, type VerifiedRiskFact } from '../../../packages/analysis-contracts/src/types.js';
import type { ReportVersion } from '../../../packages/domain/src/index.js';
import type { ProjectOverview, ProjectOverviewClaim } from '../../../packages/analysis-contracts/src/project-overview.js';
import { redactSensitiveText } from '../../../packages/analysis-contracts/src/validation.js';
import { mayUseMaterialInAi } from '../../../packages/db/src/ai-permissions.js';
import { krishaHousingPageKind } from '../../../packages/analysis-contracts/src/offer-factors.js';
import { isNativeHousingCatalogueCard } from '../../../packages/connectors/src/adapters/project-page-facts.js';

export interface MicroServiceStoreInput {
  requestId: string;
  storage: Storage;
  region: Region;
  sources: Source[];
}

export interface MicroServiceStore {
  onHub(result: HubResult): Promise<void>;
  onAnalysis(state: MicroAnalysisState): Promise<void>;
  onImages(material: AcquiredMaterial, capture: MaterialCapture, normalized: NormalizedSourceRecord): Promise<void>;
  finish(status: HubResult['state'] | MicroAnalysisState['status']): Promise<void>;
}

type DocumentEnvelope = Omit<FetchedDocument, 'body' | 'filename' | 'setCookieHeaders'>;

export function createMicroServiceStore({ requestId, storage, region, sources }: MicroServiceStoreInput): MicroServiceStore {
  const savedByKey = new Map<string, { rawHash: string; saved: IngestSourceResult; target: SourceTarget; normalized: NormalizedSourceRecord; material: AcquiredMaterial }>();
  let checkpoint = Promise.resolve();
  let latestHub: HubResult | null = null;
  let latestAnalysis: MicroAnalysisState | null = null;
  
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const task = checkpoint.then(operation);
    // The returned task owns the failure; keep the serial checkpoint observed too.
    checkpoint = task.then(() => undefined);
    void checkpoint.catch(() => undefined);
    return task;
  };

  const targetFor = (result: HubResult, projectId: string): SourceTarget => {
    const exact = result.identity.status === 'resolved' && result.identity.level === 'exact';
    const candidate = exact ? result.identity.candidates.find(item => item.relationToRequest === 'exact') : undefined;
    return { projectId, projectName: result.identity.requested.name, projectAliases: candidate ? [candidate.fullName, ...candidate.aliases] : [result.identity.requested.name],
      city: result.identity.requested.city, ...(candidate?.address ? { address: candidate.address } : {}) };
  };

  const persistMaterial = async (material: AcquiredMaterial, result: HubResult): Promise<void> => {
    if (!material.normalizedKey || material.state === 'saved_raw' || material.state === 'unreadable') return;
    const prior = savedByKey.get(material.key);
    if (prior?.rawHash === material.rawHash) {
      const root = (await readState({ jobIds: [requestId] })).jobs.find(job => job.id === requestId);
      const projectId = typeof root?.payload.projectId === 'string' ? root.payload.projectId : null;
      if (projectId) {
        prior.material = material;
        await persistNativeIdentity(material, result, projectId);
      }
      return;
    }
    const source = sources.find(item => item.id === material.sourceId);
    if (!source) return;
    const initial = JSON.parse(Buffer.from(await storage.get(material.normalizedKey)).toString('utf8')) as NormalizedSourceRecord;
    if (initial.sourceId !== source.id || initial.externalId !== material.externalId || initial.rawHash !== material.rawHash) {
      throw new Error(`MICRO_STORE_CAPTURE_MISMATCH:${material.key}`);
    }
    const rootState = await readState({ jobIds: [requestId] });
    const root = rootState.jobs.find(job => job.id === requestId);
    const projectId = typeof root?.payload.projectId === 'string' ? root.payload.projectId : null;
    if (!projectId) throw new Error(`MICRO_STORE_REQUEST_PROJECT_MISSING:${requestId}`);
    const projectState = await readState({ jobIds: [requestId], projectIds: [projectId] });
    if (!projectState.projects.some(project => project.id === projectId)) throw new Error(`MICRO_STORE_REQUEST_PROJECT_MISSING:${requestId}`);
    const envelope = JSON.parse(Buffer.from(await storage.get(material.documentKey)).toString('utf8')) as DocumentEnvelope;
    const document: FetchedDocument = { ...envelope, body: await storage.get(material.rawKey) };
    let normalized = initial;
    let target = targetFor(result, projectId);
    target = await prepareResearchNormalized(normalized, { requestId, sourceJobId: requestId, regionId: region.id, target });
    const matchedProjectId = normalized.identity?.status === 'matched' && normalized.identity.subject?.type === 'project'
      ? normalized.identity.subject.id : null;
    const saved = await ingestSourceRecord({ normalized, document, regionId: region.id, target,
      projectId: normalized.identity ? matchedProjectId : target.projectId, immediateAnalysis: false, research: { requestId, sourceJobId: requestId } });
    await persistNativeIdentity(material, result, projectId);
    await enqueueImageCandidates({ normalized, saved, target, researchRequestId: requestId });
    await persistResearchMaterial(saved);
    savedByKey.set(material.key, { rawHash: material.rawHash, saved, target, normalized, material });
  };

  async function persistNativeIdentity(material: AcquiredMaterial, result: HubResult, projectId: string): Promise<void> {
    const exact = result.identity.status === 'resolved' && result.identity.level === 'exact';
    const candidate = exact ? result.identity.candidates.find(item => item.relationToRequest === 'exact'
      && item.native.some(native => native.sourceId === material.sourceId && native.id === material.externalId && native.url === material.canonicalUrl)
      && item.proof.some(proof => proof.sourceUrl === material.canonicalUrl && proof.rawHash === material.rawHash && proof.captureKey === material.captureKey)) : undefined;
    if (!candidate) return;
    await mutateState(state => {
      const project = state.projects.find(item => item.id === projectId && !item.redirectedTo && !item.archivedAt);
      if (!project) return;
      const missingAddress = !project.address.trim() && !!candidate.address;
      if (project.identityStatus === 'confirmed' && !missingAddress) return;
      // Exact native capture proof establishes identity before any material-model request.
      project.identityStatus = 'confirmed';
      if (missingAddress) project.address = candidate.address!;
      project.updatedAt = new Date().toISOString();
    }, { scope: { projectIds: [projectId] } });
  }

  async function persistVerifiedBindings(): Promise<void> {
    const analysis = latestAnalysis;
    const identity = latestHub?.identity;
    if (!analysis || identity?.status !== 'resolved' || identity.level !== 'exact' || !identity.canonicalKey) return;
    const privateProjectId = `private-project:${createHash('sha256').update([latestHub!.runId, identity.canonicalKey].join('\0')).digest('hex')}`;
    const anchor = identity.candidates.some(candidate => candidate.relationToRequest === 'exact');
    if (!anchor) return;
    for (const entry of analysis.materials) {
      if (!entry.bindingVerified || entry.scope.projectId !== privateProjectId || entry.scope.partIds.length || entry.scope.companyBins.length) continue;
      const key = entry.ref.startsWith('digest:') ? entry.ref.slice('digest:'.length) : '';
      const stored = savedByKey.get(key);
      if (!stored || !entry.evidence.some(item => item.rawHash === stored.rawHash && item.sourceVersionId === entry.sourceVersionId)) continue;
      const proofs = entry.evidence.filter(item => item.rawHash === stored.rawHash && item.sourceVersionId === entry.sourceVersionId
        && item.quote.trim()).map(item => ({ sourceUrl: item.sourceUrl, locator: item.locator, quote: item.quote }));
      if (!proofs.length) continue;
      const target = stored.target;
      const identityCandidate = identity.candidates.find(candidate => candidate.relationToRequest === 'exact'
        && candidate.native.some(native => native.sourceId === stored.material.sourceId
          && native.id === stored.material.externalId && native.url === stored.material.canonicalUrl)
        && candidate.proof.some(proof => proof.sourceUrl === stored.material.canonicalUrl && proof.rawHash === stored.rawHash
          && proof.captureKey === stored.material.captureKey));
      const nativeProjectProof = !!identityCandidate;
      const normalized: NormalizedSourceRecord = { ...stored.normalized, identity: {
        status: 'matched', subject: { type: 'project', id: target.projectId! }, method: 'programmatic', evidence: proofs,
        reasons: ['Micro analysis verified this captured material against the exact source-backed request identity.'],
      } };
      delete normalized.identityChecks;
      guardResearchPhase(normalized, target);
      if (normalized.identity?.status !== 'matched') continue;
      let linked = false;
      await mutateState(state => {
        const root = state.jobs.find(job => job.id === requestId);
        const project = state.projects.find(item => item.id === target.projectId && !item.redirectedTo && !item.archivedAt);
        const material = state.materials.find(item => item.id === stored.saved.materialId);
        if (!root || root.cancelRequested || root.status === 'cancelled' || root.payload.projectId !== target.projectId || !project || !material
          || !material.versions.some(version => version.sourceVersionId === stored.saved.sourceVersionId && version.rawHash === stored.rawHash)) return;
        applySourceIdentity(state, material, normalized, target);
        linked = material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id && link.partIds.length === 0);
        if (!linked) return;
        const record = state.records.find(item => item.materialId === material.id);
        if (record) record.projectId = project.id;
        if (!project.materialIds.includes(material.id)) project.materialIds.push(material.id);
        if (stored.material.canonicalUrl && !project.sourceUrls.includes(stored.material.canonicalUrl)) project.sourceUrls.push(stored.material.canonicalUrl);
        if (nativeProjectProof) project.identityStatus = 'confirmed';
        project.updatedAt = new Date().toISOString();
      }, { scope: { jobIds: [requestId], projectIds: [target.projectId!], materialIds: [stored.saved.materialId] } });
      if (linked) {
        stored.saved.projectId = target.projectId!;
        stored.normalized = normalized;
        await enqueueImageCandidates({ normalized, saved: stored.saved, target, researchRequestId: requestId });
      }
    }
  }

  return {
    onHub: result => enqueue(async () => {
      const identityUnchanged = latestHub !== null && isDeepStrictEqual(latestHub.identity, result.identity);
      latestHub = result;
      for (const material of result.materials) {
        const prior = savedByKey.get(material.key);
        // Compare the complete acquisition record: same bytes can gain binding/scope proof.
        if (identityUnchanged && prior?.rawHash === material.rawHash && isDeepStrictEqual(prior.material, material)) {
          prior.material = material;
          continue;
        }
        await persistMaterial(material, result);
      }
    }),
    onAnalysis: state => enqueue(async () => {
      latestAnalysis = state;
      await persistVerifiedBindings();
      await publishRiskSnapshot();
    }),
    onImages: (material, _capture, normalized) => enqueue(async () => {
      const saved = savedByKey.get(material.key);
      if (saved && saved.rawHash === material.rawHash) {
        const effective = saved.normalized.identity?.status === 'matched'
          ? { ...normalized, identity: saved.normalized.identity, identityChecks: undefined } : normalized;
        await enqueueImageCandidates({ normalized: effective, saved: saved.saved, target: saved.target, researchRequestId: requestId });
      }
    }),
    finish: status => {
      const archive = async () => {
        await storage.put(Buffer.from(JSON.stringify({ requestId, status, hub: latestHub, analysis: latestAnalysis }), 'utf8'), 'private');
      };
      // A failed publication must not be retried while recording its terminal failure.
      if (status === 'storage_error') return checkpoint.catch(() => undefined).then(archive);
      return enqueue(async () => {
        await publishRiskSnapshot();
        await archive();
      });
    },
  };

  async function persistResearchMaterial(saved: IngestSourceResult): Promise<void> {
    await mutateState(state => {
      const root = state.jobs.find(job => job.id === requestId);
      const material = state.materials.find(item => item.id === saved.materialId);
      if (!root || !material) return;
      const previous = root.result && typeof root.result === 'object' ? root.result as Record<string, unknown> : {};
      const materialIds = Array.isArray(previous.materialIds) ? previous.materialIds.filter((id): id is string => typeof id === 'string') : [];
      root.result = { ...previous, status: previous.status === 'queued' ? 'collecting' : previous.status ?? 'collecting',
        firstResultAt: previous.firstResultAt ?? new Date().toISOString(), materialIds: [...new Set([...materialIds, saved.materialId])] };
      material.metadata.researchRequestId = requestId;
      const requestIds = Array.isArray(material.metadata.researchRequestIds)
        ? material.metadata.researchRequestIds.filter((id): id is string => typeof id === 'string') : [];
      material.metadata.researchRequestIds = [...new Set([...requestIds, requestId])];
    }, { scope: { jobIds: [requestId], materialIds: [saved.materialId], ...(saved.projectId ? { projectIds: [saved.projectId] } : []) } });
  }

  async function publishRiskSnapshot(): Promise<void> {
    const projectIds = [...new Set([...savedByKey.values()].map(item => item.saved.projectId).filter((id): id is string => id !== null))];
    if (!projectIds.length) return;
    const materialIds = [...new Set([...savedByKey.values()].map(item => item.saved.materialId))];
    const riskChanged = await persistMicroRisk(projectIds, materialIds);
    const snapshot = await readState({ projectIds, materialIds });
    for (const projectId of projectIds) {
      const project = snapshot.projects.find(item => item.id === projectId);
      if (riskChanged.has(projectId) || !project?.report.report || !snapshot.analysisBodies[project.report.report.id]) {
        await refreshProjectRisk(projectId);
      }
    }
    await publishMicroOverview(projectIds);
    await publishMicroReport(projectIds);
  }

  async function persistMicroRisk(projectIds: string[], materialIds: string[]): Promise<Set<string>> {
    if (!latestAnalysis || !projectIds.length) return new Set();
    const snapshot = await readState({ projectIds, materialIds });
    const desiredByProject = new Map<string, { id: string; subject: { type: 'project'; id: string }; sourceVersionIds: string[]; fact: VerifiedRiskFact }[]>();
    for (const projectId of projectIds) {
      const project = snapshot.projects.find(item => item.id === projectId && item.identityStatus === 'confirmed' && !item.redirectedTo);
      if (!project || latestAnalysis.validatedRisk.scope.projectId === null || latestAnalysis.validatedRisk.scope.partIds.length) continue;
      const rows: { id: string; subject: { type: 'project'; id: string }; sourceVersionIds: string[]; fact: VerifiedRiskFact }[] = [];
      for (const fact of latestAnalysis.validatedRisk.factors) {
        if (fact.state !== 'confirmed' || fact.scope.projectId !== latestAnalysis.validatedRisk.scope.projectId || fact.scope.partIds.length) continue;
        const citations: EvidenceCitation[] = [];
        let advertisingClaim: { materialId: string; materialVersionId: string; sourceVersionId: string; rawHash: string } | undefined;
        for (const privateCitation of fact.evidence) {
          const entry = latestAnalysis.materials.find(item => item.evidence.some(evidence => evidence.ref === privateCitation.evidenceId
            && evidence.sourceVersionId === privateCitation.sourceVersionId));
          if (!entry?.bindingVerified || entry.scope.projectId !== fact.scope.projectId) continue;
          const key = entry.ref.startsWith('digest:') ? entry.ref.slice('digest:'.length) : '';
          const saved = savedByKey.get(key);
          const privateEvidence = entry.evidence.find(evidence => evidence.ref === privateCitation.evidenceId);
          if (!saved || saved.saved.projectId !== projectId || !privateEvidence || privateEvidence.rawHash !== saved.rawHash) continue;
          const material = snapshot.materials.find(item => item.id === saved.saved.materialId);
          if (!material) continue;
          if (!material?.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === projectId)) continue;
          const version = material.versions.find(item => item.id === material.currentVersionId
            && item.sourceVersionId === saved.saved.sourceVersionId && item.rawHash === saved.rawHash);
          const fragment = version?.fragments.find(item => item.text.includes(privateCitation.quote));
          const quote = privateCitation.quote.slice(0, MAX_ARTICLE_QUOTATION_CHARACTERS).trimEnd();
          const start = fragment?.text.indexOf(quote) ?? -1;
          if (!fragment || !quote.trim() || start < 0) continue;
          citations.push({ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end: start + quote.length });
          if (fact.factor === 'R3' && privateCitation === fact.evidence[0] && entry.digest?.category === 'advertising'
            && krishaHousingPageKind(material.url) !== 'catalogue'
            && !isNativeHousingCatalogueCard(material.url ?? '', version?.metadata?.nativeCatalogue)
            && version?.rawHash === saved.rawHash) {
            advertisingClaim = { materialId: material.id, materialVersionId: version.id,
              sourceVersionId: version.sourceVersionId, rawHash: version.rawHash };
          }
        }
        if (citations.length !== fact.evidence.length || !citations.length) continue;
        const mapped: VerifiedRiskFact = { ...fact, scope: { projectId, partIds: [], companyBins: [] }, evidence: citations,
          ...(advertisingClaim ? { details: { ...fact.details, verificationMethod: 'micro_selected_advertising_stage_v1', advertisingClaim } } : {}) };
        const sourceVersionIds = [...new Set(citations.map(citation => citation.sourceVersionId))];
        const id = `micro-risk-${requestId}-${fact.factor}-${createHash('sha256').update(JSON.stringify(citations)).digest('hex').slice(0, 20)}`;
        rows.push({ id, subject: { type: 'project', id: projectId }, sourceVersionIds, fact: mapped });
      }
      desiredByProject.set(projectId, rows);
    }
    const changed = await mutateState(state => {
      const changedProjects = new Set<string>();
      for (const projectId of projectIds) {
        const prefix = `micro-risk-${requestId}-`;
        const previous = state.riskFacts.filter(row => row.id.startsWith(prefix) && row.subject.type === 'project' && row.subject.id === projectId);
        const desired = desiredByProject.get(projectId) ?? [];
        const equivalent = previous.length === desired.length && desired.every(row => {
          const existing = previous.find(item => item.id === row.id);
          return existing !== undefined && isDeepStrictEqual(existing, row);
        });
        if (equivalent) continue;
        state.riskFacts = state.riskFacts.filter(row => !previous.some(item => item.id === row.id));
        state.riskFacts.push(...desired);
        changedProjects.add(projectId);
      }
      return changedProjects;
    }, { scope: { projectIds, materialIds } });
    return changed;
  }

  async function publishMicroOverview(projectIds: string[]): Promise<void> {
    const analysis = latestAnalysis;
    const report = analysis?.report;
    if (!analysis || !report) return;
    const materialIds = [...new Set([...savedByKey.values()].map(item => item.saved.materialId))];
    const snapshot = await readState({ projectIds, materialIds });
    const sectionTitles: Record<string, string> = {
      passport: 'Паспорт проекта', parts: 'Очереди и корпуса', terms: 'Сроки', documents: 'Документы',
      progress: 'Ход строительства', news: 'Новости', risks: 'Риски', contradictions: 'Противоречия', unknowns: 'Неизвестно',
    };
    for (const projectId of projectIds) {
      const project = snapshot.projects.find(item => item.id === projectId && item.identityStatus === 'confirmed' && !item.redirectedTo);
      if (!project) continue;
      const sections: ProjectOverview['sections'] = [];
      const contradictions: ProjectOverviewClaim[] = [];
      const unknowns = new Set(report.pending.map(text => redactSensitiveText(text, [])));
      let omitted = false;
      for (const [section, claims] of Object.entries(report.sections)) {
        const mappedClaims: ProjectOverviewClaim[] = [];
        for (const claim of claims ?? []) {
          // Private part/company IDs have no ordinary-domain mapping yet; never broaden their scope.
          if (!claim.scope.projectId || claim.scope.partIds.length || claim.scope.companyBins.length) { omitted = true; continue; }
          const claimSources: ProjectOverviewClaim['sources'] = [];
          for (const reference of new Set(claim.references)) {
            const entry = analysis.materials.find(item => item.ref === reference || item.evidence.some(evidence => evidence.ref === reference));
            if (!entry?.bindingVerified || entry.scope.projectId !== claim.scope.projectId
              || entry.scope.partIds.length || entry.scope.companyBins.length) break;
            const saved = savedByKey.get(entry.ref.startsWith('digest:') ? entry.ref.slice('digest:'.length) : '');
            const material = saved && snapshot.materials.find(item => item.id === saved.saved.materialId);
            const projectLinks = material && materialWithActiveProjectLinks(snapshot, material).links
              .filter(link => link.confirmed && link.subject.type === 'project');
            if (!saved || saved.saved.projectId !== projectId || !material || projectLinks?.length !== 1
              || projectLinks[0]!.subject.id !== projectId || projectLinks[0]!.partIds.length !== 0) break;
            const version = material.versions.find(item => item.id === material.currentVersionId
              && item.sourceVersionId === saved.saved.sourceVersionId && item.rawHash === saved.rawHash);
            const source = sources.find(item => item.id === material.sourceId);
            if (!version || !source || material.rights === 'restricted' || version.extractionStatus === 'restricted'
              || !mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })) break;
            const proof = entry.evidence.find(item => (reference === entry.ref || item.ref === reference)
              && item.materialId === entry.materialId && item.sourceVersionId === entry.sourceVersionId
              && item.rawHash === version.rawHash && item.quote.trim().length > 0);
            if (!proof) break;
            // Staff-only narrative keeps exact source lineage, not a second copy of private captions.
            // Original evidence remains in the archived micro checkpoint and saved material reader.
            claimSources.push({ reference, materialId: material.id, materialVersionId: version.id,
              sourceVersionId: version.sourceVersionId, title: version.title, sourceName: material.sourceName,
              scope: { type: 'project', id: projectId, partIds: [] }, attribution: entry.source.author ?? material.author ?? entry.attribution,
              sourceUrl: material.url ?? proof.sourceUrl, rawHash: version.rawHash, significantHash: version.significantHash,
              extractionVersion: version.extractionVersion, captureHash: proof.captureHash,
              text: redactSensitiveText(claim.text, []), evidence: [], kind: material.kind === 'news' ? 'news_statement'
                : material.kind === 'document' ? 'document_statement' : 'source_claim' });
          }
          if (!claimSources.length || claimSources.length !== new Set(claim.references).size) { omitted = true; continue; }
          const mapped = { text: redactSensitiveText(claim.text, []), sources: claimSources };
          if (section === 'contradictions') contradictions.push(mapped);
          else if (section === 'unknowns') unknowns.add(mapped.text);
          else mappedClaims.push(mapped);
        }
        if (mappedClaims.length) sections.push({ title: sectionTitles[section] ?? section, claims: mappedClaims });
      }
      if (!sections.length && !contradictions.length) continue;
      const gaps = [...(latestHub?.limitations ?? [])];
      if (omitted) gaps.push('Часть утверждений не включена: не подтверждена точная сохранённая версия источника или область применимости.');
      const fingerprint = `micro-service-overview-1:${createHash('sha256').update(JSON.stringify({
        requestId, projectId, reportVersion: report.version, sections, contradictions, unknowns: [...unknowns], gaps,
      })).digest('hex')}`;
      const overview: ProjectOverview = { fingerprint, policyVersion: 'micro-report-private', generatedAt: report.asOf,
        model: 'gpt-6-luna', usage: report.usage, sections, contradictions, unknowns: [...unknowns], gaps };
      const citedSources = [...sections.flatMap(section => section.claims), ...contradictions].flatMap(claim => claim.sources);
      await mutateState(state => {
        const current = state.projects.find(item => item.id === projectId && item.identityStatus === 'confirmed' && !item.redirectedTo);
        if (!current || (current.overview && current.overview.generatedAt > overview.generatedAt
          && (current.overview.sections.some(section => section.claims.length > 0) || current.overview.contradictions.length > 0))
          || citedSources.some(source => !state.materials.some(material => material.id === source.materialId
            && material.currentVersionId === source.materialVersionId
            && (() => {
              const links = materialWithActiveProjectLinks(state, material).links.filter(link => link.confirmed && link.subject.type === 'project');
              return links.length === 1 && links[0]!.subject.id === projectId && links[0]!.partIds.length === 0;
            })()))) return;
        if (current.overview?.fingerprint === fingerprint && current.overviewInputFingerprint === fingerprint) return;
        current.overview = overview;
        current.overviewInputFingerprint = fingerprint;
      }, { scope: { projectIds: [projectId], materialIds: [...new Set(citedSources.map(source => source.materialId))] } });
    }
  }

  async function publishMicroReport(projectIds: string[]): Promise<void> {
    if (!latestAnalysis?.report || !projectIds.length) return;
    const materialIds = [...new Set([...savedByKey.values()].map(item => item.saved.materialId))];
    const snapshot = await readState({ projectIds, materialIds });
    const prepared = projectIds.flatMap(projectId => {
      const project = snapshot.projects.find(item => item.id === projectId && item.identityStatus === 'confirmed' && !item.redirectedTo);
      const prior = project?.report.report;
      const base = prior && snapshot.analysisBodies[prior.id];
      if (!project || !prior || !base) return [];
      const findings = new Map<string, AnalysisReport['findings'][number]>();
      const publicFindings = new Map<string, ReportVersion['body']['findings'][number]>();
      const sourceVersions = new Set<string>();
      const microClaims = Object.values(latestAnalysis!.report!.sections).flatMap(claims => (claims ?? []).flatMap(claim => {
        if (claim.scope.projectId === null || claim.scope.partIds.length) return [];
        const citations: EvidenceCitation[] = [];
        let mapped = true;
        for (const ref of claim.references) {
          const entry = latestAnalysis!.materials.find(item => item.ref === ref
            || item.evidence.some(evidence => evidence.ref === ref && evidence.materialId === item.materialId));
          if (!entry || !entry.bindingVerified || entry.scope.projectId !== claim.scope.projectId) { mapped = false; break; }
          const acquiredKey = entry.ref.startsWith('digest:') ? entry.ref.slice('digest:'.length) : '';
          const saved = savedByKey.get(acquiredKey);
          const material = saved && snapshot.materials.find(item => item.id === saved.saved.materialId);
          const projectLinks = material && materialWithActiveProjectLinks(snapshot, material).links
            .filter(link => link.confirmed && link.subject.type === 'project');
          if (!saved || saved.saved.projectId !== projectId || !material || projectLinks?.length !== 1
            || projectLinks[0]!.subject.id !== projectId || projectLinks[0]!.partIds.length !== 0) { mapped = false; break; }
          const version = material.versions.find(item => item.id === material.currentVersionId
            && item.sourceVersionId === saved.saved.sourceVersionId && item.rawHash === saved.rawHash);
          const referenceCitations: EvidenceCitation[] = [];
          if (ref === entry.ref) {
            for (const fact of base.source_facts ?? []) {
              if (fact.materialId !== saved.saved.materialId || fact.sourceVersionId !== saved.saved.sourceVersionId
                || fact.scope.projectId !== projectId || fact.scope.partIds.length) continue;
              for (const evidence of fact.evidence) {
                const fragment = version?.fragments.find(item => item.id === evidence.evidenceId && item.sourceVersionId === evidence.sourceVersionId);
                if (!fragment || fragment.text.slice(evidence.start, evidence.end) !== evidence.quote) continue;
                const quote = evidence.quote.slice(0, MAX_ARTICLE_QUOTATION_CHARACTERS).trimEnd();
                if (quote) referenceCitations.push({ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote,
                  start: evidence.start, end: evidence.start + quote.length });
              }
            }
          } else {
            const privateEvidence = entry.evidence.find(item => item.ref === ref && item.rawHash === saved.rawHash
              && item.sourceVersionId === entry.sourceVersionId);
            if (privateEvidence) {
              // Composer refs point to captured prose blocks, not only normalized facts/R factors.
              // Publish only an exact quote in an already-public immutable ordinary fragment.
              if (privateEvidence.kind !== 'source_fields') {
                const fragment = version?.fragments.find(item => item.public && item.text.includes(privateEvidence.quote));
                const quote = privateEvidence.quote.slice(0, MAX_ARTICLE_QUOTATION_CHARACTERS).trimEnd();
                const start = fragment?.text.indexOf(quote) ?? -1;
                if (fragment && quote && start >= 0) referenceCitations.push({ evidenceId: fragment.id,
                  sourceVersionId: fragment.sourceVersionId, quote, start, end: start + quote.length });
              }
              const literalFacts = (base.source_facts ?? []).filter(fact => {
                if (fact.materialId !== saved.saved.materialId || fact.sourceVersionId !== saved.saved.sourceVersionId
                  || fact.scope.projectId !== projectId || fact.scope.partIds.length || !privateEvidence.quote.includes(String(fact.value))) return false;
                const fieldPath = /^json:window\.data\.complex\.([^[.]+)$/u.exec(privateEvidence.locator ?? '');
                return privateEvidence.kind !== 'source_fields' || fieldPath?.[1] === fact.key;
              });
              for (const fact of literalFacts) for (const evidence of fact.evidence) {
                const fragment = version?.fragments.find(item => item.id === evidence.evidenceId && item.sourceVersionId === evidence.sourceVersionId);
                if (!fragment || fragment.text.slice(evidence.start, evidence.end) !== evidence.quote) continue;
                const factQuote = evidence.quote.slice(0, MAX_ARTICLE_QUOTATION_CHARACTERS).trimEnd();
                if (factQuote) referenceCitations.push({ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: factQuote,
                  start: evidence.start, end: evidence.start + factQuote.length });
              }
              if (privateEvidence.kind !== 'source_fields') for (const row of snapshot.riskFacts) {
                if (row.subject.type !== 'project' || row.subject.id !== projectId) continue;
                for (const evidence of row.fact.evidence) {
                  if (!privateEvidence.quote.includes(evidence.quote)) continue;
                  const fragment = version?.fragments.find(item => item.public && item.id === evidence.evidenceId
                    && item.sourceVersionId === evidence.sourceVersionId
                    && item.text.slice(evidence.start, evidence.end) === evidence.quote);
                  if (!fragment) continue;
                  const riskQuote = evidence.quote.slice(0, MAX_ARTICLE_QUOTATION_CHARACTERS).trimEnd();
                  if (riskQuote) referenceCitations.push({ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: riskQuote,
                    start: evidence.start, end: evidence.start + riskQuote.length });
                }
              }
            }
          }
          if (!referenceCitations.length) { mapped = false; break; }
          citations.push(...referenceCitations);
        }
        if (!mapped || !citations.length) return [];
        for (const citation of citations) sourceVersions.add(citation.sourceVersionId);
        const id = `micro:${claim.id}`;
        const scope = { projectId, partIds: [], companyBins: [] };
        const finding: AnalysisReport['findings'][number] = { id, type: 'analysis_inference', subject: { type: 'project', id: projectId }, scope,
          event_at: null, title: claim.text.slice(0, 400), explanation: claim.text, evidence: citations, legal: [], legal_conclusion: false, extraction_confidence: null };
        const publicFinding: ReportVersion['body']['findings'][number] = { id, kind: 'analysis', text: claim.text, explanation: claim.text,
          subject: { type: 'project', id: projectId }, projectId, partIds: [], eventDate: null, evidenceIds: citations.map(item => item.evidenceId),
          evidenceCitations: citations, lawReferences: [] };
        findings.set(id, finding);
        publicFindings.set(id, publicFinding);
        return [claim];
      }));
      if (!microClaims.length && !prior.body.findings.some(item => item.id.startsWith('micro:'))) return [];
      const publicMicroFindings = [...publicFindings.values()].slice(0, Math.max(0, 150 - base.findings.filter(item => !item.id.startsWith('micro:')).length));
      const generatedAt = latestAnalysis!.report!.asOf;
      // Material progress alone is not a new publication. A changed deterministic base or
      // changed mapped report is; the same publication may be restored after a risk refresh.
      const publicationKey = createHash('sha256').update(JSON.stringify({
        base: base.analysis_version, reportVersion: latestAnalysis!.report!.version, findings: publicMicroFindings,
      })).digest('hex');
      const runnerVersion = `micro-service-report-3:${requestId}:${publicationKey}`;
      if (prior.runnerVersion === runnerVersion) return [];
      // Unmapped claims stay in the private checkpoint, never in the published body.
      const internal: AnalysisReport = { ...base, generated_at: generatedAt, runner_version: runnerVersion,
        findings: [...base.findings.filter(item => !item.id.startsWith('micro:')), ...[...findings.values()].slice(0, publicMicroFindings.length)],
        summary: [...base.summary.filter(item => !item.finding_ids.some(id => id.startsWith('micro:'))),
          ...[...findings.values()].slice(0, publicMicroFindings.length).map(item => ({ text: item.explanation, finding_ids: [item.id] }))].slice(0, 20),
        unknowns: base.unknowns.filter(item => !item.text.startsWith('Часть выводов микропоиска не опубликована:')),
        source_versions: [...new Set([...base.source_versions, ...sourceVersions])].slice(0, 500),
        coverage: { ...base.coverage, checked_source_version_ids: [...new Set([...base.coverage.checked_source_version_ids, ...sourceVersions])].slice(0, 500) } };
      reportSchema.parse(internal);
      const id = randomUUID();
      const version = Math.max(0, ...snapshot.reportArchive.filter(item => item.subject.type === 'project' && item.subject.id === projectId).map(item => item.version)) + 1;
      const report: ReportVersion = { ...prior, id, version, inputVersionIds: internal.source_versions, generatedAt,
        publishedAt: new Date().toISOString(), observationCutoffAt: internal.observation_cutoff_at,
        runnerVersion,
        body: { ...prior.body, findings: [...prior.body.findings.filter(item => !item.id.startsWith('micro:')), ...publicMicroFindings],
          unknowns: prior.body.unknowns.filter(item => !item.text.startsWith('Часть выводов микропоиска не опубликована:')),
          source_versions: internal.source_versions, generated_at: generatedAt, summary: internal.summary.map(item => item.text).join('\n\n') } };
      return [{ projectId, priorId: prior.id, report, internal }];
    });
    for (const item of prepared) {
      await mutateState(state => {
        const project = state.projects.find(value => value.id === item.projectId);
        if (!project || project.report.report?.id !== item.priorId) return false;
        const existing = state.reportArchive.find(report => report.subject.type === 'project' && report.subject.id === item.projectId
          && report.runnerVersion === item.report.runnerVersion && report.rulesVersion === item.report.rulesVersion
          && isDeepStrictEqual([...report.inputVersionIds].sort(), [...item.report.inputVersionIds].sort()));
        const version = Math.max(project.report.report.version,
          ...state.reportArchive.filter(report => report.subject.type === 'project' && report.subject.id === item.projectId).map(report => report.version)) + 1;
        const report = existing ?? { ...item.report, version };
        if (!existing) {
          state.reportArchive.push(report);
          state.analysisBodies[report.id] = item.internal;
        }
        project.report = { ...project.report, report,
          history: project.report.history.some(entry => entry.id === report.id) ? project.report.history
            : [...project.report.history, { id: report.id, version: report.version, publishedAt: report.publishedAt }] };
        project.reportAt = report.publishedAt;
        return true;
      }, { scope: { projectIds: [item.projectId], reportRunnerVersions: [item.report.runnerVersion] } });
    }
  }
}
