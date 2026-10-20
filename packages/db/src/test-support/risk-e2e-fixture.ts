import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import type { TestContext } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { ANALYSIS_VERSION, RULES_VERSION } from '../../../analysis-contracts/src/types.js';
import type { AnalysisContext, AnalysisReport, AnalysisRunner, PreparedAnalysis, Subject } from '../../../analysis-contracts/src/types.js';
import { requireDatabaseUrl } from '../../../config/src/index.js';
import { createRegions } from '../../../domain/src/demo.js';
import { createSources } from '../../../domain/src/sources.js';
import type { ReportVersion } from '../../../domain/src/index.js';
import { recoveryLimits } from './recovery-fixture.js';
import { capturedSubjectReview } from '../../../../apps/collector/src/test-support/material-review.js';
import type * as DbClient from '../client.js';
import type * as DbState from '../state.js';
import type * as DbQueue from '../queue.js';
import type * as DbService from '../service.js';
import type * as DbResearch from '../research-requests.js';
import type * as DbIngest from '../ingest.js';
import type * as Collector from '../../../../apps/collector/src/worker.js';
import type * as CollectorResearch from '../../../../apps/collector/src/research-requests.js';
import type * as Analysis from '../../../../apps/analysis/src/pipeline.js';
import type * as Repository from '../analysis-repository.js';
import type * as Storage from '../storage.js';
import type * as Connectors from '../../../connectors/src/index.js';

const execute = promisify(execFile);
type MetaCollectionRequest = { query: string; limit: number; after?: string; sessionId: string; collationToken: string; publicAddress: string };
type RecordedMetaAd = { id: number | string; text: string; pageId?: string; pageName?: string; firstShownAt?: string };

/** Source-only reading recording, checked against the acquired capture by the ordinary collector. */
export async function recordMaterialReading(t: TestContext, subjects: Parameters<typeof capturedSubjectReview>[1],
  linkRelations: Parameters<typeof capturedSubjectReview>[2] = {}): Promise<void> {
  const { materialParser } = await import('../../../../apps/collector/src/context.js');
  t.mock.method(materialParser, 'run', async (input: Parameters<typeof materialParser.run>[0]) => {
    const review = capturedSubjectReview(input, subjects, linkRelations);
    for (const entity of review.entities) for (const block of input.capture.blocks) {
      const quote = input.capture.text.slice(block.start, block.end);
      if (!quote.toLocaleLowerCase().includes(entity.name.toLocaleLowerCase())
        || entity.evidence.some(proof => proof.kind === 'block' && proof.index === block.index)) continue;
      entity.evidence.push({ kind: 'block', index: block.index, start: 0, end: quote.length, quote });
    }
    return review;
  });
}

/** Record only the external native-library bridge; production admission, capture and normalization still run. */
export function recordMetaCollection(t: TestContext, response: (request: MetaCollectionRequest) => {
  ads: RecordedMetaAd[]; after?: string | null; error?: string; httpStatus?: number;
}): MetaCollectionRequest[] {
  const calls: MetaCollectionRequest[] = [];
  const originalSpawn = childProcess.spawn;
  const mocked = t.mock.method(childProcess, 'spawn', ((command: string, args: readonly string[] = [], options?: childProcess.SpawnOptions) => {
    if (!Array.isArray(args) || !args.some(arg => String(arg).endsWith('/packages/connectors/meta_ads_collect.py'))) {
      return originalSpawn(command, args, options ?? {});
    }
    const child = new childProcess.ChildProcess();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    const stdin = new Writable({
      write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
      final(callback) {
        queueMicrotask(() => {
          try {
            const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MetaCollectionRequest;
            calls.push(request);
            const recorded = response(request);
            if (recorded.error) {
              stdout.end(JSON.stringify({ error: { message: recorded.error, ...(recorded.httpStatus === undefined ? {} : { httpStatus: recorded.httpStatus }) } }));
              child.emit('close', 0);
              return;
            }
            const ads = recorded.ads.map(ad => {
              const firstShownAt = ad.firstShownAt ?? '2026-09-16T00:00:00.000Z';
              const api = { ad_archive_id: String(ad.id), page_id: ad.pageId ?? '229900',
                page_name: ad.pageName ?? 'ТОО «Записанная Витрина»', start_date: Date.parse(firstShownAt) / 1000, end_date: null,
                snapshot: { body: { text: ad.text } } };
              return { row: api, projection: { id: api.ad_archive_id, page: { id: api.page_id, name: api.page_name },
                creatives: [{ body: ad.text }], delivery_start_time: firstShownAt, delivery_stop_time: null,
                api_fields: { ...api.snapshot, ...api } } };
            });
            const raw = JSON.stringify({ data: { ad_library_main: { search_results_connection: {
              edges: ads.map(ad => ({ node: { collated_results: [ad.row] } })),
              page_info: { has_next_page: Boolean(recorded.after), end_cursor: recorded.after ?? null },
            } } } });
            stdout.end(JSON.stringify({ version: 'meta-ads-collector==1.6.0', raw: Buffer.from(raw).toString('base64'),
              ads: ads.map(ad => ad.projection), after: recorded.after ?? null }));
            child.emit('close', 0);
          } catch (error) {
            stderr.end(error instanceof Error ? error.message : String(error));
            child.emit('close', 1);
          }
        });
        callback();
      },
    });
    return Object.assign(child, { stdin, stdout, stderr, kill: () => true });
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  return calls;
}


// Do not move these imports to module scope: storage captures STORAGE_DIR when first imported.
async function loadRuntime() {
  const client = await import('../client.js');
  const state = await import('../state.js');
  const queue = await import('../queue.js');
  const service = await import('../service.js');
  const research = await import('../research-requests.js');
  const { readArchivedMaterialReview } = await import('../ingest.js');
  const worker = await import('../../../../apps/collector/src/worker.js');
  const { reconcileResearchRequest } = await import('../../../../apps/collector/src/research-requests.js');
  const { analysisRepository } = await import('../analysis-repository.js');
  const { processAnalysisJob } = await import('../../../../apps/analysis/src/pipeline.js');
  const { storage, LocalStorage } = await import('../storage.js');
  const { SafeHttpClient } = await import('../../../connectors/src/index.js');
  return { getPool: client.getPool, closeDatabase: client.closeDatabase, mutateState: state.mutateState, readState: state.readState,
    queue, service, research, worker, reconcileResearchRequest, readArchivedMaterialReview, analysisRepository, processAnalysisJob,
    storage, LocalStorage, SafeHttpClient, collectOnce: worker.collectOnce, runCollectionJob: worker.runCollectionJob,
    createResearchRequest: research.createResearchRequest, readResearchRequest: research.readResearchRequest,
    requestRefresh: service.requestRefresh, getProject: service.getProject, getReport: service.getReport,
    getMaterial: service.getMaterial, getMaterialsForReport: service.getMaterialsForReport };
}

export type RiskE2ePublication = { report: ReportVersion; body: AnalysisReport; runId: string; prepared: PreparedAnalysis };
export type RiskE2eCheckpoint = { report: ReportVersion; body: AnalysisReport; context: AnalysisContext };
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
  readArchivedMaterialReview: typeof DbIngest.readArchivedMaterialReview;
  createResearchRequest: typeof DbResearch.createResearchRequest;
  readResearchRequest: typeof DbResearch.readResearchRequest;
  requestRefresh: typeof DbService.requestRefresh;
  getProject: typeof DbService.getProject;
  getReport: typeof DbService.getReport;
  getMaterial: typeof DbService.getMaterial;
  getMaterialsForReport: typeof DbService.getMaterialsForReport;
  publish(subject: Subject, runner: AnalysisRunner, sourceVersionIds?: string[], jobId?: string): Promise<RiskE2ePublication>;
  publishProject(projectId: string): Promise<RiskE2eCheckpoint>;
  finishCollection(requestId: string): Promise<void>;
}

/** One call per test file: real PostgreSQL, private storage and Redis, all owned and disposable.
 * Only source descriptors/regions are initialized; projects, identities, bindings and facts must come
 * from each test's ordinary research/collection flow. No model or network transport is mocked here.
 * Set `retainDatabaseOnSuccess` only for a deliberately persistent isolated run; failed setup still drops its database.
 */
export async function withRiskE2e(prefix: string, sourceIds: readonly string[], run: (fixture: RiskE2eFixture) => Promise<void>,
  options: { retainDatabaseOnSuccess?: boolean } = {}): Promise<void> {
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
  let runCompleted = false;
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
    const finishCollection = async (requestId: string): Promise<void> => {
      for (let iteration = 0; iteration < 100; iteration++) {
        await runtime.reconcileResearchRequest(requestId);
        const snapshot = await runtime.research.loadResearchSnapshot(requestId);
        assert.ok(snapshot, 'The collection request must remain readable');
        const pending = snapshot.jobs.find(job => job.status === 'queued'
          && (job.payload.operation === 'research-source' || ['fetch', 'extract'].includes(job.kind)));
        if (!pending) {
          assert.ok(snapshot.progress.finishedAt, 'Collection must finish after all source and deferred extraction jobs settle');
          return;
        }
        await runtime.runCollectionJob(pending.id);
      }
      assert.fail('Collection did not settle within its bounded fixture job budget');
    };
    const publishProject = async (projectId: string): Promise<RiskE2eCheckpoint> => {
      const project = await runtime.getProject(projectId);
      const report = project?.report.report;
      assert.ok(report, 'Committed acquisitions and mutations must automatically persist an immutable evidence checkpoint');
      const persisted = (await runtime.getPool().query<{ analysis_body: AnalysisReport }>(
        'SELECT analysis_body FROM report_versions WHERE id=$1', [report.id],
      )).rows[0];
      assert.ok(persisted?.analysis_body);
      const context = await runtime.analysisRepository.readAnalysisContext({ type: 'project', id: projectId });
      return { report, body: persisted.analysis_body, context };
    };
    await run({ ...runtime, publish, publishProject, finishCollection });
    runCompleted = true;
  } finally {
    const errors: unknown[] = [];
    for (const cleanup of [
      async () => { await closeQueues?.(); },
      async () => { await closeDatabase?.(); },
      async () => { if (redisCreated) await execute('docker', ['stop', redisName]); },
      async () => { if (databaseCreated && !(options.retainDatabaseOnSuccess && runCompleted)) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`); },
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
