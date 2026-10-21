import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect as connectTcp, createServer as createTcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { UnrecoverableError, Worker } from 'bullmq';
import Redis from 'ioredis';
import pg from 'pg';
import { ANALYSIS_VERSION, RULES_VERSION } from '../../analysis-contracts/src/types.js';
import type { AnalysisRequest, AnalysisRunner, PreparedAnalysis } from '../../analysis-contracts/src/types.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import type { Actor, DurableJob, Source } from '../../domain/src/index.js';
import { createRegions } from '../../domain/src/demo.js';
import { requireDatabaseUrl } from '../../config/src/index.js';
import type { PipelineResult } from '../../../apps/analysis/src/pipeline.js';
import { closeDatabase, getPool, transaction } from './client.js';
import type { IngestSourceResult } from './ingest.js';
import { migrate } from './migrate.js';
import { readJob } from './reads.js';
import { mutateState, readState, type StoredAnalysisRun } from './state.js';
import { recordedResult, recoveryLimits } from './test-support/recovery-fixture.js';

const execute = promisify(execFile);
const actor: Actor = { id: 'isolated-recovery-analyst', role: 'analyst' };
const integration = process.env.SAQ_RECOVERY_INTEGRATION === '1';
type IngestedRecovery = IngestSourceResult & { request: AnalysisRequest };
function source(id: string): Source {
  return { id, name: 'Изолированный тестовый источник', adapterId: 'official-page', baseUrl: 'https://example.test', transport: 'http', access: 'available', accessReason: null, rights: 'Только искусственные данные теста', authorization: 'none', enabled: false, discoveryEnabled: false, coverage: [], lastAttemptAt: null, lastSuccessAt: null, lastError: null, schedule: { intervalHours: 1, analysisHour: 1, timezone: 'Asia/Almaty', concurrency: 1, minDelayMs: 0, maxRequestsPerRun: 2 }, config: { publicDisplay: true }, recordsCount: 0, versionsCount: 0 };
}
function document(externalId: string, text = 'Искусственный документ для проверки восстановления.'): NormalizedSourceRecord {
  const hash = createHash('sha256').update(text).digest('hex');
  const url = `https://example.test/recovery/${externalId}`;
  return { sourceId: 'recovery-document', externalId, url, title: 'Искусственный документ', kind: 'document', fetchedAt: '2026-10-14T00:00:00.000Z', rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: 'recovery-parser-1', text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: 'page:1' }] }], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [{ sourceUrl: url, locator: 'page:1' }], metadata: {}, warnings: [] };
}
async function runFor(jobId: string): Promise<StoredAnalysisRun> {
  const result = await getPool().query<{ payload: StoredAnalysisRun }>('SELECT payload FROM analysis_runs WHERE job_id=$1', [jobId]);
  assert.equal(result.rowCount, 1);
  return result.rows[0]!.payload;
}
async function reportCount(materialId: string): Promise<number> {
  return Number((await getPool().query<{ count: string }>("SELECT count(*) FROM report_versions WHERE subject_type='material' AND subject_id=$1", [materialId])).rows[0]!.count);
}
function replayRunner() {
  return {
    id: 'recorded-recovery', version: 'recorded-recovery-1', invocations: 0,
    async run(_request: AnalysisRequest, prepared: PreparedAnalysis, options: Parameters<AnalysisRunner['run']>[2]) {
      this.invocations++;
      const result = recordedResult(prepared, `recorded-${this.invocations}`);
      await options.onSession?.(result.sessionId);
      return result;
    },
  };
}

async function dependencyGateway(target: string) {
  const destination = new URL(target);
  const sockets = new Set<Socket>();
  let available = false;
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => { /* Expected connection resets exercise dependency loss. */ });
    if (!available) { socket.resetAndDestroy(); return; }
    const upstream = connectTcp(Number(destination.port || (destination.protocol.startsWith('redis') ? 6379 : 5432)), destination.hostname);
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    upstream.on('error', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
    upstream.once('close', () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL(target);
  url.hostname = '127.0.0.1'; url.port = String(address.port);
  return {
    url: url.href,
    restore() { available = true; },
    interrupt() { available = false; for (const socket of sockets) socket.destroy(); },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

/** Opt-in: owns a disposable database, private storage, and an entirely separate Redis DB 0 and BullMQ namespace. */
test('isolated SQL and BullMQ recovery, checkpoints and collection scheduling', { skip: !integration, timeout: 180_000 }, async t => {
  const originalEnvironment = { ...process.env };
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `saq_recovery_${suffix}`;
  const redisName = `saq-recovery-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-recovery-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let databaseCreated = false;
  let redisCreated = false;
  let connection: Redis | undefined;
  let closeQueueConnections: (() => Promise<void>) | undefined;
  const children: ChildProcess[] = [];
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
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/);
    process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    // Queue admission imports image storage too; all storage consumers must follow STORAGE_DIR.
    const [{ processAnalysisJob }, { scheduleDueJobs }, { ingestSourceRecord, saveMaterialExtraction }, { cancelJob, retryJob, createProject, getProject, getCompany }, { LocalStorage, storage }, { analysisRepository }, { COLLECTOR_QUEUE, closeQueues, createJobInState, dispatchPendingJobs, getQueue, setJobState }] = await Promise.all([
      import('../../../apps/analysis/src/pipeline.js'),
      import('../../../apps/collector/src/worker.js'),
      import('./ingest.js'),
      import('./service.js'),
      import('./storage.js'),
      import('./analysis-repository.js'),
      import('./queue.js'),
    ]);
    closeQueueConnections = closeQueues;
    assert.ok(storage instanceof LocalStorage);
    assert.equal(storage.root, directory);
    const processRequest = (request: AnalysisRequest, runner: AnalysisRunner) => processAnalysisJob(request, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
    async function ingest(externalId: string, text?: string): Promise<IngestedRecovery> {
      const normalized = document(externalId, text);
      const result = await ingestSourceRecord({ normalized, immediateAnalysis: true });
      assert.ok(result.analysisJobId);
      const stored = await getPool().query<{ storage_key: string; public_storage_key: string }>('SELECT storage_key,public_storage_key FROM source_versions WHERE id=$1', [result.sourceVersionId]);
      assert.equal(stored.rowCount, 1);
      for (const visibility of ['private', 'public'] as const) {
        const key = stored.rows[0]![visibility === 'private' ? 'storage_key' : 'public_storage_key'];
        assert.equal(key, `${visibility}/${normalized.rawHash.slice(0, 2)}/${normalized.rawHash}`);
        assert.equal(await readFile(join(directory, key), 'utf8'), normalized.text);
      }
      const request: AnalysisRequest = { jobId: result.analysisJobId, subject: { type: 'material', id: result.materialId }, sourceVersionIds: [result.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      return { ...result, request };
    }
    connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    await connection.ping();
    await migrate();
    assert.equal((await getPool().query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name, databaseName);
    await mutateState(state => { state.sources.push(source('recovery-document')); }, { forceDatabase: true });
    await t.test('queue priority favors native Instagram inventory ahead of pagination without boosting other public-web work', async () => {
      const suffix = randomUUID().replaceAll('-', '');
      const fixture = await mutateState(state => {
        const sourceIds = ['fast-continuation', 'fast-first', 'auxiliary-first', 'orphan-continuation', 'cancelled-continuation']
          .map(id => `queue-fairness-${suffix}-${id}`);
        const fixtureSources = ['public-web-search', 'krisha-projects', 'google-news', 'qazreestr'];
        const addedSources = fixtureSources.filter(id => !state.sources.some(candidate => candidate.id === id));
        state.sources.push(...sourceIds.map(source), ...addedSources.map(source));
        const root = createJobInState(state, { kind: 'discovery', key: `queue-fairness-root-${suffix}`,
          payload: { operation: 'research-request', critical: true, sourceJobIds: [] } });
        root.status = 'waiting';
        const child = (id: string, sourceId: string, fields: { critical: boolean; fast: boolean; continuation?: boolean; researchRequestId?: string }) => {
          const job = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-${id}`, sourceId,
            payload: { operation: 'research-source', researchRequestId: fields.researchRequestId ?? root.id,
              critical: fields.critical, ...(fields.fast ? { fast: true } : {}) } });
          if (fields.continuation) job.stage = 'source-pagination';
          return job;
        };
        const continuation = child('continuation', sourceIds[0]!, { critical: false, fast: true, continuation: true });
        const fastFirst = child('fast-first', sourceIds[1]!, { critical: true, fast: true });
        const auxiliaryFirst = child('auxiliary-first', sourceIds[2]!, { critical: true, fast: false });
        root.payload.sourceJobIds = [continuation.id, fastFirst.id, auxiliaryFirst.id];
        const orphan = child('orphan', sourceIds[3]!, { critical: false, fast: true, continuation: true, researchRequestId: `missing-${suffix}` });
        const cancelledRoot = createJobInState(state, { kind: 'discovery', key: `queue-fairness-cancelled-root-${suffix}`,
          payload: { operation: 'research-request', critical: true, sourceJobIds: [] } });
        cancelledRoot.status = 'cancelled'; cancelledRoot.cancelRequested = true;
        const cancelled = child('cancelled', sourceIds[4]!, { critical: false, fast: true, continuation: true, researchRequestId: cancelledRoot.id });
        cancelledRoot.payload.sourceJobIds = [cancelled.id];
        const projectId = `queue-fairness-project-${suffix}`;
        const nativeProfile = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-native-profile`,
          sourceId: 'public-web-search', subject: { type: 'project', id: projectId },
          payload: { url: 'https://www.instagram.com/example/posts', instagramProfileCandidateMaterial: {
            materialId: `material-${suffix}`, sourceVersionId: `version-${suffix}`, profileUrl: 'https://www.instagram.com/example' } } });
        const publicWeb = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-public-web`,
          sourceId: 'public-web-search', subject: { type: 'project', id: projectId } });
        const catalogue = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-catalogue`,
          sourceId: 'krisha-projects', subject: { type: 'project', id: projectId } });
        const nonProjectWeb = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-nonproject-web`,
          sourceId: 'public-web-search', subject: { type: 'company', id: `queue-fairness-company-${suffix}` } });
        const news = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-ordinary-news`,
          sourceId: 'google-news', subject: { type: 'project', id: projectId } });
        const registry = createJobInState(state, { kind: 'discovery', key: `queue-fairness-${suffix}-ordinary-registry`,
          sourceId: 'qazreestr', subject: { type: 'project', id: projectId } });
        const prioritized = [publicWeb, catalogue];
        const ordinary = [orphan, cancelled, nonProjectWeb, news, registry];
        const jobs = [continuation, fastFirst, auxiliaryFirst, nativeProfile, ...prioritized, ...ordinary];
        return { jobs, root, cancelledRoot, addedSources, prioritized, ordinary, nativeProfile };
      }, { forceDatabase: true });
      const queue = getQueue('collector');
      const consumerConnection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      const consumer = new Worker(COLLECTOR_QUEUE, async () => undefined,
        { connection: consumerConnection, concurrency: 1, autorun: false });
      const token = `queue-fairness-${suffix}`;
      try {
        await dispatchPendingJobs();
        const dequeued: string[] = [];
        for (let index = 0; index < fixture.jobs.length; index++) {
          const active = await consumer.getNextJob(token);
          assert.ok(active, 'The isolated consumer should receive every source fixture job');
          dequeued.push(active.id!);
          try { await active.moveToCompleted(undefined, token, false); }
          catch (error) {
            await active.moveToFailed(new Error('Queue fairness regression cleanup'), token, false);
            throw error;
          }
        }
        assert.deepEqual(dequeued.slice(0, 4), [fixture.jobs[1]!.id, fixture.nativeProfile.id, fixture.jobs[0]!.id, fixture.jobs[2]!.id],
          'Fast first pass runs before native inventory, which runs before its continuation and auxiliary first passes');
        assert.deepEqual(new Set(dequeued.slice(4, 6)), new Set(fixture.prioritized.map(job => job.id)),
          'Ordinary target-project public-web and catalogue discovery remain behind native inventory');
        assert.deepEqual(new Set(dequeued.slice(6)), new Set(fixture.ordinary.map(job => job.id)),
          'Non-project public-web and ordinary news/registry work receive no boost but still drain');
      } finally {
        await consumer.close();
        consumerConnection.disconnect();
        for (const job of [...fixture.jobs, fixture.root, fixture.cancelledRoot]) await (await queue.getJob(job.id))?.remove();
        await mutateState(state => {
          state.sources = state.sources.filter(candidate => !fixture.addedSources.includes(candidate.id));
          for (const job of [...fixture.jobs, fixture.root, fixture.cancelledRoot]) {
            const current = state.jobs.find(candidate => candidate.id === job.id);
            if (current) { current.status = 'cancelled'; current.cancelRequested = true; }
          }
        }, { forceDatabase: true });
        await closeQueues();
      }
    });


    await t.test('an existing dispatcher and consumer recover from late Redis and a later connection loss', async () => {
      const redisUrl = process.env.REDIS_URL!;
      const gateway = await dependencyGateway(redisUrl);
      process.env.REDIS_URL = gateway.url;
      const received: string[] = [];
      const completed = new EventEmitter();
      const consumerConnection = new Redis(gateway.url, { maxRetriesPerRequest: null });
      const consumer = new Worker(COLLECTOR_QUEUE, async queued => {
        await setJobState(String(queued.data.jobId), { status: 'completed', progress: 100 });
        return { recovered: true };
      }, { connection: consumerConnection, concurrency: 1 });
      consumer.on('error', () => { /* Startup and reconnect errors are expected while the gateway is interrupted. */ });
      consumer.on('completed', job => { received.push(job.id!); completed.emit('job'); });
      const waitFor = async (id: string) => {
        while (!received.includes(id)) await once(completed, 'job', { signal: AbortSignal.timeout(15_000) });
      };
      try {
        const first = await mutateState(state => createJobInState(state, { kind: 'fetch', key: 'late-redis' }), { forceDatabase: true });
        const queue = getQueue('collector');
        const unavailable = new Promise<void>(resolve => queue.once('error', () => resolve()));
        const dispatch = dispatchPendingJobs().then(value => ({ value }), error => ({ error }));
        await unavailable;
        gateway.restore();
        const dispatched = await dispatch;
        assert.ok('value' in dispatched, 'The original dispatch must recover after Redis becomes available');
        assert.equal(dispatched.value.dispatched, 1);
        await waitFor(first.id);
        assert.equal((await readJob(first.id))!.status, 'completed');
        const disconnected = new Promise<void>(resolve => queue.once('error', () => resolve()));
        gateway.interrupt();
        await disconnected;
        const second = await mutateState(state => createJobInState(state, { kind: 'fetch', key: 'redis-restarted' }), { forceDatabase: true });
        const redispatched = dispatchPendingJobs();
        gateway.restore();
        assert.equal((await redispatched).dispatched, 1);
        await waitFor(second.id);
        assert.equal(getQueue('collector'), queue);
        assert.deepEqual(received, [first.id, second.id]);
        assert.equal((await readJob(second.id))!.status, 'completed');
      } finally {
        gateway.restore();
        await consumer.close();
        consumerConnection.disconnect();
        await closeQueues();
        await gateway.close();
        process.env.REDIS_URL = redisUrl;
      }
    });

    await t.test('the same SQL pool replaces disconnected clients and rollback preserves the original error', async () => {
      const pool = getPool();
      const idle = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const removed = new Promise<void>(resolve => pool.once('remove', () => resolve()));
      await admin.query('SELECT pg_terminate_backend($1)', [idle.rows[0]!.pid]);
      await removed;
      assert.equal(getPool(), pool);
      assert.equal((await pool.query('SELECT 1 AS recovered')).rows[0]!.recovered, 1);
      const interrupted = new Error('Original interrupted transaction');
      await assert.rejects(transaction(async client => {
        const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        const ended = new Promise<void>(resolve => client.once('end', () => resolve()));
        await admin.query('SELECT pg_terminate_backend($1)', [pid]);
        await ended;
        throw interrupted;
      }), error => error === interrupted);
      assert.equal((await pool.query('SELECT 1 AS recovered')).rows[0]!.recovered, 1);
    });

    await t.test('a real SQL connection loss preserves the invocation and retries the same run without another session', async () => {
      const input = await ingest('analysis-sql-restart');
      let starts = 0;
      let interrupt = true;
      const runner: AnalysisRunner = {
        id: 'sql-recovery', version: 'sql-recovery-1',
        async run(_request, prepared, options) {
          if (!options.resumeSessionId) starts++;
          else assert.equal(options.resumeSessionId, 'sql-recovery-session');
          await options.onSession?.('sql-recovery-session');
          if (interrupt) {
            interrupt = false;
            await getPool().query('SELECT pg_terminate_backend(pg_backend_pid())');
          }
          return recordedResult(prepared, 'sql-recovery-session');
        },
      };
      await assert.rejects(processRequest(input.request, runner));
      const interrupted = await runFor(input.request.jobId);
      assert.equal(interrupted.status, 'running');
      const invocation = interrupted.stages.invocation;
      assert.ok(invocation && typeof invocation === 'object' && 'sessionId' in invocation);
      assert.equal(invocation.sessionId, 'sql-recovery-session');
      assert.ok(['queued', 'running'].includes((await readJob(input.request.jobId))!.status));
      assert.equal(await reportCount(input.materialId), 0);
      const recovered = await processRequest(input.request, runner);
      assert.equal(recovered.status, 'published');
      assert.equal(recovered.runId, interrupted.id);
      assert.equal(starts, 1);
      assert.equal(await reportCount(input.materialId), 1);
      assert.equal((await processRequest(input.request, runner)).status, 'already_published');
      assert.equal(await reportCount(input.materialId), 1);
    });

    await t.test('analysis checkpoints and failures do not deadlock with a job-owning transaction', async () => {
      for (const operation of ['checkpoint', 'failure'] as const) {
        const input = await ingest(`lock-order-${operation}`);
        const claimed = await analysisRepository.claimAnalysisJob({ ...input.request, idempotencyKey: randomUUID(), runnerVersion: 'lock-order-1', model: 'gpt-6-luna' });
        const writer = await getPool().connect();
        let saving: Promise<unknown> | undefined;
        try {
          await writer.query('BEGIN');
          const pid = Number((await writer.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
          await writer.query('SELECT id FROM jobs WHERE id=$1 FOR UPDATE', [claimed.jobId]);
          saving = (operation === 'checkpoint'
            ? analysisRepository.saveAnalysisStage(claimed.runId, 'narrative', { checkpoint: 'saved' })
            : analysisRepository.failAnalysisJob(claimed.runId, 'failed', { code: 'controlled_failure', message: 'Остановка изолированной проверки' }))
            .then(() => undefined, error => error);
          const deadline = Date.now() + 5_000;
          while (!(await getPool().query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0]!.blocked) {
            assert.ok(Date.now() < deadline, 'Lifecycle operation must reach the held job lock');
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          await writer.query('UPDATE analysis_runs SET lease_until=lease_until WHERE id=$1', [claimed.runId]);
          await writer.query('COMMIT');
          assert.equal(await saving, undefined);
          const stored = await runFor(claimed.jobId);
          if (operation === 'checkpoint') {
            assert.deepEqual(stored.stages.narrative, { checkpoint: 'saved' });
          } else {
            assert.equal(stored.status, 'failed');
            assert.deepEqual(stored.error, { code: 'controlled_failure', message: 'Остановка изолированной проверки' });
          }
        } finally {
          await writer.query('ROLLBACK');
          writer.release();
          await saving;
          await cancelJob(actor, claimed.jobId, 'Завершение проверки блокировок');
        }
      }
    });

    await t.test('terminal Redis jobs resume durable queued and running work, without dispatching an active request twice', async () => {
      const queue = getQueue('collector');
      const worker = new Worker(COLLECTOR_QUEUE, undefined, { connection: connection!, autorun: false });
      try {
        for (const durableStatus of ['queued', 'running'] as const) for (const redisStatus of ['completed', 'failed'] as const) {
          const stored = await mutateState(state => createJobInState(state, { kind: 'fetch', key: `terminal-${durableStatus}-${redisStatus}` }), { forceDatabase: true });
          await dispatchPendingJobs();
          const queued = await worker.getNextJob('recovery-token');
          assert.equal(queued?.id, stored.id);
          if (durableStatus === 'running') await setJobState(stored.id, { status: 'running' });
          assert.equal((await dispatchPendingJobs()).dispatched, 0);
          assert.equal(await queued!.getState(), 'active');
          if (redisStatus === 'completed') await queued!.moveToCompleted({ status: 'busy' }, 'recovery-token', false);
          else await queued!.moveToFailed(new UnrecoverableError('Controlled worker interruption'), 'recovery-token', false);
          assert.equal(await queued!.getState(), redisStatus);
          assert.equal((await dispatchPendingJobs()).dispatched, 1);
          await setJobState(stored.id, { status: 'completed' });
          await queued!.remove();
        }
        const stored = await mutateState(state => createJobInState(state, { kind: 'fetch', key: 'running-with-redis-loss' }), { forceDatabase: true });
        await setJobState(stored.id, { status: 'running' });
        assert.equal((await dispatchPendingJobs()).dispatched, 1);
        await (await queue.getJob(stored.id))!.remove();
        assert.equal((await dispatchPendingJobs()).dispatched, 1);
        await setJobState(stored.id, { status: 'completed' });
        await (await queue.getJob(stored.id))!.remove();
      } finally { await worker.close(); }
    });

    await t.test('company aggregates wait for current immutable material publications, never project prose', async t => {
      await mutateState(state => { state.regions.push(...createRegions()); }, { forceDatabase: true });
      const adminActor: Actor = { id: 'aggregate-readiness-admin', role: 'admin' };
      async function pair(label: string) {
        const companyId = `aggregate-company-${label}`;
        await mutateState(state => {
          state.companies.push({ id: companyId, name: `Тестовая компания ${label}`, formerNames: [], description: '',
            legalEntities: [], relations: [], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [],
            report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic: false, dataset: 'production' });
        }, { forceDatabase: true });
        const project = await createProject(adminActor, { name: `Готовность ${label}`, address: `Тестовый адрес ${label}`,
          regionId: 'vko', cityId: 'oskemen', companyId, reason: 'Изолированная проверка готовности агрегата' });
        async function capture(slot: string, revision = 'первая') {
          const saved = await ingestSourceRecord({ normalized: document(`aggregate-${label}-${slot}`, `Искусственная ${revision} редакция ${slot}.`),
            projectId: project.id, immediateAnalysis: true });
          assert.ok(saved.analysisJobId);
          const request: AnalysisRequest = { jobId: saved.analysisJobId, subject: { type: 'material', id: saved.materialId },
            sourceVersionIds: [saved.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
          return { ...saved, request };
        }
        const left = await capture('left');
        const right = await capture('right');
        await mutateState(state => {
          Object.assign(state.jobs.find(job => job.id === left.request.jobId)!.payload,
            { critical: true, researchRequestId: `aggregate-research-${label}` });
        }, { scope: { jobIds: [left.request.jobId] } });
        const aggregateJobs = async (type: 'project' | 'company' = 'company') => {
          const id = type === 'project' ? project.id : companyId;
          const rows = await getPool().query<{ payload: DurableJob }>(
            "SELECT payload FROM jobs WHERE subject_type=$1 AND subject_id=$2 AND kind='analysis' ORDER BY created_at,id", [type, id]);
          return rows.rows.map(row => row.payload);
        };
        const active = async (type: 'project' | 'company' = 'company') => (await aggregateJobs(type))
          .filter(job => !job.cancelRequested && ['queued', 'running', 'waiting'].includes(job.status));
        const requestFor = (job: DurableJob): AnalysisRequest => ({
          jobId: job.id, subject: job.subject!, sourceVersionIds: job.inputVersionIds, rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION,
        });
        const noAggregateFailure = async () => assert.equal(Number((await getPool().query<{ count: string }>(
          "SELECT count(*) FROM analysis_runs WHERE subject_type IN ('project','company') AND subject_id=ANY($1::text[]) AND status='failed'",
          [[project.id, companyId]])).rows[0]!.count), 0);
        t.after(async () => {
          const jobs = (await readState({ projectIds: [project.id], companyIds: [companyId] })).jobs;
          for (const job of jobs.filter(job => job.kind === 'analysis')) {
            if (['queued', 'running', 'waiting'].includes(job.status))
              await cancelJob(adminActor, job.id, 'Очистка изолированной проверки готовности агрегата');
            const delivery = await getQueue('analysis').getJob(job.id);
            if (delivery) await delivery.remove();
          }
        });
        return { project, companyId, left, right, capture, aggregateJobs, active, requestFor, noAggregateFailure };
      }
      for (const order of ['left-first', 'right-first'] as const) await t.test(`two leaves publish ${order}, and the last event releases company analysis`, async () => {
        const fixture = await pair(order);
        const runner = replayRunner();
        const first = order === 'left-first' ? fixture.left : fixture.right;
        const last = order === 'left-first' ? fixture.right : fixture.left;
        assert.equal((await processRequest(first.request, runner)).status, 'published');
        const waiting = await fixture.active();
        assert.equal(waiting.length, 1);
        assert.equal(waiting[0]!.status, 'waiting');
        assert.deepEqual(waiting[0]!.inputVersionIds, [fixture.left.sourceVersionId, fixture.right.sourceVersionId].sort());
        assert.ok(waiting[0]!.dependencies.includes(last.request.jobId));
        assert.equal((await getPool().query("SELECT id FROM analysis_runs WHERE subject_type='project' AND subject_id=$1", [fixture.project.id])).rowCount, 0);
        await dispatchPendingJobs();
        assert.equal(await getQueue('analysis').getJob(waiting[0]!.id), undefined);
        assert.equal((await processRequest(last.request, runner)).status, 'published');
        const ready = await fixture.active();
        assert.equal(ready.length, 1);
        assert.equal(ready[0]!.status, 'queued');
        assert.equal(ready[0]!.payload.critical, true);
        assert.equal(ready[0]!.payload.researchRequestId, `aggregate-research-${order}`);
        assert.equal((await readJob(waiting[0]!.id))!.payload.supersededByJobId, ready[0]!.id);
        assert.equal((await processRequest(fixture.requestFor(ready[0]!), runner)).status, 'published');
        await analysisRepository.enqueueDependentAnalysis(last.request.subject, last.request.sourceVersionIds, RULES_VERSION);
        assert.equal((await fixture.active()).length, 0, 'a repeated publication event must not reopen completed work');
        await fixture.noAggregateFailure();
      });
      await t.test('an empty aggregate replacement fails truthfully, retains the useful report, and can regenerate normally', async () => {
        const fixture = await pair('empty-replacement');
        const runner = replayRunner();
        assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
        assert.equal((await processRequest(fixture.right.request, runner)).status, 'published');
        const originalRequest = fixture.requestFor((await fixture.active())[0]!);
        assert.equal((await processRequest(originalRequest, runner)).status, 'published');
        const original = await getCompany(fixture.companyId);
        assert.ok(original?.report.report?.body.summary);
        assert.ok(original.report.report.body.findings.length);
        const previous = structuredClone(original.report.report);
        const previousHistory = structuredClone(original.report.history);
        const immutable = (await getPool().query('SELECT payload,analysis_body FROM report_versions WHERE id=$1', [previous.id])).rows[0];

        const changed = await fixture.capture('left', 'вторая содержательная');
        assert.equal((await processRequest(changed.request, runner)).status, 'published');
        const request = fixture.requestFor((await fixture.active())[0]!);
        const replacement = replayRunner();
        replacement.version = 'recorded-recovery-empty-replacement-2';
        const originalRun = replacement.run;
        replacement.run = async function (...args) {
          const result = await originalRun.apply(this, args);
          if (this.invocations === 1) result.narrative = {
            findings: [], summary: [], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
            coverage: { checked_source_version_ids: [], earliest_event_at: null, gaps: [], extraction_complete: false, legal_corpus_complete: false },
          };
          return result;
        };
        assert.equal((await processRequest(request, replacement)).status, 'failed');
        const failed = await getCompany(fixture.companyId);
        assert.equal(failed?.report.status, 'failed');
        assert.match(failed?.report.lastError ?? '', /report omits available cited source facts/);
        assert.deepEqual(failed?.report.report, previous);
        assert.deepEqual(failed?.report.history, previousHistory);
        assert.equal((await getPool().query("SELECT id FROM report_versions WHERE subject_type='company' AND subject_id=$1", [fixture.companyId])).rowCount, 1);
        const rejected = await runFor(request.jobId);
        assert.equal(rejected.stages.narrative, null);
        assert.equal(rejected.stages.invocation, null);
        assert.deepEqual((await getPool().query('SELECT payload,analysis_body FROM report_versions WHERE id=$1', [previous.id])).rows[0], immutable);

        await retryJob(adminActor, request.jobId, 'Повтор содержательного разбора после отклонённого пустого результата');
        assert.equal((await processRequest(request, replacement)).status, 'published');
        assert.equal(replacement.invocations, 2);
        const regenerated = await getCompany(fixture.companyId);
        assert.equal(regenerated?.report.status, 'ready');
        assert.notEqual(regenerated?.report.report?.id, previous.id);
        assert.ok(regenerated?.report.report?.body.summary);
        assert.ok(regenerated.report.report.body.findings.length);
        assert.deepEqual([...regenerated.report.report.inputVersionIds].sort(), [...request.sourceVersionIds].sort());
        assert.deepEqual((await getPool().query('SELECT payload,analysis_body FROM report_versions WHERE id=$1', [previous.id])).rows[0], immutable);
      });
      await t.test('a version changed while waiting replaces the snapshot and keeps the last update', async () => {
        const fixture = await pair('version-change');
        const runner = replayRunner();
        assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
        const old = (await fixture.active())[0]!;
        const changed = await fixture.capture('left', 'вторая');
        assert.equal((await processRequest(fixture.right.request, runner)).status, 'published');
        const waiting = (await fixture.active())[0]!;
        assert.equal(waiting.status, 'waiting');
        assert.ok(waiting.inputVersionIds.includes(changed.sourceVersionId));
        assert.ok(!waiting.inputVersionIds.includes(fixture.left.sourceVersionId));
        assert.equal((await readJob(old.id))!.status, 'cancelled');
        assert.equal((await processRequest(changed.request, runner)).status, 'published');
        const ready = (await fixture.active())[0]!;
        assert.equal(ready.status, 'queued');
        assert.equal((await processRequest(fixture.requestFor(ready), runner)).status, 'published');
        const report = (await getCompany(fixture.companyId))!.report.report!;
        assert.deepEqual(report.inputVersionIds, [changed.sourceVersionId, fixture.right.sourceVersionId].sort());
        await fixture.noAggregateFailure();
      });
      for (const outcome of ['failed', 'cancelled'] as const) await t.test(`a ${outcome} leaf cannot release an aggregate; explicit recovery can`, async () => {
        const fixture = await pair(`leaf-${outcome}`);
        const runner = replayRunner();
        assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
        if (outcome === 'cancelled') await cancelJob(adminActor, fixture.right.request.jobId, 'Проверка отмены обязательного листа');
        else {
          const failing: AnalysisRunner = { id: 'failed-leaf', version: runner.version, async run() {
            return { status: 'failed', code: 'synthetic-leaf-failure', message: 'Преднамеренный отказ искусственного листа' };
          } };
          assert.equal((await processRequest(fixture.right.request, failing)).status, 'failed');
        }
        await analysisRepository.enqueueDependentAnalysis(fixture.left.request.subject, fixture.left.request.sourceVersionIds, RULES_VERSION);
        const waiting = (await fixture.active())[0]!;
        assert.equal(waiting.status, 'waiting');
        await dispatchPendingJobs();
        assert.equal(await getQueue('analysis').getJob(waiting.id), undefined);
        await fixture.noAggregateFailure();
        await retryJob(adminActor, fixture.right.request.jobId, 'Явное восстановление обязательного листа');
        assert.equal((await processRequest(fixture.right.request, runner)).status, 'published');
        assert.equal((await fixture.active())[0]!.status, 'queued');
        await fixture.noAggregateFailure();
      });
      await t.test('a prepared leaf is not a publication and a manual request still reports missing data', async () => {
        const fixture = await pair('prepared-not-published');
        const runner = replayRunner();
        let release!: () => void;
        let entered!: () => void;
        const running = new Promise<void>(resolve => { entered = resolve; });
        const finish = new Promise<void>(resolve => { release = resolve; });
        const paused: AnalysisRunner = { ...runner, async run(request, prepared, options) {
          entered(); await finish; return runner.run(request, prepared, options);
        } };
        const pending = processRequest(fixture.right.request, paused);
        try {
          await running;
          assert.ok((await runFor(fixture.right.request.jobId)).stages.prepared);
          assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
          assert.equal((await fixture.active())[0]!.status, 'waiting');
          const manual = await mutateState(state => createJobInState(state, { kind: 'analysis', key: 'aggregate-manual-with-missing-leaf',
            subject: { type: 'company', id: fixture.companyId }, inputVersionIds: [fixture.left.sourceVersionId, fixture.right.sourceVersionId] }),
          { scope: { companyIds: [fixture.companyId], expandSubjects: true } });
          const result = await processRequest(fixture.requestFor(manual), runner);
          assert.equal(result.status, 'failed');
          assert.ok('code' in result && result.code === 'dependency_missing');
        } finally { release(); }
        assert.equal((await pending).status, 'published');
        assert.ok((await fixture.active()).some(job => job.status === 'queued'));
      });
      await t.test('an old report for the same source capture cannot stand in for its new extraction', async () => {
        const fixture = await pair('extraction-change');
        const runner = replayRunner();
        assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
        const normalized = document('aggregate-extraction-change-left');
        const replacement = await saveMaterialExtraction({ materialId: fixture.left.materialId, sourceVersionId: fixture.left.sourceVersionId,
          extraction: { parserVersion: 'recovery-parser-2', status: 'ready', text: normalized.text, pages: normalized.pages,
            warnings: [], needsOcrPages: [], language: 'ru' } });
        assert.ok(replacement.analysisJobId);
        assert.equal((await processRequest(fixture.right.request, runner)).status, 'published');
        const waiting = (await fixture.active())[0]!;
        assert.equal(waiting.status, 'waiting');
        assert.ok(waiting.dependencies.includes(replacement.analysisJobId));
        assert.equal((await processRequest({ ...fixture.left.request, jobId: replacement.analysisJobId }, runner)).status, 'published');
        assert.equal((await fixture.active())[0]!.status, 'queued');
        await fixture.noAggregateFailure();
      });
      await t.test('company readiness includes another project without making a dependency cycle', async () => {
        const fixture = await pair('company-projects');
        const runner = replayRunner();
        const other = await createProject(adminActor, { name: 'Второй проект общей компании', address: 'Другой тестовый адрес',
          regionId: 'vko', cityId: 'oskemen', companyId: fixture.companyId, reason: 'Проверка межпроектной готовности компании' });
        const saved = await ingestSourceRecord({ normalized: document('aggregate-other-project'), projectId: other.id, immediateAnalysis: true });
        assert.ok(saved.analysisJobId);
        assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
        assert.equal((await processRequest(fixture.right.request, runner)).status, 'published');
        const waiting = (await fixture.active())[0]!;
        assert.equal(waiting.status, 'waiting');
        assert.ok(waiting.dependencies.includes(saved.analysisJobId));
        assert.equal((await fixture.aggregateJobs('project')).length, 0);
        const otherJobs = (await readState({ projectIds: [other.id] })).jobs.filter(job => job.kind === 'analysis' && job.subject?.type === 'project');
        assert.deepEqual(otherJobs, [], 'Company readiness must not resurrect project model jobs');
        assert.equal((await processRequest({ jobId: saved.analysisJobId, subject: { type: 'material', id: saved.materialId },
          sourceVersionIds: [saved.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, runner)).status, 'published');
        const readyCompany = (await fixture.active('company'))[0]!;
        assert.equal(readyCompany.status, 'queued');
        assert.equal((await processRequest(fixture.requestFor(readyCompany), runner)).status, 'published');
        await fixture.noAggregateFailure();
      });
      await t.test('private and AI-ineligible captures are neither prerequisites nor aggregate inputs', async () => {
        const fixture = await pair('ineligible');
        const hidden = await fixture.capture('private');
        const forbidden = await fixture.capture('ai-forbidden');
        await mutateState(state => {
          state.materials.find(material => material.id === hidden.materialId)!.rights = 'restricted';
          state.materials.find(material => material.id === forbidden.materialId)!.metadata.aiUsePermitted = false;
        }, { scope: { projectIds: [fixture.project.id] } });
        await cancelJob(adminActor, hidden.request.jobId, 'Закрытый тестовый источник не должен анализироваться');
        await cancelJob(adminActor, forbidden.request.jobId, 'Тестовый источник запретил передачу в ИИ');
        const runner = replayRunner();
        assert.equal((await processRequest(fixture.left.request, runner)).status, 'published');
        const waiting = (await fixture.active())[0]!;
        assert.deepEqual(waiting.dependencies, [fixture.right.request.jobId]);
        assert.deepEqual(waiting.inputVersionIds, [fixture.left.sourceVersionId, fixture.right.sourceVersionId].sort());
        assert.equal((await processRequest(fixture.right.request, runner)).status, 'published');
        const ready = (await fixture.active())[0]!;
        assert.equal((await processRequest(fixture.requestFor(ready), runner)).status, 'published');
        assert.equal(await reportCount(hidden.materialId), 0);
        assert.equal(await reportCount(forbidden.materialId), 0);
        await fixture.noAggregateFailure();
      });
    });

    await t.test('dependency completion releases one job, missing dependencies and cancellations stay blocked', async () => {
      const jobs = await mutateState(state => {
        const prerequisite = createJobInState(state, { kind: 'fetch', key: 'prerequisite' });
        const dependent = createJobInState(state, { kind: 'fetch', key: 'dependent', dependencies: [prerequisite.id] });
        const missing = createJobInState(state, { kind: 'fetch', key: 'missing-dependency', dependencies: ['does-not-exist'] });
        const cancelled = createJobInState(state, { kind: 'fetch', key: 'cancelled' });
        cancelled.status = 'cancelled'; cancelled.cancelRequested = true;
        return { prerequisite, dependent, missing, cancelled };
      }, { forceDatabase: true });
      assert.equal((await dispatchPendingJobs()).waiting, 2);
      const queue = getQueue('collector');
      assert.equal(await queue.getJob(jobs.dependent.id), undefined);
      assert.equal(await queue.getJob(jobs.cancelled.id), undefined);
      await assert.rejects(setJobState(jobs.cancelled.id, { status: 'running' }), /остановлено оператором/);
      await setJobState(jobs.prerequisite.id, { status: 'completed' });
      assert.equal((await dispatchPendingJobs()).waiting, 1);
      assert.ok(await queue.getJob(jobs.dependent.id));
      assert.equal(await queue.getJob(jobs.missing.id), undefined);
      assert.equal((await dispatchPendingJobs()).dispatched, 0);
      await setJobState(jobs.dependent.id, { status: 'completed' });
      await cancelJob(actor, jobs.missing.id, 'Завершение изолированного теста');
    });

    await t.test('rejected narratives and invocations are cleared, so a retry obtains a new valid result', async () => {
      const input = await ingest('invalid-narrative');
      const runner = replayRunner();
      const originalRun = runner.run;
      runner.run = async function (...args) {
        const result = await originalRun.apply(this, args);
        if (this.invocations === 1) result.narrative.findings[0]!.evidence[0]!.quote = 'Несуществующая цитата';
        return result;
      };
      const first = await processRequest(input.request, runner);
      assert.equal(first.status, 'failed');
      assert.equal(runner.invocations, 1);
      const rejected = await runFor(input.request.jobId);
      assert.equal(rejected.stages.narrative, null);
      assert.equal(rejected.stages.invocation, null);
      assert.equal(await reportCount(input.materialId), 0);
      await retryJob(actor, input.request.jobId, 'Повтор после отклоненной цитаты');
      const retried = await processRequest(input.request, runner);
      assert.equal(retried.status, 'published');
      assert.equal(retried.runId, first.runId);
      assert.equal(runner.invocations, 2);
      assert.equal(await reportCount(input.materialId), 1);
    });

    await t.test('an interrupted publication rolls back, retaining the validated narrative without another invocation', async () => {
      const input = await ingest('publication-interrupted');
      const runner = replayRunner();
      await getPool().query("CREATE FUNCTION recovery_reject_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled publication interruption'; END; $$; CREATE TRIGGER recovery_reject_publication BEFORE INSERT ON report_versions FOR EACH ROW EXECUTE FUNCTION recovery_reject_publication()");
      let first: PipelineResult;
      try { first = await processRequest(input.request, runner); }
      finally { await getPool().query('DROP TRIGGER recovery_reject_publication ON report_versions; DROP FUNCTION recovery_reject_publication()'); }
      assert.equal(first.status, 'failed');
      const saved = await runFor(input.request.jobId);
      assert.ok(saved.stages.narrative);
      assert.ok(saved.stages.invocation);
      assert.ok(saved.stages.validated);
      assert.equal(await reportCount(input.materialId), 0);
      await retryJob(actor, input.request.jobId, 'Повтор после прерванной записи отчета');
      const retried = await processRequest(input.request, runner);
      assert.equal(retried.status, 'published');
      assert.equal(retried.runId, first.runId);
      assert.equal(runner.invocations, 1);
      assert.equal(await reportCount(input.materialId), 1);
      const repeated = await processRequest(input.request, runner);
      assert.equal(repeated.status, 'already_published');
      assert.equal(runner.invocations, 1);
      assert.equal(await reportCount(input.materialId), 1);
    });

    await t.test('a replacement job owns its run after the previous owner was cancelled, and exact published results remain reusable', async t => {
      const replacements: string[] = [];
      t.after(async () => {
        for (const id of replacements) if (['queued', 'running', 'waiting'].includes((await readJob(id))?.status ?? ''))
          await cancelJob(actor, id, 'Очистка незавершённого изолированного повтора');
      });
      const input = await ingest('replaced-cancelled-owner');
      const runner = replayRunner();
      const originalRun = runner.run;
      runner.run = async function (...args) {
        const result = await originalRun.apply(this, args);
        if (this.invocations === 1) await cancelJob(actor, input.request.jobId, 'Остановка прежней задачи');
        return result;
      };
      const stopped = await processRequest(input.request, runner);
      assert.equal(stopped.status, 'failed');
      assert.equal((await readJob(input.request.jobId))!.status, 'cancelled');
      const previousRun = await runFor(input.request.jobId);
      const replacement = await mutateState(state => createJobInState(state, {
        kind: 'analysis', key: `replacement-${input.request.jobId}`, subject: input.request.subject,
        inputVersionIds: input.request.sourceVersionIds, payload: { rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION },
      }), { forceDatabase: true });
      replacements.push(replacement.id);
      const request = { ...input.request, jobId: replacement.id };
      const published = await processRequest(request, runner);
      assert.equal(published.status, 'published');
      assert.notEqual(published.runId, stopped.runId);
      assert.equal((await runFor(replacement.id)).jobId, replacement.id);
      assert.deepEqual(await runFor(input.request.jobId), previousRun);
      assert.equal((await readJob(input.request.jobId))!.status, 'cancelled');
      const cachedJob = await mutateState(state => createJobInState(state, {
        kind: 'analysis', key: `cached-${replacement.id}`, subject: request.subject,
        inputVersionIds: request.sourceVersionIds, payload: { rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION },
      }), { forceDatabase: true });
      replacements.push(cachedJob.id);
      const cached = await processRequest({ ...request, jobId: cachedJob.id }, runner);
      assert.equal(cached.status, 'already_published');
      assert.equal(cached.runId, published.runId);
      assert.equal(runner.invocations, 2);
      assert.equal(await reportCount(input.materialId), 1);
    });

    await t.test('another job with the same active input waits and then reuses its published result without invoking the model', async t => {
      const input = await ingest('same-context-active-owner');
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const runner = replayRunner();
      const originalRun = runner.run;
      runner.run = async function (...args) {
        started.resolve();
        await finish.promise;
        return originalRun.apply(this, args);
      };
      const first = processRequest(input.request, runner);
      t.after(async () => { finish.resolve(); await first; });
      let unexpectedInvocations = 0;
      const otherRunner: AnalysisRunner = { id: runner.id, version: runner.version, async run() {
        unexpectedInvocations++;
        throw new Error('An identical active or published input must not invoke the model twice');
      } };
      let otherRequest: AnalysisRequest;
      try {
        await Promise.race([started.promise, first.then(() => { throw new Error('The first job never reached the model'); })]);
        const other = await mutateState(state => createJobInState(state, {
          kind: 'analysis', key: `concurrent-${input.request.jobId}`, subject: input.request.subject,
          inputVersionIds: input.request.sourceVersionIds, payload: { rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION },
        }), { forceDatabase: true });
        otherRequest = { ...input.request, jobId: other.id };
        assert.equal((await processRequest(otherRequest, otherRunner)).status, 'busy');
        assert.equal(unexpectedInvocations, 0);
      } finally { finish.resolve(); }
      assert.equal((await first).status, 'published');
      assert.equal((await processRequest(otherRequest!, otherRunner)).status, 'already_published');
      assert.equal(unexpectedInvocations, 0);
      assert.equal(runner.invocations, 1);
      assert.equal(await reportCount(input.materialId), 1);
    });

    await t.test('cancellation blocks checkpoint writes and publication until an explicit retry', async () => {
      const input = await ingest('cancelled-analysis');
      let invocations = 0;
      let cancel = true;
      const runner: AnalysisRunner = {
        id: 'controlled-cancellation', version: 'controlled-cancellation-1',
        async run(_request, prepared, options) {
          if (!options.resumeSessionId) invocations++;
          else assert.equal(options.resumeSessionId, 'cancellation-session');
          await options.onSession?.('cancellation-session');
          if (cancel) { cancel = false; await cancelJob(actor, input.request.jobId, 'Проверка остановки до публикации'); }
          return recordedResult(prepared, 'cancellation-session');
        },
      };
      assert.equal((await processRequest(input.request, runner)).status, 'failed');
      assert.equal((await readJob(input.request.jobId))!.status, 'cancelled');
      assert.equal(await reportCount(input.materialId), 0);
      const stopped = await runFor(input.request.jobId);
      assert.equal(stopped.stages.narrative, undefined);
      await assert.rejects(analysisRepository.saveAnalysisStage(stopped.id, 'narrative', {}), /остановлено оператором/);
      await assert.rejects(processRequest(input.request, runner), /остановлено оператором/);
      await retryJob(actor, input.request.jobId, 'Явное возобновление отмененного задания');
      assert.equal((await processRequest(input.request, runner)).status, 'published');
      assert.equal(invocations, 1);
      assert.equal(await reportCount(input.materialId), 1);
    });

    await t.test('changed documents supersede the old analysis, and late old-run failure cannot hide the newer report', async () => {
      const old = await ingest('changed-document', 'Первая искусственная редакция документа.');
      let current: IngestedRecovery | undefined;
      const runner = replayRunner();
      const originalRun = runner.run;
      runner.run = async function (...args) {
        const result = await originalRun.apply(this, args);
        if (!current) current = await ingest('changed-document', 'Вторая искусственная редакция документа.');
        return result;
      };
      const superseded = await processRequest(old.request, runner);
      assert.equal(superseded.status, 'superseded');
      assert.equal(await reportCount(old.materialId), 0);
      assert.ok(current);
      assert.notEqual(current.sourceVersionId, old.sourceVersionId);
      assert.notEqual(current.request.jobId, old.request.jobId);
      const published = await processRequest(current.request, runner);
      assert.equal(published.status, 'published');
      assert.equal(await reportCount(old.materialId), 1);
      const unchanged = await ingestSourceRecord({ normalized: document('changed-document', 'Вторая искусственная редакция документа.'), immediateAnalysis: true });
      assert.equal(unchanged.changed, false);
      assert.equal(unchanged.analysisJobId, null);
      await analysisRepository.failAnalysisJob(superseded.runId, 'failed', { code: 'late-old-failure', message: 'Старый запуск завершился после нового отчета' });
      const material = (await readState({ materialIds: [old.materialId] })).materials[0]!;
      assert.equal(material.report.status, 'ready');
      assert.deepEqual(material.report.report!.inputVersionIds, [current.sourceVersionId]);
      assert.equal(runner.invocations, 2);
      const counts = await getPool().query<{ count: string }>('SELECT count(*) FROM source_versions WHERE source_record_id=(SELECT source_record_id FROM source_versions WHERE id=$1)', [old.sourceVersionId]);
      assert.equal(Number(counts.rows[0]!.count), 2);
    });

    await t.test('worker crashes and graceful interruption resume saved work once, while operator cancellation stays cancelled', async () => {
      const input = await ingest('real-worker-restart');
      let sessionReady = Promise.withResolvers<void>();
      const followed = Promise.withResolvers<void>();
      let invocations = 0;
      let follows = 0;
      const server = createServer((request, response) => {
        void (async () => {
          if (request.method === 'POST' && request.url === '/start') {
            invocations++;
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ sessionId: 'still-running-session' }));
          } else if (request.method === 'GET' && request.url === '/session/still-running-session') {
            follows++;
            followed.resolve();
            await sessionReady.promise;
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ complete: true }));
          } else { response.statusCode = 404; response.end(); }
        })().catch(error => { response.statusCode = 500; response.end(String(error)); });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const endpoint = `http://127.0.0.1:${address.port}`;
      function startChild(pauseNarrative = false, runtime = false, environment: Partial<NodeJS.ProcessEnv> = {}) {
        const child = fork(fileURLToPath(new URL('./test-support/recovery-worker.ts', import.meta.url)), [], { execArgv: ['--import', 'tsx'], env: { ...process.env, ...environment, SAQ_RECOVERY_CHILD: '1', SAQ_RECOVERY_RUNNER_URL: endpoint, SAQ_RECOVERY_PAUSE_NARRATIVE: pauseNarrative ? '1' : '0', SAQ_RECOVERY_RUNTIME: runtime ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        children.push(child);
        const messages: { event: string; [key: string]: unknown }[] = [];
        const events = new EventEmitter();
        let diagnostics = '';
        child.stdout!.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-8_000); });
        child.stderr!.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-8_000); });
        child.on('message', message => {
          if (message && typeof message === 'object' && 'event' in message && typeof message.event === 'string') {
            messages.push({ ...message, event: message.event }); events.emit('message');
          }
        });
        child.on('exit', () => events.emit('message'));
        function message(event: string) {
          const result = Promise.withResolvers<typeof messages[number]>();
          // Await real worker events. This deadline bounds failures; it never delays a successful test.
          const deadline = AbortSignal.timeout(20_000);
          const aborted = () => { finish(); result.reject(new Error(`Recovery worker did not reach ${event}: ${diagnostics}`)); };
          const finish = () => { deadline.removeEventListener('abort', aborted); events.off('message', inspect); };
          const inspect = () => {
            const index = messages.findIndex(item => item.event === event);
            const found = index < 0 ? undefined : messages.splice(index, 1)[0];
            const failure = messages.find(item => item.event === 'error');
            if (found) { finish(); result.resolve(found); }
            else if (failure || child.exitCode !== null || child.signalCode !== null) { finish(); result.reject(new Error(`Recovery worker exited before ${event}: ${JSON.stringify(failure)} ${diagnostics}`)); }
          };
          events.on('message', inspect);
          deadline.addEventListener('abort', aborted, { once: true });
          inspect();
          return result.promise;
        }
        return {
          child, message, messages,
          async exit() {
            if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode];
            return once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
          },
        };
      }
      const kill = async (child: ChildProcess) => { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; };
      const stopChild = async (child: ChildProcess) => {
        const exited = once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
        child.kill('SIGTERM');
        assert.deepEqual(await exited, [0, null]);
      };
      try {
        await dispatchPendingJobs();
        const first = startChild();
        await first.message('ready');
        const invocation = await first.message('invocation');
        assert.equal(invocation.resumed, false);
        assert.equal(invocations, 1);
        await kill(first.child);
        const interrupted = await runFor(input.request.jobId);
        assert.equal(interrupted.status, 'running');
        assert.equal(interrupted.stages.narrative, undefined);
        assert.equal((await readJob(input.request.jobId))!.status, 'running');
        const second = startChild(true);
        const resumed = await second.message('invocation');
        assert.equal(resumed.resumed, true);
        assert.equal(resumed.sessionId, invocation.sessionId);
        assert.equal(resumed.startedAt, invocation.startedAt);
        await followed.promise;
        sessionReady.resolve();
        await second.message('narrative');
        assert.equal(invocations, 1);
        const saved = await runFor(input.request.jobId);
        assert.ok(saved.stages.narrative);
        assert.equal(await reportCount(input.materialId), 0);
        await kill(second.child);
        const third = startChild();
        // BullMQ's second stalled lease exhausts its default stalled-attempt allowance.
        const stalled = await third.message('failed');
        assert.match(String(stalled.error), /stalled/);
        assert.equal((await readJob(input.request.jobId))!.status, 'running');
        assert.equal((await dispatchPendingJobs()).dispatched, 1);
        const completed = await third.message('completed');
        assert.ok(completed.result && typeof completed.result === 'object' && 'status' in completed.result);
        assert.equal(completed.result.status, 'published');
        assert.equal(invocations, 1);
        assert.ok(follows >= 1 && follows <= 2);
        assert.equal(await reportCount(input.materialId), 1);
        assert.equal((await runFor(input.request.jobId)).id, interrupted.id);
        assert.equal((await readJob(input.request.jobId))!.status, 'completed');
        await retryJob(actor, input.request.jobId, 'Повторная доставка уже опубликованного задания');
        await dispatchPendingJobs();
        const redelivered = await third.message('completed');
        assert.ok(redelivered.result && typeof redelivered.result === 'object' && 'status' in redelivered.result);
        assert.equal(redelivered.result.status, 'already_published');
        assert.deepEqual((await getQueue('analysis').getJob(input.request.jobId))!.data, input.request);
        // SQL publication is also checked directly, independent of the earlier completed event.
        const result = await processRequest(input.request, { id: 'controlled-recovery', version: 'controlled-recovery-1', async run() { throw new Error('Published checkpoint must never invoke a runner'); } });
        assert.equal(result.status, 'already_published', JSON.stringify(result));
        assert.equal(await reportCount(input.materialId), 1);
        assert.equal(invocations, 1);
        assert.equal((await getPool().query<{ count: string }>('SELECT count(*) FROM analysis_runs WHERE job_id=$1', [input.request.jobId])).rows[0]!.count, '1');
        await stopChild(third.child);

        const unavailableDatabase = await dependencyGateway(process.env.DATABASE_URL!);
        try {
          const failedStartup = startChild(false, true, { DATABASE_URL: unavailableDatabase.url });
          assert.deepEqual(await failedStartup.exit(), [1, null]);
          assert.ok(!failedStartup.messages.some(message => message.event === 'ready'));
        } finally { await unavailableDatabase.close(); }

        sessionReady = Promise.withResolvers<void>();
        const graceful = await ingest('real-worker-graceful-interruption');
        const stopping = startChild(false, true);
        await stopping.message('ready');
        const active = await stopping.message('invocation');
        assert.equal(active.resumed, false);
        await stopChild(stopping.child);
        const savedBeforeRestart = await runFor(graceful.request.jobId);
        assert.equal(savedBeforeRestart.status, 'running');
        assert.equal((await readJob(graceful.request.jobId))!.status, 'running');
        assert.equal(await reportCount(graceful.materialId), 0);
        const restarted = startChild(false, true);
        const continued = await restarted.message('invocation');
        assert.equal(continued.resumed, true);
        assert.equal(continued.sessionId, active.sessionId);
        assert.equal(continued.startedAt, active.startedAt);
        sessionReady.resolve();
        const published = await restarted.message('completed');
        assert.equal(published.jobId, graceful.request.jobId);
        assert.ok(published.result && typeof published.result === 'object' && 'status' in published.result);
        assert.equal(published.result.status, 'published');
        assert.equal((await runFor(graceful.request.jobId)).id, savedBeforeRestart.id);
        assert.equal(await reportCount(graceful.materialId), 1);
        assert.equal(invocations, 2);
        await retryJob(actor, graceful.request.jobId, 'Повторная доставка после корректной остановки');
        await dispatchPendingJobs();
        const reused = await restarted.message('completed');
        assert.ok(reused.result && typeof reused.result === 'object' && 'status' in reused.result);
        assert.equal(reused.result.status, 'already_published');
        assert.equal(await reportCount(graceful.materialId), 1);
        assert.equal(invocations, 2);

        sessionReady = Promise.withResolvers<void>();
        const cancelled = await ingest('real-worker-operator-cancellation');
        await dispatchPendingJobs();
        await restarted.message('invocation');
        await cancelJob(actor, cancelled.request.jobId, 'Оператор останавливает работающий процесс анализа');
        const cancellation = await restarted.message('completed');
        assert.equal(cancellation.jobId, cancelled.request.jobId);
        assert.ok(cancellation.result && typeof cancellation.result === 'object' && 'status' in cancellation.result);
        assert.equal(cancellation.result.status, 'cancelled');
        assert.equal((await readJob(cancelled.request.jobId))!.status, 'cancelled');
        assert.equal(await reportCount(cancelled.materialId), 0);
        assert.equal((await dispatchPendingJobs()).dispatched, 0);
        assert.equal(invocations, 3);
        await stopChild(restarted.child);
      } finally {
        sessionReady.resolve();
        for (const child of children) if (child.exitCode === null && child.signalCode === null) await kill(child);
        server.closeAllConnections();
        const closed = Promise.withResolvers<void>();
        server.close(error => error ? closed.reject(error) : closed.resolve());
        await closed.promise;
      }
    });

    await t.test('collection slots persist across restart and local day boundaries without duplicate scheduled jobs', async () => {
      await mutateState(state => {
        state.regions.push({ id: 'recovery-area', name: 'Тестовая область', nameKk: 'Тестовая область', kind: 'region', parentId: null, discoveryEnabled: true, publicEnabled: false, schedulesEnabled: true, fillStatus: 'partial', timezone: 'Asia/Almaty', externalIds: {} }, { id: 'recovery-city', name: 'Тестовый город', nameKk: 'Тестовый город', kind: 'city', parentId: 'recovery-area', discoveryEnabled: true, publicEnabled: false, schedulesEnabled: true, fillStatus: 'partial', timezone: 'Asia/Almaty', externalIds: {} });
        const discovery = source('recovery-discovery');
        discovery.enabled = true; discovery.discoveryEnabled = true; discovery.coverage = [{ regionId: 'recovery-city', supported: true, externalIds: {}, note: 'Только тест' }];
        const refetch = source('recovery-refetch'); refetch.enabled = true;
        state.sources.push(discovery, refetch);
        state.records.push({ id: 'recovery-scheduled-record', sourceId: refetch.id, externalId: 'scheduled', url: 'https://example.test/recovery/scheduled', projectId: null, materialId: null, firstSeenAt: '2026-10-14T00:00:00.000Z', lastSeenAt: '2026-10-14T00:00:00.000Z', lastSuccessfulCheckAt: null, metadata: {} });
      }, { forceDatabase: true });
      const beforeMidnight = new Date('2026-10-14T18:59:59.000Z');
      assert.equal(await scheduleDueJobs(beforeMidnight), 2);
      assert.equal(await scheduleDueJobs(new Date('2026-10-14T18:59:59.500Z')), 0);
      await closeDatabase();
      assert.equal(await scheduleDueJobs(new Date('2026-10-14T19:00:00.000Z')), 2);
      await closeDatabase();
      assert.equal(await scheduleDueJobs(new Date('2026-10-14T19:00:30.000Z')), 0);
      const rows = await getPool().query<{ id: string; kind: string; next_run_at: Date }>("SELECT id,kind,next_run_at FROM jobs WHERE source_id IN ('recovery-discovery','recovery-refetch') ORDER BY next_run_at");
      assert.equal(rows.rowCount, 4);
      assert.equal(new Set(rows.rows.map(row => row.id)).size, 4);
      assert.deepEqual(rows.rows.map(row => row.kind).sort(), ['discovery', 'discovery', 'fetch', 'fetch']);
      for (const row of rows.rows) assert.ok(row.next_run_at.getTime() >= beforeMidnight.getTime() && row.next_run_at.getTime() < Date.parse('2026-10-14T20:00:00.000Z'));
    });
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
    await closeQueueConnections?.();
    if (connection) await connection.quit();
    await closeDatabase();
    if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    if (redisCreated) await execute('docker', ['rm', '--force', redisName]);
    await rm(directory, { recursive: true, force: true });
    process.env = originalEnvironment;
  }
});
