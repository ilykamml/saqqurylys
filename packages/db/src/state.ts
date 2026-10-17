import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { getConfig } from '../../config/src/index.js';
import { createDemoData, type DemoData } from '../../domain/src/demo.js';
import type { Dataset, ReportVersion, Subject } from '../../domain/src/index.js';
import type { AnalysisReport, LegalChunk, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import { transaction } from './client.js';
import { loadScopedState, type StateScope } from './scope.js';
import { projectStateReports } from './report-projection.js';

export interface SourceRecordRow { id: string; sourceId: string; externalId: string; url: string; projectId: string | null; materialId: string | null; firstSeenAt: string; lastSeenAt: string; lastSuccessfulCheckAt: string | null; metadata: Record<string, unknown> }
export interface FetchObservation { id: string; sourceRecordId: string; sourceVersionId: string | null; observedAt: string; rawHash: string | null; status: string; httpStatus: number | null; error: string | null }
export interface StoredAnalysisRun { id: string; jobId: string; idempotencyKey: string; subject: Subject; inputVersionIds: string[]; rulesVersion: string; runnerVersion: string; model: string; status: string; stages: Record<string, unknown>; reportId: string | null; leaseUntil: string | null; error: unknown; startedAt: string; finishedAt: string | null }
export interface StoredRiskFact { id: string; subject: Subject; sourceVersionIds: string[]; fact: VerifiedRiskFact }
export interface StoreState extends DemoData { dataset: Dataset; records: SourceRecordRow[]; observations: FetchObservation[]; runs: StoredAnalysisRun[]; reportArchive: ReportVersion[]; analysisBodies: Record<string, AnalysisReport>; lawChunks: LegalChunk[]; riskFacts: StoredRiskFact[] }

export function emptyState(dataset: Dataset): StoreState {
  return { dataset, regions: [], sources: [], projects: [], companies: [], materials: [], sourceVersions: [], jobs: [], signals: [], audit: [], identityQueue: [], records: [], observations: [], runs: [], reportArchive: [], analysisBodies: {}, lawChunks: [], riskFacts: [] };
}

export function demoState(options: { cardsOnly?: boolean } = {}): StoreState {
  const data = createDemoData(options);
  const state: StoreState = { ...emptyState('demo'), ...data };
  for (const version of state.sourceVersions) {
    if (!state.records.some(record => record.id === version.sourceRecordId)) state.records.push({ id: version.sourceRecordId, sourceId: version.sourceId, externalId: version.externalId, url: version.url, projectId: state.materials.find(m => m.versions.some(v => v.sourceVersionId === version.id))?.links.find(l => l.subject.type === 'project')?.subject.id || null, materialId: state.materials.find(m => m.versions.some(v => v.sourceVersionId === version.id))?.id || null, firstSeenAt: version.fetchedAt, lastSeenAt: version.fetchedAt, lastSuccessfulCheckAt: version.fetchedAt, metadata: {} });
  }
  for (const entity of [...state.projects, ...state.companies, ...state.materials]) if (entity.report.report) state.reportArchive.push(entity.report.report);
  state.reportArchive.push(...(data.archivedReports||[]));
  return state;
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function loadPostgres(client: pg.PoolClient, dataset: Dataset): Promise<StoreState> {
  const state = emptyState(dataset);
  const tables = { regions: 'regions', sources: 'sources', projects: 'projects', companies: 'companies', materials: 'materials', sourceVersions: 'source_versions', jobs: 'jobs', signals: 'signals', audit: 'audit_entries', identityQueue: 'identity_candidates', records: 'source_records', observations: 'fetch_observations', runs: 'analysis_runs', reportArchive: 'report_versions', lawChunks: 'legal_chunks', riskFacts: 'verified_risk_facts' } as const;
  for (const [key, table] of Object.entries(tables)) {
    let sql = `SELECT t.payload FROM ${table} t`;
    let values: string[] = [];
    if (['projects', 'companies', 'materials', 'jobs', 'audit', 'identityQueue', 'records', 'reportArchive', 'riskFacts'].includes(key)) { sql += ' WHERE t.dataset=$1'; values = [dataset]; }
    else if (key === 'sourceVersions') { sql += ' JOIN source_records r ON r.id=t.source_record_id WHERE r.dataset=$1'; values = [dataset]; }
    else if (key === 'observations') { sql += ' JOIN source_records r ON r.id=t.source_record_id WHERE r.dataset=$1'; values = [dataset]; }
    else if (key === 'runs') { sql += ' JOIN jobs j ON j.id=t.job_id WHERE j.dataset=$1'; values = [dataset]; }
    else if (key === 'signals') { sql += ' JOIN projects p ON p.id=t.project_id WHERE p.dataset=$1'; values = [dataset]; }
    const rows = await client.query<{ payload: unknown }>(sql, values);
    (state as unknown as Record<string, unknown>)[key] = rows.rows.map(row => row.payload);
  }
  const reports = await client.query<{ id: string; analysis_body: AnalysisReport | null }>('SELECT id,analysis_body FROM report_versions WHERE dataset=$1 AND analysis_body IS NOT NULL', [dataset]);
  state.analysisBodies = Object.fromEntries(reports.rows.map(row => [row.id, row.analysis_body!]));
  projectStateReports(state);
  return state;
}

async function persistPostgres(client: pg.PoolClient, state: StoreState, previous: StoreState): Promise<void> {
  const changes = <T extends { id: string }>(items: T[], before: T[]): T[] => { const old = new Map(before.map(item => [item.id, digest(item)])); return items.filter(item => old.get(item.id) !== digest(item)); };
  const immutable = <T extends { id: string }>(items: T[], before: T[]): T[] => { const old = new Map(before.map(item => [item.id, digest(item)])); return items.filter(item => { const existing = old.get(item.id); if (existing && existing !== digest(item)) throw new Error(`Неизменяемая версия ${item.id} не может быть перезаписана`); return !existing; }); };
  for (const r of changes(state.regions, previous.regions)) await client.query('INSERT INTO regions(id,parent_id,kind,name,name_kk,discovery_enabled,public_enabled,schedules_enabled,timezone,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name,name_kk=excluded.name_kk,discovery_enabled=excluded.discovery_enabled,public_enabled=excluded.public_enabled,schedules_enabled=excluded.schedules_enabled,timezone=excluded.timezone,payload=excluded.payload,updated_at=now()', [r.id,r.parentId,r.kind,r.name,r.nameKk,r.discoveryEnabled,r.publicEnabled,r.schedulesEnabled,r.timezone,JSON.stringify(r)]);
  for (const s of changes(state.sources, previous.sources)) {
    await client.query('INSERT INTO sources(id,adapter_id,name,base_url,transport,enabled,discovery_enabled,access_state,rights,"authorization",last_attempt_at,last_success_at,last_error,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,discovery_enabled=excluded.discovery_enabled,access_state=excluded.access_state,last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at,last_error=excluded.last_error,payload=excluded.payload,updated_at=now()', [s.id,s.adapterId,s.name,s.baseUrl,s.transport,s.enabled,s.discoveryEnabled,s.access,s.rights,s.authorization,s.lastAttemptAt,s.lastSuccessAt,s.lastError,JSON.stringify(s)]);
    await client.query('DELETE FROM source_region_coverage WHERE source_id=$1 AND NOT(region_id=ANY($2::text[]))',[s.id,s.coverage.map(c=>c.regionId)]);
    for (const c of s.coverage) await client.query('INSERT INTO source_region_coverage(source_id,region_id,supported,external_ids,note) VALUES($1,$2,$3,$4,$5) ON CONFLICT(source_id,region_id) DO UPDATE SET supported=excluded.supported,external_ids=excluded.external_ids,note=excluded.note', [s.id,c.regionId,c.supported,JSON.stringify(c.externalIds),c.note]);
  }
  for (const company of changes(state.companies, previous.companies)) {
    for (const e of company.legalEntities) await client.query('INSERT INTO legal_entities(id,dataset,bin,official_name,former_names,payload) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET official_name=excluded.official_name,former_names=excluded.former_names,payload=excluded.payload', [e.id,e.dataset,e.bin,e.name,e.formerNames,JSON.stringify(e)]);
    await client.query('INSERT INTO companies(id,dataset,name,former_names,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET name=excluded.name,former_names=excluded.former_names,payload=excluded.payload,updated_at=now()', [company.id,company.dataset,company.name,company.formerNames,JSON.stringify(company)]);
    for (const [i,r] of company.relations.entries()) await client.query('INSERT INTO brand_relations(id,company_id,legal_entity_id,role,valid_from,valid_to,basis,confirmed,evidence_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO UPDATE SET valid_to=excluded.valid_to,basis=excluded.basis,confirmed=excluded.confirmed,evidence_ids=excluded.evidence_ids', [`${company.id}-relation-${i}`,company.id,r.legalEntityId,r.role,r.validFrom,r.validTo,r.basis,r.confirmed,r.evidenceIds]);
  }
  const changedProjects = changes(state.projects, previous.projects);
  for (const p of changedProjects) {
    await client.query('INSERT INTO projects(id,dataset,name,former_names,address,region_id,city_id,company_id,stage,identity_status,redirected_to,source_urls,payload,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(id) DO UPDATE SET name=excluded.name,former_names=excluded.former_names,address=excluded.address,region_id=excluded.region_id,city_id=excluded.city_id,company_id=excluded.company_id,stage=excluded.stage,identity_status=excluded.identity_status,redirected_to=excluded.redirected_to,source_urls=excluded.source_urls,payload=excluded.payload,updated_at=excluded.updated_at', [p.id,p.dataset,p.name,p.formerNames,p.address,p.regionId,p.cityId,p.companyId,p.stage,p.identityStatus,p.redirectedTo,p.sourceUrls,JSON.stringify(p),p.createdAt,p.updatedAt]);
    for (const part of p.parts) await client.query('INSERT INTO project_parts(id,project_id,name,stage,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,name=excluded.name,stage=excluded.stage,payload=excluded.payload', [part.id,p.id,part.name,part.stage,JSON.stringify(part)]);
    for (const participant of p.participants) {
      await client.query('INSERT INTO participations(id,project_id,legal_entity_id,role,valid_from,valid_to,basis,confirmed,evidence_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,valid_to=excluded.valid_to,basis=excluded.basis,confirmed=excluded.confirmed,evidence_ids=excluded.evidence_ids', [participant.id,p.id,participant.legalEntityId,participant.role,participant.validFrom,participant.validTo,participant.basis,participant.confirmed,participant.evidenceIds]);
      await client.query('DELETE FROM participation_parts WHERE participation_id=$1', [participant.id]);
      for (const partId of participant.partIds) await client.query('INSERT INTO participation_parts(participation_id,part_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [participant.id,partId]);
    }
  }
  for (const r of changes(state.records, previous.records)) await client.query('INSERT INTO source_records(id,dataset,source_id,external_id,normalized_url,project_id,material_id,first_seen_at,last_seen_at,last_successful_check_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(id) DO UPDATE SET normalized_url=excluded.normalized_url,project_id=excluded.project_id,material_id=excluded.material_id,last_seen_at=excluded.last_seen_at,last_successful_check_at=excluded.last_successful_check_at,payload=excluded.payload', [r.id,state.dataset,r.sourceId,r.externalId,r.url,r.projectId,r.materialId,r.firstSeenAt,r.lastSeenAt,r.lastSuccessfulCheckAt,JSON.stringify(r)]);
  for (const v of immutable(state.sourceVersions, previous.sourceVersions)) await client.query('INSERT INTO source_versions(id,source_record_id,source_id,raw_hash,significant_hash,normalized_hash,storage_key,public_storage_key,content_type,byte_length,fetched_at,source_created_at,source_created_precision,published_at,published_precision,source_modified_at,status,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING', [v.id,v.sourceRecordId,v.sourceId,v.rawHash,v.significantHash,v.normalizedHash,v.storageKey,v.publicStorageKey,v.contentType,v.byteLength,v.fetchedAt,v.sourceCreatedAt.value,v.sourceCreatedAt.precision,v.publishedAt.value,v.publishedAt.precision,v.sourceModifiedAt.value,v.status,JSON.stringify(v)]);
  const changedMaterials = changes(state.materials, previous.materials);
  for (const m of changedMaterials) await client.query('INSERT INTO materials(id,dataset,title,kind,source_id,url,author,language,rights,current_version_id,original_publication_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO UPDATE SET title=excluded.title,rights=excluded.rights,current_version_id=excluded.current_version_id,payload=excluded.payload,updated_at=now()', [m.id,m.dataset,m.title,m.kind,m.sourceId,m.url,m.author,m.language,m.rights,m.currentVersionId,m.originalPublicationId,JSON.stringify(m)]);
  for (const m of changedMaterials) {
    const before = previous.materials.find(p => p.id === m.id);
    for (const v of immutable(m.versions, before?.versions || [])) {
      // Only a repeated immutable id is idempotent; another unique-key collision must fail before fragments.
      await client.query('INSERT INTO material_versions(id,material_id,source_version_id,version,extraction_version,extraction_status,content_hash,text_content,created_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING', [v.id,m.id,v.sourceVersionId,v.version,v.extractionVersion,v.extractionStatus,v.significantHash,v.text,v.createdAt,JSON.stringify(v)]);
      for (const e of v.fragments) await client.query('INSERT INTO evidence_fragments(id,material_id,material_version_id,source_version_id,extraction_version,page,locator,text_content,bbox,public) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING', [e.id,m.id,v.id,e.sourceVersionId,e.extractionVersion,e.page,e.locator,e.text,e.bbox || null,e.public]);
    }
    const live = m.links.map(l => l.id);
    await client.query('DELETE FROM material_links WHERE material_id=$1 AND NOT(id=ANY($2::text[]))', [m.id,live]);
    for (const link of m.links) await client.query('INSERT INTO material_links(id,material_id,subject_type,subject_id,legal_entity_id,part_ids,basis,confirmed,valid_from,valid_to,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(id) DO UPDATE SET subject_type=excluded.subject_type,subject_id=excluded.subject_id,legal_entity_id=excluded.legal_entity_id,part_ids=excluded.part_ids,basis=excluded.basis,confirmed=excluded.confirmed,valid_from=excluded.valid_from,valid_to=excluded.valid_to,payload=excluded.payload', [link.id,m.id,link.subject.type,link.subject.id,link.legalEntityId,link.partIds,link.basis,link.confirmed,link.validFrom,link.validTo,JSON.stringify(link)]);
  }
  for (const p of changedProjects) {
    const bases = [...new Map([...p.bases,...p.parts.flatMap(part => part.bases)].map(b => [b.id,b])).values()];
    for (const b of bases) await client.query('INSERT INTO legal_bases(id,project_id,kind,status,part_ids,valid_from,valid_to,material_id,evidence_ids,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,status=excluded.status,part_ids=excluded.part_ids,valid_from=excluded.valid_from,valid_to=excluded.valid_to,evidence_ids=excluded.evidence_ids,payload=excluded.payload', [b.id,p.id,b.kind,b.status,b.partIds,b.validFrom,b.validTo,b.materialId,b.evidenceIds,JSON.stringify(b)]);
    const deadlines = [...new Map([...p.deadlines,...p.parts.flatMap(part => part.deadlines)].map(d => [d.id,d])).values()];
    for (const d of deadlines) await client.query('INSERT INTO deadlines(id,project_id,kind,date_value,date_precision,date_provenance,timezone,part_ids,evidence_ids,supersedes_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,kind=excluded.kind,date_value=excluded.date_value,date_precision=excluded.date_precision,date_provenance=excluded.date_provenance,timezone=excluded.timezone,part_ids=excluded.part_ids,evidence_ids=excluded.evidence_ids,supersedes_id=excluded.supersedes_id,payload=excluded.payload', [d.id,p.id,d.kind,d.date.value,d.date.precision,d.date.provenance,d.date.timezone || null,d.partIds,d.evidenceIds,d.supersedesId,JSON.stringify(d)]);
    for (const entry of [...p.geometries.map(g => ({g,partId:null})),...p.parts.flatMap(part => part.geometries.map(g => ({g,partId:part.id})))]) {
      const {g,partId} = entry;
      await client.query('INSERT INTO geometries(id,project_id,part_id,semantic_kind,geom,original_crs,source_id,source_version_id,accuracy,relation,method,original,payload) VALUES($1,$2,$3,$4,ST_SetSRID(ST_GeomFromGeoJSON($5),4326),$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,part_id=excluded.part_id,geom=excluded.geom,payload=excluded.payload', [g.id,p.id,partId,g.kind,JSON.stringify(g.geojson),g.sourceCrs,g.sourceId,g.sourceVersionId || null,g.accuracy,g.relation,g.method,JSON.stringify(g.original || null),JSON.stringify(g)]);
    }
    for (const e of p.timeline) await client.query('INSERT INTO events(id,dataset,project_id,company_id,legal_entity_id,kind,event_at,event_precision,event_provenance,published_at,observed_at,resolves_event_id,status,part_ids,material_ids,evidence_ids,court_case_number,court_role,court_instance,court_outcome,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,company_id=excluded.company_id,status=excluded.status,court_outcome=excluded.court_outcome,payload=excluded.payload', [e.id,state.dataset,p.id,p.companyId,e.legalEntityId,e.kind,e.eventDate.value,e.eventDate.precision,e.eventDate.provenance,e.publishedAt,e.observedAt,e.resolvesEventId,e.status,e.partIds,e.materialIds,e.evidenceIds,e.court?.caseNumber || null,e.court?.role || null,e.court?.instance || null,e.court?.outcome || null,JSON.stringify(e)]);
  }
  for (const o of immutable(state.observations, previous.observations)) await client.query('INSERT INTO fetch_observations(id,source_record_id,source_version_id,observed_at,raw_hash,status,http_status,error,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING', [o.id,o.sourceRecordId,o.sourceVersionId,o.observedAt,o.rawHash,o.status,o.httpStatus,o.error,JSON.stringify(o)]);
  for (const j of changes(state.jobs, previous.jobs)) {
    const conflict=previous.jobs.some(job=>job.id===j.id)?'DO UPDATE SET status=excluded.status,attempts=excluded.attempts,progress=excluded.progress,stage=excluded.stage,error=excluded.error,started_at=excluded.started_at,finished_at=excluded.finished_at,next_run_at=excluded.next_run_at,cancel_requested=excluded.cancel_requested,dependencies=excluded.dependencies,input_version_ids=excluded.input_version_ids,cost_usd=excluded.cost_usd,payload=excluded.payload':'DO NOTHING';
    await client.query(`INSERT INTO jobs(id,dataset,kind,status,idempotency_key,subject_type,subject_id,source_id,region_id,input_version_ids,attempts,max_attempts,progress,stage,error,created_at,started_at,finished_at,next_run_at,cancel_requested,dependencies,cost_usd,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) ON CONFLICT(id) ${conflict}`, [j.id,state.dataset,j.kind,j.status,j.idempotencyKey,j.subject?.type || null,j.subject?.id || null,j.sourceId,j.regionId,j.inputVersionIds,j.attempts,j.maxAttempts,j.progress,j.stage,j.error,j.createdAt,j.startedAt,j.finishedAt,j.nextRunAt,j.cancelRequested,j.dependencies,j.costUsd,JSON.stringify(j)]);
  }
  for (const r of changes(state.runs, previous.runs)) await client.query('INSERT INTO analysis_runs(id,job_id,idempotency_key,subject_type,subject_id,input_version_ids,rules_version,runner_version,model,status,stages,report_id,lease_until,error,started_at,finished_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT(id) DO UPDATE SET status=excluded.status,stages=excluded.stages,report_id=excluded.report_id,lease_until=excluded.lease_until,error=excluded.error,finished_at=excluded.finished_at,payload=excluded.payload', [r.id,r.jobId,r.idempotencyKey,r.subject.type,r.subject.id,r.inputVersionIds,r.rulesVersion,r.runnerVersion,r.model,r.status,JSON.stringify(r.stages),r.reportId,r.leaseUntil,JSON.stringify(r.error),r.startedAt,r.finishedAt,JSON.stringify(r)]);
  for (const r of immutable(state.reportArchive, previous.reportArchive)) {
    const run = state.runs.find(item => item.reportId === r.id);
    const inputKey = run?.idempotencyKey || (r.runnerVersion === 'deterministic-project-risk-1'
      ? digest({ checkpoint:r.id,rules:r.rulesVersion,runner:r.runnerVersion })
      : digest({ versions:[...r.inputVersionIds].sort(),rules:r.rulesVersion,runner:r.runnerVersion }));
    await client.query('INSERT INTO report_versions(id,dataset,subject_type,subject_id,version,run_id,input_version_ids,input_key,rules_version,runner_version,generated_at,published_at,observation_cutoff_at,authored_fixture,analysis_body,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING', [r.id,r.dataset,r.subject.type,r.subject.id,r.version,run?.id || null,r.inputVersionIds,inputKey,r.rulesVersion,r.runnerVersion,r.generatedAt,r.publishedAt,r.observationCutoffAt,r.authoredFixture,JSON.stringify(state.analysisBodies[r.id] || null),JSON.stringify(r)]);
  }
  for(const entity of [...state.projects,...state.companies,...state.materials]){
    const report=entity.report.report;
    const prior=[...previous.projects,...previous.companies,...previous.materials].find(item=>item.id===entity.id)?.report.report;
    if(report&&report.id!==prior?.id)await client.query('INSERT INTO published_reports(subject_type,subject_id,report_id,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(subject_type,subject_id) DO UPDATE SET report_id=excluded.report_id,updated_at=excluded.updated_at',[report.subject.type,entity.id,report.id,report.publishedAt]);
  }
  for (const p of changedProjects) if (p.risk) await client.query('INSERT INTO risk_assessments(id,report_id,project_id,part_ids,rules_version,score,zone,calculated_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING', [p.risk.id,p.report.report?.id || null,p.id,p.risk.scope.partIds,p.risk.rulesVersion,p.risk.score,p.risk.zone,p.risk.calculatedAt,JSON.stringify(p.risk)]);
  const removedFacts=previous.riskFacts.filter(fact=>!state.riskFacts.some(current=>current.id===fact.id)).map(fact=>fact.id);
  if(removedFacts.length)await client.query('DELETE FROM verified_risk_facts WHERE id=ANY($1::text[])',[removedFacts]);
  for (const fact of changes(state.riskFacts, previous.riskFacts)) await client.query('INSERT INTO verified_risk_facts(id,dataset,subject_type,subject_id,factor,state,verified_by,criterion,source_version_ids,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO UPDATE SET state=excluded.state,criterion=excluded.criterion,source_version_ids=excluded.source_version_ids,payload=excluded.payload', [fact.id,state.dataset,fact.subject.type,fact.subject.id,fact.fact.factor,fact.fact.state,fact.fact.verifiedBy,fact.fact.criterion,fact.sourceVersionIds,JSON.stringify(fact)]);
  for (const s of changes(state.signals, previous.signals)) {
    await client.query('INSERT INTO signals(id,project_id,status,current_version_id,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET status=excluded.status,current_version_id=excluded.current_version_id,payload=excluded.payload', [s.id,s.projectId,s.status,s.currentVersionId,JSON.stringify(s)]);
    const before = previous.signals.find(item => item.id === s.id);
    for (const v of immutable(s.versions,before?.versions || [])) await client.query('INSERT INTO signal_versions(id,signal_id,version,report_version_id,created_at,payload) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING', [v.id,s.id,v.version,v.reportVersionId,v.createdAt,JSON.stringify(v)]);
    for (const d of immutable(s.decisions,before?.decisions || [])) await client.query('INSERT INTO signal_decisions(id,signal_id,signal_version_id,action,reason,actor_id,actor_role,created_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING', [d.id,s.id,d.signalVersionId,d.action,d.reason,d.actorId,d.actorRole,d.createdAt,JSON.stringify(d)]);
  }
  for (const c of changes(state.identityQueue, previous.identityQueue)) await client.query('INSERT INTO identity_candidates(id,dataset,kind,project_id,candidate_project_id,material_id,status,created_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload', [c.id,state.dataset,c.kind,c.projectId,c.candidateProjectId,c.materialId,c.status,c.createdAt,JSON.stringify(c)]);
  for (const a of immutable(state.audit,previous.audit)) {
    await client.query('INSERT INTO audit_entries(id,dataset,actor_id,actor_role,action,subject_type,subject_id,reason,before_value,after_value,created_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING', [a.id,state.dataset,a.actorId,a.actorRole,a.action,a.subjectType,a.subjectId,a.reason,JSON.stringify(a.before),JSON.stringify(a.after),a.createdAt,JSON.stringify(a)]);
    await client.query('INSERT INTO entity_change_events(dataset,subject_type,subject_id,event_type,payload) VALUES($1,$2,$3,$4,$5)', [state.dataset,a.subjectType,a.subjectId,a.action,JSON.stringify({ auditId:a.id })]);
  }
  for (const chunk of immutable(state.lawChunks,previous.lawChunks)) {
    await client.query('INSERT INTO law_versions(id,act_id,title,official_url,valid_from,valid_to,version_established,text_complete,content_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING', [chunk.lawVersionId,chunk.actId,chunk.title,chunk.officialUrl,chunk.validFrom,chunk.validTo,chunk.versionEstablished,chunk.textComplete,chunk.contentHash,JSON.stringify(chunk)]);
    await client.query('INSERT INTO legal_chunks(id,law_version_id,article,paragraph,page,anchor,text_content,topics,embedding,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10) ON CONFLICT DO NOTHING', [chunk.id,chunk.lawVersionId,chunk.article,chunk.paragraph,chunk.page,chunk.anchor,chunk.text,chunk.topics,chunk.embedding ? JSON.stringify(chunk.embedding) : null,JSON.stringify(chunk)]);
  }
}

async function readDemo(): Promise<StoreState> {
  try { const state=JSON.parse(await readFile(join(getConfig().storageDir,'demo-state.json'),'utf8')) as StoreState;projectStateReports(state);return state; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return demoState({ cardsOnly: true }); }
}

export async function readState(scope?:StateScope): Promise<StoreState> {
  if (getConfig().demoMode) return readDemo();
  if(!scope)throw new Error('Для производственного чтения требуется явная область данных');
  return transaction(async client => { await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'); return loadScopedState(client,scope); });
}

export async function mutateState<T>(operation: (state: StoreState) => T | Promise<T>, options?: { dataset?: Dataset; forceDatabase?: boolean; scope?:StateScope }): Promise<T> {
  const config = getConfig();
  if (config.demoMode && !options?.forceDatabase) {
    await mkdir(config.storageDir,{recursive:true,mode:0o700});
    const lock = join(config.storageDir,'demo-state.lock');
    let acquired = false;
    for (let attempt=0;attempt<150;attempt++) {
      try { await mkdir(lock,{mode:0o700}); acquired=true; break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; await delay(50); }
    }
    if (!acquired) throw new Error('Демонстрационные данные заняты другим процессом. Проверьте, не остался ли demo-state.lock после аварийной остановки.');
    try {
      const state = await readDemo();
      const result = await operation(state);
      const temporary = join(config.storageDir,`.demo-${randomUUID()}.json`);
      const file = await open(temporary,'wx',0o600);
      try { await file.writeFile(JSON.stringify(state)); await file.sync(); } finally { await file.close(); }
      await rename(temporary,join(config.storageDir,'demo-state.json'));
      return result;
    } finally { await rm(lock,{recursive:true,force:true}); }
  }
  return transaction(async client => {
    const dataset = options?.dataset || 'production';
    if(!options?.forceDatabase&&!options?.scope)throw new Error('Производственная запись требует область сущности; полный набор разрешен только команде seed');
    if(options?.forceDatabase)await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`saq-seed-${dataset}`]);
    if(options?.scope?.runKey)await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`analysis-key-${options.scope.runKey}`]);
    if(options?.scope?.runId)await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`analysis-run-${options.scope.runId}`]);
    const state=options?.forceDatabase?await loadPostgres(client,dataset):await loadScopedState(client,options!.scope!,true);
    const previous = structuredClone(state);
    const result = await operation(state);
    await persistPostgres(client,state,previous);
    return result;
  });
}
