import { Worker } from 'bullmq';
import Redis from 'ioredis';
import type { AnalysisRepository, AnalysisRequest, AnalysisRunner } from '../../../analysis-contracts/src/types.js';
import { processAnalysisJob } from '../../../../apps/analysis/src/pipeline.js';
import { startAnalysisWorker } from '../../../../apps/analysis/src/worker.js';
import { analysisRepository } from '../analysis-repository.js';
import { closeDatabase } from '../client.js';
import { ANALYSIS_QUEUE, setJobState } from '../queue.js';
import { readJob } from '../reads.js';
import { recordedResult, recoveryLimits } from './recovery-fixture.js';

const endpoint = process.env.SAQ_RECOVERY_RUNNER_URL;
if (!endpoint || !process.env.SAQ_RECOVERY_CHILD || !process.env.REDIS_URL) throw new Error('This worker only runs inside the isolated recovery test');
const notify = (event: string, detail: Record<string, unknown> = {}) => process.send?.({ event, ...detail });
const runner: AnalysisRunner = {
  id: 'controlled-recovery', version: 'controlled-recovery-1',
  async run(_request, prepared, options) {
    let sessionId = options.resumeSessionId;
    if (!sessionId) {
      const response = await fetch(`${endpoint}/start`, { method: 'POST', signal: options.signal });
      if (!response.ok) throw new Error('Controlled runner could not start');
      const session: unknown = await response.json();
      if (!session || typeof session !== 'object' || !('sessionId' in session) || typeof session.sessionId !== 'string') throw new Error('Controlled runner returned an invalid session');
      sessionId = session.sessionId;
    }
    await options.onSession?.(sessionId);
    notify('invocation', { sessionId, resumed: Boolean(options.resumeSessionId), startedAt: options.startedAt });
    const response = await fetch(`${endpoint}/session/${sessionId}`, { signal: options.signal });
    if (!response.ok) throw new Error('Controlled session was not found');
    const completion: unknown = await response.json();
    if (!completion || typeof completion !== 'object' || !('complete' in completion) || completion.complete !== true) throw new Error('Controlled request did not complete');
    return recordedResult(prepared, sessionId);
  },
};
const repository: AnalysisRepository = {
  ...analysisRepository,
  async saveAnalysisStage(runId, stage, payload) {
    await analysisRepository.saveAnalysisStage(runId, stage, payload);
    if (stage === 'narrative' && process.env.SAQ_RECOVERY_PAUSE_NARRATIVE === '1') {
      notify('narrative', { runId });
      await Promise.withResolvers<void>().promise;
    }
  },
};
let worker: Worker<AnalysisRequest> | undefined;
if (process.env.SAQ_RECOVERY_RUNTIME === '1') {
  worker = await startAnalysisWorker(runner);
  if (!worker) process.disconnect?.();
  else worker.once('closed', () => { process.disconnect?.(); });
} else {
  const connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
  worker = new Worker<AnalysisRequest>(ANALYSIS_QUEUE, async job => {
    const durable = await readJob(job.data.jobId);
    if (!durable || durable.cancelRequested || durable.status === 'cancelled') return { status: 'cancelled' };
    await setJobState(job.data.jobId, { status: 'running', stage: 'analysis', progress: 5, error: null });
    return processAnalysisJob(job.data, { repository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
  }, { connection, concurrency: 1, lockDuration: 600, stalledInterval: 150 });
  process.once('SIGTERM', () => {
    void worker!.close().then(() => connection.quit()).then(closeDatabase).then(() => { process.disconnect?.(); });
  });
}
if (worker) {
  worker.on('completed', (job, result) => notify('completed', { jobId: job.id, result }));
  worker.on('failed', (job, error) => notify('failed', { jobId: job?.id, error: error.message }));
  worker.on('error', error => notify('error', { message: error.message }));
  await worker.waitUntilReady();
  notify('ready');
}
