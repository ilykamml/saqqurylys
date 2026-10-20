import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { DelayedError, Queue, Worker, type Processor } from 'bullmq';
import Redis from 'ioredis';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { contentHashes } from '../../../packages/connectors/src/hash.js';
import type { FetchedDocument, NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import type { PageReviewInput } from '../../../packages/connectors/src/page-review.js';
import { capturedSubjectReview } from './test-support/material-review.js';

const execute = promisify(execFile);

/** Same retained-input scenario before/after; only model/discovery boundaries are deterministic fakes. */
test('bounded reading admission completes matched detail and current R during discovery without starving queued quick work', {
  skip: process.env.SAQ_MATERIAL_THROUGHPUT_INTEGRATION !== '1', timeout: 120_000,
}, async t => {
  const environment = { ...process.env };
  const name = `saq_throughput_${randomUUID().replaceAll('-', '')}`;
  const redisName = `saq-throughput-${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-throughput-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let created = false; let redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); created = true;
    const url = new URL(requireDatabaseUrl()); url.pathname = `/${name}`;
    Object.assign(process.env, { DATABASE_URL: url.href, DEMO_MODE: 'false', STORAGE_DIR: directory });
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/); process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    // Exercise module-loading boundaries: storage/DB consumers must load only after isolated configuration.
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const client = await import('../../../packages/db/src/client.js'); closeDatabase = client.closeDatabase;
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { readJob } = await import('../../../packages/db/src/reads.js');
    const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
    const { storage } = await import('../../../packages/db/src/storage.js');
    const queues = await import('../../../packages/db/src/queue.js'); closeQueues = queues.closeQueues;
    const { processCollectedMaterial, materialParser, materialRelevanceMatcher } = await import('./context.js');
    const { createCollectionProcessor, runCollectionJob } = await import('./worker.js');
    const { getAdapter } = await import('../../../packages/connectors/src/registry.js');
    await migrate();
    const source = createSources().find(item => item.id === 'public-web-search')!;
    source.schedule.minDelayMs = 0;
    source.config = { ...source.config, automatedCollection: true, aiUse: true, publicDisplay: true };
    await mutateState(state => { state.regions.push(...createRegions()); state.sources.push(source); }, { forceDatabase: true });
    const measurements: { policy: string; quickBeforeFirstDetail: number; quickAfterFirstDetail: number; maxReadings: number; order: string[] }[] = [];
    for (const policy of ['before', 'after'] as const) {
      const project = { ...structuredClone(createDemoData().projects[0]!), id: `throughput-${policy}`, name: `Лунный Берег ${policy}`, formerNames: [], city: 'Оскемен', cityId: 'oskemen', regionId: 'oskemen', address: 'ул. Абая, 10',
        materialIds: [] as string[], participants: [], companyId: null, dataset: 'production' as const, synthetic: false };
      Object.assign(project, { geometries: [], parts: [], timeline: [], bases: [], deadlines: [], risk: null, sourceUrls: [], point: null, cadastralNumbers: [], redirectedTo: null, stage: 'unknown',
        report: { status: 'missing', report: null, history: [], lastError: null } });
      await mutateState(state => { state.projects.push(project); }, { scope: { projectIds: [project.id] } });
      const target = { projectId: project.id, projectName: project.name, city: project.city, address: project.address };
      const samples: { document: FetchedDocument; normalized: NormalizedSourceRecord; materialId: string; sourceVersionId: string; jobId: string }[] = [];
      for (let index = 0; index < 9; index++) {
        const text = index === 3
          ? `Публикация ${index}: описание городских новостей без названия объекта. Текст сообщает о городской инфраструктуре и не называет конкретный жилой комплекс, застройщика или адрес.`
          : `ЖК «${project.name}» в Оскемене, ${project.address}. Здесь описано строительство конкретного жилого комплекса и его собственного двора. Публикация ${index}.`;
        const url = `https://example.org/throughput/${policy}/${index}`;
        const document: FetchedDocument = { body: Buffer.from(`<main><p>${text}</p></main>`), url, requestedUrl: url, contentType: 'text/html', fetchedAt: '2026-10-19T00:00:00Z', status: 200, headers: {} };
        const normalized: NormalizedSourceRecord = { sourceId: source.id, externalId: url, url, title: 'Retained scheduler fixture', kind: 'news', fetchedAt: document.fetchedAt,
          ...contentHashes(document.body, { text }), parserVersion: 'offline-throughput-1', text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: 'native:paragraph:1' }] }],
          extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [], metadata: { aiUsePermitted: true, publicDisplayPermitted: true } };
        const saved = await processCollectedMaterial({ source, context: {}, normalized, document, target, deferSemantics: true,
          persist: value => ingestSourceRecord({ normalized: value, document, target }) });
        const state = await readState({ materialIds: [saved.saved.materialId] });
        const reading = state.jobs.find(job => job.kind === 'extract' && job.payload.materialId === saved.saved.materialId && job.payload.purpose === 'material_semantics')!;
        samples.push({ document, normalized, materialId: saved.saved.materialId, sourceVersionId: saved.saved.sourceVersionId, jobId: reading.id });
      }
      const late = samples.slice(4, 8); const cancelled = samples[8]!;
      let discoveryId = '';
      await mutateState(state => {
        for (const sample of late) state.jobs.find(job => job.id === sample.jobId)!.nextRunAt = new Date(Date.now() + 3_600_000).toISOString();
        const job = state.jobs.find(job => job.id === cancelled.jobId)!; job.cancelRequested = true; job.status = 'cancelled';
        discoveryId = queues.createJobInState(state, { kind: 'discovery', key: `throughput-crawl-${policy}`, sourceId: source.id, subject: { type: 'project', id: project.id }, payload: { target, limit: 1 } }).id;
      }, { scope: { jobIds: samples.map(sample => sample.jobId), sourceIds: [source.id], projectIds: [project.id] } });
      const crawlStarted = Promise.withResolvers<void>(); const releaseCrawl = Promise.withResolvers<void>();
      const crawlDone = Promise.withResolvers<void>(); const allDone = Promise.withResolvers<void>();
      void crawlDone.promise.catch(error => allDone.reject(error));
      const firstPair = Promise.withResolvers<void>(); const order: string[] = [];
      let quick = 0; let details = 0; let completed = 0; let settled = 0; let active = 0; let maximum = 0;
      let quickBeforeFirstDetail = -1; let firstDetailCheckpoint: string | undefined;
      let publishedDuringDiscovery = false;
      const association = t.mock.method(materialRelevanceMatcher, 'run', async (candidate: NormalizedSourceRecord) => {
        assert.notEqual(candidate.url, cancelled.document.url, 'A stale Redis delivery cannot execute a cancelled model call');
        order.push(`quick:${candidate.url.split('/').at(-1)}`); quick++;
        const arrival = late[quick - 1];
        if (arrival) {
          await mutateState(state => { state.jobs.find(job => job.id === arrival.jobId)!.nextRunAt = new Date().toISOString(); }, { scope: { jobIds: [arrival.jobId] } });
          await queues.dispatchPendingJobs();
        }
        if (quick === 2) firstPair.resolve();
        await firstPair.promise;
        if (candidate.url === samples[3]!.normalized.url) {
          return { status: 'ambiguous' as const, subject: null, method: 'model' as const, evidence: [], reasons: ['No explicit source identity in this fixture'] };
        }
        return { status: 'matched' as const, subject: { type: 'project' as const, id: project.id }, method: 'model' as const,
          evidence: [{ sourceUrl: candidate.url, locator: 'native:paragraph:1', quote: candidate.text }], reasons: ['Exact retained project and address'] };
      });
      const parser = t.mock.method(materialParser, 'run', async (input: PageReviewInput) => {
        order.push(`detail:${input.capture.origin.sourceUrl.split('/').at(-1)}`); details++;
        if (quickBeforeFirstDetail === -1) {
          quickBeforeFirstDetail = quick;
          firstDetailCheckpoint = (await readState({ projectIds: [project.id] })).projects.find(item => item.id === project.id)!.report.report?.id;
        }
        assert.equal((await readJob(discoveryId))!.status, 'running', 'Discovery is genuinely in flight at the detail boundary');
        return capturedSubjectReview(input, [{ kind: 'project', name: project.name }]);
      });
      const discovery = t.mock.method(getAdapter(source.adapterId)!, 'discover', async () => {
        crawlStarted.resolve(); await releaseCrawl.promise;
        return { access: { status: 'available' as const, message: 'Offline discovery gate', checkedAt: new Date().toISOString() }, records: [], coverage: { complete: false, description: 'More discovery work', limitations: [] } };
      });
      const connection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      const shutdown = new AbortController(); const processor = createCollectionProcessor(shutdown.signal);
      // Historical scheduler behavior, retaining the exact same durable processing and fake responses.
      const before: Processor<{ jobId: string }> = async (queued, token) => {
        const result = await runCollectionJob(queued.data.jobId);
        const current = (await readJob(queued.data.jobId))!;
        if (current.status === 'queued') {
          await queued.changePriority({ priority: current.payload.materialRelevanceChecked ? 10 : 1 });
          await queued.moveToDelayed(Date.now() + 1, token); throw new DelayedError();
        }
        return result;
      };
      const crawlWorker = new Worker(queues.COLLECTOR_QUEUE, async (job, token) => {
        try { const result = await processor(job, token); crawlDone.resolve(); return result; }
        catch (error) { crawlDone.reject(error); throw error; }
      }, { connection, concurrency: 1, autorun: false });
      const readings = new Worker(queues.MATERIAL_READINGS_QUEUE, async (job, token) => {
        active++; maximum = Math.max(maximum, active);
        try {
          const result = await (policy === 'before' ? before : processor)(job, token);
          const current = (await readJob(job.data.jobId))!;
          if (current.status === 'completed') {
            completed++;
            if (!publishedDuringDiscovery) {
              const state = await readState({ projectIds: [project.id], materialIds: [String(current.payload.materialId)] });
              const selected = state.projects.find(item => item.id === project.id)!;
              assert.equal((await readJob(discoveryId))!.status, 'running');
              assert.equal(selected.report.status, 'ready'); assert.ok(selected.risk);
              assert.equal(selected.report.report!.runnerVersion, 'deterministic-project-risk-1');
              assert.notEqual(selected.report.report!.id, firstDetailCheckpoint, 'Detailed evidence automatically creates a fresh current R checkpoint');
              assert.ok(selected.report.report!.inputVersionIds.includes(String(current.payload.sourceVersionId)));
              assert.equal(selected.risk.score, 0, 'No fixture invents a confirmed risk factor');
              assert.equal(selected.risk.unknownCount, 6);
              publishedDuringDiscovery = true;
            }
          }
          if (current.status === 'completed' || current.status === 'needs_user_action') {
            settled++;
            if (settled === 8) allDone.resolve();
          }
          return result;
        } catch (error) { if (!(error instanceof DelayedError)) allDone.reject(error); throw error; }
        finally { active--; }
      // Two slots are an explicit stress-fixture setting, not the production reading capacity.
      }, { connection, concurrency: 2, autorun: false });
      for (const worker of [crawlWorker, readings]) worker.on('error', error => allDone.reject(error));
      try {
        await queues.dispatchPendingJobs();
        assert.equal((await queues.getQueue('readings').getJob(samples[0]!.jobId))!.priority, 2);
        assert.equal((await queues.getQueue('readings').getJob(samples[3]!.jobId))!.priority, 20);
        assert.equal((await queues.getQueue('readings').getJob(samples[4]!.jobId))!.priority, 2);
        void crawlWorker.run().catch(error => allDone.reject(error)); await Promise.race([crawlStarted.promise, allDone.promise]);
        // Simulate an already-enqueued delivery surviving the operator's durable cancellation.
        await queues.getQueue('readings').add('extract', { jobId: cancelled.jobId }, { jobId: cancelled.jobId, priority: 1 });
        void readings.run().catch(error => allDone.reject(error));
        await allDone.promise;
        assert.equal(quick, 8); assert.equal(details, 7); assert.equal(completed, 7); assert.equal(settled, 8); assert.equal(maximum, 2);
        assert.equal((await readJob(samples[3]!.jobId))!.status, 'needs_user_action', 'Unmatched material remains available for analyst review');
        const unmatched = (await readState({ materialIds: [samples[3]!.materialId] })).materials.find(item => item.id === samples[3]!.materialId)!;
        assert.ok(!unmatched.links.some(link => link.confirmed && link.subject.id === project.id), 'A normal-priority hint never auto-associates the unmatched material');
        assert.equal((await readJob(cancelled.jobId))!.status, 'cancelled'); assert.ok(publishedDuringDiscovery);
        const quickOrder = order.filter(event => event.startsWith('quick:'));
        const normalIndex = quickOrder.indexOf('quick:3');
        const highIndices = ['0', '1', '2', '4', '5', '6', '7'].map(index => quickOrder.indexOf(`quick:${index}`));
        assert.ok(normalIndex >= 0 && highIndices.every(index => index >= 0 && index < normalIndex),
          'Every explicit high-priority name/address match is consumed before unmatched normal-priority material');
        const firstDetailIndex = order.findIndex(event => event.startsWith('detail:'));
        const quickAfterFirstDetail = order.slice(firstDetailIndex + 1).filter(event => event.startsWith('quick:')).length;
        measurements.push({ policy, quickBeforeFirstDetail, quickAfterFirstDetail, maxReadings: maximum, order });
        if (policy === 'before') assert.ok(quickBeforeFirstDetail >= 0, 'The historical order measurement remains observable');
        else {
          assert.equal(quickBeforeFirstDetail, 2, 'The first confirmed detail uses its acquired slot before the remaining backlog');
          assert.equal(quickAfterFirstDetail, 6, 'Queued and arriving quick work continues after the bounded detail pass');
          const calls = association.mock.callCount(); const parses = parser.mock.callCount();
          const sample = samples[0]!;
          const selected = (await readState({ materialIds: [sample.materialId] })).materials.find(item => item.id === sample.materialId)!;
          const retainedInput = JSON.parse(Buffer.from(await storage.get(String(selected.metadata.materialInputStorageKey))).toString('utf8')) as NormalizedSourceRecord;
          delete retainedInput.metadata.materialRelevance;
          const reused = await processCollectedMaterial({ source, context: {}, normalized: structuredClone(retainedInput), document: sample.document, target, relevanceOnly: true, confirmedOnly: true, persist: async value => value.identity });
          assert.equal(reused.saved?.subject?.id, project.id);
          assert.equal(association.mock.callCount(), calls, 'A validated exact-capture review avoids another short model check');
          assert.equal(parser.mock.callCount(), parses, 'The same content is not read twice');
          const other = await processCollectedMaterial({ source, context: {}, normalized: structuredClone(retainedInput), document: sample.document, target: { ...target, projectId: 'not-this-project' }, relevanceOnly: true, confirmedOnly: true, persist: async value => value.identity });
          assert.notEqual(other.saved?.subject?.id, 'not-this-project', 'Target-free review reuse cannot manufacture another target association');
        }
        releaseCrawl.resolve(); await crawlDone.promise;
      } finally {
        firstPair.resolve(); releaseCrawl.resolve(); shutdown.abort();
        await Promise.all([readings.close(), crawlWorker.close()]); connection.disconnect();
        association.mock.restore(); parser.mock.restore(); discovery.mock.restore();
      }
    }
    await t.test('a second target queued before the first reading reuses its full archive and finalizes without another model', async () => {
      const projects = (await readState({ projectIds: ['throughput-before', 'throughput-after'] })).projects;
      const targets = projects.map(project => ({ projectId: project.id, projectName: project.name, city: project.city, address: project.address }));
      assert.equal(targets.length, 2);
      const text = targets.map(target => `ЖК «${target.projectName}» в Оскемене, ${target.address}. Здесь описано строительство конкретного жилого комплекса и его собственного двора.`).join('\n');
      const url = 'https://example.org/throughput/shared-two-targets';
      const document: FetchedDocument = { body: Buffer.from(`<main>${text.split('\n').map(line => `<p>${line}</p>`).join('')}</main>`), url, requestedUrl: url, contentType: 'text/html', fetchedAt: '2026-10-19T00:00:00Z', status: 200, headers: {} };
      const normalized: NormalizedSourceRecord = { sourceId: source.id, externalId: url, url, title: 'Two acquired project passages', kind: 'news', fetchedAt: document.fetchedAt,
        ...contentHashes(document.body, { text }), parserVersion: 'offline-throughput-shared-1', text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: 'native:paragraph:1' }] }],
        extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [], metadata: { aiUsePermitted: true, publicDisplayPermitted: true } };
      const saved = await processCollectedMaterial({ source, context: {}, normalized, document, target: targets[0], deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value, document, target: targets[0] }) });
      const pending = await readState({ materialIds: [saved.saved.materialId] });
      const first = pending.jobs.find(job => job.kind === 'extract' && job.payload.materialId === saved.saved.materialId && job.payload.purpose === 'material_semantics')!;
      const second = await mutateState(state => queues.createJobInState(state, { kind: first.kind, key: `${first.idempotencyKey}-second-target`,
        subject: first.subject, sourceId: first.sourceId, inputVersionIds: first.inputVersionIds,
        payload: { ...first.payload, target: targets[1] }, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() }), { scope: { jobIds: [first.id], sourceIds: [source.id] } });
      assert.equal((await readJob(first.id))!.status, 'queued', 'Both target jobs exist before either detailed reading finishes');
      const matcher = t.mock.method(materialRelevanceMatcher, 'run', async (candidate: NormalizedSourceRecord) => ({
        status: 'matched' as const, subject: { type: 'project' as const, id: targets[0]!.projectId }, method: 'model' as const,
        evidence: [{ sourceUrl: candidate.url, locator: 'native:paragraph:1', quote: candidate.text }], reasons: ['Exact first target passage'],
      }));
      const parser = t.mock.method(materialParser, 'run', async (input: PageReviewInput) => capturedSubjectReview(input, targets.map(target => ({ kind: 'project', name: target.projectName }))));
      const firstDone = Promise.withResolvers<void>(); const secondDone = Promise.withResolvers<void>();
      void firstDone.promise.catch(error => secondDone.reject(error));
      const connection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      const shutdown = new AbortController(); const processor = createCollectionProcessor(shutdown.signal);
      const readings = new Worker(queues.MATERIAL_READINGS_QUEUE, async (job, token) => {
        try {
          const result = await processor(job, token);
          if (job.data.jobId === first.id) firstDone.resolve();
          if (job.data.jobId === second.id) secondDone.resolve();
          return result;
        } catch (error) { firstDone.reject(error); secondDone.reject(error); throw error; }
      }, { connection, concurrency: 2, autorun: false });
      readings.on('error', error => { firstDone.reject(error); secondDone.reject(error); });
      try {
        await queues.dispatchPendingJobs(); void readings.run().catch(error => firstDone.reject(error)); await firstDone.promise;
        assert.equal((await readJob(first.id))!.status, 'completed');
        assert.equal(matcher.mock.callCount(), 1); assert.equal(parser.mock.callCount(), 1);
        await mutateState(state => { state.jobs.find(job => job.id === second.id)!.nextRunAt = new Date().toISOString(); }, { scope: { jobIds: [second.id] } });
        await queues.dispatchPendingJobs(); await secondDone.promise;
        const completed = (await readJob(second.id))!;
        assert.equal(completed.status, 'completed'); assert.equal(completed.stage, 'material_semantics_complete');
        assert.equal(completed.attempts, 1, 'A complete reused reading finalizes in one admission, not association requeue');
        assert.notEqual(completed.payload.materialRelevanceChecked, true, 'No synthetic short-match proof is needed for full archive finalization');
        assert.equal(matcher.mock.callCount(), 1, 'The second target adds zero short-model calls');
        assert.equal(parser.mock.callCount(), 1, 'The second target adds zero detailed-model calls');
        const material = (await readState({ materialIds: [saved.saved.materialId] })).materials.find(item => item.id === saved.saved.materialId)!;
        assert.deepEqual(material.links.filter(link => link.confirmed).map(link => link.subject.id).sort(), targets.map(target => target.projectId).sort());
        t.diagnostic(JSON.stringify({ secondTargetStatus: completed.status, secondTargetStage: completed.stage, secondTargetAttempts: completed.attempts, totalQuickCalls: matcher.mock.callCount(), totalDetailCalls: parser.mock.callCount() }));
      } finally { shutdown.abort(); await readings.close(); connection.disconnect(); matcher.mock.restore(); parser.mock.restore(); }
    });
    await t.test('twenty BullMQ material slots make progress after terminal cancellation and error', async () => {
      const slots = 20; const total = slots + 2;
      const queueName = `${queues.MATERIAL_READINGS_QUEUE}-capacity-smoke-${randomUUID()}`;
      const queueConnection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      const workerConnection = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      let queue: Queue | undefined;
      const release = Array.from({ length: total }, () => Promise.withResolvers<void>());
      const started = Array.from({ length: total }, () => Promise.withResolvers<void>());
      const full = Promise.withResolvers<void>(); const failed = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>(); const allTerminal = Promise.withResolvers<void>();
      const outcomes = new Map<number, 'completed' | 'failed'>();
      let active = 0; let maximum = 0; let cancelledResult: unknown;
      const workerError = Promise.withResolvers<unknown>();
      let worker: Worker | undefined; let runPromise: Promise<void> | undefined;
      try {
        const ownedQueue = queue = new Queue(queueName, { connection: queueConnection });
        for (let slot = 0; slot < total; slot++) await ownedQueue.add('slot', { slot }, { jobId: `slot-${slot}` });
        worker = new Worker(queueName, async job => {
          const slot = job.data.slot as number;
          active++; maximum = Math.max(maximum, active); started[slot]!.resolve();
          if (active === slots) full.resolve();
          try {
            await release[slot]!.promise;
            if (slot === 0) throw new Error('capacity smoke failure');
            return slot === 1 ? { cancelled: true } : { status: 'completed' };
          } finally { active--; }
        }, { connection: workerConnection, autorun: false, concurrency: slots });
        worker.on('error', error => workerError.resolve(error));
        worker.on('completed', (job, result) => {
          outcomes.set(job.data.slot, 'completed');
          if (job.data.slot === 1) { cancelledResult = result; cancelled.resolve(); }
          if (outcomes.size === total) allTerminal.resolve();
        });
        worker.on('failed', job => {
          if (!job) return;
          outcomes.set(job.data.slot, 'failed');
          if (job.data.slot === 0) failed.resolve();
          if (outcomes.size === total) allTerminal.resolve();
        });
        runPromise = worker.run();
        void runPromise.catch(error => workerError.resolve(error));
        const safeWait = <T>(promise: Promise<T>) => Promise.race([promise, workerError.promise.then(error => { throw error; })]);
        await safeWait(full.promise);
        assert.equal(maximum, slots, 'BullMQ runs all twenty slots concurrently without starving queued jobs');
        release[0]!.resolve();
        await Promise.all([safeWait(failed.promise), safeWait(started[slots]!.promise)]);
        release[1]!.resolve();
        await Promise.all([safeWait(cancelled.promise), safeWait(started[slots + 1]!.promise)]);
        for (let slot = 2; slot < total; slot++) release[slot]!.resolve();
        await safeWait(allTerminal.promise);
        assert.equal(outcomes.get(0), 'failed', 'A processor error terminates its job and releases the slot');
        assert.equal(outcomes.get(1), 'completed');
        assert.deepEqual(cancelledResult, { cancelled: true }, 'A cancellation result completes and releases the slot');
        assert.equal(outcomes.size, total);
        assert.equal(active, 0);
        t.diagnostic(JSON.stringify({ workerConcurrency: slots, maximumSimultaneous: maximum, jobsCompleted: total - 1, jobsFailed: 1, cancellationReleasedSlot: true, errorReleasedSlot: true }));
      } finally {
        for (const gate of release) gate.resolve();
        if (worker) await worker.close();
        if (runPromise) await runPromise.catch(() => undefined);
        await queue?.obliterate({ force: true });
        await queue?.close(); workerConnection.disconnect(); queueConnection.disconnect();
      }
    });
    t.diagnostic(JSON.stringify({ scenario: 'four queued quicks plus four arrivals, two slots, one cancelled stale delivery, discovery gate', measurements, liveModelDuration: 'not measured; deterministic fake responses only' }));
  } finally {
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end(); process.env = environment; await rm(directory, { recursive: true, force: true });
  }
});
