import { createHash } from 'node:crypto';
import { DelayedError, Worker } from 'bullmq';
import Redis from 'ioredis';
import { getConfig, requireRedisUrl } from '../../../packages/config/src/index.js';
import { createPlaywrightBrowserBridge, getAdapter, SafeHttpClient } from '../../../packages/connectors/src/index.js';
import type { ConnectorContext, DiscoveryInput, FetchedDocument, SourceAccess, SourceRecord } from '../../../packages/connectors/src/types.js';
import type { DurableJob, Source } from '../../../packages/domain/src/index.js';
import { preprocessDocument } from '../../analysis/src/preprocess.js';
import { ingestSourceRecord, recordSourceAccess, saveMaterialExtraction } from '../../../packages/db/src/ingest.js';
import { readState, mutateState } from '../../../packages/db/src/state.js';
import { COLLECTOR_QUEUE, closeQueues, createJobInState, dispatchPendingJobs, setJobState } from '../../../packages/db/src/queue.js';
import { closeDatabase } from '../../../packages/db/src/client.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { storage } from '../../../packages/db/src/storage.js';

export interface CollectionRequest { sourceId: string; regionId?: string; limit?: number; externalId?: string; url?: string; query?: string; domain?: string; advertiserId?: string; immediateAnalysis?: boolean; cursor?: string }
const httpClient=new SafeHttpClient();

function contextFor(source:Source,signal?:AbortSignal):ConnectorContext {
  const browser=source.config.browser&&typeof source.config.browser==='object'&&!Array.isArray(source.config.browser)?source.config.browser as Record<string,unknown>:undefined;
  return {
    http:{request:(url,options={})=>httpClient.request(url,{...options,limits:{...options.limits,minIntervalMs:Math.max(source.schedule.minDelayMs,options.limits?.minIntervalMs||0),maxBytes:Math.min(30*1024*1024,options.limits?.maxBytes||30*1024*1024)}})},
    signal,permissions:{automatedCollection:source.config.automatedCollection===true,aiUse:source.config.aiUse===true,publicDisplay:source.config.publicDisplay===true},
    confirmedDomains:Array.isArray(source.config.confirmedDomains)?source.config.confirmedDomains.filter((value):value is string=>typeof value==='string'):[],
    confirmedAdvertiserIds:Array.isArray(source.config.confirmedAdvertiserIds)?source.config.confirmedAdvertiserIds.filter((value):value is string=>typeof value==='string'):[],
    ...(['meta-ads','google-ads'].includes(source.adapterId)&&source.config.automatedCollection===true?
      {browser:createPlaywrightBrowserBridge({executablePath:typeof browser?.executablePath==='string'?browser.executablePath:undefined,minIntervalMs:source.schedule.minDelayMs})}:{}),
  };
}

function discoveryFor(source:Source,input:DiscoveryInput):DiscoveryInput {
  if(!['meta-ads','google-ads'].includes(source.adapterId))return input;
  if(input.url!==undefined||input.query!==undefined||input.domain!==undefined||input.advertiserId!==undefined)return input;
  const config=source.config;
  return {...input,url:input.url??(typeof config.url==='string'?config.url:undefined),query:input.query??(typeof config.query==='string'?config.query:undefined),
    domain:input.domain??(typeof config.domain==='string'?config.domain:undefined),advertiserId:input.advertiserId??(typeof config.advertiserId==='string'?config.advertiserId:undefined)};
}

interface StoredDiscoveryDocument extends Omit<FetchedDocument,'body'> { storageKey:string }
interface QueuedDiscoveryRecord { record:SourceRecord; discoveryDocument?:StoredDiscoveryDocument }

async function serializeRecords(records:SourceRecord[]):Promise<QueuedDiscoveryRecord[]> {
  const documents=new Map<FetchedDocument,StoredDiscoveryDocument>();
  const serialized:QueuedDiscoveryRecord[]=[];
  for(const record of records){
    const {document,...rest}=record;
    let discoveryDocument:StoredDiscoveryDocument|undefined;
    if(document&&record.kind==='advertisement'){
      discoveryDocument=documents.get(document);
      if(!discoveryDocument){
        const stored=await storage.put(document.body,'private');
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

export async function collectOnce(input:CollectionRequest,signal?:AbortSignal):Promise<{discovered:number;changed:number;unchanged:number;materials:string[];access:SourceAccess}>{
  if(getConfig().demoMode)throw new Error('Для реального сбора укажите DEMO_MODE=false. Демо никогда не подменяет результат источника.');
  const state=await readState({});
  const source=state.sources.find(s=>s.id===input.sourceId);if(!source)throw new Error('Источник не найден. Выполните db:seed.');
  const adapter=getAdapter(source.adapterId);if(!adapter)throw new Error(`Адаптер ${source.adapterId} не зарегистрирован`);
  const region=input.regionId?state.regions.find(r=>r.id===input.regionId):undefined;
  if(input.regionId&&!region)throw new Error('Регион не найден');
  const coverage=source.coverage.find(c=>c.regionId===input.regionId);
  const limit=Math.max(1,Math.min(source.schedule.maxRequestsPerRun,input.limit||getConfig().collectorMaxRequests));
  const context=contextFor(source,signal);
  const result=input.externalId&&input.url&&!['meta-ads','google-ads'].includes(source.adapterId)?{access:{status:'available' as const,message:'Запрошена конкретная запись',checkedAt:new Date().toISOString()},records:[{externalId:input.externalId,url:input.url} as SourceRecord],nextCursor:undefined}:await adapter.discover(discoveryFor(source,{region:region?{id:region.id,name:region.name,externalIds:coverage?.externalIds||region.externalIds}:undefined,externalIds:coverage?.externalIds,cursor:input.cursor,limit,url:input.url,query:input.query,domain:input.domain,advertiserId:input.advertiserId}),context);
  await recordSourceAccess(source.id,result.access,{regionId:input.regionId});
  if(result.access.status!=='available')return {discovered:0,changed:0,unchanged:0,materials:[],access:result.access};
  let changed=0;let unchanged=0;const materials:string[]=[];let access=result.access;
  for(const record of result.records.slice(0,limit)){
    if(signal?.aborted)throw signal.reason;
    const fetched=await adapter.fetch(record,context);await recordSourceAccess(source.id,fetched.access,{externalId:record.externalId,url:record.url,regionId:input.regionId});
    if(fetched.access.status!=='available'){access=fetched.access;continue;}
    const normalized=await adapter.normalize(fetched,context);
    if(fetched.document?.contentType.includes('pdf')&&['needs_ocr','partial'].includes(normalized.extractionStatus)){
      const processed=await preprocessDocument({bytes:fetched.document.body,mediaType:fetched.document.contentType,filename:fetched.document.filename,sourceUrl:record.url,materialId:`pending-${record.externalId}`,sourceVersionId:`pending-${record.externalId}`,signal});
      normalized.text=processed.extraction.text;normalized.pages=processed.extraction.pages;normalized.parserVersion=processed.extraction.parserVersion;normalized.extractionStatus=processed.extraction.status;normalized.warnings.push(...processed.extraction.warnings,...(processed.configurationIssue?[processed.configurationIssue]:[]));
    }
    const saved=await ingestSourceRecord({normalized,document:fetched.document,regionId:input.regionId,immediateAnalysis:input.immediateAnalysis});
    if(saved.changed||saved.extractionChanged)changed++;else unchanged++;
    materials.push(saved.materialId);
  }
  return {discovered:result.records.length,changed,unchanged,materials,access};
}

export async function runCollectionJob(jobId:string,signal?:AbortSignal):Promise<unknown>{
  const state=await readState({jobIds:[jobId]});
  const job=state.jobs.find(j=>j.id===jobId);if(!job)throw new Error('Задание не найдено');
  if(job.cancelRequested||job.status==='cancelled')return {cancelled:true};
  if(job.status==='completed')return job.result;
  const source=state.sources.find(s=>s.id===job.sourceId);if(!source)throw new Error('Источник задания не найден');
  if(!source.enabled){await setJobState(job.id,{status:'waiting',error:'Источник выключен'});return {waiting:true};}
  const region=job.regionId?state.regions.find(r=>r.id===job.regionId):null;
  if(region&&!region.discoveryEnabled&&job.payload.manual!==true){await setJobState(job.id,{status:'cancelled',error:'Мониторинг региона выключен'});return {cancelled:true};}
  await setJobState(job.id,{status:'running',stage:job.kind,progress:0,error:null});
  const adapter=getAdapter(source.adapterId);if(!adapter)throw new Error(`Адаптер ${source.adapterId} отсутствует`);
  const context=contextFor(source,signal);
  if(['discovery','history','nightly'].includes(job.kind)){
    const coverage=source.coverage.find(c=>c.regionId===job.regionId);
    const result=await adapter.discover(discoveryFor(source,{region:region?{id:region.id,name:region.name,externalIds:coverage?.externalIds||region.externalIds}:undefined,externalIds:coverage?.externalIds,cursor:typeof job.payload.cursor==='string'?job.payload.cursor:undefined,limit:Math.min(source.schedule.maxRequestsPerRun,Number(job.payload.limit)||source.schedule.maxRequestsPerRun),url:typeof job.payload.url==='string'?job.payload.url:undefined,query:typeof job.payload.query==='string'?job.payload.query:undefined,domain:typeof job.payload.domain==='string'?job.payload.domain:undefined,advertiserId:typeof job.payload.advertiserId==='string'?job.payload.advertiserId:undefined}),context);
    await recordSourceAccess(source.id,result.access,{regionId:job.regionId});
    if(result.access.status!=='available'){
      if(result.access.status==='rate_limited'){await setJobState(job.id,{status:'queued',error:result.access.message,nextRunAt:new Date(Date.now()+(result.access.retryAfterSeconds||60)*1000).toISOString()});throw new Error(`rate_limited: ${result.access.message}`);}
      await setJobState(job.id,{status:accessJobState(result.access),error:result.access.message,result:{access:result.access,coverage:result.coverage}});return {access:result.access};
    }
    const records=await serializeRecords(result.records);
    await mutateState(current=>{
      for(const {record,discoveryDocument} of records){
        const key=createHash('sha256').update(`${job.id}:${record.externalId}`).digest('hex');
        createJobInState(current,{kind:'fetch',key:`discovered-${key}`,sourceId:source.id,regionId:job.regionId,payload:{record,...(discoveryDocument?{discoveryDocument}:{}),discoveryJobId:job.id},nextRunAt:new Date(Date.now()+current.jobs.filter(j=>j.sourceId===source.id&&j.status==='queued').length*source.schedule.minDelayMs).toISOString()});
      }
      if(result.nextCursor)createJobInState(current,{kind:job.kind,key:`page-${job.id}-${result.nextCursor}`,sourceId:source.id,regionId:job.regionId,payload:{...job.payload,cursor:result.nextCursor},nextRunAt:new Date(Date.now()+source.schedule.minDelayMs).toISOString()});
      const target=current.regions.find(r=>r.id===job.regionId);if(target)target.fillStatus=result.nextCursor?'running':'partial';
    },{scope:{sourceIds:[source.id],regionIds:job.regionId?[job.regionId]:[]}});
    await setJobState(job.id,{status:'completed',progress:100,result:{records:result.records.length,nextCursor:result.nextCursor||null,coverage:result.coverage}});
    return {records:result.records.length};
  }
  if(job.kind==='extract'&&typeof job.payload.storageKey==='string'){
    const materialId=String(job.payload.materialId||job.subject?.id||'');const sourceVersionId=String(job.payload.sourceVersionId||'');
    const bytes=await storage.get(job.payload.storageKey);const processed=await preprocessDocument({bytes,mediaType:String(job.payload.contentType||'application/pdf'),filename:typeof job.payload.filename==='string'?job.payload.filename:undefined,materialId,sourceVersionId,signal});
    if((await readJob(job.id))?.cancelRequested)throw new Error('Задание остановлено оператором');
    const result=await saveMaterialExtraction({materialId,sourceVersionId,extraction:processed.extraction});
    await setJobState(job.id,{status:processed.configurationIssue?'needs_configuration':'completed',progress:100,error:processed.configurationIssue||null,result});return result;
  }
  if(job.kind==='fetch'||job.kind==='extract'){
    const record=job.payload.record as unknown as SourceRecord|undefined;
    if(!record?.externalId||!record.url)throw new Error('Задание получения не содержит стабильный ID и URL');
    if(record.kind==='advertisement'&&job.payload.discoveryDocument){
      const {storageKey,...metadata}=job.payload.discoveryDocument as StoredDiscoveryDocument;
      record.document={...metadata,body:await storage.get(storageKey)};
    }
    const fetched=await adapter.fetch(record,context);
    await recordSourceAccess(source.id,fetched.access,{recordId:typeof job.payload.recordId==='string'?job.payload.recordId:undefined,externalId:record.externalId,url:record.url,regionId:job.regionId});
    if(fetched.access.status!=='available'){
      if(fetched.access.status==='rate_limited'){await setJobState(job.id,{status:'queued',error:fetched.access.message,nextRunAt:new Date(Date.now()+(fetched.access.retryAfterSeconds||60)*1000).toISOString()});throw new Error(`rate_limited: ${fetched.access.message}`);}
      await setJobState(job.id,{status:accessJobState(fetched.access),error:fetched.access.message,result:{access:fetched.access}});return {access:fetched.access};
    }
    const normalized=await adapter.normalize(fetched,context);
    if(fetched.document?.contentType.includes('pdf')&&['needs_ocr','partial'].includes(normalized.extractionStatus)){
      const processed=await preprocessDocument({bytes:fetched.document.body,mediaType:fetched.document.contentType,filename:fetched.document.filename,sourceUrl:record.url,materialId:String(job.payload.materialId||`pending-${record.externalId}`),sourceVersionId:`pending-${record.externalId}`,signal});
      normalized.text=processed.extraction.text;normalized.pages=processed.extraction.pages;normalized.parserVersion=processed.extraction.parserVersion;normalized.extractionStatus=processed.extraction.status;normalized.warnings.push(...processed.extraction.warnings,...(processed.configurationIssue?[processed.configurationIssue]:[]));
    }
    const currentJob=await readJob(jobId);if(currentJob?.cancelRequested)throw new Error('Задание остановлено оператором');
    const saved=await ingestSourceRecord({normalized,document:fetched.document,regionId:job.regionId,projectId:typeof job.payload.projectId==='string'?job.payload.projectId:job.subject?.type==='project'?job.subject.id:undefined,materialId:typeof job.payload.materialId==='string'?job.payload.materialId:job.subject?.type==='material'?job.subject.id:undefined,recordId:typeof job.payload.recordId==='string'?job.payload.recordId:undefined,immediateAnalysis:job.payload.critical===true});
    await setJobState(job.id,{status:'completed',progress:100,result:saved});
    return saved;
  }
  throw new Error(`Неподдерживаемое задание сборщика: ${job.kind}`);
}

export async function scheduleDueJobs(now=new Date()):Promise<number>{
  if(getConfig().demoMode)throw new Error('Планировщик реального сбора требует DEMO_MODE=false');
  return mutateState(state=>{
    const count=state.jobs.length;
    for(const source of state.sources.filter(s=>s.enabled)){
      const slot=Math.floor(now.getTime()/(source.schedule.intervalHours*3600000));
      if(source.config.lastScheduledSlot===slot)continue;
      source.config.lastScheduledSlot=slot;
      if(source.discoveryEnabled){
        if(source.config.globalDiscovery===true)createJobInState(state,{kind:'discovery',key:`scheduled-global-${source.id}-${slot}`,sourceId:source.id,payload:{limit:source.schedule.maxRequestsPerRun}});
        else for(const region of state.regions.filter(r=>r.discoveryEnabled&&r.schedulesEnabled&&r.kind==='city')){
          const parent=state.regions.find(r=>r.id===region.parentId);if(parent&&!parent.discoveryEnabled)continue;
          const coverage=source.coverage.find(c=>c.regionId===region.id);if(!coverage?.supported)continue;
          createJobInState(state,{kind:'discovery',key:`scheduled-${source.id}-${region.id}-${slot}`,sourceId:source.id,regionId:region.id,payload:{limit:source.schedule.maxRequestsPerRun},nextRunAt:new Date(now.getTime()+Math.floor(parseInt(createHash('sha256').update(`${source.id}-${region.id}`).digest('hex').slice(0,8),16)%(source.schedule.intervalHours*3600000))).toISOString()});
        }
      }
      // Registry-discovered objects are fetched by their registry jobs; no source-by-project Cartesian product.
      if(!source.discoveryEnabled)for(const record of state.records.filter(r=>r.sourceId===source.id)){
        const regionId=typeof record.metadata.regionId==='string'?record.metadata.regionId:undefined;
        const region=state.regions.find(r=>r.id===regionId);
        if(region&&(!region.discoveryEnabled||!region.schedulesEnabled))continue;
        const scheduled=new Date(now.getTime()+parseInt(createHash('sha256').update(record.id).digest('hex').slice(0,8),16)%(source.schedule.intervalHours*3600000));
        createJobInState(state,{kind:'fetch',key:`scheduled-record-${record.id}-${slot}`,sourceId:source.id,regionId,payload:{record:{externalId:record.externalId,url:record.url},recordId:record.id,projectId:record.projectId,materialId:record.materialId},nextRunAt:scheduled.toISOString()});
      }
    }
    return state.jobs.length-count;
  },{scope:{schedulerAt:now.toISOString()}});
}

export async function startCollector():Promise<void>{
  if(getConfig().demoMode)throw new Error('Сборщик не запускается в DEMO_MODE. Для реальной очереди задайте DEMO_MODE=false.');
  const config=getConfig();
  const connection=new Redis(requireRedisUrl(),{maxRetriesPerRequest:null});
  const worker=new Worker(COLLECTOR_QUEUE,async (queued,token)=>{
    const stored=await readJob(String(queued.data.jobId));if(stored&&new Date(stored.nextRunAt).getTime()>Date.now()){await queued.moveToDelayed(new Date(stored.nextRunAt).getTime(),token);throw new DelayedError();}
    const controller=new AbortController();
    const poll=setInterval(()=>{void readJob(String(queued.data.jobId)).then(job=>{if(job?.cancelRequested)controller.abort(new Error('Задание остановлено оператором'));}).catch(error=>controller.abort(error));},3000);
    try{return await runCollectionJob(String(queued.data.jobId),controller.signal);}
    catch(error){const message=error instanceof Error?error.message:String(error);await setJobState(String(queued.data.jobId),{status:controller.signal.aborted?'cancelled':queued.attemptsMade+1<(queued.opts.attempts||1)?'queued':'failed',error:message});throw error;}
    finally{clearInterval(poll);}
  },{connection,concurrency:config.collectorConcurrency,limiter:{max:1,duration:250},lockDuration:120_000});
  worker.on('error',error=>console.error('Ошибка сборщика:',error.message));
  worker.on('failed',(job,error)=>console.error(`Ошибка задания ${job?.id||''}: ${error.message}`));
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;clearInterval(tick);await worker.close();await closeQueues();await connection.quit();await closeDatabase();};
  let ticking=false;
  const tick=setInterval(()=>{if(stopping||ticking)return;ticking=true;void scheduleDueJobs().then(dispatchPendingJobs).catch(error=>console.error('Ошибка расписания:',error instanceof Error?error.message:error)).finally(()=>{ticking=false;});},15_000);
  process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
  await scheduleDueJobs();await dispatchPendingJobs();
  console.info('Сборщик запущен. Очередь и курсоры сохраняются в PostgreSQL и Redis.');
}
