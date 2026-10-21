import { createHash, randomUUID } from 'node:crypto';
import removeMarkdown from 'remove-markdown';
import { getActiveDataset, getActiveDatasetSql } from '../../config/src/index.js';
import type { Actor, AddMaterialInput, AdminOverview, AuditEntry, CatalogFilters, CatalogResult, Company, Comparison, CreateProjectInput, Evidence, Geometry, ImportGeometryInput, LinkMaterialInput, Material, MergeProjectsInput, Project, ProjectSummary, RefreshInput, RegionUpdate, ReportState, ReviewSignalInput, Signal, SourceUpdate, SplitProjectInput, Subject } from '../../domain/src/index.js';
import { STAGE_LABELS } from '../../domain/src/index.js';
import { UNKNOWN_DATE } from '../../domain/src/demo.js';
import { extractDocument } from '../../connectors/src/extraction.js';
import { isServiceNavigationLink } from '../../connectors/src/adapters/public-web-links.js';
import { createJobInState, enqueueAnalysisInState, getQueue } from './queue.js';
import { mutateState, type StoreState } from './state.js';
import { storage } from './storage.js';
import { validateGeometry } from '../../connectors/src/adapters/wfs.js';
import { getPool } from './client.js';
import { readCatalog, readCompany, readJob, readMaterial, readMaterials, readProject, readReferenceRows, readReport } from './reads.js';
import { getDemoVisibility } from './demo-visibility.js';
import type { ProjectPhaseSource } from './project-location.js';
import type { LegalChunk } from '../../analysis-contracts/src/types.js';
import { recordOfferFactsInState } from './offer-facts.js';
import { krishaHousingPageKind } from '../../analysis-contracts/src/offer-factors.js';
import { projectDeveloperStatements, type ProjectDeveloperStatement } from './named-company-resolution.js';
import { refreshProjectRisk } from './analysis-repository.js';
import { projectReport, type ReportProjectionSource } from './report-projection.js';
import type { DurableJob } from '../../domain/src/index.js';
import { articleAttribution, publicMaterialTitle, publicNativeAdvertisementQuotation } from './publication.js';
import { publicDocumentPermission } from '../../connectors/src/public-documents.js';
import { loadTargetWebPresence } from './web-presence.js';
import { hasNativeAdvertisementQuotationPurpose, type NativeAdvertisementQuotation } from './advertisement-text-publication.js';
import { filterNativeAdImageQuotationFragments, hasNativeAdImageQuotationPurpose, readPublicNativeAdImageQuotations } from './image-repository.js';
import { INSTAGRAM_POST_TYPE, isStructuredFactInput } from '../../analysis-contracts/src/structured-facts.js';
import { redactSensitiveText } from '../../analysis-contracts/src/validation.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { isHomeportalRegistryMaterial } from './homeportal-registry.js';
import { HOMEPORTAL_REGISTRY_URL } from '../../connectors/src/homeportal-registry.js';
import { reviewedMaterialKind, socialPromotionProofSchema, type SocialProfilePromotionContext } from '../../connectors/src/page-review.js';
import { isNativeHousingCatalogueCard } from '../../connectors/src/adapters/project-page-facts.js';
import { materialEvidence } from './source-links.js';
import { readArchivedMaterialReview } from './ingest.js';
import { instagramPostLinkMatches } from '../../connectors/src/instagram-post.js';
import { nativeAdCreativeFields, nativeAdPublisherEvidence } from './native-ad-reading.js';
import { loadSourceReading } from './analysis-input.js';

export class DataError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'DataError'; }
}

function authorize(actor: Actor, adminOnly = false): void {
  if (!actor?.id || !['admin','analyst'].includes(actor.role)) throw new DataError('Требуется учетная запись сотрудника',403);
  if (adminOnly && actor.role !== 'admin') throw new DataError('Операция доступна только администратору',403);
}

function validateReason(reason: string): string {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 4000) throw new DataError('Укажите причину изменения, не более 4000 символов');
  return reason.trim();
}

function audit(state: StoreState, actor: Actor, action: string, subject: Subject | {type:string;id:string}, reason: string, before: unknown, after: unknown): AuditEntry {
  const entry: AuditEntry = { id: randomUUID(), actorId: actor.id, actorRole: actor.role, action, subjectType: subject.type, subjectId: subject.id, reason: validateReason(reason), before, after, createdAt: new Date().toISOString() };
  state.audit.push(entry);
  return entry;
}

export function validatePublicUrl(input: string): string {
  if (input.length > 4096) throw new DataError('Слишком длинный URL');
  let url: URL;
  try { url = new URL(input); } catch { throw new DataError('Неверный URL'); }
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password) throw new DataError('Допустимы только HTTP и HTTPS без учетных данных в ссылке');
  const host = url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host === '0.0.0.0' || /^(127|10|0)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host.includes(':')&&/^f[cd]/i.test(host)) throw new DataError('Внутренние адреса сервера запрещены');
  url.hash = '';
  return url.toString();
}

const sensitiveKey=/secret|token|password|cookie|session|authorization|api.?key|private.?key|storage.?key|(^|_)iin($|_)|phone|email/i;
function hasSensitiveKeys(value:unknown):boolean{
  return Array.isArray(value)?value.some(hasSensitiveKeys):!!value&&typeof value==='object'&&Object.entries(value).some(([key,child])=>sensitiveKey.test(key)||hasSensitiveKeys(child));
}
function safeMetadata(value:unknown):unknown{
  if(Array.isArray(value))return value.map(safeMetadata);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>!sensitiveKey.test(key)&&!/^raw$|^original$/i.test(key)).map(([key,child])=>[key,safeMetadata(child)]));
  return value;
}
function publicMetadata(metadata:Record<string,unknown>,publishedText=''):Record<string,unknown>{
  const result=safeMetadata(Object.fromEntries(Object.entries(metadata).filter(([key])=>['court','procedure','publication','filename','filenameProvenance','publicDocument','publicOriginalRestriction','warnings','extractionWarnings','sourceExternalId'].includes(key)))) as Record<string,unknown>;
  if(metadata.materialCaptureStatus==='unavailable')result.materialCaptureStatus='unavailable';
  if(metadata.publicTextOnly===true)result.publicTextOnly=true;
  const listing=metadata.saleListing;
  if(listing&&typeof listing==='object'&&!Array.isArray(listing)&&(metadata.publicFactsPermitted===true||metadata.publicDisplayPermitted===true&&metadata.rawPublicDisplay!==false)){
    const value=listing as Record<string,unknown>;
    const price=value.price&&typeof value.price==='object'?value.price as Record<string,unknown>:null;
    result.saleListing={
      ...(typeof value.sourceUrl==='string'?{sourceUrl:value.sourceUrl}:{}),
      ...(price&&typeof price.amount==='number'&&Number.isFinite(price.amount)&&price.amount>=0&&typeof price.currency==='string'?{price:{amount:price.amount,currency:price.currency}}:{}),
      ...(typeof value.description==='string'&&value.description.trim()&&publishedText.includes(value.description)?{description:value.description}:{}),
      provenance:Array.isArray(value.provenance)?safeMetadata(value.provenance.filter(item=>item&&typeof item==='object'&&typeof item.quote==='string'&&item.quote.trim()&&publishedText.includes(item.quote))):[],
    };
  }
  return result;
}
function redactGeometryOriginals(project:Omit<Project,'report'>):void{
  for(const geometry of [...project.geometries,...project.parts.flatMap(part=>part.geometries)])delete geometry.original;
}
function publicProject(project:Project):Project{
  const result=structuredClone(project);
  delete result.overview;delete result.overviewInputFingerprint;
  redactGeometryOriginals(result);
  const snapshot=result.report.report?.body.projectSnapshot;
  if(snapshot){delete snapshot.overview;delete snapshot.overviewInputFingerprint;redactGeometryOriginals(snapshot);}
  return result;
}

/** Re-evaluate only file-specific grants; old quotations and page text keep their separate publication policy. */
async function publicDocumentRestrictions(material: Material): Promise<Map<string, string>> {
  const versions = material.versions.filter(version => version.metadata?.publicDocument !== undefined && version.metadata.publicTextOnly !== true);
  const restrictions = new Map<string, string>();
  if (!versions.length) return restrictions;
  const [sources, regions] = await Promise.all([readReferenceRows('sources'), readReferenceRows('regions')]);
  const source = sources.find(item => item.id === material.sourceId);
  let reason = !source?.enabled ? 'Источник документа отключён.' : source.config.publicDocuments === false ? 'Показ оригиналов документов этого источника отключён в настройках.' : '';
  const projectIds = [...new Set([...material.links.filter(link => link.confirmed && link.subject.type === 'project').map(link => link.subject.id),
    ...versions.flatMap(version => {
      const target = version.metadata?.target;
      return target && typeof target === 'object' && 'projectId' in target && typeof target.projectId === 'string' ? [target.projectId] : [];
    })])];
  const projects = projectIds.length ? (await getPool().query<{ payload: Project }>(
    `SELECT payload FROM projects WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])`, [projectIds])).rows.map(row => row.payload) : [];
  const visibleProjects = projects.filter(project => project.identityStatus === 'confirmed' && !project.redirectedTo
    && regions.find(region => region.id === project.cityId)?.publicEnabled === true
    && regions.find(region => region.id === project.regionId)?.publicEnabled === true);
  if (!reason && !visibleProjects.length) reason = 'Город или регион документа недоступен для публичного показа либо принадлежность области не подтверждена.';
  const configuredDomains = Array.isArray(source?.config.confirmedDomains) ? source.config.confirmedDomains.filter((value): value is string => typeof value === 'string') : [];
  const discovered = !reason ? await Promise.all(visibleProjects.map(project => loadTargetWebPresence({ projectId: project.id }))) : [];
  const domains = [...new Set([...configuredDomains, ...discovered.flatMap(presence => presence.domains)])];
  for (const version of versions) {
    const permission = !reason && source && version.rawHash && version.publicStorageKey === `public/${version.rawHash.slice(0, 2)}/${version.rawHash}`
      ? publicDocumentPermission(version.metadata!, version.rawHash, version.contentType, material.url ?? '', domains) : undefined;
    if (!permission) restrictions.set(version.id, reason || 'Происхождение именно этого PDF больше не подтверждает публичный показ оригинала.');
  }
  return restrictions;
}

/** Current project and region rights are checked for the selected frozen ad copy, not current mutable metadata. */
async function publicAdvertisementQuotations(material: Material): Promise<Map<string, NativeAdvertisementQuotation>> {
  const result = new Map<string, NativeAdvertisementQuotation>();
  const versions = material.versions.filter(version => version.fragments.some(fragment => fragment.public && fragment.locator?.startsWith('public-native-ad-quotation:')));
  if (material.kind !== 'advertisement' || !versions.length) return result;
  const [sources, regions] = await Promise.all([readReferenceRows('sources'), readReferenceRows('regions')]);
  const source = sources.find(item => item.id === material.sourceId);
  if (!source) return result;
  const projectIds = [...new Set(material.links.filter(link => link.confirmed && link.subject.type === 'project').map(link => link.subject.id))];
  const projects = projectIds.length ? (await getPool().query<{ payload: Project }>(
    `SELECT payload FROM projects WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])`, [projectIds])).rows.map(row => row.payload) : [];
  for (const version of versions) {
    const quote = publicNativeAdvertisementQuotation(source, material, version);
    const project = quote && projects.find(item => item.id === quote.projectId && item.identityStatus === 'confirmed' && !item.redirectedTo
      && regions.find(region => region.id === item.cityId)?.publicEnabled === true && regions.find(region => region.id === item.regionId)?.publicEnabled === true);
    const target = version.metadata?.target;
    if (quote && project && target && typeof target === 'object' && 'city' in target && typeof target.city === 'string'
      && target.city.normalize('NFKC').trim().toLowerCase() === project.city.normalize('NFKC').trim().toLowerCase()) result.set(version.id, quote);
  }
  return result;
}

async function publicMaterial(material: Material, sources: StoreState['sources']): Promise<Material> {
  const result = structuredClone(material);
  if(krishaHousingPageKind(material.url)==='catalogue')result.kind='official_notice';
  if(isHomeportalRegistryMaterial(material,sources.find(source=>source.id===material.sourceId)))result.url=HOMEPORTAL_REGISTRY_URL;
  const restrictions = await publicDocumentRestrictions(result);
  const nativeQuotations = await publicAdvertisementQuotations(result);
  const nativeImageQuotations = await readPublicNativeAdImageQuotations(result);
  for (const version of result.versions) {
    if (version.metadata) delete version.metadata.internalSourceReading;
    delete version.manualContext;
    const hasNativeQuotation = hasNativeAdvertisementQuotationPurpose(version);
    const nativeQuotation = nativeQuotations.get(version.id);
    const hasNativeImageQuotation = hasNativeAdImageQuotationPurpose(version);
    const nativeImageReadings = nativeImageQuotations.get(version.id) ?? [];
    const restriction = restrictions.get(version.id);
    if (restriction) {
      version.publicStorageKey = null;
      version.text = '';
      version.fragments = [];
      version.terms = [];
      version.metadata = { ...version.metadata, publicOriginalRestriction: restriction };
    }
    version.publicFileAvailable = result.rights === 'public' && !!version.publicStorageKey && !hasNativeQuotation && !hasNativeImageQuotation;
    version.storageKey = null;
    version.publicStorageKey = null;
    if (result.rights !== 'public') { version.text = ''; version.fragments = []; version.terms = []; }
    else {
      const hasPrivateFragments=version.fragments.some(fragment=>!fragment.public);
      version.fragments=version.fragments.filter(fragment=>fragment.public&&(!fragment.locator?.startsWith('public-native-ad-quotation:')||
        nativeQuotation?.provenance.some(entry=>entry.quote===fragment.text&&fragment.locator===`public-native-ad-quotation:text:${entry.locator.slice('text:offset:'.length)}`)));
      version.fragments=filterNativeAdImageQuotationFragments(version,nativeImageReadings);
      if(nativeQuotation)version.fragments=version.fragments.map(fragment=>fragment.locator?.startsWith('public-native-ad-quotation:')?{...fragment,
        attribution:{publisher:nativeQuotation.publisher,title:nativeQuotation.title,sourceUrl:nativeQuotation.sourceUrl,authors:[]}}:fragment);
      version.fragments=version.fragments.map(fragment=>{
        const reading=nativeImageReadings.find(reading=>reading.quote?.text===fragment.text&&fragment.locator?.startsWith(`public-native-ad-image-quotation:${reading.imageId}:${reading.observedSha256}:`));
        return reading?{...fragment,attribution:{publisher:reading.sourceId==='meta-ads'?'Meta Ad Library':'Google Ads Transparency',
          title:`${version.title} — распознанный текст изображения`,sourceUrl:reading.sourceUrl,authors:[]}}:fragment;
      });
      if(result.kind==='news'){
        const attribution=articleAttribution(version);
        version.fragments=version.fragments.map(fragment=>({...fragment,attribution}));
      }
      if(hasPrivateFragments||!version.fragments.length||hasNativeQuotation||hasNativeImageQuotation){version.text=version.fragments.map(fragment=>fragment.text).join(hasNativeQuotation||hasNativeImageQuotation?'\n\n':'\n');version.terms=[];}
    }
    const source = sources.find(source => source.id === material.sourceId);
    if (version.contentType.split(';')[0].trim().toLowerCase() === 'application/pdf'
      && version.metadata?.pageReview && source?.enabled && material.rights !== 'restricted' && version.extractionStatus !== 'restricted'
      && material.metadata.aiUsePermitted !== false && mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })) {
      try {
        const { capture, review } = await readArchivedMaterialReview(version.metadata.pageReview);
        if (capture.origin.rawHash === version.rawHash && review.status !== 'unavailable' && review.material.title?.trim()) {
          version.title = redactSensitiveText(removeMarkdown(review.material.title.trim()), []);
          if (version.id === result.currentVersionId) result.title = version.title;
        }
      } catch { /* A broken archive cannot supply a document title. */ }
    }
    version.title = publicMaterialTitle(result.sourceId, version.title, version.text);
    if(version.metadata)version.metadata=publicMetadata(version.metadata,version.text);
  }
  if(result.sourceId==='egkn')result.title=result.versions.find(version=>version.id===result.currentVersionId)?.title??publicMaterialTitle(result.sourceId,result.title,'');
  result.metadata = publicMetadata(result.metadata,result.versions.find(version=>version.id===result.currentVersionId)?.text??'');
  return result;
}

/** Source observations can contain private source assertions; job DTOs expose progress, not those assertions. */
function publicJob(job: DurableJob): DurableJob {
  const privateKeys: Record<string, true> = { namedCompanyClaims: true, namedParticipants: true, developerLinks: true, selfIdentification: true, attemptedReview: true };
  const redact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !privateKeys[key]).map(([key, child]) => [key, redact(child)]));
    return value;
  };
  return { ...job, payload: redact(job.payload) as DurableJob['payload'], result: redact(job.result) };
}

export function projectSummary(project: Project): ProjectSummary {
  const { id,name,formerNames,address,regionId,cityId,city,stage,companyId,companyName,score,zone,unknownCount,highlights,reportAt,updateStatus,point,basisKinds,dataAvailability,synthetic,dataset,identityStatus } = project;
  return { id,name,formerNames,address,regionId,cityId,city,stage,companyId,companyName,score,zone,unknownCount,highlights,reportAt,updateStatus,point,basisKinds,dataAvailability,synthetic,dataset,identityStatus };
}

function subjectEntity(state: StoreState, subject: Subject): Project | Company | Material {
  const entity = subject.type === 'project' ? state.projects.find(p => p.id === subject.id) : subject.type === 'company' ? state.companies.find(c => c.id === subject.id) : state.materials.find(m => m.id === subject.id);
  if (!entity) throw new DataError('Сущность не найдена',404);
  return entity;
}

function scheduleDiscovery(state: StoreState, regionId: string, key: string): void {
  if (getActiveDataset() === 'demo') return;
  const region = state.regions.find(r => r.id === regionId);
  if (!region?.discoveryEnabled) return;
  let count = 0;
  for (const source of state.sources.filter(s => s.enabled && s.discoveryEnabled)) {
    const coverage = source.coverage.find(c => c.regionId === regionId);
    if (coverage?.supported || !coverage || source.config.globalDiscovery === true) {
      const global=source.config.globalDiscovery===true;
      createJobInState(state,{kind:'discovery',key:global?`${key}-${source.id}-global`:`${key}-${source.id}-${regionId}`,sourceId:source.id,regionId:global?null:regionId,payload:{ externalIds:coverage?.externalIds || {}, limit:source.schedule.maxRequestsPerRun }});
      count++;
    }
  }
  region.fillStatus = count ? 'queued' : 'partial';
}

export async function getCatalog(filters: CatalogFilters = {}, options: { includeDrafts?: boolean; includeMapProjection?: boolean } = {}): Promise<CatalogResult> {
  return readCatalog(filters,false,options.includeDrafts===true,options.includeMapProjection===true);
}

/** Request acquisitions are a display-only list, not confirmed project evidence or report input. */
export async function getProject(id: string, options?: {readingActor?:Actor}): Promise<(Project & { phaseSources?: ProjectPhaseSource[]; developerStatements?: ProjectDeveloperStatement[]; acquiredMaterialIds?: string[]; collectionActive?: boolean; collectionStopping?: boolean; materialProcessingStatuses?: Record<string, 'active' | 'failed' | 'completed'> }) | null> {
  if(options?.readingActor)authorize(options.readingActor);
  const project=await readProject(id);if(!project)return null;
  const visible=publicProject(project);
  if(options?.readingActor){visible.overview=project.overview;visible.overviewInputFingerprint=project.overviewInputFingerprint;}
  const acquired=await getPool().query<{materials:{id:string;url:string|null;title:string}[];active:boolean;stopping:boolean}>(`
    WITH requests AS (
      SELECT dataset,payload,status,cancel_requested FROM jobs
      WHERE dataset=${getActiveDatasetSql()} AND payload#>>'{payload,operation}'='research-request'
        AND payload#>>'{payload,projectId}'=$1
    )
    SELECT COALESCE((SELECT jsonb_agg(item ORDER BY item.id) FROM (
      SELECT DISTINCT m.id,m.payload->>'url' AS url,m.payload->>'title' AS title FROM requests request
      CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(request.payload#>'{result,materialIds}','[]'::jsonb)) acquired(id)
      JOIN materials m ON m.id=acquired.id AND m.dataset=request.dataset
      JOIN material_versions current_version ON current_version.id=m.current_version_id AND current_version.material_id=m.id
      WHERE NOT COALESCE(
        m.payload#>>'{metadata,identityContentHash}'=current_version.payload->>'significantHash'
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_each(COALESCE(m.payload#>'{metadata,identityChecks}','{}'::jsonb)) checked(key,decision)
          WHERE checked.decision->>'status'='matched' AND (checked.key='project:'||$1 OR EXISTS (
            SELECT 1 FROM jobs scoped WHERE scoped.dataset=request.dataset
              AND scoped.payload#>>'{payload,researchRequestId}'=request.payload->>'id'
              AND (checked.key='project:'||(scoped.payload#>>'{payload,target,projectId}')
                OR checked.key='company:'||(scoped.payload#>>'{payload,target,companyId}')
                OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(scoped.payload#>'{payload,target,companies}','[]'::jsonb)) company
                  WHERE checked.key='company:'||(company->>'id'))))))
        AND (m.payload#>>ARRAY['metadata','identityChecks','project:'||$1,'status']='unrelated'
          OR EXISTS (
            SELECT 1 FROM jobs scoped WHERE scoped.dataset=request.dataset
              AND scoped.payload#>>'{payload,researchRequestId}'=request.payload->>'id'
              AND scoped.payload#>>'{payload,materialId}'=m.id
              AND scoped.payload#>>'{payload,sourceVersionId}'=current_version.source_version_id
              AND scoped.payload#>>'{payload,rawHash}'=current_version.payload->>'rawHash'
              AND COALESCE(scoped.payload#>>'{payload,target,projectId}',scoped.payload#>>'{payload,target,companyId}') IS NOT NULL
            GROUP BY scoped.payload#>>'{payload,materialId}'
            HAVING bool_and(COALESCE(m.payload#>>ARRAY['metadata','identityChecks',
              CASE WHEN scoped.payload#>>'{payload,target,projectId}' IS NOT NULL THEN 'project:'||(scoped.payload#>>'{payload,target,projectId}')
                ELSE 'company:'||(scoped.payload#>>'{payload,target,companyId}') END,'status']='unrelated',false)))),false)
    ) item),'[]'::jsonb) AS materials,(EXISTS(SELECT 1 FROM requests WHERE NOT cancel_requested
      AND status IN ('queued','running','waiting') AND payload#>>'{result,finishedAt}' IS NULL)
      OR EXISTS(SELECT 1 FROM jobs WHERE dataset=${getActiveDatasetSql()} AND kind='project_overview'
        AND payload#>>'{subject,id}'=$1 AND NOT cancel_requested AND status IN ('queued','running','waiting'))) AS active,
      EXISTS(SELECT 1 FROM jobs j WHERE j.dataset=${getActiveDatasetSql()} AND j.status='running' AND j.cancel_requested
        AND (j.subject_type='project' AND j.subject_id=$1 OR j.payload#>>'{payload,researchRequestId}' IN (SELECT payload->>'id' FROM requests))) AS stopping`,[id]);
  const current=acquired.rows[0]!;
  const acquiredMaterialIds=current.materials.filter(material=>!visible.materialIds.includes(material.id)
    &&!isServiceNavigationLink(material.url??'',material.title)).map(material=>material.id);
  const processing=await getPool().query<{id:string;status:'active'|'failed'|'completed'}>(`
    SELECT m.id,CASE WHEN latest.status IN ('queued','running','waiting') AND NOT latest.cancel_requested THEN 'active'
      WHEN latest.status='completed' THEN 'completed' ELSE 'failed' END AS status
    FROM materials m JOIN material_versions v ON v.id=m.current_version_id
    CROSS JOIN LATERAL (
      SELECT j.status,j.cancel_requested FROM jobs j
      WHERE j.dataset=m.dataset AND j.kind='extract'
        AND j.payload#>>'{subject,type}'='material' AND j.payload#>>'{subject,id}'=m.id
        AND (j.payload#>>'{payload,sourceVersionId}'=v.source_version_id
          OR j.payload->'inputVersionIds' ? v.source_version_id)
        AND (j.payload#>>'{payload,rawHash}' IS NULL OR j.payload#>>'{payload,rawHash}'=v.payload->>'rawHash')
      ORDER BY j.payload->>'createdAt' DESC,j.id DESC LIMIT 1
    ) latest WHERE m.dataset=${getActiveDatasetSql()} AND m.id=ANY($1::text[])
      AND latest.status IN ('queued','running','waiting','completed','failed')
      AND (NOT latest.cancel_requested OR latest.status IN ('completed','failed'))`,
  [[...new Set([...visible.materialIds,...acquiredMaterialIds])]]);
  const developerMaterials=await getPool().query<{payload:Material}>(`SELECT payload FROM materials
    WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])`,[[...new Set([...visible.materialIds,...acquiredMaterialIds])]]);
  const developerStatements=projectDeveloperStatements(id,developerMaterials.rows.map(row=>row.payload),!!options?.readingActor);
  return {...visible,phaseSources:project.phaseSources,developerStatements,acquiredMaterialIds,collectionActive:current.active,collectionStopping:current.stopping,
    materialProcessingStatuses:Object.fromEntries(processing.rows.map(row=>[row.id,row.status]))};
}
export async function getCompany(id: string): Promise<Company | null> {
  const company=await readCompany(id);if(!company)return null;
    const projects=await getPool().query<{payload:Project}>(`SELECT p.payload FROM projects p
      WHERE p.dataset=${getActiveDatasetSql()} AND p.redirected_to IS NULL AND p.identity_status='confirmed' AND p.payload->>'archivedAt' IS NULL
        AND (p.company_id=$1 OR EXISTS(
          SELECT 1 FROM participations r JOIN brand_relations b ON b.legal_entity_id=r.legal_entity_id
          WHERE r.project_id=p.id AND r.confirmed AND b.confirmed AND b.company_id=$1))
      ORDER BY p.created_at`,[id]);
    company.projects=projects.rows.map(row=>projectSummary(row.payload));
    const materials=await getPool().query<{id:string}>(`SELECT DISTINCT m.id FROM materials m JOIN material_links l ON l.material_id=m.id WHERE m.dataset=${getActiveDatasetSql()} AND l.confirmed AND l.subject_type='company' AND l.subject_id=$1`,[id]);
    company.materialIds=[...new Set([...company.materialIds,...materials.rows.map(m=>m.id)])];
  company.projectIds=company.projects.map(p=>p.id);
  return company;
}
/** Retained document labels are derived from the same exact-version reading as the material page. */
async function staffMaterial(material: Material): Promise<Material> {
  const result = structuredClone(material);
  if(krishaHousingPageKind(material.url)==='catalogue')result.kind='official_notice';
  await Promise.all(result.versions.map(async version => {
    if (result.sourceId === 'egkn') {
      const projection = version.metadata?.publicProjection;
      const text = projection && typeof projection === 'object' && 'text' in projection
        && typeof projection.text === 'string' ? projection.text : version.text;
      version.title = publicMaterialTitle(result.sourceId, version.title, text);
    }
    if (result.sourceId === 'meta-ads' && version.metadata?.analysisInput) {
      const reading = await loadSourceReading(result.id, version, result.url);
      const publisher = nativeAdPublisherEvidence(result, version, reading ?? undefined);
      if (publisher) {
        const fragment: Evidence = { ...publisher, page: null, bbox: null, public: false };
        version.fragments.push(fragment);
        version.metadata = { ...version.metadata, internalSourceReading: { versionId: version.id, fragments: [fragment] } };
      }
    }
    const isPdf = version.contentType.split(';')[0].trim().toLowerCase() === 'application/pdf';
    const pointer = version.metadata?.pageReview;
    const projection = version.metadata?.pageReviewTitle;
    if (!isPdf && pointer && typeof pointer === 'object' && !Array.isArray(pointer)
      && projection && typeof projection === 'object' && !Array.isArray(projection)) {
      const review = pointer as Record<string, unknown>;
      const title = projection as Record<string, unknown>;
      if (review.rawHash === version.rawHash && ['reviewed', 'partial'].includes(String(review.status))
        && ['rawHash', 'captureHash', 'fingerprint', 'sha256'].every(key => typeof review[key] === 'string' && review[key] === title[key])
        && typeof title.title === 'string') {
        const label = removeMarkdown(title.title).trim();
        if (label) version.title = label;
      }
    }
    if (!isPdf || !version.metadata?.pageReview) return;
    try {
      const { capture, review } = await readArchivedMaterialReview(version.metadata.pageReview);
      if (capture.origin.rawHash !== version.rawHash || review.status === 'unavailable') return;
      const title = removeMarkdown(review.material.title ?? '').trim();
      if (title) version.title = title;
    } catch { /* An unreadable archive must not invent a document label. */ }
  }));
  result.title = result.versions.find(version => version.id === (result.selectedVersionId ?? result.currentVersionId))?.title ?? result.title;
  return result;
}

export async function getMaterial(id: string, options?: {versionId?:string; includeReading?:boolean; readingActor?:Actor}): Promise<Material | null> {
  if (options?.readingActor) authorize(options.readingActor);
  const material = await readMaterial(id);
  if (!material) return null;
  if (options?.versionId && !material.versions.some(v => v.id === options.versionId || v.sourceVersionId === options.versionId)) throw new DataError('Версия материала не найдена',404);
  if (options?.versionId) material.selectedVersionId = material.versions.find(v => v.id === options.versionId || v.sourceVersionId === options.versionId)!.id;
  const sources=await readReferenceRows('sources');
  const result = options?.readingActor ? await staffMaterial(material) : await publicMaterial(material,sources);
  if (!options?.includeReading) return result;
  const version = material.versions.find(v => v.id === (material.selectedVersionId ?? material.currentVersionId));
  const visible = result.versions.find(v => v.id === version?.id);
  const originMediaType = String(version?.metadata?.originContentType ?? '').split(';', 1)[0]!.trim().toLowerCase();
  const nativeMeta = material.sourceId === 'meta-ads' && version?.metadata?.transport === 'meta-ready-collector';
  const nativeGoogle = material.sourceId === 'google-ads' && version?.metadata?.transport === 'google-native-http';
  if (!version || !visible || version.metadata?.materialReadingApplicable === false
    || (!nativeMeta && !nativeGoogle && originMediaType !== INSTAGRAM_POST_TYPE && /^(?:application|text)\/(?:[^;]+\+)?json$/iu.test(originMediaType))) return result;
  const source = sources.find(source => source.id === material.sourceId);
  // Collection/model/publication switches do not revoke retained staff reading.
  const internalReading = !!options?.readingActor;
  const publicReadingAllowed = source?.enabled && result.rights === 'public'
    && (source.config.publicDisplay === true || source.config.publicFacts === true || source.config.publicQuotations === true);
  if (internalReading) {
    visible.text = version.text;
  }
  const metadata = version.metadata ?? {};
  const materialMetadata = material.metadata ?? {};
  if (metadata.materialCaptureStatus === 'unavailable') {
    if (!internalReading && !publicReadingAllowed) return result;
    visible.metadata = { ...visible.metadata, materialReading: { status: 'fetch_failed', summary: null, groups: [] } };
    return result;
  }
  const legacyReview = metadata.pageReview && typeof metadata.pageReview === 'object' && !Array.isArray(metadata.pageReview)
    ? metadata.pageReview as Record<string, unknown> : null;
  // Inline legacy reviews are not archive pointers; never reinterpret a broken archive as saved HTML.
  const inlineReview = !!legacyReview && !['storageKey', 'sha256', 'fingerprint', 'captureHash'].some(key => key in legacyReview)
    && ['reviewed', 'partial', 'unavailable'].includes(String(legacyReview.status))
    && legacyReview.rawHash === version.rawHash && typeof legacyReview.sourceUrl === 'string'
    && typeof legacyReview.summary === 'string' && Array.isArray(legacyReview.facts) && Array.isArray(legacyReview.provenance);
  if (!metadata.pageReview || inlineReview && material.sourceId === 'public-web-search') {
    const publication = metadata.publication && typeof metadata.publication === 'object' && !Array.isArray(metadata.publication)
      ? metadata.publication as Record<string, unknown> : null;
    const article = material.sourceId === 'google-news' && material.kind === 'news' && /^programmatic-news-\d+$/u.test(version.extractionVersion)
      && metadata.textOrigin === 'publisher_article';
    const official = material.sourceId === 'gov-publications' && (material.kind === 'news' || material.kind === 'official_notice')
      && /^deterministic-document-\d+\/gov-publications-\d+(?::|$)/u.test(version.extractionVersion)
      && publication?.representation === 'html-from-publication-body' && publication.bodyAvailable === true
      && publication.externallyAttributed === false;
    const savedWeb = inlineReview && material.sourceId === 'public-web-search' && metadata.textOrigin === 'fetched_document'
      && /^deterministic-document-\d+\/(?:source-dates-\d+\/)?social-profiles-\d+\/public-web-\d+(?::|$)/u.test(version.extractionVersion);
    if (!internalReading || !options?.readingActor || version.extractionStatus !== 'ready'
      || version.contentType.split(';')[0].trim().toLowerCase() !== 'text/html' || !(article || official || savedWeb)
      || isStructuredFactInput({ sourceId: material.sourceId, contentType: version.contentType,
        extractionVersion: version.extractionVersion, text: version.text, metadata })
      || !version.fragments.length || !version.fragments.every(fragment => fragment.materialId === material.id
        && fragment.sourceVersionId === version.sourceVersionId && fragment.extractionVersion === version.extractionVersion
        && (/^html:block:\d+$/u.test(fragment.locator) || savedWeb && /^html:id:[^\s<>]+$/u.test(fragment.locator))
        && version.text.includes(fragment.text))) return result;
    visible.metadata = { ...visible.metadata, internalSourceReading: { versionId: version.id,
      fragments: version.fragments.map(fragment => ({ id: fragment.id, materialId: fragment.materialId,
        sourceVersionId: fragment.sourceVersionId, extractionVersion: fragment.extractionVersion,
        page: fragment.page, bbox: fragment.bbox, locator: fragment.locator, public: fragment.public,
        text: internalReading ? fragment.text : redactSensitiveText(fragment.text, []) })) } };
    return result;
  }
  try {
    const { capture, review } = await readArchivedMaterialReview(metadata.pageReview);
    if (capture.origin.rawHash !== version.rawHash) throw new Error('MATERIAL_REVIEW_VERSION_MISMATCH');
    if (internalReading && nativeMeta && typeof metadata.id === 'string') {
      visible.metadata = { ...visible.metadata, nativeAdReading: {
        materialVersionId: version.id, sourceVersionId: version.sourceVersionId, captureHash: capture.captureHash,
        fields: nativeAdCreativeFields(capture, metadata.id),
      } };
    }
    const nativeGoogleCapture = nativeGoogle && capture.parserVersion.endsWith('/google-native-material-1');
    if (capture.origin.textOrigin === 'api' || !nativeMeta && !nativeGoogleCapture && isStructuredFactInput({ sourceId: material.sourceId,
      contentType: capture.origin.contentType, extractionVersion: version.extractionVersion, text: capture.text })) return result;
    if (material.kind !== 'law' && material.kind !== 'observation' && krishaHousingPageKind(material.url) !== 'catalogue'
      && !(material.url !== null && isNativeHousingCatalogueCard(material.url, metadata.nativeCatalogue))) {
      const promotion = socialPromotionProofSchema.safeParse(metadata.socialPromotionProof);
      const promotionLink = promotion.success ? material.links.find(link=>link.confirmed&&link.subject.type==='project'
        &&link.subject.id===promotion.data.scope.projectId):undefined;
      const targetProjectId = metadata.target && typeof metadata.target === 'object' && !Array.isArray(metadata.target)
        ? (metadata.target as Record<string, unknown>).projectId : undefined;
      const socialProjectLink = typeof targetProjectId === 'string' ? material.links.find(link=>link.confirmed
        &&link.subject.type==='project'&&link.subject.id===targetProjectId&&link.partIds?.length===0) : undefined;
      let profilePromotion: SocialProfilePromotionContext | undefined;
      const profileUrl = metadata.discoveredOn;
      const inventory = metadata.profileInventory;
      const pageReviewPointer = metadata.pageReview && typeof metadata.pageReview === 'object' && !Array.isArray(metadata.pageReview)
        ? metadata.pageReview as Record<string, unknown> : undefined;
      const identityChecks = materialMetadata.identityChecks && typeof materialMetadata.identityChecks === 'object' && !Array.isArray(materialMetadata.identityChecks)
        ? materialMetadata.identityChecks as Record<string, unknown> : undefined;
      const postIdentity = typeof targetProjectId === 'string' ? identityChecks?.[`project:${targetProjectId}`] : undefined;
      const postIdentityEvidence = postIdentity && typeof postIdentity === 'object' && !Array.isArray(postIdentity)
        ? (postIdentity as Record<string, unknown>).evidence : undefined;
      const postIdentitySubject = postIdentity && typeof postIdentity === 'object' && !Array.isArray(postIdentity)
        ? (postIdentity as Record<string, unknown>).subject : undefined;
      const postEvidenceBound = Array.isArray(postIdentityEvidence) && postIdentityEvidence.length > 0
        && postIdentityEvidence.every((evidence: unknown) => evidence && typeof evidence === 'object' && !Array.isArray(evidence)
          && (evidence as Record<string, unknown>).sourceUrl === capture.origin.sourceUrl
          && typeof (evidence as Record<string, unknown>).quote === 'string'
          && capture.text.includes((evidence as Record<string, string>).quote));
      const postIdentityBound = postIdentity && typeof postIdentity === 'object' && !Array.isArray(postIdentity)
        && (postIdentity as Record<string, unknown>).status === 'matched'
        && postIdentitySubject && typeof postIdentitySubject === 'object' && !Array.isArray(postIdentitySubject)
        && (postIdentitySubject as Record<string, unknown>).type === 'project'
        && (postIdentitySubject as Record<string, unknown>).id === targetProjectId
        && materialMetadata.identityCaptureHash === capture.captureHash
        && materialMetadata.identityContentHash === version.significantHash
        && pageReviewPointer?.fingerprint === materialMetadata.identityReviewFingerprint && postEvidenceBound;
      if (capture.origin.contentType === INSTAGRAM_POST_TYPE && metadata.linkRelation === 'instagram_post'
        && socialProjectLink && postIdentityBound && typeof profileUrl === 'string'
        && pageReviewPointer?.fingerprint && inventory && typeof inventory === 'object' && !Array.isArray(inventory)
        && (inventory as Record<string, unknown>).sourceUrl === profileUrl) {
        const profiles = await getPool().query<{
          material_id: string; material_version_id: string; source_version_id: string; raw_hash: string; significant_hash: string;
          page_review: unknown; identity_checks: unknown; identity_capture_hash: string | null;
          identity_review_fingerprint: string | null; identity_content_hash: string | null;
          link_id: string; subject_id: string; basis: string; part_ids: string[];
        }>(`SELECT m.id AS material_id,mv.id AS material_version_id,mv.source_version_id,sv.raw_hash,
            mv.payload->>'significantHash' AS significant_hash,mv.payload#>'{metadata,pageReview}' AS page_review,
            m.payload#>'{metadata,identityChecks}' AS identity_checks,
            m.payload#>>'{metadata,identityCaptureHash}' AS identity_capture_hash,
            m.payload#>>'{metadata,identityReviewFingerprint}' AS identity_review_fingerprint,
            m.payload#>>'{metadata,identityContentHash}' AS identity_content_hash,
            l.id AS link_id,l.subject_id,l.basis,l.part_ids
          FROM materials m JOIN material_versions mv ON mv.id=m.current_version_id AND mv.material_id=m.id
          JOIN source_versions sv ON sv.id=mv.source_version_id AND sv.source_id=m.source_id
          JOIN material_links l ON l.material_id=m.id AND l.subject_type='project' AND l.subject_id=$3 AND l.confirmed
          WHERE m.dataset=${getActiveDatasetSql()} AND m.source_id=$1 AND m.url=$2
          ORDER BY m.id LIMIT 2`, [material.sourceId, profileUrl, socialProjectLink.subject.id]);
        if (profiles.rows.length === 1) {
          const account = profiles.rows[0]!;
          try {
            const retained = await readArchivedMaterialReview(account.page_review);
            const profileChecks = account.identity_checks && typeof account.identity_checks === 'object'
              && !Array.isArray(account.identity_checks) ? account.identity_checks as Record<string, unknown> : undefined;
            const profileIdentity = profileChecks?.[`project:${socialProjectLink.subject.id}`];
            const profileIdentityRecord = profileIdentity && typeof profileIdentity === 'object' && !Array.isArray(profileIdentity)
              ? profileIdentity as Record<string, unknown> : undefined;
            const profileIdentitySubject = profileIdentityRecord?.subject;
            const profileIdentityEvidence = profileIdentityRecord?.evidence;
            const identityEvidence = Array.isArray(profileIdentityEvidence) ? profileIdentityEvidence.filter((evidence: unknown) =>
              evidence && typeof evidence === 'object' && !Array.isArray(evidence)
              && (evidence as Record<string, unknown>).sourceUrl === profileUrl
              && typeof (evidence as Record<string, unknown>).quote === 'string'
              && (evidence as Record<string, string>).quote.length > 0
              && retained.capture.text.includes((evidence as Record<string, string>).quote)) as { sourceUrl: string; quote: string }[] : [];
            const profileIdentityBound = profileIdentityRecord?.status === 'matched'
              && profileIdentitySubject && typeof profileIdentitySubject === 'object' && !Array.isArray(profileIdentitySubject)
              && (profileIdentitySubject as Record<string, unknown>).type === 'project'
              && (profileIdentitySubject as Record<string, unknown>).id === socialProjectLink.subject.id
              && identityEvidence.length > 0 && identityEvidence.length === (Array.isArray(profileIdentityEvidence) ? profileIdentityEvidence.length : 0)
              && account.identity_capture_hash === retained.capture.captureHash
              && account.identity_review_fingerprint === retained.pointer.fingerprint
              && account.identity_content_hash === account.significant_hash;
            const capturedLinks = retained.capture.links.filter(link => link.fetchAllowed && link.resolvedUrl
              && instagramPostLinkMatches(capture.origin.sourceUrl, link.resolvedUrl, profileUrl));
            const capturedLink = capturedLinks.length === 1 ? capturedLinks[0] : undefined;
            if (profileIdentityBound && retained.pointer.rawHash === account.raw_hash
              && retained.capture.origin.rawHash === account.raw_hash && retained.capture.origin.sourceUrl === profileUrl
              && retained.pointer.captureHash === retained.capture.captureHash && capturedLink) {
              profilePromotion = { capture, scope: { projectId: socialProjectLink.subject.id, partIds: [] }, profile: {
                materialId: account.material_id, materialVersionId: account.material_version_id,
                sourceVersionId: account.source_version_id, rawHash: account.raw_hash, url: profileUrl,
                capture: retained.capture, review: retained.review, reviewFingerprint: retained.pointer.fingerprint,
                identityProof: { captureHash: account.identity_capture_hash!, reviewFingerprint: account.identity_review_fingerprint!,
                  subjectId: socialProjectLink.subject.id, evidence: identityEvidence },
                confirmedProjectLink: { id: account.link_id, subjectId: account.subject_id,
                  confirmed: true, basis: account.basis, partIds: account.part_ids },
                postLink: { sourceUrl: profileUrl, locator: capturedLink.locator,
                  quote: capturedLink.text, url: capture.origin.sourceUrl },
              } };
            }
          } catch { /* A missing/stale profile capture cannot attribute the post to its publisher. */ }
        }
      }
      const promotionContext = promotionLink
        ? { capture, scope: { projectId: promotionLink.subject.id, partIds: promotionLink.partIds ?? [] }, proof: metadata.socialPromotionProof }
        : undefined;
      const linkedKind = promotionContext ? reviewedMaterialKind(review, material.kind === 'telegram' ? 'telegram_post' : material.kind,
        promotionContext) : undefined;
      const fallbackKind = material.kind === 'telegram' ? 'telegram_post' : material.kind;
      const reviewedKind = linkedKind === 'advertisement' ? linkedKind
        : reviewedMaterialKind(review, fallbackKind, profilePromotion ?? promotionContext);
      result.kind = reviewedKind === 'telegram_post' ? 'telegram' : reviewedKind === 'project' || reviewedKind === 'geometry' ? material.kind : reviewedKind;
    }
    if (!internalReading && !publicReadingAllowed) return result;

    // Only the authorized reading projection may admit processed private capture blocks.
    // Original files, private metadata and report evidence retain their publication projection.
    const processed = new Set(review.coverage.blocks.filter(block => block.status === 'processed').map(block => block.index));
    const blocks = new Map(capture.blocks.map(block => [block.index, block]));
    // Only a source-evidenced corporate BIN, explicitly identified as such, may bypass personal-ID masking.
    const companyBins = review.entities.filter(entity => entity.kind === 'company' || entity.kind === 'legal_entity')
      .flatMap(entity => entity.identifiers.filter(identifier => /^(?:бин|bin|бсн)$/iu.test(identifier.kind.trim())
        && /^\d{4}[4-6]\d{7}$/u.test(identifier.value)
        && identifier.evidence.length > 0 && identifier.evidence.every(proof => materialEvidence(capture, proof)
          && (proof.kind !== 'block' || processed.has(proof.index)))
        && /(?:БИН|BIN|БСН)/iu.test(identifier.evidence.map(proof => proof.quote).join(' '))
        && identifier.evidence.some(proof => proof.quote.includes(identifier.value))).map(identifier => identifier.value));
    // Staff reading is of the received document, not a public quotation.
    // Public/report projections keep PII masking and source publication limits.
    const publicText = (text: string) => internalReading ? removeMarkdown(text)
      : redactSensitiveText(removeMarkdown(text),companyBins).replace(/https?:\/\/[^\s<>]+/giu,'[ссылка]');
    const shown = new Set<number>();
    const shownStatements = new Set<number>();
    const groups: { label: string; text: string }[] = [];
    if (review.status !== 'unavailable') for (const group of review.contentGroups) {
      if (/(?:navigation|footer|menu|interface|cookie|login|related|recommend|comment|навигац|интерфейс|подвал|меню|рекоменд|комментар)/iu.test(group.role)) continue;
      const selected = group.blockIndices.flatMap(index => {
        const block = blocks.get(index);
        if (!block || !nativeMeta && block.kind === 'structured_field' || !processed.has(index) || shown.has(index)) return [];
        const text = capture.text.slice(block.start, block.end);
        if (!internalReading && !visible.text.includes(text) && !visible.fragments.some(fragment => fragment.text.includes(text))) return [];
        shown.add(index);
        return [block];
      });
      const indices = new Set(selected.map(block => block.index));
      const semanticStatements = review.statements.filter(statement =>
        !shownStatements.has(statement.index) && statement.evidence.some(proof => proof.kind === 'block' && indices.has(proof.index)));
      for (const statement of semanticStatements) shownStatements.add(statement.index);
      const text = semanticStatements.map(statement => statement.text).join('\n\n');
      if (text) groups.push({ label: publicText(group.label), text: publicText(text) });
    }
    visible.metadata = { ...visible.metadata, materialReading: {
      status: metadata.materialReadingPending === true ? 'pending' : review.status === 'unavailable' ? 'unavailable'
        : review.status === 'partial' || capture.origin.textOrigin === 'index_only' || capture.completeness.text !== 'complete' || capture.completeness.missingPages.length ? 'partial' : 'reviewed',
      textOrigin: capture.origin.textOrigin,
      visualPages: review.visual?.pages.map(page => page.page) ?? [],
      visualPageCount: review.visual?.pageCount ?? null,
      reason: review.reason ? publicText(review.reason) : null,
      coverage: { totalBlocks: capture.blocks.length,processedBlocks: processed.size,
        processedPages: [...new Set(capture.blocks.filter(block => processed.has(block.index)).flatMap(block => block.page === null ? [] : [block.page]))].sort((a,b) => a-b),
        missingTextPages: capture.completeness.missingPages },
      title: review.status === 'unavailable' || !review.material.title ? null : publicText(review.material.title).trim() || null,
      summary: review.status === 'unavailable' ? null : publicText(review.material.summary), groups,
      statements: review.status !== 'unavailable' && (internalReading || source?.config.publicFacts === true)
        ? review.statements.filter(statement => !shownStatements.has(statement.index)).map(statement => publicText(statement.text)) : [],
    } };
  } catch {
    if (internalReading || publicReadingAllowed)
      visible.metadata = { ...visible.metadata, materialReading: { status: 'unavailable', summary: null, groups: [] } };
  }
  return result;
}
export async function getMaterials(ids: string[], options?: {readingActor?:Actor}): Promise<Material[]> {
  if (options?.readingActor) authorize(options.readingActor);
  const uniqueIds=[...new Set(ids)];
  if (!uniqueIds.length) return [];
  const materials=await readMaterials(uniqueIds);
  const byId=new Map(materials.map(material=>[material.id,material]));
  const ordered=uniqueIds.map(id=>byId.get(id)).filter((material): material is Material=>material!==undefined);
  const sources=await readReferenceRows('sources');
  return Promise.all(ordered.map(material=>options?.readingActor ? staffMaterial(material) : publicMaterial(material,sources)));
}
export async function getReport(id: string) { const report=await readReport(id);if(report?.body.projectSnapshot)redactGeometryOriginals(report.body.projectSnapshot);return report; }
export async function getMaterialsForReport(reportId: string,actor?: Actor): Promise<Material[]> {
  if (actor) authorize(actor);
  const sources=await readReferenceRows('sources');
  const report=await readReport(reportId,actor?null:sources);if(!report)return [];
  const versions=[...new Set([...report.inputVersionIds,...report.body.source_versions])];
  const evidence=report.body.findings.flatMap(f=>f.evidenceIds);
  const result=await getPool().query<{payload:Material;analysis_body:ReportProjectionSource|null}>(`SELECT DISTINCT m.payload,r.analysis_body FROM materials m JOIN material_versions v ON v.material_id=m.id LEFT JOIN evidence_fragments e ON e.material_version_id=v.id LEFT JOIN report_versions r ON r.id=m.payload#>>'{report,report,id}' AND r.dataset=m.dataset WHERE m.dataset=${getActiveDatasetSql()} AND (v.source_version_id=ANY($1::text[]) OR e.id=ANY($2::text[]))`,[versions,evidence]);
  return Promise.all(result.rows.map(row=>{if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,actor?undefined:sources);return actor ? staffMaterial(row.payload) : publicMaterial(row.payload,sources);}));
}
/** Server-only admission descriptor. Never serialize its storage key into a public DTO. */
export async function getPublicMaterialFileMetadata(id: string, versionId?: string,actor?: Actor): Promise<{
  materialId: string; materialVersionId: string; sourceVersionId: string; sourceId: string | null;
  storageKey: string; sha256: string; contentType: string; filename: string;
} | null> {
  if (actor) authorize(actor);
  const material = await readMaterial(id);
  if (!material || !actor && material.rights !== 'public') return null;
  const version = material.versions.find(v => v.id === (versionId || material.currentVersionId) || v.sourceVersionId === versionId);
  if (!version || !actor && (hasNativeAdvertisementQuotationPurpose(version) || hasNativeAdImageQuotationPurpose(version))) return null;
  const storageKey = actor ? version.storageKey : version.publicStorageKey;
  const hash = storageKey?.match(actor ? /^private\/([a-f0-9]{2})\/([a-f0-9]{64})$/u : /^public\/([a-f0-9]{2})\/([a-f0-9]{64})$/u)?.[2];
  if (!storageKey || !hash || storageKey.split('/')[1] !== hash.slice(0, 2)) return null;
  if (actor ? hash !== version.rawHash : version.metadata?.publicTextOnly === true || hash !== version.rawHash) {
    const projection = version.metadata?.publicProjection;
    const initialArticleProjection = !actor && material.kind === 'news' && version.metadata?.publicTextOnly === true
      && version.metadata.textOrigin === 'publisher_article' && version.metadata.articleTextAvailable === true
      && projection && typeof projection === 'object' && !Array.isArray(projection)
      && 'kind' in projection && projection.kind === 'quotation'
      && 'text' in projection && projection.text === version.text
      && 'basis' in projection && typeof projection.basis === 'string' && !!projection.basis.trim()
      && version.metadata.publicationBasis === projection.basis
      && version.fragments.some(fragment => fragment.materialId === material.id && fragment.sourceVersionId === version.sourceVersionId
        && fragment.extractionVersion === version.extractionVersion && fragment.public && fragment.text === version.text);
    const binding = version.metadata?.publicQuotation;
    const original = binding && typeof binding === 'object' && 'materialVersionId' in binding
      ? material.versions.find(candidate => candidate.id === binding.materialVersionId) : undefined;
    const reading = original?.metadata?.analysisInput;
    const derivedArticleQuotation = !actor && material.kind === 'news' && version.metadata?.publicTextOnly === true && !!binding && typeof binding === 'object'
      && !!version.text.trim()
      && version.fragments.filter(fragment => fragment.materialId === material.id && fragment.sourceVersionId === version.sourceVersionId
        && fragment.extractionVersion === version.extractionVersion && fragment.public).map(fragment => fragment.text).join('\n\n') === version.text
      && 'materialVersionId' in binding && !!original && binding.materialVersionId === original.id
      && 'sourceVersionId' in binding && binding.sourceVersionId === version.sourceVersionId && binding.sourceVersionId === original.sourceVersionId
      && 'contentHash' in binding && typeof binding.contentHash === 'string' && /^[a-f0-9]{64}$/u.test(binding.contentHash)
      && 'extractionVersion' in binding && typeof binding.extractionVersion === 'string'
      && !!reading && typeof reading === 'object' && !Array.isArray(reading)
      && 'storageKey' in reading && typeof reading.storageKey === 'string'
      && 'contentHash' in reading && reading.contentHash === binding.contentHash
      && 'sourceVersionId' in reading && reading.sourceVersionId === original.sourceVersionId
      && 'rawHash' in reading && reading.rawHash === original.rawHash && original.rawHash === version.rawHash
      && 'significantHash' in reading && reading.significantHash === original.significantHash && original.significantHash === version.significantHash
      && 'extractionVersion' in reading && reading.extractionVersion === binding.extractionVersion
      && reading.storageKey === `private/${binding.contentHash.slice(0, 2)}/${binding.contentHash}`
      && original.extractionVersion.startsWith(`${binding.extractionVersion}:`)
      && original.extractionVersion.endsWith(`:private-reading-1:${binding.contentHash}`);
    if ((!initialArticleProjection && !derivedArticleQuotation) || createHash('sha256').update(version.text).digest('hex') !== hash) return null;
  }
  if (!actor && (await publicDocumentRestrictions(material)).has(version.id)) return null;
  const capturedName = version.metadata?.filename;
  const filename = typeof capturedName === 'string' && capturedName.trim() && !/[\\/\u0000-\u001f\u007f]/u.test(capturedName)
    ? capturedName : `${material.id}-${version.version}${version.contentType.includes('pdf') ? '.pdf' : '.txt'}`;
  return { materialId: material.id,materialVersionId: version.id,sourceVersionId: version.sourceVersionId,sourceId: material.sourceId,
    storageKey,sha256: hash,contentType: version.contentType,filename };
}
export async function getPublicMaterialFile(id: string, versionId?: string,actor?: Actor): Promise<{bytes:Uint8Array;contentType:string;filename:string}|null> {
  const file = await getPublicMaterialFileMetadata(id,versionId,actor);
  if (!file) return null;
  const bytes = await storage.get(file.storageKey);
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new DataError('Сохранённый оригинал не соответствует выбранной версии',409);
  return { bytes,contentType: file.contentType,filename: file.filename };
}
export async function compareProjects(ids: string[]): Promise<Comparison> {
  const unique=[...new Set(ids)];if(unique.length<2||unique.length>4)throw new DataError('Выберите от двух до четырех разных ЖК');
  const current=await Promise.all(unique.map(readProject));
  if(current.some(p=>!p||p.archivedAt||p.identityStatus!=='confirmed'||p.redirectedTo))throw new DataError('Один из проектов не опубликован или не найден',404);
  return {projects:current.map(project=>publicProject(project!)),generatedAt:new Date().toISOString(),mode:getActiveDataset()};
}
export async function getRegions() { return readReferenceRows('regions'); }
export async function getSources() { return readReferenceRows('sources'); }
export async function getJobs() { return (await readReferenceRows('jobs')).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,500).map(publicJob); }
export async function getSignals(projectId?: string): Promise<Signal[]> {
  if (!projectId) return readReferenceRows('signals');
  const dataset=getActiveDataset();const showDemo=dataset!=='demo'||await getDemoVisibility();
  const result = await getPool().query<{ payload: Signal }>(
    `SELECT t.payload FROM signals t JOIN projects p ON p.id=t.project_id WHERE p.dataset=${getActiveDatasetSql()} AND t.project_id=$1 AND ($2::boolean OR (COALESCE(p.payload->>'synthetic','false') <> 'true' AND COALESCE(t.payload->>'synthetic','false') <> 'true'))`, [projectId,showDemo]);
  return result.rows.map(row => row.payload);
}
export async function getSignal(id: string, options?: {versionId?:string}): Promise<Signal|null> {
  const signal = (await getSignals()).find(s => s.id === id);
  if (!signal) return null;
  if (options?.versionId && !signal.versions.some(v => v.id === options.versionId)) throw new DataError('Версия сигнала не найдена',404);
  return signal;
}
export async function getAuditEntries() { return (await readReferenceRows('audit')).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,500); }
export async function getIdentityQueue() { return readReferenceRows('identityQueue'); }
export async function getLegalChunk(id: string) {
  const result=await getPool().query<{payload:LegalChunk}>('SELECT payload FROM legal_chunks WHERE id=$1 OR law_version_id=$1 ORDER BY (id=$1) DESC,id LIMIT 1',[id]);
  return result.rows[0]?.payload||null;
}
export async function getAdminOverview(): Promise<AdminOverview> {
  const [regions,sources,jobs,signals,identityQueue,audit]=await Promise.all([getRegions(),getSources(),getJobs(),getSignals(),getIdentityQueue(),getAuditEntries()]);
  return {regions,sources,jobs,signals,identityQueue,audit,mode:getActiveDataset()};
}

export async function getJob(id:string) { const job=await readJob(id);return job?publicJob(job):null; }
export async function getAdminProjects(actor:Actor,filters:CatalogFilters={}):Promise<CatalogResult>{
  authorize(actor);
  return readCatalog(filters,true);
}
export interface StaffMaterialSearchResult {
  id: string;
  title: string;
  sourceName: string;
  date: string | null;
  dateKind: 'published' | 'received' | null;
}

export async function searchStaffMaterials(actor: Actor, query: string): Promise<StaffMaterialSearchResult[]> {
  authorize(actor);
  const term = query.trim().slice(0, 120);
  if (term.length < 2) return [];
  const visibleDemo = getActiveDataset() !== 'demo' || await getDemoVisibility();
  const rows = await getPool().query<{
    id: string;
    title: string;
    sourceName: string;
    date: string | null;
    dateKind: 'published' | 'received' | null;
  }>(`SELECT m.id,
       COALESCE(current_version.payload->>'title', m.payload->>'title', '') AS title,
       COALESCE(source.payload->>'name', m.payload->>'sourceName', '') AS "sourceName",
       COALESCE(current_version.payload#>>'{publishedAt,value}', current_version.payload->>'fetchedAt') AS date,
       CASE WHEN current_version.payload#>>'{publishedAt,value}' IS NOT NULL THEN 'published'
            WHEN current_version.payload->>'fetchedAt' IS NOT NULL THEN 'received'
            ELSE NULL END AS "dateKind"
    FROM materials m
    LEFT JOIN sources source ON source.dataset=m.dataset AND source.id=m.payload->>'sourceId'
    LEFT JOIN LATERAL (
      SELECT versions.value AS payload FROM jsonb_array_elements(COALESCE(m.payload->'versions','[]'::jsonb)) AS versions(value)
      WHERE versions.value->>'id'=m.payload->>'currentVersionId' LIMIT 1
    ) current_version ON true
    WHERE m.dataset=$1 AND ($2::boolean OR COALESCE(m.payload->>'synthetic','false') <> 'true')
      AND (m.id=$3 OR position(lower($3) in lower(COALESCE(current_version.payload->>'title', m.payload->>'title', ''))) > 0
        OR position(lower($3) in lower(COALESCE(source.payload->>'name', m.payload->>'sourceName', ''))) > 0)
    ORDER BY (m.id=$3) DESC, lower(COALESCE(current_version.payload->>'title', m.payload->>'title', ''))
    LIMIT 20`, [getActiveDataset(), visibleDemo, term]);
  return rows.rows;
}


export async function resolveIdentityCandidate(actor:Actor,input:{id:string;action:'confirm'|'dismiss';reason:string}){
  authorize(actor,true);
  const affectedProjectIds=new Set<string>();
  const result=await mutateState(state=>{
    const candidate=state.identityQueue.find(c=>c.id===input.id);if(!candidate)throw new DataError('Находка не найдена',404);
    if(!['confirm','dismiss'].includes(input.action))throw new DataError('Неизвестное решение');
    const before=structuredClone(candidate);candidate.status='resolved';
    if(input.action==='confirm'&&candidate.projectId){
      const project=state.projects.find(p=>p.id===candidate.projectId);if(!project||!project.name||!project.address||project.address==='Адрес не установлен')throw new DataError('Для публикации нужны установленные название и адрес');
      project.identityStatus='confirmed';
      affectedProjectIds.add(project.id);
      for(const material of state.materials)for(const link of material.links)if(link.subject.type==='project'&&link.subject.id===project.id&&(!candidate.materialId||material.id===candidate.materialId)){link.confirmed=true;link.basis=`${link.basis}. Проверил сотрудник: ${input.reason}`;recordOfferFactsInState(state,material);const version=material.versions.find(v=>v.id===material.currentVersionId);if(version)enqueueAnalysisInState(state,{type:'material',id:material.id},[version.sourceVersionId],{immediate:true});}
    }
    audit(state,actor,'resolve_identity',{type:'identity',id:candidate.id},input.reason,before,{...candidate,action:input.action});return candidate;
  },{scope:{identityIds:[input.id],projectIds:[]}});
  for(const projectId of affectedProjectIds)await refreshProjectRisk(projectId);
  return result;
}

export async function createProject(actor: Actor, input: CreateProjectInput): Promise<Project> {
  authorize(actor);
  const name = input.name.trim();
  const address = input.address.trim();
  if (!name || name.length > 300 || !address || address.length > 1000) throw new DataError('Укажите название и адрес допустимой длины');
  if (input.stage && !(input.stage in STAGE_LABELS)) throw new DataError('Неизвестная стадия проекта');
  const sourceUrls = [...new Set((input.sourceUrls || []).map(validatePublicUrl))];
  const result=await mutateState(state => {
    const region = state.regions.find(r => r.id === input.regionId);
    const city = state.regions.find(r => r.id === input.cityId);
    if (!region || !city || city.kind !== 'city') throw new DataError('Выберите существующие регион и город');
    if (city.parentId !== region.id && city.id !== region.id) throw new DataError('Город не относится к выбранному региону');
    const company = input.companyId ? state.companies.find(c => c.id === input.companyId) : null;
    if (input.companyId && !company) throw new DataError('Компания не найдена');
    const now = new Date().toISOString();
    const id = randomUUID();
    const report: ReportState = { status:'missing',lastError:null,report:null,history:[] };
    const project: Project = { id,name,formerNames:[],address,regionId:region.id,cityId:city.id,city:city.name,stage:input.stage || 'unknown',companyId:company?.id || null,companyName:company?.name || 'Компания не установлена',score:null,zone:null,unknownCount:6,highlights:['Новая карточка: сведения требуют обогащения'],reportAt:null,updateStatus:'missing',point:null,basisKinds:['unknown'],dataAvailability:'missing',synthetic:false,dataset:state.dataset,description:input.description || '',parts:[],participants:[],geometries:[],deadlines:[],bases:[],materialIds:[],timeline:[],report,risk:null,sourceUrls,identityStatus:'confirmed',redirectedTo:null,createdAt:now,updatedAt:now };
    state.projects.push(project);
    for (const url of sourceUrls) createJobInState(state,{kind:'fetch',key:`project-source-${id}-${createHash('sha256').update(url).digest('hex')}`,sourceId:'document-import',regionId:city.id,subject:{type:'project',id},payload:{record:{externalId:url,url},projectId:id}});
    const candidates = state.projects.filter(p => p.id !== id && p.name.toLocaleLowerCase('ru') === name.toLocaleLowerCase('ru'));
    for (const candidate of candidates) state.identityQueue.push({id:randomUUID(),kind:'duplicate',projectId:id,candidateProjectId:candidate.id,materialId:null,reason:'Совпало имя; тождество не установлено',status:'pending',createdAt:now});
    audit(state,actor,'create_project',{type:'project',id},input.reason || 'Добавление проекта сотрудником',null,project);
    return project;
  },{scope:{companyIds:input.companyId?[input.companyId]:[],projectName:name}});
  await refreshProjectRisk(result.id);
  return (await readProject(result.id))!;
}

export async function addMaterial(actor: Actor, input: AddMaterialInput): Promise<Material> {
  authorize(actor);
  validateReason(input.reason);
  if (!input.title.trim() || input.title.length > 500) throw new DataError('Укажите название материала, не более 500 символов');
  const url = input.url ? validatePublicUrl(input.url) : null;
  if (!input.bytes?.length && !input.text?.trim() && !url) throw new DataError('Добавьте текст, файл или ссылку');
  if (input.bytes && input.bytes.byteLength > 15*1024*1024) throw new DataError('Файл превышает 15 МБ');
  if (input.text && input.text.length > 2_000_000) throw new DataError('Текст превышает допустимый размер');
  const bytes = input.bytes?.length ? input.bytes : input.text?.trim() ? Buffer.from(input.text,'utf8') : null;
  const contentType = input.bytes?.length ? input.contentType || 'application/octet-stream' : 'text/plain; charset=utf-8';
  const image = /^image\/(png|jpeg|tiff)$/.test(contentType);
  const extraction = bytes && !image ? await extractDocument({bytes,mediaType:contentType,filename:input.filename,sourceUrl:url || undefined,limits:{maxBytes:15*1024*1024,maxPages:250,maxTextCharacters:2_000_000}}) : null;
  if (extraction?.status === 'unsupported') throw new DataError('Этот формат не поддерживается. Импортируйте PDF, HTML, текст или скан. Геометрию добавляйте отдельной операцией.');
  const original = bytes ? await storage.put(bytes,'private') : null;
  const publicCopy = bytes && input.rights === 'public' ? await storage.put(bytes,'public') : null;
  const affectedProjectIds=new Set<string>();
  const result=await mutateState(state => {
    const now = new Date().toISOString();
    const prior = input.materialId ? state.materials.find(m=>m.id===input.materialId) : undefined;
    if(input.materialId&&!prior)throw new DataError('Материал для новой версии не найден',404);
    for(const project of state.projects)affectedProjectIds.add(project.id);
    for(const link of prior?.links??[])if(link.subject.type==='project')affectedProjectIds.add(link.subject.id);
    if(input.subject?.type==='project')affectedProjectIds.add(input.subject.id);
    const sourceId = prior?.sourceId || input.sourceId || 'document-import';
    const source = state.sources.find(s => s.id === sourceId);
    if (!source) throw new DataError('Источник не найден');
    if (input.subject) subjectEntity(state,input.subject);
    if(input.subject?.type==='project')for(const partId of input.partIds||[])if(!(subjectEntity(state,input.subject) as Project).parts.some(part=>part.id===partId))throw new DataError('Блок не принадлежит проекту');
    if(input.legalEntityId&&!state.companies.some(c=>c.legalEntities.some(e=>e.id===input.legalEntityId)))throw new DataError('Юридическое лицо не найдено');
    const hash = original?.hash || createHash('sha256').update(url || '').digest('hex');
    const metadata=structuredClone(input.metadata||prior?.versions.at(-1)?.metadata||{});
    if(hasSensitiveKeys(metadata))throw new DataError('Не добавляйте секреты, ИИН и личные контакты в публичный контекст документа');
    const extractionVersion=`${extraction?.parserVersion||'pending-ocr-1'}-context-${createHash('sha256').update(JSON.stringify(metadata)).digest('hex').slice(0,16)}`;
    const manualContext=input.manualContext?.trim()||undefined;
    const duplicate = prior?.versions.find(v=>v.rawHash===hash&&v.extractionVersion===extractionVersion&&(v.manualContext||undefined)===manualContext);
    if(duplicate)return publicMaterial(prior!,state.sources);
    const sameInput = !input.materialId && state.materials.find(m=>m.sourceId===sourceId&&m.title===input.title.trim()&&m.versions.some(v=>v.rawHash===hash&&(v.manualContext||undefined)===manualContext));
    if(sameInput)return publicMaterial(sameInput,state.sources);
    const id=prior?.id||randomUUID();
    const oldRecord=prior?state.records.find(r=>r.materialId===prior.id):undefined;
    const recordId=oldRecord?.id||`record-${id}`;
    const externalId=oldRecord?.externalId||(bytes?`import:${id}`:url||id);
    const significantHash=extraction?.status==='ready'?createHash('sha256').update(extraction.text.replace(/\s+/g,' ').trim()).digest('hex'):hash;
    const sameSource=state.sourceVersions.find(v=>v.sourceRecordId===recordId&&v.significantHash===significantHash);
    const sourceVersionId=sameSource?.id||`source-${id}-${createHash('sha256').update(significantHash).digest('hex').slice(0,24)}`;
    if(sameSource&&prior?.versions.some(v=>v.sourceVersionId===sameSource.id&&v.extractionVersion===extractionVersion&&(v.manualContext||undefined)===manualContext))return publicMaterial(prior,state.sources);
    const versionNumber=(prior?.versions.length||0)+1;
    const versionId=`material-${id}-${versionNumber}`;
    const links=prior?.links||[];
    if(input.subject&&!links.some(l=>l.subject.id===input.subject!.id&&l.subject.type===input.subject!.type))links.push({id:randomUUID(),subject:input.subject,partIds:input.partIds||[],legalEntityId:input.legalEntityId||null,basis:input.basis||'Явная привязка сотрудником',confirmed:true,validFrom:null,validTo:null});
    const material:Material=prior||{id,title:input.title.trim(),kind:input.kind,sourceId,sourceName:source.name,url,author:input.author||null,language:input.language||(extraction?.language==='kk'?'kk':extraction?.language==='ru'?'ru':'unknown'),rights:input.rights||'restricted',versions:[],currentVersionId:'',links,report:{status:'missing',lastError:null,report:null,history:[]},timeline:[],synthetic:false,dataset:state.dataset,originalPublicationId:null,repostIds:[],metadata:{filename:input.filename||null,extractionWarnings:extraction?.warnings||[]}};
    if(!prior)state.materials.push(material);
    if(input.rights&&prior&&input.rights!==prior.rights)throw new DataError('Для изменения прав показа создайте отдельную разрешенную обезличенную копию; старые права не меняются задним числом.');
    material.title=input.title.trim();
    material.metadata={...material.metadata,...metadata};
    if(!oldRecord)state.records.push({id:recordId,sourceId,externalId,url:url||`import:${id}`,projectId:input.subject?.type==='project'?input.subject.id:null,materialId:id,firstSeenAt:now,lastSeenAt:now,lastSuccessfulCheckAt:bytes?now:null,metadata:{manual:true}});
    if(!oldRecord)source.recordsCount++;
    else {oldRecord.lastSeenAt=now;if(bytes)oldRecord.lastSuccessfulCheckAt=now;}
    if(bytes&&original){
      if(!sameSource)state.sourceVersions.push({id:sourceVersionId,sourceRecordId:recordId,sourceId,externalId,url:url||oldRecord?.url||`import:${id}`,rawHash:hash,significantHash,normalizedHash:significantHash,storageKey:original.key,publicStorageKey:publicCopy?.key||null,contentType,byteLength:bytes.byteLength,fetchedAt:now,sourceCreatedAt:input.sourceCreatedAt||UNKNOWN_DATE,publishedAt:input.publishedAt||UNKNOWN_DATE,sourceModifiedAt:UNKNOWN_DATE,status:'available',metadata:{manual:true}});
      if(!sameSource)source.versionsCount++;
      const fragments=(extraction?.pages||[]).flatMap(page=>page.fragments.length?page.fragments.map((fragment,index)=>({id:`${versionId}-p${page.number}-${index}`,materialId:id,sourceVersionId,extractionVersion,page:page.number,locator:fragment.locator||`page:${page.number}:text:${fragment.start}-${fragment.end}`,text:fragment.text,bbox:fragment.bounds||null,public:material.rights==='public'})):page.text?[{id:`${versionId}-p${page.number}-0`,materialId:id,sourceVersionId,extractionVersion,page:page.number,locator:`page:${page.number}`,text:page.text,bbox:null,public:material.rights==='public'}]:[]);
      material.versions.push({id:versionId,sourceVersionId,version:versionNumber,title:material.title,text:extraction?.text||'',...(manualContext?{manualContext}:{}),extractionVersion,extractionStatus:extraction?.status==='ready'?'ready':image||extraction?.needsOcrPages.length?'needs_ocr':'partial',fragments,createdAt:now,sourceCreatedAt:input.sourceCreatedAt||UNKNOWN_DATE,publishedAt:input.publishedAt||UNKNOWN_DATE,fetchedAt:now,storageKey:original.key,publicStorageKey:publicCopy?.key||null,contentType,rawHash:hash,significantHash,metadata,terms:[]});
      material.currentVersionId=versionId;
      recordOfferFactsInState(state,material);
      if(image||extraction?.needsOcrPages.length)createJobInState(state,{kind:'extract',key:`extract-${sourceVersionId}-${extractionVersion}`,sourceId,subject:{type:'material',id},payload:{storageKey:original.key,contentType,filename:input.filename||null,recordId,materialId:id,sourceVersionId}});
      else enqueueAnalysisInState(state,{type:'material',id},[sourceVersionId],{immediate:true});
    }else createJobInState(state,{kind:'fetch',key:`import-url-${id}-${randomUUID()}`,sourceId,subject:{type:'material',id},payload:{record:{externalId,url,kind:input.kind==='telegram'?'telegram_post':input.kind},materialId:id,recordId,...(input.subject?.type==='project'?{projectId:input.subject.id}:{})}});
    if(input.subject&&input.subject.type!=='material'){const entity=subjectEntity(state,input.subject) as Project|Company;if(!entity.materialIds.includes(id))entity.materialIds.push(id);if('updatedAt'in entity)entity.updatedAt=now;}
    audit(state,actor,prior?'add_material_version':'add_material',{type:'material',id},input.reason,prior?{previousVersion:prior.versions.at(-2)?.id||null}:null,{title:material.title,kind:material.kind,links:material.links,hash:original?.hash||null,versionId});
    return publicMaterial(material,state.sources);
  },{scope:{materialIds:input.materialId?[input.materialId]:[],subjects:input.subject?[input.subject]:[],expandSubjects:true,sourceIds:[input.sourceId||'document-import']}});
  for(const projectId of affectedProjectIds)await refreshProjectRisk(projectId);
  return result;
}

export async function linkMaterial(actor: Actor, input: LinkMaterialInput): Promise<Material> {
  authorize(actor);
  validateReason(input.reason);
  if (!input.basis.trim()) throw new DataError('Укажите основание связи');
  const affectedProjectIds=new Set<string>();
  const result=await mutateState(state => {
    const material = state.materials.find(m => m.id===input.materialId);
    if (!material) throw new DataError('Материал не найден',404);
    for(const project of state.projects)affectedProjectIds.add(project.id);
    for(const link of material.links)if(link.subject.type==='project')affectedProjectIds.add(link.subject.id);
    if(input.subject.type==='project')affectedProjectIds.add(input.subject.id);
    const entity=subjectEntity(state,input.subject);
    if (input.subject.type==='project') for (const id of input.partIds || []) if (!(entity as Project).parts.some(p => p.id===id)) throw new DataError('Блок не относится к проекту');
    const before=structuredClone(material.links);
    if (input.replaceLinkId && !material.links.some(l => l.id===input.replaceLinkId)) throw new DataError('Исправляемая связь не найдена');
    const refreshAnalysis=input.confirmed||material.links.some(link=>link.id===input.replaceLinkId&&link.confirmed);
    const affected=material.links.filter(l => l.id===input.replaceLinkId).map(l => l.subject);
    material.links=material.links.filter(l => l.id!==input.replaceLinkId);
    material.links.push({id:randomUUID(),subject:input.subject,partIds:input.partIds || [],legalEntityId:input.legalEntityId || null,basis:input.basis.trim(),confirmed:input.confirmed,validFrom:null,validTo:null});
    if ('materialIds' in entity && !entity.materialIds.includes(material.id)) entity.materialIds.push(material.id);
    for (const subject of affected) { const prior=subjectEntity(state,subject); if ('materialIds' in prior && !material.links.some(l=>l.subject.id===subject.id&&l.subject.type===subject.type)) prior.materialIds=prior.materialIds.filter(id=>id!==material.id); }
    const current=material.versions.find(v=>v.id===material.currentVersionId);const versions=current?[current.sourceVersionId]:[];
    recordOfferFactsInState(state,material);
    if(refreshAnalysis)enqueueAnalysisInState(state,{type:'material',id:material.id},versions,{immediate:true});
    for (const subject of [...affected,input.subject]) if(subject.type!=='project')subjectEntity(state,subject).report.status='queued';
    audit(state,actor,'link_material',{type:'material',id:material.id},input.reason,before,material.links);
    return publicMaterial(material,state.sources);
  },{scope:{materialIds:[input.materialId],subjects:[input.subject],expandSubjects:true}});
  for(const projectId of affectedProjectIds)await refreshProjectRisk(projectId);
  return result;
}

export async function rejectMaterialLink(actor:Actor,input:{materialId:string;linkId:string;reason:string}):Promise<void>{
  authorize(actor);
  const reason=validateReason(input.reason);
  let projectId='';
  await mutateState(state=>{
    const material=state.materials.find(item=>item.id===input.materialId);
    const link=material?.links.find(item=>item.id===input.linkId);
    if(!material||!link)throw new DataError('Связь материала не найдена',404);
    if(link.subject.type!=='project')throw new DataError('Отклонить можно только связь с ЖК');
    if(!link.confirmed)throw new DataError('Связь уже не участвует в разборе');
    const project=state.projects.find(item=>item.id===link.subject.id);
    if(!project)throw new DataError('ЖК не найден',404);
    projectId=project.id;
    const before=structuredClone(link);
    link.confirmed=false;
    recordOfferFactsInState(state,material);
    audit(state,actor,'reject_material_link',{type:'material',id:material.id},reason,before,link);
  },{scope:{materialIds:[input.materialId],expandSubjects:true}});
  await refreshProjectRisk(projectId);
}

export async function rejectMaterialRiskBasis(actor:Actor,input:{materialId:string;projectId:string;versionId:string;factor:'R1'|'R2'|'R3'|'R4'|'R5'|'R6';reason:string}):Promise<void>{
  authorize(actor);
  const reason=validateReason(input.reason);
  await mutateState(state=>{
    const material=state.materials.find(item=>item.id===input.materialId);
    const version=material?.versions.find(item=>item.id===input.versionId);
    const project=state.projects.find(item=>item.id===input.projectId);
    if(!material||!version||!project)throw new DataError('Материал, версия или ЖК не найдены',404);
    if(!material.links.some(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===project.id))throw new DataError('Материал не связан с выбранным ЖК');
    const factor=project.risk?.factors.find(item=>item.code===input.factor&&item.state==='confirmed');
    const fragmentIds=new Set(version.fragments.filter(fragment=>fragment.materialId===material.id&&fragment.sourceVersionId===version.sourceVersionId&&fragment.extractionVersion===version.extractionVersion).map(fragment=>fragment.id));
    const evidenceIds=factor?.evidenceIds.filter(id=>fragmentIds.has(id))??[];
    if(!factor||!evidenceIds.length)throw new DataError('Эта версия материала не подтверждает выбранный фактор в текущем разборе');
    audit(state,actor,'reject_material_risk_basis',{type:'material',id:material.id},reason,null,
      {projectId:project.id,versionId:version.id,sourceVersionId:version.sourceVersionId,extractionVersion:version.extractionVersion,factor:factor.code,evidenceIds});
  },{scope:{materialIds:[input.materialId],projectIds:[input.projectId],subjects:[{type:'project',id:input.projectId}],expandSubjects:true}});
  await refreshProjectRisk(input.projectId);
}

export async function updateRegion(actor: Actor, input: RegionUpdate) {
  authorize(actor,true);
  const result=await mutateState(state => {
    const region=state.regions.find(r=>r.id===input.id);
    if (!region) throw new DataError('Регион не найден',404);
    const before=structuredClone(region);
    if (input.discoveryEnabled!==undefined) region.discoveryEnabled=input.discoveryEnabled;
    if (input.publicEnabled!==undefined) region.publicEnabled=input.publicEnabled;
    if (input.schedulesEnabled!==undefined) region.schedulesEnabled=input.schedulesEnabled;
    if(input.externalIds){if(Object.values(input.externalIds).some(v=>!['string','number'].includes(typeof v)))throw new DataError('Коды источников должны быть строками или числами');region.externalIds={...input.externalIds};}
    if (region.discoveryEnabled && (!before.discoveryEnabled || input.discoveryEnabled===true)) scheduleDiscovery(state,region.id,`enable-${region.id}-${new Date().toISOString()}`);
    if (!region.discoveryEnabled||!region.schedulesEnabled) { region.fillStatus=region.discoveryEnabled?'partial':'disabled';const descendants=new Set([region.id]);let added=true;while(added){added=false;for(const child of state.regions)if(child.parentId&&descendants.has(child.parentId)&&!descendants.has(child.id)){descendants.add(child.id);added=true;}}for(const job of state.jobs)if(job.regionId&&descendants.has(job.regionId)&&['discovery','fetch','history','nightly'].includes(job.kind)&&['queued','running','waiting'].includes(job.status)){job.cancelRequested=true;job.status='cancelled';job.finishedAt=new Date().toISOString();} }
    audit(state,actor,'update_region',{type:'region',id:region.id},input.reason,before,region);
    return region;
  },{scope:{regionIds:[input.id],pendingJobs:true}});
  if(input.publicEnabled!==undefined){
    const projects=await getPool().query<{id:string}>(`SELECT id FROM projects WHERE dataset=${getActiveDatasetSql()} AND (region_id=$1 OR city_id=$1)`,[input.id]);
    for(const project of projects.rows)await refreshProjectRisk(project.id);
  }
  return result;
}
export async function enableAllKazakhstan(actor: Actor, input: {reason:string} = {reason:'Включение мониторинга Казахстана'}) {
  authorize(actor,true);
  if (getActiveDataset() === 'demo') throw new DataError('В демонстрационном наборе сбор запускается только явным запросом исследования; автоматический мониторинг отключён.');
  const result=await mutateState(state => {
    const now=new Date().toISOString();
    const before=structuredClone(state.regions);
    for (const region of state.regions) {region.discoveryEnabled=true;region.publicEnabled=true;region.schedulesEnabled=true;if(region.kind!=='country')scheduleDiscovery(state,region.id,`enable-all-${now}`);}
    audit(state,actor,'enable_all_regions',{type:'region',id:'kz'},input.reason,before,state.regions);
    return state.regions;
  },{scope:{regionIds:['kz'],pendingJobs:true}});
  const projects=await getPool().query<{id:string}>(`SELECT id FROM projects WHERE dataset=${getActiveDatasetSql()}`);
  for(const project of projects.rows)await refreshProjectRisk(project.id);
  return result;
}
export async function updateSource(actor: Actor, input: SourceUpdate) {
  authorize(actor,true);
  const result=await mutateState(state => {
    const source=state.sources.find(s=>s.id===input.id);
    if (!source) throw new DataError('Источник не найден',404);
    const before=structuredClone(source);
    if (input.enabled!==undefined) source.enabled=input.enabled;
    if (input.discoveryEnabled!==undefined) source.discoveryEnabled=input.discoveryEnabled;
    if (input.schedule) source.schedule={...source.schedule,...input.schedule};
    const s=source.schedule;
    if (!Number.isFinite(s.intervalHours)||s.intervalHours<1||s.intervalHours>720||!Number.isInteger(s.analysisHour)||s.analysisHour<0||s.analysisHour>23||!Number.isInteger(s.concurrency)||s.concurrency<1||s.concurrency>8||!Number.isFinite(s.minDelayMs)||s.minDelayMs<250||s.minDelayMs>3600000||!Number.isInteger(s.maxRequestsPerRun)||s.maxRequestsPerRun<1||s.maxRequestsPerRun>1000) throw new DataError('Недопустимые лимиты расписания');
    new Intl.DateTimeFormat('ru',{timeZone:s.timezone}).format();
    if (input.config) { if (hasSensitiveKeys(input.config)) throw new DataError('Секреты задаются через окружение, а не публичную конфигурацию источника'); source.config={...source.config,...input.config}; }
    if(input.coverage){const ids=new Set<string>();for(const coverage of input.coverage){if(!state.regions.some(r=>r.id===coverage.regionId)||ids.has(coverage.regionId)||typeof coverage.supported!=='boolean'||typeof coverage.note!=='string'||!coverage.externalIds||Object.values(coverage.externalIds).some(v=>!['string','number'].includes(typeof v)))throw new DataError('Проверьте охват, уникальные регионы и внешние коды');ids.add(coverage.regionId);}source.coverage=structuredClone(input.coverage);}
    if(!source.enabled)for(const job of state.jobs)if(job.sourceId===source.id&&['queued','running','waiting'].includes(job.status)){job.status='cancelled';job.cancelRequested=true;job.finishedAt=new Date().toISOString();}
    audit(state,actor,'update_source',{type:'source',id:source.id},input.reason,before,source);
    return source;
  },{scope:{sourceIds:[input.id],pendingJobs:true}});
  if(input.enabled!==undefined||input.config||input.coverage){
    const projects=await getPool().query<{id:string}>(`SELECT DISTINCT p.id FROM projects p
      WHERE p.dataset=${getActiveDatasetSql()} AND EXISTS(
        SELECT 1 FROM materials m JOIN material_links l ON l.material_id=m.id
        WHERE m.dataset=p.dataset AND m.source_id=$1 AND l.confirmed AND
          (l.subject_type='project' AND l.subject_id=p.id OR l.subject_type='company' AND
            (l.subject_id=p.company_id OR EXISTS(SELECT 1 FROM participations r
              JOIN brand_relations b ON b.legal_entity_id=r.legal_entity_id
              WHERE r.project_id=p.id AND r.confirmed AND b.confirmed AND b.company_id=l.subject_id))))`,[input.id]);
    for(const project of projects.rows)await refreshProjectRisk(project.id);
  }
  return result;
}
export async function requestRefresh(actor: Actor, input: RefreshInput) {
  authorize(actor);
  if(input.subject?.type==='project'&&(!input.kind||input.kind==='analysis'))throw new DataError('Генерация отчёта проекта отключена: риск обновляется по текущим сведениям автоматически.');
  return mutateState(state => {
    validateReason(input.reason);
    if (input.sourceId && !state.sources.some(s=>s.id===input.sourceId)) throw new DataError('Источник не найден');
    if (input.regionId && !state.regions.some(r=>r.id===input.regionId)) throw new DataError('Регион не найден');
    let job;
    if (input.subject && (!input.kind || input.kind==='analysis')) {
      const entity=subjectEntity(state,input.subject);
      const materials=input.subject.type==='material' ? [entity as Material] : state.materials.filter(m=>m.links.some(l=>l.confirmed&&l.subject.type===input.subject!.type&&l.subject.id===input.subject!.id));
      const versions=materials.map(m=>m.versions.find(v=>v.id===m.currentVersionId)?.sourceVersionId).filter((id):id is string=>!!id);
      job=enqueueAnalysisInState(state,input.subject,versions,{immediate:true});
    } else if (input.kind==='fetch'&&input.subject?.type==='material') {
      const material=subjectEntity(state,input.subject) as Material;
      if(input.sourceId&&input.sourceId!==material.sourceId)throw new DataError('Выберите собственный источник материала');
      const record=state.records.find(value=>value.materialId===material.id&&value.sourceId===material.sourceId);
      if(!record)throw new DataError('У материала нет сохранённой записи источника для получения');
      const url=validatePublicUrl(record.url);
      const projectIds=[...new Set(material.links.filter(link=>link.confirmed&&link.subject.type==='project').map(link=>link.subject.id))];
      job=createJobInState(state,{kind:'fetch',key:`manual-${randomUUID()}`,sourceId:material.sourceId,regionId:input.regionId,subject:input.subject,
        payload:{manual:true,record:{externalId:record.externalId,url},materialId:material.id,recordId:record.id,...(projectIds.length===1?{projectId:projectIds[0]}:{})}});
    } else {
      if (!input.sourceId) throw new DataError('Выберите источник или сущность для обновления');
      job=createJobInState(state,{kind:input.kind || 'discovery',key:`manual-${randomUUID()}`,sourceId:input.sourceId,regionId:input.regionId,subject:input.subject,payload:{manual:true}});
    }
    audit(state,actor,'request_refresh',{type:'job',id:job.id},input.reason,null,{kind:job.kind,subject:job.subject});
    return job;
  },{scope:{subjects:input.subject?[input.subject]:[],expandSubjects:true,legalFor:input.subject,sourceIds:input.sourceId?[input.sourceId]:[]}});
}
export async function retryJob(actor: Actor, value: string | {id?:string;jobId?:string;reason:string}, reason?:string) {
  authorize(actor);
  const input=typeof value==='string'?{id:value,reason:reason || ''}:value;
  return mutateState(state => {
    const job=state.jobs.find(j=>j.id===(input.id || input.jobId));
    if (!job) throw new DataError('Задание не найдено',404);
    if(job.kind==='analysis'&&job.subject?.type==='project')throw new DataError('Устаревшее задание генерации отчёта проекта нельзя повторить.');
    if (job.status==='running') throw new DataError('Задание уже выполняется');
    const before=structuredClone(job);
    job.status='queued';job.error=null;job.finishedAt=null;job.cancelRequested=false;job.nextRunAt=new Date().toISOString();
    for (const run of state.runs.filter(r=>r.jobId===job.id&&r.status!=='published')) {run.leaseUntil=null;run.status='failed';}
    audit(state,actor,'retry_job',{type:'job',id:job.id},input.reason,before,job);
    return job;
  },{scope:{jobIds:[input.id||input.jobId||'']}});
}
export async function cancelJob(actor: Actor, value: string | {id?:string;jobId?:string;reason:string}, reason?:string) {
  authorize(actor);
  const input=typeof value==='string'?{id:value,reason:reason || ''}:value;
  const result=await mutateState(state=>{
    const job=state.jobs.find(j=>j.id===(input.id || input.jobId));
    if (!job) throw new DataError('Задание не найдено',404);
    if (job.status==='completed') throw new DataError('Завершенное задание нельзя остановить');
    const before=structuredClone(job);
    job.cancelRequested=true;job.status='cancelled';job.finishedAt=new Date().toISOString();
    audit(state,actor,'cancel_job',{type:'job',id:job.id},input.reason,before,job);
    return job;
  },{scope:{jobIds:[input.id||input.jobId||'']}});
  const queued=await getQueue(result.kind==='analysis'?'analysis':result.payload.operation==='image'?'images':result.kind==='extract'&&result.payload.purpose==='material_semantics'?'readings':'collector').getJob(result.id);
  if (queued && (await queued.getState())!=='active') await queued.remove();
  return result;
}

export async function controlProjectResearch(actor: Actor, input: { projectId: string; action: 'stop' | 'archive'; reason: string }) {
  authorize(actor,true);
  validateReason(input.reason);
  if(!['stop','archive'].includes(input.action))throw new DataError('Неизвестное действие');
  const result=await mutateState(state=>{
    const project=state.projects.find(project=>project.id===input.projectId);
    if(!project)throw new DataError('ЖК не найден',404);
    const before={archivedAt:project.archivedAt??null,jobs:state.jobs.map(job=>({id:job.id,status:job.status,cancelRequested:job.cancelRequested}))};
    const now=new Date().toISOString();
    const pending=state.jobs.filter(job=>['queued','running','waiting','needs_configuration','needs_user_action'].includes(job.status));
    const pendingJobs=new Set(pending);
    const activeRoots=new Set(pending.flatMap(job=>[
      ...(typeof job.payload.researchRequestId==='string'?[job.payload.researchRequestId]:[]),
      ...(Array.isArray(job.payload.researchRequestIds)?job.payload.researchRequestIds.filter((id):id is string=>typeof id==='string'):[]),
    ]));
    for(const job of state.jobs){
      if(!pendingJobs.has(job)&&!activeRoots.has(job.id))continue;
      job.cancelRequested=true;
      // An in-flight handler must acknowledge its existing cancellation fence.
      if(job.status!=='running'&&pendingJobs.has(job)){job.status='cancelled';job.finishedAt=now;}
    }
    if(input.action==='archive'&&!project.archivedAt){project.archivedAt=now;project.updatedAt=now;}
    audit(state,actor,input.action==='archive'?'archive_project':'stop_project_research',{type:'project',id:project.id},input.reason,before,
      {archivedAt:project.archivedAt??null,jobs:state.jobs.map(job=>({id:job.id,status:job.status,cancelRequested:job.cancelRequested}))});
    return {projectId:project.id,archivedAt:project.archivedAt??null,stopping:pending.some(job=>job.status==='running'),
      cancelled:pending.filter(job=>job.status==='cancelled')};
  },{scope:{researchProjectId:input.projectId}});
  for(const job of result.cancelled){
    const queued=await getQueue(job.kind==='analysis'?'analysis':job.payload.operation==='image'?'images':job.kind==='extract'&&job.payload.purpose==='material_semantics'?'readings':'collector').getJob(job.id);
    if(!queued||(await queued.getState())==='active')continue;
    try{await queued.remove();}
    catch(error){const status=await queued.getState();if(status!=='active'&&status!=='unknown')throw error;}
  }
  return {projectId:result.projectId,archivedAt:result.archivedAt,stopping:result.stopping};
}
export async function reviewSignal(actor: Actor, input: ReviewSignalInput): Promise<Signal> {
  authorize(actor);
  validateReason(input.reason);
  if (!['confirm','return'].includes(input.action)) throw new DataError('Неизвестное решение');
  return mutateState(state=>{
    const signal=state.signals.find(s=>s.id===input.signalId);
    if (!signal) throw new DataError('Сигнал не найден',404);
    if (signal.currentVersionId!==input.versionId) throw new DataError('Сигнал изменился. Откройте новую версию перед решением.',409);
    const before=signal.status;
    signal.status=input.action==='confirm'?'confirmed':'returned';
    signal.decisions.push({id:randomUUID(),signalVersionId:input.versionId,action:input.action,reason:input.reason.trim(),actorId:actor.id,actorRole:actor.role,createdAt:new Date().toISOString()});
    audit(state,actor,'review_signal',{type:'signal',id:signal.id},input.reason,before,{status:signal.status,versionId:input.versionId});
    return signal;
  },{scope:{signalIds:[input.signalId]}});
}

export async function mergeProjects(actor: Actor, input: MergeProjectsInput): Promise<Project> {
  authorize(actor,true);
  const result=await mutateState(state=>{
    if(input.fromId===input.toId)throw new DataError('Нельзя объединить объект с самим собой');
    const from=state.projects.find(p=>p.id===input.fromId);const to=state.projects.find(p=>p.id===input.toId);
    if(!from||!to)throw new DataError('Проекты не найдены',404);
    if(from.redirectedTo||to.redirectedTo)throw new DataError('Сначала выберите действующие карточки');
    const before={from:structuredClone(from),to:structuredClone(to),links:state.materials.map(m=>({id:m.id,links:structuredClone(m.links)}))};
    to.formerNames=[...new Set([...to.formerNames,from.name,...from.formerNames])];
    to.parts.push(...from.parts);to.participants.push(...from.participants.map(p=>({...p,projectId:to.id})));to.geometries.push(...from.geometries);to.deadlines.push(...from.deadlines);to.bases.push(...from.bases);to.timeline.push(...from.timeline);to.materialIds=[...new Set([...to.materialIds,...from.materialIds])];to.sourceUrls=[...new Set([...to.sourceUrls,...from.sourceUrls])];
    from.parts=[];from.participants=[];from.geometries=[];from.deadlines=[];from.bases=[];from.timeline=[];from.redirectedTo=to.id;
    for(const material of state.materials)for(const link of material.links)if(link.subject.type==='project'&&link.subject.id===from.id)link.subject.id=to.id;
    for(const record of state.records)if(record.projectId===from.id)record.projectId=to.id;
    for(const candidate of state.identityQueue)if(candidate.projectId===from.id||candidate.candidateProjectId===from.id)candidate.status='resolved';
    to.updatedAt=new Date().toISOString();
    audit(state,actor,'merge_projects',{type:'project',id:to.id},input.reason,before,{fromId:from.id,toId:to.id});
    return to;
  },{scope:{projectIds:[input.fromId,input.toId]}});
  for(const projectId of [input.fromId,input.toId])await refreshProjectRisk(projectId);
  return (await readProject(result.id))!;
}
export async function splitProject(actor: Actor, input: SplitProjectInput): Promise<Project> {
  authorize(actor,true);
  if(!input.name.trim())throw new DataError('Укажите название выделенного проекта');
  const result=await mutateState(state=>{
    const original=state.projects.find(p=>p.id===input.projectId);
    if(!original)throw new DataError('Проект не найден',404);
    if(!input.partIds.length&&!input.materialIds.length)throw new DataError('Выберите блоки или материалы для выделения');
    if(input.partIds.some(id=>!original.parts.some(p=>p.id===id))||input.materialIds.some(id=>!original.materialIds.includes(id)))throw new DataError('Выбранные данные не принадлежат исходному проекту');
    const before=structuredClone(original);const now=new Date().toISOString();const id=randomUUID();
    const selected=new Set(input.partIds);const materials=new Set(input.materialIds);
    const project:Project={...structuredClone(original),id,name:input.name.trim(),formerNames:[],parts:original.parts.filter(p=>selected.has(p.id)),participants:original.participants.filter(p=>p.partIds.some(id=>selected.has(id))).map(p=>({...p,id:randomUUID(),projectId:id,partIds:p.partIds.filter(id=>selected.has(id))})),geometries:[],deadlines:original.deadlines.filter(d=>d.partIds.length>0&&d.partIds.every(id=>selected.has(id))),bases:original.bases.filter(b=>b.partIds.length>0&&b.partIds.every(id=>selected.has(id))),materialIds:[...materials],timeline:original.timeline.filter(e=>e.partIds.length>0&&e.partIds.every(id=>selected.has(id))),report:{status:'missing',lastError:null,report:null,history:[]},risk:null,score:null,zone:null,unknownCount:6,reportAt:null,updateStatus:'missing',point:null,createdAt:now,updatedAt:now,redirectedTo:null};
    delete project.namedCompanyPrimaryClaimId;
    original.parts=original.parts.filter(p=>!selected.has(p.id));original.deadlines=original.deadlines.filter(d=>!project.deadlines.some(p=>p.id===d.id));original.bases=original.bases.filter(b=>!project.bases.some(p=>p.id===b.id));original.timeline=original.timeline.filter(e=>!project.timeline.some(p=>p.id===e.id));original.materialIds=original.materialIds.filter(id=>!materials.has(id));
    for(const participation of original.participants)participation.partIds=participation.partIds.filter(id=>!selected.has(id));
    original.participants=original.participants.filter(p=>p.partIds.length>0);
    for(const material of state.materials)for(const link of material.links)if(link.subject.type==='project'&&link.subject.id===original.id&&materials.has(material.id)){link.subject.id=id;link.partIds=link.partIds.filter(id=>selected.has(id));}
    state.projects.push(project);
    audit(state,actor,'split_project',{type:'project',id:original.id},input.reason,before,{original,newProjectId:id,partIds:input.partIds,materialIds:input.materialIds});
    return project;
  },{scope:{projectIds:[input.projectId]}});
  for(const projectId of [input.projectId,result.id])await refreshProjectRisk(projectId);
  return (await readProject(result.id))!;
}
export async function importGeometry(actor: Actor,input:ImportGeometryInput):Promise<Geometry[]>{
  authorize(actor);
  if(input.sourceCrs!=='EPSG:4326')throw new DataError('Для отображения импортируйте GeoJSON WGS84, EPSG:4326. Исходную систему координат сохраните в объяснении преобразования.');
  if(!input.method.trim())throw new DataError('Укажите происхождение геометрии');
  const document=input.geojson;
  const geometries=document.type==='FeatureCollection'?document.features?.map(feature=>feature.geometry):document.type==='Feature'?[document.geometry]:[{type:document.type,coordinates:document.coordinates}];
  if(!geometries?.length||geometries.length>100||geometries.some(g=>!g))throw new DataError('Коллекция должна содержать от 1 до 100 непустых геометрий');
  for(const geometry of geometries){
    if(!geometry||!validateGeometry(geometry).valid)throw new DataError('Некорректные координаты или незамкнутое кольцо GeoJSON');
    if(input.kind==='project_point'&&geometry.type!=='Point')throw new DataError('Точка проекта должна иметь тип Point');
    if(input.kind!=='project_point'&&!['Polygon','MultiPolygon'].includes(geometry.type))throw new DataError('Контур должен быть Polygon или MultiPolygon');
  }
  const result=await mutateState(state=>{
    const project=state.projects.find(p=>p.id===input.projectId);if(!project)throw new DataError('Проект не найден',404);
    if(!state.sources.some(s=>s.id===input.sourceId))throw new DataError('Источник не найден');
    const part=input.partId?project.parts.find(p=>p.id===input.partId):null;if(input.partId&&!part)throw new DataError('Блок не найден');
    const imported:Geometry[]=geometries.map(geojson=>({id:randomUUID(),kind:input.kind,geojson:geojson!,sourceCrs:input.sourceCrs,sourceId:input.sourceId,accuracy:input.accuracy,method:input.method,relation:input.relation,original:document}));
    (part?part.geometries:project.geometries).push(...imported);
    if(input.kind==='project_point'&&!part)project.point=imported[0]!.geojson.coordinates as [number,number];
    audit(state,actor,'import_geometry',{type:'project',id:project.id},input.reason,null,imported);
    return imported;
  },{scope:{subjects:[{type:'project',id:input.projectId}]}});
  await refreshProjectRisk(input.projectId);
  return result;
}

export const listProjects=getCatalog;
export const listRegions=getRegions;
export const listSources=getSources;
export const listJobs=getJobs;
export const listSignals=getSignals;
export const getAudit=getAuditEntries;
export function getService() {
  return { getCatalog,listProjects,getAdminProjects,searchStaffMaterials,getProject,getCompany,getMaterial,getMaterials,getReport,getMaterialsForReport,getPublicMaterialFile,compareProjects,getRegions,listRegions,getSources,listSources,getJob,getJobs,listJobs,getSignals,listSignals,getSignal,getAuditEntries,getAudit,getIdentityQueue,resolveIdentityCandidate,getLegalChunk,getAdminOverview,createProject,addProjectPart,createRegion,addMaterial,importMaterial:addMaterial,linkMaterial,updateRegion,enableAllKazakhstan,updateSource,requestRefresh,retryJob,cancelJob,controlProjectResearch,reviewSignal,mergeProjects,splitProject,importGeometry };
}

export async function addProjectPart(actor:Actor,input:{projectId:string;name:string;stage?:Project['stage'];reason:string}):Promise<Project['parts'][number]>{
  authorize(actor);
  if(!input.name.trim()||input.name.length>300||input.stage&&!(input.stage in STAGE_LABELS))throw new DataError('Укажите допустимые название и стадию блока');
  const result=await mutateState(state=>{
    const project=state.projects.find(p=>p.id===input.projectId);if(!project)throw new DataError('Проект не найден',404);
    if(project.parts.some(p=>p.name.toLocaleLowerCase('ru')===input.name.trim().toLocaleLowerCase('ru')))throw new DataError('Блок с таким названием уже есть в проекте');
    const part:Project['parts'][number]={id:randomUUID(),name:input.name.trim(),stage:input.stage||'unknown',deadlines:[],bases:[],geometries:[]};project.parts.push(part);project.updatedAt=new Date().toISOString();
    for(const material of state.materials)recordOfferFactsInState(state,material);
    audit(state,actor,'add_project_part',{type:'project',id:project.id},input.reason,null,part);return part;
  },{scope:{subjects:[{type:'project',id:input.projectId}],expandSubjects:true}});
  await refreshProjectRisk(input.projectId);
  return result;
}

export async function createRegion(actor:Actor,input:{id?:string;name:string;nameKk:string;parentId:string;kind?:'region'|'city';externalIds?:Record<string,string|number>;reason:string}){
  authorize(actor,true);
  if(!input.name.trim()||!input.nameKk.trim()||input.name.length>300||input.nameKk.length>300)throw new DataError('Укажите названия на русском и казахском');
  return mutateState(state=>{
    const parent=state.regions.find(r=>r.id===input.parentId);if(!parent)throw new DataError('Родительский регион не найден');
    const kind=input.kind||'city';if(parent.kind==='city'||kind==='region'&&parent.kind!=='country')throw new DataError('Проверьте уровень справочника');
    const id=input.id?.trim()||randomUUID();if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id)||state.regions.some(r=>r.id===id))throw new DataError('Идентификатор региона уже занят или недопустим');
    const region={id,name:input.name.trim(),nameKk:input.nameKk.trim(),kind,parentId:parent.id,discoveryEnabled:parent.discoveryEnabled,publicEnabled:parent.publicEnabled,schedulesEnabled:parent.schedulesEnabled,fillStatus:'partial' as const,timezone:parent.timezone,externalIds:input.externalIds||{}};
    state.regions.push(region);scheduleDiscovery(state,id,`new-region-${id}`);audit(state,actor,'create_region',{type:'region',id},input.reason,null,region);return region;
  },{scope:{regionIds:[input.parentId]}});
}
