import { createHash } from 'node:crypto';
import { DelayedError, Worker, type Processor } from 'bullmq';
import Redis from 'ioredis';
import { getConfig, requireRedisUrl } from '../../../packages/config/src/index.js';
import { getAdapter, projectDocumentsAdapter } from '../../../packages/connectors/src/index.js';
import type { ConnectorContext, DiscoveryInput, DocumentExtraction, FetchResult, FetchedDocument, NormalizedSourceRecord, SourceAccess, SourceAdapter, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import { decodeText, EXTRACTION_VERSION } from '../../../packages/connectors/src/extraction.js';
import { extractHtmlSourceDates } from '../../../packages/connectors/src/source-dates.js';
import { isPdfDocument, MAX_DOCUMENT_BYTES } from '../../../packages/connectors/src/documents.js';
import type { DurableJob, Source, Subject } from '../../../packages/domain/src/index.js';
import { preprocessDocument } from '../../analysis/src/preprocess.js';
import { NativeAdImageOcrEngine, type OcrResult } from '../../analysis/src/ocr.js';
import { ingestSourceRecord, readArchivedMaterialReview, RedirectedProjectError, recordSourceAccess, saveMaterialExtraction, type IngestSourceResult } from '../../../packages/db/src/ingest.js';
import { readState, mutateState, type StoreState } from '../../../packages/db/src/state.js';
import { COLLECTOR_QUEUE, MATERIAL_READINGS_QUEUE, closeQueues, createJobInState, dispatchPendingJobs, setJobState } from '../../../packages/db/src/queue.js';
import { closeDatabase, isDatabaseConnectionError } from '../../../packages/db/src/client.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { refreshDueOverdueProjects } from '../../../packages/db/src/overdue-facts.js';
import { storage } from '../../../packages/db/src/storage.js';
import { readCachedNativeAdImageOcr, readNativeAdImageOcrContexts } from '../../../packages/db/src/image-repository.js';
import { enqueueSavedNativeGalleryPolicyReviews } from '../../../packages/db/src/image-review-scheduling.js';
import { confirmedMaterialRelevance, rejectedMaterialRelevance } from '../../../packages/db/src/source-links.js';

import { activeCities, automaticCollectionSchema, collectionRequestSchema, collectionScope, collectionSlot, companyTarget, discoveryDefaults, projectTarget, queuedRecordSchema, requestedTarget, scheduledAt, scheduledTargets, sourceTargetSchema, storedDiscoveryDocumentSchema, targetJobKey, targetRecord, targetSubject } from './targets.js';
import type { AutomaticCollectionRequest, CollectionRequest, StoredDiscoveryDocument } from './targets.js';
import { confirmedInstagramProfileJobAllowed, createConnectorContext, enqueueConfirmedInstagramProfile, enqueueInstagramProfileCandidate, enqueueLinkedInstagramProfiles, enqueueMetaAdvertiserAlbum, facebookAlbumJobAllowed, instagramProfileCandidateJobAllowed, linkedInstagramProfiles, processCollectedMaterial, withTargetWebPresence } from './context.js';
import { collectImageJob, enqueueImageCandidates, isImageCollectionJob, startImageWorker } from './images.js';
import { prepareResearchNormalized, reconcileResearchRequests, runResearchCoordinator, runResearchSource, type ResearchIngestOptions } from './research-requests.js';
import { createRegionalResearchRequest, isResearchRequest, recordResearchMaterial } from '../../../packages/db/src/research-requests.js';
import { recordHomeportalRegistryLookup } from '../../../packages/db/src/homeportal-registry.js';
export type { AutomaticCollectionRequest, CollectionRequest } from './targets.js';


interface QueuedDiscoveryRecord { record:SourceRecord; discoveryDocument?:StoredDiscoveryDocument }
function retainedProjectScope(stored:SourceTarget|undefined,current:SourceTarget|undefined):SourceTarget['projectScope']{
  const sameProject=!!stored?.projectId&&current?.projectId===stored.projectId;
  const currentScope=sameProject?current?.projectScope:undefined;
  return stored?.projectScope==='explicit_part'||currentScope==='explicit_part'?'explicit_part'
    :stored?.projectScope??currentScope;
}

function assertCollectionScheduleActive(state:StoreState,job:DurableJob):void{
  const current=state.jobs.find(candidate=>candidate.id===job.id);
  const rootId=job.payload.researchRequestId;
  const root=typeof rootId==='string'?state.jobs.find(candidate=>candidate.id===rootId):undefined;
  if(!current||current.cancelRequested||current.status==='cancelled'
    ||typeof rootId==='string'&&(!root||root.cancelRequested||root.status==='cancelled'))
    throw new Error('Исследование остановлено оператором');
  if(job.payload.facebookAlbumProfile&&job.subject?.type==='project'
    &&!state.projects.some(project=>project.id===job.subject!.id&&!project.archivedAt&&!project.redirectedTo))
    throw new Error('Объект альбомного сбора архивирован или больше не доступен');
}

/** A captured article link is a new web/document candidate, not another entry in its parent's index. */
export function collectionRecordAdapter(sourceId:string,adapter:SourceAdapter,record:SourceRecord):SourceAdapter{
  if(record.data?.materialContinuation!==true)return adapter;
  return {...projectDocumentsAdapter,id:sourceId,async normalize(fetched,context){
    const normalized=await projectDocumentsAdapter.normalize(fetched,context);
    // Keep the acquisition source and witnesses; the child establishes its own identity from its own bytes.
    normalized.sourceId=sourceId;
    for(const key of ['materialContinuation','parentCaptureHash','parentRawHash','provenance']){
      if(fetched.record.data?.[key]!==undefined)normalized.metadata[key]=fetched.record.data[key];
    }
    return normalized;
  }};
}

async function serializeRecords(records:SourceRecord[]):Promise<QueuedDiscoveryRecord[]> {
  const documents=new Map<FetchedDocument,StoredDiscoveryDocument>();
  const serialized:QueuedDiscoveryRecord[]=[];
  for(const record of records){
    const {document,...rest}=record;
    let discoveryDocument:StoredDiscoveryDocument|undefined;
    if(document){
      discoveryDocument=documents.get(document);
      if(!discoveryDocument){
        const stored=await storage.put(document.body,'private',isPdfDocument(document)?{documentMaxBytes:MAX_DOCUMENT_BYTES}:undefined);
        const {body,...metadata}=document;
        discoveryDocument={...metadata,storageKey:stored.key};
        documents.set(document,discoveryDocument);
      }
    }
    serialized.push({record:rest,...(discoveryDocument?{discoveryDocument}:{})});
  }
  return serialized;
}

function accessJobState(access:SourceAccess):DurableJob['status'] {
  if(['needs_configuration','needs_authentication'].includes(access.status))return 'needs_configuration';
  if(['needs_user_action','permission_required','forbidden'].includes(access.status))return 'needs_user_action';
  if(['no_coverage','unsupported','not_found','unavailable'].includes(access.status))return 'waiting';
  return 'failed';
}
function applyPreprocessedDocument(normalized:NormalizedSourceRecord,extraction:DocumentExtraction,configurationIssue:string|null):void {
  const genericParser=normalized.parserVersion===EXTRACTION_VERSION;
  normalized.text=extraction.text;normalized.pages=extraction.pages;
  normalized.parserVersion=genericParser?extraction.parserVersion:normalized.parserVersion===extraction.parserVersion||normalized.parserVersion.endsWith(`+${extraction.parserVersion}`)?normalized.parserVersion:`${normalized.parserVersion}+${extraction.parserVersion}`;
  normalized.extractionStatus=genericParser?extraction.status:extraction.status==='needs_ocr'?'needs_ocr':'partial';
  normalized.warnings=normalized.warnings.filter(warning=>{
    const match=/^Page (\d+) (?:has missing or damaged text; OCR is required before absence claims|text extraction failed: .*)$/u.exec(warning);
    if(!match)return true;
    const page=Number(match[1]);
    return extraction.needsOcrPages.includes(page)||!extraction.pages.some(value=>value.number===page&&value.text.trim());
  });
  normalized.warnings.push(...extraction.warnings,...(configurationIssue?[configurationIssue]:[]));
  normalized.metadata.needsOcrPages=extraction.needsOcrPages;
  const capture=normalized.metadata.documentCapture;
  if(capture&&typeof capture==='object'&&!Array.isArray(capture))normalized.metadata.documentCapture={...capture,extractionStatus:normalized.extractionStatus};
}

/** An index-only refresh is not a publisher revision. Reparse the latest actual publisher bytes, even after a legacy downgrade. */
async function retainedPublisherFetch(source:Source,fetched:FetchResult,observation:SourceAccess,options:{recordId?:string;materialId?:string}):Promise<FetchResult|undefined>{
  if(!['google-news','gdelt-news'].includes(source.adapterId))return;
  const state=await readState({record:{sourceId:source.id,externalId:fetched.record.externalId,recordId:options.recordId,materialId:options.materialId}});
  const record=state.records.find(record=>record.id===options.recordId||record.sourceId===source.id&&record.externalId===fetched.record.externalId);
  const capture=state.sourceVersions.filter(version=>version.sourceRecordId===record?.id&&version.metadata.articleTextAvailable===true&&version.storageKey)
    .sort((left,right)=>Date.parse(right.fetchedAt)-Date.parse(left.fetchedAt))[0];
  if(!capture?.storageKey)return;
  const url=typeof capture.metadata.publisherArticleUrl==='string'?capture.metadata.publisherArticleUrl:capture.url;
  const document:FetchedDocument={body:await storage.get(capture.storageKey),url,requestedUrl:url,contentType:capture.contentType,fetchedAt:capture.fetchedAt,status:200,headers:{}};
  const payload=fetched.payload&&typeof fetched.payload==='object'?fetched.payload:{};
  return {...fetched,document,payload:{...payload,transport:'publisher',publisherAccess:observation,retainedCapture:{sourceVersionId:capture.id,metadata:capture.metadata}},
    access:{...fetched.access,message:`Publisher ${observation.status}: ${observation.message} Reused publisher capture from ${capture.fetchedAt}; no fresh publisher article was downloaded.`}};
}


async function fetchAndIngest(source:Source,adapter:SourceAdapter,context:ConnectorContext,record:SourceRecord,options:{regionId?:string|null;target?:SourceTarget;externalIds?:DiscoveryInput['externalIds'];materialId?:string;recordId?:string;immediateAnalysis?:boolean;jobId?:string;research?:ResearchIngestOptions;researchSaved?:(saved:IngestSourceResult)=>Promise<void>;residentSubmission?:boolean;residentReport?:boolean;residentSubmissionId?:string;residentSubmissionItemId?:string}):Promise<{access:SourceAccess;saved?:IngestSourceResult;attachments?:SourceRecord[];target?:SourceTarget}>{
  context.signal?.throwIfAborted();
  adapter=collectionRecordAdapter(source.id,adapter,record);
  if(record.data?.regionalDiscovery===true){
    const state=await readState({sourceIds:[source.id]});
    if(source.adapterId!=='krisha-projects'||!source.enabled||!source.discoveryEnabled||source.config.automatedCollection!==true||source.config.regionalDiscovery!==true||
      !source.coverage.some(coverage=>coverage.regionId===options.regionId&&coverage.supported)||!activeCities(state.regions).some(city=>city.id===options.regionId)){
      return {access:{status:'no_coverage',message:'Региональное обнаружение выключено или город не поддерживается',checkedAt:new Date().toISOString()}};
    }
  }
  const publisherIdentificationOnly=record.data?.publisherIdentificationOnly===true;
  if(publisherIdentificationOnly)options.target=undefined;
  const fetchRecord=targetRecord(record,options.target);
  if(options.externalIds)fetchRecord.data={...fetchRecord.data,externalIds:options.externalIds};
  let fetched=await adapter.fetch(fetchRecord,context);
  if(options.target)fetched.record=targetRecord(fetched.record,options.target);
  await recordSourceAccess(source.id,fetched.access,{recordId:options.recordId,externalId:record.externalId,url:record.url});
  if(fetched.access.status!=='available')return {access:fetched.access};
  let normalized=await adapter.normalize(fetched,context);
  if(options.residentSubmission){
    normalized.kind='document';
    normalized.metadata.residentOrigin='telegram';
    normalized.metadata.residentSubmission=true;
    normalized.metadata.residentSubmissionId=options.residentSubmissionId;
    normalized.metadata.residentSubmissionItemId=options.residentSubmissionItemId;
    normalized.metadata.residentReport=options.residentReport===true;
  }
  if(!options.target&&record.data?.regionalDiscovery===true&&source.adapterId==='krisha-projects'){
    if(!options.regionId)throw new Error('Региональная находка не содержит выбранный город');
    const intake=await createRegionalResearchRequest(normalized,options.regionId);
    const state=await readState({collectionSubject:{type:'project',id:intake.projectId}});
    const project=state.projects.find(project=>project.id===intake.projectId);
    if(!project)throw new Error('Предмет регионального исследования не найден');
    options.target=projectTarget(project,state.companies,[],'whole_complex');
    options.research={requestId:intake.id,sourceJobId:options.jobId??intake.id,regionId:options.regionId,target:options.target};
    options.researchSaved=saved=>recordResearchMaterial(intake.id,options.jobId??intake.id,saved);
    fetched.record=targetRecord(fetched.record,options.target);
    normalized=await adapter.normalize(fetched,context);
  }
  let observation:SourceAccess|undefined;
  if(['google-news','gdelt-news'].includes(source.adapterId)&&normalized.metadata.articleTextAvailable===false){
    observation=normalized.metadata.publisherAccess as SourceAccess;
    fetched.access={...fetched.access,message:`News-index candidate retained; publisher ${observation.status}: ${observation.message}`};
    await recordSourceAccess(source.id,observation);
    const retained=await retainedPublisherFetch(source,fetched,observation,options);
    if(retained){
      fetched=retained;
      normalized=await adapter.normalize(fetched,context);
      const retainedPayload = fetched.payload as { retainedCapture: { metadata: Record<string, unknown> } };
      if (retainedPayload.retainedCapture.metadata.pageReview) normalized.metadata.pageReview = retainedPayload.retainedCapture.metadata.pageReview;
    }
  }
  const prepareResearch=async()=>{
    const research=options.research;if(!research||publisherIdentificationOnly)return;
    const target=await prepareResearchNormalized(normalized,{...research,target:options.target??research.target});
    if(JSON.stringify(target)!==JSON.stringify(options.target)){
      // Reparse actual bytes for the canonical scope; pending-target facts are not simply relabelled.
      fetched.record=targetRecord(fetched.record,target);
      normalized=await adapter.normalize(fetched,context);
      options.target=target;
      options.target=await prepareResearchNormalized(normalized,{...research,target});
    }else options.target=target;
    research.target=options.target;
  };
  const persist=async()=>{
    const save=async()=>{
      context.signal?.throwIfAborted();
      if(options.jobId){
        const job=await readJob(options.jobId);
        if(job?.cancelRequested||job?.status==='cancelled')throw new Error('Задание остановлено оператором');
      }
      if(options.research){
        const root=await readJob(options.research.requestId);
        if(!root||root.cancelRequested||root.status==='cancelled')throw new Error('Исследование остановлено оператором');
      }
      return ingestSourceRecord({normalized,document:fetched.document,regionId:options.regionId,target:options.target,
        projectId:normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'?normalized.identity.subject.id:null,
        materialId:options.materialId,recordId:options.recordId,immediateAnalysis:options.immediateAnalysis,observation,
        residentSubmission:options.residentSubmission===true,residentReport:options.residentReport===true,
        residentSubmissionId:options.residentSubmissionId,residentSubmissionItemId:options.residentSubmissionItemId,
        research:options.research?{requestId:options.research.requestId,sourceJobId:options.research.sourceJobId}:undefined});
    };
    try{return await save();}
    catch(error){
      if(!(error instanceof RedirectedProjectError)||!options.research||!options.target?.projectId||error.projectId!==options.target.projectId)throw error;
      const root=await readJob(options.research.requestId);
      if(typeof root?.payload.projectId!=='string'||root.payload.projectId===options.target.projectId)throw error;
      await prepareResearch();
      return (await processCollectedMaterial({source,context,normalized,document:fetched.document,target:options.target,deferSemantics:true,persist:save})).saved;
    }
  };
  context.signal?.throwIfAborted();
  if(options.jobId&&(await readJob(options.jobId))?.cancelRequested)throw new Error('Задание остановлено оператором');
  await prepareResearch();
  if(record.data?.materialContinuation===true)normalized.metadata.materialContinuation=true;
  // A restarted fetch must reuse completed semantics, never restore its earlier pending baseline.
  if(fetched.document){
    const retained=await readState({record:{sourceId:source.id,externalId:normalized.externalId,recordId:options.recordId,materialId:options.materialId}});
    const prior=retained.materials.filter(material=>material.sourceId===source.id).flatMap(material=>material.versions).findLast(version=>version.rawHash===normalized.rawHash&&version.metadata?.pageReview);
    const snapshotKey=prior?.metadata?.materialInputStorageKey;
    if(typeof snapshotKey==='string'){
      const snapshot=JSON.parse(Buffer.from(await storage.get(snapshotKey)).toString('utf8')) as NormalizedSourceRecord;
      if(snapshot.sourceId!==source.id||snapshot.externalId!==normalized.externalId||snapshot.rawHash!==normalized.rawHash)throw new Error('MATERIAL_RETRY_INPUT_MISMATCH');
    }
    // Only the semantic archive is reusable across targets. Fresh normalization owns
    // extraction, identity, facts/dates, projections, permissions and acquisition witnesses.
    // processCollectedMaterial validates this archive against the new target-independent
    // capture inventory; changed readable content cannot borrow an obsolete review.
    if(prior?.metadata?.pageReview)normalized.metadata.pageReview=prior.metadata.pageReview;
  }
  const processed=await processCollectedMaterial({source,context,normalized,document:fetched.document,target:options.target,deferSemantics:true,
    relevanceOnly:options.residentSubmission===true,confirmedOnly:options.residentSubmission===true,
    requireTargetRelevance:options.residentSubmission===true,persist});
  const saved=processed.saved;
  await options.researchSaved?.(saved);
  // Commit acquisition and its cancellation lineage before starting independent reading work.
  await dispatchPendingJobs();
  if(!options.residentSubmission){
    await enqueueImageCandidates({normalized,saved,target:options.target,researchRequestId:options.research?.requestId});
    // Research readers can keep traversing source pages after this material is durable.
    // Make its policy-checked photo jobs claimable before returning to that traversal.
    await dispatchPendingJobs();
  }
  const attachments=record.data?.materialContinuation===true||options.residentSubmission?[]:processed.attachments;
  if(!options.research&&attachments.length)await mutateState(state=>{
    for(const attachment of attachments)createJobInState(state,{kind:'fetch',
      key:`material-document-${saved.materialId}-${attachment.data?.parentCaptureHash}-${attachment.externalId}`,
      sourceId:source.id,regionId:options.regionId,subject:options.target?targetSubject(options.target):undefined,
      payload:{record:attachment,...(options.target?{target:options.target}:{})}});
  },{scope:{sourceIds:[source.id]}});
  return {access:fetched.access,saved,target:options.target,attachments};
}

export async function collectOnce(request:CollectionRequest,signal?:AbortSignal):Promise<{discovered:number;changed:number;unchanged:number;materials:string[];access:SourceAccess;nextCursor?:string}>{
  const input=collectionRequestSchema.parse(request);
  const subject=input.projectId||input.target?.projectId?{type:'project' as const,id:(input.projectId||input.target?.projectId)!}:input.companyId||input.target?.companyId?{type:'company' as const,id:(input.companyId||input.target?.companyId)!}:undefined;
  const state=await readState(subject?{collectionSubject:subject}:{});
  const source=state.sources.find(s=>s.id===input.sourceId);if(!source)throw new Error('Источник не найден. Выполните db:seed.');
  const adapter=getAdapter(source.adapterId);if(!adapter)throw new Error(`Адаптер ${source.adapterId} не зарегистрирован`);
  const selected=requestedTarget(input,state);
  const regionId=selected?.regionId??input.regionId;
  const region=regionId?state.regions.find(r=>r.id===regionId):undefined;
  if(regionId&&!region)throw new Error('Регион не найден');
  const coverage=source.coverage.find(c=>c.regionId===regionId);
  const regional=source.adapterId==='krisha-projects'&&!selected&&!input.query&&!input.url&&!input.externalId;
  if(regional&&(!source.enabled||!source.discoveryEnabled||source.config.automatedCollection!==true||source.config.regionalDiscovery!==true||
    !coverage?.supported||!activeCities(state.regions).some(city=>city.id===regionId))){
    return {discovered:0,changed:0,unchanged:0,materials:[],access:{status:'no_coverage',message:'Региональное обнаружение выключено или город не поддерживается',checkedAt:new Date().toISOString()}};
  }
  const limit=Math.max(1,Math.min(source.schedule.maxRequestsPerRun,input.limit??getConfig().collectorMaxRequests));
  const context=await withTargetWebPresence({...createConnectorContext(source,signal),extractMaterial:undefined},source,selected?.target);
  const discovery=discoveryDefaults(source,{region:region?{id:region.id,name:region.name,externalIds:{...region.externalIds,...coverage?.externalIds}}:undefined,externalIds:{...coverage?.externalIds,...input.externalIds},target:selected?.target,cursor:input.cursor,limit,url:input.url,query:input.query,domain:input.domain,advertiserId:input.advertiserId});
  if(regional){discovery.query=undefined;discovery.url=undefined;}
  const result=input.externalId&&input.url&&!['meta-ads','google-ads'].includes(source.adapterId)?{access:{status:'available' as const,message:'Запрошена конкретная запись',checkedAt:new Date().toISOString()},records:[{externalId:input.externalId,url:input.url}],nextCursor:undefined}:await adapter.discover(discovery,context);
  await recordSourceAccess(source.id,result.access);
  await recordHomeportalRegistryLookup(source.id,'homeportalLookup' in result?result.homeportalLookup:undefined,{target:selected?.target,regionId,immediateAnalysis:input.immediateAnalysis});
  if(result.access.status!=='available'&&!result.records.length)return {discovered:0,changed:0,unchanged:0,materials:[],access:result.access,...(result.nextCursor===undefined?{}:{nextCursor:result.nextCursor})};
  let changed=0;let unchanged=0;const materials:string[]=[];let access=result.access;
  for(const record of result.records.slice(0,limit)){
    const fetched=await fetchAndIngest(source,adapter,context,record,{regionId,target:selected?.target,externalIds:discovery.externalIds,immediateAnalysis:input.immediateAnalysis});
    if(!fetched.saved){access=fetched.access;continue;}
    if(result.access.status==='available')access=fetched.access;
    if(fetched.saved.changed||fetched.saved.extractionChanged)changed++;else unchanged++;
    materials.push(fetched.saved.materialId);
  }
  if(result.access.status!=='available')await recordSourceAccess(source.id,result.access);
  return {discovered:result.records.length,changed,unchanged,materials,access,...(result.nextCursor===undefined?{}:{nextCursor:result.nextCursor})};
}

export async function runCollectionJob(jobId:string,signal?:AbortSignal):Promise<unknown>{
  const state=await readState({jobIds:[jobId]});
  const job=state.jobs.find(j=>j.id===jobId);if(!job)throw new Error('Задание не найдено');
  if(job.cancelRequested||job.status==='cancelled'){await setJobState(job.id,{status:'cancelled'});return {cancelled:true};}
  if(job.status==='completed'&&!isImageCollectionJob(job))return job.result;
  if(isResearchRequest(job))return runResearchCoordinator(job);
  if(job.payload.operation==='research-source')return runResearchSource(job,async(source,context,record,research,recordSaved)=>{
    const adapter=getAdapter(source.adapterId);if(!adapter)throw new Error(`Адаптер ${source.adapterId} отсутствует`);
    return fetchAndIngest(source,adapter,context,record,{regionId:research.regionId,target:research.target,immediateAnalysis:true,jobId:job.id,research,researchSaved:recordSaved});
  },serializeRecords,signal);
  const source=state.sources.find(s=>s.id===job.sourceId);if(!source)throw new Error('Источник задания не найден');
  if(!source.enabled){await setJobState(job.id,{status:'waiting',error:'Источник выключен'});return {waiting:true};}
  const region=job.regionId?state.regions.find(r=>r.id===job.regionId):null;
  if(region&&job.payload.manual!==true&&(region.kind==='city'?!activeCities(state.regions).some(city=>city.id===region.id):!region.discoveryEnabled||!region.schedulesEnabled)){await setJobState(job.id,{status:'cancelled',error:'Мониторинг региона выключен'});return {cancelled:true};}
  if(job.payload.regionalDiscovery===true&&(!source.discoveryEnabled||source.config.automatedCollection!==true||source.config.regionalDiscovery!==true||
    !source.coverage.some(coverage=>coverage.regionId===job.regionId&&coverage.supported))){
    await setJobState(job.id,{status:'cancelled',error:'Региональное обнаружение выключено или город не поддерживается'});return {cancelled:true};
  }
  if(isImageCollectionJob(job))return collectImageJob(job,signal);
  if(job.kind==='extract'&&job.payload.purpose==='native_ad_image_quotation'){
    const {materialId,materialVersionId,sourceVersionId,imageId,observedSha256,model,ocrPolicyVersion}=job.payload;
    if(typeof materialId!=='string'||typeof materialVersionId!=='string'||typeof sourceVersionId!=='string'
      ||typeof imageId!=='string'||typeof observedSha256!=='string'||job.subject?.type!=='material'||job.subject.id!==materialId
      ||ocrPolicyVersion!=='native-ad-image-ocr-1'||model!=='gpt-6-luna'||!job.inputVersionIds.includes(sourceVersionId)){
      throw new Error('NATIVE_AD_OCR_INVALID_JOB');
    }
    const admitted=await readNativeAdImageOcrContexts({materialId,materialVersionIds:[materialVersionId],sourceVersionId,imageId,observedSha256,currentOnly:false});
    const capture=admitted.find(item=>item.sourceId===source.id);
    if(!capture){
      const result={status:'needs_configuration'};
      await setJobState(job.id,{status:'needs_configuration',stage:'image_ocr_permission',error:'NATIVE_AD_OCR_NOT_ADMITTED',result});return result;
    }
    await setJobState(job.id,{status:'running',stage:'image_ocr',progress:10,error:null});
    const cached=await readCachedNativeAdImageOcr(capture);
    let result:OcrResult;
    if(cached){
      if(cached.reading.width!==capture.width||cached.reading.height!==capture.height)throw new Error('NATIVE_AD_OCR_CACHE_DIMENSIONS');
      result={status:cached.reading.status,parserVersion:ocrPolicyVersion,warnings:[],pages:[{number:1,text:cached.text,width:capture.width,height:capture.height,
        fragments:cached.reading.blocks.map(block=>({text:cached.text.slice(block.start,block.end),start:block.start,end:block.end,bounds:block.bbox}))}]};
    }else{
      const bytes=await storage.get(capture.storageKey);
      if(bytes.byteLength!==capture.byteLength||createHash('sha256').update(bytes).digest('hex')!==observedSha256)throw new Error('NATIVE_AD_OCR_IMAGE_HASH');
      if((await readJob(job.id))?.cancelRequested)return {cancelled:true};
      if(!(await readNativeAdImageOcrContexts({materialId,materialVersionIds:[materialVersionId],sourceVersionId,imageId,observedSha256,currentOnly:false})).length){
        await setJobState(job.id,{status:'needs_configuration',stage:'image_ocr_permission',error:'NATIVE_AD_OCR_NOT_ADMITTED'});return {status:'needs_configuration'};
      }
      result=await new NativeAdImageOcrEngine(capture.width,capture.height).extract({bytes,mediaType:capture.mediaType,pageNumbers:[1],signal});
    }
    if((await readJob(job.id))?.cancelRequested)return {cancelled:true};
    if(result.status==='failed'||result.status==='needs_configuration'){
      await setJobState(job.id,{status:result.status,stage:'image_ocr',error:result.message,result:{status:result.status}});return {status:result.status};
    }
    const text=result.pages.map(page=>page.text).join('\n\n');
    if(!text.trim()){
      const completed={materialVersionId,analysisJobId:null,ocrStatus:'unreadable'};
      await setJobState(job.id,{status:'completed',stage:'image_ocr_complete',progress:100,error:null,result:completed});return completed;
    }
    const extraction:DocumentExtraction={status:result.status,text,pages:result.pages,needsOcrPages:[],language:'unknown',parserVersion:ocrPolicyVersion,warnings:[]};
    const saved=await saveMaterialExtraction({materialId,sourceVersionId,extraction,
      nativeAdImage:{materialVersionId,imageId,observedSha256,model,policyVersion:ocrPolicyVersion,jobId:job.id}});
    await setJobState(job.id,{status:'completed',stage:'image_ocr_complete',progress:100,error:null,result:saved});return saved;
  }
  await setJobState(job.id,{status:'running',stage:job.kind,progress:0,error:null});
  const sourceAdapter=getAdapter(source.adapterId);if(!sourceAdapter)throw new Error(`Адаптер ${source.adapterId} отсутствует`);
  const adapter=sourceAdapter;
  const input=collectionRequestSchema.parse({sourceId:source.id,regionId:job.regionId??undefined,
    target:job.payload.target,projectId:job.payload.target?undefined:job.payload.projectId??(job.subject?.type==='project'?job.subject.id:undefined),
    companyId:job.payload.target?undefined:job.payload.companyId??(job.subject?.type==='company'?job.subject.id:undefined),
    externalIds:job.payload.externalIds,cursor:job.payload.cursor,limit:job.payload.limit,url:job.payload.url,query:job.payload.query,domain:job.payload.domain,advertiserId:job.payload.advertiserId});
  let target=input.target;
  if(!target&&(input.projectId||input.companyId)){
    const subject:Subject=input.projectId?{type:'project',id:input.projectId}:{type:'company',id:input.companyId!};
    target=requestedTarget(input,await readState({collectionSubject:subject}))?.target;
  }
  if(target&&job.subject&&['project','company'].includes(job.subject.type)&&(job.subject.type==='project'?target.projectId:target.companyId)!==job.subject.id)throw new Error('Цель задания не соответствует предмету сбора');
  let residentSubmission=job.payload.residentSubmission===true;
  let residentReport=job.payload.residentReport===true;
  let residentSubmissionId=typeof job.payload.residentSubmissionId==='string'?job.payload.residentSubmissionId:undefined;
  let residentSubmissionItemId=typeof job.payload.residentSubmissionItemId==='string'?job.payload.residentSubmissionItemId:undefined;
  if(job.kind==='fetch'&&job.subject?.type==='material'){
    const residentState=await readState({materialIds:[job.subject.id]});
    const residentMaterial=residentState.materials.find(material=>material.id===job.subject!.id);
    if(residentMaterial?.metadata.residentSubmission===true){
      residentSubmission=true;
      residentReport=residentMaterial.metadata.residentReport===true;
      residentSubmissionId=typeof residentMaterial.metadata.residentSubmissionId==='string'?residentMaterial.metadata.residentSubmissionId:residentSubmissionId;
      residentSubmissionItemId=typeof residentMaterial.metadata.residentSubmissionItemId==='string'?residentMaterial.metadata.residentSubmissionItemId:residentSubmissionItemId;
      const projectId=typeof residentMaterial.metadata.residentTargetProjectId==='string'?residentMaterial.metadata.residentTargetProjectId:undefined;
      if(!target&&projectId){
        const residentTargetState=await readState({collectionSubject:{type:'project',id:projectId}});
        const residentProject=residentTargetState.projects.find(project=>project.id===projectId);
        if(residentProject&&!residentProject.redirectedTo)target=projectTarget(residentProject,residentTargetState.companies);
      }
    }
  }
  let research:ResearchIngestOptions|undefined;
  if(typeof job.payload.researchRequestId==='string'){
    const root=await readJob(job.payload.researchRequestId);
    if(!root||root.cancelRequested||root.status==='cancelled'){
      await setJobState(job.id,{status:'cancelled',error:'Исследование остановлено оператором'});return {cancelled:true};
    }
    // Refresh the root project itself or an alias with a direct persisted redirect to it.
    // Request lineage alone never turns a company-only, untargeted, or social acquisition into root-project material.
    // Fetch ingestion revalidates the same saved bytes against the refreshed target.
    const rootProjectId=typeof root.payload.projectId==='string'?root.payload.projectId:undefined;
    const frozenProjectId=target?.projectId;
    if(rootProjectId&&frozenProjectId&&!job.payload.linkedSocialProfile&&!job.payload.facebookAlbumProfile&&!job.payload.instagramProfileMaterial&&!job.payload.instagramProfileCandidateMaterial){
      let followsRoot=frozenProjectId===rootProjectId;
      if(!followsRoot){
        const priorState=await readState({projectIds:[frozenProjectId]});
        const priorProject=priorState.projects.find(project=>project.id===frozenProjectId);
        followsRoot=priorProject?.redirectedTo===rootProjectId;
      }
      if(followsRoot){
        const current=await readState({collectionSubject:{type:'project',id:rootProjectId}});
        const project=current.projects.find(project=>project.id===rootProjectId);
        if(project&&!project.archivedAt&&!project.redirectedTo)target=projectTarget(project,current.companies);
      }
    }
    if(target&&job.regionId&&typeof job.payload.researchSourceJobId==='string')research={
      requestId:root.id,sourceJobId:job.payload.researchSourceJobId,regionId:job.regionId,target};
  }
  let context=await withTargetWebPresence({...createConnectorContext(source,signal),...(job.kind==='extract'&&typeof job.payload.storageKey==='string'?{}:{extractMaterial:undefined})},source,target);
  const subject=job.subject??(target?targetSubject(target):undefined);
  if(['discovery','history','nightly'].includes(job.kind)){
    if(job.payload.facebookAlbumProfile&&(!source.discoveryEnabled||source.config.automatedCollection!==true
      ||!await facebookAlbumJobAllowed(job))){
      const access:SourceAccess={status:'permission_required',message:'Native Meta profile witness or album collection permission is no longer current; no inventory requested',checkedAt:new Date().toISOString()};
      await setJobState(job.id,{status:'needs_user_action',error:access.message,result:{access}});return {access};
    }
    if(job.payload.instagramProfileMaterial&&(!source.enabled||!source.discoveryEnabled||source.config.automatedCollection!==true
      ||source.config.aiUse!==true||!await confirmedInstagramProfileJobAllowed(job))){
      const access:SourceAccess={status:'permission_required',message:'Current confirmed Instagram profile identity or collection permission is no longer valid; no inventory requested',checkedAt:new Date().toISOString()};
      await setJobState(job.id,{status:'needs_user_action',error:access.message,result:{access}});return {access};
    }
    if(job.payload.instagramProfileCandidateMaterial&&(!source.enabled||!source.discoveryEnabled||source.config.automatedCollection!==true
      ||source.config.aiUse!==true||!await instagramProfileCandidateJobAllowed(job))){
      const access:SourceAccess={status:'permission_required',message:'Current source-backed Instagram candidate or collection permission is no longer valid; no inventory requested',checkedAt:new Date().toISOString()};
      await setJobState(job.id,{status:'needs_user_action',error:access.message,result:{access}});return {access};
    }
    if(job.payload.linkedSocialProfile&&(!source.discoveryEnabled||source.config.automatedCollection!==true
      ||!linkedInstagramProfiles(context).some(profile=>input.url===`${profile.url}/posts`))){
      const access:SourceAccess={status:'permission_required',message:'Source-backed Instagram profile or collection permission is no longer current; no inventory requested',checkedAt:new Date().toISOString()};
      await setJobState(job.id,{status:'needs_user_action',error:access.message,result:{access}});return {access};
    }
    await enqueueLinkedInstagramProfiles(source,context,target,job);
    const coverage=source.coverage.find(c=>c.regionId===job.regionId);
    const limit=Math.max(1,Math.min(source.schedule.maxRequestsPerRun,input.limit??source.schedule.maxRequestsPerRun));
    if(job.payload.remaining!==undefined&&(typeof job.payload.remaining!=='number'||!Number.isSafeInteger(job.payload.remaining)||job.payload.remaining<1))throw new Error('Некорректный остаток лимита сбора');
    const remaining=target?(typeof job.payload.remaining==='number'&&Number.isSafeInteger(job.payload.remaining)&&job.payload.remaining>0?Math.min(job.payload.remaining,source.schedule.maxRequestsPerRun):limit):undefined;
    const discovery=discoveryDefaults(source,{region:region?{id:region.id,name:region.name,externalIds:{...region.externalIds,...coverage?.externalIds}}:undefined,externalIds:{...coverage?.externalIds,...input.externalIds},target,cursor:input.cursor,limit:Math.min(limit,remaining??limit),url:input.url,query:input.query,domain:input.domain,advertiserId:input.advertiserId});
    if(job.payload.regionalDiscovery===true){discovery.query=undefined;discovery.url=undefined;}
    const result=await adapter.discover(discovery,context);
    await recordSourceAccess(source.id,result.access);
    await recordHomeportalRegistryLookup(source.id,result.homeportalLookup,{target,regionId:job.regionId,immediateAnalysis:job.payload.critical===true});
    if(result.access.status!=='available'&&!result.records.length){
      if(result.access.status==='rate_limited'){await setJobState(job.id,{status:'queued',error:result.access.message,nextRunAt:new Date(Date.now()+(result.access.retryAfterSeconds||60)*1000).toISOString()});throw new Error(`rate_limited: ${result.access.message}`);}
      await setJobState(job.id,{status:accessJobState(result.access),error:result.access.message,result:{access:result.access,coverage:result.coverage}});return {access:result.access};
    }
    signal?.throwIfAborted();
    if((await readJob(jobId))?.cancelRequested)throw new Error('Задание остановлено оператором');
    // A native cursor starts after the acquired page: retain its entire bounded page, never discard its tail.
    const nativeInstagramProfile=!!job.payload.instagramProfileMaterial||!!job.payload.instagramProfileCandidateMaterial;
    const discoveredRecords=job.payload.linkedSocialProfile||job.payload.facebookAlbumProfile||nativeInstagramProfile?result.records:result.records.slice(0,discovery.limit);
    const records=await serializeRecords(discoveredRecords.map(record=>({...targetRecord(record,target),data:{...record.data,...(target?{target}:{}),externalIds:discovery.externalIds,
      ...(job.payload.linkedSocialProfile?{linkedSocialProfile:job.payload.linkedSocialProfile}:{}),
      ...(job.payload.instagramProfileMaterial?{instagramProfileMaterial:job.payload.instagramProfileMaterial}:{}),
      ...(job.payload.instagramProfileCandidateMaterial?{instagramProfileCandidateMaterial:job.payload.instagramProfileCandidateMaterial}:{})}})));
    const nextRemaining=remaining===undefined?undefined:remaining-Math.max(1,records.length);
    const continueDiscovery=job.payload.regionalDiscovery!==true&&result.access.status==='available'&&!!result.nextCursor&&result.nextCursor!==input.cursor&&(nextRemaining===undefined||nextRemaining>0);
    const fetchKey=(record:SourceRecord)=>`discovered-${createHash('sha256').update(`${typeof job.payload.socialDiscoveryKey==='string'?job.payload.socialDiscoveryKey:job.id}:${record.externalId}`).digest('hex')}`;
    const pageKey=`page-${job.id}-${result.nextCursor}`;
    await mutateState(current=>{
      assertCollectionScheduleActive(current,job);
      for(const {record,discoveryDocument} of records){
        createJobInState(current,{kind:'fetch',key:fetchKey(record),subject,sourceId:source.id,regionId:job.regionId,payload:{record,...(target?{target}:{}),externalIds:discovery.externalIds,...(discoveryDocument?{discoveryDocument}:{}),discoveryJobId:job.id,critical:job.payload.critical===true,
          ...(research?{researchRequestId:research.requestId,researchSourceJobId:research.sourceJobId}:{}),
          ...(job.payload.instagramProfileMaterial?{instagramProfileMaterial:job.payload.instagramProfileMaterial}:{}),
          ...(job.payload.instagramProfileCandidateMaterial?{instagramProfileCandidateMaterial:job.payload.instagramProfileCandidateMaterial}:{}),
          ...(job.payload.linkedSocialProfile?{linkedSocialProfile:job.payload.linkedSocialProfile}:{} )},nextRunAt:new Date(Date.now()+current.jobs.filter(j=>j.sourceId===source.id&&j.status==='queued').length*source.schedule.minDelayMs).toISOString()});
      }
      if(continueDiscovery)createJobInState(current,{kind:job.kind,key:pageKey,subject,sourceId:source.id,regionId:job.regionId,payload:{...job.payload,...(target?{target}:{}),externalIds:discovery.externalIds,cursor:result.nextCursor,...(nextRemaining===undefined?{}:{remaining:nextRemaining})},nextRunAt:new Date(Date.now()+source.schedule.minDelayMs).toISOString()});
      if(target&&subject&&result.access.status==='available'){
        const currentSource=current.sources.find(candidate=>candidate.id===source.id)!;
        const saved=currentSource.config.discoveryCursors;
        const cursors:Record<string,string>=saved&&typeof saved==='object'&&!Array.isArray(saved)?Object.fromEntries(Object.entries(saved).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{};
        const cursorKey=`${subject.type}:${subject.id}${job.payload.linkedSocialProfile||job.payload.instagramProfileMaterial||job.payload.instagramProfileCandidateMaterial?`:instagram:${input.url}`:job.payload.facebookAlbumProfile?`:facebook:${input.url}`:''}`;
        if(result.nextCursor&&result.nextCursor!==input.cursor)cursors[cursorKey]=result.nextCursor;
        else delete cursors[cursorKey];
        currentSource.config.discoveryCursors=cursors;
      }
      if(job.payload.regionalDiscovery===true&&job.regionId&&result.access.status==='available'){
        const currentSource=current.sources.find(candidate=>candidate.id===source.id)!;
        const saved=currentSource.config.regionalDiscoveryCursors;
        const cursors:Record<string,string>=saved&&typeof saved==='object'&&!Array.isArray(saved)?Object.fromEntries(Object.entries(saved).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{};
        if(result.nextCursor)cursors[job.regionId]=result.nextCursor;else delete cursors[job.regionId];
        currentSource.config.regionalDiscoveryCursors=cursors;
      }
      const currentRegion=current.regions.find(r=>r.id===job.regionId);if(currentRegion&&!target)currentRegion.fillStatus=continueDiscovery?'running':'partial';
    },{scope:{sourceIds:[source.id],regionIds:job.regionId?[job.regionId]:[],projectIds:target?.projectId?[target.projectId]:[],
      jobIds:[job.id,...(research?[research.requestId]:[]),...(job.payload.linkedSocialProfile||job.payload.facebookAlbumProfile||nativeInstagramProfile
        ?[...records.map(({record})=>fetchKey(record)),...(continueDiscovery?[pageKey]:[])].map(key=>`job-${createHash('sha256').update(key).digest('hex').slice(0,40)}`):[])]}});
    if(result.access.status==='rate_limited'){await setJobState(job.id,{status:'queued',error:result.access.message,nextRunAt:new Date(Date.now()+(result.access.retryAfterSeconds||60)*1000).toISOString(),result:{records:result.records.length,access:result.access,coverage:result.coverage}});throw new Error(`rate_limited: ${result.access.message}`);}
    const partial=result.access.status!=='available';
    await setJobState(job.id,{status:partial?accessJobState(result.access):'completed',progress:100,error:partial?result.access.message:null,
      result:{records:result.records.length,nextCursor:result.nextCursor||null,coverage:result.coverage,...(partial?{access:result.access}:{})}});
    return {records:result.records.length,...(partial?{access:result.access}:{})};
  }
  if(job.kind==='extract'&&typeof job.payload.storageKey==='string'){
    const materialId=String(job.payload.materialId||job.subject?.id||'');const sourceVersionId=String(job.payload.sourceVersionId||'');
    const state=await readState({materialIds:[materialId]});
    const material=state.materials.find(item=>item.id===materialId);
    const previous=material?.versions.findLast(version=>version.sourceVersionId===sourceVersionId);
    if(!material||!previous)throw new Error('Исходная версия извлечения не найдена');
    if(material.versions.find(version=>version.id===material.currentVersionId)?.sourceVersionId!==sourceVersionId
      || typeof job.payload.rawHash==='string'&&job.payload.rawHash!==previous.rawHash){
      const result={superseded:true,sourceVersionId};
      await setJobState(job.id,{status:'completed',stage:'capture_superseded',progress:100,result});return result;
    }
    const bytes=await storage.get(job.payload.storageKey);
    if(createHash('sha256').update(bytes).digest('hex')!==previous.rawHash)throw new Error('MATERIAL_EXTRACTION_RAW_HASH_MISMATCH');
    const retainedReview=previous.metadata?.pageReview?await readArchivedMaterialReview(previous.metadata.pageReview):undefined;
    const retainedCapture=retainedReview?.capture;
    if(retainedCapture&&retainedCapture.origin.rawHash!==previous.rawHash)throw new Error('MATERIAL_EXTRACTION_CAPTURE_MISMATCH');
    const retainedHeaders=Object.fromEntries((retainedCapture?.metadata??[]).filter(field=>field.locator.startsWith('http:header:')).map(field=>[field.locator.slice('http:header:'.length),field.rawValue]));
    if(retainedCapture?.origin.textOrigin==='browser_dom')retainedHeaders['x-saq-capture-origin']='browser_dom';
    const filename=retainedCapture?.metadata.find(field=>field.locator==='document:filename')?.rawValue??job.payload.filename;
    const residentInternalUrl=material.metadata.residentSubmission===true?`resident://telegram/${material.id}/${sourceVersionId}`:'';
    const sourceUrl=retainedCapture?.origin.sourceUrl??material.url??residentInternalUrl;
    const document:FetchedDocument={body:bytes,url:sourceUrl,requestedUrl:retainedCapture?.origin.requestedUrl??material.url??sourceUrl,
      contentType:retainedCapture?.origin.contentType??String(job.payload.contentType??state.sourceVersions.find(version=>version.id===sourceVersionId)?.contentType??previous.contentType),fetchedAt:previous.fetchedAt,status:200,headers:retainedHeaders,
      ...(typeof filename==='string'?{filename}:{})};
    const acquiredVersion=state.sourceVersions.find(version=>version.id===sourceVersionId);
    const acquisitionMetadata={...acquiredVersion?.metadata,...previous.metadata};
    const newsSource=['google-news','gdelt-news'].includes(source.adapterId)&&acquisitionMetadata.materialContinuation!==true;
    const retainedPublisherHtml=(metadata:Record<string,unknown>)=>newsSource
      &&typeof metadata.publisherArticleUrl==='string'&&!!metadata.publisherArticleUrl.trim();
    const retainedNewsInput=(record:SourceRecord,metadata:Record<string,unknown>):Pick<FetchResult,'record'|'payload'>=>{
      if(!newsSource)return {record};
      // Legacy snapshots may omit nullable index fields; absence is not invented attribution.
      const retainedMetadata={...metadata,publisherUrl:metadata.publisherUrl??null,indexAuthors:metadata.indexAuthors??[],
        indexPublishedRaw:metadata.indexPublishedRaw??null,copyright:metadata.copyright??null,storyId:metadata.storyId??null,
        language:metadata.language??null,sourceCountry:metadata.sourceCountry??null};
      const queuedRecord=queuedRecordSchema.safeParse(job.payload.record);
      const queuedNews=queuedRecord.success?queuedRecord.data.data?.news:undefined;
      const guid=queuedNews&&typeof queuedNews==='object'&&!Array.isArray(queuedNews)?(queuedNews as Record<string,unknown>).guid:undefined;
      // Rebuild the adapter's index attribution from this acquisition, never a fresh search.
      return {record:{...record,data:{...record.data,news:{
        provider:metadata.provider,indexUrl:metadata.indexUrl,indexLocator:metadata.indexLocator,query:metadata.query,
        guid:typeof guid==='string'?guid:metadata.googleNewsUrl??metadata.publisherArticleUrl??record.url,
        title:metadata.indexTitle,description:metadata.indexDescription,publisher:metadata.publisher,publisherUrl:retainedMetadata.publisherUrl,
        link:metadata.googleNewsUrl??metadata.publisherArticleUrl??record.url,authors:retainedMetadata.indexAuthors,
        publishedRaw:retainedMetadata.indexPublishedRaw,dateKind:metadata.dateKind,copyright:retainedMetadata.copyright,
        storyId:retainedMetadata.storyId,language:retainedMetadata.language,sourceCountry:retainedMetadata.sourceCountry,
      }}},payload:{transport:retainedPublisherHtml(metadata)?'publisher':'index',publisherAccess:metadata.publisherAccess,
        resolutionMethod:metadata.resolutionMethod,retainedCapture:{sourceVersionId,metadata:retainedMetadata}}};
    };
    const retainedRecord:SourceRecord={externalId:String(material.metadata.sourceExternalId??material.id),url:document.url,
      ...(previous.metadata?.materialContinuation===true?{data:previous.metadata}:newsSource?{data:acquisitionMetadata}:{})};
    const adapter=collectionRecordAdapter(source.id,sourceAdapter,retainedRecord);
    // A shared immutable extraction may belong to another request's target.
    // Reparsed HTML continues this job's acquisition witnesses, not that target's snapshot.
    const requestHtml=research&&document.contentType.split(';')[0]!.trim().toLowerCase()==='text/html'
      &&(['public-web-search','project-documents'].includes(source.adapterId)||previous.metadata?.materialContinuation===true||retainedPublisherHtml(acquisitionMetadata));
    const snapshotKey=requestHtml||job.payload.materialRelevanceChecked===true
      ? job.payload.materialInputStorageKey??previous.metadata?.materialInputStorageKey
      : previous.metadata?.materialInputStorageKey??job.payload.materialInputStorageKey;
    let normalized:NormalizedSourceRecord=typeof snapshotKey==='string'
      ? JSON.parse(Buffer.from(await storage.get(snapshotKey)).toString('utf8')) as NormalizedSourceRecord
      : await adapter.normalize({access:{status:'available',message:'Повторное извлечение сохранённого оригинала',checkedAt:newsSource?document.fetchedAt:new Date().toISOString()},
        ...retainedNewsInput(retainedRecord,acquisitionMetadata),document},context);
    if(normalized.rawHash!==previous.rawHash||normalized.sourceId!==source.id)throw new Error('MATERIAL_RETRY_INPUT_MISMATCH');
    if(newsSource&&typeof snapshotKey!=='string'&&acquiredVersion){
      // A missing normalized snapshot must not turn a parser retry into a new acquisition.
      if(normalized.externalId!==acquiredVersion.externalId||normalized.url!==acquiredVersion.url)throw new Error('MATERIAL_RETRY_INPUT_MISMATCH');
      normalized.normalizedHash=acquiredVersion.normalizedHash;
      normalized.significantHash=acquiredVersion.significantHash;
    }
    // Keep the same scope as acquisition: a separately captured corporate
    // self-name is not a candidate project page merely because its job has a parent request.
    if(normalized.metadata.publisherIdentificationOnly===true)target=undefined;
    const reparsedHtml=typeof snapshotKey==='string'&&document.contentType.split(';')[0]!.trim().toLowerCase()==='text/html'
      &&(['public-web-search','project-documents'].includes(source.adapterId)||normalized.metadata.materialContinuation===true||retainedPublisherHtml(normalized.metadata));
    if(reparsedHtml){
      // Retry the parser against the immutable original, not its obsolete normalized text.
      // Keep acquisition witnesses, but never copy stale extracted facts into the new input.
      // Developer-link witnesses include a separately acquired corporate self-name;
      // the adapter must revalidate the anchor URL, locator and text against this DOM.
      const snapshot=normalized;
      const data=Object.fromEntries(Object.entries(snapshot.metadata).filter(([key])=>[
        'target','discoveredOn','linkLocator','linkText','linkRelation','discoveryChain','searchAttempts',
        'publisherIdentificationOnly','projectTraversal','developerLinks','instagramProfileCandidate',
        'projectWebsiteOrigin','websiteLinkOrigin','knownTargetWebsite','materialContinuation','parentCaptureHash','parentRawHash','provenance',
      ].includes(key)));
      data.webSearch={references:Array.isArray(snapshot.metadata.searchReferences)?snapshot.metadata.searchReferences:[]};
      const retainedTarget=sourceTargetSchema.safeParse(data.target);
      const storedTarget=retainedTarget.success?retainedTarget.data:undefined;
      const projectScope=retainedProjectScope(storedTarget,target);
      const replayTarget=storedTarget?{...storedTarget,...(projectScope?{projectScope}:{})}:target;
      const effectiveTarget=research&&target&&storedTarget&&target.projectId===storedTarget.projectId
        ?{...target,...(projectScope?{projectScope}:{})}:target;
      if(effectiveTarget){target=effectiveTarget;if(research)research.target=effectiveTarget;}
      const replayRecord=targetRecord({externalId:snapshot.externalId,url:snapshot.url,kind:snapshot.kind,data},
        research?effectiveTarget:replayTarget);
      normalized=await adapter.normalize({
        access:{status:'available',message:'Повторная нормализация сохранённого HTML',checkedAt:newsSource?document.fetchedAt:new Date().toISOString()},
        ...retainedNewsInput(replayRecord,snapshot.metadata),
        document,
      },{...context,extractMaterial:undefined});
      if(normalized.rawHash!==snapshot.rawHash||normalized.sourceId!==snapshot.sourceId
        ||normalized.externalId!==snapshot.externalId||normalized.url!==snapshot.url)throw new Error('MATERIAL_RETRY_INPUT_MISMATCH');
      // Reparse the retained acquisition without creating a new source-version identity.
      normalized.normalizedHash=snapshot.normalizedHash;
      normalized.significantHash=snapshot.significantHash;
      if(snapshot.metadata.pageReview)normalized.metadata.pageReview=snapshot.metadata.pageReview;
      if(snapshot.metadata.materialRelevance)normalized.metadata.materialRelevance=snapshot.metadata.materialRelevance;
      if(snapshot.metadata.materialContinuation===true)normalized.metadata.materialContinuation=true;
      if(newsSource){
        // The replay is not another index observation or publisher request.
        for(const key of ['retainedPublisherCapture','latestIndexObservation']){
          if(key in snapshot.metadata)normalized.metadata[key]=snapshot.metadata[key];
          else delete normalized.metadata[key];
        }
        // News normalization consumes the target for matching but does not retain record witnesses.
        Object.assign(normalized.metadata,Object.fromEntries(Object.entries(replayRecord.data??{}).filter(([key])=>key!=='webSearch')));
      }
    }
    const obsoleteKhcSnapshot=typeof snapshotKey==='string'&&source.adapterId==='khc-guarantee-register'&&isPdfDocument(document)
      &&['khc-table-1','khc-table-2','khc-table-3'].includes(normalized.parserVersion.split('+')[0]!);
    if(obsoleteKhcSnapshot){
      // Older KHC snapshots replaced the retained PDF with target-filtered row text.
      // Rebuild only that obsolete input, keeping this acquisition's scope, not a refreshed request target.
      const snapshot=normalized;
      const queuedRecord=queuedRecordSchema.safeParse(job.payload.record);
      const retainedTarget=sourceTargetSchema.safeParse(snapshot.metadata.target
        ??(queuedRecord.success?queuedRecord.data.data?.target:job.payload.target));
      const storedTarget=retainedTarget.success?retainedTarget.data:undefined;
      const projectScope=retainedProjectScope(storedTarget,target);
      const retainedScopeTarget=storedTarget?{...storedTarget,...(projectScope?{projectScope}:{})}:undefined;
      const effectiveTarget=research&&target&&storedTarget&&target.projectId===storedTarget.projectId
        ?{...target,...(projectScope?{projectScope}:{})}:target;
      if(research&&effectiveTarget){target=effectiveTarget;research.target=effectiveTarget;}
      target=snapshot.metadata.publisherIdentificationOnly===true?undefined:research?effectiveTarget:retainedScopeTarget;
      const witnesses=Object.fromEntries(Object.entries(snapshot.metadata).filter(([key])=>[
        'target','discoveredOn','locator','discoveredAt','publicDocument','aiUsePermitted',
        'researchRequestId','pageReview','materialContinuation','publisherIdentificationOnly',
      ].includes(key)));
      normalized=await adapter.normalize({
        access:{status:'available',message:'Повторная нормализация сохранённого реестра КЖК',checkedAt:new Date().toISOString()},
        record:{externalId:snapshot.externalId,url:snapshot.url,title:snapshot.title,kind:snapshot.kind,
          data:{...(queuedRecord.success?queuedRecord.data.data:{}),...witnesses,target}},
        document,
      },{...context,extractMaterial:undefined});
      if(normalized.rawHash!==snapshot.rawHash||normalized.sourceId!==snapshot.sourceId
        ||normalized.externalId!==snapshot.externalId||normalized.url!==snapshot.url)throw new Error('MATERIAL_RETRY_INPUT_MISMATCH');
      // Parser upgrades rebuild extraction, not the acquired source version's identity.
      normalized.normalizedHash=snapshot.normalizedHash;
      normalized.significantHash=snapshot.significantHash;
      normalized.metadata={...normalized.metadata,...witnesses,...(target?{target}:{})};
    }
    if(typeof snapshotKey==='string'&&!reparsedHtml
      &&['text/html','application/xhtml+xml'].includes(document.contentType.split(';')[0]!.trim().toLowerCase())
      &&normalized.metadata.articleTextAvailable!==false
      &&!['news_index','index_only'].includes(String(normalized.metadata.textOrigin))){
      // Refresh publisher date evidence, not news-index provenance or acquired identity.
      const sourceDates=extractHtmlSourceDates(decodeText(document.body),document.url)
        .filter(date=>date.kind==='published_at'||date.kind==='source_modified_at');
      if(sourceDates.length){
        const refreshedKinds=new Set(sourceDates.map(date=>date.kind));
        normalized.dates=[...sourceDates,...normalized.dates.filter(date=>!refreshedKinds.has(date.kind))];
      }
    }
    const scannedImage=['image/png','image/jpeg','image/tiff'].includes(document.contentType.split(';')[0]!.trim().toLowerCase());
    const pendingDocument=scannedImage||isPdfDocument(document)&&['needs_ocr','partial'].includes(normalized.extractionStatus)
      &&(normalized.parserVersion===EXTRACTION_VERSION||!normalized.text.trim());
    const semanticOnly=job.payload.purpose==='material_semantics'&&!pendingDocument&&normalized.extractionStatus!=='needs_ocr'
      &&!(Array.isArray(normalized.metadata.needsOcrPages)&&normalized.metadata.needsOcrPages.length);
    const processed=semanticOnly?undefined:await preprocessDocument({bytes,mediaType:document.contentType,filename:document.filename,materialId,sourceVersionId,signal,
      ...(isPdfDocument(document)?{documentMaxBytes:MAX_DOCUMENT_BYTES}:{}),
      ocrMaxPages:2,previousExtraction:{pages:normalized.pages,warnings:normalized.warnings,
        needsOcrPages:Array.isArray(normalized.metadata.needsOcrPages)?normalized.metadata.needsOcrPages.filter((page):page is number=>typeof page==='number'):[],
        ocrAttemptedPages:Array.isArray(normalized.metadata.ocrAttemptedPages)?normalized.metadata.ocrAttemptedPages.filter((page):page is number=>typeof page==='number'):[],
        ocrFailures:normalized.metadata.ocrFailures}});
    if(processed){
      applyPreprocessedDocument(normalized,processed.extraction,processed.configurationIssue);
      normalized.metadata.ocrAttemptedPages=processed.ocrAttemptedPages;
      normalized.metadata.ocrFailures=processed.ocrFailures;
    }
    const extraction:DocumentExtraction=processed?.extraction??{text:normalized.text,pages:normalized.pages,status:normalized.extractionStatus,
      parserVersion:normalized.parserVersion,needsOcrPages:[],language:'unknown',warnings:normalized.warnings};
    const assertActive=async()=>{
      signal?.throwIfAborted();
      const current=await readJob(job.id);
      if(current?.cancelRequested||current?.status==='cancelled')throw new Error('Задание остановлено оператором');
      if(typeof job.payload.researchRequestId==='string'){
        const root=await readJob(job.payload.researchRequestId);
        if(!root||root.cancelRequested||root.status==='cancelled')throw new Error('Исследование остановлено оператором');
      }
    };
    if(job.payload.residentSubmission!==true&&reparsedHtml&&normalized.imageCandidates?.length){
      // Fresh deterministic inventory belongs to the already retained exact source.
      // Ordinary image ownership/policy checks and durable keys still apply; do
      // not make these photos wait for the potentially long semantic reading.
      await assertActive();
      await enqueueImageCandidates({normalized,saved:{
        materialId,sourceVersionId,
        projectId:normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'?normalized.identity.subject.id:null,
        changed:false,extractionChanged:false,analysisJobId:null,
      },target,researchRequestId:research?.requestId});
      await dispatchPendingJobs();
    }
    const nativeIdentity=normalized.identity?.status==='matched'&&normalized.identity.method==='programmatic'
      &&normalized.identity.subject?.id===(target?.projectId??target?.companyId)
      &&(normalized.metadata.nativeIdentityVerified===true||normalized.metadata.researchNativeIdentityConfirmed===true);
    const relevanceCapture=job.payload.materialRelevanceChecked===true&&normalized.metadata.pageReview
      ?(await readArchivedMaterialReview(normalized.metadata.pageReview)).capture:undefined;
    const association=relevanceCapture?.origin.rawHash===normalized.rawHash
      &&relevanceCapture.captureHash===job.payload.materialRelevanceCaptureHash
      ?confirmedMaterialRelevance({normalized,target,captureHash:relevanceCapture.captureHash,capture:relevanceCapture}):undefined;
    const residentSubmission=job.payload.residentSubmission===true;
    if(residentSubmission)normalized.metadata.residentSubmission=true;
    if(!residentSubmission&&normalized.metadata.instagramProfileCandidate===true&&target&&source.adapterId==='public-web-search'){
      await assertActive();
      await enqueueInstagramProfileCandidate(source,context,target,job,{materialId,sourceVersionId,profileUrl:normalized.url});
    }
    const relevanceOnly=job.payload.purpose==='material_semantics'&&!!target&&(!nativeIdentity||residentSubmission)
      &&!(job.payload.materialRelevanceChecked===true&&association);
    const reviewed=await processCollectedMaterial({source,context,normalized,document,extraction:processed?.extraction,target,relevanceOnly,confirmedOnly:!!target,
      requireTargetRelevance:residentSubmission,
      persist:async (value,associationOnly)=>{
        await assertActive();
        const saved=await saveMaterialExtraction({materialId,sourceVersionId,extraction,normalized:value,target,research,associationOnly,
          residentSubmission,residentReport:job.payload.residentReport===true});
        if(research){
          const state=await readState({materialIds:[materialId]});
          const material=state.materials.find(item=>item.id===materialId);
          const selected=material?.versions.find(version=>version.id===material.currentVersionId);
          const attempted=value.metadata.pageReview as {fingerprint?:string}|undefined;
          const retained=selected?.metadata?.pageReview as {fingerprint?:string}|undefined;
          if(associationOnly||selected?.id===saved.materialVersionId&&selected.rawHash===value.rawHash
            &&attempted?.fingerprint===retained?.fingerprint)await recordResearchMaterial(research.requestId,research.sourceJobId,{
              materialId,sourceVersionId,projectId:value.identity?.status==='matched'&&value.identity.subject?.type==='project'?value.identity.subject.id:null,
              changed:false,extractionChanged:saved.materialVersionId!==previous.id,analysisJobId:saved.analysisJobId,
            });
        }
        return saved;
      }});
    if(reviewed.associationOnly){
      await assertActive();
      const match=reviewed.capture&&target?confirmedMaterialRelevance({normalized,target,captureHash:reviewed.capture.captureHash,capture:reviewed.capture}):undefined;
      const rejection=reviewed.capture&&target?rejectedMaterialRelevance({capture:reviewed.capture,normalized,target}):undefined;
      const matched=!!match;
      const unrelated=!!rejection;
      const issue=typeof normalized.metadata.materialRelevanceError==='string'?normalized.metadata.materialRelevanceError:undefined;
      const result={...reviewed.saved,association:match??rejection??normalized.identity,readingDeferred:matched};
      await mutateState(state=>{
        const current=state.jobs.find(candidate=>candidate.id===job.id)!;
        const root=research?state.jobs.find(candidate=>candidate.id===research.requestId):undefined;
        if(current.cancelRequested||current.status==='cancelled'||research&&(!root||root.cancelRequested||root.status==='cancelled'))throw new Error('Исследование остановлено оператором');
        current.payload.materialInputStorageKey=normalized.metadata.materialInputStorageKey;
        current.payload.materialRelevanceChecked=matched;
        current.payload.materialRelevanceCaptureHash=reviewed.capture?.captureHash;
        current.status=matched?'queued':unrelated?'completed':issue&&/ANALYSIS_PROVIDER_QUOTA/u.test(issue)?'needs_configuration':'needs_user_action';
        current.stage=matched?'material_semantics_pending':unrelated?'material_unrelated':'material_relevance_unconfirmed';
        current.progress=matched?25:100;
        current.finishedAt=matched?null:new Date().toISOString();
        current.nextRunAt=new Date().toISOString();
        current.error=matched||unrelated?null:issue??'Недостаточно данных для подтверждения принадлежности материала. Оригинал сохранён; подробный разбор не запускался.';
        current.result=result;
      },{scope:{jobIds:[job.id,...(research?[research.requestId]:[])]}});
      if(matched&&source.id==='meta-ads'&&target&&document){
        await enqueueMetaAdvertiserAlbum({normalized,document,materialId,sourceVersionId,parent:job,target});
      }
      return result;
    }
    if(typeof normalized.metadata.materialRelevanceError==='string'&&
      (residentSubmission?!(reviewed.capture&&target&&confirmedMaterialRelevance({normalized,target,captureHash:reviewed.capture.captureHash,capture:reviewed.capture}))
        :normalized.identity?.status!=='matched')){
      const issue=normalized.metadata.materialRelevanceError;
      await setJobState(job.id,{status:/ANALYSIS_PROVIDER_QUOTA/u.test(issue)?'needs_configuration':'needs_user_action',
        stage:'material_relevance_unconfirmed',progress:100,error:issue,result:reviewed.saved});
      return reviewed.saved;
    }
    if(!residentSubmission){
      // Reconcile semantic additions through the same idempotent policy-aware enqueue.
      await assertActive();
      if(target&&source.adapterId==='public-web-search'
        &&normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'
        &&normalized.identity.subject.id===target.projectId&&reviewed.capture){
        await enqueueConfirmedInstagramProfile(source,target,job,{materialId,sourceVersionId,profileUrl:normalized.url});
      }
      await enqueueLinkedInstagramProfiles(source,await withTargetWebPresence(context,source,target),target,job);
      await enqueueImageCandidates({normalized,saved:{
        materialId,sourceVersionId,
        projectId:normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'?normalized.identity.subject.id:null,
        changed:false,extractionChanged:reviewed.saved.materialVersionId!==previous.id,analysisJobId:reviewed.saved.analysisJobId,
      },target,researchRequestId:research?.requestId});
      await dispatchPendingJobs();
      if(reviewed.attachments.length&&normalized.metadata.materialContinuation!==true)await mutateState(state=>{
        assertCollectionScheduleActive(state,job);
        for(const attachment of reviewed.attachments)createJobInState(state,{kind:'fetch',
          key:`material-document-${materialId}-${attachment.data?.parentCaptureHash}-${attachment.externalId}`,
          sourceId:source.id,regionId:job.regionId,subject:target?targetSubject(target):undefined,
          payload:{record:attachment,...(target?{target}:{}),...(research?{researchRequestId:research.requestId,researchSourceJobId:research.sourceJobId}:{} )}});
      },{scope:{sourceIds:[source.id],jobIds:[job.id,...(research?[research.requestId]:[])]}});
    }
    const pointer=normalized.metadata.pageReview as {retryable?:boolean};
    const relevanceRejected=!!reviewed.capture&&!!rejectedMaterialRelevance({capture:reviewed.capture,normalized,target});
    const pendingOcr=!!processed?.ocrPendingPages.length;
    const ocrFailureIssue=processed?.ocrFailureIssue;
    const hasVisualReading=!!reviewed.review?.visual;
    const unreadable=!hasVisualReading&&!normalized.text.trim()&&extraction.needsOcrPages.length>0&&!pendingOcr;
    // Inventory omissions are honest partial readings, not transport failures. Repeating
    // the entire model call every minute does not constitute targeted continuation.
    const review=reviewed.review;
    // Successful scoped batches are durable progress. Let them continue past the
    // job's ordinary attempt cap, but stop once a pass adds no newly covered block.
    const currentCoveredBlockIndices=new Set(review?.coverage.blocks.filter(block=>block.status!=='unprocessed').map(block=>block.index)??[]);
    const previousCoveredBlockIndices=new Set(retainedReview?.review.coverage.blocks.filter(block=>block.status!=='unprocessed').map(block=>block.index)??[]);
    const sameReadingBasis=!!review&&!!retainedReview&&review.captureHash===retainedReview.review.captureHash
      &&review.contractVersion===retainedReview.review.contractVersion
      &&review.modelRequested===retainedReview.review.modelRequested
      &&review.instructionFingerprint===retainedReview.review.instructionFingerprint;
    const progressAdvanced=!!review&&(!retainedReview
      ?currentCoveredBlockIndices.size>0
      :sameReadingBasis&&[...currentCoveredBlockIndices].some(index=>!previousCoveredBlockIndices.has(index)));
    // Unknown optional fields/resources are not unread captured text.
    const retryReading=!review||review.status==='unavailable'||review.coverage.blocks.some(block=>block.status==='unprocessed');
    // The running transition increments attempts after this job snapshot was read.
    const retrySemantics=!relevanceRejected&&pointer.retryable===true&&!hasVisualReading&&retryReading
      &&(progressAdvanced||job.attempts+1<job.maxAttempts);
    const pending=!relevanceRejected&&(pendingOcr||retrySemantics);
    const incomplete=!relevanceRejected&&(pointer.retryable===true||review?.status==='partial'||extraction.needsOcrPages.length>0);
    const exhausted=!relevanceRejected&&retryReading&&pointer.retryable===true&&!hasVisualReading&&!pending;
    await setJobState(job.id,{status:processed?.configurationIssue?'needs_configuration':unreadable?'needs_user_action':exhausted?'failed':pending?'queued':'completed',
      stage:pending?'material_semantics_pending':incomplete||unreadable?'material_semantics_partial':'material_semantics_complete',progress:pending?50:100,
      error:processed?.configurationIssue??ocrFailureIssue??(unreadable?'OCR выполнен, но читаемый текст не получен; оригинал сохранён.':incomplete&&!pending
        ?review?.reason??'Сохранён частичный разбор; непроверенные части остаются неразобранными.'
        :pending?review?.reason??'Смысловой разбор остаётся неполным':null),
      ...(pending?{nextRunAt:new Date(Date.now()+60_000).toISOString()}:{}),result:{...reviewed.saved,attemptedReview:normalized.metadata.pageReview}});
    return reviewed.saved;
  }
  if(job.kind==='fetch'||job.kind==='extract'){
    const record:SourceRecord=queuedRecordSchema.parse(job.payload.record);
    if(!target&&record.data?.target!==undefined&&record.data?.regionalDiscovery!==true)target=sourceTargetSchema.parse(record.data.target);
    if(job.payload.discoveryDocument!==undefined){
      const {storageKey,...metadata}=storedDiscoveryDocumentSchema.parse(job.payload.discoveryDocument);
      record.document={...metadata,body:await storage.get(storageKey)};
    }
    if(input.externalIds)record.data={...record.data,externalIds:input.externalIds};
    const fetched=await fetchAndIngest(source,adapter,context,record,{regionId:job.regionId,target,externalIds:input.externalIds,
      materialId:typeof job.payload.materialId==='string'?job.payload.materialId:job.subject?.type==='material'?job.subject.id:undefined,
      recordId:typeof job.payload.recordId==='string'?job.payload.recordId:undefined,immediateAnalysis:job.payload.critical===true,jobId,
      residentSubmission,residentReport,residentSubmissionId,residentSubmissionItemId,
      research,researchSaved:research?saved=>recordResearchMaterial(research.requestId,research.sourceJobId,saved):undefined});
    if(!fetched.saved){
      if(fetched.access.status==='available'){
        await setJobState(job.id,{status:'completed',progress:100,error:null,result:{access:fetched.access}});return {access:fetched.access};
      }
      if(fetched.access.status==='rate_limited'){await setJobState(job.id,{status:'queued',error:fetched.access.message,nextRunAt:new Date(Date.now()+(fetched.access.retryAfterSeconds||60)*1000).toISOString()});throw new Error(`rate_limited: ${fetched.access.message}`);}
      await setJobState(job.id,{status:accessJobState(fetched.access),error:fetched.access.message,result:{access:fetched.access}});return {access:fetched.access};
    }
    await setJobState(job.id,{status:'completed',progress:100,result:fetched.saved});
    return fetched.saved;
  }
  throw new Error(`Неподдерживаемое задание сборщика: ${job.kind}`);
}

/** Enqueue real subject collection through the same durable queue and slot keys as the worker schedule. */
export async function enqueueCollection(request:AutomaticCollectionRequest,now=new Date()):Promise<{jobs:{id:string;sourceId:string;subject:Subject;status:DurableJob['status']}[]}>{
  const input=automaticCollectionSchema.parse(request);
  const subject:Subject=input.projectId?{type:'project',id:input.projectId}:{type:'company',id:input.companyId!};
  const state=await readState({collectionSubject:subject});
  const selected=requestedTarget(input,state);if(!selected)throw new Error('Предмет сбора не найден');
  const city=activeCities(state.regions).find(region=>region.id===selected.regionId);if(!city)throw new Error('Мониторинг города проекта выключен');
  const sourceIds=input.sourceIds?[...new Set(input.sourceIds)]:state.sources.filter(source=>source.enabled&&source.discoveryEnabled&&(['project','company'].includes(collectionScope(source)))&&(subject.type==='project'||collectionScope(source)==='company')).map(source=>source.id);
  const planned:{source:Source;subject:Subject;target:SourceTarget;key:string;limit:number}[]=[];
  for(const sourceId of sourceIds){
    const source=state.sources.find(candidate=>candidate.id===sourceId);if(!source)throw new Error(`Источник ${sourceId} не найден`);
    if(!source.enabled||!source.discoveryEnabled)throw new Error(`Автоматическое обнаружение источника ${sourceId} выключено`);
    if(!source.coverage.some(coverage=>coverage.regionId===city.id&&coverage.supported))throw new Error(`Источник ${sourceId} не поддерживает активный город ${city.name}`);
    const scope=collectionScope(source);
    if(scope==='project'&&subject.type!=='project')throw new Error(`Источнику ${sourceId} нужен конкретный проект`);
    const targets=scope==='company'&&subject.type==='project'?(selected.target.companies??[]).flatMap(mapping=>{
      const company=state.companies.find(candidate=>candidate.id===mapping.id);return company?[companyTarget(company,city)]:[];
    }):[selected.target];
    for(const target of targets){
      const targetSubjectValue=targetSubject(target);
      if(source.config.targetIds!==undefined&&(!Array.isArray(source.config.targetIds)||!source.config.targetIds.every(value=>typeof value==='string')))throw new Error(`Некорректный targetIds источника ${sourceId}`);
      if(Array.isArray(source.config.targetIds)&&!source.config.targetIds.includes(targetSubjectValue.id))continue;
      planned.push({source,subject:targetSubjectValue,target,key:targetJobKey(source,targetSubjectValue,now),limit:Math.max(1,Math.min(input.limit??source.schedule.maxRequestsPerRun,source.schedule.maxRequestsPerRun))});
    }
  }
  if(!planned.length)throw new Error('Для предмета нет включенных подходящих источников и реальных связанных компаний');
  return mutateState(current=>({jobs:planned.map(plan=>{
    const cursors=plan.source.config.discoveryCursors;
    const cursor=cursors&&typeof cursors==='object'&&!Array.isArray(cursors)?Reflect.get(cursors,`${plan.subject.type}:${plan.subject.id}`):undefined;
    const job=createJobInState(current,{kind:'discovery',key:plan.key,subject:plan.subject,sourceId:plan.source.id,regionId:city.id,payload:{target:plan.target,limit:plan.limit,remaining:plan.limit,...(typeof cursor==='string'?{cursor}:{})}});
    return {id:job.id,sourceId:plan.source.id,subject:plan.subject,status:job.status};
  })}),{scope:{sourceIds,jobIds:planned.map(plan=>`job-${createHash('sha256').update(plan.key).digest('hex').slice(0,40)}`)}});
}

export async function scheduleDueJobs(now=new Date()):Promise<number>{
  // Demo is analyst-driven: continue explicit durable requests, never proactively discover or refresh.
  if(getConfig().demoMode)return 0;
  const calendarJobs=await refreshDueOverdueProjects(now);
  const photoReviewJobs=await enqueueSavedNativeGalleryPolicyReviews();
  return mutateState(state=>{
    const count=state.jobs.length;
    const origins=new Set<string>();
    for(const source of state.sources.filter(s=>s.enabled)){
      const scope=collectionScope(source);
      if(source.discoveryEnabled){
        const origin=String(source.config.sharedOrigin??source.id);
        if(origins.has(origin))continue;
        origins.add(origin);
      }
      const slot=collectionSlot(source,now);
      const subjectBatches=source.discoveryEnabled&&(scope==='project'||scope==='company');
      if(!subjectBatches&&source.config.lastScheduledSlot===slot)continue;
      source.config.lastScheduledSlot=slot;
      if(source.discoveryEnabled){
        if(source.adapterId==='krisha-projects'&&source.config.automatedCollection===true&&source.config.regionalDiscovery===true&&source.config.regionalLastScheduledSlot!==slot){
          const configured=source.config.regionalDiscoveryLimit;
          const limit=Math.min(5,source.schedule.maxRequestsPerRun,typeof configured==='number'&&Number.isSafeInteger(configured)&&configured>0?configured:2);
          for(const city of activeCities(state.regions).filter(city=>source.coverage.some(coverage=>coverage.regionId===city.id&&coverage.supported))){
            const cursors=source.config.regionalDiscoveryCursors;
            const cursor=cursors&&typeof cursors==='object'&&!Array.isArray(cursors)?Reflect.get(cursors,city.id):undefined;
            createJobInState(state,{kind:'discovery',key:`scheduled-regional-${source.id}-${city.id}-${slot}`,sourceId:source.id,regionId:city.id,
              payload:{regionalDiscovery:true,limit,...(typeof cursor==='string'?{cursor}:{})},nextRunAt:scheduledAt(source,city.id,now)});
          }
          source.config.regionalLastScheduledSlot=slot;
        }
        if(scope==='project'||scope==='company'){
          const targets=scheduledTargets(source,state,now);
          let nextRun=now.getTime();
          for(const job of state.jobs)if(job.sourceId===source.id&&!job.cancelRequested&&['queued','running'].includes(job.status)){
            nextRun=Math.max(nextRun,Date.parse(job.nextRunAt)+source.schedule.minDelayMs);
          }
          for(const selected of targets){
            const cursors=source.config.discoveryCursors;
            const cursor=cursors&&typeof cursors==='object'&&!Array.isArray(cursors)?Reflect.get(cursors,`${selected.subject.type}:${selected.subject.id}`):undefined;
            createJobInState(state,{kind:'discovery',key:targetJobKey(source,selected.subject,now),subject:selected.subject,sourceId:source.id,regionId:selected.regionId,payload:{target:selected.target,limit:source.schedule.maxRequestsPerRun,remaining:source.schedule.maxRequestsPerRun,...(typeof cursor==='string'?{cursor}:{})},nextRunAt:new Date(nextRun).toISOString()});
            nextRun+=source.schedule.minDelayMs;
          }
          if(targets.length)source.config.targetCursor=targets[targets.length-1]!.subject.id;
        }else if(scope==='global')createJobInState(state,{kind:'discovery',key:`scheduled-global-${source.id}-${slot}`,sourceId:source.id,payload:{limit:source.schedule.maxRequestsPerRun}});
        else for(const region of activeCities(state.regions)){
          const coverage=source.coverage.find(c=>c.regionId===region.id);if(!coverage?.supported)continue;
          createJobInState(state,{kind:'discovery',key:`scheduled-${source.id}-${region.id}-${slot}`,sourceId:source.id,regionId:region.id,payload:{limit:source.schedule.maxRequestsPerRun},nextRunAt:scheduledAt(source,region.id,now)});
        }
      }
      if(!source.discoveryEnabled)for(const record of state.records.filter(r=>r.sourceId===source.id)){
        const regionId=typeof record.metadata.regionId==='string'?record.metadata.regionId:undefined;
        const region=state.regions.find(r=>r.id===regionId);
        if(region&&(!region.discoveryEnabled||!region.schedulesEnabled))continue;
        createJobInState(state,{kind:'fetch',key:`scheduled-record-${record.id}-${slot}`,sourceId:source.id,regionId,payload:{record:{externalId:record.externalId,url:record.url},recordId:record.id,projectId:record.projectId,materialId:record.materialId},nextRunAt:scheduledAt(source,record.id,now)});
      }
    }
    return calendarJobs+photoReviewJobs+state.jobs.length-count;
  },{scope:{schedulerAt:now.toISOString()}});
}

/** One admission may complete quick association and one detailed pass, never an unbounded retry loop. */
export function createCollectionProcessor(shutdownSignal:AbortSignal):Processor<{jobId:string}>{
  return async (queued,token)=>{
    const id=String(queued.data.jobId);
    const controller=new AbortController();
    const signal=AbortSignal.any([shutdownSignal,controller.signal]);
    let poll:NodeJS.Timeout|undefined;
    let checking:Promise<void>|undefined;
    try{
      signal.throwIfAborted();
      const stored=await readJob(id);
      if(stored&&new Date(stored.nextRunAt).getTime()>Date.now()){await queued.moveToDelayed(new Date(stored.nextRunAt).getTime(),token);throw new DelayedError();}
      poll=setInterval(()=>{
        if(checking)return;
        checking=readJob(id).then(job=>{if(job?.cancelRequested)controller.abort(new Error('Задание остановлено оператором'));})
          .catch(error=>controller.abort(error)).finally(()=>{checking=undefined;});
      },3000);
      poll.unref();
      let result=await runCollectionJob(id,signal);
      let current=await readJob(id);
      // Keep the acquired slot for the first confirmed detail pass. Requeueing here
      // puts the same ID behind all priority-1 candidates (and new arrivals).
      // Persisted association and ordinary runCollectionJob guards still precede detail.
      if(stored?.kind==='extract'&&stored.payload.purpose==='material_semantics'
        &&stored.payload.materialRelevanceChecked!==true
        &&current?.status==='queued'&&!current.cancelRequested
        &&current.payload.materialRelevanceChecked===true&&current.stage==='material_semantics_pending'){
        signal.throwIfAborted();
        result=await runCollectionJob(id,signal);
        current=await readJob(id);
      }
      if(current?.cancelRequested||current?.status==='cancelled'){await setJobState(id,{status:'cancelled'});return {cancelled:true};}
      if(current?.status==='queued'){
        await queued.moveToDelayed(Math.max(Date.parse(current.nextRunAt),Date.now()+1),token);
        throw new DelayedError();
      }
      return result;
    }catch(error){
      if(error instanceof DelayedError)throw error;
      const current=await readJob(id);
      if(current?.status==='completed')return current.result;
      if(current?.cancelRequested||current?.status==='cancelled'){await setJobState(id,{status:'cancelled'});return {cancelled:true};}
      const interrupted=signal.aborted||isDatabaseConnectionError(error);
      await setJobState(id,{status:interrupted||queued.attemptsMade+1<(queued.opts.attempts||1)?'queued':'failed',error:error instanceof Error?error.message:String(error),
        ...(interrupted?{nextRunAt:new Date(Date.now()+5000).toISOString()}:{})});
      throw error;
    }finally{clearInterval(poll);await checking;}
  };
}

export async function startCollector():Promise<void>{
  const config=getConfig();
  const shutdown=new AbortController();
  const connection=new Redis(requireRedisUrl(),{maxRetriesPerRequest:null});
  const processJob=createCollectionProcessor(shutdown.signal);
  const worker=new Worker(COLLECTOR_QUEUE,processJob,{connection,autorun:false,concurrency:config.collectorConcurrency,limiter:{max:1,duration:250},lockDuration:120_000});
  // Twenty reading admissions are independent of network crawl slots; each runs at most quick + one detail.
  const readingWorker=new Worker(MATERIAL_READINGS_QUEUE,processJob,{connection,autorun:false,concurrency:20,lockDuration:120_000});
  for(const consumer of [worker,readingWorker]){
    consumer.on('error',error=>console.error('Ошибка сборщика:',error.message));
    consumer.on('failed',(job,error)=>console.error(`Ошибка задания ${job?.id||''}: ${error.message}`));
  }
  const imageWorker=startImageWorker();
  let started=false;
  let tick:NodeJS.Timeout|undefined;
  let ticking:Promise<void>|undefined;
  let stopping:Promise<void>|undefined;
  const refresh=async()=>{
    shutdown.signal.throwIfAborted();
    await reconcileResearchRequests();
    shutdown.signal.throwIfAborted();
    if(process.env.COLLECTOR_SCHEDULER_ENABLED!=='false')await scheduleDueJobs();
    shutdown.signal.throwIfAborted();
    await dispatchPendingJobs();
  };
  const reportStopFailure=(error:unknown)=>{
    process.exitCode=1;
    console.error('Не удалось остановить сборщик:',error instanceof Error?error.message:error);
  };
  const onSignal=()=>{void stop().catch(reportStopFailure);};
  const stop=():Promise<void>=>{
    if(stopping)return stopping;
    clearInterval(tick);
    shutdown.abort(new Error('Collector stopping'));
    stopping=(async()=>{
      const closingWorker=worker.close(!started);
      const closingImages=imageWorker.close(!started);
      const closingReadings=readingWorker.close(!started);
      if(!started||connection.status!=='ready')connection.disconnect();
      const results=await Promise.allSettled([closingWorker,closingReadings,closingImages,closeQueues(),...(ticking?[ticking]:[])]);
      connection.disconnect();
      await closeDatabase();
      process.off('SIGTERM',onSignal);process.off('SIGINT',onSignal);
      const failures=results.filter(result=>result.status==='rejected').map(result=>result.reason);
      if(failures.length)throw new AggregateError(failures,'Не удалось остановить сборщик');
    })();
    return stopping;
  };
  connection.on('close',()=>{if(shutdown.signal.aborted)connection.disconnect();});
  process.once('SIGTERM',onSignal);process.once('SIGINT',onSignal);
  try{
    await Promise.all([worker.waitUntilReady(),readingWorker.waitUntilReady(),imageWorker.waitUntilReady()]);
    if(shutdown.signal.aborted){await stop();return;}
    await refresh();
    if(shutdown.signal.aborted){await stop();return;}
    started=true;
    for(const consumer of [worker,readingWorker,imageWorker])void consumer.run().catch(error=>{
      process.exitCode=1;
      console.error('Обработка очереди остановилась:',error instanceof Error?error.message:error);
      void stop().catch(reportStopFailure);
    });
    tick=setInterval(()=>{
      if(shutdown.signal.aborted||ticking)return;
      ticking=refresh().catch(error=>console.error('Ошибка расписания:',error instanceof Error?error.message:error)).finally(()=>{ticking=undefined;});
    },5000);
    tick.unref();
    console.info('Сборщик запущен. Очередь и курсоры сохраняются в PostgreSQL и Redis.');
  }catch(error){
    const interrupted=shutdown.signal.aborted;
    try{await stop();}catch(cleanupError){reportStopFailure(cleanupError);}
    if(!interrupted)throw error;
  }
}
