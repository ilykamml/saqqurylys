import { getActiveDataset, getActiveDatasetSql } from '../../config/src/index.js';
import type { CatalogFilters, CatalogResult, CatalogMapProjectionItem, Company, DurableJob, Material, Project, Region, ReportVersion, Signal, Source, AuditEntry, IdentityCandidate } from '../../domain/src/index.js';
import { getPool } from './client.js';
import { projectReport, type ReportProjectionSource } from './report-projection.js';
import { selectProjectLocations, type ProjectPhaseSource } from './project-location.js';
import { getDemoVisibility } from './demo-visibility.js';

/** Production reads use indexed entity queries, never load a national snapshot or create work. */
export async function readProject(id:string):Promise<(Project & { phaseSources?: ProjectPhaseSource[] })|null>{
  const dataset=getActiveDataset();
  const visible=dataset!=='demo'||await getDemoVisibility();
  const result=await getPool().query<{payload:Project;analysis_body:ReportProjectionSource|null}>("SELECT e.payload,r.analysis_body FROM projects e LEFT JOIN report_versions r ON r.id=e.payload#>>'{report,report,id}' AND r.dataset=e.dataset WHERE e.id=$1 AND e.dataset=$2 AND ($3::boolean OR COALESCE(e.payload->>'synthetic','false') <> 'true')",[id,dataset,visible]);
  const row=result.rows[0];if(!row)return null;
  const currentSources=row.payload.report.report?await readReferenceRows('sources'):undefined;
  if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,currentSources);
  const location=(await selectProjectLocations([row.payload])).get(row.payload.id)!;
  row.payload.point=location.point;
  if(location.calculatedMarker)row.payload.geometries.push(location.calculatedMarker);
  return {...row.payload,phaseSources:location.phaseSources};
}
export async function readCompany(id:string):Promise<Company|null>{
  const dataset=getActiveDataset();
  const visible=dataset!=='demo'||await getDemoVisibility();
  const result=await getPool().query<{payload:Company;analysis_body:ReportProjectionSource|null}>("SELECT e.payload,r.analysis_body FROM companies e LEFT JOIN report_versions r ON r.id=e.payload#>>'{report,report,id}' AND r.dataset=e.dataset WHERE e.id=$1 AND e.dataset=$2 AND ($3::boolean OR COALESCE(e.payload->>'synthetic','false') <> 'true')",[id,dataset,visible]);
  const row=result.rows[0];if(!row)return null;
  const currentSources=row.payload.report.report?await readReferenceRows('sources'):undefined;
  if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,currentSources);
  return row.payload;
}
export async function readMaterial(id:string):Promise<Material|null>{
  const materials=await readMaterials([id]);
  return materials[0]??null;
}
export async function readMaterials(ids:string[]):Promise<Material[]>{
  if(!ids.length)return [];
  const dataset=getActiveDataset();
  const visible=dataset!=='demo'||await getDemoVisibility();
  const result=await getPool().query<{payload:Material;analysis_body:ReportProjectionSource|null}>("SELECT e.id,e.payload,r.analysis_body FROM materials e LEFT JOIN report_versions r ON r.id=e.payload#>>'{report,report,id}' AND r.dataset=e.dataset WHERE e.id=ANY($1::text[]) AND e.dataset=$2 AND ($3::boolean OR COALESCE(e.payload->>'synthetic','false') <> 'true')",[ids,dataset,visible]);
  const currentSources=result.rows.some(row=>!!row.payload.report.report)?await readReferenceRows('sources'):undefined;
  return result.rows.map(row=>{
    if(row.payload.report.report)row.payload.report.report=projectReport(row.payload.report.report,row.analysis_body,currentSources);
    return row.payload;
  });
}
export async function readReport(id:string,currentSources?:readonly Source[]|null):Promise<ReportVersion|null>{
  const dataset=getActiveDataset();
  const visible=dataset!=='demo'||await getDemoVisibility();
  const result=await getPool().query<{payload:ReportVersion;analysis_body:ReportProjectionSource|null}>(
    `SELECT r.payload,r.analysis_body FROM report_versions r WHERE r.id=$1 AND r.dataset=$2 AND ($3::boolean OR NOT (
      (r.subject_type='project' AND EXISTS(SELECT 1 FROM projects p WHERE p.id=r.subject_id AND p.dataset=r.dataset AND COALESCE(p.payload->>'synthetic','false')='true'))
      OR (r.subject_type='company' AND EXISTS(SELECT 1 FROM companies c WHERE c.id=r.subject_id AND c.dataset=r.dataset AND COALESCE(c.payload->>'synthetic','false')='true'))
      OR (r.subject_type='material' AND EXISTS(SELECT 1 FROM materials m WHERE m.id=r.subject_id AND m.dataset=r.dataset AND COALESCE(m.payload->>'synthetic','false')='true'))
    ))`,[id,dataset,visible]);
  const row=result.rows[0];
  if(!row)return null;
  const sources=currentSources===undefined?await readReferenceRows('sources'):currentSources??undefined;
  return projectReport(row.payload,row.analysis_body,sources);
}
export async function readJob(id:string):Promise<DurableJob|null>{
  const result=await getPool().query<{payload:DurableJob}>('SELECT payload FROM jobs WHERE id=$1 AND dataset=$2',[id,getActiveDataset()]);
  return result.rows[0]?.payload||null;
}
export async function readCatalog(filters:CatalogFilters,admin=false,includeDrafts=false,includeMapProjection=false):Promise<CatalogResult>{
  const page=Math.max(1,Math.min(100000,Math.trunc(Number(filters.page)||1)));const pageSize=Math.max(1,Math.min(100,Math.trunc(Number(filters.pageSize)||20)));
  const dataset=getActiveDataset();
  const visible=dataset!=='demo'||await getDemoVisibility();
  const values:unknown[]=[dataset,visible];const clauses=['p.dataset=$1',"(COALESCE(p.payload->>'synthetic','false') <> 'true' OR $2::boolean)"];
  const parameter=(value:unknown):string=>{values.push(value);return `$${values.length}`;};
  if (!admin) clauses.push("p.payload->>'archivedAt' IS NULL");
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
  const mapProjection:CatalogMapProjectionItem[]|undefined=includeMapProjection?rows.rows.map(({payload:p})=>{
    const location=locations.get(p.id)!;
    const seen=new Set<string>();
    const candidates=[...p.geometries,...(location.calculatedMarker?[location.calculatedMarker]:[]),...p.parts.flatMap(part=>part.geometries)];
    const geometries=candidates.filter(geometry=>{if(seen.has(geometry.id))return false;seen.add(geometry.id);return true;})
      .map(({id,kind,geojson,accuracy,method,sourceId,relation})=>({id,kind,geojson:{type:geojson.type,coordinates:geojson.coordinates},accuracy,method,sourceId,relation}));
    return {id:p.id,point:location.point,geometries};
  }):undefined;
  return {items,total:Number(count.rows[0]!.total),page,pageSize,mode:getActiveDataset(),...(mapProjection?{mapProjection}:{})};
}

export async function readReferenceRows<K extends 'regions'|'sources'|'jobs'|'signals'|'audit'|'identityQueue'>(key:K):Promise<({regions:Region;sources:Source;jobs:DurableJob;signals:Signal;audit:AuditEntry;identityQueue:IdentityCandidate}[K])[]>{
  const tables={regions:'regions',sources:'sources',jobs:'jobs',signals:'signals',audit:'audit_entries',identityQueue:'identity_candidates'} as const;
  const dataset=getActiveDataset();const showDemo=key!=='signals'||dataset!=='demo'||await getDemoVisibility();
  const filter=key==='jobs'||key==='audit'||key==='identityQueue'?` WHERE t.dataset=${getActiveDatasetSql()}`:key==='signals'?` JOIN projects p ON p.id=t.project_id WHERE p.dataset=${getActiveDatasetSql()} AND (${showDemo} OR (COALESCE(p.payload->>'synthetic','false') <> 'true' AND COALESCE(t.payload->>'synthetic','false') <> 'true'))`:'';
  const order=key==='jobs'||key==='audit'?' ORDER BY t.created_at DESC LIMIT 500':'';
  const result=await getPool().query<{payload:{regions:Region;sources:Source;jobs:DurableJob;signals:Signal;audit:AuditEntry;identityQueue:IdentityCandidate}[K]}>(`SELECT t.payload FROM ${tables[key]} t${filter}${order}`);
  return result.rows.map(row=>row.payload);
}
