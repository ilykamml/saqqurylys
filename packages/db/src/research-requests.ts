import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getConfig } from '../../config/src/index.js';
import { validatePublicUrl } from '../../connectors/src/http.js';
import { canonicalUrl, normalizeText } from '../../connectors/src/hash.js';
import { cityAliases, projectSearchName } from '../../connectors/src/entity-match.js';
import { isServiceNavigationLink } from '../../connectors/src/adapters/public-web-links.js';
import type { Actor, Company, DurableJob, Material, Project, Source } from '../../domain/src/index.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { isStructuredFactInput } from '../../analysis-contracts/src/structured-facts.js';
import { getPool, transaction } from './client.js';
import { mayAnalyzeMaterialVersion, relevantMaterials } from './analysis-repository.js';
import { createJobInState, enqueueAnalysisInState } from './queue.js';
import { mutateState, type StoreState } from './state.js';
import { loadScopedState } from './scope.js';
import { addCompanyForParticipant, type IngestSourceResult } from './ingest.js';
import { sourceIdentityChecksSchema } from './source-links.js';
import { projectReport, type ReportProjectionSource } from './report-projection.js';

export type ResearchRequestStatus = 'queued' | 'collecting' | 'analysing' | 'completed' | 'partial' | 'failed' | 'cancelled';
export interface ResearchSourceSummary { id: string; name: string; status: string; count: number; error?: string }
export interface ResearchMaterialSummary { id: string; title: string; url: string | null; sourceName: string; observedAt: string; association: 'confirmed' | 'candidate'; excerpt?: string; readingStatus?: 'reviewed' | 'partial' | 'unavailable' }
const materialReadingStatusSchema = z.object({ rawHash: z.string(), status: z.enum(['reviewed', 'partial', 'unavailable']) }).passthrough();
export interface ResearchRequestSummary {
  id: string; name: string; cityId: string; city: string; status: ResearchRequestStatus;
  createdAt: string; firstResultAt: string | null; finishedAt: string | null;
  projectId: string | null; projectUrl: string | null; reportUrl: string | null;
  sources: ResearchSourceSummary[]; materialCount: number; analysisRequested: boolean; error?: string;
}
export interface ResearchRequestDetail extends ResearchRequestSummary { materials: ResearchMaterialSummary[] }
export interface ResearchRequestInput { name: string; cityId?: string; website?: string; knownFacts?: string }
export interface PersistedResearchInput extends ResearchRequestInput { cityId: string; city: string; actorId: string; analysisRequested?: boolean }
export interface ResearchProgress {
  status: ResearchRequestStatus; firstResultAt: string | null; finishedAt: string | null;
  planned: boolean; expanded: boolean; materialIds: string[]; aggregateJobId?: string; reportId?: string;
}
export interface ResearchSnapshot { root: DurableJob; request: PersistedResearchInput; progress: ResearchProgress; jobs: DurableJob[]; state: StoreState; project: Project | undefined }

export class ResearchInputError extends Error {}
const optionalText = (max: number) => z.string().trim().max(max).optional().transform(value => value || undefined);
export const researchRequestSchema = z.object({
  name: z.string().trim().min(1).max(200), cityId: optionalText(200),
  website: optionalText(4_096).refine(value => { if (!value) return true; try { validatePublicUrl(value); return true; } catch { return false; } }, 'Укажите публичный HTTP(S) URL без учетных данных'),
  knownFacts: optionalText(8_000),
}).strict();

export function isResearchRequest(job: DurableJob): boolean { return job.kind === 'discovery' && job.payload.operation === 'research-request'; }
export function researchProgress(job: DurableJob): ResearchProgress {
  const result = job.result as Partial<ResearchProgress> | null;
  return { status: result?.status ?? 'queued', firstResultAt: result?.firstResultAt ?? null, finishedAt: result?.finishedAt ?? null,
    planned: result?.planned === true, expanded: result?.expanded === true, materialIds: Array.isArray(result?.materialIds) ? result.materialIds.filter((id): id is string => typeof id === 'string') : [],
    ...(typeof result?.aggregateJobId === 'string' ? { aggregateJobId: result.aggregateJobId } : {}),
    ...(typeof result?.reportId === 'string' ? { reportId: result.reportId } : {}) };
}

/** User notes remain request context. They never become an address, participant, source URL or evidence. */
export async function createResearchRequest(actor: Actor, input: ResearchRequestInput): Promise<{ id: string; statusUrl: string; projectId: string; projectUrl: string }> {
  if (!actor.id || !['admin', 'analyst'].includes(actor.role)) throw new ResearchInputError('Требуется вход аналитика');
  if (getConfig().demoMode) throw new ResearchInputError('Исследование реальных источников требует DEMO_MODE=false');
  const parsed = researchRequestSchema.safeParse(input);
  if (!parsed.success) throw new ResearchInputError(parsed.error.issues[0]?.message ?? 'Проверьте поля запроса');
  const accepted = await mutateState(state => createResearchRequestInState(state, actor, parsed.data), { scope: {} });
  return { ...accepted, projectUrl: `/projects/${encodeURIComponent(accepted.projectId)}` };
}

function createResearchRequestInState(state: StoreState, actor: { id: string; role: Actor['role'] | 'system' }, input: ResearchRequestInput,
  discovery?: { key: string; projectId?: string }): { id: string; statusUrl: string; projectId: string } {
    const active = state.regions.filter(city => city.kind === 'city' && city.discoveryEnabled && city.schedulesEnabled && !state.regions.some(parent => parent.id === city.parentId && parent.kind !== 'country' && (!parent.discoveryEnabled || !parent.schedulesEnabled))).sort((a, b) => a.id.localeCompare(b.id));
    const city = input.cityId ? active.find(candidate => candidate.id === input.cityId) : active[0];
    if (!city) throw new ResearchInputError(input.cityId ? 'Указанный город не найден или его мониторинг выключен' : 'Нет активного города исследования');
    const now = new Date().toISOString();
    const projectId = `project-research-${randomUUID()}`;
    const project: Project = { id: projectId, name: input.name, formerNames: [], address: '', regionId: city.parentId ?? city.id, cityId: city.id, city: city.name,
      stage: 'unknown', companyId: null, companyName: 'Компания не установлена', score: null, zone: null, unknownCount: 6, highlights: [], reportAt: null,
      updateStatus: 'missing', point: null, basisKinds: ['unknown'], dataAvailability: 'missing', synthetic: false, dataset: 'production',
      description: 'Запрос исследования. Сведения и принадлежность устанавливаются только по сохраненным источникам.', parts: [], participants: [], geometries: [],
      deadlines: [], bases: [], materialIds: [], timeline: [], report: { status: 'missing', lastError: null, report: null, history: [] }, risk: null, sourceUrls: [],
      identityStatus: 'needs_review', redirectedTo: null, createdAt: now, updatedAt: now };
    const existing = discovery?.projectId ? state.projects.find(project => project.id === discovery.projectId && project.cityId === city.id && !project.redirectedTo) : undefined;
    if (!existing) state.projects.push(project);
    const actualProjectId = existing?.id ?? projectId;
    const request: PersistedResearchInput = { ...input, cityId: city.id, city: city.name, actorId: actor.id, analysisRequested: getConfig().researchAnalysisEnabled };
    const root = createJobInState(state, { kind: 'discovery', key: discovery?.key ?? `research-${randomUUID()}`, subject: { type: 'project', id: actualProjectId }, regionId: city.id,
      payload: { operation: 'research-request', projectId: actualProjectId, request, critical: true, sourceJobIds: [] } });
    root.payload.researchRequestId = root.id;
    root.result = { status: 'queued', firstResultAt: null, finishedAt: null, planned: false, expanded: false, materialIds: [] } satisfies ResearchProgress;
    state.audit.push({ id: randomUUID(), actorId: actor.id, actorRole: actor.role, action: 'research-request', subjectType: 'project', subjectId: actualProjectId,
      reason: discovery ? 'Автономное исследование нативной региональной находки' : 'Автономное исследование по запросу администратора', before: null,
      after: { researchRequestId: root.id, name: request.name, cityId: city.id }, createdAt: now });
    return { id: root.id, statusUrl: `/api/admin/research/${encodeURIComponent(root.id)}`, projectId: actualProjectId };
}

/** Only a fetched, verified native project enters the ordinary name/city research workflow. */
export async function createRegionalResearchRequest(normalized: NormalizedSourceRecord, regionId: string): Promise<{ id: string; projectId: string }> {
  if (getConfig().demoMode) throw new ResearchInputError('Исследование реальных источников требует DEMO_MODE=false');
  const reported = z.object({ id: z.union([z.string(), z.number()]), name: z.string().min(1).max(200), region: z.string().min(1) }).safeParse(normalized.metadata.sourceReported);
  if (normalized.sourceId !== 'krisha-projects' || normalized.kind !== 'project' || !normalized.project || normalized.metadata.nativeIdentityVerified !== true
    || !reported.success || String(reported.data.id) !== normalized.externalId || reported.data.name !== normalized.project.name
    || !nativeCardUrl(normalized.url)) throw new ResearchInputError('Региональная находка не подтверждена нативной карточкой ЖК');
  const key = `regional-research-${normalized.sourceId}-${regionId}-${normalized.externalId}`;
  const jobId = `job-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
  return mutateState(state => {
    const source = state.sources.find(source => source.id === normalized.sourceId);
    const city = state.regions.find(city => city.id === regionId && city.kind === 'city');
    if (!source?.enabled || !source.discoveryEnabled || source.config.automatedCollection !== true || source.config.regionalDiscovery !== true
      || !source.coverage.some(coverage => coverage.regionId === regionId && coverage.supported)
      || !city || !city.discoveryEnabled || !city.schedulesEnabled
      || state.regions.some(parent => parent.id === city.parentId && parent.kind !== 'country' && (!parent.discoveryEnabled || !parent.schedulesEnabled))
      || !cityAliases(city.name).some(alias => identityName(alias) === identityName(reported.data.region))) {
      throw new ResearchInputError('Региональное обнаружение источника недоступно для выбранного города');
    }
    const previous = state.jobs.find(job => job.id === jobId);
    if (previous && typeof previous.payload.projectId === 'string') return { id: previous.id, projectId: previous.payload.projectId };
    const records = state.records.filter(record => record.sourceId === normalized.sourceId && record.externalId === normalized.externalId && record.projectId);
    const projectIds = [...new Set(records.map(record => record.projectId!))];
    if (projectIds.length > 1) throw new ResearchInputError('Нативный ID уже связан с несколькими проектами');
    return createResearchRequestInState(state, { id: 'collector:regional-discovery', role: 'system' },
      { name: reported.data.name, cityId: regionId }, { key, projectId: projectIds[0] });
  }, { scope: { record: { sourceId: normalized.sourceId, externalId: normalized.externalId }, jobIds: [jobId], regionIds: [regionId] } });
}

export async function loadResearchSnapshot(id: string): Promise<ResearchSnapshot | null> {
  if (getConfig().demoMode) return null;
  return transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const rootRows = await client.query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE dataset='production' AND id=$1", [id]);
    const root = rootRows.rows[0]?.payload;
    if (!root || !isResearchRequest(root)) return null;
    const request = root.payload.request as PersistedResearchInput;
    const progress = researchProgress(root);
    const sourceJobIds = Array.isArray(root.payload.sourceJobIds) ? root.payload.sourceJobIds.filter((value): value is string => typeof value === 'string') : [];
    const rows = await client.query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE dataset='production' AND id=ANY($1::text[]) ORDER BY created_at,id", [sourceJobIds]);
    const jobs = rows.rows.map(row => row.payload);
    const materialIds = [...new Set([...progress.materialIds, ...jobs.flatMap(job => {
      const result = job.result as { materials?: unknown; materialId?: unknown } | null;
      return [...(Array.isArray(result?.materials) ? result.materials.filter((value): value is string => typeof value === 'string') : []), ...(typeof result?.materialId === 'string' ? [result.materialId] : [])];
    })])];
    const projectId = typeof root.payload.projectId === 'string' ? root.payload.projectId : undefined;
    const state = await loadScopedState(client, { jobIds: [id, ...jobs.map(job => job.id)], projectIds: projectId ? [projectId] : [], subjects: projectId ? [{ type: 'project', id: projectId }] : [], expandSubjects: true, materialIds });
    const project = state.projects.find(candidate => candidate.id === projectId);
    const lineageJobs = [...new Map([...jobs, ...state.jobs.filter(job => job.id !== id && job.payload.researchRequestId === id)].map(job => [job.id, job])).values()];
    const reportJobs = state.jobs.filter(job => job.kind === 'analysis' && job.subject?.type === 'project' && job.subject.id === projectId && job.payload.researchRequestId === id);
    const finalJob = progress.aggregateJobId ? researchAnalysisLeaf(state.jobs, progress.aggregateJobId) : undefined;
    if (finalJob && !reportJobs.some(job => job.id === finalJob.id)) reportJobs.push(finalJob);
    const reportIds = [...new Set([...(progress.reportId ? [progress.reportId] : []), ...reportJobs.flatMap(job => {
      const parsed = researchAnalysisResultSchema.safeParse(job.result);
      const result = parsed.success ? parsed.data : undefined;
      return job.status === 'completed' && ['published', 'already_published'].includes(result?.status ?? '') && result?.reportId ? [result.reportId] : [];
    })])];
    if (reportIds.length && projectId) {
      const reports = await client.query<{ payload: StoreState['reportArchive'][number]; analysis_body: ReportProjectionSource | null }>("SELECT payload,analysis_body FROM report_versions WHERE subject_type='project' AND subject_id=$1 AND id=ANY($2::text[])", [projectId, reportIds]);
      state.reportArchive = [...new Map([...state.reportArchive, ...reports.rows.map(row => projectReport(row.payload, row.analysis_body,
        { homeportalPublicFacts: state.sources.find(source => source.id === 'homeportal-search')?.config.publicFacts === true }))].map(report => [report.id, report])).values()];
    }
    return { root, request, progress, jobs: lineageJobs, state, project };
  });
}

const researchAnalysisResultSchema = z.object({ status: z.string().optional(), reportId: z.string().optional(), message: z.string().optional() }).passthrough();
/** Follow publication supersession, including automatically replaced waiting aggregates, never an operator stop. */
export function researchAnalysisLeaf(jobs: DurableJob[], id: string): DurableJob | undefined {
  const seen = new Set<string>();
  let job = jobs.find(job => job.id === id);
  while (job) {
    const result = researchAnalysisResultSchema.safeParse(job.result);
    const superseded = job.status === 'completed' && result.success && result.data.status === 'superseded'
      || job.status === 'cancelled' && typeof job.payload.supersededByJobId === 'string';
    if (!superseded) break;
    if (seen.has(job.id) || typeof job.payload.supersededByJobId !== 'string') return undefined;
    seen.add(job.id);
    job = jobs.find(candidate => candidate.id === job!.payload.supersededByJobId);
  }
  return job;
}
export function researchAnalysisSucceeded(job: DurableJob, jobs: DurableJob[]): boolean {
  const leaf = researchAnalysisLeaf(jobs, job.id);
  const parsed = researchAnalysisResultSchema.safeParse(leaf?.result);
  const result = parsed.success ? parsed.data : undefined;
  return leaf?.status === 'completed' && ['published', 'already_published'].includes(result?.status ?? '') && !!result?.reportId;
}
export interface ResearchReportOutcome { status: 'pending' | 'published' | 'failed'; reportId: string | null; error?: string }
export function researchReportOutcome(snapshot: ResearchSnapshot): ResearchReportOutcome {
  if (!snapshot.progress.aggregateJobId) return { status: 'pending', reportId: null };
  const job = researchAnalysisLeaf(snapshot.state.jobs, snapshot.progress.aggregateJobId);
  if (job && ['queued', 'running'].includes(job.status)) return { status: 'pending', reportId: null };
  const parsed = researchAnalysisResultSchema.safeParse(job?.result);
  const result = parsed.success ? parsed.data : undefined;
  const reportId = result?.reportId;
  const report = [snapshot.project?.report.report, ...snapshot.state.reportArchive].find(report => report && report.id === reportId && report.subject.type === 'project' && report.subject.id === snapshot.project?.id);
  const selection = snapshot.root.payload.researchMaterialSelectionFingerprint;
  if (job && researchAnalysisSucceeded(job, snapshot.state.jobs) && typeof selection === 'string'
    && job.payload.researchMaterialSelectionFingerprint !== selection) return { status: 'pending', reportId: null };
  if (job && researchAnalysisSucceeded(job, snapshot.state.jobs) && report) return { status: 'published', reportId: report.id };
  return { status: 'failed', reportId: null, error: job?.error || result?.message || 'Материалы сохранены, но новая версия проектного отчета не опубликована. Состояние анализа доступно в журнале заданий.' };
}

function materialSupportsResearchProject(material: Material, project: Project | undefined, companies: Company[]): boolean {
  const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
  return links.some(link => link.subject.id === project?.id) || !links.length && material.links.some(link => link.confirmed && link.subject.type === 'company' && project?.participants.some(participant => participant.confirmed && (link.legalEntityId ? participant.legalEntityId === link.legalEntityId : companies.some(company => company.id === link.subject.id && company.relations.some(relation => relation.confirmed && relation.legalEntityId === participant.legalEntityId)))));
}

function secrets(sources: Source[]): string[] {
  return [...new Set(sources.flatMap(source => {
    const names = source.config.credentialsEnv;
    return names && typeof names === 'object' && !Array.isArray(names) ? Object.values(names).flatMap(name => typeof name === 'string' && process.env[name] ? [process.env[name]!] : []) : [];
  }))].filter(value => value.length > 3);
}
function publicUrl(value: string | null, hidden: string[]): string | null {
  if (!value || hidden.some(secret => value.includes(secret))) return null;
  try { const url = validatePublicUrl(value); for (const key of [...url.searchParams.keys()]) if (/token|secret|password|signature|api.?key|authorization|cookie|session/i.test(key)) url.searchParams.delete(key); return url.href; } catch { return null; }
}
function publicText(value: string, hidden: string[], limit = 700): string {
  let text = value;
  for (const secret of hidden) text = text.split(secret).join('[скрыто]');
  return text.replace(/https?:\/\/[^\s<>"']+/g, value => publicUrl(value, hidden) ?? '[закрытая ссылка]')
    .replace(/(?:authorization|set-cookie|cookie|x-api-key)\s*[:=][^\r\n]*/gi, '[закрытые данные]')
    .replace(/(?:private|public)\/[a-f0-9]{2}\/[a-f0-9]{64}|\/(?:home|tmp|var|storage)\/[^\s<>"']+/g, '[внутренний путь]')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, limit);
}
export function researchMaterialIds(snapshot: ResearchSnapshot): string[] { return [...new Set([...snapshot.progress.materialIds, ...snapshot.jobs.flatMap(job => {
  const result = job.result as { materials?: unknown } | null;
  return Array.isArray(result?.materials) ? result.materials.filter((value): value is string => typeof value === 'string') : [];
})])]; }
export function researchDetail(snapshot: ResearchSnapshot): ResearchRequestDetail {
  const { root, request, progress, state, project } = snapshot;
  const hidden = secrets(state.sources);
  const ids = new Set(researchMaterialIds(snapshot));
  const materials = state.materials.filter(material => {
    if (!ids.has(material.id) || isServiceNavigationLink(material.url ?? '', material.title)) return false;
    const version = material.versions.find(version => version.id === material.currentVersionId);
    if (!version) return false;
    const checks = material.metadata.identityChecks;
    if (project && version.significantHash === material.metadata.identityContentHash && checks && typeof checks === 'object' && !Array.isArray(checks)) {
      const check = sourceIdentityChecksSchema.valueType.safeParse((checks as Record<string, unknown>)[`project:${project.id}`]);
      if (check.success && check.data.status === 'unrelated') return false;
    }
    return true;
  });
  const visibleIds = new Set(materials.map(material => material.id));
  const sourceJobs = snapshot.jobs.filter(job => job.payload.operation === 'research-source');
  const sources: ResearchSourceSummary[] = sourceJobs.map(job => {
    const result = job.result as { access?: { status?: string; message?: string }; materials?: string[] } | null;
    const count = new Set((result?.materials ?? []).filter(id => visibleIds.has(id))).size;
    const status = job.status === 'running' ? 'collecting' : job.status === 'completed' ? result?.access?.status && result.access.status !== 'available' ? result.access.status : count ? 'completed' : 'no_results' : job.status;
    const error = job.error || (result?.access?.status !== 'available' ? result?.access?.message : undefined);
    return { id: job.sourceId!, name: state.sources.find(source => source.id === job.sourceId)?.name ?? job.sourceId!, status, count, ...(error ? { error: publicText(error, hidden) } : {}) };
  });
  const reports = [...state.reportArchive, ...(project?.report.report ? [project.report.report] : [])];
  const final = researchReportOutcome(snapshot);
  let reportId = progress.reportId ?? (final.status === 'published' ? final.reportId : null);
  if (!reportId && !progress.finishedAt) {
    const publishedIds = new Set(snapshot.jobs.filter(job => job.kind === 'analysis' && job.subject?.type === 'project' && job.subject.id === project?.id && job.payload.researchRequestId === root.id && job.status === 'completed').flatMap(job => {
      if (typeof root.payload.researchMaterialSelectionFingerprint === 'string'
        && job.payload.researchMaterialSelectionFingerprint !== root.payload.researchMaterialSelectionFingerprint) return [];
      const parsed = researchAnalysisResultSchema.safeParse(job.result);
      const result = parsed.success ? parsed.data : undefined;
      return ['published', 'already_published'].includes(result?.status ?? '') && result?.reportId ? [result.reportId] : [];
    }));
    reportId = reports.filter(report => report.subject.type === 'project' && report.subject.id === project?.id && publishedIds.has(report.id)).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0]?.id ?? null;
  }
  const report = reports.find(report => report.id === reportId && report.subject.type === 'project' && report.subject.id === project?.id);
  const status = root.cancelRequested || root.status === 'cancelled' ? 'cancelled' : root.status === 'failed' ? materials.length ? 'partial' : 'failed' : progress.status;
  return { id: root.id, name: request.name, cityId: request.cityId, city: request.city, status, createdAt: root.createdAt,
    firstResultAt: progress.firstResultAt, finishedAt: progress.finishedAt, projectId: project?.id ?? null,
    projectUrl: project ? `/projects/${encodeURIComponent(project.id)}` : null,
    reportUrl: report ? `/reports/${encodeURIComponent(report.id)}` : null, sources, materialCount: materials.length, analysisRequested: request.analysisRequested !== false,
    ...(root.error ? { error: publicText(root.error, hidden) } : {}),
    materials: materials.map((material): ResearchMaterialSummary => {
      const version = material.versions.find(version => version.id === material.currentVersionId)!;
      const excerpt = material.rights === 'public' ? version.fragments.filter(fragment => fragment.public).map(fragment => fragment.text).join('\n') : undefined;
      const confirmed = materialSupportsResearchProject(material, project, state.companies);
      const reading = materialReadingStatusSchema.safeParse(version.metadata?.pageReview);
      const mediaType = String(version.metadata?.originContentType ?? version.contentType).split(';', 1)[0]!.trim().toLowerCase();
      const jsonResponse = mediaType === 'application/json' || mediaType === 'text/json' || mediaType.endsWith('+json');
      const readingApplicable = version.metadata?.materialReadingApplicable !== false && !jsonResponse && !isStructuredFactInput({ ...version, sourceId: material.sourceId });
      const readingStatus = !readingApplicable ? undefined : reading.success && reading.data.rawHash === version.rawHash ? reading.data.status : version.metadata?.materialCaptureStatus === 'unavailable' ? 'unavailable' as const : undefined;
      return { id: material.id, title: publicText(material.title, hidden, 500), url: publicUrl(material.url, hidden), sourceName: material.sourceName,
        observedAt: version.fetchedAt, association: confirmed ? 'confirmed' : 'candidate', ...(readingStatus ? { readingStatus } : {}), ...(excerpt && readingApplicable ? { excerpt: publicText(excerpt, hidden, 1_200) } : {}) };
    }).sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id)) };
}
export async function readResearchRequest(id: string): Promise<ResearchRequestDetail | null> { const snapshot = await loadResearchSnapshot(id); return snapshot ? researchDetail(snapshot) : null; }
export async function listResearchRequests(): Promise<ResearchRequestSummary[]> {
  if (getConfig().demoMode) return [];
  const roots = await getPool().query<{ id: string }>("SELECT id FROM jobs WHERE dataset='production' AND payload->'payload'->>'operation'='research-request' ORDER BY created_at DESC LIMIT 50");
  const summaries: ResearchRequestSummary[] = [];
  for (const { id } of roots.rows) { const item = await readResearchRequest(id); if (item) { const { materials: _materials, ...summary } = item; summaries.push(summary); } }
  return summaries;
}

/** One current attempt per request/selection, shared while running; a new request may replace an old failure. */
export function ensureResearchMaterialAnalysesInState(state: StoreState, root: DurableJob, materialIds?: string[]): DurableJob[] {
  const request = root.payload.request as PersistedResearchInput | undefined;
  if (request?.analysisRequested === false) return [];
  if (root.cancelRequested || root.status === 'cancelled' || researchProgress(root).finishedAt || typeof root.payload.projectId !== 'string') return [];
  const selectedIds = materialIds ? new Set(materialIds) : null;
  const analyses: DurableJob[] = [];
  for (const material of relevantMaterials(state, { type: 'project', id: root.payload.projectId })) {
    if (selectedIds && !selectedIds.has(material.id)) continue;
    const version = material.versions.find(version => version.id === material.currentVersionId);
    if (!version || !mayAnalyzeMaterialVersion(state, material, version) || !version.text.trim() || !['ready', 'partial'].includes(version.extractionStatus)) continue;
    const projectIds = new Set(material.links.filter(link => link.confirmed && link.subject.type === 'project').map(link => link.subject.id));
    const fingerprint = createHash('sha256').update(JSON.stringify({
      version: [version.id, version.extractionVersion],
      links: material.links.filter(link => link.confirmed).map(link => ({ subject: link.subject, partIds: link.partIds, legalEntityId: link.legalEntityId })),
      projects: state.projects.filter(project => projectIds.has(project.id)).map(project => ({
        id: project.id, name: project.name, city: project.city, identity: project.identityStatus, redirectedTo: project.redirectedTo,
        companyId: project.companyId, participants: project.participants.filter(participant => participant.confirmed).map(participant => participant.legalEntityId).sort(),
      })).sort((a, b) => a.id.localeCompare(b.id)),
      companies: state.companies.filter(company => material.links.some(link => link.confirmed && link.subject.type === 'company' && link.subject.id === company.id)
        || state.projects.some(project => projectIds.has(project.id) && (project.companyId === company.id || project.participants.some(participant => participant.confirmed && company.relations.some(relation => relation.confirmed && relation.legalEntityId === participant.legalEntityId)))))
        .map(company => ({ id: company.id, relations: company.relations.filter(relation => relation.confirmed).map(relation => relation.legalEntityId).sort(),
          entities: company.legalEntities.map(entity => [entity.id, entity.bin]).sort((a, b) => a[0]!.localeCompare(b[0]!)) })).sort((a, b) => a.id.localeCompare(b.id)),
    })).digest('hex');
    const candidates = state.jobs.filter(job => job.kind === 'analysis' && job.subject?.type === 'material' && job.subject.id === material.id
      && job.inputVersionIds.length === 1 && job.inputVersionIds[0] === version.sourceVersionId);
    const sameSelection = (job: DurableJob) => job.payload.researchMaterialInputFingerprint === fingerprint;
    // Only an exact recorded selection is cancellation evidence; a legacy semantic ID is not.
    const stopped = candidates.find(job => (job.cancelRequested || job.status === 'cancelled') && !job.payload.supersededByJobId && sameSelection(job));
    if (stopped) { analyses.push(stopped); continue; }
    let analysis = candidates.find(job => sameSelection(job) && (job.payload.researchRequestId === root.id
      || Array.isArray(job.payload.researchRequestIds) && job.payload.researchRequestIds.includes(root.id)));
    if (analysis) analysis = researchAnalysisLeaf(state.jobs, analysis.id) ?? analysis;
    if (!analysis) analysis = candidates.find(job => !job.cancelRequested && ['queued', 'running'].includes(job.status)
      && (sameSelection(job) || !job.payload.researchMaterialInputFingerprint));
    if (!analysis) analysis = candidates.find(job => {
      const leaf = researchAnalysisLeaf(state.jobs, job.id);
      const result = researchAnalysisResultSchema.safeParse(leaf?.result);
      return sameSelection(job) && researchAnalysisSucceeded(job, state.jobs) && result.success && result.data.reportId === material.report.report?.id;
    });
    const result = researchAnalysisResultSchema.safeParse(analysis?.result);
    if (!analysis || analysis.status === 'completed' && researchAnalysisSucceeded(analysis, state.jobs)
      && (!result.success || result.data.reportId !== material.report.report?.id)) {
      analysis = enqueueAnalysisInState(state, { type: 'material', id: material.id }, [version.sourceVersionId],
        { immediate: true, inputFingerprint: `${root.id}:${fingerprint}` });
      analysis.payload.researchMaterialAttemptKey = analysis.id;
    }
    analysis.payload.critical = true; analysis.payload.researchMaterialInputFingerprint = fingerprint;
    analysis.payload.researchRequestIds = [...new Set([
      ...(Array.isArray(analysis.payload.researchRequestIds) ? analysis.payload.researchRequestIds.filter((id): id is string => typeof id === 'string') : []),
      ...(typeof analysis.payload.researchRequestId === 'string' ? [analysis.payload.researchRequestId] : []), root.id,
    ])];
    analysis.payload.researchRequestId = root.id;
    if (!analysis.cancelRequested && ['queued', 'waiting'].includes(analysis.status)) {
      analysis.status = 'queued'; analysis.nextRunAt = new Date().toISOString(); analysis.error = null;
    }
    analyses.push(analysis);
  }
  return analyses;
}

const nativeFamily = (sourceId: string): string | null => sourceId === 'krisha-projects' ? 'krisha'
  : ['homeportal-search', 'homeportal-detail', 'homeportal-flagged'].includes(sourceId) ? 'homeportal' : null;
const identityName = (value: string): string => projectSearchName(normalizeText(value)).normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function nativeCardUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(canonicalUrl(value));
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search) return null;
    if (!(url.hostname === 'krisha.kz' && /^\/complex\/show\/[a-z0-9-]+\/[a-z0-9-]+\/?$/u.test(url.pathname)
      || url.hostname === 'homeportal.kz' && /^\/(?:ru\/)?projects\/[1-9]\d*\/?$/u.test(url.pathname))) return null;
    return `${url.origin}${url.pathname.replace(/\/?$/u, '/')}`;
  } catch { return null; }
}

/** A preserved native capture, not an article's matching words or a remembered catalogue URL. */
function currentResearchNativeIdentity(state: StoreState, project: Project, material: Material): { externalId: string; url: string; name: string } | null {
  const version = material.versions.find(version => version.id === material.currentVersionId);
  const source = state.sourceVersions.find(source => source.id === version?.sourceVersionId && source.status === 'available');
  const record = state.records.find(record => record.id === source?.sourceRecordId && record.projectId === project.id);
  const checks = sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
  const check = checks.success ? checks.data[`project:${project.id}`] : undefined;
  const url = nativeCardUrl(material.url);
  if (!version || !source || !record || !url || source.sourceId !== material.sourceId || record.sourceId !== material.sourceId
    || source.externalId !== record.externalId || source.rawHash !== version.rawHash || source.significantHash !== version.significantHash
    || material.metadata.identityContentHash !== version.significantHash || check?.status !== 'matched' || check.method !== 'programmatic'
    || check.subject?.type !== 'project' || check.subject.id !== project.id || nativeCardUrl(source.url) !== url || nativeCardUrl(record.url) !== url
    || !material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id)) return null;
  const metadata = version.metadata ?? {};
  const facts = z.object({ id: z.union([z.string(), z.number()]).optional(), name: z.string().optional(), title: z.string().optional(), region: z.string().optional() }).safeParse(metadata.sourceReported);
  if (!facts.success) return null;
  const krisha = material.sourceId === 'krisha-projects';
  if (krisha ? metadata.nativeIdentityVerified !== true || String(facts.data.id) !== record.externalId || !url.startsWith('https://krisha.kz/')
    : !['homeportal-search', 'homeportal-detail'].includes(material.sourceId) || metadata.researchNativeIdentityConfirmed !== true
      || !url.startsWith('https://homeportal.kz/') || !url.endsWith(`/projects/${record.externalId}/`)) return null;
  const sourceCity = z.object({ name: z.string() }).safeParse(metadata.sourceCity);
  const city = krisha ? facts.data.region : sourceCity.success ? sourceCity.data.name : undefined;
  const name = krisha ? facts.data.name : facts.data.title;
  if (!name || !city || identityName(name) !== identityName(version.title)
    || !cityAliases(project.city).some(alias => identityName(alias) === identityName(city))) return null;
  return { externalId: record.externalId, url, name };
}

/** Research aliases share the validated native object; their old company/role assertions do not. */
function reconcileHistoricalResearchProjects(state: StoreState, root: DurableJob, canonical: Project, material: Material): void {
  const native = currentResearchNativeIdentity(state, canonical, material);
  if (!native || canonical.redirectedTo || canonical.synthetic) return;
  const canonicalRecords = state.records.filter(record => record.projectId === canonical.id && nativeFamily(record.sourceId));
  const canonicalUrls = new Set([...canonical.sourceUrls, native.url].map(nativeCardUrl).filter((url): url is string => !!url));
  const names = new Set([canonical.name, ...canonical.formerNames, native.name].map(identityName));
  const changed = new Set<string>();
  for (const duplicate of state.projects) {
    if (duplicate.id === canonical.id || !duplicate.id.startsWith('project-research-') || duplicate.redirectedTo || duplicate.synthetic
      || duplicate.cityId !== canonical.cityId || !names.has(identityName(duplicate.name))
      || !state.jobs.some(job => isResearchRequest(job) && job.subject?.type === 'project' && job.subject.id === duplicate.id)) continue;
    const records = state.records.filter(record => record.projectId === duplicate.id && nativeFamily(record.sourceId));
    if (!duplicate.sourceUrls.some(url => nativeCardUrl(url) === native.url)
      && !records.some(record => nativeFamily(record.sourceId) === nativeFamily(material.sourceId) && record.externalId === native.externalId)) continue;
    if (duplicate.address.trim() && identityName(duplicate.address) !== identityName(canonical.address)
      || duplicate.cadastralNumbers?.some(number => !canonical.cadastralNumbers?.includes(number))
      || duplicate.sourceUrls.some(url => { const card = nativeCardUrl(url); return card && !canonicalUrls.has(card); })
      || records.some(record => !canonicalRecords.some(current => nativeFamily(current.sourceId) === nativeFamily(record.sourceId) && current.externalId === record.externalId))) continue;
    duplicate.redirectedTo = canonical.id; duplicate.updatedAt = new Date().toISOString();
    for (const linked of state.materials) {
      const links = linked.links.filter(link => link.confirmed && link.subject.type === 'project' && link.subject.id === duplicate.id);
      if (!links.length) continue;
      const version = linked.versions.find(version => version.id === linked.currentVersionId);
      const checks = sourceIdentityChecksSchema.safeParse(linked.metadata.identityChecks);
      const prior = checks.success && linked.metadata.identityContentHash === version?.significantHash ? checks.data[`project:${duplicate.id}`] : undefined;
      const actual = checks.success ? checks.data[`project:${canonical.id}`] : undefined;
      const nativeProof = nativeFamily(linked.sourceId) ? currentResearchNativeIdentity(state, duplicate, linked) : null;
      // An alias is not a new source verdict: generic captures need their own current canonical confirmation.
      const canonicalMatched = actual?.status === 'matched' && actual.subject?.type === 'project' && actual.subject.id === canonical.id
        && linked.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === canonical.id);
      const supported = prior?.status === 'matched' && prior.subject?.type === 'project' && prior.subject.id === duplicate.id
        && (canonicalMatched || !actual && nativeProof && canonicalUrls.has(nativeProof.url)
          && canonicalRecords.some(record => nativeFamily(record.sourceId) === nativeFamily(linked.sourceId) && record.externalId === nativeProof.externalId));
      for (const link of links) {
        if (!supported) { link.confirmed = false; continue; }
        if (linked.links.some(other => other !== link && other.confirmed && other.subject.type === 'project' && other.subject.id === canonical.id)) linked.links = linked.links.filter(other => other !== link);
        else link.subject.id = canonical.id;
      }
      if (supported && checks.success && prior) {
        const updated = { ...checks.data };
        delete updated[`project:${duplicate.id}`];
        updated[`project:${canonical.id}`] = actual ?? { ...prior, subject: { type: 'project', id: canonical.id } };
        linked.metadata.identityChecks = updated;
        if (!canonical.materialIds.includes(linked.id)) canonical.materialIds.push(linked.id);
      }
      for (const record of state.records) if (record.materialId === linked.id && record.projectId === duplicate.id) record.projectId = supported ? canonical.id : null;
      changed.add(linked.id);
    }
    for (const candidate of state.identityQueue) if (candidate.projectId === duplicate.id || candidate.candidateProjectId === duplicate.id) candidate.status = 'resolved';
  }
  if (changed.size) ensureResearchMaterialAnalysesInState(state, root, [...changed]);
}

const nativePhaseFactsSchema = z.object({
  title: z.string(), warrantyNumber: z.string(), parts: z.array(z.object({ name: z.string() })),
  participants: z.array(z.object({ name: z.string(), bin: z.string().regex(/^\d{12}$/u),
    role: z.enum(['developer', 'authorized_company', 'general_contractor', 'customer', 'brand_owner', 'designer_supervisor', 'technical_supervisor']) })),
});

/** Exact notifications on an already verified native complex link official phases, never their claims. */
function reconcileNativePhaseParticipants(state: StoreState, root: DurableJob): void {
  const project = state.projects.find(project => project.id === root.payload.projectId && !project.redirectedTo);
  if (!project) return;
  const nameKey = (name: string) => projectSearchName(name).normalize('NFKC').toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]/gu, '');
  const cityId = state.regions.find(city => city.id === project.cityId)?.externalIds?.['homeportal-search'];
  if (cityId == null) return;
  const retained = researchProgress(root).materialIds.flatMap(id => {
    const material = state.materials.find(material => material.id === id);
    const version = material?.versions.find(version => version.id === material.currentVersionId);
    return material && version ? [{ material, version }] : [];
  });
  for (const bridge of retained.filter(item => item.material.sourceId === 'krisha-projects')) {
    const checks = sourceIdentityChecksSchema.safeParse(bridge.material.metadata.identityChecks);
    const match = checks.success ? checks.data[`project:${project.id}`] : undefined;
    const reported = z.object({ name: z.string(), documents: z.object({ items: z.array(z.string()) }) }).safeParse(bridge.material.metadata.sourceReported);
    if (bridge.material.metadata.nativeIdentityVerified !== true || !reported.success
      || bridge.material.metadata.identityContentHash !== bridge.version.significantHash
      || match?.status !== 'matched' || match.method !== 'programmatic' || match.subject?.type !== 'project' || match.subject.id !== project.id
      || !bridge.material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id)
      || nameKey(reported.data.name) !== nameKey(project.name)) continue;
    const numbers = [...new Set(reported.data.documents.items.flatMap(item => item.match(/\bKZ\d{2}VWE\d{8}\b/giu) ?? []).map(number => number.toUpperCase()))];
    if (numbers.length < 2) continue;
    const phases = numbers.flatMap(number => {
      const candidates = retained.flatMap(item => {
        if (!['homeportal-search', 'homeportal-detail'].includes(item.material.sourceId)) return [];
        const facts = nativePhaseFactsSchema.safeParse(item.material.metadata.sourceReported);
        const city = z.object({ id: z.union([z.string(), z.number()]) }).safeParse(item.material.metadata.sourceCity);
        return facts.success && city.success && String(city.data.id) === String(cityId)
          && facts.data.warrantyNumber.toUpperCase() === number && nameKey(facts.data.title) === nameKey(project.name)
          && facts.data.parts.length === 1 ? [{ ...item, facts: facts.data, number }] : [];
      });
      return candidates.length === 1 ? candidates : [];
    });
    // A partial bridge cannot turn one phase's participants into whole-complex assertions.
    if (phases.length !== numbers.length || new Set(phases.map(phase => phase.facts.parts[0]!.name)).size !== phases.length) continue;
    const common = phases[0]!.facts.participants.filter(person => phases.every(phase =>
      phase.facts.participants.some(candidate => candidate.bin === person.bin && candidate.role === person.role)));
    if (!common.length) continue;
    for (const phase of phases) phase.material.metadata.researchNativePhaseLink = {
      projectId: project.id, bridgeMaterialId: bridge.material.id, bridgeSourceVersionId: bridge.version.sourceVersionId,
      officialSourceVersionId: phase.version.sourceVersionId, notification: phase.number, partName: phase.facts.parts[0]!.name,
      scope: 'common_participants_only',
    };
    for (const person of common) {
      const company = addCompanyForParticipant(state, person.bin, person.name);
      const entity = company.legalEntities.find(entity => entity.bin === person.bin)!;
      if (!project.participants.some(existing => existing.confirmed && existing.bin === person.bin && existing.role === person.role)) {
        project.participants.push({ id: randomUUID(), legalEntityId: entity.id, legalEntityName: entity.name, bin: entity.bin,
          role: person.role, projectId: project.id, partIds: [], validFrom: null, validTo: null, confirmed: true,
          evidenceIds: [...new Set(phases.flatMap(phase => phase.version.fragments.filter(fragment => fragment.text.includes(person.bin)).map(fragment => fragment.id)))],
          basis: `Одна и та же роль подтверждена во всех официальных очередях ЖК. Номера уведомлений ${numbers.join(', ')} совпадают с документами в подтверждённой карточке ЖК. Параметры и события разных очередей не объединены.` });
      }
      if (person.role === 'developer' && !project.companyId) { project.companyId = company.id; project.companyName = company.name; }
      if (!company.projectIds.includes(project.id)) company.projectIds.push(project.id);
    }
    const officialName = phases[0]!.facts.title;
    if (phases.every(phase => phase.facts.title === officialName) && project.name !== officialName) {
      project.formerNames = [...new Set([...project.formerNames, project.name])]; project.name = officialName;
    }
  }
}

/** Record each real ingestion before the next source/record is attempted, not at the end of a sweep. */
export async function recordResearchMaterial(requestId: string, sourceJobId: string, saved: IngestSourceResult): Promise<void> {
  const acquired = await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [saved.materialId]);
  const nativeCapture = acquired.rows.some(row => ['krisha-projects', 'homeportal-search', 'homeportal-detail'].includes(row.payload.sourceId));
  const snapshot = nativeCapture ? await loadResearchSnapshot(requestId) : null;
  const nativeMaterials = nativeCapture ? [...(snapshot?.state.materials ?? []), ...acquired.rows.map(row => row.payload)] : [];
  const nativeBins = nativeMaterials.flatMap(material => {
    const facts = nativePhaseFactsSchema.safeParse(material.metadata.sourceReported);
    return facts.success ? facts.data.participants.map(person => person.bin) : [];
  });
  // Candidate scope is native-card lineage only. Name/city are checked again under the project locks.
  const duplicates = saved.projectId ? await getPool().query<{ id: string }>(`
    SELECT p.id FROM projects p JOIN projects canonical ON canonical.id=$1
    JOIN materials m ON m.id=$2
    JOIN source_records native ON native.material_id=m.id AND native.project_id=canonical.id AND native.source_id=m.source_id
    WHERE p.dataset='production' AND p.city_id=canonical.city_id AND p.redirected_to IS NULL
      AND p.id LIKE 'project-research-%' AND p.id<>canonical.id
      AND m.source_id IN ('krisha-projects','homeportal-search','homeportal-detail')
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.subject_type='project' AND j.subject_id=p.id AND j.payload->'payload'->>'operation'='research-request')
      AND (m.url=ANY(p.source_urls) OR EXISTS (
        SELECT 1 FROM source_records r WHERE r.project_id=p.id AND r.external_id=native.external_id
          AND (r.source_id=m.source_id OR r.source_id IN ('homeportal-search','homeportal-detail') AND m.source_id IN ('homeportal-search','homeportal-detail'))))
      AND NOT EXISTS (
        SELECT 1 FROM source_records r WHERE r.project_id=p.id AND r.source_id IN ('krisha-projects','homeportal-search','homeportal-detail','homeportal-flagged')
          AND NOT EXISTS (SELECT 1 FROM source_records c WHERE c.project_id=canonical.id AND c.external_id=r.external_id
            AND (c.source_id=r.source_id OR c.source_id IN ('homeportal-search','homeportal-detail','homeportal-flagged') AND r.source_id IN ('homeportal-search','homeportal-detail','homeportal-flagged'))))
  `, [saved.projectId, saved.materialId]) : { rows: [] };
  await mutateState(state => {
    const root = state.jobs.find(job => job.id === requestId); const child = state.jobs.find(job => job.id === sourceJobId);
    const material = state.materials.find(material => material.id === saved.materialId);
    if (!root || !child || !material) throw new Error('Происхождение материала исследования не найдено');
    const progress = researchProgress(root); const now = new Date().toISOString();
    if (progress.finishedAt || root.cancelRequested || root.status === 'cancelled') return;
    progress.materialIds = [...new Set([...progress.materialIds, saved.materialId])]; progress.firstResultAt ??= now;
    if (!progress.finishedAt) progress.status = 'collecting'; root.result = progress;
    const previous = child.result as { materials?: string[] } | null;
    child.result = { ...(previous ?? {}), materials: [...new Set([...(previous?.materials ?? []), saved.materialId])] };
    material.metadata.researchRequestId = requestId;
    material.metadata.researchRequestIds = [...new Set([...(Array.isArray(material.metadata.researchRequestIds) ? material.metadata.researchRequestIds.filter((id): id is string => typeof id === 'string') : []), requestId])];
    // Keep deferred extraction in the request's cancellation/reconciliation lineage.
    for (const extraction of state.jobs.filter(job => job.kind === 'extract' && job.subject?.type === 'material'
      && job.subject.id === material.id && job.inputVersionIds.includes(saved.sourceVersionId))) {
      extraction.payload.researchRequestId = requestId;
      extraction.payload.researchSourceJobId = sourceJobId;
    }
    const version = material.versions.find(version => version.id === material.currentVersionId);
    const project = saved.projectId ? state.projects.find(project => project.id === saved.projectId) : undefined;
    const currentChecks = version && material.metadata.identityContentHash === version.significantHash
      ? sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks) : null;
    const currentMatch = project && currentChecks?.success ? currentChecks.data[`project:${project.id}`] : undefined;
    const confirmedNative = project && version?.sourceVersionId === saved.sourceVersionId
      && currentMatch?.status === 'matched' && currentMatch.method === 'programmatic'
      && currentMatch.subject?.type === 'project' && currentMatch.subject.id === project.id
      && material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id)
      && material.metadata.researchNativeIdentityConfirmed === true && ['homeportal-search', 'homeportal-detail'].includes(material.sourceId);
    if (project && version && material.metadata.identityContentHash === version.significantHash) {
      const checks = sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
      const match = checks.success ? checks.data[`project:${project.id}`] : undefined;
      if (match?.status === 'matched' && match.subject?.type === 'project' && match.subject.id === project.id
        && material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id)) {
        project.identityStatus = 'confirmed';
        if (material.url && !project.sourceUrls.includes(material.url)) project.sourceUrls.push(material.url);
      }
    }
    if (project && confirmedNative) {
      project.identityStatus = 'confirmed';
      if (material.url && !project.sourceUrls.includes(material.url)) project.sourceUrls.push(material.url);
      const facts = material.metadata.sourceReported;
      if (facts && typeof facts === 'object' && 'title' in facts && typeof facts.title === 'string'
        && projectSearchName(facts.title).normalize('NFKC').toLocaleLowerCase('ru') === projectSearchName(project.name).normalize('NFKC').toLocaleLowerCase('ru')
        && project.name !== facts.title) {
        project.formerNames = [...new Set([...project.formerNames, project.name])];
        project.name = facts.title;
      }
      const parts = facts && typeof facts === 'object' && 'parts' in facts && Array.isArray(facts.parts) ? facts.parts : [];
      for (const part of parts) if (part && typeof part === 'object' && 'name' in part && typeof part.name === 'string' && part.name.trim() && !project.parts.some(existing => existing.name === part.name)) {
        project.parts.push({ id: `${project.id}-part-${createHash('sha256').update(part.name).digest('hex').slice(0, 16)}`, name: part.name, stage: project.stage, deadlines: [], bases: [], geometries: [] });
      }
    }
    if (project && version?.sourceVersionId === saved.sourceVersionId) reconcileHistoricalResearchProjects(state, root, project, material);
    if (nativeCapture) reconcileNativePhaseParticipants(state, root);
    ensureResearchMaterialAnalysesInState(state, root, [material.id]);
  }, { scope: { jobIds: [requestId, sourceJobId], materialIds: [...new Set([saved.materialId, ...nativeMaterials.map(material => material.id)])],
    projectIds: [...new Set([...(saved.projectId ? [saved.projectId, ...duplicates.rows.map(row => row.id)] : []), ...(snapshot?.project ? [snapshot.project.id] : [])])],
    bins: nativeBins, expandSubjects: true } });
}
