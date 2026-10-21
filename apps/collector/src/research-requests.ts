import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getActiveDataset } from '../../../packages/config/src/index.js';
import { documentByteLimit, getAdapter, normalizeText } from '../../../packages/connectors/src/index.js';
import { cityAliases, matchSourceTarget, projectSearchName } from '../../../packages/connectors/src/entity-match.js';
import { legalNameKey, selectNamedRegistration } from '../../../packages/connectors/src/legal-identity.js';
import type { ConnectorContext, HttpClient, NormalizedSourceRecord, SourceAccess, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import type { DurableJob, Source, SourceVersion } from '../../../packages/domain/src/index.js';
import { getPool, isDatabaseConnectionError } from '../../../packages/db/src/client.js';
import { createJobInState, dispatchPendingJobs, setJobState } from '../../../packages/db/src/queue.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { mutateState, readState } from '../../../packages/db/src/state.js';
import { ingestSourceRecord, recordSourceAccess, resolveNamedResearchCompany, type IngestSourceResult } from '../../../packages/db/src/ingest.js';
import { isHomeportalRegistryMaterial, recordHomeportalRegistryLookup } from '../../../packages/db/src/homeportal-registry.js';
import { pendingNamedCompanies, type NamedCaptureReference, type NamedCompanyProgress } from '../../../packages/db/src/named-company-resolution.js';
import { guardResearchPhase, sourceIdentityChecksSchema } from '../../../packages/db/src/source-links.js';
import { ensureResearchMaterialAnalysesInState, isResearchRequest, loadResearchSnapshot, recordResearchMaterial, researchDetail, researchProgress } from '../../../packages/db/src/research-requests.js';
import { refreshProjectRisk } from '../../../packages/db/src/analysis-repository.js';
import { createConnectorContext, enqueueLinkedInstagramProfiles, processCollectedMaterial, withTargetWebPresence } from './context.js';
import { companyTarget, discoveryDefaults, projectTarget, researchPhaseParcelTargets, storedDiscoveryDocumentSchema, type StoredDiscoveryDocument } from './targets.js';
import { storage } from '../../../packages/db/src/storage.js';

export const RESEARCH_LIMITS = { sourceTimeoutMs: 35_000, requestTimeoutMs: 12_000, requestsPerSource: 12, recordsPerSource: 4, nativeRecords: 8 } as const;
const fastAdapters: Record<string, true> = { 'krisha-projects': true, 'homeportal-search': true, 'public-web-search': true, 'google-ads': true, 'meta-ads': true, 'google-news': true, 'gdelt-news': true };
const sourcePassBudgetMessage = 'Достигнут лимит обращений этого прохода источника';
const interruptedRecordPassLimit = 3;
interface ResearchNativePhase { partName: string; sourceVersionId: string; sourceUrl: string }
export interface ResearchIngestOptions { requestId: string; sourceJobId: string; regionId: string; target: SourceTarget; nativeUnique?: boolean; nativeCityId?: string; nativeExpectedName?: string; nativePhase?: ResearchNativePhase }
export type ResearchIngest = (source: Source, context: ConnectorContext, record: SourceRecord, options: ResearchIngestOptions, recordSaved: (saved: IngestSourceResult) => Promise<void>) => Promise<{ access: SourceAccess; saved?: IngestSourceResult; attachments?: SourceRecord[]; target?: SourceTarget }>;

interface QueuedResearchRecord { record: SourceRecord; discoveryDocument?: StoredDiscoveryDocument; nativeUnique?: boolean; interruptedAttempts?: number }
type ResearchSerializeRecords = (records: SourceRecord[]) => Promise<QueuedResearchRecord[]>;
interface ResearchSourceProgress extends NamedCompanyProgress {
  materials: string[]; targets?: SourceTarget[]; targetIndex: number; cursor?: string; targetDone: boolean;
  priorityDeveloperTargets?: SourceTarget[];
  priorityDeveloperPass?: boolean;
  nativePhaseTargets?: Record<number, ResearchNativePhase>;
  pauseSignature?: string; stalledPasses?: number;
  legacyBudgetRecoveryUsed?: boolean;
  pendingRecords: QueuedResearchRecord[]; seenRecordIds: string[]; access?: SourceAccess;
  discoveryRetryState?: { access?: SourceAccess; nativeIncomplete: boolean };
  recordFailures?: { key: string; externalId: string; url?: string; targetIndex: number; attempts: number; access: SourceAccess }[];
  nativeExactIds: string[]; nativeCandidate?: QueuedResearchRecord; nativeIncomplete: boolean; nativeConfirmationQueued: boolean;
  nativeVersions?: Record<string, { sourceVersionId: string; candidate: QueuedResearchRecord }>;
  namedLookup?: { key: string; complete: boolean; pending: QueuedResearchRecord[];
    captures: { inputStorageKey: string; capture: NamedCaptureReference }[] };
}

function krishaNativeMatchesTarget(metadata: Record<string, unknown>, externalId: string, name: string, target: SourceTarget): boolean {
  const reported = metadata.sourceReported;
  if (metadata.nativeIdentityVerified !== true || !reported || typeof reported !== 'object' || Array.isArray(reported)
    || !('id' in reported) || String(reported.id) !== externalId
    || !('name' in reported) || typeof reported.name !== 'string' || normalizeText(reported.name) !== normalizeText(name)
    || !('region' in reported) || typeof reported.region !== 'string') return false;
  const nameKey = (value: string) => projectSearchName(normalizeText(value)).normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]/gu, '');
  const names = [target.projectName ?? '', ...(target.projectAliases ?? [])];
  const city = normalizeText(target.city ?? '').replace(/^(?:город\s+|г\.\s*)/iu, '');
  const region = normalizeText(reported.region).replace(/^(?:город\s+|г\.\s*)/iu, '');
  return !!region && names.some(candidate => nameKey(name) === nameKey(candidate)) && cityAliases(city).some(alias => nameKey(alias) === nameKey(region));
}

/** A native object anchor disambiguates phases; shared names and developer BINs never do. */
function homeportalObjectAnchor(externalId: string, metadata: Record<string, unknown>, target: SourceTarget): boolean {
  const nativeIds = (target.sourceUrls ?? []).flatMap(value => {
    const url = new URL(value);
    const match = url.hostname === 'api.homeportal.kz' ? /^\/api\/v1\/objects-detail\/(\d+)\/?$/.exec(url.pathname)
      : /^(?:www\.)?homeportal\.kz$/.test(url.hostname) ? /^\/(?:ru\/|kk\/|kz\/)?projects\/(\d+)\/?$/.exec(url.pathname) : null;
    return match ? [match[1]!] : [];
  });
  if (nativeIds.length) return nativeIds.length === 1 && nativeIds[0] === externalId;
  const reported = metadata.sourceReported;
  if (!reported || typeof reported !== 'object' || Array.isArray(reported)) return false;
  const cadastral = 'cadastralNumber' in reported && typeof reported.cadastralNumber === 'string' ? reported.cadastralNumber.replace(/[-:\s]/gu, '') : '';
  if (target.cadastralNumbers?.length) return /^\d{12}$/u.test(cadastral)
    && target.cadastralNumbers.length === 1 && target.cadastralNumbers[0]!.replace(/[-:\s]/gu, '') === cadastral;
  return !!target.address?.trim() && 'address' in reported && typeof reported.address === 'string'
    && normalizeText(target.address).toLocaleLowerCase('ru') === normalizeText(reported.address).toLocaleLowerCase('ru');
}
function verifiedKrishaSaleProofForProject(normalized: NormalizedSourceRecord, projectId: string): boolean {
  if (normalized.sourceId !== 'krisha-projects' || normalized.kind !== 'advertisement'
    || normalized.metadata.nativeIdentityVerified !== true
    || normalized.identity?.status !== 'matched' || normalized.identity.method !== 'programmatic'
    || normalized.identity.subject?.type !== 'project' || normalized.identity.subject.id !== projectId) return false;
  const sale = normalized.metadata.krishaSale;
  if (!sale || typeof sale !== 'object' || Array.isArray(sale)) return false;
  const saleFacts = sale as Record<string, unknown>;
  const complexId = typeof saleFacts.complexId === 'string' ? saleFacts.complexId : '';
  if (!/^\d+$/u.test(complexId) || saleFacts.nativeId !== normalized.externalId) return false;
  const evidence = normalized.identity.evidence;
  const cardLinkLocator = `html:.complex-cards--search .complex-card[data-complex-id="${complexId}"] a.complex-card__main-block`;
  const catalogueLinks = evidence.filter(proof => proof.locator === cardLinkLocator);
  const cardIds = evidence.filter(proof => proof.locator === 'json:window.data.complex.id' && proof.quote === complexId);
  const saleLinks = evidence.filter(proof => proof.sourceUrl === normalized.url
    && proof.locator === 'html:.offer__advert-short-info a[href]');
  const saleIds = evidence.filter(proof => proof.sourceUrl === normalized.url
    && proof.locator === 'json:window.data.advert.complexId' && proof.quote === complexId);
  if (catalogueLinks.length !== 1 || cardIds.length !== 1 || saleLinks.length !== 1 || saleIds.length !== 1) return false;
  try {
    const cardUrl = new URL(cardIds[0]!.sourceUrl);
    const catalogueSourceUrl = new URL(catalogueLinks[0]!.sourceUrl);
    const catalogueUrl = new URL(catalogueLinks[0]!.quote!, catalogueSourceUrl);
    const saleUrl = new URL(saleLinks[0]!.quote!, normalized.url);
    const saleSourceUrl = new URL(normalized.url);
    return [cardUrl, catalogueSourceUrl, catalogueUrl, saleUrl, saleSourceUrl].every(url => url.protocol === 'https:' && url.hostname === 'krisha.kz')
      && /^\/complex\/show\/[^/]+\/[^/]+\/?$/u.test(cardUrl.pathname)
      && catalogueSourceUrl.pathname === '/complex/search/'
      && saleSourceUrl.pathname === `/a/show/${normalized.externalId}`
      && catalogueUrl.pathname === cardUrl.pathname && saleUrl.pathname === cardUrl.pathname
      && catalogueUrl.origin === cardUrl.origin && saleUrl.origin === cardUrl.origin;
  } catch { return false; }
}

/** Native IDs and source-side city distinguish a discovered object from a same-name/phase candidate. */
export async function prepareResearchNormalized(normalized: NormalizedSourceRecord, options: ResearchIngestOptions): Promise<SourceTarget> {
  normalized.metadata.researchRequestId = options.requestId;
  if (options.nativePhase) {
    // A phase parcel lookup is useful evidence, but its number is not a root-project parcel claim.
    normalized.metadata.researchNativePhaseQuery = options.nativePhase;
    normalized.identity = { status: 'ambiguous', subject: null, method: 'programmatic',
      evidence: normalized.identity?.evidence ?? [], reasons: [`Кадастровый запрос относится только к ${options.nativePhase.partName}; принадлежность участка всему ЖК не устанавливалась.`] };
    for (const geometry of normalized.geometries) geometry.relation = 'candidate';
    return options.target;
  }
  const native = ['homeportal-search', 'homeportal-detail'].includes(normalized.sourceId) && !!normalized.project;
  const sourceCity = normalized.metadata.sourceCity;
  const sourceCityId = sourceCity && typeof sourceCity === 'object' && 'id' in sourceCity ? String(sourceCity.id) : undefined;
  const exactName = (name: string) => projectSearchName(name).normalize('NFKC').toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  delete normalized.metadata.researchNativeIdentityConfirmed;
  if (native && (!(options.nativeUnique || homeportalObjectAnchor(normalized.externalId, normalized.metadata, options.target)) || !options.nativeCityId || sourceCityId !== options.nativeCityId || exactName(normalized.project!.name) !== exactName(options.nativeExpectedName ?? options.target.projectName ?? ''))) {
    normalized.identity = { status: 'ambiguous', subject: null, method: 'programmatic', evidence: normalized.provenance.filter(item => item.quote && normalized.text.includes(item.quote)), reasons: ['Карточка сохранена как кандидат: точное имя и город недостаточны при нескольких объектах/очередях; нужен единственный объект каталога либо его точный URL, кадастровый номер или адрес.'] };
    return options.target;
  }
  const krisha = normalized.sourceId === 'krisha-projects' && normalized.kind === 'project' && !!normalized.project;
  if (krisha) {
    const identity = normalized.identity;
    if (!normalized.project || !krishaNativeMatchesTarget(normalized.metadata, normalized.externalId, normalized.project.name, options.target)
      || identity?.status !== 'matched' || identity.method !== 'programmatic'
      || identity.subject?.type !== 'project' || identity.subject.id !== options.target.projectId) {
      normalized.identity = { status: identity?.status === 'unrelated' ? 'unrelated' : 'ambiguous', subject: null, method: 'programmatic',
        evidence: identity?.evidence ?? [], reasons: [...(identity?.reasons ?? []), 'Нативная карточка Krisha не подтверждена каталогом, именем и городом источника; текст объявления не заменяет эту проверку.'] };
      return options.target;
    }
  }
  const root = await readJob(options.requestId);
  if (!root || root.cancelRequested || root.status === 'cancelled' || !isResearchRequest(root) || typeof root.payload.projectId !== 'string') throw new Error('Исследование остановлено или его предмет не найден');
  const current = await readState({ collectionSubject: { type: 'project', id: root.payload.projectId } });
  const currentProject = current.projects.find(project => project.id === root.payload.projectId && !project.archivedAt && !project.redirectedTo);
  if (!currentProject) throw new Error('Текущий предмет исследования не найден');
  const withNativeName = (value: SourceTarget): SourceTarget => krisha
    && ![value.projectName, ...(value.projectAliases ?? [])].some(name => name && exactName(name) === exactName(normalized.project!.name))
    ? { ...value, projectAliases: [...(value.projectAliases ?? []), normalized.project!.name] } : value;
  let target = withNativeName(projectTarget(currentProject, current.companies, [], options.target.projectScope));
  // Keep the original hash; accept a new point only after confirming the same native complex is already mapped to this project.
  if (normalized.sourceId === 'krisha-projects' && normalized.kind === 'advertisement'
    && options.target.projectId === currentProject.id && target.projectId === currentProject.id
    && verifiedKrishaSaleProofForProject(normalized, currentProject.id)) {
    const originalScope = { ...options.target };
    const canonicalScope = { ...target };
    const originalPoint = originalScope.point;
    const canonicalPoint = canonicalScope.point;
    let pointCompatible = isDeepStrictEqual(originalPoint, canonicalPoint);
    if (!pointCompatible && originalPoint === undefined && canonicalPoint) {
      const complexId = String((normalized.metadata.krishaSale as Record<string, unknown>).complexId);
      const nativeProject = await getPool().query<{ verified: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM source_records r JOIN materials m ON m.id=r.material_id
          WHERE r.dataset=$3 AND r.project_id=$1 AND r.source_id='krisha-projects' AND r.external_id=$2
            AND m.payload#>>'{metadata,nativeIdentityVerified}'='true'
            AND m.payload#>>'{metadata,sourceReported,id}'=$2) AS verified`,
        [currentProject.id, complexId, getActiveDataset()]);
      pointCompatible = nativeProject.rows[0]?.verified === true;
    }
    if (pointCompatible) {
      for (const scope of [originalScope, canonicalScope]) {
        delete scope.projectName;
        delete scope.projectAliases;
        delete scope.address;
        delete scope.point;
      }
      if (isDeepStrictEqual(originalScope, canonicalScope)) {
        guardResearchPhase(normalized, target);
        if (normalized.identity?.status === 'matched' && normalized.identity.subject?.type === 'project'
          && normalized.identity.subject.id === currentProject.id) return options.target;
      }
    }
  }
  if (!native && !krisha) {
    const previous = normalized.identity;
    if (options.target.companyId && !options.target.projectId) {
      const company = current.companies.find(company => company.id === options.target.companyId && target.companies?.some(mapping => mapping.id === company.id));
      if (company) target = companyTarget(company, current.regions.find(city => city.id === options.regionId));
    }
    const sameTargetContext = isDeepStrictEqual(options.target, target);
    const currentParcelProof = previous?.status === 'matched' && previous.method === 'programmatic'
      && previous.subject?.type === 'project' && previous.subject.id === target.projectId
      && normalized.geometries.some(geometry => geometry.kind === 'land_parcel' && geometry.validation === 'valid' && geometry.relation === 'confirmed');
    if (!previous || previous.status === 'matched' && !sameTargetContext && !currentParcelProof) normalized.identity = matchSourceTarget(normalized.text, target, normalized.url, 'publication');
    guardResearchPhase(normalized, target);
    return target;
  }
  const nativeSources = krisha ? ['krisha-projects'] : ['homeportal-search', 'homeportal-detail'];
  const previous = await getPool().query<{ project_id: string }>("SELECT DISTINCT r.project_id FROM source_records r JOIN projects p ON p.id=r.project_id WHERE r.dataset=$4 AND p.dataset=$4 AND r.source_id=ANY($3::text[]) AND r.external_id=$1 AND p.city_id=$2 AND p.redirected_to IS NULL AND p.payload->>'archivedAt' IS NULL", [normalized.externalId, options.regionId, nativeSources, getActiveDataset()]);
  if (previous.rows.length === 1 && previous.rows[0]!.project_id !== target.projectId) {
    const canonicalId = previous.rows[0]!.project_id;
    const canonical = await readState({ collectionSubject: { type: 'project', id: canonicalId } });
    const project = canonical.projects.find(project => project.id === canonicalId);
    if (project) {
      target = withNativeName(projectTarget(project, canonical.companies, [], options.target.projectScope));
      await mutateState(state => {
        const root = state.jobs.find(job => job.id === options.requestId)!;
        const pending = state.projects.find(project => project.id === currentProject.id);
        const actual = state.projects.find(project => project.id === canonicalId)!;
        if(root.cancelRequested||root.status==='cancelled'||actual.archivedAt||pending?.archivedAt)throw new Error('Исследование остановлено или ЖК убран из каталога');
        root.payload.projectId = canonicalId;
        if (pending?.id.startsWith('project-research-')) {
          pending.redirectedTo = canonicalId;
          for (const material of state.materials) for (const link of material.links.filter(link => link.confirmed && link.subject.type === 'project' && link.subject.id === pending.id)) {
            if (isHomeportalRegistryMaterial(material, state.sources.find(source => source.id === material.sourceId))) continue;
            const version = material.versions.find(version => version.id === material.currentVersionId);
            const checks = sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
            const prior = checks.success && material.metadata.identityContentHash === version?.significantHash ? checks.data[`project:${pending.id}`] : undefined;
            let match: NormalizedSourceRecord['identity'];
            if (material.sourceId === 'krisha-projects') {
              const record = state.records.find(record => record.sourceId === material.sourceId && record.materialId === material.id && record.projectId === pending.id);
              if (record && version && prior?.status === 'matched' && prior.method === 'programmatic'
                && prior.subject?.type === 'project' && prior.subject.id === pending.id
                && krishaNativeMatchesTarget(material.metadata, record.externalId, version.title, target)) {
                const scoped = { text: version.text, title: version.title, url: material.url ?? normalized.url,
                  identity: { ...prior, subject: { type: 'project' as const, id: canonicalId } } };
                guardResearchPhase(scoped, target);
                match = scoped.identity;
              }
            } else for (const text of [...(prior?.evidence.flatMap(evidence => evidence.quote ? [evidence.quote] : []) ?? []), ...(version ? [version.text] : [])]) {
              const scoped = { text, title: material.title, url: material.url ?? normalized.url, identity: matchSourceTarget(text, target, material.url ?? normalized.url, 'publication') };
              guardResearchPhase(scoped, target);
              if (scoped.identity.status === 'matched' && scoped.identity.subject?.type === 'project' && scoped.identity.subject.id === canonicalId) { match = scoped.identity; break; }
            }
            if (match?.status === 'matched' && match.subject?.type === 'project' && match.subject.id === canonicalId) {
              const existing = material.links.find(other => other.id !== link.id && other.subject.type === 'project' && other.subject.id === canonicalId && other.confirmed);
              if (existing) material.links = material.links.filter(other => other.id !== link.id);
              else { link.subject.id = canonicalId; link.basis = `auto:source-identity:programmatic ${match.reasons.join('; ')}`; }
              if (!actual.materialIds.includes(material.id)) actual.materialIds.push(material.id);
              if (checks.success) {
                const updated = { ...checks.data };
                delete updated[`project:${pending.id}`];
                updated[`project:${canonicalId}`] = match;
                material.metadata.identityChecks = updated;
              }
              for (const record of state.records.filter(record => record.materialId === material.id && record.projectId === pending.id)) record.projectId = canonicalId;
              if (material.sourceId === 'krisha-projects' && version) {
                const geometries = pending.geometries.filter(geometry => geometry.sourceId === material.sourceId
                  && material.versions.some(capture => capture.sourceVersionId === geometry.sourceVersionId));
                for (const geometry of geometries) if (!actual.geometries.some(existing => existing.id === geometry.id)) actual.geometries.push(geometry);
                const currentPoint = geometries.findLast(geometry => geometry.kind === 'project_point' && geometry.sourceVersionId === version.sourceVersionId);
                if (!actual.point && currentPoint) actual.point = currentPoint.geojson.coordinates as [number, number];
                if (pending.point && geometries.some(geometry => geometry.kind === 'project_point' && isDeepStrictEqual(geometry.geojson.coordinates, pending.point))) pending.point = null;
                const moved = new Set(geometries.map(geometry => geometry.id));
                pending.geometries = pending.geometries.filter(geometry => !moved.has(geometry.id));
                const reported = material.metadata.sourceReported;
                if (!actual.address.trim() && reported && typeof reported === 'object' && 'address' in reported && typeof reported.address === 'string') actual.address = normalizeText(reported.address);
                if (material.url && !actual.sourceUrls.includes(material.url)) actual.sourceUrls.push(material.url);
              }
              ensureResearchMaterialAnalysesInState(state, root, [material.id]);
            } else {
              link.confirmed = false;
              for (const record of state.records.filter(record => record.materialId === material.id && record.projectId === pending.id)) record.projectId = null;
            }
          }
        }
      }, { scope: { jobIds: [options.requestId], projectIds: [currentProject.id, canonicalId] } });
      await refreshProjectRisk(currentProject.id);
      await refreshProjectRisk(canonicalId);
    }
  }
  if (krisha) {
    // Catalogue identity belongs to its native name, not advertising prose about constituent phases.
    // Phase-specific claims keep their independent guards; canonical changes are reparsed by the caller.
    const scoped = { text: normalized.project!.name, title: normalized.project!.name, url: normalized.url, identity: normalized.identity };
    guardResearchPhase(scoped, target);
    normalized.identity = scoped.identity;
  } else {
    normalized.identity = { status: 'matched', subject: { type: 'project', id: target.projectId! }, method: 'programmatic',
      evidence: [{ sourceUrl: normalized.url, locator: 'json:$.data.basicData.name', quote: normalized.project!.name }],
      reasons: [`Точная карточка Homeportal ${normalized.externalId}; город источника ${sourceCityId}; ${options.nativeUnique ? 'единственный объект полного каталога' : 'объект подтверждён адресом, кадастровым номером или нативным URL'}; другие объекты и очереди не объединены.`] };
    normalized.metadata.researchNativeIdentityConfirmed = true;
  }
  return target;
}

export async function runResearchCoordinator(job: DurableJob): Promise<unknown> {
  const resuming = job.status === 'queued' && !!researchProgress(job).finishedAt;
  await setJobState(job.id, { status: 'running', stage: 'research-planning', error: null });
  await mutateState(state => {
    const root = state.jobs.find(candidate => candidate.id === job.id)!;
    if(root.cancelRequested||root.status==='cancelled')throw new Error('Исследование остановлено оператором');
    const progress = researchProgress(root);
    if (resuming) { progress.finishedAt = null; progress.status = 'collecting'; }
    if (!progress.planned) {
      const request = root.payload.request as { cityId: string; website?: string };
      const origins = new Set<string>();
      const sources = state.sources.filter(source => {
        if (!source.enabled || !source.discoveryEnabled || source.config.searchable === false) return false;
        const origin = String(source.config.sharedOrigin ?? source.id);
        if (origins.has(origin)) return false;
        origins.add(origin);
        return true;
      })
        .sort((a, b) => (a.adapterId === 'krisha-projects' ? -1 : a.adapterId === 'homeportal-search' ? 0 : a.adapterId === 'public-web-search' ? 1 : fastAdapters[a.adapterId] ? 2 : 3) - (b.adapterId === 'krisha-projects' ? -1 : b.adapterId === 'homeportal-search' ? 0 : b.adapterId === 'public-web-search' ? 1 : fastAdapters[b.adapterId] ? 2 : 3));
      const sourceJobIds: string[] = [];
      for (const source of sources) {
        const fast = fastAdapters[source.adapterId] === true;
        const child = createJobInState(state, { kind: 'discovery', key: `research-source-${root.id}-${source.id}`, subject: root.subject, sourceId: source.id, regionId: request.cityId,
          payload: { operation: 'research-source', researchRequestId: root.id, critical: root.payload.critical === true, ...(fast ? { fast: true } : {}) } });
        sourceJobIds.push(child.id);
      }
      root.payload.sourceJobIds = sourceJobIds;
      progress.planned = true; progress.expanded = true;
      progress.status = sources.length ? 'collecting' : 'failed';
      if (!sources.length) { progress.finishedAt = new Date().toISOString(); root.error = 'Нет включенных источников автоматического исследования'; }
    }
    root.result = progress; root.status = progress.finishedAt ? 'failed' : 'waiting'; root.stage = 'research'; root.finishedAt = progress.finishedAt;
  }, { scope: { jobIds: [job.id] } });
  if (resuming) await reconcileResearchRequest(job.id, { recoverLegacyBudget: true });
  await dispatchPendingJobs();
  return { researchRequestId: job.id, planned: true };
}

/** Each bounded pass checkpoints its own source cursor and records; first materials do not wait for pagination. */
export async function runResearchSource(job: DurableJob, ingest: ResearchIngest, serialize: ResearchSerializeRecords, parentSignal?: AbortSignal): Promise<unknown> {
  const requestId = String(job.payload.researchRequestId);
  const snapshot = await loadResearchSnapshot(requestId);
  if (!snapshot) throw new Error('Запрос исследования не найден');
  if (snapshot.root.cancelRequested || snapshot.root.status === 'cancelled') { await setJobState(job.id, { status: 'cancelled' }); return { cancelled: true }; }
  const source = snapshot.state.sources.find(source => source.id === job.sourceId);
  const adapter = source && getAdapter(source.adapterId);
  if (!source) throw new Error('Источник исследования не найден');
  await setJobState(job.id, { status: 'running', stage: 'discovering', error: null });
  const previous = (await readJob(job.id))?.result as Partial<ResearchSourceProgress> | null;
  const progress: ResearchSourceProgress = { materials: [], targetIndex: 0, targetDone: false, pendingRecords: [], seenRecordIds: [],
    nativeExactIds: [], nativeIncomplete: false, nativeConfirmationQueued: false, ...previous };
  if (progress.discoveryRetryState) {
    // Retry only this failed discovery; retain earlier failures and any new pending-record failure.
    progress.access = progress.discoveryRetryState.access;
    progress.nativeIncomplete = progress.discoveryRetryState.nativeIncomplete;
    delete progress.discoveryRetryState;
  }
  let activeRecord: { pending: QueuedResearchRecord; key: string } | undefined;
  // An explicit retry of a finished, failed search must actually search again.
  // Pagination resumes retain their cursor; successfully saved records remain deduplicated.
  if (job.status === 'queued' && job.stage === 'source-finished'
    && ['public-web-search', 'project-documents', 'gov-publications'].includes(source.adapterId)
    && progress.targets?.length && progress.targetIndex >= progress.targets.length
    && !progress.pendingRecords.length && !progress.cursor
    && ['error', 'unavailable', 'rate_limited'].includes(progress.access?.status ?? '')) {
    if (progress.recordFailures?.length) {
      const failedKeys = new Set(progress.recordFailures.map(failure => failure.key));
      progress.seenRecordIds = progress.seenRecordIds.filter(key => !failedKeys.has(key));
      delete progress.recordFailures;
    }
    progress.targetIndex = 0; progress.targetDone = false;
    progress.access = undefined; progress.pauseSignature = undefined; progress.stalledPasses = 0;
  }
  const access = (status: SourceAccess['status'], message: string): SourceAccess => ({ status, message, checkedAt: new Date().toISOString() });
  const finish = async (outcome: SourceAccess) => {
    if (outcome.status === 'available' && progress.recordFailures?.length) {
      outcome = access('error', `Поиск завершен с пропущенными записями: ${progress.recordFailures.length}; причины и число попыток сохранены в контрольной точке источника`);
    }
    progress.access = outcome;
    const status = outcome.status === 'available' ? 'completed' : ['needs_configuration', 'needs_authentication'].includes(outcome.status) ? 'needs_configuration'
      : ['permission_required', 'needs_user_action', 'forbidden'].includes(outcome.status) ? 'needs_user_action' : ['no_coverage', 'not_found', 'unsupported', 'unavailable', 'rate_limited'].includes(outcome.status) ? 'waiting' : 'failed';
    await recordSourceAccess(source.id, outcome);
    await setJobState(job.id, { status, stage: outcome.status === 'available' ? 'collection_complete' : 'source-finished', progress: 100, error: outcome.status === 'available' ? null : outcome.message, result: progress });
    await reconcileResearchRequest(requestId);
    await dispatchPendingJobs();
    return progress;
  };
  const interruptRecord = (outcome: SourceAccess) => {
    if (!activeRecord) return;
    const { pending, key } = activeRecord;
    activeRecord = undefined;
    pending.interruptedAttempts = (pending.interruptedAttempts ?? 0) + 1;
    if (pending.interruptedAttempts < interruptedRecordPassLimit) return;
    const failure = access('error', `Запись ${pending.record.externalId} пропущена после ${pending.interruptedAttempts} прерванных проходов: ${outcome.message}`);
    (progress.recordFailures ??= []).push({ key, externalId: pending.record.externalId, url: pending.record.url,
      targetIndex: progress.targetIndex, attempts: pending.interruptedAttempts, access: failure });
    progress.access = failure;
    if (source.adapterId === 'homeportal-search') progress.nativeIncomplete = true;
    progress.pendingRecords.shift();
    if (!progress.seenRecordIds.includes(key)) progress.seenRecordIds.push(key);
  };
  const continueLater = async () => {
    const signature = JSON.stringify([progress.targetIndex, progress.cursor, progress.targetDone,
      progress.pendingRecords.map(item => [item.record.externalId, item.interruptedAttempts ?? 0]), progress.seenRecordIds.length]);
    progress.stalledPasses = progress.pauseSignature === signature ? (progress.stalledPasses ?? 0) + 1 : 0;
    progress.pauseSignature = signature;
    if (progress.stalledPasses >= 2) return finish(access('error', 'Ограниченные проходы не продвигают курсор или очередь источника; продолжение сохранено, бесконечный повтор остановлен'));
    // Only the first bounded pass is interactive. Preserve the cursor and tail,
    // but let other sources' first passes run before this catalogue/document continuation.
    await mutateState(state => {
      const child = state.jobs.find(candidate => candidate.id === job.id);
      if (child) child.payload.critical = false;
    }, { scope: { jobIds: [job.id] } });
    await setJobState(job.id, { status: 'queued', stage: 'source-pagination', nextRunAt: new Date(Date.now() + source.schedule.minDelayMs).toISOString(), result: progress, error: null });
    await reconcileResearchRequest(requestId);
    await dispatchPendingJobs();
    return progress;
  };
  const recordSaved = async (saved: IngestSourceResult) => {
    const persisted = (await readJob(job.id))?.result as NamedCompanyProgress | null;
    if (persisted?.namedCompanyClaims) progress.namedCompanyClaims = persisted.namedCompanyClaims;
    if (!progress.materials.includes(saved.materialId)) progress.materials.push(saved.materialId);
    await recordResearchMaterial(requestId, job.id, saved);
    await dispatchPendingJobs();
  };
  if (!source.enabled || !source.discoveryEnabled) return finish(access('no_coverage', 'Источник выключен в настройках'));
  if (!adapter || !adapter.capabilities.discovery) return finish(access('unsupported', 'Исполняемый адаптер поиска не зарегистрирован'));
  if (source.config.automatedCollection !== true) return finish(access('permission_required', 'Автоматический сбор не разрешен настройками источника'));
  const cityCoverage = source.coverage.find(coverage => coverage.regionId === snapshot.request.cityId);
  if (cityCoverage?.supported !== true && !(source.adapterId === 'krisha-projects' && !cityCoverage)) return finish(access('no_coverage', 'Источник не настроен для выбранного города; другой город не подставлялся'));
  const project = snapshot.project;
  if (!project) return finish(access('error', 'Сохраненный предмет исследования не найден'));
  const initialDeveloperNames = pendingNamedCompanies(snapshot.state, requestId)
    .filter(claim => claim.role === 'developer').map(claim => claim.name);
  const target = projectTarget(project, snapshot.state.companies, source.adapterId === 'meta-ads' ? [] : initialDeveloperNames, 'whole_complex');
  const city = snapshot.state.regions.find(city => city.id === snapshot.request.cityId)!;
  const coverage = source.coverage.find(coverage => coverage.regionId === city.id);
  if (!progress.targets) {
    const targets = source.adapterId === 'data-egov' || source.config.collectionScope === 'company' ? (target.companies ?? []).flatMap(mapping => {
      const company = snapshot.state.companies.find(company => company.id === mapping.id);
      return company ? [companyTarget(company, city)] : [];
    }) : [target];
    if (!targets.length && source.config.targetRequirements !== 'either') return finish(access('needs_configuration', 'БИН связанного юридического лица не установлен источниками; посторонние компании не проверялись'));
    if (!target.bins?.length && source.config.targetRequirements === 'bin') return finish(access('needs_configuration', 'Для источника нужен установленный источниками БИН участника проекта'));
    if (source.config.targetRequirements === 'url' && !snapshot.request.website && typeof source.config.url !== 'string') return finish(access('needs_configuration', 'Источник требует конкретную ссылку на документ или карточку'));
    // Freeze only the discovery query context. Ingestion re-reads the actual root identity after every fetch.
    progress.targets = targets.length ? targets : source.adapterId === 'data-egov' ? [] : [target];
    if (['public-web-search', 'google-news', 'gdelt-news', 'google-ads', 'meta-ads'].includes(source.adapterId)) {
      const developerTargets: SourceTarget[] = [];
      const initialKeys = new Set<string>(source.adapterId === 'meta-ads' ? [] : initialDeveloperNames.slice(0, 1).map(legalNameKey));
      for (const name of (source.adapterId === 'meta-ads' ? initialDeveloperNames : initialDeveloperNames.slice(1))) {
        const key = legalNameKey(name);
        if (!key || initialKeys.has(key)) continue;
        initialKeys.add(key);
        const developerTarget = projectTarget(project, [], [name], target.projectScope);
        if (source.adapterId === 'public-web-search') developerTargets.push(developerTarget);
        else progress.targets.push(developerTarget);
      }
      // Saved targetIndex/cursor pairs remain untouched. On new plans, run each
      // separately confirmed developer intent before broad project candidates.
      if (source.adapterId === 'public-web-search' && developerTargets.length)
        progress.targets = [...developerTargets, ...progress.targets];
    }
    if (source.adapterId === 'public-web-search') {
      progress.targets.push(...(target.companies ?? []).flatMap(mapping => {
        const company = snapshot.state.companies.find(company => company.id === mapping.id);
        return company && mapping.bins.length ? [companyTarget(company, city)] : [];
      }));
    }
    if (source.adapterId === 'egkn') {
      for (const phase of researchPhaseParcelTargets(project, snapshot.state.companies, snapshot.state.materials)) {
        (progress.nativePhaseTargets ??= {})[progress.targets.length] = phase.phase;
        progress.targets.push(phase.target);
      }
    }
  }
  const native = source.adapterId === 'homeportal-search';
  const recordLimit = native ? RESEARCH_LIMITS.nativeRecords : RESEARCH_LIMITS.recordsPerSource;
  const requestLimit = Math.min(source.schedule.maxRequestsPerRun, RESEARCH_LIMITS.requestsPerSource);
  const deadline = new AbortController();
  // Only transport receives the pass deadline; semantic parsing retains operator cancellation and its own model budget.
  const signal = parentSignal ?? new AbortController().signal;
  const networkSignal = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(new DOMException('Источник не завершил ограниченный проход за 35 секунд', 'TimeoutError')), RESEARCH_LIMITS.sourceTimeoutMs);
  timer.unref();
  let requests = 0; let processed = 0; let budgetExhausted = false;
  try {
    const budgetedContext = (base: ConnectorContext, selected?: SourceTarget): ConnectorContext => {
      if (selected?.projectId && snapshot.request.website && ['public-web-search', 'project-documents'].includes(source.adapterId)) {
        const websites = Array.isArray(base.settings?.targetWebsiteUrls) ? base.settings.targetWebsiteUrls.filter((value): value is string => typeof value === 'string') : [];
        base = { ...base, settings: { ...base.settings, targetWebsiteUrls: [...new Set([...websites, snapshot.request.website])] } };
      }
      const budgetedHttp = (http: HttpClient): HttpClient => ({ async request(url, options = {}) {
        networkSignal.throwIfAborted();
        if (++requests > requestLimit) { budgetExhausted = true; return { access: access('no_coverage', sourcePassBudgetMessage) }; }
        const documentMaxBytes = documentByteLimit(options.documentMaxBytes);
        return http.request(url, { ...options, documentMaxBytes, signal: options.signal ? AbortSignal.any([networkSignal, options.signal]) : networkSignal,
          limits: { ...options.limits, timeoutMs: Math.min(options.limits?.timeoutMs ?? Infinity, documentMaxBytes === undefined ? RESEARCH_LIMITS.requestTimeoutMs : RESEARCH_LIMITS.sourceTimeoutMs),
            maxBytes: Math.min(options.limits?.maxBytes ?? Infinity, 15 * 1024 * 1024) } });
      } });
      return { ...base,
        requestBudgetExhausted: () => budgetExhausted || requests >= requestLimit,
        consumeSearchRequest: () => {
          networkSignal.throwIfAborted();
          if (requests >= requestLimit) { budgetExhausted = true; return false; }
          requests += 1;
          return true;
        },
        extractMaterial: undefined, http: budgetedHttp(base.http!), ...(base.browser ? { browser: {
          securityPolicy: 'public-network-only' as const, capture: (input) => {
            networkSignal.throwIfAborted();
            if (++requests > requestLimit) { budgetExhausted = true; throw new Error('Достигнут лимит браузерных обращений источника'); }
            return base.browser!.capture({ ...input, signal: input.signal ? AbortSignal.any([networkSignal, input.signal]) : networkSignal, timeoutMs: Math.min(input.timeoutMs, 20_000) });
          },
          ...(base.browser.withGoogleAdsHttp ? { withGoogleAdsHttp: <T>(input: { signal?: AbortSignal }, use: (http: HttpClient) => Promise<T>) => {
            networkSignal.throwIfAborted();
            return base.browser!.withGoogleAdsHttp!({ signal: input.signal ? AbortSignal.any([networkSignal, input.signal]) : networkSignal },
              http => use(budgetedHttp(http)));
          } } : {}),
        } } : {}) };
    };
    let contextTargetIndex = progress.targetIndex;
    let context = budgetedContext(await withTargetWebPresence(createConnectorContext(source, signal), source, progress.targets[contextTargetIndex] ?? target), progress.targets[contextTargetIndex] ?? target);
    await enqueueLinkedInstagramProfiles(source, context, progress.targets[contextTargetIndex] ?? target, job);
    const resolveNames = async (): Promise<'finished' | 'continue' | SourceAccess> => {
      const current = await loadResearchSnapshot(requestId);
      if (!current) throw new Error('Запрос исследования не найден');
      const claims = pendingNamedCompanies(current.state, requestId);
      const outcomes = progress.nameOutcomes ??= [];
      const next = claims.find(claim => {
        const previous = outcomes.find(outcome => outcome.key === legalNameKey(claim.name));
        return !previous || previous.status === 'resolved' && !previous.claimIds.includes(claim.id);
      });
      if (!next) return 'finished';
      const key = legalNameKey(next.name);
      const matching = claims.filter(claim => legalNameKey(claim.name) === key);
      let outcome = outcomes.find(outcome => outcome.key === key);
      let registration = outcome?.registration;
      let recordsProcessed = 1;
      if (!outcome) {
        // Persist this bounded response before parsing; a long Luna call cannot erase its remaining registrations.
        if (progress.namedLookup?.key !== key) {
          const discovered = await adapter.discover({ query: next.name, limit: 5 }, context);
          parentSignal?.throwIfAborted();
          await recordSourceAccess(source.id, discovered.access);
          if (budgetExhausted) return 'continue';
          if (discovered.access.status !== 'available') {
            if (!['needs_authentication', 'needs_configuration', 'permission_required', 'needs_user_action', 'forbidden'].includes(discovered.access.status))
              outcomes.push({ key, name: next.name, status: 'unresolved', claimIds: matching.map(claim => claim.id) });
            return discovered.access;
          }
          progress.access = discovered.access;
          progress.namedLookup = { key, complete: !discovered.nextCursor && discovered.records.length <= 5,
            pending: await serialize(discovered.records.slice(0, 5)), captures: [] };
          await setJobState(job.id, { stage: 'resolving-company-name', result: progress });
        }
        const lookupProgress = progress.namedLookup;
        while (lookupProgress.pending.length) {
          if (deadline.signal.aborted || budgetExhausted || requests >= requestLimit) return 'continue';
          signal.throwIfAborted();
          const queued = lookupProgress.pending[0]!;
          const retained = queued.discoveryDocument;
          const record = { ...queued.record, ...(retained ? { document: { ...retained, body: await storage.get(retained.storageKey) } } : {}) };
          const fetched = await adapter.fetch(record, context);
          parentSignal?.throwIfAborted();
          if (budgetExhausted || deadline.signal.aborted && fetched.access.status !== 'available') return 'continue';
          if (fetched.access.status !== 'available' || !fetched.document) { lookupProgress.complete = false; lookupProgress.pending = []; break; }
          const normalized = await adapter.normalize(fetched, context);
          const { saved } = await processCollectedMaterial({ source, context, normalized, document: fetched.document, deferSemantics: true,
            persist: value => ingestSourceRecord({ normalized: value, document: fetched.document, regionId: city.id, immediateAnalysis: true, research: { requestId, sourceJobId: job.id } }) });
          await recordSaved(saved);
          // Registry JSON bypasses semantic reading, so it has no material retry
          // snapshot. The bounded lookup owns its durable normalized row input.
          const inputStorageKey = (await storage.put(Buffer.from(JSON.stringify(normalized), 'utf8'), 'private')).key;
          lookupProgress.captures.push({ inputStorageKey,
            capture: { materialId: saved.materialId, sourceVersionId: saved.sourceVersionId, rawHash: normalized.rawHash, significantHash: normalized.significantHash } });
          lookupProgress.pending.shift();
          await setJobState(job.id, { stage: 'resolving-company-name', result: progress });
          parentSignal?.throwIfAborted();
        }
        const lookup = await Promise.all(lookupProgress.captures.map(async item => ({ capture: item.capture,
          normalized: JSON.parse(Buffer.from(await storage.get(item.inputStorageKey)).toString('utf8')) as NormalizedSourceRecord })));
        recordsProcessed = Math.max(1, lookup.length);
        const selected = lookupProgress.complete ? selectNamedRegistration(next.name, lookup.map(item => item.normalized)) : null;
        if (selected) {
          const capture = lookup.find(item => item.normalized === selected.record)!.capture;
          registration = { ...capture, name: selected.name, bin: selected.bin, lookup: lookup.map(item => item.capture) };
        }
        outcome = { key, name: next.name, status: registration ? 'resolved' : 'unresolved', claimIds: [], ...(registration ? { registration } : {}) };
        outcomes.push(outcome);
        delete progress.namedLookup;
      }
      if (registration) {
        const result = await resolveNamedResearchCompany({ requestId, sourceJobId: job.id, query: next.name, registration, claims: matching,
          materialIds: current.state.materials.map(material => material.id) });
        outcome.claimIds = [...new Set([...outcome.claimIds, ...result.claimIds])];
        // A withdrawn capture cannot keep waking this job for an otherwise processed lookup.
        if (!result.companyId) outcome.status = 'unresolved';
      } else outcome.claimIds = matching.map(claim => claim.id);
      processed += recordsProcessed;
      await setJobState(job.id, { stage: 'resolving-company-name', result: progress });
      return 'continue';
    };
    while (true) {
      signal.throwIfAborted();
      if ((await readJob(job.id))?.cancelRequested) throw new Error('Задание остановлено оператором');
      if (!progress.pendingRecords.length && progress.targetDone) {
        // A city-filtered catalogue can still contain a same-name object elsewhere.
        // Resolve it only after every exact candidate has an acquired detail capture;
        // listing addresses and the requested city are not proof of the source city.
        if (native && !progress.nativeIncomplete && !progress.nativeConfirmationQueued && progress.nativeExactIds.length > 1
          && progress.nativeExactIds.every(id => progress.nativeVersions?.[id])) {
          const retained = progress.nativeExactIds.map(id => progress.nativeVersions![id]!);
          const captures = await getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=ANY($1::text[])',
            [retained.map(item => item.sourceVersionId)]);
          const names = (name: string) => projectSearchName(name).normalize('NFKC').toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
          const candidates = captures.rows.map(({ payload: version }) => {
            const city = version.metadata.sourceCity;
            const reported = version.metadata.sourceReported;
            return { version, cityId: city && typeof city === 'object' && 'id' in city && city.id != null ? String(city.id) : null,
              name: reported && typeof reported === 'object' && 'title' in reported && typeof reported.title === 'string' ? reported.title : null };
          });
          if (candidates.length === retained.length && candidates.every(item => item.version.sourceId === source.id && item.cityId && item.name)) {
            let matches = candidates.filter(item => item.cityId === String(coverage?.externalIds?.cityId ?? city.externalIds?.['homeportal-search'] ?? '')
              && names(item.name!) === names(snapshot.request.name));
            if (matches.length > 1) {
              const current = await loadResearchSnapshot(requestId);
              if (current?.project) {
                const actualTarget = projectTarget(current.project, current.state.companies);
                matches = matches.filter(item => homeportalObjectAnchor(item.version.externalId, item.version.metadata, actualTarget));
              }
            }
            if (matches.length === 1) {
              const candidate = progress.nativeVersions![matches[0]!.version.externalId]?.candidate;
              if (candidate) {
                progress.pendingRecords.push({ ...candidate, nativeUnique: true });
                progress.nativeConfirmationQueued = true;
                await setJobState(job.id, { stage: 'fetching', result: progress });
                continue;
              }
            }
          }
        }
        progress.targetIndex++; progress.cursor = undefined; progress.targetDone = false;
      }
      const targetsFinished = progress.targetIndex >= progress.targets.length;
      if (processed >= recordLimit || budgetExhausted || requests >= requestLimit || deadline.signal.aborted) return await continueLater();
      if (targetsFinished) {
        if (source.adapterId === 'data-egov') {
          const names = await resolveNames();
          if (names === 'continue') continue;
          if (names !== 'finished') return await finish(names);
        }
        return await finish(progress.access ?? access('available', 'Поиск источника завершен; отсутствие находок не доказывает отсутствие фактов'));
      }
      const selected = progress.targets[progress.targetIndex]!;
      const recordKey = (externalId: string) => source.adapterId === 'public-web-search' && !selected.projectId && selected.companyId
        ? JSON.stringify([selected.companyId, selected.bins, externalId]) : externalId;
      if (contextTargetIndex !== progress.targetIndex) {
        context = budgetedContext(await withTargetWebPresence(createConnectorContext(source, signal), source, selected), selected);
        await enqueueLinkedInstagramProfiles(source, context, selected, job);
        contextTargetIndex = progress.targetIndex;
      }
      if (!progress.pendingRecords.length) {
        const metaDeveloperName = source.adapterId === 'meta-ads' && selected.projectId && typeof source.config.query !== 'string'
          ? selected.developerNames?.find(name => initialDeveloperNames.some(claim => legalNameKey(claim) === legalNameKey(name))) : undefined;
        const input = discoveryDefaults(source, { target: selected,
          ...(metaDeveloperName ? { query: metaDeveloperName } : {}),
          region: { id: city.id, name: city.name, externalIds: { ...city.externalIds, ...coverage?.externalIds } }, externalIds: coverage?.externalIds,
          limit: recordLimit, cursor: progress.cursor,
          ...(!native && selected.projectId && snapshot.request.website && source.adapterId === 'developer-page' ? { url: snapshot.request.website } : {}) });
        const discovered = await adapter.discover(input, context);
        parentSignal?.throwIfAborted();
        await recordSourceAccess(source.id, discovered.access);
        await recordHomeportalRegistryLookup(source.id, discovered.homeportalLookup, { target: selected, regionId: city.id, immediateAnalysis: true });
        parentSignal?.throwIfAborted();
        if (budgetExhausted && !discovered.records.length && !discovered.nextCursor) return await continueLater();
        const records = await serialize(discovered.records);
        parentSignal?.throwIfAborted();
        const passInterrupted = budgetExhausted || deadline.signal.aborted;
        // Local budget failures are transport interruptions, not a terminal source access result.
        if (discovered.access.status === 'no_coverage' && discovered.nextCursor && discovered.nextCursor !== progress.cursor
          && !records.length && !passInterrupted) {
          progress.access = discovered.access;
          progress.cursor = discovered.nextCursor;
          progress.targetDone = false;
          return await continueLater();
        }
        if (discovered.access.status !== 'available' && !passInterrupted) {
          progress.discoveryRetryState = { access: progress.access, nativeIncomplete: progress.nativeIncomplete };
          if (native) progress.nativeIncomplete = true;
          // A failed request may retain its retry cursor; it is not a successful page loop.
          progress.cursor = discovered.nextCursor ?? progress.cursor;
          progress.targetDone = false;
          progress.pendingRecords = records.filter(item => item.nativeUnique || !progress.seenRecordIds.includes(recordKey(item.record.externalId)));
          return await finish(discovered.access);
        }
        if (discovered.nextCursor && discovered.nextCursor === progress.cursor && !passInterrupted) {
          progress.access = access('error', 'Источник вернул тот же курсор следующей страницы; неполная история не выдается за полный поиск');
          progress.nativeIncomplete = true; progress.targetDone = true;
        } else { progress.targetDone = !discovered.nextCursor && !passInterrupted; progress.cursor = discovered.nextCursor ?? (passInterrupted ? progress.cursor : undefined); }
        if (native) {
          const key = (name: string) => projectSearchName(name).normalize('NFKC').toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
          for (const candidate of records.filter(item => item.record.title && key(item.record.title) === key(snapshot.request.name))) {
            if (!progress.nativeExactIds.includes(candidate.record.externalId)) progress.nativeExactIds.push(candidate.record.externalId);
            progress.nativeCandidate ??= candidate;
          }
          if (progress.nativeExactIds.length > 1) progress.nativeCandidate = undefined;
          if (progress.targetDone && !progress.nativeIncomplete && progress.nativeExactIds.length === 1 && progress.nativeCandidate && !progress.nativeConfirmationQueued) {
            const candidate = records.find(item => item.record.externalId === progress.nativeCandidate!.record.externalId);
            if (candidate) candidate.nativeUnique = true;
            else records.push({ ...progress.nativeCandidate, nativeUnique: true });
            progress.nativeConfirmationQueued = true;
          }
        }
        progress.pendingRecords = records.filter(item => item.nativeUnique || !progress.seenRecordIds.includes(recordKey(item.record.externalId)));
        // Persist the whole page before fetching: a crash can replay a record, never lose a cursor or its native candidates.
        await setJobState(job.id, { stage: 'fetching', result: progress });
        if (passInterrupted) return await continueLater();
        continue;
      }
      const pending = progress.pendingRecords[0]!;
      activeRecord = { pending, key: recordKey(pending.record.externalId) };
      const document = pending.discoveryDocument ? storedDiscoveryDocumentSchema.parse(pending.discoveryDocument) : undefined;
      const record: SourceRecord = { ...pending.record, ...(document ? { document: { ...document, body: await storage.get(document.storageKey) } } : {}) };
      const fetched = await ingest(source, context, record, { requestId, sourceJobId: job.id, regionId: city.id, target: selected,
        nativeUnique: pending.nativeUnique === true, nativeExpectedName: snapshot.request.name, nativePhase: progress.nativePhaseTargets?.[progress.targetIndex],
        nativeCityId: String(coverage?.externalIds?.cityId ?? city.externalIds?.['homeportal-search'] ?? '') }, recordSaved);
      parentSignal?.throwIfAborted();
      // Retry only this record across bounded passes; a permanently slow head cannot discard its independent tail.
      if (!fetched.saved && (budgetExhausted || deadline.signal.aborted)) { interruptRecord(fetched.access); return await continueLater(); }
      if (fetched.saved) {
        if (native && progress.nativeExactIds.includes(record.externalId)) {
          progress.nativeVersions ??= {};
          progress.nativeVersions[record.externalId] = { sourceVersionId: fetched.saved.sourceVersionId, candidate: pending };
        }
        if (fetched.attachments?.length && record.data?.materialContinuation !== true) {
          const unseen = fetched.attachments.filter(record => !progress.seenRecordIds.includes(recordKey(record.externalId)) && !progress.pendingRecords.some(item => item.record.externalId === record.externalId));
          const attachments = await serialize(unseen);
          parentSignal?.throwIfAborted();
          progress.pendingRecords.push(...attachments);
        }
      } else progress.access = fetched.access;
      progress.pendingRecords.shift();
      if (!progress.seenRecordIds.includes(recordKey(record.externalId))) progress.seenRecordIds.push(recordKey(record.externalId));
      processed++;
      activeRecord = undefined;
      await setJobState(job.id, { stage: 'fetching', result: progress, progress: Math.min(90, processed * 10) });
    }
  } catch (error) {
    if ((await readJob(job.id))?.cancelRequested) { await setJobState(job.id, { status: 'cancelled', error: 'Задание остановлено оператором', result: progress }); await reconcileResearchRequest(requestId); return { cancelled: true }; }
    if (parentSignal?.aborted || isDatabaseConnectionError(error)) {
      await setJobState(job.id, { status: 'queued', error: error instanceof Error ? error.message : 'Сбор прерван', result: progress });
      throw error;
    }
    if (budgetExhausted || deadline.signal.aborted) {
      interruptRecord(access('error', error instanceof Error ? error.message : 'Обработка записи прервана лимитом прохода'));
      return await continueLater();
    }
    return await finish(access('error', error instanceof Error ? error.message : 'Не удалось собрать источник'));
  } finally { clearTimeout(timer); }
}

export async function reconcileResearchRequest(id: string, options: { recoverLegacyBudget?: boolean } = {}): Promise<void> {
  const snapshot = await loadResearchSnapshot(id);
  if (!snapshot || snapshot.progress.finishedAt || !snapshot.progress.planned) return;
  await mutateState(state => {
    const root = state.jobs.find(job => job.id === id)!;
    const progress = researchProgress(root);
    if (progress.finishedAt) return;
    const project = state.projects.find(project => project.id === root.payload.projectId);
    const sourceJobs = state.jobs.filter(job => job.payload.researchRequestId === id && job.payload.operation === 'research-source');
    if (project && !root.cancelRequested && root.status !== 'cancelled') {
      for (const child of sourceJobs) {
        const source = state.sources.find(source => source.id === child.sourceId);
        const previous = child.result as Partial<ResearchSourceProgress> | null;
        if (source?.adapterId === 'data-egov' && source.enabled && source.discoveryEnabled && !child.cancelRequested
          && !['queued', 'running', 'cancelled'].includes(child.status) && !['needs_authentication', 'needs_configuration', 'permission_required', 'needs_user_action', 'forbidden'].includes(previous?.access?.status ?? '')) {
          const unprocessed = pendingNamedCompanies(state, id).some(claim => {
            const outcome = previous?.nameOutcomes?.find(outcome => outcome.key === legalNameKey(claim.name));
            return !outcome || outcome.status === 'resolved' && !outcome.claimIds.includes(claim.id);
          });
          if (unprocessed) {
            child.status = 'queued'; child.stage = 'resolving-company-name'; child.error = null; child.finishedAt = null;
            child.nextRunAt = new Date().toISOString();
          }
        }
        const queuedWebContinuation = child.status === 'queued' && source?.adapterId === 'public-web-search';
        if (child.cancelRequested || ['running', 'cancelled'].includes(child.status) || (child.status === 'queued' && !queuedWebContinuation)) continue;
        // Old collectors could finish after their own HTTP budget erased the cursor.
        // Only an explicit root resume may replay that last frozen target, once, with its dedup history intact.
        if (options.recoverLegacyBudget && source?.enabled && source.discoveryEnabled
          && ['project-documents', 'gov-publications'].includes(source.adapterId)
          && child.status === 'waiting' && child.stage === 'source-finished' && child.error === sourcePassBudgetMessage
          && previous?.access?.status === 'no_coverage' && previous.access.message === sourcePassBudgetMessage
          && !previous.legacyBudgetRecoveryUsed && previous.targets?.length
          && previous.targetIndex === previous.targets.length && previous.cursor === undefined
          && previous.targetDone === false && previous.pendingRecords?.length === 0) {
          child.result = { ...previous, targetIndex: previous.targets.length - 1, targetDone: false,
            access: undefined, pauseSignature: undefined, stalledPasses: 0, legacyBudgetRecoveryUsed: true };
          child.status = 'queued'; child.stage = 'source-pagination'; child.progress = 0;
          child.error = null; child.finishedAt = null; child.nextRunAt = new Date().toISOString();
          continue;
        }
        if (source?.adapterId === 'egkn' && source.enabled && source.discoveryEnabled
          && !['needs_authentication', 'permission_required', 'needs_user_action', 'forbidden'].includes(previous?.access?.status ?? '')) {
          const phases = researchPhaseParcelTargets(project, state.companies, state.materials);
          const added = phases.filter(phase => !previous?.targets?.some(target => isDeepStrictEqual(target, phase.target)));
          if (added.length) {
            const targets = [...(previous?.targets ?? [])];
            const nativePhaseTargets = { ...previous?.nativePhaseTargets };
            for (const phase of added) { nativePhaseTargets[targets.length] = phase.phase; targets.push(phase.target); }
            child.result = { ...previous, targets, nativePhaseTargets, access: undefined };
            child.status = 'queued'; child.stage = null; child.progress = 0;
            child.error = null; child.finishedAt = null; child.nextRunAt = new Date().toISOString();
            continue;
          }
          if (child.status !== 'needs_configuration') continue;
          const currentTarget = projectTarget(project, state.companies);
          // Only a previously absent prerequisite wakes this source, not missing credentials or an empty result.
          if (previous?.targets?.length && previous.targets.every(target => !(target.cadastralNumbers?.length || target.point || target.address?.trim()))
            && (currentTarget.cadastralNumbers?.length || currentTarget.point || currentTarget.address?.trim())) {
            child.result = { ...previous, targets: [currentTarget], targetIndex: 0, targetDone: false, cursor: undefined, access: undefined };
            child.status = 'queued'; child.stage = null; child.progress = 0;
            child.error = null; child.finishedAt = null; child.nextRunAt = new Date().toISOString();
          }
          continue;
        }
        // Exact current developer claims add bounded project-scoped work without replacing source history.
        // Explicit authentication and collection-permission barriers remain source-wide.
        if (source && ['public-web-search', 'google-news', 'gdelt-news', 'google-ads', 'meta-ads'].includes(source.adapterId)
          && source.enabled && source.discoveryEnabled && previous?.targets
          && !['needs_authentication', 'permission_required', 'needs_configuration', 'needs_user_action', 'forbidden'].includes(previous.access?.status ?? '')) {
          if (source.adapterId !== 'public-web-search') {
            const targets = [...(previous.targets ?? [])];
            const targetKeys = new Set(targets.filter(target => target.projectId === project.id)
              .flatMap(target => target.developerNames ?? []).map(legalNameKey));
            const projectScope = targets.find(target => target.projectId === project.id)?.projectScope ?? 'whole_complex';
            const additions: SourceTarget[] = [];
            for (const claim of pendingNamedCompanies(state, id).filter(claim => claim.role === 'developer')) {
              const key = legalNameKey(claim.name);
              if (!key || targetKeys.has(key)) continue;
              targetKeys.add(key);
              additions.push(projectTarget(project, state.companies, [claim.name], projectScope));
            }
            if (additions.length) {
              child.result = { ...previous, targets: [...targets, ...additions], access: undefined };
              child.status = 'queued'; child.stage = null; child.progress = 0;
              child.error = null; child.finishedAt = null; child.nextRunAt = new Date().toISOString();
            }
            continue;
          }
          const developerClaims = pendingNamedCompanies(state, id).filter(claim => claim.role === 'developer');
          const targets = [...(previous?.targets ?? [])];
          const projectScope = targets.find(target => target.projectId === project.id)?.projectScope ?? 'whole_complex';
          const priorityDeveloperTargets = [...(previous?.priorityDeveloperTargets ?? [])];
          const priorityKeys = new Set(priorityDeveloperTargets.flatMap(target => target.developerNames ?? []).map(legalNameKey));
          const developerTargets: SourceTarget[] = [];
          const priorityTargetNames = new Set<string>();
          for (const claim of developerClaims) {
            const key = legalNameKey(claim.name);
            if (!key || priorityKeys.has(key)) continue;
            const targetIndex = targets.findIndex(target => target.projectId === project.id
              && target.developerNames?.some(name => legalNameKey(name) === key));
            if (targetIndex >= 0 && targetIndex <= (previous?.targetIndex ?? 0)) continue;
            const developerTarget = projectTarget(project, [], [claim.name], projectScope);
            developerTargets.push(developerTarget);
            priorityDeveloperTargets.push(developerTarget);
            priorityKeys.add(key);
            priorityTargetNames.add(key);
            const childKey = `research-developer-${id}-${source.id}-${createHash('sha256').update(key).digest('hex')}`;
            const priorityJob = createJobInState(state, { kind: 'discovery', key: childKey, subject: root.subject,
              sourceId: source.id, regionId: snapshot.request.cityId,
              payload: { operation: 'research-source', researchRequestId: id, critical: root.payload.critical === true } });
            priorityJob.result = {
              materials: [], targets: [developerTarget], targetIndex: 0, targetDone: false, priorityDeveloperPass: true,
              pendingRecords: [], seenRecordIds: [], nativeExactIds: [], nativeIncomplete: false, nativeConfirmationQueued: false,
            };
          }
          const currentTargetIndex = previous?.targetIndex ?? 0;
          const resumableTargets = targets.filter((candidate, index) => index <= currentTargetIndex || !candidate.projectId
            || !candidate.developerNames?.some(name => priorityTargetNames.has(legalNameKey(name))));
          const additions: SourceTarget[] = [];
          if (source.adapterId === 'public-web-search' && !previous.priorityDeveloperPass) {
            for (const mapping of projectTarget(project, state.companies).companies ?? []) {
              const company = state.companies.find(company => company.id === mapping.id);
              if (company && mapping.bins.length && !targets.some(target => !target.projectId && target.companyId === company.id
                && mapping.bins.every(bin => target.bins?.includes(bin))) && !additions.some(target => target.companyId === company.id)) {
                additions.push(companyTarget(company, state.regions.find(region => region.id === snapshot.request.cityId)));
              }
            }
          }
          if (developerTargets.length || additions.length) {
            child.result = { ...previous,
              ...(developerTargets.length ? { priorityDeveloperTargets } : {}),
              ...(developerTargets.length || additions.length ? { targets: [...resumableTargets, ...additions] } : {}),
              ...(additions.length ? { access: undefined } : {}) };
            if (additions.length) {
              child.status = 'queued'; child.stage = null; child.progress = 0;
              child.error = null; child.finishedAt = null; child.nextRunAt = new Date().toISOString();
            }
            continue;
          }
        }
        if (child.status !== 'needs_configuration') continue;
        // A source that never had a company query must resume when another source establishes its BIN.
        // Configured queries (including missing credentials) keep their own result and are not retried here.
        if (!source?.enabled || !source.discoveryEnabled || source.config.collectionScope !== 'company' ||
          source.config.targetRequirements !== 'bin' || Array.isArray(previous?.targets)) continue;
        const targets = (projectTarget(project, state.companies).companies ?? []).flatMap(mapping => {
          const company = state.companies.find(company => company.id === mapping.id);
          return company ? [companyTarget(company, state.regions.find(region => region.id === snapshot.request.cityId)!)].filter(target => target.bins?.length) : [];
        });
        if (!targets.length) continue;
        child.result = { ...previous, targets, access: undefined };
        child.status = 'queued'; child.stage = null; child.progress = 0;
        child.error = null; child.finishedAt = null; child.nextRunAt = new Date().toISOString();
      }
    }
    const activeSourceJobs = state.jobs.filter(job => job.payload.researchRequestId === id && job.payload.operation === 'research-source');
    const activeSources = activeSourceJobs.some(job => ['queued', 'running'].includes(job.status) || job.stage === 'waiting-native')
      || state.jobs.some(job => job.payload.researchRequestId === id
        && (['extract','fetch'].includes(job.kind) || job.kind === 'discovery' && (!!job.payload.linkedSocialProfile||!!job.payload.instagramProfileCandidateMaterial))
        && ['queued','running'].includes(job.status));
    if (root.cancelRequested || root.status === 'cancelled') {
      for (const child of state.jobs.filter(job => job.payload.researchRequestId === id && job.id !== id && ['queued', 'running', 'waiting'].includes(job.status))) { child.cancelRequested = true; if (child.status !== 'running') child.status = 'cancelled'; }
      progress.status = 'cancelled'; progress.finishedAt = new Date().toISOString(); root.status = 'cancelled'; root.result = progress; return;
    }
    const current = { ...snapshot, state, root, progress, project, jobs: state.jobs.filter(job => job.payload.researchRequestId === id) };
    if (!progress.expanded) {
      for (const child of state.jobs.filter(job => job.payload.researchRequestId === id && job.stage === 'waiting-native')) { child.status = 'queued'; child.stage = null; child.nextRunAt = new Date().toISOString(); }
      progress.expanded = true;
    }
    ensureResearchMaterialAnalysesInState(state, root);
    if (activeSources) progress.status = 'collecting';
    else {
      const failed = !progress.materialIds.length;
      const incompleteSemantics = progress.materialIds.some(id => {
        const material = state.materials.find(item => item.id === id);
        const version = material?.versions.find(item => item.id === material.currentVersionId);
        if (version?.metadata?.materialReadingApplicable === false) return false;
        const pointer = version?.metadata?.pageReview;
        return !pointer || typeof pointer !== 'object' || Array.isArray(pointer)
          || !('rawHash' in pointer) || pointer.rawHash !== version?.rawHash
          || !('status' in pointer) || pointer.status !== 'reviewed'
          || !('retryable' in pointer) || pointer.retryable !== false;
      });
      const detail = researchDetail(current);
      const deferredFailure = current.jobs.some(job => (['extract', 'fetch'].includes(job.kind)
        || job.kind === 'discovery' && (!!job.payload.linkedSocialProfile||!!job.payload.instagramProfileCandidateMaterial)) && job.status !== 'completed');
      const limited = incompleteSemantics || deferredFailure || detail.sources.some(source => !['completed', 'no_results'].includes(source.status))
        || detail.materials.some(material => material.association === 'candidate');
      progress.status = failed ? 'failed' : limited ? 'partial' : 'completed';
      progress.finishedAt = new Date().toISOString();
      root.status = failed ? 'failed' : 'completed';
      root.stage = 'collection_complete';
      root.error = failed ? 'Включенные источники не вернули ни одного сохраненного материала. Причины приведены для каждого источника.' : null;
    }
    root.result = progress; root.finishedAt = progress.finishedAt;
  }, { scope: { jobIds: [id, ...snapshot.jobs.map(job => job.id)], materialIds: snapshot.state.materials.map(material => material.id), projectIds: snapshot.project ? [snapshot.project.id] : [], subjects: snapshot.project ? [{ type: 'project', id: snapshot.project.id }] : [], expandSubjects: true } });
}

/** Resume collection coordinators after process restarts, including source failures. */
export async function reconcileResearchRequests(): Promise<void> {
  const rows = await getPool().query<{ id: string }>("SELECT id FROM jobs WHERE dataset=$1 AND payload->'payload'->>'operation'='research-request' AND payload->'result'->>'finishedAt' IS NULL AND status IN ('waiting','running','queued','cancelled') ORDER BY created_at LIMIT 50", [getActiveDataset()]);
  for (const row of rows.rows) await reconcileResearchRequest(row.id);
}
