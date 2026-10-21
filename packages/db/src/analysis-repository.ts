import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../connectors/src/hash.js';
import type { MaterialCapture, PageReviewResult, SocialProfilePromotionContext } from '../../connectors/src/page-review.js';
import { MAX_ARTICLE_QUOTATION_CHARACTERS } from '../../analysis-contracts/src/types.js';
import type { AnalysisContext, AnalysisJobClaim, AnalysisReport, AnalysisRepository, ArticleQuotationSelection, EvidenceCitation, EvidenceFragment, HomeportalRegistryCheck, LegalChunk, SourceReadingContext, SourceVersionInput, Subject } from '../../analysis-contracts/src/types.js';
import { articleQuotationSpan, validateEvidenceCitation, validateReport } from '../../analysis-contracts/src/validation.js';
import { REPORT_SCHEMA_VERSION, RULES_VERSION } from '../../analysis-contracts/src/types.js';
import { scoreRisk } from '../../analysis-contracts/src/scoring.js';
import { reportSchema } from '../../analysis-contracts/src/schema.js';
import { snapshotSourceFacts } from '../../analysis-contracts/src/structured-facts.js';
import { deriveVerifiedLegalBasisFactors } from '../../analysis-contracts/src/legal-basis-factors.js';
import { krishaHousingPageKind } from '../../analysis-contracts/src/offer-factors.js';
import type { Company, DurableJob, Material, MaterialVersion, Project, ReportBody, ReportVersion, RiskAssessment } from '../../domain/src/index.js';
import { getConfig } from '../../config/src/index.js';
import { UNKNOWN_DATE } from '../../domain/src/demo.js';
import { createJobInState, enqueueAnalysisInState } from './queue.js';
import { mutateState, readState, type StoredAnalysisRun, type StoreState } from './state.js';
import { getPool } from './client.js';
import { failProductionAnalysisJob, saveProductionAnalysisStage } from './analysis-lifecycle.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { loadSourceReading } from './analysis-input.js';
import { articleQuotationPolicy, quotationPublicationSize } from './publication.js';
import { storage } from './storage.js';
import { calendarAssessmentDay, refreshOverdueFactsInState } from './overdue-facts.js';
import { currentSocialProfilePromotion, readArchivedMaterialReview } from './ingest.js';
import { deriveSelectedCollectiveAppealEvidence } from './collective-appeal-risk-facts.js';
import { deriveSelectedProgressFactors } from './progress-risk-facts.js';
import { deriveSelectedOfferFactors } from './offer-facts.js';
import { deriveSelectedStandstillFactors } from './standstill-risk-facts.js';
import { nativeAdPublisherEvidence } from './native-ad-reading.js';
import { isHomeportalRegistryMaterial, snapshotHomeportalRegistryChecks } from './homeportal-registry.js';
import { filterNativeAdImageQuotationFragments, hasNativeAdImageQuotationPurpose, readPublicNativeAdImageQuotations, type NativeAdImageOcrReading } from './image-repository.js';
import { enqueueProjectOverviewInState } from './project-overview.js';

function analysisMaterialContentHash(version: MaterialVersion): string {
  return createHash('sha256').update(`${version.significantHash}:${version.extractionVersion}:${version.id}`).digest('hex');
}

function companyParticipates(project: Project, company: Company | undefined): boolean {
  return !!company && project.participants.some(participant => participant.confirmed && company.relations.some(relation => relation.confirmed && relation.legalEntityId === participant.legalEntityId));
}

export function companyLinkSupportsProject(state: StoreState, project: Project, link: Material['links'][number]): boolean {
  if (!link.confirmed || link.subject.type !== 'company') return false;
  const company = state.companies.find(company => company.id === link.subject.id);
  if (!company) return false;
  if (link.legalEntityId) return company.relations.some(relation => relation.confirmed && relation.legalEntityId === link.legalEntityId)
    && project.participants.some(participant => participant.confirmed && participant.legalEntityId === link.legalEntityId);
  const relations = company.relations.filter(relation => relation.confirmed);
  return relations.length > 0 && relations.every(relation => project.participants.some(participant => participant.confirmed && participant.legalEntityId === relation.legalEntityId));
}

/** Retain historical bindings in storage, but do not let retired cards broaden current evidence scope. */
export function materialWithActiveProjectLinks(state: StoreState, material: Material): Material {
  const links = material.links.filter(link => link.subject.type !== 'project'
    || !state.projects.some(project => project.id === link.subject.id && (project.archivedAt || project.redirectedTo)));
  return links.length === material.links.length ? material : { ...material, links };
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
  if (material.metadata.projectLocationScope === 'project_media_only' || version.metadata?.projectLocationScope === 'project_media_only') return false;
  return material.rights === 'public' && version.fragments.some(fragment => fragment.public) && !!source
    && material.metadata.aiUsePermitted !== false && mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })
    && (!version.metadata?.analysisInput || source.config.aiUse === true);
}
const riskEvidenceByContext = new WeakMap<AnalysisContext, EvidenceFragment[]>();
const riskSourceVersionsByContext = new WeakMap<AnalysisContext, SourceVersionInput[]>();
async function selectedSocialPromotion(state:StoreState,material:Material,version:MaterialVersion,source:SourceVersionInput):
  Promise<{socialReview?:{capture:MaterialCapture;review:PageReviewResult};socialProfilePromotion?:SocialProfilePromotionContext}>{
  if(material.kind!=='advertisement'||!version.metadata?.pageReview
    ||(!version.metadata.socialPromotionProof&&version.metadata.linkRelation!=='instagram_post'))return {};
  try{
    const archived=await readArchivedMaterialReview(version.metadata.pageReview);
    if(archived.capture.origin.rawHash!==version.rawHash||archived.capture.origin.sourceUrl!==source.sourceUrl)return {};
    const project=state.projects.find(candidate=>candidate.id===source.scope.projectId);
    const socialProfilePromotion=project?await currentSocialProfilePromotion(state,material,version,{metadata:version.metadata},archived.capture,archived.review,{
      projectId:project.id,projectName:project.name,projectAliases:project.formerNames,city:project.city,address:project.address,
    }):undefined;
    return {socialReview:{capture:archived.capture,review:archived.review},...(socialProfilePromotion?{socialProfilePromotion}:{})};
  }catch{return {};}
}

export async function contextFromState(state: StoreState,subject:Subject,requested?:string[],registrySelection?:HomeportalRegistryCheck[],
  preparedSourceVersions?:SourceVersionInput[]):Promise<AnalysisContext> {
  const project=subject.type==='project'?state.projects.find(p=>p.id===subject.id):null;
  const company=subject.type==='company'?state.companies.find(c=>c.id===subject.id):null;
  const storedMaterial=subject.type==='material'?state.materials.find(m=>m.id===subject.id):null;
  const material=storedMaterial?materialWithActiveProjectLinks(state,storedMaterial):null;
  if(!project&&!company&&!material)throw new Error('Субъект анализа не найден');
  if(material&&isHomeportalRegistryMaterial(material,state.sources.find(source=>source.id===material.sourceId)))throw new Error('Служебная проверка реестра не является материалом для модельного анализа.');
  const linkedMaterials=relevantMaterials(state,subject).map(material=>materialWithActiveProjectLinks(state,material));
  const requestedIds=requested?.length?new Set(requested):null;
  const preparedById=preparedSourceVersions?new Map(preparedSourceVersions.map(source=>[source.id,source])):null;
  if(preparedById&&(!requestedIds||preparedById.size!==preparedSourceVersions!.length||
    preparedSourceVersions!.some(source=>!requestedIds.has(source.id))))throw new Error('Подготовленный снимок версий не совпадает с запросом анализа');
  const versions=linkedMaterials.filter(material=>!isHomeportalRegistryMaterial(material,state.sources.find(source=>source.id===material.sourceId))).flatMap(m=>{
    const current=m.versions.find(v=>v.id===m.currentVersionId);
    if(!requestedIds)return current?[{m,v:current}]:[];
    if(preparedById)return m.versions.filter(v=>!v.metadata?.publicQuotation&&requestedIds.has(v.sourceVersionId)&&
      preparedById.get(v.sourceVersionId)?.materialId===m.id&&preparedById.get(v.sourceVersionId)?.contentHash===analysisMaterialContentHash(v))
      .map(v=>({m,v}));
    const versions=m.versions.filter(v=>requestedIds.has(v.sourceVersionId)&&!v.metadata?.publicQuotation);
    const latest=new Map<string,typeof versions[number]>();for(const version of versions)latest.set(version.sourceVersionId,version);
    if(current&&requestedIds.has(current.sourceVersionId))latest.set(current.sourceVersionId,current);
    return [...latest.values()].map(v=>({m,v}));
  });
  if(requestedIds){const actual=new Set(versions.map(({v})=>v.sourceVersionId));for(const id of requestedIds)if(!actual.has(id))throw new Error(`Версия ${id} не относится к субъекту или не найдена`);}
  // Model/report context remains publication-admitted; project risk also reads exact retained metadata-only captures internally.
  const selected=subject.type==='material'?versions:versions.filter(({m,v})=>mayAnalyzeMaterialVersion(state,m,v));
  const riskSelected=subject.type==='project'
    ? [...selected,...versions.filter(({m,v})=>m.rights==='metadata_only'&&v.fragments.some(fragment=>!fragment.public
      &&fragment.materialId===m.id&&fragment.sourceVersionId===v.sourceVersionId&&fragment.extractionVersion===v.extractionVersion)
      &&!selected.some(item=>item.m.id===m.id&&item.v.id===v.id))]
    : selected;
  const materials=subject.type==='material'?linkedMaterials:linkedMaterials.filter(m=>selected.some(item=>item.m.id===m.id));
  const imageQuotations=new Map<string,Map<string,NativeAdImageOcrReading[]>>();
  for(const m of materials){
    const imageVersions=selected.filter(item=>item.m.id===m.id&&hasNativeAdImageQuotationPurpose(item.v)).map(item=>item.v);
    if(imageVersions.length)imageQuotations.set(m.id,await readPublicNativeAdImageQuotations(m,imageVersions));
  }
  for(const {m,v} of selected){
    const source=state.sources.find(item=>item.id===m.sourceId);
    if(!source||m.metadata.aiUsePermitted===false||!mayUseMaterialInAi(source,{...m.metadata,...v.metadata})||(v.metadata?.analysisInput&&source.config.aiUse!==true))throw new Error(`Передача материала ${m.id} в ИИ не разрешена условиями источника.`);
  }
  const projectIds=project?[project.id]:company?state.projects.filter(project=>!project.redirectedTo&&(project.companyId===company.id||companyParticipates(project,company))).map(project=>project.id):
    material!.metadata.projectLocationScope==='project_media_only'?[]:material!.links.filter(link=>link.confirmed&&link.subject.type==='project').map(link=>link.subject.id);
  const involved=state.projects.filter(p=>projectIds.includes(p.id));
  const rejected=new Set(state.audit.flatMap(entry=>{
    if(entry.action!=='reject_material_risk_basis'||entry.subjectType!=='material')return [];
    const decision=entry.after as {projectId?:unknown;versionId?:unknown;sourceVersionId?:unknown;extractionVersion?:unknown;factor?:unknown;evidenceIds?:unknown};
    return decision.projectId===project?.id&&typeof decision.versionId==='string'&&typeof decision.sourceVersionId==='string'&&typeof decision.extractionVersion==='string'&&typeof decision.factor==='string'&&Array.isArray(decision.evidenceIds)
      ?decision.evidenceIds.filter((id):id is string=>typeof id==='string').map(evidenceId=>`${entry.subjectId}\u0000${decision.versionId}\u0000${decision.sourceVersionId}\u0000${decision.extractionVersion}\u0000${decision.factor}\u0000${evidenceId}`):[];
  }));
  const withoutRejectedEvidence=<T extends {factor:string;evidence:EvidenceCitation[]}>(fact:T):T|null=>{
    const kept=fact.evidence.filter(citation=>{
      const fragment=evidence.find(item=>item.id===citation.evidenceId);
      const version=fragment&&materials.find(item=>item.id===fragment.materialId)?.versions.find(item=>item.sourceVersionId===citation.sourceVersionId&&item.extractionVersion===fragment.extractionVersion);
      return !fragment||!version||!rejected.has(`${fragment.materialId}\u0000${version.id}\u0000${citation.sourceVersionId}\u0000${fragment.extractionVersion}\u0000${fact.factor}\u0000${citation.evidenceId}`);
    });
    return kept.length?{...fact,evidence:kept}:null;
  };
  const filterRejectedFacts=<T extends {factor:string;evidence:EvidenceCitation[]}>(facts:T[])=>facts.flatMap(fact=>{const kept=withoutRejectedEvidence(fact);return kept?[kept]:[];});
  const projects=involved.filter(p=>p.identityStatus==='confirmed'&&!p.redirectedTo).map(({id,name,city,formerNames,parts})=>({id,name,city,formerNames:[...formerNames].sort(),parts:parts.map(part=>({id:part.id,name:part.name})).sort((a,b)=>a.id.localeCompare(b.id))})).sort((a,b)=>a.id.localeCompare(b.id));
  const legalIds=company?company.relations.filter(relation=>relation.confirmed).map(relation=>relation.legalEntityId):[
    ...involved.flatMap(project=>project.participants.filter(participant=>participant.confirmed).map(participant=>participant.legalEntityId)),
    ...(material?material.links.filter(link=>link.confirmed).flatMap(link=>link.legalEntityId?[link.legalEntityId]:link.subject.type==='company'?state.companies.find(company=>company.id===link.subject.id)?.relations.filter(relation=>relation.confirmed).map(relation=>relation.legalEntityId)??[]:[]):[]),
  ];
  const bins=state.companies.flatMap(c=>c.legalEntities).filter(e=>legalIds.includes(e.id)).map(e=>e.bin);
  const scope={projectId:project?.id||(projectIds.length===1?projectIds[0]!:null),partIds:material?[...new Set(material.links.filter(l=>l.confirmed).flatMap(l=>l.partIds))]:involved.flatMap(p=>p.parts.map(part=>part.id)),companyBins:[...new Set(bins)]};
  const makeSourceVersion=({m,v}:typeof versions[number]):SourceVersionInput=>{
    const record=state.sourceVersions.find(s=>s.id===v.sourceVersionId);
    const mediaOnly=m.metadata.projectLocationScope==='project_media_only'||v.metadata?.projectLocationScope==='project_media_only';
    const links=m.links.filter(l=>l.confirmed&&!mediaOnly);
    const linkedProjects=links.filter(l=>l.subject.type==='project').map(l=>l.subject.id);
    const linkedCompanyIds=state.companies.filter(company=>state.projects.some(project=>linkedProjects.includes(project.id)&&(project.companyId===company.id||companyParticipates(project,company)))).map(company=>company.id);
    const subjects:Subject[]=[{type:'material',id:m.id},...links.map(link=>link.subject),...linkedCompanyIds.map(id=>({type:'company' as const,id})),...(project&&links.some(link=>companyLinkSupportsProject(state,project,link))?[{type:'project' as const,id:project.id}]:[])];
    const partIds=[...new Set(links.flatMap(l=>l.partIds))];
    // A manual import's internal identity is not an original publication URL.
    const sourceUrl=m.url===null&&record?.metadata.manual===true&&record.sourceId===m.sourceId&&record.url===`import:${m.id}`?null:record?.url??m.url;
    return {id:v.sourceVersionId,materialId:m.id,contentHash:analysisMaterialContentHash(v),fetchedAt:v.fetchedAt,issuedAt:v.sourceCreatedAt.value,eventAt:typeof v.metadata?.eventAt==='string'?v.metadata.eventAt:typeof record?.metadata.eventAt==='string'?record.metadata.eventAt:null,publishedAt:v.publishedAt.value,mediaType:record?.contentType??v.contentType,sourceUrl,extractionStatus:v.extractionStatus==='ready'?'ready':v.extractionStatus==='partial'?'partial':v.extractionStatus==='needs_ocr'?'needs_ocr':'unavailable',identityStatus:subject.type==='material'||links.length&&involved.every(p=>p.identityStatus==='confirmed')?'verified':'uncertain',subjects,scope:{projectId:linkedProjects.length===1?linkedProjects[0]!:null,partIds,companyBins:[...new Set(links.map(l=>l.legalEntityId).filter((id):id is string=>!!id).flatMap(id=>state.companies.flatMap(c=>c.legalEntities).filter(e=>e.id===id).map(e=>e.bin)))]},kind:m.kind};
  };
  const sourceVersions:SourceVersionInput[]=selected.map(makeSourceVersion);
  const riskSourceVersions:SourceVersionInput[]=riskSelected.map(makeSourceVersion);
  const readingContexts=(await Promise.all(selected.map(async ({m,v})=>{
    const reading=await loadSourceReading(m.id,v,sourceVersions.find(source=>source.id===v.sourceVersionId)?.sourceUrl??null);
    if(reading)reading.quotationPolicy=articleQuotationPolicy(state.sources.find(source=>source.id===m.sourceId)!,m,v,reading);
    return reading;
  }))).filter((reading):reading is SourceReadingContext=>reading!==null);
  const evidence:EvidenceFragment[]=selected.flatMap(({m,v})=>{
    const reading=readingContexts.find(reading=>reading.materialVersionId===v.id);
    const supplements=reading?.quotationPolicy?m.versions.filter(candidate=>{
      const binding=candidate.metadata?.publicQuotation;
      if(!binding||typeof binding!=='object'||!('materialVersionId'in binding)||binding.materialVersionId!==reading.materialVersionId
        ||!('sourceVersionId'in binding)||binding.sourceVersionId!==reading.sourceVersionId||!('contentHash'in binding)||binding.contentHash!==reading.contentHash
        ||!('extractionVersion'in binding)||binding.extractionVersion!==reading.extractionVersion)return false;
      if(candidate.sourceVersionId!==v.sourceVersionId||candidate.rawHash!==v.rawHash||candidate.significantHash!==v.significantHash)
        throw new Error('Версия публичной цитаты не соответствует сохранённому оригиналу');
      for(const fragment of candidate.fragments.filter(fragment=>fragment.public)){
        const span=articleQuotationSpan({materialId:m.id,materialVersionId:v.id,sourceVersionId:v.sourceVersionId,
          extractionVersion:reading.extractionVersion,contentHash:reading.contentHash,quote:fragment.text},reading,scope.companyBins);
        if(fragment.sourceVersionId!==v.sourceVersionId||fragment.extractionVersion!==candidate.extractionVersion||fragment.locator!==`text:offset:${span.start}-${span.end}`)
          throw new Error('Публичная цитата не соответствует точному диапазону сохранённой статьи');
      }
      return true;
    }):[];
    const nativePublisher = nativeAdPublisherEvidence(m,v,reading);
    return [...[v,...supplements].flatMap(version=>filterNativeAdImageQuotationFragments(version,imageQuotations.get(m.id)?.get(version.id)??[])
      .filter(fragment=>fragment.public).map(fragment=>({
        ...fragment,attribution:fragment.attribution??reading?.quotationPolicy?.attribution,
      }))),...(nativePublisher?[nativePublisher]:[])];
  });
  const riskEvidence:EvidenceFragment[]=[...evidence,...riskSelected.filter(({m,v})=>!selected.some(item=>item.m.id===m.id&&item.v.id===v.id))
    .flatMap(({m,v})=>v.fragments.filter(fragment=>fragment.materialId===m.id&&fragment.sourceVersionId===v.sourceVersionId
      &&fragment.extractionVersion===v.extractionVersion))];
  const versionIds=new Set(sourceVersions.map(v=>v.id));
  const imageEvidenceIds=new Set(linkedMaterials.flatMap(material=>material.versions.flatMap(version=>version.fragments
    .filter(fragment=>fragment.locator?.startsWith('public-native-ad-image-quotation:')).map(fragment=>fragment.id))));
  const eligibleReport=(report:AnalysisReport)=>(subject.type==='material'||report.source_versions.every(id=>versionIds.has(id))&&[...report.findings,...report.source_facts??[]].every(item=>item.evidence.every(citation=>evidence.some(fragment=>fragment.id===citation.evidenceId))))
    &&[...report.findings,...report.source_facts??[]].every(item=>item.evidence.every(citation=>!imageEvidenceIds.has(citation.evidenceId)||evidence.some(fragment=>fragment.id===citation.evidenceId)));
  const matchesCapture=(reportId:string,materialId:string):boolean=>{
    const run=state.runs.find(run=>run.reportId===reportId&&run.status==='published');
    const prepared=run?.stages.prepared as {context?:{sourceVersions?:SourceVersionInput[]}}|undefined;
    const snapshot=(run?.stages.__sourceVersions as SourceVersionInput[]|undefined) ?? prepared?.context?.sourceVersions;
    return !!snapshot&&sourceVersions.filter(version=>version.materialId===materialId).every(version=>
      snapshot.some(previous=>previous.id===version.id&&previous.materialId===materialId&&previous.contentHash===version.contentHash));
  };
  const entity=project||company||material!;
  const previous=entity.report.report?state.analysisBodies[entity.report.report.id]||null:null;
  const previousReport=previous&&eligibleReport(previous)?previous:null;
  const materialReports=materials.flatMap(m=>{
    const current=m.report.report?state.analysisBodies[m.report.report.id]:undefined;
    if(current&&eligibleReport(current)&&matchesCapture(m.report.report!.id,m.id))return [current];
    // A restored extraction can reuse its exact published evidence without waiting for another material run.
    for(let index=m.report.history.length-1;index>=0;index--){
      const previous=state.analysisBodies[m.report.history[index]!.id];
      if(previous&&eligibleReport(previous)&&matchesCapture(m.report.history[index]!.id,m.id))return [previous];
    }
    return [];
  });
  const candidates=state.riskFacts.flatMap(row=>{
    if(!(row.subject.type===subject.type&&row.subject.id===subject.id||row.subject.type==='material'&&materials.some(m=>m.id===row.subject.id))||!row.sourceVersionIds.every(id=>versionIds.has(id))||!row.fact.evidence.every(citation=>evidence.some(fragment=>fragment.id===citation.evidenceId)))return [];
    const fact=withoutRejectedEvidence(row.fact);return fact?[{...row,fact}]:[];
  }).sort((a,b)=>Number(b.fact.verifiedBy==='human')-Number(a.fact.verifiedBy==='human')||Number(b.fact.state==='confirmed')-Number(a.fact.state==='confirmed')||a.id.localeCompare(b.id));
  const factors=new Map<string,(typeof candidates)[number]['fact']>();for(const row of candidates)if(!factors.has(row.fact.factor))factors.set(row.fact.factor,row.fact);
  // Automatic R1 is re-evaluated against all selected counterevidence, not kept merely because it once confirmed.
  if (factors.get('R1')?.verifiedBy === 'deterministic') factors.delete('R1');
  const calendarChecks = candidates.flatMap(row => {
    const day = row.fact.factor === 'R6' && row.fact.verifiedBy === 'deterministic'
      && row.fact.details?.verificationMethod === 'verified_calendar_overdue_v1' ? row.fact.details.asOf : null;
    return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? [new Date(`${day}T00:00:00+05:00`).toISOString()] : [];
  });
  // Query receipts establish machine registry coverage, not confirmed source identity or legal evidence.
  const registryMaterials=subject.type==='project'?state.materials.filter(material=>!material.metadata.supersededByMaterialId
    &&(linkedMaterials.includes(material)||isHomeportalRegistryMaterial(material,state.sources.find(source=>source.id===material.sourceId)))):[];
  const registryChecks=subject.type==='project'?await snapshotHomeportalRegistryChecks({projects:involved,materials:registryMaterials,selected,
    sourceVersions:state.sourceVersions,sources:state.sources,selection:registrySelection}):[];
  const cutoff=[...sourceVersions.map(v=>v.fetchedAt),...calendarChecks,...registryChecks.flatMap(check=>check.checkedAt?[check.checkedAt]:[])].sort().at(-1)||new Date().toISOString();
  const sourceFacts=selected.flatMap(({m,v})=>{
    const source=sourceVersions.find(source=>source.id===v.sourceVersionId&&source.materialId===m.id);
    if(m.rights!=='public'||source?.identityStatus!=='verified')return [];
    return snapshotSourceFacts({sourceId:m.sourceId,materialId:m.id,materialVersionId:v.id,sourceVersionId:v.sourceVersionId,
      contentType:v.contentType,extractionVersion:v.extractionVersion,text:v.text,metadata:v.metadata,
      scope:source.scope,evidence,companyBins:scope.companyBins});
  });
  const riskSourceFacts=riskSelected.flatMap(({m,v})=>{
    const source=riskSourceVersions.find(source=>source.id===v.sourceVersionId&&source.materialId===m.id);
    if(!['public','metadata_only'].includes(m.rights)||source?.identityStatus!=='verified')return [];
    return snapshotSourceFacts({sourceId:m.sourceId,materialId:m.id,materialVersionId:v.id,sourceVersionId:v.sourceVersionId,
      contentType:v.contentType,extractionVersion:v.extractionVersion,text:v.text,metadata:v.metadata,
      scope:source.scope,evidence:riskEvidence,companyBins:scope.companyBins});
  });
  // Derived legal facts use the complete selected snapshot, never an ingestion transaction's partial state.
  for (const boundProject of involved.filter(item => scope.projectId === item.id && item.identityStatus === 'confirmed' && !item.redirectedTo)) {
    const captures = selected.flatMap(({m,v}) => {
      const version = sourceVersions.find(item => item.id === v.sourceVersionId && item.materialId === m.id);
      if (!version || version.identityStatus !== 'verified' || version.scope.projectId !== boundProject.id) return [];
      return [{sourceId:m.sourceId,version,extractionVersion:v.extractionVersion,
        fragments:evidence.filter(fragment => fragment.materialId === m.id && fragment.sourceVersionId === v.sourceVersionId),metadata:v.metadata ?? {}}];
    });
    const derived = deriveVerifiedLegalBasisFactors({bindingVerified:true,
      scope:{projectId:boundProject.id,partIds:subject.type === 'material' ? scope.partIds : [],companyBins:scope.companyBins},
      assessmentAt:calendarAssessmentDay(new Date(cutoff)),target:{name:boundProject.name,aliases:boundProject.formerNames,
        city:boundProject.city,address:boundProject.address,parts:boundProject.parts.map(part => ({id:part.id,name:part.name}))},captures});
    for (const fact of filterRejectedFacts(derived)) if (factors.get(fact.factor)?.verifiedBy !== 'human') factors.set(fact.factor,fact);
  }
  const selectedCaptures = (await Promise.all(selected.map(async ({m,v}) => {
    const source = sourceVersions.find(source => source.id === v.sourceVersionId && source.materialId === m.id);
    if (!source) return [];
    const socialPromotion=await selectedSocialPromotion(state,m,v,source);
    return [{material:m,version:v,source,...socialPromotion}];
  }))).flat();
  const riskOnlyCaptures=(await Promise.all(riskSelected.filter(({m,v})=>!selected.some(item=>item.m.id===m.id&&item.v.id===v.id))
    .map(async ({m,v})=>{
      const source=riskSourceVersions.find(source=>source.id===v.sourceVersionId&&source.materialId===m.id);
      if(!source)return [];
      const socialPromotion=await selectedSocialPromotion(state,m,v,source);
      return [{material:m,version:v,source,...socialPromotion}];
    }))).flat();
  // Retain only the micro reader's exact-capture advertising classification, not its old stage conclusion.
  // The selected-offer path below independently re-derives stage and checks commissioning conflicts.
  const riskVersionIds = new Set(riskSourceVersions.map(version => version.id));
  const advertisingFacts = state.riskFacts.flatMap(row => {
    if (!(row.subject.type === subject.type && row.subject.id === subject.id)
      || row.fact.factor !== 'R3' || row.fact.details?.verificationMethod !== 'micro_selected_advertising_stage_v1'
      || !row.sourceVersionIds.every(id => riskVersionIds.has(id))
      || !row.fact.evidence.every(citation => validateEvidenceCitation(citation, riskEvidence) === null)) return [];
    if (row.fact.evidence.some(citation => {
      const fragment = riskEvidence.find(fragment => fragment.id === citation.evidenceId)!;
      const selected = riskSelected.find(({ m, v }) => m.id === fragment.materialId && v.sourceVersionId === citation.sourceVersionId
        && v.extractionVersion === fragment.extractionVersion);
      return !selected || rejected.has(`${fragment.materialId}\u0000${selected.v.id}\u0000${citation.sourceVersionId}\u0000${fragment.extractionVersion}\u0000R3\u0000${citation.evidenceId}`);
    })) return [];
    return [row.fact];
  });
  const selectedOfferFacts=filterRejectedFacts(deriveSelectedOfferFactors({selected:[...selectedCaptures,...riskOnlyCaptures],projects:involved,evidence:riskEvidence,sourceFacts:riskSourceFacts,readingContexts,materialReports,advertisingFacts}));
  for (const factor of ['R2', 'R3']) {
    const current = factors.get(factor);
    if (!current) continue;
    if (current.verifiedBy === 'deterministic') { factors.delete(factor); continue; }
    if (current.state !== 'confirmed') continue; // A human's negative decision is not overturned by automatic reclassification.
    // Stage or unrelated citations cannot rescue an old catalogue-as-ad interpretation.
    const citesHousingPage=current.evidence.some(citation=>{
      const fragment=evidence.find(fragment=>fragment.id===citation.evidenceId);
      const material=fragment&&materials.find(material=>material.id===fragment.materialId);
      return material&&krishaHousingPageKind(material.url);
    });
    if (citesHousingPage) {
      const offer=selectedOfferFacts.find(fact=>fact.factor===factor)?.evidence[0];
      if (!offer||!current.evidence.some(citation=>citation.evidenceId===offer.evidenceId&&citation.sourceVersionId===offer.sourceVersionId
        &&citation.start===offer.start&&citation.end===offer.end&&citation.quote===offer.quote))factors.delete(factor);
    }
  }
  for (const fact of selectedOfferFacts) {
    if (factors.get(fact.factor)?.verifiedBy !== 'human') factors.set(fact.factor,fact);
  }
  const appeals = deriveSelectedCollectiveAppealEvidence({selected:selectedCaptures,projects:involved,readingContexts,evidence});
  if (factors.get('R4')?.verifiedBy === 'deterministic') factors.delete('R4');
  for (const fact of filterRejectedFacts(appeals.facts)) if (factors.get(fact.factor)?.verifiedBy !== 'human') factors.set(fact.factor,fact);
  if (factors.get('R5')?.verifiedBy === 'deterministic') factors.delete('R5');
  for (const fact of filterRejectedFacts(deriveSelectedProgressFactors({selected:selectedCaptures,evidence,observationCutoffAt:cutoff}))) {
    if (factors.get(fact.factor)?.verifiedBy !== 'human') factors.set(fact.factor,fact);
  }
  if (factors.get('R6')?.verifiedBy === 'deterministic' && factors.get('R6')?.details?.verificationMethod === 'selected_documented_standstill_v1') factors.delete('R6');
  const standstill = filterRejectedFacts(deriveSelectedStandstillFactors({ selected: [...selectedCaptures, ...riskOnlyCaptures], projects: involved, materialReports,
    evidence: riskEvidence, sourceFacts: riskSourceFacts, readingContexts, observationCutoffAt: cutoff }));
  if (factors.get('R6')?.verifiedBy !== 'human' && standstill.length) factors.set('R6', standstill[0]!);
  const riskFacts=[...factors.values()];
  const context:AnalysisContext={subject,scope,projects,sourceVersions,materials:materials.map(m=>({id:m.id,title:selected.find(item=>item.m.id===m.id)?.v.title??m.title,kind:krishaHousingPageKind(m.url)==='catalogue'?'official_notice':m.kind,sourceVersionIds:sourceVersions.filter(v=>v.materialId===m.id).map(v=>v.id),projectIds:m.links.filter(l=>l.confirmed&&l.subject.type==='project'&&projectIds.includes(l.subject.id)).map(l=>l.subject.id),companyIds:[...new Set([...m.links.filter(l=>l.confirmed&&l.subject.type==='company').map(l=>l.subject.id),...state.projects.filter(p=>m.links.some(l=>l.confirmed&&l.subject.type==='project'&&l.subject.id===p.id)&&p.companyId).map(p=>p.companyId!)])]})),evidence,sourceFacts,registryChecks,readingContexts,riskQuotationSelections:appeals.selections,legalChunks:state.lawChunks,previousReport,materialReports,riskFacts,observationCutoffAt:cutoff};
  riskEvidenceByContext.set(context,riskEvidence);
  riskSourceVersionsByContext.set(context,riskSourceVersions);
  return context;
}

function fingerprint(context:AnalysisContext):string {
  return createHash('sha256').update(canonicalJson({
    scope:context.scope,
    projects:context.projects.map(p=>[p.id,p.name,p.city,[...(p.formerNames??[])].sort(),[...(p.parts??[])].sort((a,b)=>a.id.localeCompare(b.id))]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
    versions:context.sourceVersions.map(v=>[v.id,v.contentHash,v.identityStatus,v.scope,[...new Set(v.subjects.map(subject=>`${subject.type}:${subject.id}`))].sort()]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
    evidence:context.evidence.filter(fragment=>fragment.origin!=='article_quotation').map(fragment=>[fragment.id,fragment.extractionVersion]).sort((a,b)=>a[0]!.localeCompare(b[0]!)),
    sourceFacts:context.sourceFacts,readings:context.readingContexts.map(reading=>[reading.materialVersionId,reading.sourceVersionId,reading.extractionVersion,reading.contentHash]).sort((a,b)=>a[0]!.localeCompare(b[0]!)),
    registryChecks:context.registryChecks,
    legal:context.legalChunks.map(c=>[c.id,c.contentHash,c.validFrom,c.validTo]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
    riskQuotationSelections:context.riskQuotationSelections??[],
    // Exact deterministic R4 depends on the stable selected plan, not on whether its public admission ran yet.
    risk:context.riskFacts.filter(fact=>!(fact.factor==='R4'&&fact.verifiedBy==='deterministic'&&fact.details?.verificationMethod==='literal_collective_fundraising_appeal_v1')),
  })).digest('hex');
}

async function enqueueDependentsInState(state:StoreState,subject:Subject,rulesVersion:string,triggerPayload:Record<string,unknown>={}):Promise<void> {
  if(subject.type!=='material')return;
  const material=state.materials.find(m=>m.id===subject.id);
  if(!material)return;
  const projects=state.projects.filter(project=>!project.redirectedTo&&relevantMaterials(state,{type:'project',id:project.id}).some(item=>item.id===material.id));
  const companyIds=new Set(material.links.filter(link=>link.confirmed&&link.subject.type==='company').map(link=>link.subject.id));
  for(const project of projects)for(const company of state.companies){
    if(project.companyId===company.id||companyParticipates(project,company))companyIds.add(company.id);
  }
  const inherited=triggerPayload.critical===true?{critical:true,...(typeof triggerPayload.researchRequestId==='string'?{researchRequestId:triggerPayload.researchRequestId}:{})}:{};
  for(const id of companyIds)await enqueueAggregateInState(state,{type:'company',id},rulesVersion,material.report.report?.id??'manual',inherited);
}

/** A publication is readiness evidence; a completed/prepared job alone never is. */
async function enqueueAggregateInState(state:StoreState,subject:Subject,rulesVersion:string,trigger:string,inherited:Record<string,unknown>):Promise<DurableJob>{
  const context=await contextFromState(state,subject);
  const dependencies:string[]=[];
  let ready=true;
  for(const material of context.materials){
    const versions=context.sourceVersions.filter(version=>version.materialId===material.id).map(version=>version.id).sort();
    if(context.materialReports.some(report=>report.subject.type==='material'&&report.subject.id===material.id
      &&JSON.stringify([...report.source_versions].sort())===JSON.stringify(versions)))continue;
    ready=false;
    const candidates=state.jobs.filter(job=>job.kind==='analysis'&&job.subject?.type==='material'&&job.subject.id===material.id
      &&JSON.stringify(job.inputVersionIds)===JSON.stringify(versions)&&job.status!=='completed');
    const prerequisite=candidates.find(job=>!job.cancelRequested&&['queued','running'].includes(job.status))
      ?? candidates.at(-1) ?? enqueueAnalysisInState(state,{type:'material',id:material.id},versions,{immediate:true,rulesVersion});
    // Existing leaf owners retain their cancellation, attempt and priority decisions.
    if(!candidates.includes(prerequisite))Object.assign(prerequisite.payload,inherited);
    dependencies.push(prerequisite.id);
  }
  const specification={subject,trigger,rulesVersion,analysisVersion:getConfig().analysisVersion,fingerprint:fingerprint(context)};
  let key=createHash('sha256').update(JSON.stringify(specification)).digest('hex');
  let previous=state.jobs.find(job=>job.idempotencyKey===`dependent-${key}`);
  while(previous?.status==='cancelled'&&typeof previous.payload.supersededByJobId==='string'){
    key=createHash('sha256').update(JSON.stringify({...specification,replacesJobId:previous.id})).digest('hex');
    previous=state.jobs.find(job=>job.idempotencyKey===`dependent-${key}`);
  }
  const job=createJobInState(state,{kind:'analysis',key:`dependent-${key}`,subject,
    inputVersionIds:context.sourceVersions.map(version=>version.id),dependencies,
    payload:{rulesVersion,analysisVersion:getConfig().analysisVersion,triggerReportId:trigger,...inherited}});
  Object.assign(job.payload,inherited);
  if(job.cancelRequested)return job;
  for(const old of state.jobs)if(old.id!==job.id&&old.kind==='analysis'&&old.subject?.type===subject.type&&old.subject.id===subject.id&&old.status==='waiting'){
    Object.assign(job.payload,old.payload.critical===true?{critical:true,...(typeof old.payload.researchRequestId==='string'?{researchRequestId:old.payload.researchRequestId}:{})}:{});
    old.status='cancelled';old.cancelRequested=true;old.payload.supersededByJobId=job.id;
    old.error='Заменено задачей по новой опубликованной версии';
  }
  if(['queued','waiting'].includes(job.status)){
    job.dependencies=dependencies;job.status=ready?'queued':'waiting';job.error=null;job.finishedAt=null;
    job.nextRunAt=new Date().toISOString();
  }
  return job;
}

function publicReport(body:AnalysisReport,state:StoreState):ReportBody {
  const statements=(values:{text:string}[])=>values.map(value=>value.text);
  const findings:ReportBody['findings']=body.findings.map(finding=>({
    id:finding.id,kind:finding.type==='analysis_inference'?'analysis':finding.type==='uncertainty'?'unknown':finding.type,
    text:finding.title,explanation:finding.explanation,subject:finding.subject,projectId:finding.scope.projectId,partIds:finding.scope.partIds,
    eventDate:finding.event_at?{value:finding.event_at,precision:finding.event_at.includes('T')?'instant':finding.event_at.length===4?'year':finding.event_at.length===7?'month':'day',provenance:'Дата, указанная в анализируемых основаниях'}:null,
    evidenceIds:[...new Set(finding.evidence.map(e=>e.evidenceId))],
    evidenceCitations:finding.evidence.filter(citation=>citation.quote.length<=MAX_ARTICLE_QUOTATION_CHARACTERS).map(citation=>({...citation})),
    lawReferences:finding.legal.map(citation=>{const chunk=state.lawChunks.find(l=>l.id===citation.chunkId);return {lawVersionId:citation.lawVersionId,chunkId:citation.chunkId,locator:chunk?.anchor||[chunk?.article,chunk?.paragraph,chunk?.page?`стр. ${chunk.page}`:null].filter(Boolean).join(', ')||citation.chunkId,quote:citation.quote};}),
  }));
  const timeline:ReportBody['timeline']=body.timeline.map((entry,index)=>({
    id:`${body.subject.id}-${body.generated_at}-timeline-${index}`,title:entry.text,description:entry.text,
    eventDate:entry.event_at?{value:entry.event_at,precision:entry.event_at.includes('T')?'instant':entry.event_at.length===4?'year':entry.event_at.length===7?'month':'day',provenance:'Доказательства соответствующих выводов'}:UNKNOWN_DATE,
    publishedAt:null,observedAt:body.observation_cutoff_at,kind:'publication',status:'Подготовлено по указанным источникам',
    materialIds:[...new Set(body.findings.filter(f=>entry.finding_ids.includes(f.id)).flatMap(f=>f.evidence.map(e=>state.materials.find(m=>m.versions.some(v=>v.fragments.some(fragment=>fragment.id===e.evidenceId)))?.id).filter((id):id is string=>!!id)))],
    evidenceIds:[...new Set(body.findings.filter(f=>entry.finding_ids.includes(f.id)).flatMap(f=>f.evidence.map(e=>e.evidenceId)))],legalEntityId:null,partIds:body.scope.partIds,resolvesEventId:entry.resolves_finding_id,
  }));
  return {subject:body.subject,scope:{partIds:body.scope.partIds,legalEntityIds:state.companies.flatMap(c=>c.legalEntities).filter(e=>body.scope.companyBins.includes(e.bin)).map(e=>e.id)},summary:statements(body.summary).join('\n\n'),findings,...(body.source_facts?{sourceFacts:structuredClone(body.source_facts)}:{}),...(body.registry_checks?{registryChecks:structuredClone(body.registry_checks)}:{}),timeline,strengths:statements(body.strengths),concerns:statements(body.concerns),unknowns:body.unknowns,contradictions:statements(body.contradictions),changes_since_previous:statements(body.changes_since_previous),coverage:{checkedSources:[...new Set(state.sourceVersions.filter(v=>body.source_versions.includes(v.id)).map(v=>v.sourceId))],earliestEventAt:body.coverage.earliest_event_at,checkedAt:body.observation_cutoff_at,gaps:body.coverage.gaps,period:'',complete:false},source_versions:body.source_versions,generated_at:body.generated_at,observation_cutoff_at:body.observation_cutoff_at,language:body.language,availableLanguages:body.available_languages};
}

/** Shared admission: deterministic checkpoints and model reports have identical publication rights. */
async function admitArticleQuotations(state: StoreState, context: AnalysisContext, selections: ArticleQuotationSelection[]): Promise<void> {
      const groups=new Map<string,{material:Material;version:MaterialVersion;reading:SourceReadingContext;selections:ArticleQuotationSelection[]}>();
      for(const selection of selections){
        const reading=context.readingContexts.find(reading=>reading.materialVersionId===selection.materialVersionId);
        const source=context.sourceVersions.find(source=>source.id===selection.sourceVersionId&&source.materialId===selection.materialId);
        if(!reading||source?.identityStatus!=='verified')throw new Error('Статья не входит в разрешённый снимок анализа');
        articleQuotationSpan(selection,reading,context.scope.companyBins);
        const material=state.materials.find(material=>material.id===reading.materialId)!;
        const version=material.versions.find(version=>version.id===reading.materialVersionId)!;
        let group=groups.get(version.id);
        if(!group)group={material,version,reading,selections:[]};
        if(!group.selections.some(previous=>previous.quote===selection.quote))group.selections.push(selection);
        groups.set(version.id,group);
      }
      // Validate every group before writing any public object. Existing projections consume the same capture-wide allowance.
      for(const {material,version,reading,selections} of groups.values()){
        const published=material.versions.filter(candidate=>candidate.sourceVersionId===version.sourceVersionId)
          .flatMap(candidate=>candidate.fragments.filter(fragment=>fragment.public).map(fragment=>fragment.text));
        if(selections.length>4||quotationPublicationSize(reading.text,[...published,...selections.map(selection=>selection.quote)])>Math.min(1_000,Math.floor(reading.text.length*0.2)))
          throw new Error('Суммарный объём публичных цитат статьи превышает разрешённый предел');
      }
      for(const {material,version,reading,selections} of groups.values()){
        const novel=selections.filter(selection=>!context.evidence.some(fragment=>fragment.materialId===material.id&&fragment.sourceVersionId===version.sourceVersionId&&fragment.text.includes(selection.quote)));
        if(!novel.length)continue;
        const text=novel.map(selection=>selection.quote).join('\n\n');
        const spans=novel.map(selection=>articleQuotationSpan(selection,reading,context.scope.companyBins));
        const extractionVersion=`${reading.extractionVersion}:public-quotation-selected-1:${createHash('sha256').update(JSON.stringify([reading.contentHash,spans,reading.quotationPolicy!.attribution])).digest('hex')}`;
        const number=Math.max(...material.versions.map(version=>version.version))+1;
        const id=`${material.id}-v${number}`;
        const publicCopy=await storage.put(Buffer.from(text,'utf8'),'public');
        const projection=version.metadata?.publicProjection;
        if(!projection||typeof projection!=='object'||!('basis'in projection)||typeof projection.basis!=='string')throw new Error('Основание публичного цитирования не найдено');
        material.versions.push({
          id,sourceVersionId:version.sourceVersionId,version:number,title:version.title,text,extractionVersion,extractionStatus:version.extractionStatus,
          fragments:novel.map((selection,index)=>({id:`${id}-quote-${index}`,materialId:material.id,sourceVersionId:version.sourceVersionId,extractionVersion,
            page:null,locator:`text:offset:${spans[index]!.start}-${spans[index]!.end}`,text:selection.quote,public:true,origin:'article_quotation' as const,attribution:reading.quotationPolicy!.attribution})),
          createdAt:new Date().toISOString(),sourceCreatedAt:version.sourceCreatedAt,publishedAt:version.publishedAt,fetchedAt:version.fetchedAt,
          storageKey:null,publicStorageKey:publicCopy.key,contentType:'text/plain; charset=utf-8',rawHash:version.rawHash,significantHash:version.significantHash,terms:[],
          metadata:{publicTextOnly:true,publicationBasis:projection.basis,publicQuotation:{materialVersionId:reading.materialVersionId,sourceVersionId:reading.sourceVersionId,
            contentHash:reading.contentHash,extractionVersion:reading.extractionVersion,spans,...reading.quotationPolicy!.attribution,basis:projection.basis}},
        });
      }
}

const PROJECT_RISK_CHECKPOINT_VERSION = 'deterministic-project-risk-1';

/** Re-read the expanded current scope under its normal row locks; enqueueOverview:false updates retained risk only, without scheduling narrative generation. */
export async function refreshProjectRisk(projectId: string, options?: { assessmentAt?: Date; enqueueOverview?: boolean }): Promise<{ changed: boolean; checkpointId: string | null }> {
  const subject: Subject = {type:'project',id:projectId};
  return mutateState(async state=>{
    const project=state.projects.find(project=>project.id===projectId);
    if(!project)throw new Error('Проект не найден');
    if(project.redirectedTo)return {changed:false,checkpointId:null};
    refreshOverdueFactsInState(state,projectId,calendarAssessmentDay(options?.assessmentAt));
    let context=await contextFromState(state,subject);
    const groups=new Map<string,ArticleQuotationSelection[]>();
    for(const selection of context.riskQuotationSelections??[]){
      const group=groups.get(selection.materialVersionId)??[];
      if(!group.some(previous=>previous.quote===selection.quote))group.push(selection);
      groups.set(selection.materialVersionId,group);
    }
    for(const selections of groups.values()){
      const selected=selections[0]!;
      const reading=context.readingContexts.find(reading=>reading.materialVersionId===selected.materialVersionId
        &&reading.sourceVersionId===selected.sourceVersionId&&reading.extractionVersion===selected.extractionVersion&&reading.contentHash===selected.contentHash);
      if(!reading?.quotationPolicy||!Number.isFinite(reading.quotationPolicy.remainingCharacters))continue;
      const published=context.evidence.filter(fragment=>fragment.materialId===selected.materialId&&fragment.sourceVersionId===selected.sourceVersionId);
      const missing=selections.filter(selection=>!published.some(fragment=>fragment.text.includes(selection.quote)));
      if(!missing.length)continue;
      const characters=missing.reduce((sum,selection)=>sum+selection.quote.length,0)+Math.max(0,missing.length-(published.length?0:1))*2;
      if(missing.length>4||characters>reading.quotationPolicy.remainingCharacters)continue;
      await admitArticleQuotations(state,context,missing);
      context=await contextFromState(state,subject);
    }
    const internalRiskEvidence=riskEvidenceByContext.get(context)??context.evidence;
    const internalRiskSourceVersions=riskSourceVersionsByContext.get(context)??context.sourceVersions;
    for(const fact of context.riskFacts)for(const citation of fact.evidence){
      const error=validateEvidenceCitation(citation,internalRiskEvidence);
      if(error)throw new Error(`Risk evidence ${fact.factor}: ${error}`);
      const source=internalRiskSourceVersions.find(source=>source.id===citation.sourceVersionId
        &&internalRiskEvidence.some(fragment=>fragment.id===citation.evidenceId&&fragment.materialId===source.materialId));
      if(fact.state==='confirmed'&&source?.identityStatus!=='verified')throw new Error(`Risk evidence ${fact.factor}: subject binding is not verified`);
    }
    for(const fact of context.sourceFacts??[])for(const citation of fact.evidence){
      const error=validateEvidenceCitation(citation,context.evidence);
      if(error)throw new Error(`Source fact ${fact.key}: ${error}`);
    }
    const riskResult=scoreRisk(context.riskFacts,RULES_VERSION);
    const checkpointFingerprint=createHash('sha256').update(canonicalJson({
  
      version:PROJECT_RISK_CHECKPOINT_VERSION,rules:RULES_VERSION,context:fingerprint(context),facts:context.riskFacts,evidence:internalRiskEvidence,
      identity:project.identityStatus,address:project.address,companyId:project.companyId,parts:project.parts,participants:project.participants,
      bindings:relevantMaterials(state,subject).map(material=>({id:material.id,currentVersionId:material.currentVersionId,
        links:material.links,rights:material.rights,metadata:material.metadata})).sort((a,b)=>a.id.localeCompare(b.id)),
    })).digest('hex');
    const analysisVersion=`${PROJECT_RISK_CHECKPOINT_VERSION}:${checkpointFingerprint}`;
    const current=project.report.report;
    if(current?.runnerVersion===PROJECT_RISK_CHECKPOINT_VERSION&&state.analysisBodies[current.id]?.analysis_version===analysisVersion) {
      if(options?.enqueueOverview!==false)await enqueueProjectOverviewInState(state, projectId);
      return {changed:false,checkpointId:current.id};
    }
    const now=new Date().toISOString();
    const version=Math.max(0,...state.reportArchive.filter(report=>report.subject.type==='project'&&report.subject.id===projectId).map(report=>report.version))+1;
    const citedRiskSourceIds=new Set(context.riskFacts.flatMap(fact=>fact.evidence.map(citation=>citation.sourceVersionId)));
    const reportSourceVersions=[...context.sourceVersions,...internalRiskSourceVersions.filter(source=>citedRiskSourceIds.has(source.id)
      &&!context.sourceVersions.some(selected=>selected.id===source.id))];
    const gaps=['Оценка по текущим доступным источникам; полнота сбора источников не установлена.',
      ...(reportSourceVersions.some(source=>source.extractionStatus!=='ready')?['Часть источников извлечена не полностью; оценка ограничена доступными доказательствами.']:[])];
    const body:AnalysisReport={
      schema_version:REPORT_SCHEMA_VERSION,subject,scope:context.scope,language:'ru',available_languages:['ru'],
      source_versions:reportSourceVersions.map(source=>source.id),source_facts:structuredClone(context.sourceFacts??[]),
      registry_checks:structuredClone(context.registryChecks??[]),generated_at:now,observation_cutoff_at:context.observationCutoffAt,
      rules_version:RULES_VERSION,analysis_version:analysisVersion,runner_version:PROJECT_RISK_CHECKPOINT_VERSION,authored_fixture:false,
      summary:[{text:'Текущая оценка факторов R1–R6 по сохранённым источникам. Недостающие сведения остаются неизвестными; полнота сбора источников не установлена.',
        finding_ids:riskResult.factors.map(factor=>`${projectId}-${version}-${factor.id}`)}],
      findings:riskResult.factors.map(factor=>({id:`${projectId}-${version}-${factor.id}`,type:factor.state==='unknown'||!factor.evidence.length?'uncertainty':'source_fact',
        subject,scope:context.riskFacts.find(fact=>fact.factor===factor.id)?.scope??{...context.scope,projectId:project.identityStatus==='confirmed'?projectId:null},
        event_at:null,title:`${factor.id}: ${factor.state==='confirmed'?'подтверждено':factor.state==='not_confirmed'?'не подтверждено':'недостаточно данных'}`,
        explanation:factor.explanation,evidence:structuredClone(factor.evidence),legal:[],legal_conclusion:false,extraction_confidence:null})),
      timeline:[],strengths:[],concerns:[],contradictions:[],changes_since_previous:[],
      unknowns:riskResult.factors.filter(factor=>factor.state==='unknown').map(factor=>({text:`${factor.id}: ${factor.explanation}`,
        finding_ids:[`${projectId}-${version}-${factor.id}`]})),
      coverage:{checked_source_version_ids:reportSourceVersions.map(source=>source.id),earliest_event_at:null,gaps,
        extraction_complete:reportSourceVersions.length>0&&reportSourceVersions.every(source=>source.extractionStatus==='ready'),legal_corpus_complete:false},
    };
    // A rule-derived checkpoint retains the report storage shape, without invoking narrative-generation requirements.
    reportSchema.parse(body);
    const risk:RiskAssessment={id:randomUUID(),rulesVersion:RULES_VERSION,score:riskResult.score,zone:riskResult.zone,
      factors:riskResult.factors.map(factor=>({code:factor.id,weight:factor.weight,state:factor.state==='not_confirmed'?'refuted':factor.state,
        explanation:factor.explanation,evidenceIds:factor.evidence.map(citation=>citation.evidenceId)})),
      unknownCount:riskResult.unknownFactors.length,calculatedAt:now,scope:{projectId,partIds:context.scope.partIds}};
    const report:ReportVersion={id:randomUUID(),subject,version,inputVersionIds:body.source_versions,rulesVersion:RULES_VERSION,
      runnerVersion:PROJECT_RISK_CHECKPOINT_VERSION,body:{...publicReport(body,state),riskAssessment:risk},
      generatedAt:now,publishedAt:now,observationCutoffAt:context.observationCutoffAt,authoredFixture:false,dataset:state.dataset};
    state.reportArchive.push(report);state.analysisBodies[report.id]=body;
    project.report={status:'ready',lastError:null,report,history:[...project.report.history,{id:report.id,version,publishedAt:now}]};
    project.risk=risk;project.score=risk.score;project.zone=risk.zone;project.unknownCount=risk.unknownCount;
    if(options?.enqueueOverview!==false)await enqueueProjectOverviewInState(state, projectId);
    project.reportAt=now;project.updatedAt=now;project.updateStatus='ready';project.dataAvailability='partial';
    project.highlights=body.unknowns.map(statement=>statement.text).slice(0,3);
    const signal=state.signals.find(signal=>signal.projectId===projectId);
    const selectedEvidenceIds=new Set(internalRiskEvidence.map(fragment=>fragment.id));
    const signalVersion={id:randomUUID(),version:signal?signal.versions.length+1:1,risk,reportVersionId:report.id,
      evidence:structuredClone(state.materials.flatMap(material=>material.versions.flatMap(version=>version.fragments))
        .filter(fragment=>selectedEvidenceIds.has(fragment.id))),createdAt:now};
    if(signal){signal.versions.push(signalVersion);signal.currentVersionId=signalVersion.id;signal.status='new';}
    else state.signals.push({id:randomUUID(),projectId,projectName:project.name,partIds:context.scope.partIds,status:'new',
      currentVersionId:signalVersion.id,versions:[signalVersion],decisions:[],synthetic:false});
    const {report:_report,overview:_overview,...snapshot}=project;report.body.projectSnapshot=structuredClone(snapshot);
    return {changed:true,checkpointId:report.id};
  },{scope:{subjects:[subject],projectIds:[projectId],expandSubjects:true,projectOverview:true,legalFor:subject}});
}

async function refreshMaterialProjects(subject:Subject):Promise<void>{
  if(subject.type!=='material')return;
  const state=await readState({subjects:[subject],expandSubjects:true,analysisDependents:true});
  const ids=state.projects.filter(project=>!project.redirectedTo&&relevantMaterials(state,{type:'project',id:project.id}).some(material=>material.id===subject.id)).map(project=>project.id);
  for(const id of ids)await refreshProjectRisk(id);
}

export const analysisRepository:AnalysisRepository={
  async readAnalysisContext(subject,sourceVersionIds){return contextFromState(await readState({subjects:[subject],expandSubjects:true,legalFor:subject}),subject,sourceVersionIds);},
  async persistArticleQuotations(input){
    if(!input.selections.length||input.selections.length>12)throw new Error('Нужно выбрать от одной до двенадцати коротких цитат');
    return mutateState(async state=>{
      const run=state.runs.find(run=>run.id===input.runId);
      const job=state.jobs.find(job=>job.id===run?.jobId);
      if(!run||run.status!=='running'||job?.cancelRequested||run.subject.type!==input.subject.type||run.subject.id!==input.subject.id)
        throw new Error('Выбор цитат не относится к действующему запуску анализа');
      const current=await contextFromState(state,run.subject);
      if(fingerprint(current)!==run.stages.__inputFingerprint)throw new Error('Исходные данные изменились до сохранения выбранных цитат');
      const context=await contextFromState(state,run.subject,run.inputVersionIds,run.stages.__registryChecks as HomeportalRegistryCheck[]|undefined);
      await admitArticleQuotations(state,context,input.selections);
      const updated=await contextFromState(state,run.subject,run.inputVersionIds);
      const citations:EvidenceCitation[]=input.selections.map(selection=>{
        const fragment=updated.evidence.find(fragment=>fragment.materialId===selection.materialId&&fragment.sourceVersionId===selection.sourceVersionId&&fragment.text.includes(selection.quote));
        if(!fragment)throw new Error('Сохранённое публичное основание выбранной цитаты не найдено');
        const start=fragment.text.indexOf(selection.quote);
        return {evidenceId:fragment.id,sourceVersionId:fragment.sourceVersionId,quote:selection.quote,start,end:start+selection.quote.length};
      });
      return {context:updated,citations};
    },{scope:{subjects:[input.subject],expandSubjects:true,legalFor:input.subject,runId:input.runId,materialIds:input.selections.map(selection=>selection.materialId)}});
  },
  async claimAnalysisJob(input){
    if(input.subject.type==='project')throw new Error('Project model analysis has been retired; use refreshProjectRisk');
    // Runs belong to durable jobs; exact-context published or active work remains shareable.
    return mutateState<AnalysisJobClaim>(async state=>{
      const now=new Date().toISOString();
      let job=state.jobs.find(j=>j.id===input.jobId);
      if(!job)job=createJobInState(state,{kind:'analysis',key:`external-analysis-${input.jobId}`,subject:input.subject,inputVersionIds:input.sourceVersionIds,payload:{rulesVersion:input.rulesVersion,analysisVersion:input.analysisVersion}});
      if(job.cancelRequested)throw new Error('Задание остановлено оператором');
      const entity=input.subject.type==='company'?state.companies.find(c=>c.id===input.subject.id):state.materials.find(m=>m.id===input.subject.id);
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
          entity.report.report=structuredClone(cached);entity.report.status='ready';entity.report.lastError=null;
        }
        job.status='completed';job.progress=100;job.finishedAt=now;job.error=null;job.result={status:'already_published',reportId:existing.reportId};
        await enqueueDependentsInState(state,input.subject,input.rulesVersion,job.payload);
        return {jobId:job.id,runId:existing.id,status:'already_published',stages:existing.stages,reportId:existing.reportId};
      }
      const active=state.runs.find(run=>run.status==='running'&&run.jobId!==job.id&&sameContext(run)&&run.leaseUntil&&new Date(run.leaseUntil).getTime()>Date.now());
      if(active)return {jobId:job.id,runId:active.id,status:'busy',stages:active.stages};
      if(input.subject.type!=='material'){
        const context=await contextFromState(state,input.subject,input.sourceVersionIds);
        for(const material of context.materials){
          const versions=context.sourceVersions.filter(version=>version.materialId===material.id).map(version=>version.id);
          const ready=context.materialReports.some(report=>report.subject.id===material.id&&report.source_versions.length===versions.length&&report.source_versions.every(id=>versions.includes(id)));
          if(!versions.length||ready)continue;
          const prerequisite=enqueueAnalysisInState(state,{type:'material',id:material.id},versions,{immediate:true,rulesVersion:input.rulesVersion});
          if(job.payload.critical===true)Object.assign(prerequisite.payload,{critical:true,...(typeof job.payload.researchRequestId==='string'?{researchRequestId:job.payload.researchRequestId}:{})});
        }
      }
      const run:StoredAnalysisRun=existing||{id:randomUUID(),jobId:job.id,idempotencyKey:runKey,subject:input.subject,inputVersionIds:input.sourceVersionIds,rulesVersion:input.rulesVersion,runnerVersion:input.runnerVersion,model:input.model,status:'running',stages:{},reportId:null,leaseUntil:null,error:null,startedAt:now,finishedAt:null};
      run.status='running';run.leaseUntil=new Date(Date.now()+30*60_000).toISOString();run.finishedAt=null;run.error=null;
      if(!existing){
        const context=await contextFromState(state,input.subject,input.sourceVersionIds);
        run.stages.__inputFingerprint=fingerprint(context);
        run.stages.__sourceVersions=structuredClone(context.sourceVersions);
        run.stages.__registryChecks=structuredClone(context.registryChecks??[]);
        if(runKey!==input.idempotencyKey)run.stages.__contextIdempotencyKey=input.idempotencyKey;
        state.runs.push(run);
      }
      if(entity){entity.report.status='updating';if('updateStatus'in entity)entity.updateStatus='updating';}
      return {jobId:job.id,runId:run.id,status:'claimed',stages:run.stages};
    },{scope:{subjects:[input.subject],expandSubjects:true,analysisDependents:true,legalFor:input.subject,jobIds:[input.jobId],runKey:input.idempotencyKey}});
  },
  async saveAnalysisStage(runId,stage,payload){
    return saveProductionAnalysisStage(runId,stage,payload);
  },
  async publishAnalysisAtomically(input){
    if(input.subject.type==='project')throw new Error('Project model analysis has been retired; use refreshProjectRisk');
    return mutateState<{reportId:string;status:'published'|'already_published'|'superseded'}>(async state=>{
      const run=state.runs.find(r=>r.id===input.runId);if(!run)throw new Error('Запуск анализа не найден');
      const job=state.jobs.find(j=>j.id===run.jobId);
      if(run.status==='published'&&run.reportId){if(job){job.status='completed';job.progress=100;job.finishedAt=run.finishedAt;job.error=null;job.result={status:'already_published',reportId:run.reportId};}return {reportId:run.reportId,status:'already_published'};}
      if(job?.cancelRequested)throw new Error('Задание остановлено оператором');
      if(run.subject.id!==input.subject.id||run.subject.type!==input.subject.type||run.rulesVersion!==input.rulesVersion||run.runnerVersion!==input.body.runner_version||JSON.stringify([...run.inputVersionIds].sort())!==JSON.stringify([...input.inputVersionIds].sort()))throw new Error('Параметры публикации не совпадают с запуском');
      const preparedSourceVersions=run.stages.__sourceVersions as SourceVersionInput[]|undefined;
      const context=await contextFromState(state,input.subject,input.inputVersionIds,run.stages.__registryChecks as HomeportalRegistryCheck[]|undefined,preparedSourceVersions);
      validateReport(input.body,context);
      const current=await contextFromState(state,input.subject);
      const entity=input.subject.type==='company'?state.companies.find(c=>c.id===input.subject.id):state.materials.find(m=>m.id===input.subject.id);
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
      const internalMaterial=input.subject.type==='material'?state.materials.find(material=>material.id===input.subject.id):undefined;
      for(const item of [...input.body.findings,...input.body.source_facts??[]])for(const citation of item.evidence){
        const fragment=state.materials.flatMap(material=>material.versions.flatMap(version=>version.fragments)).find(evidence=>evidence.id===citation.evidenceId);
        const exactResidentLeaf=internalMaterial?.metadata.residentSubmission===true&&fragment?.materialId===internalMaterial.id
          &&input.inputVersionIds.includes(fragment.sourceVersionId)
          &&internalMaterial.versions.some(version=>version.sourceVersionId===fragment.sourceVersionId
            &&version.fragments.some(evidence=>evidence.id===fragment.id&&evidence.materialId===internalMaterial.id
              &&evidence.sourceVersionId===version.sourceVersionId&&evidence.extractionVersion===version.extractionVersion
              &&evidence.extractionVersion===fragment.extractionVersion));
        if(!fragment?.public&&!exactResidentLeaf)throw new Error(`Публичная публикация не разрешена для фрагмента ${citation.evidenceId}. Нужна разрешенная обезличенная копия.`);
      }
      const now=new Date().toISOString();
      const version=Math.max(0,...state.reportArchive.filter(r=>r.subject.type===input.subject.type&&r.subject.id===input.subject.id).map(r=>r.version))+1;
      const riskAssessment:NonNullable<ReportBody['riskAssessment']>={rulesVersion:input.risk.rulesVersion,score:input.risk.score,zone:input.risk.zone,factors:input.risk.factors.map(f=>({code:f.id,weight:f.weight,state:f.state==='not_confirmed'?'refuted':f.state,explanation:f.explanation,evidenceIds:f.evidence.map(e=>e.evidenceId)})),unknownCount:input.risk.unknownFactors.length,calculatedAt:now};
      const report:ReportVersion={id:randomUUID(),subject:input.subject,version,inputVersionIds:[...input.inputVersionIds].sort(),rulesVersion:input.rulesVersion,runnerVersion:input.body.runner_version,body:{...publicReport(input.body,state),...(input.subject.type!=='company'?{riskAssessment}:{})},generatedAt:input.body.generated_at,publishedAt:now,observationCutoffAt:input.body.observation_cutoff_at,authoredFixture:false,dataset:state.dataset};
      state.reportArchive.push(report);state.analysisBodies[report.id]={...input.body,coverage:{...input.body.coverage,gaps:report.body.coverage.gaps}};
      entity.report={status:'ready',lastError:null,report,history:[...entity.report.history,{id:report.id,version,publishedAt:now}]};
      run.status='published';run.reportId=report.id;run.finishedAt=now;run.leaseUntil=null;if(job){job.status='completed';job.progress=100;job.finishedAt=now;job.costUsd=input.usage.costUsd;job.result={status:'published',reportId:report.id,usage:input.usage};}
      await enqueueDependentsInState(state,input.subject,input.rulesVersion,job?.payload);
      return {reportId:report.id,status:'published'};
    },{scope:{subjects:[input.subject],expandSubjects:true,analysisDependents:true,legalFor:input.subject,jobIds:[input.jobId],runId:input.runId}}).then(async result=>{
      if(result.status!=='superseded')await refreshMaterialProjects(input.subject);
      return result;
    });
  },
  async failAnalysisJob(runId,status,error){
    return failProductionAnalysisJob(runId,status,error);
  },
  async enqueueDependentAnalysis(subject,_inputVersionIds,rulesVersion){
    await mutateState(state=>enqueueDependentsInState(state,subject,rulesVersion),{scope:{subjects:[subject],expandSubjects:true,analysisDependents:true,legalFor:subject}});
    await refreshMaterialProjects(subject);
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
      const vector=input.embedding?.length?JSON.stringify(input.embedding):null;
      const result=await getPool().query<{payload:LegalChunk}>(`SELECT c.payload FROM legal_chunks c JOIN law_versions l ON l.id=c.law_version_id WHERE (l.valid_from IS NULL OR l.valid_from<=$2::date) AND (l.valid_to IS NULL OR l.valid_to>=$2::date) AND ($3::text[] IS NULL OR c.topics&&$3::text[]) AND (to_tsvector('simple',c.text_content) @@ plainto_tsquery('simple',$1) OR ($4::vector IS NOT NULL AND c.embedding IS NOT NULL AND vector_dims(c.embedding)=vector_dims($4::vector))) ORDER BY ts_rank_cd(to_tsvector('simple',c.text_content),plainto_tsquery('simple',$1)) DESC, CASE WHEN $4::vector IS NOT NULL AND c.embedding IS NOT NULL AND vector_dims(c.embedding)=vector_dims($4::vector) THEN c.embedding <=> $4::vector ELSE 2 END ASC LIMIT $5`,[input.query,input.applicableAt,input.topics?.length?input.topics:null,vector,limit]);
      return result.rows.map(row=>row.payload);
  },
};
