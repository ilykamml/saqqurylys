import { getActiveDatasetSql } from '../../config/src/index.js';
import type { AnalysisRepository } from '../../analysis-contracts/src/types.js';
import type { DurableJob } from '../../domain/src/index.js';
import { transaction } from './client.js';
import type { StoredAnalysisRun } from './state.js';

export async function saveProductionAnalysisStage(runId:string,stage:string,payload:unknown):Promise<void>{
  if(stage.startsWith('__'))throw new Error('Зарезервированное имя этапа');
  await transaction(async client=>{
    // Scoped publication locks the job before its run; checkpoints must use the same order.
    const jobRow=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()} AND id=(SELECT job_id FROM analysis_runs WHERE id=$1) FOR UPDATE`,[runId]);const job=jobRow.rows[0]?.payload;if(!job)throw new Error('Задание анализа выбранного набора не найдено');
    const row=await client.query<{payload:StoredAnalysisRun}>('SELECT payload FROM analysis_runs WHERE id=$1 FOR UPDATE',[runId]);const run=row.rows[0]?.payload;if(!run)throw new Error('Запуск анализа не найден');if(run.status==='published')return;
    if(job?.cancelRequested)throw new Error('Задание остановлено оператором');
    run.stages[stage]=payload;run.leaseUntil=new Date(Date.now()+30*60_000).toISOString();
    await client.query('UPDATE analysis_runs SET stages=$2,lease_until=$3,payload=$4 WHERE id=$1',[run.id,JSON.stringify(run.stages),run.leaseUntil,JSON.stringify(run)]);
    if(job){const progress:Record<string,number>={prepared:25,invocation:40,narrative:75,validated:90};job.stage=stage;job.progress=progress[stage]||job.progress;await client.query('UPDATE jobs SET stage=$2,progress=$3,payload=$4 WHERE id=$1',[job.id,job.stage,job.progress,JSON.stringify(job)]);}
  });
}

export async function failProductionAnalysisJob(...[runId,status,error]:Parameters<AnalysisRepository['failAnalysisJob']>):Promise<void>{
  await transaction(async client=>{
    const jobRow=await client.query<{payload:DurableJob}>(`SELECT payload FROM jobs WHERE dataset=${getActiveDatasetSql()} AND id=(SELECT job_id FROM analysis_runs WHERE id=$1) FOR UPDATE`,[runId]);const job=jobRow.rows[0]?.payload;if(!job)throw new Error('Задание анализа выбранного набора не найдено');
    const row=await client.query<{payload:StoredAnalysisRun}>('SELECT payload FROM analysis_runs WHERE id=$1 FOR UPDATE',[runId]);const run=row.rows[0]?.payload;if(!run)throw new Error('Запуск анализа не найден');if(run.status==='published')return;
    run.status=status;run.error=error;run.finishedAt=new Date().toISOString();run.leaseUntil=null;
    await client.query('UPDATE analysis_runs SET status=$2,error=$3,finished_at=$4,lease_until=NULL,payload=$5 WHERE id=$1',[run.id,status,JSON.stringify(error),run.finishedAt,JSON.stringify(run)]);
    if(job){job.error=`${error.code}: ${error.message}`;job.status=job.cancelRequested?'cancelled':error.code==='dependency_missing'?'waiting':status==='needs_configuration'?'needs_configuration':'failed';job.finishedAt=run.finishedAt;await client.query('UPDATE jobs SET status=$2,error=$3,finished_at=$4,payload=$5 WHERE id=$1',[job.id,job.status,job.error,job.finishedAt,JSON.stringify(job)]);}
    const tables={project:'projects',company:'companies',material:'materials'} as const;
    const reportStatus=status==='needs_configuration'?'needs_configuration':'failed';
    const update=run.subject.type==='project'?"jsonb_set(jsonb_set(jsonb_set(payload,'{report,status}',to_jsonb($2::text)),'{report,lastError}',to_jsonb($3::text)),'{updateStatus}',to_jsonb($2::text))":"jsonb_set(jsonb_set(payload,'{report,status}',to_jsonb($2::text)),'{report,lastError}',to_jsonb($3::text))";
    await client.query(`UPDATE ${tables[run.subject.type]} SET payload=${update} WHERE id=$1 AND dataset=${getActiveDatasetSql()} AND COALESCE((payload#>>'{report,report,publishedAt}')::timestamptz,'-infinity'::timestamptz)<=$4::timestamptz`,[run.subject.id,reportStatus,error.message,run.startedAt]);
  });
}
