import assert from 'node:assert/strict';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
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
import type { Actor, Source } from '../../domain/src/index.js';
import { requireDatabaseUrl } from '../../config/src/index.js';
import type { PipelineResult } from '../../../apps/analysis/src/pipeline.js';
import { closeDatabase, getPool } from './client.js';
import type { IngestSourceResult } from './ingest.js';
import { migrate } from './migrate.js';
import { COLLECTOR_QUEUE, closeQueues, createJobInState, dispatchPendingJobs, getQueue, setJobState } from './queue.js';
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
    // LocalStorage is created at module initialization. Import its consumers only after the isolated environment is set.
    const [{ processAnalysisJob }, { scheduleDueJobs }, { ingestSourceRecord }, { cancelJob, retryJob }, { LocalStorage, storage }, { analysisRepository }] = await Promise.all([
      import('../../../apps/analysis/src/pipeline.js'),
      import('../../../apps/collector/src/worker.js'),
      import('./ingest.js'),
      import('./service.js'),
      import('./storage.js'),
      import('./analysis-repository.js'),
    ]);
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

    await t.test('two real worker crashes resume one still-running request and then its saved narrative, publishing only once', async () => {
      const input = await ingest('real-worker-restart');
      const sessionReady = Promise.withResolvers<void>();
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
      function startChild(pauseNarrative = false) {
        const child = fork(fileURLToPath(new URL('./test-support/recovery-worker.ts', import.meta.url)), [], { execArgv: ['--import', 'tsx'], env: { ...process.env, SAQ_RECOVERY_CHILD: '1', SAQ_RECOVERY_RUNNER_URL: endpoint, SAQ_RECOVERY_PAUSE_NARRATIVE: pauseNarrative ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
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
        return { child, message };
      }
      const kill = async (child: ChildProcess) => { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; };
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
    await closeQueues();
    if (connection) await connection.quit();
    await closeDatabase();
    if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    if (redisCreated) await execute('docker', ['rm', '--force', redisName]);
    await rm(directory, { recursive: true, force: true });
    process.env = originalEnvironment;
  }
});
