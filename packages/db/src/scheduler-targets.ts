import { getActiveDatasetSql } from '../../config/src/index.js';
import type pg from 'pg';
import type { Company, DurableJob, Project, Source, Subject } from '../../domain/src/index.js';
import type { StoreState } from './state.js';

const ACTIVE_PROJECT = `p.dataset=${getActiveDatasetSql()} AND p.redirected_to IS NULL
  AND COALESCE((p.payload->>'synthetic')::boolean,false)=false
  AND city.discovery_enabled AND city.schedules_enabled
  AND (parent.kind='country' OR (parent.discovery_enabled AND parent.schedules_enabled))`;
const REGION_JOINS = 'JOIN regions city ON city.id=p.city_id JOIN regions parent ON parent.id=city.parent_id';

function settings(source: Source): { limit: number; cursor: string; ids: string[]; unfinished: string[] } {
  const configured = source.config.maxTargetsPerRun;
  const limit = typeof configured === 'number' && Number.isInteger(configured)
    ? Math.max(1, Math.min(100, configured)) : Math.max(1, Math.min(20, source.schedule.maxRequestsPerRun));
  const cursors = source.config.discoveryCursors;
  return {
    limit,
    cursor: typeof source.config.targetCursor === 'string' ? source.config.targetCursor : '',
    ids: Array.isArray(source.config.targetIds) ? source.config.targetIds.filter((id): id is string => typeof id === 'string') : [],
    unfinished: cursors && typeof cursors === 'object' && !Array.isArray(cursors)
      ? Object.entries(cursors).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([key]) => key) : [],
  };
}

/** Read this tick's bounded unscheduled subject windows, not just the first batch of the daily slot. */
export async function loadSchedulerTargets(client: pg.PoolClient, state: StoreState, dueSourceIds: string[], now: Date): Promise<void> {
  const projects = new Map<string, Project>();
  const companies = new Map<string, Company>();
  for (const source of state.sources.filter(item => dueSourceIds.includes(item.id))) {
    const { limit, cursor, ids, unfinished } = settings(source);
    const supportedCities = source.coverage.filter(coverage => coverage.supported).map(coverage => coverage.regionId);
    const slot = Math.floor(now.getTime() / (source.schedule.intervalHours * 3_600_000));
    const keyPrefix = `scheduled-target-${source.id}-`;
    if (source.config.collectionScope === 'project') {
      const rows = await client.query<{ payload: Project }>(
        `SELECT p.payload FROM projects p ${REGION_JOINS} WHERE ${ACTIVE_PROJECT}
         AND ($1::text[]='{}' OR p.id=ANY($1::text[])) AND p.city_id=ANY($4::text[])
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dataset=${getActiveDatasetSql()}
           AND j.idempotency_key=$6||'project-'||p.id||'-'||$7)
         ORDER BY CASE WHEN ('project:'||p.id)=ANY($5::text[]) THEN 0 ELSE 1 END,
           CASE WHEN p.id>$2 THEN 0 ELSE 1 END,p.id LIMIT $3`, [ids, cursor, limit, supportedCities, unfinished, keyPrefix, String(slot)]);
      for (const row of rows.rows) projects.set(row.payload.id, row.payload);
    } else if (source.config.collectionScope === 'company') {
      const rows = await client.query<{ payload: Company }>(
        `SELECT c.payload FROM companies c WHERE c.dataset=${getActiveDatasetSql()}
         AND COALESCE((c.payload->>'synthetic')::boolean,false)=false
         AND ($1::text[]='{}' OR c.id=ANY($1::text[]))
         AND EXISTS (SELECT 1 FROM projects p ${REGION_JOINS} WHERE ${ACTIVE_PROJECT}
           AND p.city_id=ANY($4::text[]) AND (p.company_id=c.id OR COALESCE(c.payload->'projectIds','[]'::jsonb) ? p.id))
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dataset=${getActiveDatasetSql()}
           AND j.idempotency_key=$6||'company-'||c.id||'-'||$7)
         ORDER BY CASE WHEN ('company:'||c.id)=ANY($5::text[]) THEN 0 ELSE 1 END,
           CASE WHEN c.id>$2 THEN 0 ELSE 1 END,c.id LIMIT $3`, [ids, cursor, limit, supportedCities, unfinished, keyPrefix, String(slot)]);
      for (const row of rows.rows) companies.set(row.payload.id, row.payload);
      if (rows.rows.length) {
        const related = await client.query<{ payload: Project }>(
          `SELECT DISTINCT ON (c.id) p.payload FROM companies c JOIN projects p
           ON (p.company_id=c.id OR COALESCE(c.payload->'projectIds','[]'::jsonb) ? p.id)
           ${REGION_JOINS} WHERE c.id=ANY($1::text[]) AND p.city_id=ANY($2::text[]) AND ${ACTIVE_PROJECT} ORDER BY c.id,p.id`,
          [rows.rows.map(row => row.payload.id), supportedCities]);
        for (const row of related.rows) projects.set(row.payload.id, row.payload);
      }
    }
  }
  state.projects = [...projects.values()];
  state.companies = await loadTargetCompanies(client, state.projects, [...companies.values()]);
  const keys = state.sources.filter(source => dueSourceIds.includes(source.id)).flatMap(source => {
    const type = source.config.collectionScope;
    if (type !== 'project' && type !== 'company') return [];
    const slot = Math.floor(now.getTime() / (source.schedule.intervalHours * 3_600_000));
    const subjects = type === 'project' ? state.projects : state.companies;
    return subjects.map(subject => `scheduled-target-${source.id}-${type}-${subject.id}-${slot}`);
  });
  // Other sources' windows may overlap. Load their exact slot keys for dedupe,
  // plus only each source's queue tail to preserve minDelayMs across batches.
  state.jobs = (await client.query<{ payload: DurableJob }>(`
    SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()} AND
      (idempotency_key=ANY($1::text[]) OR id IN (
        SELECT DISTINCT ON(source_id) id FROM jobs
        WHERE dataset=${getActiveDatasetSql()} AND source_id=ANY($2::text[])
          AND status IN ('queued','running') AND NOT cancel_requested AND next_run_at >= $3
        ORDER BY source_id,next_run_at DESC,id
      ))`, [keys, dueSourceIds, now.toISOString()])).rows.map(row => row.payload);
}

async function loadTargetCompanies(client: pg.PoolClient, projects: Project[], existing: Company[]): Promise<Company[]> {
  const companies = new Map(existing.map(company => [company.id, company]));
  const bins = [...new Set(projects.flatMap(project => project.participants.filter(item => item.confirmed).map(item => item.bin)))];
  const ids = [...new Set(projects.flatMap(project => project.companyId ? [project.companyId] : []))];
  if (ids.length || bins.length) {
    const rows = await client.query<{ payload: Company }>(
      `SELECT DISTINCT c.id,c.payload FROM companies c LEFT JOIN brand_relations b ON b.company_id=c.id
       LEFT JOIN legal_entities l ON l.id=b.legal_entity_id WHERE c.dataset=${getActiveDatasetSql()}
       AND (c.id=ANY($1::text[]) OR l.bin=ANY($2::text[]))`, [ids, bins]);
    for (const row of rows.rows) companies.set(row.payload.id, row.payload);
  }
  return [...companies.values()];
}

export async function loadCollectionSubject(client: pg.PoolClient, state: StoreState, subject: Subject): Promise<void> {
  if (subject.type === 'project') {
    state.projects = (await client.query<{ payload: Project }>(
      `SELECT payload FROM projects WHERE id=$1 AND dataset=${getActiveDatasetSql()} AND redirected_to IS NULL`, [subject.id])).rows.map(row => row.payload);
  } else if (subject.type === 'company') {
    state.companies = (await client.query<{ payload: Company }>(
      `SELECT payload FROM companies WHERE id=$1 AND dataset=${getActiveDatasetSql()}`, [subject.id])).rows.map(row => row.payload);
    state.projects = (await client.query<{ payload: Project }>(
      `SELECT DISTINCT ON (p.city_id) p.payload FROM projects p ${REGION_JOINS} JOIN companies c
       ON (p.company_id=c.id OR COALESCE(c.payload->'projectIds','[]'::jsonb) ? p.id)
       WHERE c.id=$1 AND ${ACTIVE_PROJECT} ORDER BY p.city_id,p.id`, [subject.id])).rows.map(row => row.payload);
  } else {
    throw new Error('Сбор источников задаётся для ЖК или компании');
  }
  state.companies = await loadTargetCompanies(client, state.projects, state.companies);
}
