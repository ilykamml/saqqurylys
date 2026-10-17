import { createHash } from 'node:crypto';
import { DelayedError, Worker } from 'bullmq';
import Redis from 'ioredis';
import { getConfig, requireRedisUrl } from '../../../packages/config/src/index.js';
import { getAdapter } from '../../../packages/connectors/src/index.js';
import type { ConnectorContext, DiscoveryInput, DocumentExtraction, FetchResult, FetchedDocument, NormalizedSourceRecord, SourceAccess, SourceAdapter, SourceIdentityMatch, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { decodeText, EXTRACTION_VERSION } from '../../../packages/connectors/src/extraction.js';
import { isPdfDocument, MAX_DOCUMENT_BYTES } from '../../../packages/connectors/src/documents.js';
import { publicAttributedQuotation } from '../../../packages/connectors/src/quotations.js';
import type { DurableJob, Source, Subject } from '../../../packages/domain/src/index.js';
import { preprocessDocument } from '../../analysis/src/preprocess.js';
import { NativeAdImageOcrEngine, type OcrResult } from '../../analysis/src/ocr.js';
import { resolveSourceIdentity } from '../../analysis/src/identity.js';
import { ingestSourceRecord, RedirectedProjectError, recordSourceAccess, saveMaterialExtraction, type IngestSourceResult } from '../../../packages/db/src/ingest.js';
import { readState, mutateState } from '../../../packages/db/src/state.js';
import { COLLECTOR_QUEUE, closeQueues, createJobInState, dispatchPendingJobs, setJobState } from '../../../packages/db/src/queue.js';
import { closeDatabase, isDatabaseConnectionError } from '../../../packages/db/src/client.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { refreshDueOverdueProjects } from '../../../packages/db/src/overdue-facts.js';
import { storage } from '../../../packages/db/src/storage.js';
import { readCachedNativeAdImageOcr, readNativeAdImageOcrContexts } from '../../../packages/db/src/image-repository.js';
import { enqueueSavedNativeGalleryPolicyReviews } from '../../../packages/db/src/image-review-scheduling.js';

import { activeCities, automaticCollectionSchema, collectionRequestSchema, collectionScope, collectionSlot, companyTarget, discoveryDefaults, projectTarget, queuedRecordSchema, requestedTarget, scheduledAt, scheduledTargets, sourceTargetSchema, storedDiscoveryDocumentSchema, targetJobKey, targetRecord, targetSubject } from './targets.js';
import type { AutomaticCollectionRequest, CollectionRequest, StoredDiscoveryDocument } from './targets.js';
import { createConnectorContext, withTargetWebPresence } from './context.js';
import { collectImageJob, enqueueImageCandidates, isImageCollectionJob, startImageWorker } from './images.js';
import { prepareResearchNormalized, reconcileResearchRequests, runResearchCoordinator, runResearchSource, type ResearchIngestOptions } from './research-requests.js';
import { createRegionalResearchRequest, isResearchRequest, recordResearchMaterial } from '../../../packages/db/src/research-requests.js';
import { recordHomeportalRegistryLookup } from '../../../packages/db/src/homeportal-registry.js';
import { extractNamedProjectParticipants } from '../../../packages/connectors/src/adapters/project-page-facts.js';
export type { AutomaticCollectionRequest, CollectionRequest } from './targets.js';


interface QueuedDiscoveryRecord { record:SourceRecord; discoveryDocument?:StoredDiscoveryDocument }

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
  normalized.parserVersion=genericParser?extraction.parserVersion:`${normalized.parserVersion}+${extraction.parserVersion}`;
  normalized.extractionStatus=genericParser?extraction.status:extraction.status==='needs_ocr'?'needs_ocr':'partial';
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


async function fetchAndIngest(source:Source,adapter:SourceAdapter,context:ConnectorContext,record:SourceRecord,options:{regionId?:string|null;target?:SourceTarget;externalIds?:DiscoveryInput['externalIds'];materialId?:string;recordId?:string;immediateAnalysis?:boolean;jobId?:string;research?:ResearchIngestOptions;researchSaved?:(saved:IngestSourceResult)=>Promise<void>}):Promise<{access:SourceAccess;saved?:IngestSourceResult;attachments?:SourceRecord[];target?:SourceTarget}>{
  context.signal?.throwIfAborted();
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
  if(!options.target&&record.data?.regionalDiscovery===true&&source.adapterId==='krisha-projects'){
    if(!options.regionId)throw new Error('Региональная находка не содержит выбранный город');
    const intake=await createRegionalResearchRequest(normalized,options.regionId);
    const state=await readState({collectionSubject:{type:'project',id:intake.projectId}});
    const project=state.projects.find(project=>project.id===intake.projectId);
    if(!project)throw new Error('Предмет регионального исследования не найден');
    options.target=projectTarget(project,state.companies);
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
    }
  }
  let extraction:DocumentExtraction|undefined;let preprocessingIssue:string|null=null;
  const scannedImage=!!fetched.document&&['image/png','image/jpeg','image/tiff'].includes(fetched.document.contentType.split(';')[0]!.trim().toLowerCase());
  // Structured parsers can mark a readable table partial because rows/columns are missing.
  // Generic OCR must not replace their row projection, locators or parser identity.
  if(fetched.document&&(scannedImage||fetched.document.contentType.includes('pdf')&&['needs_ocr','partial'].includes(normalized.extractionStatus)&&(normalized.parserVersion===EXTRACTION_VERSION||!normalized.text.trim()))){
    const processed=await preprocessDocument({bytes:fetched.document.body,mediaType:fetched.document.contentType,filename:fetched.document.filename,sourceUrl:record.url,materialId:options.materialId||`pending-${record.externalId}`,sourceVersionId:`pending-${record.externalId}`,signal:context.signal,...(isPdfDocument(fetched.document)?{documentMaxBytes:MAX_DOCUMENT_BYTES}:{})});
    extraction=processed.extraction;preprocessingIssue=processed.configurationIssue;
    applyPreprocessedDocument(normalized,extraction,preprocessingIssue);
    if(options.research||scannedImage)normalized.identity=normalized.text.trim()?undefined:
      {status:'ambiguous',method:'programmatic',subject:null,evidence:[],reasons:['Оригинал вложения получен, но читаемый текст ещё недоступен; требуется извлечение или OCR.']};
  }
  const prepareResearch=async()=>{
    const research=options.research;if(!research||publisherIdentificationOnly)return;
    const target=await prepareResearchNormalized(normalized,{...research,target:options.target??research.target});
    if(JSON.stringify(target)!==JSON.stringify(options.target)){
      // Reparse actual bytes for the canonical scope; pending-target facts are not simply relabelled.
      fetched.record=targetRecord(fetched.record,target);
      normalized=await adapter.normalize(fetched,context);
      if(extraction&&(scannedImage||['needs_ocr','partial'].includes(normalized.extractionStatus)&&(normalized.parserVersion===EXTRACTION_VERSION||!normalized.text.trim()))){
        applyPreprocessedDocument(normalized,extraction,preprocessingIssue);
        normalized.identity=normalized.text.trim()?undefined:{status:'ambiguous',method:'programmatic',subject:null,evidence:[],reasons:['Оригинал вложения получен, но читаемый текст ещё недоступен; требуется извлечение или OCR.']};
      }
      options.target=target;
      options.target=await prepareResearchNormalized(normalized,{...research,target});
    }else options.target=target;
    research.target=options.target;
  };
  const persist=async(alreadySaved=false)=>{
    const save=async()=>{
      if(options.research)await prepareResearch();
      // New unrelated pages stay unadmitted; existing keyed captures must still
      // withdraw obsolete automatic identity through the normal ingestion path.
      if(!alreadySaved&&options.target&&normalized.identity?.status==='unrelated'&&!normalized.metadata.retainedPublisherCapture){
        const existing=await readState({record:{sourceId:source.id,externalId:normalized.externalId,recordId:options.recordId,materialId:options.materialId}});
        const stored=existing.records.find(item=>item.sourceId===source.id&&(options.recordId?item.id===options.recordId:item.externalId===normalized.externalId));
        if(!stored?.materialId||!existing.materials.some(item=>item.id===stored.materialId&&item.versions.length>0))return;
        options.recordId=stored.id;options.materialId=stored.materialId;
      }
      return ingestSourceRecord({normalized,document:fetched.document,regionId:options.regionId,target:options.target,
        projectId:normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'?normalized.identity.subject.id:null,
        materialId:options.materialId,recordId:options.recordId,immediateAnalysis:options.immediateAnalysis,observation,
        research:options.research?{requestId:options.research.requestId,sourceJobId:options.research.sourceJobId}:undefined});
    };
    try{return await save();}
    catch(error){
      if(!(error instanceof RedirectedProjectError)||!options.research||!options.target?.projectId||error.projectId!==options.target.projectId)throw error;
      const root=await readJob(options.research.requestId);
      if(typeof root?.payload.projectId!=='string'||root.payload.projectId===options.target.projectId)throw error;
      return save();
    }
  };
  if(options.target){
    const sourceText=`${normalized.title}\n${normalized.text}`;
    normalized.identity??=matchSourceTarget(normalized.text,options.target,normalized.url,
      normalized.kind==='geometry'||normalized.metadata.identityFields||normalized.metadata.registryFields?'record':'publication');
    if(!options.research&&normalized.sourceId!=='krisha-projects'&&normalized.kind!=='geometry'&&normalized.identity.status==='ambiguous'&&normalized.identity.method==='programmatic'&&source.config.aiUse===true&&normalized.metadata.aiUsePermitted!==false&&normalized.text.trim().length>=80&&normalized.identity.evidence.some(evidence=>!!evidence.quote?.trim()&&sourceText.includes(evidence.quote))){
      try { normalized.identity=await resolveSourceIdentity(normalized,options.target,context.signal); }
      catch(error) {
        context.signal?.throwIfAborted();
        normalized.metadata.identityResolutionError=error instanceof Error?error.message:String(error);
      }
    }
    const identity=normalized.identity;
    const validSubject=identity.subject&&(identity.subject.type==='project'?identity.subject.id===options.target.projectId:identity.subject.id===options.target.companyId||options.target.companies?.some(company=>company.id===identity.subject?.id));
    if(identity.status==='matched'&&(!validSubject||!identity.evidence.some(evidence=>!!evidence.quote?.trim()&&sourceText.includes(evidence.quote)))){
      normalized.identity={...identity,status:'ambiguous',subject:null,reasons:[...identity.reasons,'Подтвержденная принадлежность должна ссылаться на текст источника и реальный ID цели.']};
    }
  }
  context.signal?.throwIfAborted();
  if(options.jobId&&(await readJob(options.jobId))?.cancelRequested)throw new Error('Задание остановлено оператором');
  const firstSaved=await persist();
  if(!firstSaved||options.target&&normalized.identity?.status==='unrelated')return {access:{...fetched.access,message:`${fetched.access.message} Полученная страница не относится к цели сбора; материал пропущен. ${normalized.identity?.reasons.join(' ')??''}`},target:options.target};
  let saved=firstSaved;
  await options.researchSaved?.(saved);
  await enqueueImageCandidates({normalized,saved,target:options.target});
  const nativeCard=normalized.sourceId==='krisha-projects'||['homeportal-search','homeportal-detail'].includes(normalized.sourceId)&&!!normalized.project;
  if(options.research&&!nativeCard&&normalized.kind!=='geometry'&&normalized.identity?.status==='ambiguous'&&source.config.aiUse===true&&normalized.metadata.aiUsePermitted!==false&&normalized.metadata.articleTextAvailable!==false&&normalized.text.trim().length>=80&&normalized.identity.evidence.some(evidence=>!!evidence.quote?.trim()&&`${normalized.title}\n${normalized.text}`.includes(evidence.quote))){
    let decision:SourceIdentityMatch|undefined;
    let decisionTarget:SourceTarget;
    do{
      decisionTarget=options.target!;decision=undefined;
      try{decision=await resolveSourceIdentity(normalized,decisionTarget,context.signal);}
      catch(error){
        const message=error instanceof Error?error.message:String(error);
        await mutateState(state=>{const material=state.materials.find(material=>material.id===saved.materialId);if(material)material.metadata.identityResolutionError=message;},{scope:{materialIds:[saved.materialId]}});
        if(options.jobId&&(await readJob(options.jobId))?.cancelRequested)throw error;
      }
      if(!decision)break;
      normalized.identity=decision;normalized.metadata.identityResolutionError=null;
      await prepareResearch();
      // A verdict belongs to the target it evaluated; only a changed scope needs fresh adjudication.
    }while(JSON.stringify(decisionTarget)!==JSON.stringify(options.target)&&normalized.identity?.status==='ambiguous');
    if(decision){
      if(normalized.sourceId==='gov-publications'&&normalized.identity?.status==='matched'&&normalized.identity.subject?.type==='project'&&fetched.document?.contentType.includes('html')){
        const namedParticipants=extractNamedProjectParticipants({html:decodeText(fetched.document.body),sourceUrl:normalized.url,target:options.target!,identity:normalized.identity});
        if(namedParticipants.length){
          normalized.participants=namedParticipants;
          normalized.metadata.namedParticipants=namedParticipants;
          normalized.parserVersion+='/confirmed-participants-1';
          normalized.normalizedHash=createHash('sha256').update(JSON.stringify({sourceNormalizationHash:normalized.normalizedHash,projectId:normalized.identity.subject.id,namedParticipants})).digest('hex');
        }
      }
      const authors=Array.isArray(normalized.metadata.authors)?normalized.metadata.authors.filter((author):author is string=>typeof author==='string'&&!!author.trim()):typeof normalized.metadata.author==='string'?[normalized.metadata.author]:[];
      if(normalized.identity?.status==='matched'&&fetched.document?.contentType.includes('html')&&authors.length&&source.config.publicQuotations===true&&(normalized.sourceId==='public-web-search'||normalized.kind==='news')){
        const projection=normalized.metadata.publicProjection;
        const kind=projection&&typeof projection==='object'&&'kind' in projection?projection.kind:undefined;
        const fields:unknown=kind==='facts'&&projection&&typeof projection==='object'&&'text' in projection&&typeof projection.text==='string'?JSON.parse(projection.text):undefined;
        const participants=fields&&typeof fields==='object'&&'participants' in fields?fields.participants:undefined;
        const commercial=fields&&typeof fields==='object'&&'commercial' in fields?fields.commercial:undefined;
        const projectFacts=fields&&typeof fields==='object'&&'projectFacts' in fields?fields.projectFacts:undefined;
        if(kind!=='quotation'&&!(Array.isArray(participants)&&participants.length)&&!(Array.isArray(commercial)&&commercial.length)&&!(Array.isArray(projectFacts)&&projectFacts.length)){
          const quotation=publicAttributedQuotation({text:normalized.text,target:options.target!,sourceUrl:normalized.url,title:normalized.title,authors,
            evidence:normalized.identity.subject?.type==='project'?normalized.identity.evidence:undefined});
          if(quotation){normalized.metadata.publicProjection=quotation;normalized.metadata.publicFactsPermitted=false;normalized.metadata.rawPublicDisplay=false;}
        }
      }
      // Retain later verification decisions on an already admitted ambiguous candidate.
      const updated=await persist(true);
      if(updated){saved=updated;await options.researchSaved?.(saved);}
    }
  }
  return {access:fetched.access,saved,target:options.target,...(options.research&&Array.isArray(fetched.record.data?.attachments)?{attachments:fetched.record.data.attachments as SourceRecord[]}: {})};
}

export async function collectOnce(request:CollectionRequest,signal?:AbortSignal):Promise<{discovered:number;changed:number;unchanged:number;materials:string[];access:SourceAccess;nextCursor?:string}>{
  if(getConfig().demoMode)throw new Error('Для реального сбора укажите DEMO_MODE=false. Демо никогда не подменяет результат источника.');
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
  const context=await withTargetWebPresence(createConnectorContext(source,signal),source,selected?.target);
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
  if(job.cancelRequested||job.status==='cancelled')return {cancelled:true};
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
  const adapter=getAdapter(source.adapterId);if(!adapter)throw new Error(`Адаптер ${source.adapterId} отсутствует`);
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
  const context=await withTargetWebPresence(createConnectorContext(source,signal),source,target);
  const subject=job.subject??(target?targetSubject(target):undefined);
  if(['discovery','history','nightly'].includes(job.kind)){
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
    const records=await serializeRecords(result.records.slice(0,discovery.limit).map(record=>({...targetRecord(record,target),data:{...record.data,...(target?{target}:{}),externalIds:discovery.externalIds}})));
    const nextRemaining=remaining===undefined?undefined:remaining-Math.max(1,records.length);
    const continueDiscovery=job.payload.regionalDiscovery!==true&&result.access.status==='available'&&!!result.nextCursor&&result.nextCursor!==input.cursor&&(nextRemaining===undefined||nextRemaining>0);
    await mutateState(current=>{
      for(const {record,discoveryDocument} of records){
        const key=createHash('sha256').update(`${job.id}:${record.externalId}`).digest('hex');
        createJobInState(current,{kind:'fetch',key:`discovered-${key}`,subject,sourceId:source.id,regionId:job.regionId,payload:{record,...(target?{target}:{}),externalIds:discovery.externalIds,...(discoveryDocument?{discoveryDocument}:{}),discoveryJobId:job.id,critical:job.payload.critical===true},nextRunAt:new Date(Date.now()+current.jobs.filter(j=>j.sourceId===source.id&&j.status==='queued').length*source.schedule.minDelayMs).toISOString()});
      }
      if(continueDiscovery)createJobInState(current,{kind:job.kind,key:`page-${job.id}-${result.nextCursor}`,subject,sourceId:source.id,regionId:job.regionId,payload:{...job.payload,...(target?{target}:{}),externalIds:discovery.externalIds,cursor:result.nextCursor,...(nextRemaining===undefined?{}:{remaining:nextRemaining})},nextRunAt:new Date(Date.now()+source.schedule.minDelayMs).toISOString()});
      if(target&&subject&&result.access.status==='available'){
        const currentSource=current.sources.find(candidate=>candidate.id===source.id)!;
        const saved=currentSource.config.discoveryCursors;
        const cursors:Record<string,string>=saved&&typeof saved==='object'&&!Array.isArray(saved)?Object.fromEntries(Object.entries(saved).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{};
        const cursorKey=`${subject.type}:${subject.id}`;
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
    },{scope:{sourceIds:[source.id],regionIds:job.regionId?[job.regionId]:[]}});
    if(result.access.status==='rate_limited'){await setJobState(job.id,{status:'queued',error:result.access.message,nextRunAt:new Date(Date.now()+(result.access.retryAfterSeconds||60)*1000).toISOString(),result:{records:result.records.length,access:result.access,coverage:result.coverage}});throw new Error(`rate_limited: ${result.access.message}`);}
    const partial=result.access.status!=='available';
    await setJobState(job.id,{status:partial?accessJobState(result.access):'completed',progress:100,error:partial?result.access.message:null,
      result:{records:result.records.length,nextCursor:result.nextCursor||null,coverage:result.coverage,...(partial?{access:result.access}:{})}});
    return {records:result.records.length,...(partial?{access:result.access}:{})};
  }
  if(job.kind==='extract'&&typeof job.payload.storageKey==='string'){
    const materialId=String(job.payload.materialId||job.subject?.id||'');const sourceVersionId=String(job.payload.sourceVersionId||'');
    const bytes=await storage.get(job.payload.storageKey);const processed=await preprocessDocument({bytes,mediaType:String(job.payload.contentType||'application/pdf'),filename:typeof job.payload.filename==='string'?job.payload.filename:undefined,materialId,sourceVersionId,signal});
    if((await readJob(job.id))?.cancelRequested)throw new Error('Задание остановлено оператором');
    const result=await saveMaterialExtraction({materialId,sourceVersionId,extraction:processed.extraction});
    await setJobState(job.id,{status:processed.configurationIssue?'needs_configuration':'completed',progress:100,error:processed.configurationIssue||null,result});return result;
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
      recordId:typeof job.payload.recordId==='string'?job.payload.recordId:undefined,immediateAnalysis:job.payload.critical===true,jobId});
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
  if(getConfig().demoMode)throw new Error('Автоматический сбор требует DEMO_MODE=false');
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
  if(getConfig().demoMode)throw new Error('Планировщик реального сбора требует DEMO_MODE=false');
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

export async function startCollector():Promise<void>{
  if(getConfig().demoMode)throw new Error('Сборщик не запускается в DEMO_MODE. Для реальной очереди задайте DEMO_MODE=false.');
  const config=getConfig();
  const shutdown=new AbortController();
  const connection=new Redis(requireRedisUrl(),{maxRetriesPerRequest:null});
  const worker=new Worker(COLLECTOR_QUEUE,async (queued,token)=>{
    const id=String(queued.data.jobId);
    const controller=new AbortController();
    const signal=AbortSignal.any([shutdown.signal,controller.signal]);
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
      return await runCollectionJob(id,signal);
    }catch(error){
      if(error instanceof DelayedError)throw error;
      const current=await readJob(id);
      if(current?.status==='completed')return current.result;
      if(current?.cancelRequested||current?.status==='cancelled')return {cancelled:true};
      const interrupted=signal.aborted||isDatabaseConnectionError(error);
      await setJobState(id,{status:interrupted||queued.attemptsMade+1<(queued.opts.attempts||1)?'queued':'failed',error:error instanceof Error?error.message:String(error),
        ...(interrupted?{nextRunAt:new Date(Date.now()+5000).toISOString()}:{})});
      throw error;
    }finally{clearInterval(poll);await checking;}
  },{connection,autorun:false,concurrency:config.collectorConcurrency,limiter:{max:1,duration:250},lockDuration:120_000});
  worker.on('error',error=>console.error('Ошибка сборщика:',error.message));
  worker.on('failed',(job,error)=>console.error(`Ошибка задания ${job?.id||''}: ${error.message}`));
  const imageWorker=startImageWorker();
  let started=false;
  let tick:NodeJS.Timeout|undefined;
  let ticking:Promise<void>|undefined;
  let stopping:Promise<void>|undefined;
  const refresh=async()=>{
    shutdown.signal.throwIfAborted();
    await reconcileResearchRequests();
    shutdown.signal.throwIfAborted();
    await scheduleDueJobs();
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
      if(!started||connection.status!=='ready')connection.disconnect();
      const results=await Promise.allSettled([closingWorker,closingImages,closeQueues(),...(ticking?[ticking]:[])]);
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
    await Promise.all([worker.waitUntilReady(),imageWorker.waitUntilReady()]);
    if(shutdown.signal.aborted){await stop();return;}
    await refresh();
    if(shutdown.signal.aborted){await stop();return;}
    started=true;
    for(const consumer of [worker,imageWorker])void consumer.run().catch(error=>{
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
