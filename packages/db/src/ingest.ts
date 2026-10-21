import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DocumentExtraction, FetchedDocument, NormalizedSourceRecord, SourceAccess, SourceDate, SourceParticipant, SourceTarget } from '../../connectors/src/types.js';
import type { MaterialCapture, PageReviewResult } from '../../connectors/src/page-review.js';
import { reviewedMaterialKind, type SocialProfilePromotionContext } from '../../connectors/src/page-review.js';
import { canReusePageReview, validateArchivedPageReview, validateMaterialCapture, validateStoredPageReview } from '../../../apps/analysis/src/page-review-contracts.js';
import type { Company, Evidence, Geometry, LegalEntity, Material, MaterialKind, Project, Source, SourcedDate, Subject } from '../../domain/src/index.js';
import { UNKNOWN_DATE } from '../../domain/src/demo.js';
import { getConfig, getActiveDataset, getActiveDatasetSql } from '../../config/src/index.js';
import { createJobInState, enqueueAnalysisInState } from './queue.js';
import { mutateState, type StoreState } from './state.js';
import { storage } from './storage.js';
import { getPool, transaction } from './client.js';
import { recordOfferFactsInState } from './offer-facts.js';
import { refreshProjectRisk } from './analysis-repository.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { prepareSourcePublication, quotationPublicationSize } from './publication.js';
import { applySourceIdentity, rejectedMaterialRelevance, revalidateMaterialIdentity, sourceIdentityChecksSchema } from './source-links.js';
import { storeSourceReading, withSourceReadingVersion } from './analysis-input.js';
import { legalNameKey, selectNamedRegistration } from '../../connectors/src/legal-identity.js';
import { canonicalJson, canonicalUrl } from '../../connectors/src/hash.js';
import { publicDocumentPermission } from '../../connectors/src/public-documents.js';
import { isPdfDocument } from '../../connectors/src/documents.js';
import { decodeText } from '../../connectors/src/extraction.js';
import { extractHtmlSourceDates } from '../../connectors/src/source-dates.js';
import { selectProjectLocations } from './project-location.js';
import { claimEvidenceIds, currentNamedCompanyClaim, namedCompanyClaims, observeNamedCompanies, type NamedCompanyClaim, type NamedRegistrationReference } from './named-company-resolution.js';
import { nativeContactWebsitePresence } from '../../connectors/src/adapters/public-web-links.js';
import { isNativeHousingCatalogueCard } from '../../connectors/src/adapters/project-page-facts.js';
import { matchSourceTarget, projectSearchName, rankMaterialSemantics } from '../../connectors/src/entity-match.js';
import { loadTargetWebPresence } from './web-presence.js';
import { loadProjectLocationWitnesses } from './project-location-witness.js';
import { hasNativeAdvertisementQuotationPurpose, prepareNativeAdvertisementQuotation } from './advertisement-text-publication.js';
import { findDirectPaymentOffer } from '../../analysis-contracts/src/offer-factors.js';
import { redactSensitiveText } from '../../analysis-contracts/src/validation.js';
import { instagramPostLinkMatches } from '../../connectors/src/instagram-post.js';
import { socialPromotionProofSchema } from '../../connectors/src/page-review.js';
import { isInstagramInventoryUrl } from '../../connectors/src/instagram-gallery.js';
import { INSTAGRAM_POST_TYPE } from '../../analysis-contracts/src/structured-facts.js';
import { IMAGE_REVIEW_MODEL } from '../../../apps/analysis/src/image-review-contracts.js';
import { filterNativeAdImageQuotationFragments, nativeAdImageOcrReadings, nativeAdImageQuotationBounds,
  nativeAdImageQuotationLocator, NATIVE_AD_IMAGE_QUOTATION_POLICY, readNativeAdImageOcrContexts, readPublicNativeAdImageQuotations,
  type NativeAdImageOcrReading } from './image-repository.js';
import { shouldRetainMaterialReview } from './material-review-retention.js';

export interface IngestSourceInput {
  normalized: NormalizedSourceRecord; document?: FetchedDocument; regionId?: string | null; target?: SourceTarget; projectId?: string | null; materialId?: string | null;
  recordId?: string | null; immediateAnalysis?: boolean; observation?: SourceAccess; research?: { requestId: string; sourceJobId: string };
  residentSubmission?: boolean; residentReport?: boolean; residentSubmissionId?: string; residentSubmissionItemId?: string;
}
export interface IngestSourceResult { sourceVersionId: string; materialId: string; projectId: string | null; changed: boolean; extractionChanged: boolean; analysisJobId: string | null }

function hasAuthorizedPublisherArticleText(normalized: NormalizedSourceRecord): boolean {
  return normalized.metadata.articleTextAvailable === true && normalized.metadata.textOrigin === 'publisher_article';
}

export interface StoredMaterialReview {
  storageKey: string; sha256: string; fingerprint: string; captureHash: string; rawHash: string;
  parserVersion: string; contractVersion: string; modelRequested: string; modelObserved: string | null;
  instructionFingerprint: string; status: PageReviewResult['status']; reason: string | null; retryable: boolean;
}

/** Full capture and semantic JSON are private, content-addressed evidence, not public material metadata. */
export async function archiveMaterialReview(capture: MaterialCapture, value: PageReviewResult): Promise<StoredMaterialReview> {
  const review = validateStoredPageReview({ capture }, value);
  // canonicalJson normalizes strings and would corrupt exact UTF-16 offsets and source slices.
  const stored = await storage.put(Buffer.from(JSON.stringify({ capture, review }), 'utf8'), 'private');
  return materialReviewPointer(capture, review, stored.key, stored.hash);
}

function materialReviewPointer(capture: MaterialCapture, review: PageReviewResult, storageKey: string, hash: string): StoredMaterialReview {
  const { parsedAt: _parsedAt, usage: _usage, ...semantic } = review;
  const fingerprint = createHash('sha256').update(canonicalJson({ captureHash: capture.captureHash, parserVersion: capture.parserVersion, semantic })).digest('hex');
  return { storageKey, sha256: hash, fingerprint, captureHash: capture.captureHash, rawHash: capture.origin.rawHash,
    parserVersion: capture.parserVersion, contractVersion: review.contractVersion, modelRequested: review.modelRequested, modelObserved: review.modelObserved,
    instructionFingerprint: review.instructionFingerprint, status: review.status, reason: review.reason,
    retryable: !canReusePageReview(review, capture) || capture.completeness.missingPages.length > 0 || capture.completeness.text === 'unavailable' };
}

export interface ArchivedMaterialReview {
  capture: MaterialCapture; review: PageReviewResult; pointer: StoredMaterialReview;
}

/** Validated private archive reader; callers still bind rawHash/captureHash to their selected immutable version. */
export async function readArchivedMaterialReview(value: unknown): Promise<ArchivedMaterialReview> {
  const pointer = z.object({ storageKey: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    fingerprint: z.string(), captureHash: z.string(), rawHash: z.string() }).passthrough().parse(value);
  if (pointer.storageKey !== `private/${pointer.sha256.slice(0, 2)}/${pointer.sha256}`) throw new Error('MATERIAL_REVIEW_PRIVATE_KEY_MISMATCH');
  const bytes = await storage.get(pointer.storageKey);
  if (createHash('sha256').update(bytes).digest('hex') !== pointer.sha256) throw new Error('MATERIAL_REVIEW_HASH_MISMATCH');
  const saved = JSON.parse(Buffer.from(bytes).toString('utf8')) as { capture: MaterialCapture; review: PageReviewResult };
  const capture = validateMaterialCapture(saved.capture);
  const { captureHash, ...inventory } = saved.capture;
  if (createHash('sha256').update(JSON.stringify(inventory)).digest('hex') !== captureHash) throw new Error('MATERIAL_CAPTURE_HASH_MISMATCH');
  const review = validateArchivedPageReview({ capture }, saved.review);
  const checked = materialReviewPointer(saved.capture, review, pointer.storageKey, pointer.sha256);
  if (checked.fingerprint !== pointer.fingerprint || checked.captureHash !== pointer.captureHash || checked.rawHash !== pointer.rawHash)
    throw new Error('MATERIAL_REVIEW_POINTER_MISMATCH');
  return { capture: saved.capture, review, pointer: checked };
}

/** Reuse semantics only after a new acquisition proves the same target-free capture. */
export async function findReusableMaterialReview(normalized: NormalizedSourceRecord, capture: MaterialCapture): Promise<PageReviewResult | undefined> {
  const rows = (await getPool().query<{ pointer: unknown }>(`
    SELECT mv.payload->'metadata'->'pageReview' AS pointer
    FROM source_records record
    JOIN material_versions mv ON mv.material_id=record.material_id
    WHERE record.dataset=${getActiveDatasetSql()} AND record.source_id=$1 AND record.external_id=$2
      AND mv.payload->>'rawHash'=$3
      AND mv.payload->'metadata'->'pageReview'->>'captureHash'=$4
    ORDER BY mv.version DESC`, [normalized.sourceId, normalized.externalId, capture.origin.rawHash, capture.captureHash])).rows;
  for (const { pointer } of rows) {
    try {
      const saved = await readArchivedMaterialReview(pointer);
      const review = validateStoredPageReview({ capture }, saved.review);
      if (canReusePageReview(review, capture) && !saved.pointer.retryable) return review;
    } catch { /* A missing, obsolete or invalid archive requires a normal fresh reading. */ }
  }
  return undefined;
}

async function verifyMaterialReview(normalized: NormalizedSourceRecord): Promise<ArchivedMaterialReview | undefined> {
  // Only the existing validated archive may supply this cheap per-version DTO projection.
  delete normalized.metadata.pageReviewTitle;
  const parsed = z.object({ storageKey: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/u), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    captureHash: z.string(), rawHash: z.string() }).passthrough().safeParse(normalized.metadata.pageReview);
  if (!parsed.success) {
    // Inline adapter results are not archived evidence; archive identities must never disappear silently.
    const value = normalized.metadata.pageReview;
    if (value && typeof value === 'object'
      && ('storageKey' in value || 'sha256' in value || 'fingerprint' in value)) throw new Error('MATERIAL_REVIEW_POINTER_INVALID');
    delete normalized.metadata.pageReview;
    return;
  }
  const pointer = parsed.data;
  if (pointer.storageKey !== `private/${pointer.sha256.slice(0, 2)}/${pointer.sha256}` || pointer.rawHash !== normalized.rawHash) throw new Error('MATERIAL_REVIEW_CAPTURE_MISMATCH');
  const archived = await readArchivedMaterialReview(pointer);
  if (archived.pointer.rawHash !== normalized.rawHash) throw new Error('MATERIAL_REVIEW_POINTER_MISMATCH');
  normalized.metadata.pageReview = archived.pointer;
  if (archived.review.status !== 'unavailable' && archived.review.material.title?.trim()) {
    const { rawHash, captureHash, fingerprint, sha256 } = archived.pointer;
    normalized.metadata.pageReviewTitle = { title: archived.review.material.title.trim(), rawHash, captureHash, fingerprint, sha256 };
  }
  return archived;
}

function materialReviewVersion(version: string, review: StoredMaterialReview | undefined): string {
  if (!review) return version;
  // Bind every immutable input without exceeding downstream extraction-version contracts.
  const key = { version, rawHash: review.rawHash, captureHash: review.captureHash, contractVersion: review.contractVersion,
    model: review.modelRequested, instructions: review.instructionFingerprint, semantic: review.fingerprint };
  return `material-semantic-2:${createHash('sha256').update(canonicalJson(key)).digest('hex')}`;
}

/** Acquisition and deferred reading must name the same publication and identity witnesses. */
function publicationExtractionVersion(normalized:NormalizedSourceRecord,baseVersion:string,websiteAssociationChecked:boolean):string{
  const hasNamedObservation=Array.isArray(normalized.metadata.namedParticipants)&&normalized.metadata.namedParticipants.length>0||Array.isArray(normalized.metadata.developerLinks)&&normalized.metadata.developerLinks.length>0||!!normalized.metadata.selfIdentification;
  const associated=z.object({nativeContactSupport:z.object({sourceId:z.string(),sourceVersionId:z.string(),scope:z.literal('whole_complex')}),originRawHash:z.string(),provenance:z.unknown(),
    selfIdentification:z.object({contact:z.unknown()})}).safeParse(normalized.metadata.websitePresence);
  const websiteProofVersion=websiteAssociationChecked?`:website-association-1:${createHash('sha256').update(JSON.stringify(
    [normalized.rawHash,associated.success?[associated.data.nativeContactSupport,associated.data.originRawHash,associated.data.provenance,associated.data.selfIdentification.contact]:null])).digest('hex')}`:'';
  return `${baseVersion}${hasNamedObservation?`:named-observation-1:${normalized.normalizedHash}`:''}${websiteProofVersion}`;
}
export class RedirectedProjectError extends Error {
  constructor(readonly projectId: string, readonly canonicalId: string) {
    super('Карточка ЖК перенаправлена; данные должны сохраняться в актуальную карточку.');
    this.name = 'RedirectedProjectError';
  }
}
const KIND_MAP: Record<NormalizedSourceRecord['kind'],MaterialKind>={project:'official_notice',document:'document',official_notice:'official_notice',advertisement:'advertisement',news:'news',telegram_post:'telegram',court_act:'court_act',geometry:'observation'};

function sourcedDate(dates:SourceDate[],kinds:string[]):SourcedDate {
  const date=dates.find(value=>kinds.includes(value.kind));
  if(!date)return UNKNOWN_DATE;
  return {value:date.value,precision:date.precision==='quarter'?'interval':date.precision,provenance:`${date.provenance.sourceUrl}, ${date.provenance.locator}${date.provenance.quote?`: ${date.provenance.quote}`:''}`,...(date.timeZone?{timezone:date.timeZone}:{})};
}

export function addCompanyForParticipant(state:StoreState,bin:string,name:string):Company {
  const existing=state.companies.find(c=>c.legalEntities.some(e=>e.bin===bin));
  if(existing)return existing;
  const id=`company-${state.dataset}-${bin}`;
  const entity:LegalEntity={id:`legal-${state.dataset}-${bin}`,bin,name,formerNames:[],registrationEvents:[],dataset:state.dataset};
  const company:Company={id,name,formerNames:[],description:'Юридическое лицо установлено по БИН источника. Самостоятельная принадлежность к группе компаний не предполагается.',legalEntities:[entity],relations:[{legalEntityId:entity.id,role:'Юридическое лицо, представленное отдельным профилем',validFrom:null,validTo:null,basis:'Точное совпадение БИН, а не имени',evidenceIds:[],confirmed:true}],projectIds:[],projects:[],timeline:[],materialIds:[],metrics:[],report:{status:'missing',lastError:null,report:null,history:[]},synthetic:false,dataset:state.dataset};
  state.companies.push(company);
  return company;
}

function identifyProject(state:StoreState,input:IngestSourceInput,recordId:string):Project|null {
  if(input.normalized.identity){
    const identity=input.normalized.identity;
    if(identity.status!=='matched'||identity.subject?.type!=='project')return null;
    if(input.projectId&&input.projectId!==identity.subject.id)throw new Error('Сопоставленный ЖК не совпадает с целью сохранения');
    const matched=state.projects.find(project=>project.id===identity.subject!.id);if(!matched)throw new Error('Подтверждённый ЖК не найден');
    if(matched.redirectedTo)throw new RedirectedProjectError(matched.id,matched.redirectedTo);
    if(matched.archivedAt)throw new Error('ЖК убран из каталога. Для нового сбора создайте новое поручение.');
    return matched;
  }
  if(input.projectId){const project=state.projects.find(p=>p.id===input.projectId);if(!project)throw new Error('Проект задания не найден');if(project.archivedAt)throw new Error('ЖК убран из каталога. Для нового сбора создайте новое поручение.');if(project.redirectedTo)throw new RedirectedProjectError(project.id,project.redirectedTo);return project;}
  const existing=state.records.find(r=>r.id===recordId);
  if(existing?.projectId){const project=state.projects.find(p=>p.id===existing.projectId&&!p.archivedAt);if(project?.redirectedTo)throw new RedirectedProjectError(project.id,project.redirectedTo);if(project)return project;}
  const normalized=input.normalized;
  if(['homeportal-search','homeportal-detail'].includes(normalized.sourceId)){
    const same=state.records.find(r=>['homeportal-search','homeportal-detail'].includes(r.sourceId)&&r.externalId===normalized.externalId&&r.projectId);
    if(same){const project=state.projects.find(p=>p.id===same.projectId&&!p.archivedAt);if(project?.redirectedTo)throw new RedirectedProjectError(project.id,project.redirectedTo);if(project)return project;}
  }
  if(!normalized.project)return null;
  const region=state.regions.find(r=>r.id===input.regionId);
  const externalCityKey=['homeportal-search','homeportal-detail'].includes(normalized.sourceId)?'homeportal-search':normalized.sourceId;
  const externalCity=normalized.project.externalCityId;
  const city=region?.kind==='city'
    ? !externalCity||String(region.externalIds[externalCityKey]??'')===externalCity?region:undefined
    : state.regions.find(r=>r.kind==='city'&&r.parentId===region?.id&&String(r.externalIds[externalCityKey]??'')===externalCity);
  if(!city)return null;
  const area=state.regions.find(r=>r.id===city.parentId)||city;
  const now=new Date().toISOString();
  const nativeId=`project-${createHash('sha256').update(`${state.dataset==='demo'?'demo:':''}${normalized.sourceId}:${normalized.externalId}`).digest('hex').slice(0,32)}`;
  const id=state.projects.some(project=>project.id===nativeId&&project.archivedAt)?`${nativeId}-${randomUUID()}`:nativeId;
  const identityConfirmed=!!normalized.project.address&&['homeportal-search','homeportal-detail'].includes(normalized.sourceId);
  const stage:Project['stage']=identityConfirmed?(normalized.project.stage==='suspended'?'paused':normalized.project.stage):'unknown';
  const project:Project={id,name:normalized.project.name,formerNames:[],address:normalized.project.address||'Адрес не установлен',regionId:area.id,cityId:city.id,city:city.name,stage,companyId:null,companyName:'Компания не установлена',score:null,zone:null,unknownCount:6,highlights:['Новая находка источника. Отчет еще не подготовлен.'],reportAt:null,updateStatus:'missing',point:null,basisKinds:['unknown'],dataAvailability:'missing',synthetic:false,dataset:state.dataset,description:'Автоматически обнаруженная запись с сохраненным происхождением.',parts:normalized.project.parts.map((part,index)=>({id:`${id}-part-${createHash('sha256').update(part.externalId||part.name||String(index)).digest('hex').slice(0,16)}`,name:part.name,stage,deadlines:[],bases:[],geometries:[]})),participants:[],geometries:[],deadlines:[],bases:[],materialIds:[],timeline:[],report:{status:'missing',lastError:null,report:null,history:[]},risk:null,sourceUrls:[normalized.url],identityStatus:identityConfirmed?'confirmed':'needs_review',redirectedTo:null,createdAt:now,updatedAt:now};
  state.projects.push(project);
  if(!identityConfirmed)state.identityQueue.push({id:randomUUID(),kind:'discovery',projectId:id,candidateProjectId:null,materialId:null,reason:'Новая находка: требуется подтвердить принадлежность и обязательные поля. Совпадение имени недостаточно.',status:'pending',createdAt:now});
  return project;
}

function invalidateRemovedSourceLinks(state:StoreState,material:Material,previousLinks:Material['links'],contentHash:string):string[] {
  const removed=previousLinks.filter(link=>link.confirmed&&!material.links.some(current=>current.confirmed&&current.subject.type===link.subject.type&&current.subject.id===link.subject.id));
  if(!removed.length)return [];
  const affected=new Map<string,Subject>();
  for(const link of removed){
    affected.set(`${link.subject.type}:${link.subject.id}`,link.subject);
    if(link.subject.type==='project'){
      const project=state.projects.find(project=>project.id===link.subject.id);
      if(project)for(const company of state.companies)if(project.companyId===company.id||project.participants.some(participant=>participant.confirmed&&company.relations.some(relation=>relation.confirmed&&relation.legalEntityId===participant.legalEntityId)))affected.set(`company:${company.id}`,{type:'company',id:company.id});
    }else if(link.subject.type==='company'){
      const company=state.companies.find(company=>company.id===link.subject.id);
      for(const project of state.projects)if(!project.redirectedTo&&(link.legalEntityId?project.participants.some(participant=>participant.confirmed&&participant.legalEntityId===link.legalEntityId):project.companyId===link.subject.id||project.participants.some(participant=>participant.confirmed&&company?.relations.some(relation=>relation.confirmed&&relation.legalEntityId===participant.legalEntityId))))affected.set(`project:${project.id}`,{type:'project',id:project.id});
    }
  }
  const revision=createHash('sha256').update(JSON.stringify({materialId:material.id,contentHash,previousLinks,links:material.links})).digest('hex');
  const config=getConfig();
  for(const subject of affected.values()){
    if(subject.type!=='company')continue;
    const entity=state.companies.find(company=>company.id===subject.id);
    if(!entity)continue;
    entity.report.status='stale';
    // Reselect remaining sources instead of pinning the withdrawn capture.
    createJobInState(state,{kind:'analysis',key:`source-identity-${subject.type}-${subject.id}-${revision}`,subject,inputVersionIds:[],payload:{rulesVersion:config.analysisRulesVersion,analysisVersion:config.analysisVersion}});
  }
  return [...affected.values()].flatMap(subject=>subject.type==='project'?[subject.id]:[]);
}
const namedParticipantSchema = z.object({ name: z.string().min(1), bin: z.string().nullable(), role: z.string(),
  provenance: sourceIdentityChecksSchema.valueType.shape.evidence.element });
const namedIdentificationSchema = namedParticipantSchema.pick({ name: true, bin: true, provenance: true }).extend({
  rawHash: z.string().regex(/^[a-f0-9]{64}$/), fetchedAt: z.string().optional(), requestedUrl: z.string().optional() });
const developerLinkSchema = z.object({ url: z.string(), relation: z.literal('developer'),
  provenance: sourceIdentityChecksSchema.valueType.shape.evidence.element, selfIdentification: namedIdentificationSchema.optional() });
const nativeCatalogueProjectFactsSchema = z.object({
  provider: z.enum(['korter', 'kn']), sourceUrl: z.string().url(), name: z.string().min(1),
  address: z.string().optional(), developers: z.array(z.string().min(1)),
  provenance: z.object({ sourceUrl: z.string().url(), locator: z.string().min(1) }).passthrough(),
  parts: z.array(z.object({ sourcePartId: z.string().min(1), name: z.string().optional(), address: z.string().optional(),
    status: z.string().optional(), provenance: z.object({ sourceUrl: z.string().url(), locator: z.string().min(1) }).passthrough() }).passthrough()),
}).passthrough();
const namedClaimId = (basis: string): string | undefined => /^auto:named-company:([a-f0-9]{64});/u.exec(basis)?.[1];
const namedBinCapture = (basis: string): RegExpExecArray | null => /^auto:named-company-bin:([^;]+); capture:([^;]+);/u.exec(basis);
const ownsNamedParticipation = (basis: string): boolean => !!namedClaimId(basis)||!!namedBinCapture(basis);
type NamedCaptureProof = Omit<NamedCompanyClaim, 'id' | 'sourceJobId'>;

function scopedNamedParticipants(normalized: NormalizedSourceRecord, projectId: string): SourceParticipant[] {
  if(normalized.identity?.status!=='matched'||normalized.identity.subject?.type!=='project'||normalized.identity.subject.id!==projectId)return [];
  const parsed=z.array(namedParticipantSchema).safeParse(normalized.metadata.namedParticipants);
  const text=`${normalized.title}\n${normalized.text}`;
  return parsed.success?parsed.data.filter(person=>!!person.provenance.quote&&text.includes(person.provenance.quote)
    &&URL.canParse(person.provenance.sourceUrl)&&canonicalUrl(person.provenance.sourceUrl)===normalized.url):[];
}

/** A refreshed publisher capture must re-establish its own legal identity, not inherit an older self-name. */
function refreshNamedPublisherIdentity(state: StoreState, material: Material, normalized: NormalizedSourceRecord): Subject[] {
  const previous=material.versions.find(version=>version.id===material.currentVersionId);
  if(normalized.metadata.publisherIdentificationOnly!==true&&previous?.metadata?.publisherIdentificationOnly!==true)return [];
  const identification=namedIdentificationSchema.safeParse(normalized.metadata.selfIdentification);
  const owned=material.links.filter(link=>link.confirmed&&link.subject.type==='company'&&link.basis.startsWith('auto:source-identity:'));
  return owned.flatMap(link=>{
    const company=state.companies.find(company=>company.id===link.subject.id);
    const entity=identification.success&&identification.data.rawHash===normalized.rawHash&&URL.canParse(identification.data.provenance.sourceUrl)
      &&canonicalUrl(identification.data.provenance.sourceUrl)===normalized.url
      ?company?.legalEntities.find(entity=>legalNameKey(entity.name)===legalNameKey(identification.data.name)&&(!identification.data.bin||identification.data.bin===entity.bin)):undefined;
    const provenance=identification.success?[identification.data.provenance]:[];
    return applySourceIdentity(state,material,{...normalized,
      participants:entity&&identification.success?[{name:entity.name,bin:entity.bin,role:'legal_entity',provenance:identification.data.provenance}]:[],
      identity:{status:entity?'matched':'unrelated',subject:entity?link.subject as {type:'company';id:string}:null,method:'programmatic',evidence:provenance,
        reasons:[entity?'Собственное юридическое имя повторно установлено текущим сохраненным документом.':'Текущий документ больше не подтверждает прежнее собственное юридическое имя.']},
    },{companyId:link.subject.id});
  });
}

/** Strict in-flight lookup checks remain unchanged; graph continuity can use an explicit assertion in the new capture. */
function namedParticipationStillSupported(state: StoreState, claim: NamedCompanyClaim, bin: string,
  refreshed: { materialId: string; normalized: NormalizedSourceRecord }): boolean {
  const child=state.jobs.find(job=>job.id===claim.sourceJobId);
  const requestId=child?.payload.researchRequestId;
  if(typeof requestId!=='string')return false;
  if(currentNamedCompanyClaim(state,requestId,claim))return true;
  if(state.materials.find(material=>material.id===claim.materialId)?.sourceId!==child?.sourceId)return false;
  return namedCaptureStillSupported(state,claim,bin,refreshed);
}

function namedCaptureStillSupported(state: StoreState, claim: NamedCaptureProof, bin: string,
  refreshed: { materialId: string; normalized: NormalizedSourceRecord }, requireExplicitBin = false): boolean {
  const material=state.materials.find(material=>material.id===claim.materialId);
  const version=material?.versions.find(version=>version.id===material.currentVersionId);
  const project=state.projects.find(project=>project.id===claim.projectId&&!project.redirectedTo);
  const source=state.sourceVersions.find(source=>source.id===version?.sourceVersionId&&source.status==='available');
  const checks=sourceIdentityChecksSchema.safeParse(material?.metadata.identityChecks);
  const identity=checks.success?checks.data[`project:${claim.projectId}`]:undefined;
  if(!material||!version||!project||!source||source.sourceId!==material.sourceId||source.significantHash!==version.significantHash
    ||material.metadata.identityContentHash!==version.significantHash
    ||identity?.status!=='matched'||identity.subject?.type!=='project'||identity.subject.id!==claim.projectId
    ||!material.links.some(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===claim.projectId))return false;
  const isRefreshed=refreshed.materialId===material.id;
  let metadata=isRefreshed?refreshed.normalized.metadata:version.metadata??{};
  const target=z.object({projectId:z.string()}).safeParse(metadata.target);
  const sameTarget=target.success?target.data.projectId===claim.projectId
    :isRefreshed&&refreshed.normalized.identity?.subject?.type==='project'&&refreshed.normalized.identity.subject.id===claim.projectId;
  const participants=z.array(namedParticipantSchema).safeParse(metadata.namedParticipants);
  let observations: SourceParticipant[]=sameTarget?(isRefreshed?scopedNamedParticipants(refreshed.normalized,claim.projectId):participants.success?participants.data:[]):[];
  if(!sameTarget&&version.significantHash===claim.significantHash){
    // Another target's extraction is not a withdrawal. The immutable target-local proof
    // survives only unchanged source content, and must still occur in a refreshed body.
    const original=material.versions.find(capture=>capture.sourceVersionId===claim.sourceVersionId
      &&capture.rawHash===claim.rawHash&&capture.significantHash===claim.significantHash);
    const text=isRefreshed?`${refreshed.normalized.title}\n${refreshed.normalized.text}`:null;
    if(original&&(claim.selfIdentification||claim.provenance.quote&&(!text||text.includes(claim.provenance.quote)))){
      if(!claim.selfIdentification)observations=[claim];
      metadata=original.metadata??{};
    }
  }
  for(const person of claim.selfIdentification?[]:observations){
    if(person.name&&legalNameKey(person.name)===legalNameKey(claim.name)&&person.role===claim.role&&(!person.bin||person.bin===bin)
      &&(!requireExplicitBin||person.bin===bin)&&person.provenance.quote&&URL.canParse(person.provenance.sourceUrl)&&canonicalUrl(person.provenance.sourceUrl)===material.url)return true;
  }
  if(claim.role!=='developer'||!claim.selfIdentification)return false;
  const links=z.array(developerLinkSchema).safeParse(metadata.developerLinks);
  if(!links.success)return false;
  for(const link of links.data){
    const identification=link.selfIdentification;
    if(!identification||legalNameKey(identification.name)!==legalNameKey(claim.name)||identification.bin&&identification.bin!==bin
      ||!URL.canParse(link.provenance.sourceUrl)||canonicalUrl(link.provenance.sourceUrl)!==material.url)continue;
    for(const corporate of state.materials){
      if(!URL.canParse(identification.provenance.sourceUrl)||corporate.url!==canonicalUrl(identification.provenance.sourceUrl))continue;
      const capture=corporate.versions.find(version=>version.id===corporate.currentVersionId);
      const current=namedIdentificationSchema.safeParse(capture?.metadata?.selfIdentification);
      if(!current.success||legalNameKey(current.data.name)!==legalNameKey(claim.name)||current.data.bin&&current.data.bin!==bin
        ||!URL.canParse(current.data.provenance.sourceUrl)||canonicalUrl(current.data.provenance.sourceUrl)!==corporate.url
        ||link.url!==identification.requestedUrl&&(!URL.canParse(link.url)||canonicalUrl(link.url)!==corporate.url))continue;
      const preserved=state.sourceVersions.find(source=>source.id===capture?.sourceVersionId&&source.status==='available');
      if(capture&&preserved&&capture.rawHash===current.data.rawHash&&preserved.rawHash===capture.rawHash
        &&preserved.significantHash===capture.significantHash)return true;
    }
  }
  return false;
}

function namedBinParticipationStillSupported(state: StoreState, project: Project, participant: Project['participants'][number],
  capture: RegExpExecArray, refreshed: { materialId: string; normalized: NormalizedSourceRecord }): boolean {
  const material=state.materials.find(material=>material.id===capture[1]);
  const version=material?.versions.find(version=>version.id===capture[2]);
  const target=z.object({projectId:z.string()}).safeParse(version?.metadata?.target);
  const participants=z.array(namedParticipantSchema).safeParse(version?.metadata?.namedParticipants);
  if(!material||!version||target.success&&target.data.projectId!==project.id||!participants.success)return false;
  const proof=participants.data.find(person=>person.bin===participant.bin&&person.role===participant.role
    &&legalNameKey(person.name)===legalNameKey(participant.legalEntityName));
  return !!proof&&namedCaptureStillSupported(state,{...proof,projectId:project.id,materialId:material.id,
    sourceVersionId:version.sourceVersionId,rawHash:version.rawHash,significantHash:version.significantHash},participant.bin,refreshed,true);
}

function invalidateUnsupportedNamedLinks(state: StoreState, refreshed: { materialId: string; normalized: NormalizedSourceRecord }): string[] {
  const claims=new Map(state.jobs.flatMap(namedCompanyClaims).map(claim=>[claim.id,claim]));
  const affected=new Map<string,Subject>();
  for(const project of state.projects){
    const withdrawn=project.participants.filter(participant=>{
      if(!participant.confirmed)return false;
      const id=namedClaimId(participant.basis);
      if(id)return !claims.has(id)||!namedParticipationStillSupported(state,claims.get(id)!,participant.bin,refreshed);
      const capture=namedBinCapture(participant.basis);
      return !!capture&&!namedBinParticipationStillSupported(state,project,participant,capture,refreshed);
    });
    if(!withdrawn.length)continue;
    for(const participant of withdrawn)participant.confirmed=false;
    const companies=state.companies.filter(company=>withdrawn.some(participant=>company.relations.some(relation=>relation.confirmed&&relation.legalEntityId===participant.legalEntityId)));
    if(project.namedCompanyPrimaryClaimId&&withdrawn.some(participant=>namedClaimId(participant.basis)===project.namedCompanyPrimaryClaimId)){
      const company=state.companies.find(company=>company.id===project.companyId);
      const remaining=project.participants.find(participant=>participant.confirmed&&participant.role==='developer'
        &&company?.relations.some(relation=>relation.confirmed&&relation.legalEntityId===participant.legalEntityId));
      if(remaining){const id=namedClaimId(remaining.basis);if(id)project.namedCompanyPrimaryClaimId=id;else delete project.namedCompanyPrimaryClaimId;}
      else{project.companyId=null;project.companyName='Компания не установлена';delete project.namedCompanyPrimaryClaimId;}
    }
    for(const company of companies){
      if(project.companyId!==company.id&&!project.participants.some(participant=>participant.confirmed
        &&company.relations.some(relation=>relation.confirmed&&relation.legalEntityId===participant.legalEntityId))){
        company.projectIds=company.projectIds.filter(id=>id!==project.id);
        company.projects=company.projects.filter(item=>item.id!==project.id);
      }
      affected.set(`company:${company.id}`,{type:'company',id:company.id});
    }
    project.updatedAt=new Date().toISOString();
    affected.set(`project:${project.id}`,{type:'project',id:project.id});
  }
  if(!affected.size)return [];
  const revision=createHash('sha256').update(JSON.stringify(state.projects.map(project=>({id:project.id,companyId:project.companyId,participants:project.participants})))).digest('hex');
  const config=getConfig();
  for(const subject of affected.values()){
    if(subject.type==='project')continue;
    const entity=state.companies.find(company=>company.id===subject.id);
    if(entity)entity.report.status='stale';
    createJobInState(state,{kind:'analysis',key:`named-company-links-${subject.type}-${subject.id}-${revision}`,subject,inputVersionIds:[],
      payload:{rulesVersion:config.analysisRulesVersion,analysisVersion:config.analysisVersion}});
  }
  return [...affected.values()].flatMap(subject=>subject.type==='project'?[subject.id]:[]);
}

function applySourceProjectFacts(state: StoreState, project: Project, material: Material, normalized: NormalizedSourceRecord,
  sourceVersionId: string, evidence: Evidence[], acquired: boolean): void {
      if (normalized.metadata.projectLocationScope === 'project_media_only') return;
      const reported = normalized.metadata.sourceReported;
      if (normalized.project && ['homeportal-search', 'homeportal-detail'].includes(normalized.sourceId)
        && reported && typeof reported === 'object' && 'cadastralNumber' in reported) {
        const cadastral = typeof reported.cadastralNumber === 'string' ? reported.cadastralNumber.replace(/[-:\s]/g, '') : '';
        project.cadastralNumbers = /^\d{12}$/.test(cadastral)
          ? [`${cadastral.slice(0, 2)}-${cadastral.slice(2, 5)}-${cadastral.slice(5, 8)}-${cadastral.slice(8)}`] : [];
      }
      if(normalized.project){
        const aggregator=normalized.sourceId==='krisha-projects';
        const sourceName=normalized.project.name.trim();
        const sameName=projectSearchName(sourceName).normalize('NFKC').toLocaleLowerCase('ru')
          ===projectSearchName(project.name).normalize('NFKC').toLocaleLowerCase('ru');
        const localMatch=matchSourceTarget(normalized.text,{projectId:project.id,projectName:sourceName,city:project.city},normalized.url);
        // Enrich spelling from an acquired, matched local card; this is not identity confirmation.
        // Aggregators may improve user casing, but cannot rename a different complex or add a phase.
        const sourcedName=['homeportal-search','homeportal-detail','krisha-projects'].includes(normalized.sourceId)
          && sameName && localMatch.status==='matched' && acquired
          && (!aggregator || project.name===project.name.toLocaleLowerCase('ru'))
          && (!normalized.identity || normalized.identity.status==='matched' && normalized.identity.subject?.type==='project' && normalized.identity.subject.id===project.id);
        if(sourcedName&&project.name!==sourceName){
          project.formerNames=[...new Set([...project.formerNames,project.name])];project.name=sourceName;
          material.metadata.canonicalProjectName={name:sourceName,projectId:project.id,sourceVersionId,rawHash:normalized.rawHash,
            sourceUrl:normalized.url,provenance:normalized.provenance};
        }
        if(normalized.project.address&&(!aggregator||!project.address.trim()))project.address=normalized.project.address;
        // Catalog claims remain source facts; only the native official project record changes its stage.
        if(['homeportal-search','homeportal-detail'].includes(normalized.sourceId)&&normalized.project.stage!=='unknown')project.stage=normalized.project.stage==='suspended'?'paused':normalized.project.stage;
      }
      const projectLink=material.links.find(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===project.id);
      if(projectLink&&['homeportal-search','homeportal-detail'].includes(normalized.sourceId)&&normalized.project?.parts.length){
        const nativePartIds=normalized.project.parts.map((part,index)=>`${project.id}-part-${createHash('sha256')
          .update(part.externalId||part.name||String(index)).digest('hex').slice(0,16)}`)
          .filter(id=>project.parts.some(part=>part.id===id));
        if(nativePartIds.length)projectLink.partIds=[...new Set(nativePartIds)].sort();
      }
      const scopedParticipants=scopedNamedParticipants(normalized,project.id);
      // Generic and DOM parsers may report the same mentioned BIN with different locators.
      // Only the validated target-local assertion owns this newly supported path.
      for(const person of [...normalized.participants.filter(person=>person.role!=='mentioned'),
        ...scopedParticipants.filter(person=>person.role==='mentioned')]){
        if(!person.bin||!/^\d{12}$/.test(person.bin)||!person.name)continue;
        const roles=['developer','authorized_company','general_contractor','customer','brand_owner','designer_supervisor','technical_supervisor','mentioned'];
        if(!roles.includes(person.role))continue;
        const company=addCompanyForParticipant(state,person.bin,person.name);
        const entity=company.legalEntities.find(e=>e.bin===person.bin)!;
        const ownedMention=person.role==='mentioned';
        const basis=ownedMention?`auto:named-company-bin:${material.id}; capture:${material.currentVersionId}; БИН и связь с ЖК указаны источником: ${person.provenance.locator}`
          :`БИН и роль указаны источником: ${person.provenance.locator}`;
        if(!project.participants.some(p=>p.confirmed&&p.legalEntityId===entity.id&&p.role===person.role
          &&(!ownsNamedParticipation(p.basis)||ownedMention&&namedBinCapture(p.basis)?.[1]===material.id))){
          project.participants.push({id:randomUUID(),legalEntityId:entity.id,legalEntityName:entity.name,bin:entity.bin,role:person.role as Project['participants'][number]['role'],projectId:project.id,partIds:[],validFrom:null,validTo:null,evidenceIds:evidence.filter(e=>e.text.includes(person.bin!)).map(e=>e.id),basis,confirmed:true});
        }
        if(person.role==='developer'&&(!project.companyId||project.companyId===company.id)){
          project.companyId=company.id;project.companyName=company.name;delete project.namedCompanyPrimaryClaimId;
        }
        if(!company.projectIds.includes(project.id))company.projectIds.push(project.id);
      }
      // Retain a single native developer label without manufacturing a legal entity or participation.
      const nativeDeveloperNames = ['homeportal-search', 'homeportal-detail'].includes(normalized.sourceId)
        ? [...new Set(normalized.participants.filter(person => person.role === 'developer' && person.name?.trim()
          && (!person.bin || !/^\d{12}$/u.test(person.bin))).map(person => person.name!.trim()))] : [];
      if(nativeDeveloperNames.length===1 && project.companyId===null
        && (!project.companyName.trim() || project.companyName==='Компания не установлена')){
        project.companyName=nativeDeveloperNames[0]!;
      }
      const currentVersion=material.versions.find(version=>version.id===material.currentVersionId
        &&version.sourceVersionId===sourceVersionId);
      const identityChecks=sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
      const catalogueMatch=identityChecks.success?identityChecks.data[`project:${project.id}`]:undefined;
      const rawCatalogue=nativeCatalogueProjectFactsSchema.safeParse(normalized.metadata.nativeCatalogue);
      const confirmedCatalogue=currentVersion&&currentVersion.sourceVersionId===sourceVersionId
        &&material.metadata.identityContentHash===currentVersion.significantHash
        &&['public-web','public-web-search'].includes(material.sourceId)
        &&catalogueMatch?.status==='matched'&&['programmatic','model'].includes(catalogueMatch.method)
        &&catalogueMatch.subject?.type==='project'&&catalogueMatch.subject.id===project.id
        &&material.links.some(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===project.id)
        &&rawCatalogue.success&&isNativeHousingCatalogueCard(normalized.url,rawCatalogue.data)
        &&canonicalUrl(rawCatalogue.data.provenance.sourceUrl)===canonicalUrl(normalized.url)
        ?rawCatalogue.data:undefined;
      if(confirmedCatalogue){
        const catalogueAddress=confirmedCatalogue.address?.trim();
        if(catalogueAddress&&(!project.address.trim()||project.address==='Адрес не установлен')){
          project.address=catalogueAddress;
        }
        const developerNames=[...new Set(confirmedCatalogue.developers.map(name=>name.trim()).filter(Boolean))];
        if(developerNames.length===1&&project.companyId===null
          &&(!project.companyName.trim()||project.companyName==='Компания не установлена')){
          project.companyName=developerNames[0]!;
        }
        const partIds:string[]=[];
        for(const part of confirmedCatalogue.parts){
          const sourcePartId=part.sourcePartId.trim();
          // Keep an unnamed source building distinct without inventing a human name.
          const name=part.name?.trim()||sourcePartId;
          if(!sourcePartId||canonicalUrl(part.provenance.sourceUrl)!==canonicalUrl(normalized.url))continue;
          const id=`${project.id}-part-${createHash('sha256').update(`${confirmedCatalogue.provider}:${sourcePartId}`).digest('hex').slice(0,16)}`;
          const status=part.status?.trim()??'';
          const stage:Project['stage']=/^(?:сдан(?:а|о|ы)?(?:\s+в эксплуатацию)?|построен(?:а|о|ы)?)$/iu.test(status)
            ?'commissioned':/^(?:строится|строящийся|строящаяся|строящееся|construction)$/iu.test(status)?'construction':'unknown';
          const existingPart=project.parts.find(candidate=>candidate.id===id);
          if(existingPart){
            existingPart.name=name;
            if(stage!=='unknown')existingPart.stage=stage;
          }else project.parts.push({id,name,stage,deadlines:[],bases:[],geometries:[]});
          partIds.push(id);
        }
        const link=material.links.find(candidate=>candidate.confirmed&&candidate.subject.type==='project'&&candidate.subject.id===project.id);
        if(link&&partIds.length)link.partIds=[...new Set(partIds)].sort();
      }
}

function assertActiveResearchSave(state:StoreState,research?:{requestId:string;sourceJobId:string}):void{
  if(!research)return;
  const root=state.jobs.find(job=>job.id===research.requestId);
  const source=state.jobs.find(job=>job.id===research.sourceJobId);
  if(!root||!source||root.cancelRequested||root.status==='cancelled'||source.cancelRequested||source.status==='cancelled')
    throw new Error('Исследование остановлено оператором');
}

export async function ingestSourceRecord(input:IngestSourceInput):Promise<IngestSourceResult>{
  const normalized={...input.normalized,metadata:{...input.normalized.metadata}};
  const verifiedReview=await verifyMaterialReview(normalized);
  let semanticReview=verifiedReview?.pointer;
  let materialIdentity=verifiedReview?{capture:verifiedReview.capture,review:verifiedReview.review,normalized,target:input.target,
    projectLocationWitnesses:await loadProjectLocationWitnesses(input.target)}:undefined;
  let classificationReview=verifiedReview;
  if(!/^[a-f0-9]{64}$/.test(normalized.rawHash)||!/^[a-f0-9]{64}$/.test(normalized.significantHash)||!/^[a-f0-9]{64}$/.test(normalized.normalizedHash))throw new Error('Адаптер должен вернуть SHA-256 исходного и значимого содержимого');
  const contentType=normalized.kind==='document'&&input.document&&isPdfDocument(input.document)?'application/pdf':input.document?.contentType||'text/plain; charset=utf-8';
  const raw=input.document?.body||(normalized.metadata.materialCaptureStatus==='unavailable'?new Uint8Array():Buffer.from(normalized.text,'utf8'));
  const original=raw.length?await storage.put(raw,'private',input.document&&normalized.kind==='document'?{documentMaxBytes:raw.length}:undefined):null;
  const discoveredProfileUrl=normalized.metadata.discoveredOn;
  const profileInventory=normalized.metadata.profileInventory;
  let socialProfileMaterialIds:string[]=[];
  if(!input.residentSubmission&&verifiedReview?.capture.origin.contentType===INSTAGRAM_POST_TYPE
    &&normalized.metadata.linkRelation==='instagram_post'&&typeof discoveredProfileUrl==='string'
    &&profileInventory&&typeof profileInventory==='object'&&!Array.isArray(profileInventory)
    &&(profileInventory as Record<string,unknown>).sourceUrl===discoveredProfileUrl){
    let validInstagramProfileUrl=false;
    try{validInstagramProfileUrl=isInstagramInventoryUrl(discoveredProfileUrl);}catch{/* Invalid discovery metadata cannot select a profile dependency. */}
    if(validInstagramProfileUrl){
      socialProfileMaterialIds=(await getPool().query<{id:string}>(
        `SELECT id FROM materials WHERE dataset=${getActiveDatasetSql()} AND source_id=$1 AND payload->>'url'=$2 ORDER BY id`,
        [normalized.sourceId,discoveredProfileUrl])).rows.map(row=>row.id);
    }
  }
  const affectedProjectIds=new Set<string>();
  const result=await mutateState(async state=>{
    assertActiveResearchSave(state,input.research);
    // Retained links can name a removed project; only live scoped projects need a risk refresh.
    for(const project of state.projects)affectedProjectIds.add(project.id);
    const source=state.sources.find(s=>s.id===normalized.sourceId);if(!source)throw new Error(`Источник ${normalized.sourceId} отсутствует. Выполните db:seed.`);
    const recordId=input.recordId||state.records.find(r=>r.sourceId===normalized.sourceId&&r.externalId===normalized.externalId)?.id||`record-${createHash('sha256').update(`${state.dataset}:${normalized.sourceId}:${normalized.externalId}`).digest('hex').slice(0,40)}`;
    let record=state.records.find(r=>r.id===recordId);
    const newRecord=!record;
    let material=state.materials.find(m=>m.id===(input.materialId||record?.materialId));
    if(!input.residentSubmission&&verifiedReview&&material){
      const current=material.versions.find(version=>version.id===material!.currentVersionId);
      if(current?.rawHash===normalized.rawHash){
        try{
          const retained=await readArchivedMaterialReview(current.metadata?.pageReview);
          if(shouldRetainMaterialReview(retained,verifiedReview)){
            classificationReview=retained;
            semanticReview=retained.pointer;
            normalized.metadata.pageReview=retained.pointer;
            if(materialIdentity)materialIdentity={...materialIdentity,capture:retained.capture,review:retained.review};
          }
        }catch{/* A missing or invalid prior archive cannot support retained classification. */}
      }
    }
    if(!input.residentSubmission&&materialIdentity)revalidateMaterialIdentity(state,material,materialIdentity);
    const project=input.residentSubmission?null:identifyProject(state,{...input,normalized},recordId);
    if(project)affectedProjectIds.add(project.id);
    const priorVersionId=material?.currentVersionId;
    const priorDocument=material?.versions.find(version=>version.id===priorVersionId);
    const websiteAssociationChecked=!input.residentSubmission&&!!input.document&&!!input.target?.projectId&&input.document.contentType.includes('html')
      &&['public-web-search','project-documents','developer-page'].includes(source.adapterId);
    if(websiteAssociationChecked&&normalized.metadata.websitePresence===undefined){
      const retained=priorDocument?.rawHash===normalized.rawHash?priorDocument.metadata?.websitePresence:undefined;
      const nativeProof=z.object({nativeContactSupport:z.object({sourceId:z.string(),sourceVersionId:z.string(),scope:z.literal('whole_complex')})}).safeParse(retained);
      if(retained&&!nativeProof.success)normalized.metadata.websitePresence=structuredClone(retained);
      else{
        const presence=await loadTargetWebPresence(input.target!);
        const associated=nativeContactWebsitePresence(input.document!,input.target!,normalized.identity,presence.nativeProjectContacts??[]);
        if(associated){
          if(associated.selfIdentification.rawHash!==normalized.rawHash)throw new Error('Подтверждение сайта не соответствует полученным байтам');
          associated.selfIdentification.sourceId=source.id;
          normalized.metadata.websitePresence=associated;
        }
      }
    }
    if(normalized.metadata.publicDocument===undefined&&priorDocument?.rawHash===normalized.rawHash&&priorDocument.metadata?.publicDocument){
      const metadata={...normalized.metadata,publicDocument:priorDocument.metadata.publicDocument};
      if(publicDocumentPermission(metadata,normalized.rawHash,contentType,normalized.url))normalized.metadata.publicDocument=structuredClone(metadata.publicDocument);
    }
    // Only ingestion can grant a selected native creative quotation; adapters and retained metadata cannot.
    normalized.metadata.nativeAdQuotation=null;
    const nativeQuotation=input.residentSubmission?null:prepareNativeAdvertisementQuotation(source,normalized,input.target,input.document);
    const quotationProject=nativeQuotation&&state.projects.find(item=>item.id===nativeQuotation.projectId);
    if(nativeQuotation&&quotationProject?.identityStatus==='confirmed'&&!quotationProject.redirectedTo
      &&state.regions.some(region=>region.id===quotationProject.cityId&&region.publicEnabled)
      &&state.regions.some(region=>region.id===quotationProject.regionId&&region.publicEnabled)){
      const publishedQuotations:string[]=[];
      if(material)for(const published of state.materials){
        if(published.id!==material.id&&published.originalPublicationId!==material.id)continue;
        for(const version of published.versions){
          const copy=version.metadata?.nativeCreativeTextProof;
          if(!copy||typeof copy!=='object'||!('copyTextHash'in copy)||copy.copyTextHash!==nativeQuotation.creativeCopy.copyTextHash)continue;
          for(const fragment of version.fragments)if(fragment.public&&fragment.locator?.startsWith('public-native-ad-quotation:'))publishedQuotations.push(fragment.text);
        }
      }
      publishedQuotations.push(nativeQuotation.text);
      if(quotationPublicationSize(normalized.text,publishedQuotations)<=Math.min(1000,Math.floor(normalized.text.length*0.2)))normalized.metadata.nativeAdQuotation=nativeQuotation;
    }
    const publication=input.residentSubmission?null:prepareSourcePublication(source,normalized,input.document);
    const publicDisplay=publication!==null;
    const publishedText=publication?.text??normalized.text;
    const publishedPages=publication?.pages??normalized.pages;
    const publicExtractionVersion=materialReviewVersion(publicationExtractionVersion(normalized,publication?.extractionVersion??normalized.parserVersion,websiteAssociationChecked),semanticReview);
    const previousMaterial=material&&material.rights!=='public'&&publication?material:null;
    if(previousMaterial)material=state.materials.find(item=>item.id===`material-${createHash('sha256').update(`${recordId}:public`).digest('hex').slice(0,32)}`);
    const allowedAi=mayUseMaterialInAi(source,normalized.metadata);
    const publicCopy=publication&&!hasNativeAdvertisementQuotationPurpose({metadata:normalized.metadata})?await storage.put(publication.textOnly?Buffer.from(publishedText,'utf8'):raw,'public',
      !publication.textOnly&&normalized.kind==='document'&&normalized.metadata.publicDocument?{documentMaxBytes:raw.length}:undefined):null;
    if(!material){
      material={id:`material-${createHash('sha256').update(previousMaterial?`${recordId}:public`:recordId).digest('hex').slice(0,32)}`,title:normalized.title,kind:input.residentReport?'observation':KIND_MAP[normalized.kind],sourceId:source.id,sourceName:source.name,url:normalized.url,author:typeof normalized.metadata.author==='string'?normalized.metadata.author:null,language:'unknown',rights:publicDisplay?'public':'metadata_only',versions:[],currentVersionId:'',links:[],report:{status:'missing',lastError:null,report:null,history:[]},timeline:[],synthetic:false,dataset:state.dataset,originalPublicationId:previousMaterial?.id??null,repostIds:[],metadata:{...normalized.metadata,warnings:normalized.warnings}};
      state.materials.push(material);
    }
    material.metadata={...material.metadata,...normalized.metadata,warnings:normalized.warnings,...(publication?{publicationBasis:publication.basis,publicTextOnly:publication.textOnly}:{}),...(previousMaterial?{originalMaterialId:previousMaterial.id}:{}),
      ...(input.residentSubmission?{residentOrigin:'telegram',residentSubmission:true,residentReport:input.residentReport===true,
        residentSubmissionId:input.residentSubmissionId??material.metadata.residentSubmissionId,
        residentSubmissionItemId:input.residentSubmissionItemId??material.metadata.residentSubmissionItemId,
        residentTargetProjectId:input.target?.projectId??material.metadata.residentTargetProjectId,
        residentAssertion:'submitter_reported_unverified'}:{})};
    material.metadata.projectLocationScope=normalized.metadata.projectLocationScope;
    material.metadata.projectLocationWitnesses=normalized.metadata.projectLocationWitnesses;
    if(previousMaterial){
      previousMaterial.metadata.supersededByMaterialId=material.id;
      for(const older of state.materials.filter(item=>item.id!==material!.id&&item.metadata.originalMaterialId===previousMaterial.id))older.metadata.supersededByMaterialId=material.id;
      for(const job of state.jobs.filter(item=>item.kind==='analysis'&&item.subject?.type==='material'&&item.subject.id===previousMaterial.id&&!['completed','failed','cancelled'].includes(item.status))){job.cancelRequested=true;if(job.status!=='running')job.status='cancelled';}
    }
    const previousLinks=material.links;
    const currentCapture=material.versions.find(version=>version.id===material.currentVersionId);
    // A direct refresh of identical bytes retains its previously captured incoming-link proof.
    // Changed bytes require a fresh source-backed discovery rather than inherited domain trust.
    if(normalized.metadata.websitePresence===undefined&&currentCapture?.rawHash===normalized.rawHash&&currentCapture.metadata?.websitePresence
      &&(!websiteAssociationChecked||!z.object({nativeContactSupport:z.object({sourceId:z.string(),sourceVersionId:z.string(),scope:z.literal('whole_complex')})}).safeParse(currentCapture.metadata.websitePresence).success)){
      normalized.metadata.websitePresence=structuredClone(currentCapture.metadata.websitePresence);
      material.metadata.websitePresence=normalized.metadata.websitePresence;
    }
    if(websiteAssociationChecked&&normalized.metadata.websitePresence===undefined)delete material.metadata.websitePresence;
    if(['public-web-search','project-documents'].includes(source.adapterId)&&currentCapture?.rawHash===normalized.rawHash&&material.metadata.identityContentHash===currentCapture.significantHash){
      // Legacy public-web hashes included query scope. Identical original bytes retain verified decisions during the cutover.
      material.metadata.identityContentHash=normalized.significantHash;
    }
    const changedLinks=input.residentSubmission?[]:[...refreshNamedPublisherIdentity(state,material,normalized),...applySourceIdentity(state,material,normalized,input.target)];
    if(!input.residentSubmission)for(const projectId of invalidateRemovedSourceLinks(state,material,previousLinks,normalized.significantHash))affectedProjectIds.add(projectId);
    if(!input.residentSubmission&&project&&!normalized.identity&&!material.links.some(l=>l.subject.type==='project'&&l.subject.id===project.id))material.links.push({id:randomUUID(),subject:{type:'project',id:project.id},partIds:[],legalEntityId:null,basis:`Точный внешний ID ${source.id}:${normalized.externalId}`,confirmed:project.identityStatus==='confirmed',validFrom:null,validTo:null});
    const confirmedProjectLinks=normalized.identity?material.links.filter(link=>link.confirmed&&link.subject.type==='project'):null;
    const recordProjectId=input.residentSubmission?null:confirmedProjectLinks?confirmedProjectLinks.length===1?confirmedProjectLinks[0]!.subject.id:null:project?.id??record?.projectId??null;
    const resultProjectId=input.residentSubmission?null:project?.id??(input.target?.companyId?null:recordProjectId);
    const observedAt=input.observation?.checkedAt??normalized.fetchedAt;
    const publisherFailed=!!input.observation&&input.observation.status!=='available';
    if(!record){record={id:recordId,sourceId:source.id,externalId:normalized.externalId,url:normalized.url,projectId:recordProjectId,materialId:material.id,firstSeenAt:normalized.fetchedAt,lastSeenAt:observedAt,lastSuccessfulCheckAt:publisherFailed?null:normalized.fetchedAt,metadata:{}};state.records.push(record);}else{record.lastSeenAt=observedAt;if(!publisherFailed)record.lastSuccessfulCheckAt=normalized.fetchedAt;record.projectId=recordProjectId;record.materialId=material.id;}
    const existing=state.sourceVersions.find(v=>v.sourceRecordId===recordId&&v.significantHash===normalized.significantHash);
    const sourceVersionId=existing?.id||`sv-${createHash('sha256').update(`${recordId}:${normalized.significantHash}`).digest('hex')}`;
    const nativeWebsite=z.object({nativeContactSupport:z.object({sourceId:z.string(),sourceVersionId:z.string(),scope:z.literal('whole_complex')}),selfIdentification:z.record(z.string(),z.unknown())}).safeParse(normalized.metadata.websitePresence);
    if(nativeWebsite.success){
      const proof=normalized.metadata.websitePresence as {selfIdentification:Record<string,unknown>};
      proof.selfIdentification.sourceVersionId=sourceVersionId;
    }
    const analysisInput=source.config.aiUse===true&&allowedAi&&(publication?.textOnly===true||hasAuthorizedPublisherArticleText(normalized))&&normalized.text.trim()
      ? await storeSourceReading({text:normalized.text,sourceVersionId,rawHash:normalized.rawHash,significantHash:normalized.significantHash,extractionVersion:publicExtractionVersion})
      : null;
    const extractionVersion=analysisInput?withSourceReadingVersion(publicExtractionVersion,analysisInput):`${publicExtractionVersion}:capture-1:${normalized.rawHash}`;
    state.observations.push({id:randomUUID(),sourceRecordId:recordId,sourceVersionId:publisherFailed?null:sourceVersionId,observedAt,rawHash:publisherFailed?null:normalized.rawHash,status:input.observation?.status??'available',httpStatus:input.observation?.httpStatus??(publisherFailed?null:input.document?.status??200),error:publisherFailed?input.observation!.message:null});
    // Current permission revocation blocks reading, not retention of an already saved private extraction.
    const retainedExtraction=publisherFailed&&normalized.metadata.retainedPublisherCapture&&!allowedAi
      ? material.versions.findLast(v=>v.sourceVersionId===sourceVersionId&&v.rawHash===normalized.rawHash&&v.text===publishedText
        &&(v.metadata?.analysisInput as {extractionVersion?:string}|undefined)?.extractionVersion===publicExtractionVersion):undefined;
    // Equal semantic content can come from different captures; never reuse another capture's immutable extraction.
    const baseExtraction=retainedExtraction??material.versions.find(v=>v.sourceVersionId===sourceVersionId&&v.extractionVersion===extractionVersion&&v.rawHash===normalized.rawHash);
    // An ordinary unchanged refresh keeps its immutable image derivative rather than downgrading to the caption-only parent.
    const existingExtraction=baseExtraction&&(material.versions.findLast(version=>version.sourceVersionId===sourceVersionId&&version.rawHash===baseExtraction.rawHash
      &&version.metadata?.nativeAdImageBaseVersionId===baseExtraction.id&&nativeAdImageOcrReadings(version.metadata).length>0)??baseExtraction);
    const restoredCurrent=!!existingExtraction&&material.currentVersionId!==existingExtraction.id;
    if(!existing)state.sourceVersions.push({id:sourceVersionId,sourceRecordId:recordId,sourceId:source.id,externalId:normalized.externalId,url:normalized.url,rawHash:normalized.rawHash,significantHash:normalized.significantHash,normalizedHash:normalized.normalizedHash,storageKey:original?.key||null,publicStorageKey:publication?.textOnly?null:publicCopy?.key||null,contentType,byteLength:raw.length,fetchedAt:normalized.fetchedAt,sourceCreatedAt:sourcedDate(normalized.dates,['issued_at','source_created_at','signed_at']),publishedAt:sourcedDate(normalized.dates,['published_at']),sourceModifiedAt:sourcedDate(normalized.dates,['source_modified_at']),status:'available',metadata:{...normalized.metadata,provenance:normalized.provenance,warnings:normalized.warnings}});
    const versionNumber=material.versions.length+1;
    const versionId=`${material.id}-v${versionNumber}`;
    const publicEvidence=publicDisplay&&material.rights==='public';
    const evidence:Evidence[]=existingExtraction?existingExtraction.fragments:publishedPages.flatMap(page=>page.fragments.length?page.fragments.map((fragment,index)=>({id:`${versionId}-p${page.number}-${index}`,materialId:material!.id,sourceVersionId,extractionVersion,page:page.number,locator:fragment.locator||`page:${page.number}:text:${fragment.start}-${fragment.end}`,text:fragment.text,bbox:fragment.bounds||null,public:publicEvidence})):page.text?[{id:`${versionId}-p${page.number}-0`,materialId:material!.id,sourceVersionId,extractionVersion,page:page.number,locator:`page:${page.number}`,text:page.text,bbox:null,public:publicEvidence}]:[]);
    if(!evidence.length&&publishedText)evidence.push({id:`${versionId}-text`,materialId:material.id,sourceVersionId,extractionVersion,page:null,locator:'normalized:text',text:publishedText,public:publicEvidence});
    const canAnalyze=allowedAi&&(!normalized.identity||normalized.identity.status==='matched')&&(material.rights==='public'||material.rights==='metadata_only')
      &&(evidence.some(fragment=>fragment.public)||!!analysisInput&&evidence.some(fragment=>!fragment.public));
    if(!existingExtraction){
    material.versions.push({id:versionId,sourceVersionId,version:versionNumber,title:normalized.title,text:publishedText,extractionVersion,extractionStatus:normalized.extractionStatus==='unsupported'?'failed':normalized.extractionStatus,fragments:evidence,createdAt:new Date().toISOString(),sourceCreatedAt:sourcedDate(normalized.dates,['issued_at','source_created_at','signed_at']),publishedAt:sourcedDate(normalized.dates,['published_at']),fetchedAt:normalized.fetchedAt,storageKey:original?.key||null,publicStorageKey:publicCopy?.key||null,contentType:publication?.textOnly?'text/plain; charset=utf-8':contentType,rawHash:normalized.rawHash,significantHash:normalized.significantHash,metadata:{...structuredClone(normalized.metadata),...(publication?{publicationBasis:publication.basis,publicTextOnly:publication.textOnly}:{}),analysisInput:analysisInput??undefined},terms:[]});
    material.currentVersionId=versionId;material.title=normalized.title;
    }
    if(existingExtraction){material.currentVersionId=existingExtraction.id;material.title=existingExtraction.title;}

    const sourceIdentityChecks=sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
    const sourceProjectCheck=sourceIdentityChecks.success?sourceIdentityChecks.data[`project:${project?.id}`]:undefined;
    const sourceVersion=material.versions.find(version=>version.id===material.currentVersionId
      &&version.sourceVersionId===sourceVersionId);
    const matchedProjectIdentity=!!project&&!!sourceVersion&&material.metadata.identityContentHash===sourceVersion.significantHash
      &&sourceProjectCheck?.status==='matched'&&sourceProjectCheck.subject?.type==='project'
      &&sourceProjectCheck.subject.id===project.id
      &&material.links.some(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===project.id);
    const nativeHomeportalId=project&&`project-${createHash('sha256').update(`${state.dataset==='demo'?'demo:':''}${normalized.sourceId}:${normalized.externalId}`).digest('hex').slice(0,32)}`;
    const exactHomeportalIdentity=!!project&&!normalized.identity&&['homeportal-search','homeportal-detail'].includes(normalized.sourceId)
      &&project.id===nativeHomeportalId&&project.identityStatus==='confirmed'&&!project.redirectedTo
      &&(!sourceProjectCheck||sourceProjectCheck.status==='matched'&&sourceProjectCheck.subject?.type==='project'
        &&sourceProjectCheck.subject.id===project.id)
      &&material.links.some(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===project.id);
    if(project&&!input.residentSubmission&&!project.redirectedTo&&(matchedProjectIdentity||exactHomeportalIdentity)&&sourceVersion){
      applySourceProjectFacts(state,project,material,normalized,sourceVersionId,sourceVersion.fragments,!!sourceVersion.storageKey);
    }
    material.kind=input.residentReport?'observation':input.residentSubmission?material.kind
      :classificationReview&&materialIdentity&&sourceVersion&&material.currentVersionId===sourceVersion.id
        ?await persistedMaterialKind(state,material,sourceVersion,normalized,classificationReview.capture,classificationReview.review,input.target)
        :KIND_MAP[normalized.kind];
    if(project && normalized.metadata.projectLocationScope !== 'project_media_only'){
      for(const geo of normalized.geometries.filter(g=>g.validation==='valid')){
        const id=`geometry-${createHash('sha256').update(`${sourceVersionId}:${JSON.stringify(geo.geometry)}:${geo.kind}`).digest('hex').slice(0,40)}`;
        const previousGeometry=project.geometries.find(g=>g.id===id);
        if(previousGeometry){
          if(geo.originalGeometry){previousGeometry.original=geo.originalGeometry;previousGeometry.sourceCrs=geo.originalCrs;}
          if(geo.relation!==undefined)previousGeometry.relation=geo.relation;
          continue;
        }
        const geometry:Geometry={id,kind:geo.kind,geojson:{type:geo.geometry.type,coordinates:geo.geometry.coordinates},sourceCrs:geo.originalCrs,sourceId:source.id,sourceVersionId,accuracy:geo.accuracy==='official'?'official':'approximate',method:geo.provenance.locator,original:geo.originalGeometry??geo.geometry,relation:geo.kind==='project_point'?'confirmed':geo.relation??'candidate'};
        project.geometries.push(geometry);
      }
      project.point=(await selectProjectLocations([project],state.materials)).get(project.id)!.point;
      for(const date of normalized.dates.filter(d=>['planned_completion','commissioning_act_date'].includes(d.kind))){
        const assertion=sourcedDate([date],[date.kind]);
        const partIds=[...new Set(material.links.filter(link=>link.confirmed&&link.subject.type==='project'&&link.subject.id===project.id).flatMap(link=>link.partIds))].sort();
        const kind=date.kind==='commissioning_act_date'?'actual' as const:'project' as const;
        if(project.deadlines.some(deadline=>deadline.kind===kind&&deadline.date.value===assertion.value
          &&deadline.date.precision===assertion.precision&&deadline.date.provenance===assertion.provenance
          &&JSON.stringify([...deadline.partIds].sort())===JSON.stringify(partIds)))continue;
        // Independent source statements do not establish an official revision or supersession.
        project.deadlines.push({id:randomUUID(),kind,date:assertion,partIds,
          evidenceIds:evidence.filter(fragment=>fragment.public&&fragment.text.includes(date.provenance.quote||date.value)).map(fragment=>fragment.id),supersedesId:null});
      }
      project.updatedAt=new Date().toISOString();
      if(!project.timeline.some(e=>e.id===sourceVersionId))project.timeline.push({id:sourceVersionId,title:material.title,description:'',eventDate:sourcedDate(normalized.dates,['event_at','issued_at']),publishedAt:sourcedDate(normalized.dates,['published_at']).value,observedAt:normalized.fetchedAt,kind:material.kind==='document'?'document':'publication',status:'',materialIds:[material.id],evidenceIds:evidence.map(e=>e.id),legalEntityId:null,partIds:[],resolvesEventId:null});
    }
    if(!input.residentSubmission)recordOfferFactsInState(state,material);
    if(!input.residentSubmission&&input.research && normalized.metadata.projectLocationScope !== 'project_media_only')observeNamedCompanies(state,normalized,input.target,input.research,material.id,sourceVersionId);
    if(!input.residentSubmission)for(const projectId of invalidateUnsupportedNamedLinks(state,{materialId:material.id,normalized}))affectedProjectIds.add(projectId);
    if(semanticReview?.retryable&&original&&(input.residentSubmission||source.config.automatedCollection===true)&&allowedAi
      && !(materialIdentity && rejectedMaterialRelevance(materialIdentity)))createJobInState(state,{
      kind:'extract',key:`material-semantic-${material.id}-${semanticReview.captureHash}-${semanticReview.contractVersion}-${semanticReview.instructionFingerprint}${input.research?`-${input.research.requestId}-${input.research.sourceJobId}`:''}`,
      subject:{type:'material',id:material.id},sourceId:source.id,regionId:input.regionId??null,inputVersionIds:[sourceVersionId],
      payload:{purpose:'material_semantics',materialId:material.id,sourceVersionId,recordId,storageKey:original.key,contentType,
        targetPriorityHint:rankMaterialSemantics(normalized,input.target),
        materialInputStorageKey:normalized.metadata.materialInputStorageKey,rawHash:normalized.rawHash,captureHash:semanticReview.captureHash,
        ...(input.residentSubmission?{residentSubmission:true,residentReport:input.residentReport===true,residentSubmissionId:input.residentSubmissionId,
          residentSubmissionItemId:input.residentSubmissionItemId}:{}),
        ...(input.research?{researchRequestId:input.research.requestId,researchSourceJobId:input.research.sourceJobId}:{}),
        record:{externalId:normalized.externalId,url:normalized.url,title:normalized.title,kind:normalized.kind,data:{...(input.target?{target:input.target}:{})}},
        ...(input.target?{target:input.target}:{})},
    });
    if(existingExtraction){const job=(changedLinks.length||restoredCurrent)&&canAnalyze?enqueueAnalysisInState(state,{type:'material',id:material.id},[sourceVersionId],{immediate:true}):null;return {sourceVersionId,materialId:material.id,projectId:resultProjectId,changed:false,extractionChanged:restoredCurrent,analysisJobId:job?.id??null};}
    const job=canAnalyze?enqueueAnalysisInState(state,{type:'material',id:material.id},[sourceVersionId],{immediate:input.immediateAnalysis}):null;
    if(!allowedAi){material.report.status='needs_configuration';material.report.lastError='Для использования материала в ИИ требуется отдельное разрешение источника.';}
    source.recordsCount+=newRecord?1:0;source.versionsCount+=existing?0:1;
    return {sourceVersionId,materialId:material.id,projectId:resultProjectId,changed:!existing,extractionChanged:true,analysisJobId:job?.id||null};
  },{scope:{record:{sourceId:normalized.sourceId,externalId:normalized.externalId,recordId:input.recordId||undefined,projectId:input.projectId??input.target?.projectId,materialId:input.materialId},
    materialIds:socialProfileMaterialIds,
    projectIds:Object.values(normalized.identityChecks??{}).flatMap(check=>check.status==='matched'&&check.subject?.type==='project'?[check.subject.id]:[]),
    companyIds:[...new Set([...(normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='company'?[normalized.identity.subject.id]:[]),
      ...Object.values(normalized.identityChecks??{}).flatMap(check=>check.status==='matched'&&check.subject?.type==='company'?[check.subject.id]:[])])],
    bins:normalized.participants.flatMap(participant=>participant.bin?[participant.bin]:[]),jobIds:input.research?[input.research.requestId,input.research.sourceJobId]:[],namedCompanyProofs:true,materialIdentity}});
  for(const projectId of affectedProjectIds)await refreshProjectRisk(projectId);
  return result;
}

/** Registry identity and the project's role claim are separate preserved assertions. */
export async function resolveNamedResearchCompany(input: {
  requestId: string; sourceJobId: string; query: string; registration: NamedRegistrationReference;
  claims: NamedCompanyClaim[]; materialIds: string[];
}): Promise<{ companyId: string | null; claimIds: string[] }> {
  const refs = input.registration.lookup;
  if (!refs.length || refs.some(ref => ref.rawHash !== input.registration.rawHash)) return { companyId: null, claimIds: [] };
  const affectedProjectIds=new Set<string>();
  const result=await mutateState(state => {
    const root = state.jobs.find(job => job.id === input.requestId);
    const job = state.jobs.find(job => job.id === input.sourceJobId && job.payload.researchRequestId === input.requestId);
    if (!root || !job || root.cancelRequested || root.status === 'cancelled' || job.cancelRequested || job.status === 'cancelled') return { companyId: null, claimIds: [] };
    const captures: NormalizedSourceRecord[] = [];
    for (const ref of refs) {
      const material = state.materials.find(material => material.id === ref.materialId);
      const version = material?.versions.find(version => version.id === material.currentVersionId);
      const source = state.sourceVersions.find(version => version.id === ref.sourceVersionId && version.status === 'available');
      if (!material || !version || !source || material.sourceId !== job.sourceId || source.sourceId !== 'data-egov'
        || version.sourceVersionId !== ref.sourceVersionId || version.rawHash !== ref.rawHash || version.significantHash !== ref.significantHash
        || source.rawHash !== ref.rawHash || source.significantHash !== ref.significantHash) return { companyId: null, claimIds: [] };
      const metadata = source.metadata;
      const bin = source.externalId;
      const preservedProvenance = sourceIdentityChecksSchema.valueType.shape.evidence.safeParse(metadata.provenance);
      if (!preservedProvenance.success) return { companyId: null, claimIds: [] };
      const provenance = preservedProvenance.data;
      const binProvenance = provenance.find(item => item.quote === bin);
      if (!binProvenance) return { companyId: null, claimIds: [] };
      captures.push({ sourceId: source.sourceId, externalId: source.externalId, url: source.url, title: version.title, kind: 'official_notice',
        fetchedAt: source.fetchedAt, rawHash: source.rawHash, significantHash: source.significantHash, normalizedHash: source.normalizedHash,
        parserVersion: version.extractionVersion, text: version.text, pages: [], extractionStatus: version.extractionStatus === 'ready' ? 'ready' : 'partial',
        dates: [], participants: [{ name: null, bin, role: 'legal_entity', provenance: binProvenance }],
        geometries: [], provenance, metadata, warnings: [] });
    }
    const selected = selectNamedRegistration(input.query, captures);
    if (!selected || selected.bin !== input.registration.bin || legalNameKey(selected.name) !== legalNameKey(input.registration.name)) return { companyId: null, claimIds: [] };
    const registry = state.materials.find(material => material.id === input.registration.materialId);
    const registryVersion = registry?.versions.find(version => version.id === registry.currentVersionId);
    if (!registry || registryVersion?.sourceVersionId !== input.registration.sourceVersionId || registryVersion.rawHash !== input.registration.rawHash
      || registryVersion.significantHash !== input.registration.significantHash || selected.record.externalId !== state.sourceVersions.find(version => version.id === input.registration.sourceVersionId)?.externalId) return { companyId: null, claimIds: [] };
    const requestedIds = new Set(input.claims.map(claim => claim.id));
    const claims = state.jobs.filter(job => job.payload.researchRequestId === input.requestId).flatMap(namedCompanyClaims)
      .filter(claim => requestedIds.has(claim.id) && (!claim.bin || claim.bin === selected.bin) && legalNameKey(claim.name) === legalNameKey(input.query) && currentNamedCompanyClaim(state, input.requestId, claim));
    if (!claims.length) return { companyId: null, claimIds: [] };
    for(const project of state.projects)affectedProjectIds.add(project.id);
    const company = addCompanyForParticipant(state, selected.bin, selected.name);
    const entity = company.legalEntities.find(entity => entity.bin === selected.bin)!;
    const registryIdentity: NormalizedSourceRecord = { ...selected.record, identity: { status: 'matched', subject: { type: 'company', id: company.id },
      method: 'programmatic', evidence: selected.record.provenance, reasons: ['Единственное точное юридическое наименование и БИН в полном ограниченном ответе ГБД ЮЛ; реестр не устанавливает роль в ЖК.'] } };
    applySourceIdentity(state, registry, registryIdentity, { companyId: company.id, bins: [selected.bin] });
    const roles: Project['participants'][number]['role'][] = ['developer', 'authorized_company', 'general_contractor', 'customer', 'brand_owner', 'designer_supervisor', 'technical_supervisor', 'mentioned'];
    for (const claim of claims) {
      const project = state.projects.find(project => project.id === claim.projectId)!;
      const material = state.materials.find(material => material.id === claim.materialId)!;
      let selfBasis = '';
      if (claim.selfIdentification) {
        const identification = claim.selfIdentification;
        const corporate = state.materials.find(material => material.url === canonicalUrl(identification.provenance.sourceUrl)
          && material.versions.find(version => version.id === material.currentVersionId)?.rawHash === identification.rawHash)!;
        const corporateVersion = corporate.versions.find(version => version.id === corporate.currentVersionId)!;
        const corporateSource = state.sourceVersions.find(version => version.id === corporateVersion.sourceVersionId)!;
        const selfIdentity: NormalizedSourceRecord = { sourceId: corporate.sourceId, externalId: corporateSource.externalId, url: corporateSource.url,
          title: corporateVersion.title, kind: 'news', fetchedAt: corporateVersion.fetchedAt, rawHash: corporateVersion.rawHash, significantHash: corporateVersion.significantHash,
          normalizedHash: corporateSource.normalizedHash, parserVersion: corporateVersion.extractionVersion, text: corporateVersion.text, pages: [], extractionStatus: 'ready',
          dates: [], participants: [{ name: identification.name, bin: identification.bin, role: 'legal_entity', provenance: identification.provenance }],
          geometries: [], provenance: [identification.provenance], metadata: corporateVersion.metadata ?? {}, warnings: [],
          identity: { status: 'matched', subject: { type: 'company', id: company.id }, method: 'programmatic', evidence: [identification.provenance],
            reasons: ['Собственное юридическое имя в отдельном сохраненном документе совпадает с установленным реестром юридическим лицом; роль подтверждается отдельно источником ЖК.'] } };
        applySourceIdentity(state, corporate, selfIdentity, { companyId: company.id });
        selfBasis = `; self-name:${corporateVersion.sourceVersionId} ${identification.provenance.sourceUrl} ${identification.provenance.locator}`;
      }
      if (!roles.includes(claim.role as typeof roles[number])) continue;
      const role = claim.role as typeof roles[number];
      const basis = `auto:named-company:${claim.id}; role-source:${claim.sourceVersionId} ${claim.provenance.sourceUrl} ${claim.provenance.locator}${selfBasis}; registry:${input.registration.sourceVersionId} ${selected.record.url}; точное юридическое имя, БИН ${selected.bin}; ${role === 'mentioned' ? 'связь с ЖК' : 'роль'} заявлена источником проекта, реестр не определяет роль`;
      const existing = project.participants.find(participant => participant.confirmed && participant.legalEntityId === entity.id && participant.role === role
        &&(!ownsNamedParticipation(participant.basis)||namedClaimId(participant.basis)===claim.id));
      if (!existing) {
        project.participants.push({ id: randomUUID(), legalEntityId: entity.id, legalEntityName: entity.name, bin: entity.bin, role, projectId: project.id,
          partIds: [], validFrom: null, validTo: null, evidenceIds: claimEvidenceIds(material, claim), basis, confirmed: true });
      }
      if (role === 'developer' && !project.companyId) {
        project.companyId = company.id; project.companyName = company.name;
        if(!existing||namedClaimId(existing.basis))project.namedCompanyPrimaryClaimId=claim.id;
      }
      if (!company.projectIds.includes(project.id)) company.projectIds.push(project.id);
      project.updatedAt = new Date().toISOString();
      affectedProjectIds.add(project.id);
    }
    return { companyId: company.id, claimIds: claims.map(claim => claim.id) };
  }, { scope: { jobIds: [...new Set([input.requestId, input.sourceJobId, ...input.claims.map(claim => claim.sourceJobId)])],
    projectIds: [...new Set(input.claims.map(claim => claim.projectId))], materialIds: [...new Set([...input.materialIds, ...refs.map(ref => ref.materialId), ...input.claims.map(claim => claim.materialId)])],
    bins: [input.registration.bin] } });
  for(const projectId of affectedProjectIds)await refreshProjectRisk(projectId);
  return result;
}

export async function recordSourceAccess(sourceId:string,access:SourceAccess,options?:{recordId?:string;externalId?:string;url?:string}):Promise<void>{
  await transaction(async client=>{
    const row=await client.query<{payload:Source}>('SELECT payload FROM sources WHERE id=$1 FOR UPDATE',[sourceId]);const source=row.rows[0]?.payload;if(!source)throw new Error('Источник не найден');
    source.lastAttemptAt=access.checkedAt;
    // A target-specific empty response does not change the source's geographic coverage.
    source.access=access.status==='available'||access.status==='not_found'&&!!(options?.recordId||options?.externalId)?'available':access.status==='needs_authentication'?'needs_account':['no_coverage','unsupported'].includes(access.status)?'unsupported':['forbidden','permission_required'].includes(access.status)?'needs_user_action':access.status==='not_found'?'unavailable':access.status as Source['access'];
    source.accessReason=access.message;source.lastError=access.status==='available'?null:access.message;
    if(access.status==='available')source.lastSuccessAt=access.checkedAt;
    await client.query('UPDATE sources SET access_state=$2,last_attempt_at=$3,last_success_at=$4,last_error=$5,payload=$6,updated_at=now() WHERE id=$1',[source.id,source.access,source.lastAttemptAt,source.lastSuccessAt,source.lastError,JSON.stringify(source)]);
    if(access.status!=='available'&&(options?.recordId||options?.externalId)){
      const records=await client.query<{id:string}>('SELECT id FROM source_records WHERE dataset=$1 AND (id=$2 OR (source_id=$3 AND external_id=$4))',[getActiveDataset(),options.recordId||null,sourceId,options.externalId||null]);
      // Bind as text first so the JSON payload preserves the original ISO timestamp.
      for(const record of records.rows){const observation={id:randomUUID(),sourceRecordId:record.id,sourceVersionId:null,observedAt:access.checkedAt,rawHash:null,status:access.status,httpStatus:access.httpStatus||null,error:access.message};await client.query('INSERT INTO fetch_observations(id,source_record_id,observed_at,status,http_status,error,payload) VALUES($1,$2,$3,$4,$5,$6,$7)',[observation.id,record.id,observation.observedAt,observation.status,observation.httpStatus,observation.error,JSON.stringify(observation)]);await client.query(`UPDATE source_records SET last_seen_at=$2::text::timestamptz,payload=jsonb_set(payload,'{lastSeenAt}',to_jsonb($2::text)) WHERE id=$1`,[record.id,access.checkedAt]);}
    }
  });
}

interface NativeAdImageExtraction {
  materialVersionId: string; imageId: string; observedSha256: string; model: string; policyVersion: string; jobId: string;
}

/** Called under mutateState's existing source-row lock: historical image allowances cannot race. */
async function saveNativeAdImageExtraction(state: StoreState,material: Material,input: {
  sourceVersionId: string; extraction: DocumentExtraction; nativeAdImage: NativeAdImageExtraction;
}): Promise<{materialVersionId:string;analysisJobId:string|null}> {
  const binding=input.nativeAdImage;
  const job=state.jobs.find(job=>job.id===binding.jobId);
  const parent=material.versions.find(version=>version.id===binding.materialVersionId&&version.sourceVersionId===input.sourceVersionId);
  const current=material.versions.find(version=>version.id===material.currentVersionId);
  const source=state.sources.find(source=>source.id===material.sourceId);
  if(!job||job.kind!=='extract'||job.payload.purpose!=='native_ad_image_quotation'||job.subject?.type!=='material'||job.subject.id!==material.id
    ||job.sourceId!==source?.id||job.payload.materialVersionId!==binding.materialVersionId||job.payload.sourceVersionId!==input.sourceVersionId
    ||job.payload.imageId!==binding.imageId||job.payload.observedSha256!==binding.observedSha256
    ||job.payload.model!==binding.model||job.payload.ocrPolicyVersion!==binding.policyVersion
    ||job.cancelRequested||job.status==='cancelled'||!parent||!current||current.sourceVersionId!==input.sourceVersionId
    ||!source?.enabled||source.config.aiUse!==true||source.config.publicQuotations!==true||source.config.publicImages===false
    ||material.metadata.aiUsePermitted===false||!mayUseMaterialInAi(source,{...material.metadata,...parent.metadata})
    ||binding.model!==IMAGE_REVIEW_MODEL||binding.policyVersion!=='native-ad-image-ocr-1')throw new Error('NATIVE_AD_OCR_NOT_ADMITTED');
  const context=(await readNativeAdImageOcrContexts({materialId:material.id,sourceVersionId:input.sourceVersionId,
    materialVersionIds:[parent.id],imageId:binding.imageId,observedSha256:binding.observedSha256,currentOnly:false}))[0];
  if(!context)throw new Error('NATIVE_AD_OCR_NOT_ADMITTED');
  const extraction=input.extraction;
  const page=extraction.pages[0];
  if(!['ready','partial'].includes(extraction.status)||extraction.parserVersion!==binding.policyVersion||extraction.pages.length!==1
    ||!page||page.number!==1||page.width!==context.width||page.height!==context.height||page.text!==extraction.text
    ||!extraction.text.trim()||extraction.text.length>600_000||page.fragments.length>150
    ||page.fragments.some(fragment=>!fragment.bounds||page.text.slice(fragment.start,fragment.end)!==fragment.text))
    throw new Error('NATIVE_AD_OCR_INVALID_EXTRACTION');
  const blocks=page.fragments.map(fragment=>({start:fragment.start,end:fragment.end,bbox:fragment.bounds!}));
  const rawOcrHash=createHash('sha256').update(extraction.text).digest('hex');
  const previousReadings=nativeAdImageOcrReadings(current.metadata);
  if(previousReadings.some(reading=>reading.sourceId===context.sourceId&&reading.nativeId===context.nativeId
    &&reading.observedSha256===context.observedSha256&&reading.rawOcrHash===rawOcrHash
    &&reading.model===binding.model&&reading.policyVersion===binding.policyVersion))return {materialVersionId:current.id,analysisJobId:null};
  const number=Math.max(...material.versions.map(version=>version.version))+1;
  const id=`${material.id}-v${number}`;
  const reading:NativeAdImageOcrReading={
    policyVersion:binding.policyVersion,model:binding.model,status:extraction.status as 'ready'|'partial',
    sourceId:context.sourceId,nativeId:context.nativeId,imageId:context.imageId,observedSha256:context.observedSha256,
    materialVersionId:id,parentMaterialVersionId:parent.id,sourceVersionId:input.sourceVersionId,
    projectId:context.projectId,originId:context.originId,sourceUrl:context.sourceUrl,captureSha256:context.captureSha256,
    rawOcrHash,storageKey:`private/${rawOcrHash.slice(0,2)}/${rawOcrHash}`,width:context.width,height:context.height,blocks,quote:null,
  };
  if(nativeAdImageOcrReadings({nativeAdImageOcr:[reading]}).length!==1)throw new Error('NATIVE_AD_OCR_INVALID_EXTRACTION');
  const direct=findDirectPaymentOffer(extraction.text);
  const first=blocks.find(block=>block.end-block.start<=90&&extraction.text.slice(block.start,block.end).trim());
  const selection=direct??(first?{start:first.start,end:first.end,quote:extraction.text.slice(first.start,first.end)}:undefined);
  const bbox=selection&&nativeAdImageQuotationBounds(extraction.text,blocks,selection.start,selection.end);
  if(selection&&selection.quote.length<=90&&bbox&&redactSensitiveText(selection.quote,[])===selection.quote
    &&(direct||!findDirectPaymentOffer(selection.quote))){
    // Count public historical fragments, not parser/model/MV grants or ephemeral URLs.
    const published=(await getPool().query<{locator:string;text:string}>(`SELECT fragment->>'locator' AS locator,fragment->>'text' AS text
      FROM material_versions mv JOIN materials m ON m.id=mv.material_id JOIN source_versions sv ON sv.id=mv.source_version_id
      JOIN source_records record ON record.id=sv.source_record_id
      CROSS JOIN LATERAL jsonb_array_elements(mv.payload->'fragments') fragment
      WHERE m.dataset=${getActiveDatasetSql()} AND m.source_id=$1 AND record.external_id=$2 AND fragment->'public'='true'::jsonb
        AND fragment->>'locator' LIKE 'public-native-ad-image-quotation:%'`,[context.sourceId,context.nativeId])).rows;
    const byImage=new Map<string,string[]>();
    for(const fragment of published){
      const sha=/^public-native-ad-image-quotation:[^:]+:([a-f0-9]{64}):text:/u.exec(fragment.locator)?.[1];
      if(!sha)throw new Error('NATIVE_AD_OCR_INVALID_HISTORICAL_BUDGET');
      const quotes=byImage.get(sha)??[];quotes.push(fragment.text);byImage.set(sha,quotes);
    }
    const quotes=byImage.get(context.observedSha256)??[];
    byImage.set(context.observedSha256,[...quotes,selection.quote]);
    if(quotationPublicationSize('',byImage.get(context.observedSha256)!)<=90
      &&[...byImage.values()].reduce((total,quotes)=>total+quotationPublicationSize('',quotes),0)<=1000){
      reading.quote={policyVersion:NATIVE_AD_IMAGE_QUOTATION_POLICY,text:selection.quote,start:selection.start,end:selection.end,bbox};
    }
  }
  const archived=await storeSourceReading({text:extraction.text,sourceVersionId:input.sourceVersionId,
    rawHash:context.observedSha256,significantHash:context.observedSha256,extractionVersion:binding.policyVersion});
  if(archived.contentHash!==rawOcrHash||archived.storageKey!==reading.storageKey)throw new Error('NATIVE_AD_OCR_ARCHIVE_HASH');
  const admitted=(await readPublicNativeAdImageQuotations(material,[current])).get(current.id)??[];
  const retained=previousReadings.filter(previous=>previous.observedSha256!==context.observedSha256)
    .map(previous=>({...previous,materialVersionId:id,quote:admitted.some(allowed=>allowed.observedSha256===previous.observedSha256)?previous.quote:null}));
  const readings=[...retained,reading];
  const baseVersionId=typeof current.metadata?.nativeAdImageBaseVersionId==='string'?current.metadata.nativeAdImageBaseVersionId:current.id;
  const base=material.versions.find(version=>version.id===baseVersionId);
  if(!base||base.sourceVersionId!==input.sourceVersionId)throw new Error('NATIVE_AD_OCR_INVALID_PARENT');
  const suffix=base.extractionVersion.match(/:private-reading-1:[a-f0-9]{64}$/u)?.[0]??'';
  const stem=suffix?base.extractionVersion.slice(0,-suffix.length):base.extractionVersion;
  const extractionVersion=`${stem}:${NATIVE_AD_IMAGE_QUOTATION_POLICY}:${createHash('sha256').update(JSON.stringify(readings)).digest('hex')}${suffix}`;
  const fragments:Evidence[]=filterNativeAdImageQuotationFragments(current,retained).map((fragment,index)=>({
    ...fragment,id:`${id}-retained-${index}`,extractionVersion,
  }));
  if(reading.quote)fragments.push({id:`${id}-image-quote`,materialId:material.id,sourceVersionId:input.sourceVersionId,extractionVersion,
    page:1,locator:nativeAdImageQuotationLocator(reading),text:reading.quote.text,bbox:reading.quote.bbox,public:true,
    attribution:{publisher:context.sourceId==='meta-ads'?'Meta Ad Library':'Google Ads Transparency',
      title:`${current.title} — распознанный текст изображения`,sourceUrl:context.sourceUrl,authors:[]}});
  const latestJob=(await getPool().query<{cancel_requested:boolean;status:string}>('SELECT cancel_requested,status FROM jobs WHERE id=$1',[binding.jobId])).rows[0];
  const finalGrant=(await readNativeAdImageOcrContexts({materialId:material.id,sourceVersionId:input.sourceVersionId,
    materialVersionIds:[parent.id],imageId:binding.imageId,observedSha256:binding.observedSha256,currentOnly:false}))
    .some(grant=>grant.originId===context.originId&&grant.captureSha256===context.captureSha256);
  if(!latestJob||latestJob.cancel_requested||latestJob.status==='cancelled'||!finalGrant)throw new Error('NATIVE_AD_OCR_NOT_ADMITTED');
  material.versions.push({...current,id,version:number,text:fragments.filter(fragment=>fragment.public).map(fragment=>fragment.text).join('\n\n'),
    extractionVersion,fragments,publicStorageKey:null,createdAt:new Date().toISOString(),
    metadata:{...current.metadata,publicTextOnly:true,nativeAdImageBaseVersionId:base.id,nativeAdImageOcr:readings}});
  if(reading.quote)material.rights='public';
  material.currentVersionId=id;
  recordOfferFactsInState(state,material);
  const analysisJob=reading.quote?enqueueAnalysisInState(state,{type:'material',id:material.id},[input.sourceVersionId],{immediate:true}):null;
  return {materialVersionId:id,analysisJobId:analysisJob?.id??null};
}

/** Current acquisition routing follows current confirmed bindings, never a historical capture's identity. */
function synchronizeMaterialRecordProject(state: StoreState, material: Material): void {
  const projectIds=[...new Set(material.links.filter(link=>link.confirmed&&link.subject.type==='project').map(link=>link.subject.id))];
  const projectId=projectIds.length===1?projectIds[0]!:null;
  for(const record of state.records)if(record.materialId===material.id)record.projectId=projectId;
}

/** A stronger retained reading must not discard an independently verified publication date. */
async function saveRetainedSourceDates(material:Material,current:Material['versions'][number],
  normalized:NormalizedSourceRecord,capture:MaterialCapture):Promise<string|null>{
  if(current.publishedAt.value||current.rawHash!==normalized.rawHash||capture.origin.rawHash!==current.rawHash||!current.storageKey
    ||!['text/html','application/xhtml+xml'].includes(current.contentType.split(';')[0]!.trim().toLowerCase())
    ||normalized.metadata.articleTextAvailable===false
    ||['news_index','index_only'].includes(String(normalized.metadata.textOrigin)))return null;
  const kinds=normalized.dates.filter(date=>date.kind==='published_at'&&date.provenance.locator.startsWith('html:source-date:'));
  if(!kinds.length)return null;
  const bytes=await storage.get(current.storageKey);
  if(createHash('sha256').update(bytes).digest('hex')!==current.rawHash)return null;
  const dates=extractHtmlSourceDates(decodeText(bytes),capture.origin.sourceUrl)
    .filter(date=>kinds.some(candidate=>canonicalJson(candidate)===canonicalJson(date)));
  if(!dates.length)return null;
  const retainedDates=Array.isArray(current.metadata?.sourceDateEvidence)?current.metadata.sourceDateEvidence:[];
  const evidence=[...retainedDates,...dates];
  const baseVersion=typeof current.metadata?.sourceDateBaseExtractionVersion==='string'
    ?current.metadata.sourceDateBaseExtractionVersion:current.extractionVersion;
  const publicExtractionVersion=`material-source-dates-1:${createHash('sha256').update(canonicalJson({baseVersion,rawHash:current.rawHash,dates:evidence})).digest('hex')}`;
  const retainedReading=current.metadata?.analysisInput as Parameters<typeof withSourceReadingVersion>[1]|undefined;
  const analysisInput=retainedReading?{...retainedReading,extractionVersion:publicExtractionVersion}:undefined;
  const extractionVersion=analysisInput?withSourceReadingVersion(publicExtractionVersion,analysisInput):`${publicExtractionVersion}:capture-1:${current.rawHash}`;
  const existing=material.versions.find(version=>version.sourceVersionId===current.sourceVersionId&&version.extractionVersion===extractionVersion);
  if(existing)return existing.id;
  const number=material.versions.length+1,id=`${material.id}-v${number}`;
  material.versions.push({...current,id,version:number,extractionVersion,createdAt:new Date().toISOString(),
    fragments:current.fragments.map((fragment,index)=>({...fragment,id:`${id}-date-${index}`,extractionVersion})),
    publishedAt:sourcedDate(dates,['published_at']),
    metadata:{...current.metadata,...(analysisInput?{analysisInput}:{}),sourceDateEvidence:evidence,sourceDateBaseExtractionVersion:baseVersion}});
  material.currentVersionId=id;
  return id;
}

export async function currentSocialProfilePromotion(state: StoreState, material: Material, version: Material['versions'][number],
  normalized: Pick<NormalizedSourceRecord, 'metadata'>, capture: MaterialCapture, review: PageReviewResult, target?: SourceTarget): Promise<SocialProfilePromotionContext | undefined> {
  const projectId = target?.projectId;
  const metadata = normalized.metadata;
  const profileUrl = metadata.discoveredOn;
  const inventory = metadata.profileInventory;
  const postChecks = material.metadata.identityChecks && typeof material.metadata.identityChecks === 'object'
    && !Array.isArray(material.metadata.identityChecks) ? material.metadata.identityChecks as Record<string, unknown> : undefined;
  const postIdentity = projectId ? postChecks?.[`project:${projectId}`] as Record<string, unknown> | undefined : undefined;
  const postEvidence = postIdentity?.evidence;
  const postPointer = version.metadata?.pageReview as Record<string, unknown> | undefined;
  if (!projectId || capture.origin.contentType !== INSTAGRAM_POST_TYPE
    || metadata.linkRelation !== 'instagram_post' || typeof profileUrl !== 'string' || material.url !== capture.origin.sourceUrl
    || !inventory || typeof inventory !== 'object' || Array.isArray(inventory)
    || (inventory as Record<string, unknown>).sourceUrl !== profileUrl
    || postIdentity?.status !== 'matched' || !postIdentity.subject || typeof postIdentity.subject !== 'object'
    || (postIdentity.subject as Record<string, unknown>).type !== 'project'
    || (postIdentity.subject as Record<string, unknown>).id !== projectId
    || !Array.isArray(postEvidence) || !postEvidence.length
    || !postEvidence.every(item => !!item && typeof item === 'object' && !Array.isArray(item)
      && (item as Record<string, unknown>).sourceUrl === capture.origin.sourceUrl
      && typeof (item as Record<string, unknown>).quote === 'string'
      && !!(item as Record<string, string>).quote && capture.text.includes((item as Record<string, string>).quote))
    || material.metadata.identityContentHash !== version.significantHash
    || material.metadata.identityCaptureHash !== capture.captureHash
    || postPointer?.fingerprint !== material.metadata.identityReviewFingerprint) return undefined;
  const projectLink = material.links.find(link => link.confirmed && link.subject.type === 'project'
    && link.subject.id === projectId && link.partIds.length === 0);
  if (!projectLink) return undefined;
  const profile = state.materials.find(candidate => candidate.sourceId === material.sourceId && candidate.url === profileUrl);
  const profileVersion = profile?.versions.find(candidate => candidate.id === profile.currentVersionId);
  if (!profile || !profileVersion || !isInstagramInventoryUrl(profileUrl)) return undefined;
  const parsedProfile = new URL(profileUrl);
  if (!/^\/[A-Za-z0-9_.]+\/?$/u.test(parsedProfile.pathname)) return undefined;
  const accountLink = profile.links.find(link => link.confirmed && link.subject.type === 'project'
    && link.subject.id === projectId && link.partIds.length === 0);
  const accountChecks = profile.metadata.identityChecks && typeof profile.metadata.identityChecks === 'object'
    && !Array.isArray(profile.metadata.identityChecks) ? profile.metadata.identityChecks as Record<string, unknown> : undefined;
  const accountIdentity = accountChecks?.[`project:${projectId}`];
  const pointer = profileVersion.metadata?.pageReview;
  if (!accountLink || !pointer || typeof pointer !== 'object' || Array.isArray(pointer)
    || !accountIdentity || typeof accountIdentity !== 'object' || Array.isArray(accountIdentity)) return undefined;
  const accountIdentityRecord = accountIdentity as Record<string, unknown>;
  const accountEvidence = accountIdentityRecord.evidence;
  try {
    const retained = await readArchivedMaterialReview(pointer);
    const evidence = Array.isArray(accountEvidence) ? accountEvidence.filter((item): item is { sourceUrl: string; quote: string } =>
      !!item && typeof item === 'object' && !Array.isArray(item)
      && (item as Record<string, unknown>).sourceUrl === profileUrl
      && typeof (item as Record<string, unknown>).quote === 'string'
      && !!(item as Record<string, string>).quote
      && retained.capture.text.includes((item as Record<string, string>).quote)) : [];
    if (accountIdentityRecord.status !== 'matched' || !accountIdentityRecord.subject
      || typeof accountIdentityRecord.subject !== 'object'
      || (accountIdentityRecord.subject as Record<string, unknown>).type !== 'project'
      || (accountIdentityRecord.subject as Record<string, unknown>).id !== projectId
      || !Array.isArray(accountEvidence) || !evidence.length || evidence.length !== accountEvidence.length
      || retained.capture.origin.sourceUrl !== profileUrl || retained.capture.origin.rawHash !== profileVersion.rawHash
      || retained.pointer.captureHash !== retained.capture.captureHash
      || profile.metadata.identityContentHash !== profileVersion.significantHash
      || profile.metadata.identityCaptureHash !== retained.capture.captureHash
      || profile.metadata.identityReviewFingerprint !== retained.pointer.fingerprint) return undefined;
    const links = retained.capture.links.filter(link => link.fetchAllowed && link.resolvedUrl
      && instagramPostLinkMatches(capture.origin.sourceUrl, link.resolvedUrl, profileUrl));
    if (links.length !== 1) return undefined;
    const link = links[0]!;
    return { capture, scope: { projectId, partIds: [] }, profile: {
      materialId: profile.id, materialVersionId: profileVersion.id, sourceVersionId: profileVersion.sourceVersionId,
      rawHash: profileVersion.rawHash, url: profileUrl, capture: retained.capture, review: retained.review,
      reviewFingerprint: retained.pointer.fingerprint,
      identityProof: { captureHash: retained.capture.captureHash, reviewFingerprint: retained.pointer.fingerprint,
        subjectId: projectId, evidence },
      confirmedProjectLink: { id: accountLink.id, subjectId: projectId, confirmed: true, basis: accountLink.basis, partIds: [] },
      postLink: { sourceUrl: profileUrl, locator: link.locator, quote: link.text, url: capture.origin.sourceUrl },
    } };
  } catch { return undefined; }
}

async function persistedMaterialKind(state: StoreState, material: Material, version: Material['versions'][number],
  normalized: NormalizedSourceRecord, capture: MaterialCapture, review: PageReviewResult, target?: SourceTarget): Promise<MaterialKind> {
  const websiteProof = socialPromotionProofSchema.safeParse(normalized.metadata.socialPromotionProof);
  const websiteLink = websiteProof.success ? material.links.find(link => link.confirmed
    && link.subject.type === 'project' && link.subject.id === websiteProof.data.scope.projectId) : undefined;
  if (websiteProof.success && websiteLink && reviewedMaterialKind(review, normalized.kind,
    { capture, scope: { projectId: websiteLink.subject.id, partIds: websiteLink.partIds }, proof: websiteProof.data }) === 'advertisement') {
    return 'advertisement';
  }
  const projectIds = new Set(material.links.filter(link => link.confirmed && link.subject.type === 'project' && link.partIds.length === 0)
    .map(link => link.subject.id));
  for (const projectId of projectIds) {
    const project = state.projects.find(candidate => candidate.id === projectId);
    const profileTarget: SourceTarget | undefined = target?.projectId === projectId ? target : project ? {
      projectId, projectName: project.name, projectAliases: project.formerNames, city: project.city, address: project.address,
    } : undefined;
    if (!profileTarget) continue;
    const context = await currentSocialProfilePromotion(state, material, version, normalized, capture, review, profileTarget);
    if (context && reviewedMaterialKind(review, normalized.kind, context) === 'advertisement') return 'advertisement';
  }
  return KIND_MAP[normalized.kind];
}

export async function saveMaterialExtraction(input:{materialId:string;sourceVersionId:string;extraction:DocumentExtraction;associationOnly?:boolean;residentSubmission?:boolean;residentReport?:boolean;residentSubmissionId?:string;residentSubmissionItemId?:string;nativeAdImage?:NativeAdImageExtraction;normalized?:NormalizedSourceRecord;target?:SourceTarget;research?:IngestSourceInput['research']}):Promise<{materialVersionId:string;analysisJobId:string|null}>{
  const verifiedReview=input.normalized?await verifyMaterialReview(input.normalized):undefined;
  const semanticReview=verifiedReview?.pointer;
  const materialIdentity=verifiedReview&&input.normalized?{capture:verifiedReview.capture,review:verifiedReview.review,normalized:input.normalized,target:input.target,
    projectLocationWitnesses:await loadProjectLocationWitnesses(input.target)}:undefined;
  const affectedProjectIds=new Set<string>();
  const result=await mutateState(async state=>{
    assertActiveResearchSave(state,input.research);
    const material=state.materials.find(m=>m.id===input.materialId);if(!material)throw new Error('Материал извлечения не найден');
    for(const project of state.projects)affectedProjectIds.add(project.id);
    if(input.nativeAdImage)return saveNativeAdImageExtraction(state,material,{...input,nativeAdImage:input.nativeAdImage});
    const previous=material.versions.filter(v=>v.sourceVersionId===input.sourceVersionId&&!v.metadata?.publicQuotation).at(-1);if(!previous)throw new Error('Исходная версия извлечения не найдена');
    if(input.normalized&&(input.normalized.rawHash!==previous.rawHash||input.normalized.sourceId!==material.sourceId))throw new Error('MATERIAL_EXTRACTION_CAPTURE_MISMATCH');
    const current=material.versions.find(version=>version.id===material.currentVersionId);
    if(input.associationOnly){
      if(!materialIdentity||!current||current.sourceVersionId!==input.sourceVersionId)throw new Error('MATERIAL_ASSOCIATION_CAPTURE_MISMATCH');
      if(input.residentSubmission||input.residentReport){
        if(input.residentReport)material.kind='observation';
        material.metadata.residentOrigin='telegram';
        material.metadata.residentSubmission=true;
        material.metadata.residentReport=input.residentReport===true;
        material.metadata.residentSubmissionId=input.residentSubmissionId??material.metadata.residentSubmissionId;
        material.metadata.residentSubmissionItemId=input.residentSubmissionItemId??material.metadata.residentSubmissionItemId;
        material.metadata.residentTargetProjectId=input.target?.projectId??material.metadata.residentTargetProjectId;
        material.metadata.residentAssertion='submitter_reported_unverified';
        material.metadata.residentRelevance=materialIdentity.normalized.metadata.materialRelevance??null;
        material.metadata.materialRelevance=materialIdentity.normalized.metadata.materialRelevance;
        material.metadata.materialInputStorageKey=materialIdentity.normalized.metadata.materialInputStorageKey;
        material.metadata.materialReadingPending=materialIdentity.normalized.metadata.materialReadingPending===true;
        return {materialVersionId:current.id,analysisJobId:null};
      }
      revalidateMaterialIdentity(state,material,materialIdentity);
      const previousChecks=sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
      const confirmedSubjects=new Set(material.links.filter(link=>link.confirmed).map(link=>`${link.subject.type}:${link.subject.id}`));
      const retainedChecks=previousChecks.success?Object.fromEntries(Object.entries(previousChecks.data).filter(([key,check])=>
        check.status==='matched'&&check.subject&&key===`${check.subject.type}:${check.subject.id}`&&confirmedSubjects.has(key))):{};
      materialIdentity.normalized.identityChecks={...retainedChecks,...materialIdentity.normalized.identityChecks};
      applySourceIdentity(state,material,materialIdentity.normalized,input.target);
      synchronizeMaterialRecordProject(state,material);
      material.metadata.materialRelevance=materialIdentity.normalized.metadata.materialRelevance;
      material.metadata.materialInputStorageKey=materialIdentity.normalized.metadata.materialInputStorageKey;
      material.metadata.materialReadingPending=materialIdentity.normalized.identity?.status==='matched';
      return {materialVersionId:current.id,analysisJobId:null};
    }
    const currentReview=current?.metadata?.pageReview;
    const inlineReview=currentReview&&typeof currentReview==='object'&&!Array.isArray(currentReview)
      ? currentReview as Record<string,unknown>:null;
    // Legacy inline summaries have no archived coverage inventory to retain.
    const legacyInlineReview=!!inlineReview&&!['storageKey','sha256','fingerprint','captureHash'].some(key=>key in inlineReview)
      &&['reviewed','partial','unavailable'].includes(String(inlineReview.status))
      &&inlineReview.rawHash===current?.rawHash&&typeof inlineReview.sourceUrl==='string'
      &&typeof inlineReview.summary==='string'&&Array.isArray(inlineReview.facts)&&Array.isArray(inlineReview.provenance);
    if(!input.residentSubmission&&!input.residentReport&&semanticReview&&current?.sourceVersionId===input.sourceVersionId&&current.rawHash===semanticReview.rawHash&&currentReview&&!legacyInlineReview){
      const attempted=verifiedReview!;
      const retained=await readArchivedMaterialReview(currentReview);
      if(retained.capture.origin.rawHash===current.rawHash&&(shouldRetainMaterialReview(retained,attempted)
        || materialIdentity && rejectedMaterialRelevance(materialIdentity))){
        // Association is independent of full-reading coverage. Retain the useful
        // semantic archive while applying a new source-backed per-target outcome.
        if(materialIdentity && rejectedMaterialRelevance(materialIdentity)){
          const previousLinks=structuredClone(material.links);
          revalidateMaterialIdentity(state,material,materialIdentity);
          applySourceIdentity(state,material,materialIdentity.normalized,input.target);
          synchronizeMaterialRecordProject(state,material);
          material.metadata.materialRelevance=materialIdentity.normalized.metadata.materialRelevance;
          material.metadata.materialReadingPending=false;
          for(const id of invalidateRemovedSourceLinks(state,material,previousLinks,materialIdentity.normalized.significantHash))affectedProjectIds.add(id);
          for(const id of invalidateUnsupportedNamedLinks(state,{materialId:material.id,normalized:materialIdentity.normalized}))affectedProjectIds.add(id);
          recordOfferFactsInState(state,material);
        }
        if (input.normalized && materialIdentity) {
          material.kind = await persistedMaterialKind(state, material, current, input.normalized,
            retained.capture, retained.review, input.target);
          recordOfferFactsInState(state, material);
        }

        // Keep the failed/incomparable attempt's archive and job diagnostics separate;
        // do not replace current facts or verified links with less source coverage.
        const dated=input.normalized?await saveRetainedSourceDates(material,current,input.normalized,attempted.capture):null;
        return {materialVersionId:dated??current.id,analysisJobId:null};
      }
    }
    const continueCurrent = async (version: Material['versions'][number]): Promise<void> => {
      const normalized=input.normalized;
      if(!normalized||material.currentVersionId!==version.id||version.rawHash!==normalized.rawHash)return;
      if(verifiedReview?.review.status!=='unavailable'&&verifiedReview?.review.material.title?.trim()
        &&verifiedReview.capture.origin.contentType.split(';')[0].trim().toLowerCase()==='application/pdf'){
        version.title=redactSensitiveText(verifiedReview.review.material.title.trim(),[]);
        material.title=version.title;
      }
      if(input.residentSubmission||input.residentReport){
        if(input.residentReport)material.kind='observation';
        material.metadata.residentOrigin='telegram';
        material.metadata.residentSubmission=true;
        material.metadata.residentReport=input.residentReport===true;
        material.metadata.residentSubmissionId=input.residentSubmissionId??material.metadata.residentSubmissionId;
        material.metadata.residentSubmissionItemId=input.residentSubmissionItemId??material.metadata.residentSubmissionItemId;
        material.metadata.residentTargetProjectId=input.target?.projectId??material.metadata.residentTargetProjectId;
        material.metadata.residentAssertion='submitter_reported_unverified';
        material.metadata.residentRelevance=normalized.metadata.materialRelevance??null;
        material.metadata.materialRelevance=normalized.metadata.materialRelevance;
        material.metadata.pageReview=semanticReview;
        material.metadata.materialReadingPending=normalized.metadata.materialReadingPending===true;
        material.metadata.materialInputStorageKey=normalized.metadata.materialInputStorageKey;
        return;
      }
      
      const previousLinks=structuredClone(material.links);
      if(materialIdentity)revalidateMaterialIdentity(state,material,materialIdentity);
      refreshNamedPublisherIdentity(state,material,normalized);
      if (materialIdentity) applySourceIdentity(state,material,normalized,input.target);
      material.kind = verifiedReview && materialIdentity
        ? await persistedMaterialKind(state, material, version, normalized, verifiedReview.capture, verifiedReview.review, input.target)
        : KIND_MAP[normalized.kind];
      synchronizeMaterialRecordProject(state,material);
      const projectId=normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'
        ? normalized.identity.subject.id:undefined;
      const project=state.projects.find(project=>project.id===projectId&&!project.redirectedTo);
      if(project)applySourceProjectFacts(state,project,material,normalized,input.sourceVersionId,version.fragments,!!version.storageKey);
      material.metadata.pageReview=semanticReview;
      material.metadata.materialReadingPending=normalized.metadata.materialReadingPending===true;
      material.metadata.materialInputStorageKey=normalized.metadata.materialInputStorageKey;
      material.metadata.materialRelevance=normalized.metadata.materialRelevance;
      material.metadata.projectLocationScope=normalized.metadata.projectLocationScope;
      material.metadata.projectLocationWitnesses=normalized.metadata.projectLocationWitnesses;
      version.metadata={...version.metadata,projectLocationScope:normalized.metadata.projectLocationScope,
        projectLocationWitnesses:normalized.metadata.projectLocationWitnesses};
      if(input.research && normalized.metadata.projectLocationScope !== 'project_media_only')observeNamedCompanies(state,normalized,input.target,input.research,material.id,input.sourceVersionId);
      for(const id of invalidateRemovedSourceLinks(state,material,previousLinks,normalized.significantHash))affectedProjectIds.add(id);
      for(const id of invalidateUnsupportedNamedLinks(state,{materialId:material.id,normalized}))affectedProjectIds.add(id);
      recordOfferFactsInState(state,material);
    };
    const extraction=input.extraction;
    const projected=previous.metadata?.publicTextOnly===true;
    const source=state.sources.find(item=>item.id===material.sourceId);
    const allowedAi=!!source&&material.metadata.aiUsePermitted!==false&&mayUseMaterialInAi(source,{...material.metadata,...previous.metadata});
    // Facts/quotations keep their actual publication payload and provenance recipe.
    // Nonprojected document/OCR extraction retains its existing version policy.
    const publication=projected&&source&&input.normalized?prepareSourcePublication(source,input.normalized):null;
    const websiteAssociationChecked=!!input.target?.projectId&&!!verifiedReview?.capture.origin.contentType.includes('html')
      &&!!source&&['public-web-search','project-documents','developer-page'].includes(source.adapterId);
    // This path retains the previous public payload. Never label it with a new
    // projection's acquisition key: a later fetch must still publish that revision.
    const retainedPublication=publication&&publication.text===previous.text
      &&canonicalJson(publication.pages.flatMap(page=>page.fragments.map(fragment=>({page:page.number,locator:fragment.locator,text:fragment.text,bbox:fragment.bounds??null}))))
        ===canonicalJson(previous.fragments.map(fragment=>({page:fragment.page,locator:fragment.locator,text:fragment.text,bbox:fragment.bbox??null})))
      &&canonicalJson(input.normalized?.metadata.publicProjection??null)===canonicalJson(previous.metadata?.publicProjection??null);
    const publicationVersion=retainedPublication&&publication&&input.normalized
      ? publicationExtractionVersion(input.normalized,publication.extractionVersion,websiteAssociationChecked)
      : projected?`${extraction.parserVersion}:public-projection-1`:input.normalized
        ?publicationExtractionVersion(input.normalized,input.normalized.parserVersion,websiteAssociationChecked):extraction.parserVersion;
    const publicExtractionVersion=materialReviewVersion(publicationVersion,semanticReview);
    const analysisInput=projected&&source?.config.aiUse===true&&allowedAi&&extraction.text.trim()
      ? await storeSourceReading({text:extraction.text,sourceVersionId:input.sourceVersionId,rawHash:previous.rawHash,significantHash:previous.significantHash,extractionVersion:publicExtractionVersion})
      : null;
    const extractionVersion=analysisInput?withSourceReadingVersion(publicExtractionVersion,analysisInput):`${publicExtractionVersion}:capture-1:${previous.rawHash}`;
    const existing=material.versions.find(v=>v.sourceVersionId===input.sourceVersionId&&v.extractionVersion===extractionVersion);
    if(existing){
      if(current?.sourceVersionId===input.sourceVersionId&&input.normalized&&verifiedReview){
        const dated=await saveRetainedSourceDates(material,current,input.normalized,verifiedReview.capture);
        if(dated)return {materialVersionId:dated,analysisJobId:null};
        // A date-only revision retains this exact extraction; never return its undated ancestor.
        if(current.metadata?.sourceDateBaseExtractionVersion===existing.extractionVersion)return {materialVersionId:current.id,analysisJobId:null};
      }
      await continueCurrent(existing);
      const analysisJob=allowedAi&&material.currentVersionId===existing.id&&(input.residentSubmission||input.residentReport)
        ?enqueueAnalysisInState(state,{type:'material',id:material.id},[input.sourceVersionId],{immediate:true}):null;
      return {materialVersionId:existing.id,analysisJobId:analysisJob?.id||null};
    }
    const number=material.versions.length+1;const id=`${material.id}-v${number}`;
    const publicDocument=source?.enabled&&source.config.publicDocuments!==false&&previous.rawHash
      &&previous.publicStorageKey===`public/${previous.rawHash.slice(0,2)}/${previous.rawHash}`
      &&publicDocumentPermission(previous.metadata??{},previous.rawHash,previous.contentType,material.url??'');
    const publicEvidence=material.rights==='public'&&(publicDocument||previous.metadata?.publicDisplayPermitted!==false)
      &&!previous.fragments.some(fragment=>!fragment.public)&&(!!previous.publicStorageKey||previous.fragments.some(fragment=>fragment.public));
    // Re-extracting an original never widens an already authorized public projection.
    const fragments:Evidence[]=projected
      ? previous.fragments.map((fragment,index)=>({...fragment,id:`${id}-public-${index}`,extractionVersion}))
      : extraction.pages.flatMap(page=>page.fragments.map((fragment,index)=>({id:`${id}-p${page.number}-${index}`,materialId:material.id,sourceVersionId:input.sourceVersionId,extractionVersion,page:page.number,locator:fragment.locator||`page:${page.number}:text:${fragment.start}-${fragment.end}`,text:fragment.text,bbox:fragment.bounds||null,public:publicEvidence})));
    material.versions.push({...previous,id,version:number,text:projected?previous.text:extraction.text,extractionVersion,extractionStatus:extraction.status==='unsupported'?'failed':extraction.status,fragments,createdAt:new Date().toISOString(),
      ...(input.normalized?.dates.some(date=>date.kind==='published_at')?{publishedAt:sourcedDate(input.normalized.dates,['published_at'])}:{}),
      ...(input.normalized?.dates.some(date=>date.kind==='issued_at')?{sourceCreatedAt:sourcedDate(input.normalized.dates,['issued_at'])}:{}),
      metadata:{...previous.metadata,...input.normalized?.metadata,analysisInput:analysisInput??undefined,extractionWarnings:extraction.warnings,
      ...(semanticReview?{pageReview:semanticReview,materialReadingPending:input.normalized?.metadata.materialReadingPending===true,materialInputStorageKey:input.normalized?.metadata.materialInputStorageKey}:{})}});
    if(material.currentVersionId===previous.id)material.currentVersionId=id;
    await continueCurrent(material.versions.at(-1)!);
    if(material.currentVersionId===id&&!input.normalized&&!input.residentSubmission&&!input.residentReport)recordOfferFactsInState(state,material);
    const job=allowedAi&&material.currentVersionId===id&&(input.residentSubmission||input.residentReport||fragments.some(fragment=>fragment.public))?enqueueAnalysisInState(state,{type:'material',id:material.id},[input.sourceVersionId],{immediate:true}):null;return {materialVersionId:id,analysisJobId:job?.id||null};
  },{scope:{materialIds:[input.materialId],expandSubjects:true,
    subjects:[input.normalized?.identity,...Object.values(input.normalized?.identityChecks??{})]
      .flatMap(check=>check?.status==='matched'&&check.subject?[check.subject]:[]),
    bins:input.normalized?.participants.flatMap(participant=>participant.bin?[participant.bin]:[]),
    jobIds:input.research?[input.research.requestId,input.research.sourceJobId]:[],namedCompanyProofs:true,materialIdentity}});
  for(const projectId of affectedProjectIds)await refreshProjectRisk(projectId);
  return result;
}
