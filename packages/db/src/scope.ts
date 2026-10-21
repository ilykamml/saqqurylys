import { getActiveDataset, getActiveDatasetSql } from '../../config/src/index.js';
import type pg from 'pg';
import type { Company, DurableJob, Material, Project, Subject } from '../../domain/src/index.js';
import type { AnalysisReport, LegalChunk } from '../../analysis-contracts/src/types.js';
import { emptyState, type StoreState, type SourceRecordRow, type StoredAnalysisRun } from './state.js';
import { loadCollectionSubject, loadSchedulerTargets } from './scheduler-targets.js';
import { projectStateReports } from './report-projection.js';
import { namedCompanyClaims } from './named-company-resolution.js';
import { canonicalUrl } from '../../connectors/src/hash.js';
import { loadMaterialIdentityCandidates, sourceIdentityChecksSchema, type MaterialIdentityInput } from './source-links.js';
import { isServiceNavigationLink } from '../../connectors/src/adapters/public-web-links.js';

export interface StateScope {
  collectionSubject?: Subject;
  subjects?: Subject[];
  projectIds?: string[];
  materialIds?: string[];
  companyIds?: string[];
  jobIds?: string[];
  reportRunnerVersions?: string[];
  researchProjectId?: string;
  researchKey?: string;
  signalIds?: string[];
  sourceIds?: string[];
  regionIds?: string[];
  identityIds?:string[];
  expandSubjects?:boolean;
  lawChunkIds?:string[];
  analysisDependents?: boolean;
  projectOverview?: boolean;
  bins?: string[];
  record?: { sourceId:string;externalId?:string;recordId?:string;projectId?:string|null;materialId?:string|null };
  namedCompanyProofs?: boolean;
  materialIdentity?: MaterialIdentityInput;
  runId?:string;
  runKey?:string;
  pendingJobs?:boolean;
  legalFor?:Subject;
  schedulerAt?:string;
  projectName?:string;
}

/** A production unit of work contains one affected aggregate, never the accumulated national history. */
export async function loadScopedState(client:pg.PoolClient,scope:StateScope,write=false):Promise<StoreState>{
  const state=emptyState(getActiveDataset());
  state.regions=(await client.query('SELECT payload FROM regions ORDER BY id')).rows.map(r=>r.payload);
  state.sources=(await client.query('SELECT payload FROM sources ORDER BY id')).rows.map(r=>r.payload);
  if(scope.researchProjectId){
    // Use the same root-before-leaf lock order as research saves and child scheduling.
    const roots=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs
      WHERE dataset=${getActiveDatasetSql()} AND payload#>>'{payload,operation}'='research-request'
        AND payload#>>'{payload,projectId}'=$1 ORDER BY id${write?' FOR UPDATE':''}`,[scope.researchProjectId]);
    const rootIds=roots.rows.map(row=>row.payload.id);
    const children=await client.query<{payload:DurableJob}>(`SELECT j.payload FROM jobs j
      WHERE j.dataset=${getActiveDatasetSql()} AND j.status IN ('queued','running','waiting','needs_configuration','needs_user_action')
        AND j.subject_type IS DISTINCT FROM 'company' AND j.payload#>>'{payload,operation}' IS DISTINCT FROM 'research-request'
        AND j.payload#>>'{payload,purpose}' IS DISTINCT FROM 'native_ad_image_quotation'
        AND (j.payload#>>'{payload,researchRequestId}'=ANY($2::text[])
          OR jsonb_typeof(j.payload#>'{payload,researchRequestIds}')='array' AND j.payload#>'{payload,researchRequestIds}' ?| $2::text[]
          OR j.subject_type='project' AND j.subject_id=$1 AND j.payload#>>'{payload,researchRequestId}' IS NULL)
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(CASE
          WHEN jsonb_typeof(j.payload#>'{payload,researchRequestIds}')='array' THEN j.payload#>'{payload,researchRequestIds}' ELSE '[]'::jsonb END) owner(id)
          WHERE owner.id<>ALL($2::text[]))
        AND NOT(j.kind='analysis' AND j.subject_type='material' AND EXISTS(
          SELECT 1 FROM material_links link WHERE link.material_id=j.subject_id AND link.subject_type='project' AND link.subject_id<>$1))
      ORDER BY j.id${write?' FOR UPDATE OF j':''}`,[scope.researchProjectId,rootIds]);
    state.jobs=[...roots.rows,...children.rows].map(row=>row.payload);
    state.projects=(await client.query<{payload:Project}>(`SELECT payload FROM projects WHERE dataset=${getActiveDatasetSql()}
      AND id=$1${write?' FOR UPDATE':''}`,[scope.researchProjectId])).rows.map(row=>row.payload);
    return state;
  }
  if(write&&scope.regionIds?.length){const descendants=new Set(scope.regionIds);let added=true;while(added){added=false;for(const region of state.regions)if(region.parentId&&descendants.has(region.parentId)&&!descendants.has(region.id)){descendants.add(region.id);added=true;}}const rows=await client.query('SELECT payload FROM regions WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[[...descendants]]);for(const row of rows.rows){const index=state.regions.findIndex(r=>r.id===row.payload.id);state.regions[index]=row.payload;}}
  let sourceIds=scope.sourceIds||[];
  if(scope.record)sourceIds=[...new Set([...sourceIds,scope.record.sourceId])];
  const sourceMaterialIds=[...(scope.materialIds||[]),...(scope.subjects||[]).filter(s=>s.type==='material').map(s=>s.id),...(scope.record?.materialId?[scope.record.materialId]:[])];
  if(write&&sourceMaterialIds.length){const rows=await client.query<{source_id:string}>('SELECT source_id FROM materials WHERE id=ANY($1::text[])',[sourceMaterialIds]);sourceIds=[...new Set([...sourceIds,...rows.rows.map(r=>r.source_id)])];}
  if(scope.schedulerAt){const timestamp=new Date(scope.schedulerAt).getTime();sourceIds=state.sources.filter(s=>s.enabled&&(s.discoveryEnabled&&['project','company'].includes(String(s.config.collectionScope))||s.config.lastScheduledSlot!==Math.floor(timestamp/(s.schedule.intervalHours*3600000)))).map(s=>s.id);}
  if(write&&sourceIds.length){const rows=await client.query('SELECT payload FROM sources WHERE id=ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE',[sourceIds]);for(const row of rows.rows){const index=state.sources.findIndex(s=>s.id===row.payload.id);state.sources[index]=row.payload;}}
  const subjects=scope.subjects||[];
  const projectIds=new Set([...(scope.projectIds||[]),...subjects.filter(s=>s.type==='project').map(s=>s.id)]);
  const materialIds=new Set([...(scope.materialIds||[]),...subjects.filter(s=>s.type==='material').map(s=>s.id)]);
  const companyIds=new Set([...(scope.companyIds||[]),...subjects.filter(s=>s.type==='company').map(s=>s.id)]);
  if(scope.record){
    const record=scope.record;
    const rows=await client.query<{payload:SourceRecordRow}>(`SELECT payload FROM source_records WHERE dataset=${getActiveDatasetSql()} AND (id=$1 OR (external_id=$2 AND (source_id=$3 OR ($3 IN ('homeportal-search','homeportal-detail') AND source_id IN ('homeportal-search','homeportal-detail')))))${write?' FOR UPDATE':''}`,[record.recordId||null,record.externalId||null,record.sourceId]);
    state.records=rows.rows.map(r=>r.payload);
    for(const row of state.records){if(row.projectId)projectIds.add(row.projectId);if(row.materialId)materialIds.add(row.materialId);}
    if(record.projectId)projectIds.add(record.projectId);if(record.materialId)materialIds.add(record.materialId);
  }
  if(scope.schedulerAt&&sourceIds.length){
    const rows=await client.query<{payload:SourceRecordRow}>(`SELECT jsonb_build_object('id',r.id,'sourceId',r.source_id,'externalId',r.external_id,'url',r.normalized_url,'projectId',r.project_id,'materialId',r.material_id,'firstSeenAt',r.first_seen_at,'lastSeenAt',r.last_seen_at,'lastSuccessfulCheckAt',r.last_successful_check_at,'metadata',jsonb_build_object('regionId',p.city_id)) AS payload FROM source_records r JOIN sources s ON s.id=r.source_id LEFT JOIN projects p ON p.id=r.project_id WHERE r.dataset=${getActiveDatasetSql()} AND r.source_id=ANY($1::text[]) AND NOT s.discovery_enabled AND r.normalized_url ~ '^https?://'`,[sourceIds]);
    state.records=rows.rows.map(r=>r.payload);
  }
  if(scope.schedulerAt){await loadSchedulerTargets(client,state,sourceIds,new Date(scope.schedulerAt));return state;}
  if(scope.collectionSubject){await loadCollectionSubject(client,state,scope.collectionSubject);return state;}
  if(scope.jobIds?.length||scope.runId||scope.runKey){
    const runs=await client.query<{payload:StoredAnalysisRun}>(`SELECT r.payload FROM analysis_runs r JOIN jobs j ON j.id=r.job_id WHERE j.dataset=${getActiveDatasetSql()} AND (r.id=$1 OR r.idempotency_key=$2 OR r.stages->>'__contextIdempotencyKey'=$2 OR r.job_id=ANY($3::text[]))`,[scope.runId||null,scope.runKey||null,scope.jobIds||[]]);state.runs=runs.rows.map(r=>r.payload);
    const ids=[...new Set([...(scope.jobIds||[]),...state.runs.map(r=>r.jobId)])];
    state.jobs=(await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()}
      AND (id=ANY($1::text[]) OR $2::text IS NOT NULL AND payload#>>'{payload,operation}'='research-request'
        AND (idempotency_key=$2 OR starts_with(idempotency_key,$2||':')))
      ORDER BY (payload#>>'{payload,operation}' IS DISTINCT FROM 'research-request'),id${write?' FOR UPDATE':''}`,[ids,scope.researchKey??null])).rows.map(r=>r.payload);
    for(const job of state.jobs){if(job.subject?.type==='project')projectIds.add(job.subject.id);if(job.subject?.type==='material')materialIds.add(job.subject.id);if(job.subject?.type==='company')companyIds.add(job.subject.id);const projectId=job.payload.projectId;const materialId=job.payload.materialId;if(typeof projectId==='string')projectIds.add(projectId);if(typeof materialId==='string')materialIds.add(materialId);}
    for(const run of state.runs){if(run.subject.type==='project')projectIds.add(run.subject.id);if(run.subject.type==='material')materialIds.add(run.subject.id);if(run.subject.type==='company')companyIds.add(run.subject.id);}
  }
  if(scope.signalIds?.length){state.signals=(await client.query(`SELECT s.payload FROM signals s JOIN projects p ON p.id=s.project_id WHERE p.dataset=${getActiveDatasetSql()} AND s.id=ANY($1::text[])`,[scope.signalIds])).rows.map(r=>r.payload);for(const signal of state.signals)projectIds.add(signal.projectId);}
  if(scope.identityIds?.length){state.identityQueue=(await client.query(`SELECT payload FROM identity_candidates WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])`,[scope.identityIds])).rows.map(r=>r.payload);for(const item of state.identityQueue){if(item.projectId)projectIds.add(item.projectId);if(item.candidateProjectId)projectIds.add(item.candidateProjectId);if(item.materialId)materialIds.add(item.materialId);}}
  const downstreamCompanyIds=new Set(scope.record?scope.companyIds??[]:[]);
  const referencedLegalIds=new Set<string>();
  if(materialIds.size){
    const initial=await client.query<{payload:Material}>(`SELECT payload FROM materials WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])`,[[...materialIds]]);
    for(const {payload:material} of initial.rows){
      for(const link of material.links){
        if(link.legalEntityId)referencedLegalIds.add(link.legalEntityId);
        if(link.subject.type==='project')projectIds.add(link.subject.id);
        if(link.subject.type==='company'){companyIds.add(link.subject.id);if(link.confirmed)downstreamCompanyIds.add(link.subject.id);}
      }
      if(write&&scope.record){
        // Ingestion also replays current target-local checks whose old links may have been retired.
        const version=material.versions.find(version=>version.id===material.currentVersionId);
        const checks=sourceIdentityChecksSchema.safeParse(material.metadata.identityChecks);
        if(version&&material.metadata.identityContentHash===version.significantHash&&checks.success)for(const check of Object.values(checks.data)){
          if(check.status!=='matched'||!check.subject)continue;
          if(check.subject.type==='project')projectIds.add(check.subject.id);
          else companyIds.add(check.subject.id);
        }
      }
    }
  }
  if(scope.materialIdentity){
    // Candidate discovery follows the source lock, then joins the normal ordered entity locks.
    // Never freeze a second pre-transaction snapshot of the catalogue.
    const input=scope.materialIdentity;
    const candidates=await loadMaterialIdentityCandidates(input.capture,input.review,input.normalized,input.target,client);
    for(const project of candidates.projects)projectIds.add(project.id);
    for(const company of candidates.companies)companyIds.add(company.id);
  }
  const rootCompanyIds=scope.expandSubjects?subjects.filter(subject=>subject.type==='company').map(subject=>subject.id):[];
  if(scope.analysisDependents){
    // Publication readiness needs the whole downstream aggregate, not just the publishing leaf.
    const owners=await client.query<{id:string}>(`SELECT DISTINCT c.id FROM companies c
      WHERE c.dataset=${getActiveDatasetSql()} AND (c.id=ANY($1::text[]) OR EXISTS(
        SELECT 1 FROM projects p WHERE p.id=ANY($2::text[]) AND (p.company_id=c.id OR EXISTS(
          SELECT 1 FROM participations r JOIN brand_relations b ON b.legal_entity_id=r.legal_entity_id
          WHERE r.project_id=p.id AND r.confirmed AND b.confirmed AND b.company_id=c.id))))`,[[...companyIds],[...projectIds]]);
    for(const owner of owners.rows){rootCompanyIds.push(owner.id);companyIds.add(owner.id);}
  }
  const relatedCompanyIds=[...new Set([...rootCompanyIds,...downstreamCompanyIds])];
  if(relatedCompanyIds.length){
    const projects=await client.query<{id:string}>(`SELECT p.id FROM projects p WHERE p.dataset=${getActiveDatasetSql()} AND p.redirected_to IS NULL AND (p.company_id=ANY($1::text[]) OR EXISTS(SELECT 1 FROM participations r JOIN brand_relations b ON b.legal_entity_id=r.legal_entity_id WHERE r.project_id=p.id AND r.confirmed AND b.confirmed AND b.company_id=ANY($1::text[])))`,[relatedCompanyIds]);
    for(const project of projects.rows)projectIds.add(project.id);
  }
  if(scope.projectName){const duplicates=await client.query<{id:string}>(`SELECT id FROM projects WHERE dataset=${getActiveDatasetSql()} AND lower(name)=lower($1)`,[scope.projectName]);for(const row of duplicates.rows)projectIds.add(row.id);}
  if(projectIds.size){
    state.projects=(await client.query<{payload:Project}>(`SELECT payload FROM projects WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[]) ORDER BY id${write?' FOR UPDATE':''}`,[[...projectIds]])).rows.map(row=>row.payload);
    for(const project of state.projects){
      if(project.companyId)companyIds.add(project.companyId);
      for(const participant of project.participants)if(participant.confirmed)referencedLegalIds.add(participant.legalEntityId);
    }
  }
  if(referencedLegalIds.size){const owners=await client.query<{company_id:string}>('SELECT DISTINCT company_id FROM brand_relations WHERE confirmed AND legal_entity_id=ANY($1::text[])',[[...referencedLegalIds]]);for(const row of owners.rows)companyIds.add(row.company_id);}
  if(scope.bins?.length){const owners=await client.query<{company_id:string}>(`SELECT DISTINCT b.company_id FROM brand_relations b JOIN legal_entities l ON l.id=b.legal_entity_id WHERE l.dataset=${getActiveDatasetSql()} AND b.confirmed AND l.bin=ANY($1::text[])`,[scope.bins]);for(const row of owners.rows)companyIds.add(row.company_id);}
  if(companyIds.size){state.companies=(await client.query<{payload:Company}>(`SELECT payload FROM companies WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[]) ORDER BY id${write?' FOR UPDATE':''}`,[[...companyIds]])).rows.map(r=>r.payload);}
  // Aggregate analysis and publication readiness load the selected downstream family, never the catalogue.
  const rootProjectIds=scope.analysisDependents?[...projectIds]:scope.expandSubjects?subjects.filter(s=>s.type==='project').map(s=>s.id):[];
  const materialProjectIds=rootCompanyIds.length?[...projectIds]:rootProjectIds;
  const projectLegalIds=[...new Set(state.projects.filter(project=>materialProjectIds.includes(project.id)).flatMap(project=>project.participants.filter(participant=>participant.confirmed).map(participant=>participant.legalEntityId)))];
  const whollyParticipatingCompanyIds=state.companies.filter(company=>company.relations.some(relation=>relation.confirmed)&&company.relations.every(relation=>!relation.confirmed||projectLegalIds.includes(relation.legalEntityId))).map(company=>company.id);
  if(materialProjectIds.length||rootCompanyIds.length||projectLegalIds.length){
    const rows=await client.query<{id:string}>("SELECT DISTINCT material_id AS id FROM material_links WHERE confirmed AND ((subject_type='project' AND subject_id=ANY($1::text[])) OR (subject_type='company' AND subject_id=ANY($2::text[])) OR (subject_type='company' AND (legal_entity_id=ANY($3::text[]) OR legal_entity_id IS NULL AND subject_id=ANY($4::text[]))))",[materialProjectIds,rootCompanyIds,projectLegalIds,whollyParticipatingCompanyIds]);
    for(const row of rows.rows)materialIds.add(row.id);
  }
  if(rootProjectIds.length){
    // Registry query receipts are scoped observations, not confirmed evidence.
    const receipts=await client.query<{id:string}>(`SELECT DISTINCT m.id FROM material_links l
      JOIN materials m ON m.id=l.material_id
      WHERE m.dataset=${getActiveDatasetSql()} AND m.source_id='homeportal-search'
        AND l.subject_type='project' AND l.subject_id=ANY($1::text[])
        AND jsonb_typeof(m.payload->'metadata'->'homeportalRegistryLookup')='object'`,[rootProjectIds]);
    for(const row of receipts.rows)materialIds.add(row.id);
  }
  if(scope.projectOverview){
    const overviewProjectIds=[...new Set([...rootProjectIds,...(scope.projectIds??[])])];
    if(overviewProjectIds.length){
      const requests=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs
        WHERE dataset=${getActiveDatasetSql()} AND payload#>>'{payload,operation}'='research-request'
          AND payload#>>'{payload,projectId}'=ANY($1::text[])`,[overviewProjectIds]);
      state.jobs=[...new Map([...state.jobs,...requests.rows.map(row=>row.payload)].map(job=>[job.id,job])).values()];
      // The request payloads are already loaded; keep the candidate set bounded before
      // consulting material/version identity columns rather than expanding JSONB in SQL.
      const requestingProjectsByMaterial=new Map<string,Set<string>>();
      for(const row of requests.rows){
        const projectId=row.payload.payload.projectId;
        const result=row.payload.result as {materialIds?:string[]}|null;
        if(typeof projectId!=='string')continue;
        for(const materialId of result?.materialIds??[]){
          const projectIds=requestingProjectsByMaterial.get(materialId)??new Set<string>();
          projectIds.add(projectId);
          requestingProjectsByMaterial.set(materialId,projectIds);
        }
      }
      const candidateIds=[...requestingProjectsByMaterial.keys()];
      if(candidateIds.length){
        const materials=await client.query<{id:string;url:string|null;title:string;current_version_id:string|null;identity_content_hash:string|null;identity_checks:Record<string,{status?:string}>|null}>(`SELECT id,url,title,current_version_id,
          payload#>>'{metadata,identityContentHash}' AS identity_content_hash,
          payload#>'{metadata,identityChecks}' AS identity_checks
          FROM materials WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])`,[candidateIds]);
        const currentVersionIds=materials.rows.flatMap(material=>material.current_version_id?[material.current_version_id]:[]);
        const versions=currentVersionIds.length?await client.query<{id:string;material_id:string;content_hash:string|null}>(
          'SELECT id,material_id,content_hash FROM material_versions WHERE id=ANY($1::text[])',[currentVersionIds]):null;
        const versionById=new Map((versions?.rows??[]).map(version=>[version.id,version]));
        for(const material of materials.rows){
          const version=material.current_version_id?versionById.get(material.current_version_id):undefined;
          if(!version||version.material_id!==material.id)continue;
          const requestingProjects=requestingProjectsByMaterial.get(material.id)!;
          const fresh=material.identity_content_hash!==null&&material.identity_content_hash===version.content_hash;
          const checks=material.identity_checks??{};
          if(fresh&&[...requestingProjects].every(projectId=>checks[`project:${projectId}`]?.status==='unrelated'))continue;
          if(!isServiceNavigationLink(material.url??'',material.title))materialIds.add(material.id);
        }
      }
    }
  }
  const linkedProjectIds=[...new Set([...(scope.projectIds?.length?[...projectIds]:[]),...(scope.identityIds?.length?state.identityQueue.flatMap(candidate=>candidate.projectId?[candidate.projectId]:[]):[])])];
  if(linkedProjectIds.length){const linked=await client.query<{id:string}>("SELECT DISTINCT material_id AS id FROM material_links WHERE subject_type='project' AND subject_id=ANY($1::text[])",[linkedProjectIds]);for(const row of linked.rows)materialIds.add(row.id);}
  if(materialIds.size){state.materials=(await client.query<{payload:Material}>(`SELECT payload FROM materials WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[]) ORDER BY id${write?' FOR UPDATE':''}`,[[...materialIds]])).rows.map(r=>r.payload);}
  // Aggregate material expansion happens after the initial project load. Hydrate retired
  // linked cards too so current analysis can ignore their historical bindings without
  // treating an unknown or a second active project as harmless.
  const retiredLinkCandidates = [...new Set(state.materials.flatMap(material => material.links
    .filter(link => link.subject.type === 'project' && !state.projects.some(project => project.id === link.subject.id))
    .map(link => link.subject.id)))];
  if(retiredLinkCandidates.length){
    const retired = await client.query<{payload:Project}>(`SELECT payload FROM projects WHERE dataset=${getActiveDatasetSql()}
      AND id=ANY($1::text[]) AND (redirected_to IS NOT NULL OR payload->>'archivedAt' IS NOT NULL)
      ORDER BY id${write?' FOR UPDATE':''}`, [retiredLinkCandidates]);
    state.projects.push(...retired.rows.map(row=>row.payload));
  }
  const loadedMaterialIds=state.materials.map(m=>m.id);
  if(loadedMaterialIds.length){
    const records=await client.query<{payload:SourceRecordRow}>('SELECT payload FROM source_records WHERE material_id=ANY($1::text[])',[loadedMaterialIds]);state.records=[...new Map([...state.records,...records.rows.map(r=>r.payload)].map(r=>[r.id,r])).values()];
    const sourceVersions=await client.query('SELECT v.payload FROM source_versions v WHERE v.source_record_id=ANY($1::text[])',[state.records.map(r=>r.id)]);state.sourceVersions=sourceVersions.rows.map(r=>r.payload);
  }
  const entitySubjects=[...state.projects.map(p=>({type:'project',id:p.id})),...state.companies.map(c=>({type:'company',id:c.id})),...state.materials.map(m=>({type:'material',id:m.id}))];
  if(entitySubjects.length){
    const types=entitySubjects.map(s=>s.type);const ids=entitySubjects.map(s=>s.id);
    const jobs=await client.query<{payload:DurableJob}>(`SELECT j.payload FROM jobs j JOIN unnest($1::text[],$2::text[]) target(type,id) ON j.subject_type=target.type AND j.subject_id=target.id WHERE j.dataset=${getActiveDatasetSql()} ORDER BY j.id`,[types,ids]);state.jobs=[...new Map([...state.jobs,...jobs.rows.map(r=>r.payload)].map(j=>[j.id,j])).values()];
    if(write&&scope.projectOverview){
      const overviewProjectIds=[...new Set([...(scope.projectIds??[]),...subjects.filter(subject=>subject.type==='project').map(subject=>subject.id)])];
      if(overviewProjectIds.length){
        const overviewJobs=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()}
          AND payload->>'kind'='project_overview' AND subject_type='project' AND subject_id=ANY($1::text[]) ORDER BY id FOR UPDATE`,[overviewProjectIds]);
        state.jobs=[...new Map([...state.jobs,...overviewJobs.rows.map(row=>row.payload)].map(job=>[job.id,job])).values()];
      }
    }
    const signals=await client.query('SELECT payload FROM signals WHERE project_id=ANY($1::text[])',[state.projects.map(p=>p.id)]);state.signals=[...new Map([...state.signals,...signals.rows.map(r=>r.payload)].map(s=>[s.id,s])).values()];
    const audits=await client.query<{payload:StoreState['audit'][number]}>(`SELECT payload FROM audit_entries WHERE dataset=${getActiveDatasetSql()} AND ((subject_type='project' AND subject_id=ANY($1::text[])) OR (subject_type='material' AND subject_id=ANY($2::text[]))) ORDER BY created_at,id`,[state.projects.map(project=>project.id),loadedMaterialIds]);state.audit=audits.rows.map(row=>row.payload);
    const facts=await client.query<{payload:StoreState['riskFacts'][number]}>(`SELECT f.payload FROM verified_risk_facts f
      JOIN unnest($1::text[],$2::text[]) target(type,id) ON f.subject_type=target.type AND f.subject_id=target.id
      WHERE f.dataset=${getActiveDatasetSql()} ORDER BY f.id${write?' FOR UPDATE':''}`,
    [entitySubjects.map(subject=>subject.type),entitySubjects.map(subject=>subject.id)]);
    state.riskFacts=facts.rows.map(row=>row.payload);
  }
  if(scope.namedCompanyProofs){
    const ownedClaimIds=new Set(state.projects.flatMap(project=>project.participants.filter(participant=>participant.confirmed).flatMap(participant=>/^auto:named-company:([a-f0-9]{64});/u.exec(participant.basis)?.[1]??[])));
    const loadedClaimIds=new Set(state.jobs.flatMap(namedCompanyClaims).map(claim=>claim.id));
    const missingClaimIds=[...ownedClaimIds].filter(id=>!loadedClaimIds.has(id));
    if(missingClaimIds.length){
      // A research request may have retargeted its project without changing its jobs' original subject.
      const jobs=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()}
        AND payload->'result'->'namedCompanyClaims' @> ANY($1::jsonb[]) ORDER BY id${write?' FOR UPDATE':''}`,
      [missingClaimIds.map(id=>JSON.stringify([{id}]))]);
      state.jobs=[...new Map([...state.jobs,...jobs.rows.map(row=>row.payload)].map(job=>[job.id,job])).values()];
    }
    const claims=state.jobs.flatMap(namedCompanyClaims).filter(claim=>ownedClaimIds.has(claim.id));
    const rootIds=[...new Set(claims.flatMap(claim=>{const id=state.jobs.find(job=>job.id===claim.sourceJobId)?.payload.researchRequestId;return typeof id==='string'&&!state.jobs.some(job=>job.id===id)?[id]:[];}))];
    if(rootIds.length){const roots=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()} AND id=ANY($1::text[])${write?' FOR UPDATE':''}`,[rootIds]);state.jobs.push(...roots.rows.map(row=>row.payload));}
    const binProofIds=state.projects.flatMap(project=>project.participants.filter(participant=>participant.confirmed)
      .flatMap(participant=>/^auto:named-company-bin:([^;]+); capture:[^;]+;/u.exec(participant.basis)?.[1]??[]));
    const proofIds=[...new Set([...claims.map(claim=>claim.materialId),...binProofIds])];
    const corporateUrls=[...new Set(claims.flatMap(claim=>claim.selfIdentification&&URL.canParse(claim.selfIdentification.provenance.sourceUrl)?[canonicalUrl(claim.selfIdentification.provenance.sourceUrl)]:[]))];
    if(proofIds.length||corporateUrls.length){
      // Only owned claims' and mentioned-BIN assertions' captures are needed to retire an automatic graph edge.
      const captures=await client.query<{payload:Material}>(`SELECT payload FROM materials WHERE dataset=${getActiveDatasetSql()} AND (id=ANY($1::text[]) OR url=ANY($2::text[])) ORDER BY id${write?' FOR UPDATE':''}`,[proofIds,corporateUrls]);
      state.materials=[...new Map([...state.materials,...captures.rows.map(row=>row.payload)].map(material=>[material.id,material])).values()];
      const records=await client.query<{payload:SourceRecordRow}>('SELECT payload FROM source_records WHERE material_id=ANY($1::text[])',[captures.rows.map(row=>row.payload.id)]);
      state.records=[...new Map([...state.records,...records.rows.map(row=>row.payload)].map(record=>[record.id,record])).values()];
      const versions=await client.query<{payload:StoreState['sourceVersions'][number]}>('SELECT payload FROM source_versions WHERE source_record_id=ANY($1::text[])',[records.rows.map(row=>row.payload.id)]);
      state.sourceVersions=[...new Map([...state.sourceVersions,...versions.rows.map(row=>row.payload)].map(version=>[version.id,version])).values()];
    }
  }
  if(scope.pendingJobs){const regionIds=scope.regionIds||[];const sourceIds=scope.sourceIds||[];const rows=await client.query<{payload:DurableJob}>(`SELECT j.payload FROM jobs j WHERE j.dataset=${getActiveDatasetSql()} AND j.status IN ('queued','running','waiting') AND (($1::text[] <> '{}' AND j.region_id IN (WITH RECURSIVE tree AS (SELECT id FROM regions WHERE id=ANY($1::text[]) UNION ALL SELECT r.id FROM regions r JOIN tree ON r.parent_id=tree.id) SELECT id FROM tree)) OR j.source_id=ANY($2::text[]))`,[regionIds,sourceIds]);state.jobs=[...new Map([...state.jobs,...rows.rows.map(r=>r.payload)].map(j=>[j.id,j])).values()];}
  const reportIds=[...new Set([
    ...[...state.projects,...state.companies,...state.materials].flatMap(e=>e.report?.report?[e.report.report.id]:[]),
    // An older selected extraction may need its own published report, not the latest extraction's report.
    ...state.materials.flatMap(material=>{
      const latest=material.versions.findLast(version=>!version.metadata?.publicQuotation);
      return latest&&material.currentVersionId!==latest.id?material.report.history.map(report=>report.id):[];
    }),
    ...state.runs.flatMap(run=>run.reportId?[run.reportId]:[]),
  ])];
  if(reportIds.length||entitySubjects.length){
    const reports=await client.query<{payload:StoreState['reportArchive'][number];analysis_body:AnalysisReport|null}>(`
      WITH latest AS (
        SELECT DISTINCT ON(r.subject_type,r.subject_id) r.id
        FROM report_versions r JOIN unnest($2::text[],$3::text[]) target(type,id) ON r.subject_type=target.type AND r.subject_id=target.id
        ORDER BY r.subject_type,r.subject_id,r.version DESC
      )
      SELECT payload,analysis_body FROM report_versions WHERE id=ANY($1::text[]) OR id IN(SELECT id FROM latest)
        OR (runner_version=ANY($4::text[]) AND (subject_type,subject_id) IN(SELECT * FROM unnest($2::text[],$3::text[])))
    `,[reportIds,entitySubjects.map(subject=>subject.type),entitySubjects.map(subject=>subject.id),scope.reportRunnerVersions??[]]);
    state.reportArchive=reports.rows.map(row=>row.payload);
    for(const row of reports.rows)if(row.analysis_body)state.analysisBodies[row.payload.id]=row.analysis_body;
    if(scope.expandSubjects||scope.analysisDependents){
      const runs=await client.query<{payload:StoredAnalysisRun}>('SELECT payload FROM analysis_runs WHERE report_id=ANY($1::text[])',[state.reportArchive.map(report=>report.id)]);
      state.runs=[...new Map([...runs.rows.map(row=>row.payload),...state.runs].map(run=>[run.id,run])).values()];
    }
  }
  projectStateReports(state);
  if(scope.lawChunkIds?.length)state.lawChunks=(await client.query<{payload:LegalChunk}>('SELECT payload FROM legal_chunks WHERE id=ANY($1::text[])',[scope.lawChunkIds])).rows.map(r=>r.payload);
  if(scope.legalFor){
    const materialText=state.materials.filter(m=>scope.legalFor!.type!=='material'||m.id===scope.legalFor!.id).map(m=>m.versions.find(v=>v.id===m.currentVersionId)?.text||'').join(' ').slice(0,16000);
    const tokens=[...new Set((materialText.match(/[\p{L}]{5,}/gu)||[]).slice(0,100))].join(' | ');
    const chunks=await client.query<{payload:LegalChunk}>("SELECT payload FROM legal_chunks WHERE to_tsvector('simple',text_content) @@ to_tsquery('simple',$1) ORDER BY ts_rank_cd(to_tsvector('simple',text_content),to_tsquery('simple',$1)) DESC,id LIMIT 100",[tokens||'строительство | договор | тұрғын']);state.lawChunks=chunks.rows.map(r=>r.payload);
  }
  if(scope.projectIds?.length||scope.materialIds?.length||scope.projectName){const candidates=await client.query(`SELECT payload FROM identity_candidates WHERE dataset=${getActiveDatasetSql()} AND (project_id=ANY($1::text[]) OR candidate_project_id=ANY($1::text[]) OR material_id=ANY($2::text[]))`,[[...projectIds],[...materialIds]]);state.identityQueue=[...new Map([...state.identityQueue,...candidates.rows.map(r=>r.payload)].map(c=>[c.id,c])).values()];}
  return state;
}
