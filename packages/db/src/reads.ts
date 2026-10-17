import { getConfig } from '../../config/src/index.js';
import type { CatalogFilters, CatalogResult, Company, DurableJob, Material, Project, Region, ReportVersion, Signal, Source, AuditEntry, IdentityCandidate } from '../../domain/src/index.js';
import { getPool } from './client.js';
import { readState } from './state.js';
import { projectReport, type ReportProjectionSource } from './report-projection.js';
import { selectProjectLocations, type ProjectPhaseSource } from './project-location.js';

/** Production reads use indexed entity queries, never load a national snapshot or create work. */
export async function readProject(id:string):Promise<(Project & { phaseSources?: ProjectPhaseSource[] })|null>{
  if(getConfig().demoMode)return (await readState()).projects.find(p=>p.id===id)||null;
  const result=await getPool().query<{payload:Project;analysis_body:ReportProjectionSource|null;homeportal_public_facts:boolean|null}>("SELECT e.payload,r.analysis_body,(SELECT payload#>'{config,publicFacts}'='true'::jsonb FROM sources WHERE id='homeportal-search') AS homeportal_public_facts FROM projects e LEFT JOIN report_versions r ON r.id=e.payload#>>'{report,report,id}' AND r.dataset=e.dataset WHERE e.id=$1 AND e.dataset=$2",[id,'production']);
  const row=result.rows[0];if(!row)return null;
  if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,{homeportalPublicFacts:row.homeportal_public_facts===true});
  const location=(await selectProjectLocations([row.payload])).get(row.payload.id)!;
  row.payload.point=location.point;
  if(location.calculatedMarker)row.payload.geometries.push(location.calculatedMarker);
  return {...row.payload,phaseSources:location.phaseSources};
}
export async function readCompany(id:string):Promise<Company|null>{
  if(getConfig().demoMode)return (await readState()).companies.find(c=>c.id===id)||null;
  const result=await getPool().query<{payload:Company;analysis_body:ReportProjectionSource|null;homeportal_public_facts:boolean|null}>("SELECT e.payload,r.analysis_body,(SELECT payload#>'{config,publicFacts}'='true'::jsonb FROM sources WHERE id='homeportal-search') AS homeportal_public_facts FROM companies e LEFT JOIN report_versions r ON r.id=e.payload#>>'{report,report,id}' AND r.dataset=e.dataset WHERE e.id=$1 AND e.dataset=$2",[id,'production']);
  const row=result.rows[0];if(!row)return null;
  if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,{homeportalPublicFacts:row.homeportal_public_facts===true});
  return row.payload;
}
export async function readMaterial(id:string):Promise<Material|null>{
  if(getConfig().demoMode)return (await readState()).materials.find(m=>m.id===id)||null;
  const result=await getPool().query<{payload:Material;analysis_body:ReportProjectionSource|null;homeportal_public_facts:boolean|null}>("SELECT e.payload,r.analysis_body,(SELECT payload#>'{config,publicFacts}'='true'::jsonb FROM sources WHERE id='homeportal-search') AS homeportal_public_facts FROM materials e LEFT JOIN report_versions r ON r.id=e.payload#>>'{report,report,id}' AND r.dataset=e.dataset WHERE e.id=$1 AND e.dataset=$2",[id,'production']);
  const row=result.rows[0];if(!row)return null;
  if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,{homeportalPublicFacts:row.homeportal_public_facts===true});
  return row.payload;
}
export async function readReport(id:string):Promise<ReportVersion|null>{
  if(getConfig().demoMode)return (await readState()).reportArchive.find(r=>r.id===id)||null;
  const result=await getPool().query<{payload:ReportVersion;analysis_body:ReportProjectionSource|null;homeportal_public_facts:boolean|null}>("SELECT payload,analysis_body,(SELECT payload#>'{config,publicFacts}'='true'::jsonb FROM sources WHERE id='homeportal-search') AS homeportal_public_facts FROM report_versions WHERE id=$1 AND dataset=$2",[id,'production']);
  const row=result.rows[0];return row?projectReport(row.payload,row.analysis_body,{homeportalPublicFacts:row.homeportal_public_facts===true}):null;
}
export async function readJob(id:string):Promise<DurableJob|null>{
  if(getConfig().demoMode)return (await readState()).jobs.find(j=>j.id===id)||null;
  const result=await getPool().query<{payload:DurableJob}>('SELECT payload FROM jobs WHERE id=$1 AND dataset=$2',[id,'production']);
  return result.rows[0]?.payload||null;
}
export async function readCatalog(filters:CatalogFilters,admin=false,includeDrafts=false):Promise<CatalogResult>{
  const page=Math.max(1,Math.min(100000,Math.trunc(Number(filters.page)||1)));const pageSize=Math.max(1,Math.min(100,Math.trunc(Number(filters.pageSize)||20)));
  const values:unknown[]=['production'];const clauses=['p.dataset=$1'];
  const parameter=(value:unknown):string=>{values.push(value);return `$${values.length}`;};
  if(!admin){clauses.push(includeDrafts ? "p.identity_status IN ('confirmed','needs_review')" : "p.identity_status='confirmed'","p.redirected_to IS NULL","EXISTS(SELECT 1 FROM regions r WHERE (r.id=p.region_id OR r.id=p.city_id) AND r.public_enabled)","NOT EXISTS(SELECT 1 FROM regions r WHERE (r.id=p.region_id OR r.id=p.city_id) AND NOT r.public_enabled)");if(!filters.includeHistory)clauses.push("p.stage NOT IN ('commissioned','cancelled')");}
  if(filters.q?.trim()){const query=parameter(`%${filters.q.trim().replace(/[\\%_]/g,'\\$&')}%`);clauses.push(`(p.name ILIKE ${query} OR p.address ILIKE ${query} OR array_to_string(p.former_names,' ') ILIKE ${query} OR p.payload->>'companyName' ILIKE ${query} OR EXISTS(SELECT 1 FROM participations pa JOIN legal_entities le ON le.id=pa.legal_entity_id WHERE pa.project_id=p.id AND (le.official_name ILIKE ${query} OR le.bin ILIKE ${query})))`);}
  const region=filters.regionId||filters.region;if(region){const id=parameter(region);clauses.push(`(p.region_id=${id} OR p.city_id=${id})`);}
  if(filters.cityId)clauses.push(`p.city_id=${parameter(filters.cityId)}`);
  if(filters.stage)clauses.push(`p.stage=${parameter(filters.stage)}`);
  if(filters.zone)clauses.push(`p.payload->>'zone'=${parameter(filters.zone)}`);
  if(filters.basis)clauses.push(`p.payload->'basisKinds' ? ${parameter(filters.basis)}`);
  if(filters.dataAvailability)clauses.push(`p.payload->>'dataAvailability'=${parameter(filters.dataAvailability)}`);
  if(filters.reportStatus)clauses.push(`p.payload->'report'->>'status'=${parameter(filters.reportStatus)}`);
  if(filters.factor)clauses.push(`EXISTS(SELECT 1 FROM jsonb_array_elements(p.payload->'risk'->'factors') f WHERE f->>'code'=${parameter(filters.factor)} AND f->>'state'='confirmed')`);
  const where=clauses.join(' AND ');
  const count=await getPool().query<{total:string}>(`SELECT count(*) AS total FROM projects p WHERE ${where}`,values);
  const order=filters.sort==='updated_asc'?'p.updated_at ASC,p.id':'p.updated_at DESC,p.id';
  const rows=await getPool().query<{payload:Project}>(`SELECT p.payload FROM projects p WHERE ${where} ORDER BY ${order} LIMIT ${parameter(pageSize)} OFFSET ${parameter((page-1)*pageSize)}`,values);
  const locations=await selectProjectLocations(rows.rows.map(row=>row.payload));
  for(const row of rows.rows)row.payload.point=locations.get(row.payload.id)!.point;
  const items=rows.rows.map(({payload:p})=>{const {id,name,formerNames,address,regionId,cityId,city,stage,companyId,companyName,score,zone,unknownCount,highlights,reportAt,updateStatus,point,basisKinds,dataAvailability,synthetic,dataset,identityStatus}=p;return {id,name,formerNames,address,regionId,cityId,city,stage,companyId,companyName,score,zone,unknownCount,highlights,reportAt,updateStatus,point,basisKinds,dataAvailability,synthetic,dataset,identityStatus};});
  return {items,total:Number(count.rows[0]!.total),page,pageSize,mode:'production'};
}

export async function readReferenceRows<K extends 'regions'|'sources'|'jobs'|'signals'|'audit'|'identityQueue'>(key:K):Promise<({regions:Region;sources:Source;jobs:DurableJob;signals:Signal;audit:AuditEntry;identityQueue:IdentityCandidate}[K])[]>{
  if(getConfig().demoMode)return (await readState())[key] as ({regions:Region;sources:Source;jobs:DurableJob;signals:Signal;audit:AuditEntry;identityQueue:IdentityCandidate}[K])[];
  const tables={regions:'regions',sources:'sources',jobs:'jobs',signals:'signals',audit:'audit_entries',identityQueue:'identity_candidates'} as const;
  const filter=key==='jobs'||key==='audit'||key==='identityQueue'?" WHERE t.dataset='production'":key==='signals'?" JOIN projects p ON p.id=t.project_id WHERE p.dataset='production'":'';
  const order=key==='jobs'||key==='audit'?' ORDER BY t.created_at DESC LIMIT 500':'';
  const result=await getPool().query<{payload:{regions:Region;sources:Source;jobs:DurableJob;signals:Signal;audit:AuditEntry;identityQueue:IdentityCandidate}[K]}>(`SELECT t.payload FROM ${tables[key]} t${filter}${order}`);
  return result.rows.map(row=>row.payload);
}
