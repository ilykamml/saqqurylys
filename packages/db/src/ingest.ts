import { createHash, randomUUID } from 'node:crypto';
import type { DocumentExtraction, FetchedDocument, NormalizedSourceRecord, SourceAccess, SourceDate } from '../../connectors/src/types.js';
import type { Company, Evidence, Geometry, LegalEntity, Material, MaterialKind, Project, Source, SourcedDate } from '../../domain/src/index.js';
import { UNKNOWN_DATE } from '../../domain/src/demo.js';
import { getConfig } from '../../config/src/index.js';
import { enqueueAnalysisInState } from './queue.js';
import { mutateState, type StoreState } from './state.js';
import { storage } from './storage.js';
import { transaction } from './client.js';
import { recordOfferFactsInState } from './offer-facts.js';
import { mayUseMaterialInAi } from './ai-permissions.js';

export interface IngestSourceInput { normalized: NormalizedSourceRecord; document?: FetchedDocument; regionId?: string | null; projectId?: string | null; materialId?: string | null; recordId?: string | null; immediateAnalysis?: boolean }
export interface IngestSourceResult { sourceVersionId: string; materialId: string; projectId: string | null; changed: boolean; extractionChanged: boolean; analysisJobId: string | null }
const KIND_MAP: Record<NormalizedSourceRecord['kind'],MaterialKind>={project:'official_notice',document:'document',official_notice:'official_notice',advertisement:'advertisement',news:'news',telegram_post:'telegram',court_act:'court_act',geometry:'observation'};

function sourcedDate(dates:SourceDate[],kinds:string[]):SourcedDate {
  const date=dates.find(value=>kinds.includes(value.kind));
  if(!date)return UNKNOWN_DATE;
  return {value:date.value,precision:date.precision==='quarter'?'interval':date.precision,provenance:`${date.provenance.sourceUrl}, ${date.provenance.locator}${date.provenance.quote?`: ${date.provenance.quote}`:''}`,...(date.timeZone?{timezone:date.timeZone}:{})};
}

function addCompanyForParticipant(state:StoreState,bin:string,name:string):Company {
  const existing=state.companies.find(c=>c.legalEntities.some(e=>e.bin===bin));
  if(existing)return existing;
  const id=`company-${state.dataset}-${bin}`;
  const entity:LegalEntity={id:`legal-${state.dataset}-${bin}`,bin,name,formerNames:[],registrationEvents:[],dataset:state.dataset};
  const company:Company={id,name,formerNames:[],description:'Юридическое лицо установлено по БИН источника. Самостоятельная принадлежность к группе компаний не предполагается.',legalEntities:[entity],relations:[{legalEntityId:entity.id,role:'Юридическое лицо, представленное отдельным профилем',validFrom:null,validTo:null,basis:'Точное совпадение БИН, а не имени',evidenceIds:[],confirmed:true}],projectIds:[],projects:[],timeline:[],materialIds:[],metrics:[],report:{status:'missing',lastError:null,report:null,history:[]},synthetic:false,dataset:state.dataset};
  state.companies.push(company);
  return company;
}

function identifyProject(state:StoreState,input:IngestSourceInput,recordId:string):Project|null {
  if(input.projectId){const project=state.projects.find(p=>p.id===input.projectId);if(!project)throw new Error('Проект задания не найден');return project;}
  const existing=state.records.find(r=>r.id===recordId);
  if(existing?.projectId)return state.projects.find(p=>p.id===existing.projectId)||null;
  const normalized=input.normalized;
  if(['homeportal-search','homeportal-detail'].includes(normalized.sourceId)){
    const same=state.records.find(r=>['homeportal-search','homeportal-detail'].includes(r.sourceId)&&r.externalId===normalized.externalId&&r.projectId);
    if(same)return state.projects.find(p=>p.id===same.projectId)||null;
  }
  if(!normalized.project)return null;
  const region=state.regions.find(r=>r.id===input.regionId);
  const city=region?.kind==='city'?region:state.regions.find(r=>r.kind==='city'&&r.parentId===region?.id&&String(r.externalIds[normalized.sourceId]||'')===normalized.project?.externalCityId);
  if(!city)return null;
  const area=state.regions.find(r=>r.id===city.parentId)||city;
  const now=new Date().toISOString();
  const id=`project-${createHash('sha256').update(`${normalized.sourceId}:${normalized.externalId}`).digest('hex').slice(0,32)}`;
  const identityConfirmed=!!normalized.project.address&&['homeportal-search','homeportal-detail'].includes(normalized.sourceId);
  const project:Project={id,name:normalized.project.name,formerNames:[],address:normalized.project.address||'Адрес не установлен',regionId:area.id,cityId:city.id,city:city.name,stage:normalized.project.stage==='suspended'?'paused':normalized.project.stage,companyId:null,companyName:'Компания не установлена',score:null,zone:null,unknownCount:6,highlights:['Новая находка источника. Отчет еще не подготовлен.'],reportAt:null,updateStatus:'missing',point:null,basisKinds:['unknown'],dataAvailability:'missing',synthetic:false,dataset:state.dataset,description:'Автоматически обнаруженная запись с сохраненным происхождением.',parts:normalized.project.parts.map((part,index)=>({id:`${id}-part-${createHash('sha256').update(part.externalId||part.name||String(index)).digest('hex').slice(0,16)}`,name:part.name,stage:normalized.project!.stage==='suspended'?'paused':normalized.project!.stage,deadlines:[],bases:[],geometries:[]})),participants:[],geometries:[],deadlines:[],bases:[],materialIds:[],timeline:[],report:{status:'missing',lastError:null,report:null,history:[]},risk:null,sourceUrls:[normalized.url],identityStatus:identityConfirmed?'confirmed':'needs_review',redirectedTo:null,createdAt:now,updatedAt:now};
  state.projects.push(project);
  if(!identityConfirmed)state.identityQueue.push({id:randomUUID(),kind:'discovery',projectId:id,candidateProjectId:null,materialId:null,reason:'Новая находка: требуется подтвердить принадлежность и обязательные поля. Совпадение имени недостаточно.',status:'pending',createdAt:now});
  return project;
}

export async function ingestSourceRecord(input:IngestSourceInput):Promise<IngestSourceResult>{
  if(getConfig().demoMode)throw new Error('Сбор реальных источников запрещен в DEMO_MODE. Укажите DEMO_MODE=false для производственной базы.');
  const normalized=input.normalized;
  if(!/^[a-f0-9]{64}$/.test(normalized.rawHash)||!/^[a-f0-9]{64}$/.test(normalized.significantHash)||!/^[a-f0-9]{64}$/.test(normalized.normalizedHash))throw new Error('Адаптер должен вернуть SHA-256 исходного и значимого содержимого');
  const raw=input.document?.body||Buffer.from(normalized.text,'utf8');
  const original=raw.length?await storage.put(raw,'private'):null;
  return mutateState(async state=>{
    const source=state.sources.find(s=>s.id===normalized.sourceId);if(!source)throw new Error(`Источник ${normalized.sourceId} отсутствует. Выполните db:seed.`);
    const recordId=input.recordId||state.records.find(r=>r.sourceId===normalized.sourceId&&r.externalId===normalized.externalId)?.id||`record-${createHash('sha256').update(`${state.dataset}:${normalized.sourceId}:${normalized.externalId}`).digest('hex').slice(0,40)}`;
    let record=state.records.find(r=>r.id===recordId);
    const newRecord=!record;
    const project=identifyProject(state,input,recordId);
    let material=state.materials.find(m=>m.id===(input.materialId||record?.materialId));
    const publicDisplay=source.config.publicDisplay===true&&normalized.metadata.publicDisplayPermitted!==false;
    const allowedAi=mayUseMaterialInAi(source,normalized.metadata);
    const publicCopy=raw.length&&publicDisplay?await storage.put(raw,'public'):null;
    if(!material){
      material={id:`material-${createHash('sha256').update(recordId).digest('hex').slice(0,32)}`,title:normalized.title,kind:KIND_MAP[normalized.kind],sourceId:source.id,sourceName:source.name,url:normalized.url,author:typeof normalized.metadata.author==='string'?normalized.metadata.author:null,language:'unknown',rights:publicDisplay?'public':'metadata_only',versions:[],currentVersionId:'',links:[],report:{status:'missing',lastError:null,report:null,history:[]},timeline:[],synthetic:false,dataset:state.dataset,originalPublicationId:null,repostIds:[],metadata:{...normalized.metadata,warnings:normalized.warnings}};
      state.materials.push(material);
    }
    if(project&&!material.links.some(l=>l.subject.type==='project'&&l.subject.id===project.id))material.links.push({id:randomUUID(),subject:{type:'project',id:project.id},partIds:[],legalEntityId:null,basis:`Точный внешний ID ${source.id}:${normalized.externalId}`,confirmed:project.identityStatus==='confirmed',validFrom:null,validTo:null});
    if(!record){record={id:recordId,sourceId:source.id,externalId:normalized.externalId,url:normalized.url,projectId:project?.id||null,materialId:material.id,firstSeenAt:normalized.fetchedAt,lastSeenAt:normalized.fetchedAt,lastSuccessfulCheckAt:normalized.fetchedAt,metadata:{}};state.records.push(record);}else{record.lastSeenAt=normalized.fetchedAt;record.lastSuccessfulCheckAt=normalized.fetchedAt;record.projectId=project?.id||record.projectId;record.materialId=material.id;}
    const existing=state.sourceVersions.find(v=>v.sourceRecordId===recordId&&v.significantHash===normalized.significantHash);
    const sourceVersionId=existing?.id||`sv-${createHash('sha256').update(`${recordId}:${normalized.significantHash}`).digest('hex')}`;
    state.observations.push({id:randomUUID(),sourceRecordId:recordId,sourceVersionId,observedAt:normalized.fetchedAt,rawHash:normalized.rawHash,status:'available',httpStatus:input.document?.status||200,error:null});
    const existingExtraction=material.versions.find(v=>v.sourceVersionId===sourceVersionId&&v.extractionVersion===normalized.parserVersion);
    if(existingExtraction)return {sourceVersionId,materialId:material.id,projectId:project?.id||null,changed:false,extractionChanged:false,analysisJobId:null};
    if(!existing)state.sourceVersions.push({id:sourceVersionId,sourceRecordId:recordId,sourceId:source.id,externalId:normalized.externalId,url:normalized.url,rawHash:normalized.rawHash,significantHash:normalized.significantHash,normalizedHash:normalized.normalizedHash,storageKey:original?.key||null,publicStorageKey:publicCopy?.key||null,contentType:input.document?.contentType||'text/plain; charset=utf-8',byteLength:raw.length,fetchedAt:normalized.fetchedAt,sourceCreatedAt:sourcedDate(normalized.dates,['issued_at','source_created_at','signed_at']),publishedAt:sourcedDate(normalized.dates,['published_at']),sourceModifiedAt:sourcedDate(normalized.dates,['source_modified_at']),status:'available',metadata:{...normalized.metadata,provenance:normalized.provenance,warnings:normalized.warnings}});
    const versionNumber=material.versions.length+1;
    const versionId=`${material.id}-v${versionNumber}`;
    const publicEvidence=publicDisplay&&material.rights==='public';
    const evidence:Evidence[]=normalized.pages.flatMap(page=>page.fragments.length?page.fragments.map((fragment,index)=>({id:`${versionId}-p${page.number}-${index}`,materialId:material!.id,sourceVersionId,extractionVersion:normalized.parserVersion,page:page.number,locator:fragment.locator||`page:${page.number}:text:${fragment.start}-${fragment.end}`,text:fragment.text,bbox:fragment.bounds||null,public:publicEvidence})):page.text?[{id:`${versionId}-p${page.number}-0`,materialId:material!.id,sourceVersionId,extractionVersion:normalized.parserVersion,page:page.number,locator:`page:${page.number}`,text:page.text,bbox:null,public:publicEvidence}]:[]);
    if(!evidence.length&&normalized.text)evidence.push({id:`${versionId}-text`,materialId:material.id,sourceVersionId,extractionVersion:normalized.parserVersion,page:null,locator:'normalized:text',text:normalized.text,public:publicEvidence});
    material.versions.push({id:versionId,sourceVersionId,version:versionNumber,title:normalized.title,text:normalized.text,extractionVersion:normalized.parserVersion,extractionStatus:normalized.extractionStatus==='unsupported'?'failed':normalized.extractionStatus,fragments:evidence,createdAt:new Date().toISOString(),sourceCreatedAt:sourcedDate(normalized.dates,['issued_at','source_created_at','signed_at']),publishedAt:sourcedDate(normalized.dates,['published_at']),fetchedAt:normalized.fetchedAt,storageKey:original?.key||null,publicStorageKey:publicCopy?.key||null,contentType:input.document?.contentType||'text/plain; charset=utf-8',rawHash:normalized.rawHash,significantHash:normalized.significantHash,metadata:structuredClone(normalized.metadata),terms:[]});
    material.currentVersionId=versionId;material.title=normalized.title;material.metadata={...material.metadata,...normalized.metadata,warnings:normalized.warnings};
    if(project){
      if(normalized.project){if(project.name!==normalized.project.name){project.formerNames=[...new Set([...project.formerNames,project.name])];project.name=normalized.project.name;}if(normalized.project.address)project.address=normalized.project.address;if(normalized.project.stage!=='unknown')project.stage=normalized.project.stage==='suspended'?'paused':normalized.project.stage;}
      if(!project.materialIds.includes(material.id))project.materialIds.push(material.id);
      for(const person of normalized.participants){
        if(!person.bin||!/^\d{12}$/.test(person.bin)||!person.name)continue;
        const company=addCompanyForParticipant(state,person.bin,person.name);
        const entity=company.legalEntities.find(e=>e.bin===person.bin)!;
        const roles=['developer','authorized_company','general_contractor','customer','brand_owner'];
        if(!roles.includes(person.role))continue;
        if(!project.participants.some(p=>p.legalEntityId===entity.id&&p.role===person.role))project.participants.push({id:randomUUID(),legalEntityId:entity.id,legalEntityName:entity.name,bin:entity.bin,role:person.role as Project['participants'][number]['role'],projectId:project.id,partIds:[],validFrom:null,validTo:null,evidenceIds:evidence.filter(e=>e.text.includes(person.bin!)).map(e=>e.id),basis:`БИН и роль указаны источником: ${person.provenance.locator}`,confirmed:true});
        if(person.role==='developer'&&!project.companyId){project.companyId=company.id;project.companyName=company.name;}
        if(!company.projectIds.includes(project.id))company.projectIds.push(project.id);
      }
      for(const geo of normalized.geometries.filter(g=>g.validation==='valid')){
        const id=`geometry-${createHash('sha256').update(`${sourceVersionId}:${JSON.stringify(geo.geometry)}:${geo.kind}`).digest('hex').slice(0,40)}`;
        if(project.geometries.some(g=>g.id===id))continue;
        const geometry:Geometry={id,kind:geo.kind,geojson:{type:geo.geometry.type,coordinates:geo.geometry.coordinates},sourceCrs:geo.originalCrs,sourceId:source.id,sourceVersionId,accuracy:geo.accuracy==='official'?'official':'approximate',method:geo.provenance.locator,original:geo.geometry,relation:geo.kind==='project_point'?'confirmed':'candidate'};
        project.geometries.push(geometry);if(geometry.kind==='project_point')project.point=geometry.geojson.coordinates as [number,number];
      }
      for(const date of normalized.dates.filter(d=>['planned_completion','commissioning_act_date'].includes(d.kind))){
        const prior=project.deadlines.filter(d=>d.kind!=='actual').at(-1);
        if(project.deadlines.some(d=>d.date.value===date.value&&d.kind===(date.kind==='commissioning_act_date'?'actual':'project')))continue;
        const deadline={id:randomUUID(),kind:date.kind==='commissioning_act_date'?'actual' as const:prior?'revised' as const:'project' as const,date:sourcedDate([date],[date.kind]),partIds:[],evidenceIds:evidence.filter(e=>e.text.includes(date.provenance.quote||date.value)).map(e=>e.id),supersedesId:date.kind==='commissioning_act_date'?null:prior?.id||null};
        project.deadlines.push(deadline);
      }
      project.updatedAt=new Date().toISOString();
      if(!project.timeline.some(e=>e.id===sourceVersionId))project.timeline.push({id:sourceVersionId,title:`Новая версия: ${material.title}`,description:'Сохранена версия источника. Дата получения не является датой описываемого события.',eventDate:sourcedDate(normalized.dates,['event_at','issued_at']),publishedAt:sourcedDate(normalized.dates,['published_at']).value,observedAt:normalized.fetchedAt,kind:material.kind==='document'?'document':'publication',status:'Получено из источника',materialIds:[material.id],evidenceIds:evidence.map(e=>e.id),legalEntityId:null,partIds:[],resolvesEventId:null});
    }
    recordOfferFactsInState(state,material);
    const canAnalyze=allowedAi&&(material.rights==='public'||material.rights==='metadata_only');
    const job=canAnalyze?enqueueAnalysisInState(state,{type:'material',id:material.id},[sourceVersionId],{immediate:input.immediateAnalysis}):null;
    if(!allowedAi){material.report.status='needs_configuration';material.report.lastError='Для использования материала в ИИ требуется отдельное разрешение источника.';}
    source.recordsCount+=newRecord?1:0;source.versionsCount+=existing?0:1;
    return {sourceVersionId,materialId:material.id,projectId:project?.id||null,changed:!existing,extractionChanged:true,analysisJobId:job?.id||null};
  },{scope:{record:{sourceId:normalized.sourceId,externalId:normalized.externalId,recordId:input.recordId||undefined,projectId:input.projectId,materialId:input.materialId},bins:normalized.participants.flatMap(p=>p.bin?[p.bin]:[])}});
}

export async function recordSourceAccess(sourceId:string,access:SourceAccess,options?:{recordId?:string;externalId?:string;url?:string;regionId?:string|null}):Promise<void>{
  if(getConfig().demoMode)throw new Error('Реальная проверка источника недоступна в DEMO_MODE');
  await transaction(async client=>{
    const row=await client.query<{payload:Source}>('SELECT payload FROM sources WHERE id=$1 FOR UPDATE',[sourceId]);const source=row.rows[0]?.payload;if(!source)throw new Error('Источник не найден');
    source.lastAttemptAt=access.checkedAt;
    if(access.status==='no_coverage'&&options?.regionId){
      const coverage=source.coverage.find(c=>c.regionId===options.regionId);if(coverage){coverage.supported=false;coverage.note=access.message;}
      else source.coverage.push({regionId:options.regionId,supported:false,externalIds:{},note:access.message});
      await client.query('INSERT INTO source_region_coverage(source_id,region_id,supported,external_ids,note) VALUES($1,$2,false,$3,$4) ON CONFLICT(source_id,region_id) DO UPDATE SET supported=false,note=excluded.note',[sourceId,options.regionId,JSON.stringify(coverage?.externalIds||{}),access.message]);
    }else{
      source.access=access.status==='available'||access.status==='not_found'&&!!(options?.recordId||options?.externalId)?'available':access.status==='needs_authentication'?'needs_account':['no_coverage','unsupported'].includes(access.status)?'unsupported':['forbidden','permission_required'].includes(access.status)?'needs_user_action':access.status==='not_found'?'unavailable':access.status as Source['access'];
      source.accessReason=access.message;source.lastError=access.status==='available'?null:access.message;
    }
    if(access.status==='available')source.lastSuccessAt=access.checkedAt;
    await client.query('UPDATE sources SET access_state=$2,last_attempt_at=$3,last_success_at=$4,last_error=$5,payload=$6,updated_at=now() WHERE id=$1',[source.id,source.access,source.lastAttemptAt,source.lastSuccessAt,source.lastError,JSON.stringify(source)]);
    if(access.status!=='available'&&(options?.recordId||options?.externalId)){
      const records=await client.query<{id:string}>('SELECT id FROM source_records WHERE dataset=$1 AND (id=$2 OR (source_id=$3 AND external_id=$4))',['production',options.recordId||null,sourceId,options.externalId||null]);
      for(const record of records.rows){const observation={id:randomUUID(),sourceRecordId:record.id,sourceVersionId:null,observedAt:access.checkedAt,rawHash:null,status:access.status,httpStatus:access.httpStatus||null,error:access.message};await client.query('INSERT INTO fetch_observations(id,source_record_id,observed_at,status,http_status,error,payload) VALUES($1,$2,$3,$4,$5,$6,$7)',[observation.id,record.id,observation.observedAt,observation.status,observation.httpStatus,observation.error,JSON.stringify(observation)]);await client.query(`UPDATE source_records SET last_seen_at=$2,payload=jsonb_set(payload,'{lastSeenAt}',to_jsonb($2::text)) WHERE id=$1`,[record.id,access.checkedAt]);}
    }
  });
}

export async function saveMaterialExtraction(input:{materialId:string;sourceVersionId:string;extraction:DocumentExtraction}):Promise<{materialVersionId:string;analysisJobId:string|null}>{
  return mutateState(state=>{
    const material=state.materials.find(m=>m.id===input.materialId);if(!material)throw new Error('Материал извлечения не найден');
    const previous=material.versions.filter(v=>v.sourceVersionId===input.sourceVersionId).at(-1);if(!previous)throw new Error('Исходная версия извлечения не найдена');
    const existing=material.versions.find(v=>v.sourceVersionId===input.sourceVersionId&&v.extractionVersion===input.extraction.parserVersion);if(existing)return {materialVersionId:existing.id,analysisJobId:null};
    const number=material.versions.length+1;const id=`${material.id}-v${number}`;const extraction=input.extraction;
    const publicEvidence=material.rights==='public'&&previous.metadata?.publicDisplayPermitted!==false&&!previous.fragments.some(fragment=>!fragment.public)&&(!!previous.publicStorageKey||previous.fragments.some(fragment=>fragment.public));
    const source=state.sources.find(item=>item.id===material.sourceId);
    const allowedAi=!!source&&mayUseMaterialInAi(source,{...material.metadata,...previous.metadata});
    const fragments:Evidence[]=extraction.pages.flatMap(page=>page.fragments.map((fragment,index)=>({id:`${id}-p${page.number}-${index}`,materialId:material.id,sourceVersionId:input.sourceVersionId,extractionVersion:extraction.parserVersion,page:page.number,locator:fragment.locator||`page:${page.number}:text:${fragment.start}-${fragment.end}`,text:fragment.text,bbox:fragment.bounds||null,public:publicEvidence})));
    material.versions.push({...previous,id,version:number,text:extraction.text,extractionVersion:extraction.parserVersion,extractionStatus:extraction.status==='unsupported'?'failed':extraction.status,fragments,createdAt:new Date().toISOString(),metadata:{...previous.metadata,extractionWarnings:extraction.warnings}});
    if(material.currentVersionId===previous.id)material.currentVersionId=id;
    if(material.currentVersionId===id)recordOfferFactsInState(state,material);
    const job=allowedAi&&material.currentVersionId===id?enqueueAnalysisInState(state,{type:'material',id:material.id},[input.sourceVersionId],{immediate:true}):null;return {materialVersionId:id,analysisJobId:job?.id||null};
  },{scope:{materialIds:[input.materialId]}});
}
