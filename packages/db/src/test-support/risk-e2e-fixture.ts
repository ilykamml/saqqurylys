import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { ANALYSIS_VERSION, RULES_VERSION } from '../../../analysis-contracts/src/types.js';
import type { AnalysisReport, AnalysisRunner, PreparedAnalysis, Subject } from '../../../analysis-contracts/src/types.js';
import { requireDatabaseUrl } from '../../../config/src/index.js';
import { createRegions } from '../../../domain/src/demo.js';
import { createSources } from '../../../domain/src/sources.js';
import type { ReportVersion } from '../../../domain/src/index.js';
import { recoveryLimits } from './recovery-fixture.js';
import type * as DbClient from '../client.js';
import type * as DbState from '../state.js';
import type * as DbQueue from '../queue.js';
import type * as DbService from '../service.js';
import type * as DbResearch from '../research-requests.js';
import type * as Collector from '../../../../apps/collector/src/worker.js';
import type * as CollectorResearch from '../../../../apps/collector/src/research-requests.js';
import type * as Analysis from '../../../../apps/analysis/src/pipeline.js';
import type * as Repository from '../analysis-repository.js';
import type * as Storage from '../storage.js';
import type * as Connectors from '../../../connectors/src/index.js';

const execute = promisify(execFile);

// Do not move these imports to module scope: storage captures STORAGE_DIR when first imported.
async function loadRuntime() {
  const client = await import('../client.js');
  const state = await import('../state.js');
  const queue = await import('../queue.js');
  const service = await import('../service.js');
  const research = await import('../research-requests.js');
  const worker = await import('../../../../apps/collector/src/worker.js');
  const { reconcileResearchRequest } = await import('../../../../apps/collector/src/research-requests.js');
  const { analysisRepository } = await import('../analysis-repository.js');
  const { processAnalysisJob } = await import('../../../../apps/analysis/src/pipeline.js');
  const { storage, LocalStorage } = await import('../storage.js');
  const { SafeHttpClient } = await import('../../../connectors/src/index.js');
  return { getPool: client.getPool, closeDatabase: client.closeDatabase, mutateState: state.mutateState, readState: state.readState,
    queue, service, research, worker, reconcileResearchRequest, analysisRepository, processAnalysisJob,
    storage, LocalStorage, SafeHttpClient, collectOnce: worker.collectOnce, runCollectionJob: worker.runCollectionJob,
    createResearchRequest: research.createResearchRequest, readResearchRequest: research.readResearchRequest,
    requestRefresh: service.requestRefresh, getProject: service.getProject, getReport: service.getReport,
    getMaterial: service.getMaterial, getMaterialsForReport: service.getMaterialsForReport };
}

export type RiskE2ePublication = { report: ReportVersion; body: AnalysisReport; runId: string; prepared: PreparedAnalysis };
export interface RiskE2eFixture {
  getPool: typeof DbClient.getPool;
  mutateState: typeof DbState.mutateState;
  readState: typeof DbState.readState;
  queue: typeof DbQueue;
  service: typeof DbService;
  research: typeof DbResearch;
  worker: typeof Collector;
  storage: typeof Storage.storage;
  SafeHttpClient: typeof Connectors.SafeHttpClient;
  analysisRepository: typeof Repository.analysisRepository;
  processAnalysisJob: typeof Analysis.processAnalysisJob;
  collectOnce: typeof Collector.collectOnce;
  runCollectionJob: typeof Collector.runCollectionJob;
  reconcileResearchRequest: typeof CollectorResearch.reconcileResearchRequest;
  createResearchRequest: typeof DbResearch.createResearchRequest;
  readResearchRequest: typeof DbResearch.readResearchRequest;
  requestRefresh: typeof DbService.requestRefresh;
  getProject: typeof DbService.getProject;
  getReport: typeof DbService.getReport;
  getMaterial: typeof DbService.getMaterial;
  getMaterialsForReport: typeof DbService.getMaterialsForReport;
  publish(subject: Subject, runner: AnalysisRunner, sourceVersionIds?: string[], jobId?: string): Promise<RiskE2ePublication>;
  publishProject(projectId: string, runner: AnalysisRunner): Promise<RiskE2ePublication>;
}

/** One call per test file: real PostgreSQL, private storage and Redis, all owned and disposable.
 * Only source descriptors/regions are initialized; projects, identities, bindings and facts must come
 * from each test's ordinary research/collection flow. No model or network transport is mocked here.
 */
export async function withRiskE2e(prefix: string, sourceIds: readonly string[], run: (fixture: RiskE2eFixture) => Promise<void>): Promise<void> {
  assert.match(prefix, /^[a-z][a-z0-9_]{0,15}$/);
  const environment = { ...process.env };
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `saq_risk_${prefix}_${suffix}`;
  const redisName = `saq-risk-${prefix}-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), `saq-risk-${prefix}-`));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let databaseCreated = false;
  let redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    databaseCreated = true;
    const databaseUrl = new URL(requireDatabaseUrl());
    databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.href;
    process.env.DEMO_MODE = 'false';
    process.env.STORAGE_DIR = directory;
    process.env.ANALYSIS_MODEL = 'gpt-6-luna';
    await execute('docker', ['run', '--detach', '--rm', '--pull=missing', '--name', redisName, '--memory', '128m', '--cpus', '0.25', '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/);
    process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;

    const { migrate } = await import('../migrate.js');
    const runtime = await loadRuntime();
    closeDatabase = runtime.closeDatabase;
    closeQueues = runtime.queue.closeQueues;
    await migrate();
    assert.ok(runtime.storage instanceof runtime.LocalStorage);
    assert.equal(runtime.storage.root, directory);
    assert.equal((await runtime.getPool().query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name, databaseName);
    await runtime.mutateState(state => {
      state.regions.push(...createRegions());
      const sources = createSources().filter(source => sourceIds.includes(source.id));
      assert.equal(sources.length, new Set(sourceIds).size, 'Every requested production source descriptor must exist');
      for (const source of sources) {
        source.schedule.minDelayMs = 0;
        source.schedule.maxRequestsPerRun = 20;
        state.sources.push(source);
      }
    }, { forceDatabase: true });

    const publish = async (subject: Subject, runner: AnalysisRunner, sourceVersionIds: string[] = [], jobId = randomUUID()): Promise<RiskE2ePublication> => {
      const result = await runtime.processAnalysisJob({ jobId, subject, sourceVersionIds,
        rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, {
        repository: runtime.analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits,
      });
      assert.ok(result.status === 'published' || result.status === 'already_published', JSON.stringify(result));
      if (result.status !== 'published' && result.status !== 'already_published') throw new Error('Synthetic report was not published');
      const report = await runtime.getReport(result.reportId);
      assert.ok(report, 'Publication must be readable through the public report service');
      const persisted = (await runtime.getPool().query<{ analysis_body: AnalysisReport; stages: { prepared: PreparedAnalysis } }>(
        'SELECT r.analysis_body,a.stages FROM report_versions r JOIN analysis_runs a ON a.id=r.run_id WHERE r.id=$1', [result.reportId],
      )).rows[0];
      assert.ok(persisted?.analysis_body && persisted.stages.prepared, 'Read the actual immutable report and durable analysis context');
      return { report, body: persisted.analysis_body, runId: result.runId, prepared: persisted.stages.prepared };
    };
    const publishProject = async (projectId: string, runner: AnalysisRunner): Promise<RiskE2ePublication> => {
      const subject = { type: 'project' as const, id: projectId };
      const context = await runtime.analysisRepository.readAnalysisContext(subject);
      for (const material of context.materials) {
        const versions = context.sourceVersions.filter(version => version.materialId === material.id).map(version => version.id);
        if (versions.length) await publish({ type: 'material', id: material.id }, runner, versions);
      }
      return publish(subject, runner);
    };
    await run({ ...runtime, publish, publishProject });
  } finally {
    const errors: unknown[] = [];
    for (const cleanup of [
      async () => { await closeQueues?.(); },
      async () => { await closeDatabase?.(); },
      async () => { if (redisCreated) await execute('docker', ['stop', redisName]); },
      async () => { if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`); },
      async () => { await admin.end(); },
      async () => { await rm(directory, { recursive: true, force: true }); },
    ]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
    if (errors.length) throw new AggregateError(errors, 'Failed to clean up owned synthetic E2E resources');
  }
}
