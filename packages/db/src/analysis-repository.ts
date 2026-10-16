import { createHash, randomUUID } from 'node:crypto';
import type { AnalysisContext, AnalysisJobClaim, AnalysisReport, AnalysisRepository, EvidenceFragment, LegalChunk, SourceReadingContext, SourceVersionInput, Subject, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import { validateReport } from '../../analysis-contracts/src/validation.js';
import type { Company, Material, Project, ReportBody, ReportVersion, RiskAssessment } from '../../domain/src/index.js';
import { getConfig } from '../../config/src/index.js';
import { UNKNOWN_DATE } from '../../domain/src/demo.js';
import { createJobInState, enqueueAnalysisInState } from './queue.js';
import { mutateState, readState, type StoredAnalysisRun, type StoreState } from './state.js';
import { getPool } from './client.js';
import { failProductionAnalysisJob, saveProductionAnalysisStage } from './analysis-lifecycle.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { loadSourceReading } from './analysis-input.js';

function companyParticipates(project: Project, company: Company | undefined): boolean {
  return !!company && project.participants.some(participant => participant.confirmed && company.relations.some(relation => relation.confirmed && relation.legalEntityId === participant.legalEntityId));
}

function companyLinkSupportsProject(state: StoreState, project: Project, link: Material['links'][number]): boolean {
  if (!link.confirmed || link.subject.type !== 'company') return false;
  const company = state.companies.find(company => company.id === link.subject.id);
  if (!company) return false;
  if (link.legalEntityId) return company.relations.some(relation => relation.confirmed && relation.legalEntityId === link.legalEntityId)
    && project.participants.some(participant => participant.confirmed && participant.legalEntityId === link.legalEntityId);
  const relations = company.relations.filter(relation => relation.confirmed);
  return relations.length > 0 && relations.every(relation => project.participants.some(participant => participant.confirmed && participant.legalEntityId === relation.legalEntityId));
}

export function relevantMaterials(state: StoreState, subject: Subject): Material[] {
  if(subject.type==='material') return state.materials.filter(m=>m.id===subject.id);
  const company=subject.type==='company'?state.companies.find(company=>company.id===subject.id):undefined;
  const project=subject.type==='project'?state.projects.find(project=>project.id===subject.id):undefined;
  const projects=company?state.projects.filter(project=>!project.redirectedTo&&(project.companyId===company.id||companyParticipates(project,company))).map(project=>project.id):[subject.id];
  return state.materials.filter(material=>{
    if(material.metadata.supersededByMaterialId)return false;
    const explicitProjects=material.links.filter(link=>link.confirmed&&link.subject.type==='project');
    if(explicitProjects.length&&!explicitProjects.some(link=>projects.includes(link.subject.id)))return false;
    return material.links.some(link=>link.confirmed&&((link.subject.type===subject.type&&link.subject.id===subject.id)||(link.subject.type==='project'&&projects.includes(link.subject.id))||!!project&&companyLinkSupportsProject(state,project,link)||!!company&&state.projects.some(related=>projects.includes(related.id)&&companyLinkSupportsProject(state,related,link))));
  });
}

/** Aggregate admission and automatic leaf scheduling must use the same capture-specific rights. */
export function mayAnalyzeMaterialVersion(state: StoreState, material: Material, version: Material['versions'][number]): boolean {
  const source = state.sources.find(source => source.id === material.sourceId);
  return material.rights === 'public' && version.fragments.some(fragment => fragment.public) && !!source
    && material.metadata.aiUsePermitted !== false && mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })
    && (!version.metadata?.analysisInput || source.config.aiUse === true);
}

async function contextFromState(state: StoreState,subject:Subject,requested?:string[]):Promise<AnalysisContext> {
  const project=subject.type==='project'?state.projects.find(p=>p.id===subject.id):null;
  const company=subject.type==='company'?state.companies.find(c=>c.id===subject.id):null;
  const material=subject.type==='material'?state.materials.find(m=>m.id===subject.id):null;
  if(!project&&!company&&!material)throw new Error('Субъект анализа не найден');
  const linkedMaterials=relevantMaterials(state,subject);
  const requestedIds=requested?.length?new Set(requested):null;
  const versions=linkedMaterials.flatMap(m=>{
    const current=m.versions.find(v=>v.id===m.currentVersionId);
    if(!requestedIds)return current?[{m,v:current}]:[];
    const versions=m.versions.filter(v=>requestedIds.has(v.sourceVersionId));
    const latest=new Map<string,typeof versions[number]>();for(const version of versions)latest.set(version.sourceVersionId,version);
    if(current&&requestedIds.has(current.sourceVersionId))latest.set(current.sourceVersionId,current);
    return [...latest.values()].map(v=>({m,v}));
  });
  if(requestedIds){const actual=new Set(versions.map(({v})=>v.sourceVersionId));for(const id of requestedIds)if(!actual.has(id))throw new Error(`Версия ${id} не относится к субъекту или не найдена`);}
  // Aggregate dependencies and evidence share the selected capture's publication rights.
  const selected=subject.type==='material'?versions:versions.filter(({m,v})=>mayAnalyzeMaterialVersion(state,m,v));
  const materials=subject.type==='material'?linkedMaterials:linkedMaterials.filter(m=>selected.some(item=>item.m.id===m.id));
  for(const {m,v} of selected){
    const source=state.sources.find(item=>item.id===m.sourceId);
    if(!source||m.metadata.aiUsePermitted===false||!mayUseMaterialInAi(source,{...m.metadata,...v.metadata})||(v.metadata?.analysisInput&&source.config.aiUse!==true))throw new Error(`Передача материала ${m.id} в ИИ не разрешена условиями источника.`);
  }
  const projectIds=project?[project.id]:company?state.projects.filter(project=>!project.redirectedTo&&(project.companyId===company.id||companyParticipates(project,company))).map(project=>project.id):material!.links.filter(link=>link.confirmed&&link.subject.type==='project').map(link=>link.subject.id);
  const involved=state.projects.filter(p=>projectIds.includes(p.id));
  const projects=involved.filter(p=>p.identityStatus==='confirmed'&&!p.redirectedTo).map(({id,name,city})=>({id,name,city})).sort((a,b)=>a.id.localeCompare(b.id));
  const legalIds=company?company.relations.filter(relation=>relation.confirmed).map(relation=>relation.legalEntityId):[
    ...involved.flatMap(project=>project.participants.filter(participant=>participant.confirmed).map(participant=>participant.legalEntityId)),
    ...(material?material.links.filter(link=>link.confirmed).flatMap(link=>link.legalEntityId?[link.legalEntityId]:link.subject.type==='company'?state.companies.find(company=>company.id===link.subject.id)?.relations.filter(relation=>relation.confirmed).map(relation=>relation.legalEntityId)??[]:[]):[]),
  ];
  const bins=state.companies.flatMap(c=>c.legalEntities).filter(e=>legalIds.includes(e.id)).map(e=>e.bin);
  const scope={projectId:project?.id||(projectIds.length===1?projectIds[0]!:null),partIds:material?[...new Set(material.links.filter(l=>l.confirmed).flatMap(l=>l.partIds))]:involved.flatMap(p=>p.parts.map(part=>part.id)),companyBins:[...new Set(bins)]};
  const sourceVersions:SourceVersionInput[]=selected.map(({m,v})=>{
    const record=state.sourceVersions.find(s=>s.id===v.sourceVersionId);
    const links=m.links.filter(l=>l.confirmed);
    const linkedProjects=links.filter(l=>l.subject.type==='project').map(l=>l.subject.id);
    const linkedCompanyIds=state.companies.filter(company=>state.projects.some(project=>linkedProjects.includes(project.id)&&(project.companyId===company.id||companyParticipates(project,company)))).map(company=>company.id);
    const subjects:Subject[]=[{type:'material',id:m.id},...links.map(link=>link.subject),...linkedCompanyIds.map(id=>({type:'company' as const,id})),...(project&&links.some(link=>companyLinkSupportsProject(state,project,link))?[{type:'project' as const,id:project.id}]:[])];
    const partIds=[...new Set(links.flatMap(l=>l.partIds))];
    return {id:v.sourceVersionId,materialId:m.id,contentHash:createHash('sha256').update(`${v.significantHash}:${v.extractionVersion}:${v.id}`).digest('hex'),fetchedAt:v.fetchedAt,issuedAt:v.sourceCreatedAt.value,eventAt:typeof v.metadata?.eventAt==='string'?v.metadata.eventAt:typeof record?.metadata.eventAt==='string'?record.metadata.eventAt:null,publishedAt:v.publishedAt.value,mediaType:record?.contentType??v.contentType,sourceUrl:record?.url??m.url,extractionStatus:v.extractionStatus==='ready'?'ready':v.extractionStatus==='partial'?'partial':v.extractionStatus==='needs_ocr'?'needs_ocr':'unavailable',identityStatus:subject.type==='material'||links.length&&involved.every(p=>p.identityStatus==='confirmed')?'verified':'uncertain',subjects,scope:{projectId:linkedProjects.length===1?linkedProjects[0]!:null,partIds,companyBins:[...new Set(links.map(l=>l.legalEntityId).filter((id):id is string=>!!id).flatMap(id=>state.companies.flatMap(c=>c.legalEntities).filter(e=>e.id===id).map(e=>e.bin)))]},kind:m.kind};
  });
  const evidence:EvidenceFragment[]=selected.flatMap(({v})=>v.fragments.filter(fragment=>fragment.public).map(({id,materialId,sourceVersionId,text,page,locator,extractionVersion,bbox})=>({id,materialId,sourceVersionId,text,page,locator,extractionVersion,bbox})));
  const readingContexts=(await Promise.all(selected.map(({m,v})=>loadSourceReading(m.id,v,sourceVersions.find(source=>source.id===v.sourceVersionId)?.sourceUrl??null)))).filter((reading):reading is SourceReadingContext=>reading!==null);
  const versionIds=new Set(sourceVersions.map(v=>v.id));
  const eligibleReport=(report:AnalysisReport)=>subject.type==='material'||report.source_versions.every(id=>versionIds.has(id))&&report.findings.every(finding=>finding.evidence.every(citation=>evidence.some(fragment=>fragment.id===citation.evidenceId)));
  const entity=project||company||material!;
  const previous=entity.report.report?state.analysisBodies[entity.report.report.id]||null:null;
  const previousReport=previous&&eligibleReport(previous)?previous:null;
  const materialReports=materials.flatMap(m=>m.report.report&&state.analysisBodies[m.report.report.id]?[state.analysisBodies[m.report.report.id]!]:[]).filter(eligibleReport);
  const projectReports=involved.flatMap(p=>p.report.report&&state.analysisBodies[p.report.report.id]?[state.analysisBodies[p.report.report.id]!]:[]).filter(eligibleReport);
  const candidates=state.riskFacts.filter(r=>(r.subject.type===subject.type&&r.subject.id===subject.id||r.subject.type==='material'&&materials.some(m=>m.id===r.subject.id))&&r.sourceVersionIds.every(id=>versionIds.has(id))&&r.fact.evidence.every(citation=>evidence.some(fragment=>fragment.id===citation.evidenceId))).sort((a,b)=>Number(b.fact.verifiedBy==='human')-Number(a.fact.verifiedBy==='human')||Number(b.fact.state==='confirmed')-Number(a.fact.state==='confirmed')||a.id.localeCompare(b.id));
  const factors=new Map<string,(typeof candidates)[number]['fact']>();for(const row of candidates)if(!factors.has(row.fact.factor))factors.set(row.fact.factor,row.fact);
  const riskFacts=[...factors.values()];
  const cutoff=sourceVersions.map(v=>v.fetchedAt).sort().at(-1)||new Date().toISOString();
  return {subject,scope,projects,sourceVersions,materials:materials.map(m=>({id:m.id,title:selected.find(item=>item.m.id===m.id)?.v.title??m.title,kind:m.kind,sourceVersionIds:sourceVersions.filter(v=>v.materialId===m.id).map(v=>v.id),projectIds:m.links.filter(l=>l.confirmed&&l.subject.type==='project'&&projectIds.includes(l.subject.id)).map(l=>l.subject.id),companyIds:[...new Set([...m.links.filter(l=>l.confirmed&&l.subject.type==='company').map(l=>l.subject.id),...state.projects.filter(p=>m.links.some(l=>l.confirmed&&l.subject.type==='project'&&l.subject.id===p.id)&&p.companyId).map(p=>p.companyId!)])]})),evidence,readingContexts,legalChunks:state.lawChunks,previousReport,materialReports,projectReports,riskFacts,observationCutoffAt:cutoff};
}

function fingerprint(context:AnalysisContext):string {
  return createHash('sha256').update(JSON.stringify({scope:context.scope,projects:context.projects.map(p=>[p.id,p.name,p.city]).sort((a,b)=>a[0]!.localeCompare(b[0]!)),versions:context.sourceVersions.map(v=>[v.id,v.contentHash,v.identityStatus,v.scope,[...new Set(v.subjects.map(subject=>`${subject.type}:${subject.id}`))].sort()]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),evidence:context.evidence.map(fragment=>[fragment.id,fragment.extractionVersion]).sort((a,b)=>a[0]!.localeCompare(b[0]!)),readings:context.readingContexts.map(reading=>[reading.materialVersionId,reading.sourceVersionId,reading.extractionVersion,reading.contentHash]).sort((a,b)=>a[0]!.localeCompare(b[0]!)),legal:context.legalChunks.map(c=>[c.id,c.contentHash,c.validFrom,c.validTo]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),risk:context.riskFacts})).digest('hex');
}

function enqueueDependentsInState(state:StoreState,subject:Subject,rulesVersion:string,triggerPayload:Record<string,unknown>={}):void {
  const dependents:Subject[]=[];
  if(subject.type==='material'){
    const material=state.materials.find(m=>m.id===subject.id);
    const scopedProjectIds=material?.links.filter(link=>link.confirmed&&link.subject.type==='project').map(link=>link.subject.id)??[];
    if(material)for(const link of material.links.filter(link=>link.confirmed)){
      if(link.subject.type==='project')dependents.push(link.subject);
      else if(link.subject.type==='company'){
        if(!material.links.some(link=>link.confirmed&&link.subject.type==='project'))dependents.push(link.subject);
        for(const project of state.projects)if(!project.redirectedTo&&(!scopedProjectIds.length||scopedProjectIds.includes(project.id))&&companyLinkSupportsProject(state,project,link))dependents.push({type:'project',id:project.id});
      }
    }
  }else if(subject.type==='project'){
    const project=state.projects.find(project=>project.id===subject.id);
    if(project)for(const company of state.companies)if(project.companyId===company.id||companyParticipates(project,company))dependents.push({type:'company',id:company.id});
  }
  const owner=subject.type==='material'?state.materials.find(m=>m.id===subject.id):subject.type==='project'?state.projects.find(p=>p.id===subject.id):state.companies.find(c=>c.id===subject.id);
  const trigger=owner?.report.report?.id||'manual';
  const inherited=triggerPayload.critical===true?{critical:true,...(typeof triggerPayload.researchRequestId==='string'?{researchRequestId:triggerPayload.researchRequestId}:{})}:{};
  for(const dependent of [...new Map(dependents.map(item=>[`${item.type}:${item.id}`,item])).values()]){
    const specification={dependent,trigger,rulesVersion,analysisVersion:getConfig().analysisVersion};
    let key=createHash('sha256').update(JSON.stringify(specification)).digest('hex');
    let previous=state.jobs.find(job=>job.idempotencyKey===`dependent-${key}`);
    while(previous?.status==='cancelled'&&typeof previous.payload.supersededByJobId==='string'){
      key=createHash('sha256').update(JSON.stringify({...specification,replacesJobId:previous.id})).digest('hex');
      previous=state.jobs.find(job=>job.idempotencyKey===`dependent-${key}`);
    }
    const job=createJobInState(state,{kind:'analysis',key:`dependent-${key}`,subject:dependent,inputVersionIds:[],payload:{rulesVersion,analysisVersion:getConfig().analysisVersion,triggerReportId:trigger,...inherited}});
    if(triggerPayload.critical===true)Object.assign(job.payload,inherited);
    for(const old of state.jobs)if(old.id!==job.id&&old.kind==='analysis'&&old.subject?.type===dependent.type&&old.subject.id===dependent.id&&old.status==='waiting'){old.status='cancelled';old.cancelRequested=true;old.payload.supersededByJobId=job.id;old.error='Заменено задачей по новой опубликованной версии';}
    if(!job.cancelRequested&&['waiting','failed','completed'].includes(job.status)){job.status='queued';job.progress=0;job.stage=null;job.startedAt=null;job.error=null;job.finishedAt=null;job.nextRunAt=new Date().toISOString();}
  }
}

function publicReport(body:AnalysisReport,state:StoreState):ReportBody {
  const statements=(values:{text:string}[])=>values.map(value=>value.text);
  const findings:ReportBody['findings']=body.findings.map(finding=>({
    id:finding.id,kind:finding.type==='analysis_inference'?'analysis':finding.type==='uncertainty'?'unknown':finding.type,
    text:finding.title,explanation:finding.explanation,subject:finding.subject,projectId:finding.scope.projectId,partIds:finding.scope.partIds,
    eventDate:finding.event_at?{value:finding.event_at,precision:finding.event_at.includes('T')?'instant':finding.event_at.length===4?'year':finding.event_at.length===7?'month':'day',provenance:'Дата, указанная в анализируемых основаниях'}:null,
    evidenceIds:[...new Set(finding.evidence.map(e=>e.evidenceId))],
    lawReferences:finding.legal.map(citation=>{const chunk=state.lawChunks.find(l=>l.id===citation.chunkId);return {lawVersionId:citation.lawVersionId,chunkId:citation.chunkId,locator:chunk?.anchor||[chunk?.article,chunk?.paragraph,chunk?.page?`стр. ${chunk.page}`:null].filter(Boolean).join(', ')||citation.chunkId,quote:citation.quote};}),
  }));
  const timeline:ReportBody['timeline']=body.timeline.map((entry,index)=>({
    id:`${body.subject.id}-${body.generated_at}-timeline-${index}`,title:entry.text,description:entry.text,
    eventDate:entry.event_at?{value:entry.event_at,precision:entry.event_at.includes('T')?'instant':entry.event_at.length===4?'year':entry.event_at.length===7?'month':'day',provenance:'Доказательства соответствующих выводов'}:UNKNOWN_DATE,
    publishedAt:null,observedAt:body.observation_cutoff_at,kind:'publication',status:'Подготовлено по указанным источникам',
    materialIds:[...new Set(body.findings.filter(f=>entry.finding_ids.includes(f.id)).flatMap(f=>f.evidence.map(e=>state.materials.find(m=>m.versions.some(v=>v.fragments.some(fragment=>fragment.id===e.evidenceId)))?.id).filter((id):id is string=>!!id)))],
    evidenceIds:[...new Set(body.findings.filter(f=>entry.finding_ids.includes(f.id)).flatMap(f=>f.evidence.map(e=>e.evidenceId)))],legalEntityId:null,partIds:body.scope.partIds,resolvesEventId:entry.resolves_finding_id,
  }));
  return {subject:body.subject,scope:{partIds:body.scope.partIds,legalEntityIds:state.companies.flatMap(c=>c.legalEntities).filter(e=>body.scope.companyBins.includes(e.bin)).map(e=>e.id)},summary:statements(body.summary).join('\n\n'),findings,timeline,strengths:statements(body.strengths),concerns:statements(body.concerns),unknowns:body.unknowns,contradictions:statements(body.contradictions),changes_since_previous:statements(body.changes_since_previous),coverage:{checkedSources:[...new Set(state.sourceVersions.filter(v=>body.source_versions.includes(v.id)).map(v=>v.sourceId))],earliestEventAt:body.coverage.earliest_event_at,checkedAt:body.observation_cutoff_at,gaps:body.coverage.gaps,period:'',complete:false},source_versions:body.source_versions,generated_at:body.generated_at,observation_cutoff_at:body.observation_cutoff_at,language:body.language,availableLanguages:body.available_languages};
}

export const analysisRepository:AnalysisRepository={
  async readAnalysisContext(subject,sourceVersionIds){return contextFromState(await readState({subjects:[subject],expandSubjects:true,legalFor:subject}),subject,sourceVersionIds);},
  async claimAnalysisJob(input){
    // Runs belong to durable jobs; exact-context published or active work remains shareable.
    return mutateState<AnalysisJobClaim>(async state=>{
      const now=new Date().toISOString();
      let job=state.jobs.find(j=>j.id===input.jobId);
      if(!job)job=createJobInState(state,{kind:'analysis',key:`external-analysis-${input.jobId}`,subject:input.subject,inputVersionIds:input.sourceVersionIds,payload:{rulesVersion:input.rulesVersion,analysisVersion:input.analysisVersion}});
      if(job.cancelRequested)throw new Error('Задание остановлено оператором');
      const entity=input.subject.type==='project'?state.projects.find(p=>p.id===input.subject.id):input.subject.type==='company'?state.companies.find(c=>c.id===input.subject.id):state.materials.find(m=>m.id===input.subject.id);
      const runKey=createHash('sha256').update(JSON.stringify({context:input.idempotencyKey,
        ...(typeof job.payload.researchMaterialAttemptKey==='string'?{attempt:job.payload.researchMaterialAttemptKey}:{jobId:job.id})})).digest('hex');
      const sameContext=(run:StoredAnalysisRun)=>(run.idempotencyKey===input.idempotencyKey||run.stages.__contextIdempotencyKey===input.idempotencyKey)
        &&run.runnerVersion===input.runnerVersion&&run.model===input.model&&JSON.stringify(run.inputVersionIds)===JSON.stringify(input.sourceVersionIds);
      const published=state.runs.find(run=>run.status==='published'&&sameContext(run));
      const existing=published||state.runs.find(run=>run.idempotencyKey===runKey||run.jobId===job.id&&sameContext(run));
      if(existing?.status==='published'&&existing.reportId){
        const current=await contextFromState(state,input.subject);
        if(entity&&existing.stages.__inputFingerprint===fingerprint(current)){
          const cached=state.reportArchive.find(report=>report.id===existing.reportId);
          const body=state.analysisBodies[existing.reportId];
          if(!cached||!body)throw new Error('Сохранённый результат анализа не найден');
          validateReport(body,current);
          if('updateStatus'in entity){
            const snapshot=cached.body.projectSnapshot;
            if(!snapshot)throw new Error('Сохранённый отчёт ЖК не содержит состояния оценки');
            entity.risk=structuredClone(snapshot.risk??null);entity.score=snapshot.score;entity.zone=snapshot.zone;
            entity.unknownCount=snapshot.unknownCount;entity.dataAvailability=snapshot.dataAvailability;
            entity.highlights=[...cached.body.concerns,...cached.body.strengths,...cached.body.unknowns.map(statement=>statement.text)].slice(0,3);
            entity.reportAt=cached.publishedAt;entity.updateStatus='ready';entity.updatedAt=now;
            const signal=state.signals.find(signal=>signal.projectId===entity.id);
            const version=signal?.versions.find(version=>version.reportVersionId===cached.id);
            if(signal&&version){
              signal.currentVersionId=version.id;
              const decision=signal.decisions.findLast(decision=>decision.signalVersionId===version.id);
              signal.status=decision?.action==='confirm'?'confirmed':decision?.action==='return'?'returned':'new';
            }
          }
          entity.report.report=structuredClone(cached);entity.report.status='ready';entity.report.lastError=null;
        }
        job.status='completed';job.progress=100;job.finishedAt=now;job.error=null;job.result={status:'already_published',reportId:existing.reportId};
        enqueueDependentsInState(state,input.subject,input.rulesVersion,job.payload);
        return {jobId:job.id,runId:existing.id,status:'already_published',stages:existing.stages,reportId:existing.reportId};
      }
      const active=state.runs.find(run=>run.status==='running'&&run.jobId!==job.id&&sameContext(run)&&run.leaseUntil&&new Date(run.leaseUntil).getTime()>Date.now());
      if(active)return {jobId:job.id,runId:active.id,status:'busy',stages:active.stages};
      const run:StoredAnalysisRun=existing||{id:randomUUID(),jobId:job.id,idempotencyKey:runKey,subject:input.subject,inputVersionIds:input.sourceVersionIds,rulesVersion:input.rulesVersion,runnerVersion:input.runnerVersion,model:input.model,status:'running',stages:{},reportId:null,leaseUntil:null,error:null,startedAt:now,finishedAt:null};
      run.status='running';run.leaseUntil=new Date(Date.now()+30*60_000).toISOString();run.finishedAt=null;run.error=null;
      if(!existing){run.stages.__inputFingerprint=fingerprint(await contextFromState(state,input.subject,input.sourceVersionIds));if(runKey!==input.idempotencyKey)run.stages.__contextIdempotencyKey=input.idempotencyKey;state.runs.push(run);}
      if(entity){entity.report.status='updating';if('updateStatus'in entity)entity.updateStatus='updating';}
      return {jobId:job.id,runId:run.id,status:'claimed',stages:run.stages};
    },{scope:{subjects:[input.subject],expandSubjects:true,legalFor:input.subject,jobIds:[input.jobId],runKey:input.idempotencyKey}});
  },
  async saveAnalysisStage(runId,stage,payload){
    if(!getConfig().demoMode)return saveProductionAnalysisStage(runId,stage,payload);
    await mutateState(state=>{const run=state.runs.find(r=>r.id===runId);if(!run)throw new Error('Запуск анализа не найден');if(run.status==='published')return;if(stage.startsWith('__'))throw new Error('Зарезервированное имя этапа');run.stages[stage]=payload;run.leaseUntil=new Date(Date.now()+30*60_000).toISOString();const job=state.jobs.find(j=>j.id===run.jobId);if(job){if(job.cancelRequested)throw new Error('Задание остановлено оператором');job.stage=stage;const progress:Record<string,number>={prepared:25,invocation:40,narrative:75,validated:90};job.progress=progress[stage]||job.progress;}});
  },
  async publishAnalysisAtomically(input){
    return mutateState<{reportId:string;status:'published'|'already_published'|'superseded'}>(async state=>{
      const run=state.runs.find(r=>r.id===input.runId);if(!run)throw new Error('Запуск анализа не найден');
      const job=state.jobs.find(j=>j.id===run.jobId);
      if(run.status==='published'&&run.reportId){if(job){job.status='completed';job.progress=100;job.finishedAt=run.finishedAt;job.error=null;job.result={status:'already_published',reportId:run.reportId};}return {reportId:run.reportId,status:'already_published'};}
      if(job?.cancelRequested)throw new Error('Задание остановлено оператором');
      if(run.subject.id!==input.subject.id||run.subject.type!==input.subject.type||run.rulesVersion!==input.rulesVersion||run.runnerVersion!==input.body.runner_version||JSON.stringify([...run.inputVersionIds].sort())!==JSON.stringify([...input.inputVersionIds].sort()))throw new Error('Параметры публикации не совпадают с запуском');
      const context=await contextFromState(state,input.subject,input.inputVersionIds);
      validateReport(input.body,context);
      const current=await contextFromState(state,input.subject);
      const entity=input.subject.type==='project'?state.projects.find(p=>p.id===input.subject.id):input.subject.type==='company'?state.companies.find(c=>c.id===input.subject.id):state.materials.find(m=>m.id===input.subject.id);
      if(!entity)throw new Error('Субъект отчета не найден');
      const currentFingerprint=fingerprint(current);
      if(run.stages.__inputFingerprint!==currentFingerprint){
        run.status='superseded';run.finishedAt=new Date().toISOString();run.leaseUntil=null;
        let replacement=enqueueAnalysisInState(state,input.subject,current.sourceVersions.map(v=>v.id),{immediate:true});
        if(replacement.id===job?.id||replacement.status==='running')replacement=enqueueAnalysisInState(state,input.subject,current.sourceVersions.map(v=>v.id),{immediate:true,inputFingerprint:currentFingerprint,supersedesRunId:run.id});
        if(job?.payload.critical===true)Object.assign(replacement.payload,{critical:true,...(typeof job.payload.researchRequestId==='string'?{researchRequestId:job.payload.researchRequestId}:{})});
        if(job)job.payload.supersededByJobId=replacement.id;
        return {reportId:entity.report.report?.id||'',status:'superseded'};
      }
      const existing=state.reportArchive.find(r=>r.subject.type===input.subject.type&&r.subject.id===input.subject.id&&r.rulesVersion===input.rulesVersion&&r.runnerVersion===input.body.runner_version&&JSON.stringify([...r.inputVersionIds].sort())===JSON.stringify([...input.inputVersionIds].sort())&&state.analysisBodies[r.id]?.analysis_version===input.body.analysis_version&&state.runs.find(item=>item.reportId===r.id)?.idempotencyKey===run.idempotencyKey);
      if(existing){run.status='published';run.reportId=existing.id;run.finishedAt=new Date().toISOString();run.leaseUntil=null;if(job){job.status='completed';job.progress=100;job.finishedAt=run.finishedAt;job.error=null;job.result={status:'already_published',reportId:existing.id};}return {reportId:existing.id,status:'already_published'};}
      for(const finding of input.body.findings)for(const citation of finding.evidence){const fragment=state.materials.flatMap(m=>m.versions.flatMap(v=>v.fragments)).find(e=>e.id===citation.evidenceId);if(!fragment?.public)throw new Error(`Публичная публикация не разрешена для фрагмента ${citation.evidenceId}. Нужна разрешенная обезличенная копия.`);}
      const now=new Date().toISOString();
      const version=Math.max(0,...state.reportArchive.filter(r=>r.subject.type===input.subject.type&&r.subject.id===input.subject.id).map(r=>r.version))+1;
      const report:ReportVersion={id:randomUUID(),subject:input.subject,version,inputVersionIds:[...input.inputVersionIds].sort(),rulesVersion:input.rulesVersion,runnerVersion:input.body.runner_version,body:publicReport(input.body,state),generatedAt:input.body.generated_at,publishedAt:now,observationCutoffAt:input.body.observation_cutoff_at,authoredFixture:false,dataset:state.dataset};
      state.reportArchive.push(report);state.analysisBodies[report.id]={...input.body,coverage:{...input.body.coverage,gaps:report.body.coverage.gaps}};
      entity.report={status:'ready',lastError:null,report,history:[...entity.report.history,{id:report.id,version,publishedAt:now}]};
      if('updateStatus'in entity){
        const risk:RiskAssessment={id:randomUUID(),rulesVersion:input.risk.rulesVersion,score:input.risk.score,zone:input.risk.zone,factors:input.risk.factors.map(f=>({code:f.id,weight:f.weight,state:f.state==='not_confirmed'?'refuted':f.state,explanation:f.explanation,evidenceIds:f.evidence.map(e=>e.evidenceId)})),unknownCount:input.risk.unknownFactors.length,calculatedAt:now,scope:{projectId:entity.id,partIds:input.body.scope.partIds}};
        entity.risk=risk;entity.score=risk.score;entity.zone=risk.zone;entity.unknownCount=risk.unknownCount;entity.reportAt=now;entity.updateStatus='ready';entity.dataAvailability=input.body.coverage.extraction_complete&&risk.unknownCount===0?'sufficient':'partial';entity.highlights=[...report.body.concerns,...report.body.strengths,...report.body.unknowns.map(statement=>statement.text)].slice(0,3);entity.updatedAt=now;
        const signal=state.signals.find(s=>s.projectId===entity.id);const signalVersion={id:randomUUID(),version:signal?signal.versions.length+1:1,risk,reportVersionId:report.id,evidence:state.materials.flatMap(m=>m.versions.flatMap(v=>v.fragments)).filter(e=>input.inputVersionIds.includes(e.sourceVersionId)&&e.public),createdAt:now};
        if(signal){signal.versions.push(signalVersion);signal.currentVersionId=signalVersion.id;signal.status='new';}else state.signals.push({id:randomUUID(),projectId:entity.id,projectName:entity.name,partIds:input.body.scope.partIds,status:'new',currentVersionId:signalVersion.id,versions:[signalVersion],decisions:[],synthetic:false});
        const {report:currentReport,...snapshot}=entity;report.body.projectSnapshot=structuredClone(snapshot);
      }
      run.status='published';run.reportId=report.id;run.finishedAt=now;run.leaseUntil=null;if(job){job.status='completed';job.progress=100;job.finishedAt=now;job.costUsd=input.usage.costUsd;job.result={status:'published',reportId:report.id,usage:input.usage};}
      enqueueDependentsInState(state,input.subject,input.rulesVersion,job?.payload);
      return {reportId:report.id,status:'published'};
    },{scope:{subjects:[input.subject],expandSubjects:true,legalFor:input.subject,jobIds:[input.jobId],runId:input.runId}});
  },
  async failAnalysisJob(runId,status,error){
    if(!getConfig().demoMode)return failProductionAnalysisJob(runId,status,error);
    await mutateState(state=>{const run=state.runs.find(r=>r.id===runId);if(!run)throw new Error('Запуск анализа не найден');if(run.status==='published')return;run.status=status;run.error=error;run.finishedAt=new Date().toISOString();run.leaseUntil=null;const entity=run.subject.type==='project'?state.projects.find(p=>p.id===run.subject.id):run.subject.type==='company'?state.companies.find(c=>c.id===run.subject.id):state.materials.find(m=>m.id===run.subject.id);if(entity){entity.report.status=status==='needs_configuration'?'needs_configuration':'failed';entity.report.lastError=error.message;if('updateStatus'in entity)entity.updateStatus=entity.report.status;}const job=state.jobs.find(j=>j.id===run.jobId);if(job){job.error=`${error.code}: ${error.message}`;job.status=error.code==='dependency_missing'?'waiting':status==='needs_configuration'?'needs_configuration':'failed';}});
  },
  async enqueueDependentAnalysis(subject,_inputVersionIds,rulesVersion){
    await mutateState(state=>{enqueueDependentsInState(state,subject,rulesVersion);},{scope:{subjects:[subject]}});
  },
};

export const legalCorpusRepository={
  async upsertLegalChunks(chunks:LegalChunk[]):Promise<void>{
    await mutateState(state=>{
      for(const chunk of chunks){
        if(!chunk.id||!chunk.lawVersionId||!chunk.text)throw new Error('Неполный фрагмент правовой базы');
        const url=new URL(chunk.officialUrl);
        if(url.protocol!=='https:'||!['adilet.zan.kz','zan.gov.kz','law.gov.kz','www.zan.gov.kz'].includes(url.hostname)||url.username||url.password)throw new Error('Нужен официальный HTTPS-адрес правового акта');
        if(chunk.embedding&&(!chunk.embedding.length||chunk.embedding.some(v=>!Number.isFinite(v))))throw new Error('Неверный вектор правового фрагмента');
        const existing=state.lawChunks.find(c=>c.id===chunk.id);
        if(existing){const {retrievedAt:oldTime,...oldContent}=existing;const {retrievedAt:newTime,...newContent}=chunk;if(JSON.stringify(oldContent)!==JSON.stringify(newContent))throw new Error('Правовой фрагмент неизменяем. Создайте новую редакцию.');}
        else state.lawChunks.push(chunk);
      }
    },{scope:{lawChunkIds:chunks.map(chunk=>chunk.id)}});
  },
  async searchLegalChunks(input:{query:string;applicableAt:string;topics?:string[];limit?:number;embedding?:number[]}):Promise<LegalChunk[]>{
    const limit=Math.max(1,Math.min(50,input.limit||8));
    if(!getConfig().demoMode){
      const vector=input.embedding?.length?JSON.stringify(input.embedding):null;
      const result=await getPool().query<{payload:LegalChunk}>(`SELECT c.payload FROM legal_chunks c JOIN law_versions l ON l.id=c.law_version_id WHERE (l.valid_from IS NULL OR l.valid_from<=$2::date) AND (l.valid_to IS NULL OR l.valid_to>=$2::date) AND ($3::text[] IS NULL OR c.topics&&$3::text[]) AND (to_tsvector('simple',c.text_content) @@ plainto_tsquery('simple',$1) OR ($4::vector IS NOT NULL AND c.embedding IS NOT NULL AND vector_dims(c.embedding)=vector_dims($4::vector))) ORDER BY ts_rank_cd(to_tsvector('simple',c.text_content),plainto_tsquery('simple',$1)) DESC, CASE WHEN $4::vector IS NOT NULL AND c.embedding IS NOT NULL AND vector_dims(c.embedding)=vector_dims($4::vector) THEN c.embedding <=> $4::vector ELSE 2 END ASC LIMIT $5`,[input.query,input.applicableAt,input.topics?.length?input.topics:null,vector,limit]);
      return result.rows.map(row=>row.payload);
    }
    const tokens=input.query.toLocaleLowerCase('ru').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    return (await readState()).lawChunks.filter(c=>(!c.validFrom||c.validFrom<=input.applicableAt)&&(!c.validTo||c.validTo>=input.applicableAt)&&(!input.topics?.length||c.topics.some(t=>input.topics!.includes(t)))).map(chunk=>({chunk,rank:tokens.reduce((score,token)=>score+(chunk.text.toLocaleLowerCase('ru').includes(token)?1:0),0)})).filter(item=>item.rank>0).sort((a,b)=>b.rank-a.rank).slice(0,limit).map(item=>item.chunk);
  },
};
