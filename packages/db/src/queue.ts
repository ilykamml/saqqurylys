import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { getConfig, requireRedisUrl, getActiveDataset, getActiveDatasetSql } from '../../config/src/index.js';
import { canonicalJson } from '../../connectors/src/hash.js';
import type { DurableJob, JobKind, Subject } from '../../domain/src/index.js';
import { mutateState, type StoreState } from './state.js';
import { getPool, transaction } from './client.js';
import { readPriorityNativeAdPreviewJobs, readPriorityNativeGalleryJobs } from './image-repository.js';

export const COLLECTOR_QUEUE = getActiveDataset() === 'demo' ? 'saq-demo-collector' : 'saq-collector';
export const ANALYSIS_QUEUE = getActiveDataset() === 'demo' ? 'saq-demo-analysis' : 'saq-analysis';
export const IMAGES_QUEUE = getActiveDataset() === 'demo' ? 'saq-demo-images' : 'images';
export const MATERIAL_READINGS_QUEUE = getActiveDataset() === 'demo' ? 'saq-demo-material-readings' : 'saq-material-readings';
let connection: Redis | undefined;
const queues: Partial<Record<'collector' | 'analysis' | 'images' | 'readings', Queue>> = {};
let dispatching: Promise<{ dispatched: number; waiting: number }> | undefined;
let closing: Promise<void> | undefined;

export function getQueue(kind: 'collector' | 'analysis' | 'images' | 'readings'): Queue {
  if (closing) throw new Error('Очереди останавливаются');
  // An eager connection lets BullMQ wait through reconnects instead of caching a rejected first connect() promise.
  connection ??= new Redis(requireRedisUrl(), { maxRetriesPerRequest: null, retryStrategy: times => Math.min(times * 200, 3000) });
  const existing = queues[kind];
  if (existing) return existing;
  const queue = new Queue(kind === 'analysis' ? ANALYSIS_QUEUE : kind === 'images' ? IMAGES_QUEUE : kind === 'readings' ? MATERIAL_READINGS_QUEUE : COLLECTOR_QUEUE, { connection });
  queue.on('error', error => console.error(JSON.stringify({ event: 'queue_connection_error', queue: kind, message: error.message })));
  queues[kind] = queue;
  return queue;
}

export function createJobInState(state: StoreState, input: { kind: JobKind; key: string; subject?: Subject | null; sourceId?: string | null; regionId?: string | null; inputVersionIds?: string[]; payload?: Record<string, unknown>; nextRunAt?: string; dependencies?: string[] }): DurableJob {
  if (input.kind === 'analysis' && input.subject?.type === 'project') throw new Error('Project model analysis has been retired; use refreshProjectRisk');
  // Subjectless regional/global discovery otherwise shares deterministic keys across datasets.
  const key = state.dataset === 'demo' && !input.subject ? `demo-${input.key}` : input.key;
  const existing = state.jobs.find(job => job.idempotencyKey === key);
  if (existing) return existing;
  const now = new Date().toISOString();
  const id = `job-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
  const job: DurableJob = { id, kind: input.kind, status: 'queued', idempotencyKey: key, subject: input.subject || null, sourceId: input.sourceId || null, regionId: input.regionId || null, payload: input.payload || {}, attempts: 0, maxAttempts: 5, progress: 0, stage: null, error: null, result: null, createdAt: now, startedAt: null, finishedAt: null, nextRunAt: input.nextRunAt || now, dependencies: input.dependencies || [], costUsd: null, inputVersionIds: [...new Set(input.inputVersionIds || [])].sort(), cancelRequested: false };
  state.jobs.push(job);
  if (job.subject) {
    const entity = job.subject.type === 'project' ? state.projects.find(p => p.id === job.subject!.id) : job.subject.type === 'company' ? state.companies.find(c => c.id === job.subject!.id) : state.materials.find(m => m.id === job.subject!.id);
    if (entity && job.kind === 'analysis') { entity.report.status = 'queued'; if ('updateStatus' in entity) entity.updateStatus = 'queued'; }
  }
  return job;
}

export function enqueueAnalysisInState(state: StoreState, subject: Subject, inputVersionIds: string[], options?: { immediate?: boolean; dependencies?: string[]; rulesVersion?: string; inputFingerprint?: string; supersedesRunId?: string }): DurableJob {
  if (subject.type === 'project') throw new Error('Project model analysis has been retired; use refreshProjectRisk');
  const config = getConfig();
  const versions = [...new Set(inputVersionIds)].sort();
  const extractions=state.materials.flatMap(m=>m.versions.filter(v=>versions.includes(v.sourceVersionId)).map(v=>[v.id,v.extractionVersion,v.id===m.currentVersionId]));
  const bindings=subject.type==='material'?state.materials.find(m=>m.id===subject.id)?.links:state.companies.find(c=>c.id===subject.id)?.relations;
  const key = createHash('sha256').update(canonicalJson({ subject: { type: subject.type, id: subject.id }, versions, extractions, bindings, ...(options?.inputFingerprint ? { inputFingerprint: options.inputFingerprint } : {}), ...(options?.supersedesRunId ? { supersedesRunId: options.supersedesRunId } : {}), risk:state.riskFacts.filter(f=>f.subject.type===subject.type&&f.subject.id===subject.id), laws:state.lawChunks.map(c=>[c.id,c.contentHash]), rulesVersion: options?.rulesVersion || config.analysisRulesVersion, analysisVersion: config.analysisVersion, model: process.env.ANALYSIS_MODEL || 'unconfigured' })).digest('hex');
  const material=subject.type==='material'?state.materials.find(m=>m.id===subject.id):null;
  const schedule=material?state.sources.find(s=>s.id===material.sourceId)?.schedule:null;
  const nextRunAt = options?.immediate ? new Date().toISOString() : nextAnalysisWindow(schedule?.timezone||config.timezone,schedule?.analysisHour??config.analysisHour);
  const job=createJobInState(state, { kind: 'analysis', key: `analysis-${key}`, subject, inputVersionIds: versions, nextRunAt, dependencies: options?.dependencies, payload: { rulesVersion: options?.rulesVersion || config.analysisRulesVersion, analysisVersion: config.analysisVersion } });
  if(options?.immediate&&job.status==='queued'&&!job.cancelRequested&&Date.parse(job.nextRunAt)>Date.parse(nextRunAt))job.nextRunAt=nextRunAt;
  if(options?.immediate&&job.status==='completed'&&!job.cancelRequested){
    job.status='queued';job.progress=0;job.stage=null;job.startedAt=null;job.finishedAt=null;job.error=null;job.nextRunAt=nextRunAt;
  }
  return job;
}

export function nextAnalysisWindow(timezone: string, hour: number, from = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', minute: '2-digit' });
  const initial = Object.fromEntries(formatter.formatToParts(from).map(part => [part.type, part.value]));
  if (Number(initial.hour) === hour) return from.toISOString();
  // Search UTC minutes, including the next day when DST skips the requested local hour.
  const candidate = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  for (let minute = 0; minute < 50 * 60; minute++) {
    const parts = Object.fromEntries(formatter.formatToParts(candidate).map(part => [part.type, part.value]));
    if (Number(parts.hour) === hour && parts.minute === '00') return candidate.toISOString();
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  }
  throw new Error('Не удалось вычислить время ночной обработки');
}

const priorityReady = new Map<string, Promise<void>>();

/** Existing FIFO work must not outrank interactive research just because BullMQ defaults to priority zero. */
async function initializeQueuePriorities(): Promise<void> {
  for (const kind of ['collector', 'analysis', 'readings'] as const) {
    if (!priorityReady.has(kind)) {
      const queue = getQueue(kind);
      const ready = (async () => {
        const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized'], 0, -1);
        for (const job of jobs) if (job.priority === 0) await job.changePriority({ priority: 100 });
      })();
      priorityReady.set(kind, ready);
      ready.catch(() => priorityReady.delete(kind));
    }
    await priorityReady.get(kind);
  }
}

export async function dispatchPendingJobs(): Promise<{ dispatched: number; waiting: number }> {
  if (closing) return Promise.reject(new Error('Очереди останавливаются'));
  // A caller may have just committed work after the active dispatch took its SQL snapshot.
  if (dispatching) await dispatching;
  if (closing) throw new Error('Очереди останавливаются');
  if (!dispatching) {
    dispatching = dispatchJobs();
    const finished = () => { dispatching = undefined; };
    void dispatching.then(finished, finished);
  }
  return dispatching;
}

async function dispatchJobs(): Promise<{ dispatched: number; waiting: number }> {
  await initializeQueuePriorities();
  const [nativeGalleryJobs,nativeAdJobs] = await Promise.all([readPriorityNativeGalleryJobs(),readPriorityNativeAdPreviewJobs()]);
  // Material mentions affect queue order only; checked quick matches keep their existing detail-pass priority.
  const pending=await getPool().query<{payload:DurableJob;blocked:boolean;priority:number}>(`WITH pending AS (
    SELECT j.id,j.next_run_at,j.payload,
      EXISTS(SELECT 1 FROM unnest(j.dependencies) d(id) LEFT JOIN jobs dependency ON dependency.id=d.id
        WHERE dependency.status IS DISTINCT FROM 'completed') AS blocked,
      CASE WHEN j.kind='project_overview' THEN 5
        WHEN j.kind='fetch' AND j.payload#>>'{payload,operation}'='image' AND j.payload#>>'{payload,purpose}'='document_preview' THEN 1
        WHEN j.kind='extract' AND j.payload#>>'{payload,purpose}'='material_semantics' THEN
          CASE WHEN j.payload#>'{payload,materialRelevanceChecked}'='true'::jsonb THEN 10
            WHEN j.payload#>>'{payload,targetPriorityHint}'='high' THEN 2 ELSE 20 END
        WHEN j.payload#>'{payload,critical}'='true'::jsonb THEN CASE WHEN j.payload#>>'{payload,operation}'='research-source' THEN
          CASE WHEN j.payload->>'sourceId' IN ('homeportal-search','public-web-search') THEN 1
            WHEN j.payload#>'{payload,fast}'='true'::jsonb THEN 2 ELSE 5 END ELSE 1 END
        WHEN j.kind='discovery' AND j.payload#>>'{payload,operation}'='research-source'
          AND j.payload#>'{payload,critical}'='false'::jsonb
          AND j.payload#>'{payload,fast}'='true'::jsonb AND j.payload->>'stage'='source-pagination'
          AND EXISTS (SELECT 1 FROM jobs root JOIN sources source ON source.id=j.payload->>'sourceId'
            WHERE root.dataset=j.dataset AND root.id=j.payload#>>'{payload,researchRequestId}'
              AND root.kind='discovery' AND root.status IN ('queued','running','waiting') AND NOT root.cancel_requested
              AND root.payload#>>'{payload,operation}'='research-request'
              AND root.payload#>'{payload,critical}'='true'::jsonb AND root.payload#>'{payload,sourceJobIds}' ? j.id)
          THEN 4
        WHEN j.kind='discovery' AND j.source_id='public-web-search' AND j.subject_type='project'
          AND j.payload#>'{payload,instagramProfileCandidateMaterial}' IS NOT NULL THEN 3
        WHEN j.kind='discovery' AND j.subject_type='project'
          AND j.source_id IN ('krisha-projects','public-web-search','project-documents') THEN 15
        WHEN j.id=ANY($1::text[]) THEN 5 WHEN j.id=ANY($2::text[]) THEN 10 ELSE 100 END AS priority
    FROM jobs j WHERE j.dataset=${getActiveDatasetSql()} AND j.status IN ('queued','running') AND NOT j.cancel_requested
      AND NOT (j.kind='analysis' AND j.payload#>>'{subject,type}'='project')
  ) SELECT payload,blocked,priority FROM pending
    ORDER BY CASE WHEN blocked THEN 100 ELSE priority END,next_run_at,id LIMIT 1000`,[[...nativeAdJobs],[...nativeGalleryJobs]]);
  let dispatched = 0;
  let waiting = 0;
  for (const row of pending.rows) {
    const job=row.payload;
    if(job.kind==='analysis'&&job.subject?.type==='project')continue;
    if(row.blocked){waiting++;continue;}
    const queue = getQueue(job.kind === 'analysis' || job.kind === 'project_overview' ? 'analysis' : job.payload.operation === 'image' ? 'images' : job.kind === 'extract' && job.payload.purpose === 'material_semantics' ? 'readings' : 'collector');
    const data = job.kind === 'project_overview' ? { jobId: job.id, subject: job.subject, sourceVersionIds: job.inputVersionIds, rulesVersion: 'project-overview', analysisVersion: 'project-overview' } : job.kind === 'analysis' ? { jobId: job.id, subject: job.subject, sourceVersionIds: job.inputVersionIds, rulesVersion: job.payload.rulesVersion || getConfig().analysisRulesVersion, analysisVersion: job.payload.analysisVersion || getConfig().analysisVersion } : { jobId: job.id };
    const priority = row.priority;
    const existing = await queue.getJob(job.id);
    if (!existing) {
      await queue.add(job.kind, data, { jobId: job.id, priority, delay: Math.max(0, new Date(job.nextRunAt).getTime() - Date.now()), attempts: job.maxAttempts, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: { age: 14 * 86400, count: 5000 }, removeOnFail: { age: 30 * 86400, count: 5000 } });
      dispatched++;
    } else {
      const status=await existing.getState();
      if (['waiting', 'delayed', 'prioritized', 'failed', 'completed'].includes(status) && existing.priority !== priority) await existing.changePriority({ priority });
      if (status === 'delayed') {
        const remaining = Math.max(0, new Date(job.nextRunAt).getTime() - Date.now());
        if (!remaining) await existing.promote();
      }
      if(status==='failed'||status==='completed'){
        const delay=Math.max(0,new Date(job.nextRunAt).getTime()-Date.now());
        if(delay){await existing.remove();await queue.add(job.kind,data,{jobId:job.id,priority,delay,attempts:job.maxAttempts,backoff:{type:'exponential',delay:5000},removeOnComplete:{age:14*86400,count:5000},removeOnFail:{age:30*86400,count:5000}});}
        else await existing.retry(status);
        dispatched++;
      }
    }
  }
  return { dispatched, waiting };
}

export async function setJobState(id: string, update: Partial<Pick<DurableJob, 'status' | 'stage' | 'progress' | 'error' | 'result' | 'costUsd' | 'nextRunAt'>>): Promise<DurableJob> {
  const apply=(job:DurableJob):DurableJob=>{
    if(job.cancelRequested&&update.status==='running')throw new Error('Задание остановлено оператором');
    if(update.status==='running'){job.attempts++;job.startedAt||=new Date().toISOString();}
    Object.assign(job,update);
    if(job.cancelRequested)job.status='cancelled';
    if(['completed','failed','cancelled','needs_configuration','needs_user_action'].includes(job.status))job.finishedAt=new Date().toISOString();
    else if (job.status === 'queued' || job.status === 'running') job.finishedAt = null;
    return job;
  };
  return transaction(async client=>{
    const row=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE id=$1 AND dataset=${getActiveDatasetSql()} FOR UPDATE`,[id]);
    if(!row.rows[0])throw new Error('Задание не найдено');
    const job=apply(row.rows[0].payload);
    await client.query('UPDATE jobs SET status=$2,attempts=$3,progress=$4,stage=$5,error=$6,started_at=$7,finished_at=$8,next_run_at=$9,cost_usd=$10,payload=$11 WHERE id=$1',[id,job.status,job.attempts,job.progress,job.stage,job.error,job.startedAt,job.finishedAt,job.nextRunAt,job.costUsd,JSON.stringify(job)]);
    return job;
  });
}

export async function closeQueues(): Promise<void> {
  if (closing) return closing;
  closing = (async () => {
    const currentQueues = Object.values(queues);
    const current = connection;
    connection = undefined;
    delete queues.collector;
    delete queues.analysis;
    delete queues.images;
    delete queues.readings;
    // QUIT can wait forever in ioredis's offline queue. SQL owns pending work, so disconnect it on shutdown.
    current?.disconnect();
    const results = await Promise.allSettled(currentQueues.map(queue => queue.close()));
    // The dispatch caller still receives its original result or error; no dispatch can reopen resources while closing.
    if (dispatching) await Promise.allSettled([dispatching]);
    priorityReady.clear();
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Не удалось закрыть очереди');
  })();
  try { await closing; }
  finally { closing = undefined; }
}
