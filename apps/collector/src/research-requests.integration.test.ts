import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { Worker } from 'bullmq';
import Redis from 'ioredis';
import pg from 'pg';
import { z } from 'zod';
import { getConfig, requireDatabaseUrl } from '../../../packages/config/src/index.js';
import type { DurableJob, Project, Source } from '../../../packages/domain/src/index.js';
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, HttpClient, NormalizedSourceRecord, SourceRecord } from '../../../packages/connectors/src/types.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import type { ResearchProgress } from '../../../packages/db/src/research-requests.js';
import { legalNameKey } from '../../../packages/connectors/src/legal-identity.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { mockPublicHttp } from '../../../packages/connectors/src/test-support/http.js';
import { pdfFixture } from '../../../packages/connectors/src/test-support/pdf.js';
import { searchPreview } from './search-preview.js';
import type { PreviewEvent } from './search-preview.js';
import { namedCompanyClaims } from '../../../packages/db/src/named-company-resolution.js';
import { projectTarget } from './targets.js';
import type { AnalysisRunner } from '../../../packages/analysis-contracts/src/types.js';
import { recordedResult, recoveryLimits } from '../../../packages/db/src/test-support/recovery-fixture.js';
import { capturedSubjectReview } from './test-support/material-review.js';

const execute = promisify(execFile);

/** Captured source responses; real adapters' normalization, PostgreSQL, storage, queue delivery and coordinator. */
// Launch with DEMO_MODE=false before module imports: scheduler SQL predicates capture the startup dataset.
test('staff research without a preexisting project persists first native material before other sources and analyses it immediately; target budgets resume their cursor', { skip: process.env.SAQ_COLLECTOR_INTEGRATION !== '1', timeout: 120_000 }, async t => {
  const environment = { ...process.env };
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `saq_research_${suffix}`;
  const redisName = `saq-research-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-research-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let databaseCreated = false; let redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  let connection: Redis | undefined; let collectorClaim: Worker | undefined; let analysisClaim: Worker | undefined;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${databaseName}`); databaseCreated = true;
    const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.href; process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/); process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    // These imports intentionally test the module-loading boundary: storage captures STORAGE_DIR once, after isolation.
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { getPool, closeDatabase: closeDb } = await import('../../../packages/db/src/client.js');
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
    const { retryJob } = await import('../../../packages/db/src/service.js');
    const { closeQueues: closeQueueConnections, createJobInState, dispatchPendingJobs, getQueue } = await import('../../../packages/db/src/queue.js');
    const { createResearchRequest, readResearchRequest } = await import('../../../packages/db/src/research-requests.js');
    const { getAdapter, SafeHttpClient } = await import('../../../packages/connectors/src/index.js');
    const { collectOnce, runCollectionJob, enqueueCollection, scheduleDueJobs } = await import('./worker.js');
    const { materialParser, materialRelevanceMatcher } = await import('./context.js');
    // Expected names belong to the literal captured source fixtures below; the parser has no target or catalogue access.
    const sourceSubjects = [
      'Неподготовленная Набережная 728', 'Неподготовленная Набережная 728 новое имя', 'Riverside',
      'Неподготовленный Архивный Берег',
      'Речной Бюджет 730', 'Самостоятельный Берег 749', 'Поздний Речной Берег 729',
      'Viva Park 731', 'Соседний Берег 732', 'Корпоративный Парк 739',
      'Новый Берег saturated 735', 'Новый Берег ambiguous 735', 'Новый Берег withdrawn 735',
      'Новый Берег credentials 735', 'Новый Берег privacy-only 735',
    ].map(name => ({ kind: 'project' as const, name }));
    let semanticCalls = 0;
    t.mock.method(materialParser, 'run', async (input: Parameters<typeof materialParser.run>[0]) => { semanticCalls++; return capturedSubjectReview(input, sourceSubjects, { 'https://builder.example/about': 'developer' }); });
    // The deterministic identity boundary uses source-local spans, never a whole-page quote.
    t.mock.method(materialRelevanceMatcher, 'run', async (
      candidate: Parameters<typeof materialRelevanceMatcher.run>[0],
      target: Parameters<typeof materialRelevanceMatcher.run>[1],
    ) => {
      const match = matchSourceTarget(candidate.text, target, candidate.url);
      if (match.status !== 'unrelated' || match.evidence.length) return match;
      const passage = /[^\n.!?;]+(?:[.!?;]|$)/u.exec(candidate.text);
      const raw = passage?.[0] ?? '';
      const quote = raw.trim();
      if (!passage || !quote) return match;
      const start = passage.index + raw.indexOf(quote);
      return { ...match, evidence: [{ sourceUrl: candidate.url, locator: `text:offset:${start}-${start + quote.length}`, quote }] };
    });
    closeDatabase = closeDb; closeQueues = closeQueueConnections;
    await migrate();
    connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    await connection.ping();
    const { reconcileResearchRequest, RESEARCH_LIMITS } = await import('./research-requests.js');
    // Acquisition persists candidates first; confirmation belongs to the independently queued reading job.
    const completeMaterialReadings = async (requestId: string) => {
      for (let pass = 0; pass < 4; pass++) {
        const jobs = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='extract' AND payload->>'status'='queued' AND payload->'payload'->>'researchRequestId'=$1 ORDER BY id", [requestId]);
        if (!jobs.rowCount) break;
        for (const { payload } of jobs.rows) await runCollectionJob(payload.id);
      }
      const pending = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='extract' AND payload->>'status'='queued' AND payload->'payload'->>'researchRequestId'=$1", [requestId]);
      const pendingMaterialIds = pending.rows.flatMap(({ payload: job }) => typeof job.payload.materialId === 'string' ? [job.payload.materialId] : []);
      const pendingMaterials = pendingMaterialIds.length ? (await readState({ materialIds: pendingMaterialIds })).materials : [];
      const pendingState = pending.rows.map(({ payload: job }) => {
        const material = pendingMaterials.find(item => item.id === job.payload.materialId);
        const currentVersionId = material?.currentVersionId;
        const version = material?.versions.find(item => item.id === currentVersionId);
        const checks = material?.metadata.identityChecks;
        const identityStatuses = checks && typeof checks === 'object' && !Array.isArray(checks)
          ? Object.fromEntries(Object.entries(checks).map(([key, value]) => [key,
            value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).status ?? null : null])) : null;
        return {
          id: job.id, status: job.status, stage: job.stage, attempts: job.attempts, maxAttempts: job.maxAttempts,
          purpose: job.payload.purpose ?? null, materialId: job.payload.materialId ?? null,
          materialRelevanceChecked: job.payload.materialRelevanceChecked ?? null,
          materialRelevanceCaptureHash: job.payload.materialRelevanceCaptureHash ?? null,
          currentVersionHash: version?.significantHash ?? null, identityContentHash: material?.metadata.identityContentHash ?? null, identityStatuses,
          result: job.result && typeof job.result === 'object' && !Array.isArray(job.result)
            ? Object.fromEntries(Object.entries(job.result).filter(([key]) => ['association', 'readingDeferred', 'materialId', 'status'].includes(key))) : null,
          error: job.error,
        };
      });
      assert.equal(pending.rowCount, 0, `The bounded relevance pass and its queued full reading settle before assertions: ${JSON.stringify(pendingState)}`);
      await reconcileResearchRequest(requestId);
    };
    const { storage } = await import('../../../packages/db/src/storage.js');
    collectorClaim = new Worker(getQueue('collector').name, undefined, { connection, autorun: false });
    analysisClaim = new Worker(getQueue('analysis').name, undefined, { connection, autorun: false });
    await mutateState(state => {
      state.regions.push(...createRegions());
      for (const source of createSources().filter(source => ['homeportal-search', 'developer-page'].includes(source.id))) {
        source.enabled = true; source.discoveryEnabled = true;
        source.schedule.minDelayMs = 0; source.schedule.maxRequestsPerRun = 12;
        if (source.id === 'developer-page') source.config = { ...source.config, searchable: true, automatedCollection: true, aiUse: true, nativeWebSearch: false, domains: ['example.org'], seedUrls: ['https://example.org/project'], publicDisplay: true, renderJavaScript: false };
        state.sources.push(source);
      }
    }, { forceDatabase: true });
    assert.equal((await getPool().query('SELECT id FROM projects')).rowCount, 0);
    const background = await mutateState(state => createJobInState(state, { kind: 'discovery', key: 'old-fifo-work', sourceId: 'developer-page', regionId: 'oskemen' }), { scope: {} });
    await getQueue('collector').add('discovery', { jobId: background.id }, { jobId: background.id });
    const name = 'Неподготовленная Набережная 728';
    const accepted = await createResearchRequest({ id: 'integration-analyst', role: 'analyst' }, { name, knownFacts: 'Непроверенный адрес: ул. Выдуманная, 999; БИН 999999999999', website: 'https://example.org/project' });
    assert.equal(accepted.statusUrl, `/api/research/${accepted.id}`);
    const before = await readResearchRequest(accepted.id);
    assert.equal(before?.status, 'queued'); assert.equal(before?.materialCount, 0); assert.equal(before?.firstResultAt, null);
    const pending = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [before!.projectId])).rows[0]!.payload;
    assert.equal(pending.name, name); assert.equal(pending.address, ''); assert.equal(pending.identityStatus, 'needs_review');
    assert.deepEqual(pending.participants, []); assert.deepEqual(pending.sourceUrls, []); assert.equal(pending.companyId, null);
    assert.equal(JSON.stringify(pending).includes('Выдуманная'), false);
    await assert.rejects(createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'almaty' }), /мониторинг выключен/);
    await dispatchPendingJobs();
    const rootDelivery = await collectorClaim.getNextJob('research-root-claim');
    assert.equal(rootDelivery?.id, accepted.id, 'interactive intake must be claimed ahead of older FIFO background work');
    await rootDelivery!.moveToCompleted(await runCollectionJob(accepted.id), 'research-root-claim', false);
    const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [accepted.id])).rows.map(row => row.payload);
    assert.equal(children.length, 2);
    const nativeJob = children.find(job => job.sourceId === 'homeportal-search')!;
    const slowJob = children.find(job => job.sourceId === 'developer-page')!;
    assert.equal(slowJob.status, 'queued'); assert.equal(slowJob.stage, null, 'Independent sources are queued immediately rather than gated on native discovery');
    const nativeDelivery = await collectorClaim.getNextJob('research-native-claim');
    assert.equal(nativeDelivery?.id, nativeJob.id, 'native discovery must also beat the still-unclaimed legacy sweep');
    const native = getAdapter('homeportal-search')!;
    const url = 'https://homeportal.kz/ru/projects/872812';
    const payload = { success: true, data: { basicData: { name, address: 'ул. Источниковая, 28', city: { id: 73, name: 'Оскемен' } }, apartmentData: [{ spot_number: 'Дом А' }], companyData: { developerData: { name: 'ТОО Источниковый Застройщик', bin: '123456789012' } } } };
    t.mock.method(native, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
      assert.equal(input.target?.projectName, payload.data.basicData.name); assert.equal(input.target?.address, undefined); assert.deepEqual(input.target?.bins, []);
      return { access: { status: 'available', message: 'Captured native response', checkedAt: new Date().toISOString() }, records: [{ externalId: '872812', url, title: payload.data.basicData.name, kind: 'project' }], coverage: { complete: false, description: 'Captured native response', limitations: [] } };
    });
    t.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ access: { status: 'available', message: 'Captured native card', checkedAt: new Date().toISOString() }, record,
      document: { body: new TextEncoder().encode(JSON.stringify(payload)), url: 'https://api.homeportal.kz/api/v1/objects-detail/872812', requestedUrl: 'https://api.homeportal.kz/api/v1/objects-detail/872812', contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }));
    const startedAt = Date.now();
    await nativeDelivery!.moveToCompleted(await runCollectionJob(nativeJob.id), 'research-native-claim', false);
    const partial = await readResearchRequest(accepted.id);
    assert.equal(partial?.status, 'collecting'); assert.equal(partial?.materialCount, 1); assert.ok(partial?.firstResultAt);
    assert.ok(Date.parse(partial!.firstResultAt!) >= startedAt);
    assert.equal(partial?.sources.find(source => source.id === 'developer-page')?.status, 'queued');
    assert.equal(partial?.sources.find(source => source.id === 'homeportal-search')?.count, 1);
    assert.equal(partial?.materials[0]?.association, 'confirmed');
    assert.equal(partial?.materials[0]?.excerpt, undefined, 'Confirmed native identity does not expose unreviewed source text');
    const materials = await getPool().query<{ material_id: string; project_id: string; storage_key: string }>('SELECT r.material_id,r.project_id,v.storage_key FROM source_records r JOIN source_versions v ON v.source_record_id=r.id WHERE r.source_id=$1', ['homeportal-search']);
    assert.equal(materials.rowCount, 1); assert.equal(materials.rows[0]!.material_id, partial!.materials[0]!.id); assert.ok(materials.rows[0]!.storage_key);
    const savedProject = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [partial!.projectId])).rows[0]!.payload;
    assert.equal(savedProject.identityStatus, 'confirmed'); assert.equal(savedProject.address, 'ул. Источниковая, 28');
    assert.deepEqual(savedProject.parts.map(part => part.name), ['Дом А']);
    assert.deepEqual(savedProject.participants.map(person => person.bin), ['123456789012']);
    const analysis = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='analysis' AND subject_type='material' AND subject_id=$1", [partial!.materials[0]!.id])).rows.map(row => row.payload);
    assert.equal(analysis.length, 1); assert.equal(analysis[0]!.status, 'queued'); assert.ok(Date.parse(analysis[0]!.nextRunAt) <= Date.now());
    assert.equal(analysis[0]!.payload.critical, true); assert.equal(analysis[0]!.payload.researchRequestId, accepted.id);
    await dispatchPendingJobs();
    const analysisDelivery = await analysisClaim.getNextJob('research-analysis-claim');
    assert.equal(analysisDelivery?.id, analysis[0]!.id, 'material analysis is claimable now, not delayed to the nightly window');
    await analysisDelivery!.moveToCompleted({ deliveryObserved: true }, 'research-analysis-claim', false);
    const resumed = await readResearchRequest(accepted.id);
    assert.deepEqual(resumed?.materials, partial?.materials); assert.equal(resumed?.firstResultAt, partial?.firstResultAt);
    await runCollectionJob(nativeJob.id); // Finished source delivery is idempotent.
    assert.equal((await readResearchRequest(accepted.id))?.materialCount, 1);

    await t.test('source-backed native ID reuses the same real object after the source card is renamed', async st => {
      const renamed = `${name} новое имя`;
      st.mock.method(native, 'discover', async (): Promise<DiscoveryResult> => ({ access: { status: 'available', message: 'Captured renamed source object', checkedAt: new Date().toISOString() },
        records: [{ externalId: '872812', url, title: renamed, kind: 'project' }], coverage: { complete: false, description: 'Captured source rename', limitations: [] } }));
      st.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ access: { status: 'available', message: 'Captured renamed source object', checkedAt: new Date().toISOString() }, record,
        document: { body: new TextEncoder().encode(JSON.stringify({ ...payload, data: { ...payload.data, basicData: { ...payload.data.basicData, name: renamed } } })), url: 'https://api.homeportal.kz/api/v1/objects-detail/872812', requestedUrl: url, contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }));
      const second = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: renamed });
      await runCollectionJob(second.id);
      const job = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='homeportal-search' AND payload->'payload'->>'researchRequestId'=$1", [second.id])).rows[0]!.payload;
      await runCollectionJob(job.id);
      const detail = await readResearchRequest(second.id);
      assert.equal(detail?.projectId, partial?.projectId);
      const roots = await getPool().query<{ payload: Project }>("SELECT payload FROM projects WHERE id<>$1", [partial!.projectId]);
      assert.ok(roots.rows.some(row => row.payload.redirectedTo === partial!.projectId));
      payload.data.basicData.name = renamed;
    });

    await t.test('news collection reparses an in-flight verdict after native redirect and does not reactivate an unlinked historical match', async raceTest => {
      const newsSource = createSources().find(source => source.id === 'google-news')!;
      newsSource.schedule.minDelayMs = 0;
      newsSource.config = { ...newsSource.config, aiUse: true, publicDisplay: true };
      await mutateState(state => { state.sources.push(newsSource); }, { scope: {} });
      try {
        const canonicalId = partial!.projectId!;
        const canonical = (await readState({ projectIds: [canonicalId] })).projects.find(project => project.id === canonicalId)!;
        const historicalId = `project-research-${randomUUID()}`;
        await mutateState(state => {
          state.projects.push({ ...structuredClone(canonical), id: historicalId, companyId: null, companyName: 'Компания не установлена', participants: [],
            materialIds: [], sourceUrls: [], timeline: [], geometries: [], parts: [], redirectedTo: null,
            report: { status: 'missing', report: null, history: [], lastError: null } });
        }, { scope: {} });
        const urls = ['first', 'second'].map(part => `https://example.org/news-native-race/${historicalId}/${part}`);
        const html = urls.map((_url, index) => `<html><head><title>ЖК ${canonical.name}: сообщение ${index + 1}</title></head><body><article>
          <h1>ЖК ${canonical.name} в Оскемене</h1><p>ЖК ${canonical.name} в Оскемене по адресу ул. Источниковая, 28.
          Сохранённое сообщение ${index + 1} о строительстве жилого комплекса содержит собственный текст издателя, а не поисковый анонс.</p></article></body></html>`);
        const http: HttpClient = { async request(url) {
          const index = new URL(url).hostname === 'news.google.com';
          const article = urls.indexOf(url);
          assert.ok(index || article >= 0, 'Only the captured news index and two publisher articles may be fetched');
          const body = index ? `<rss><channel>${urls.map((url, position) => `<item><title>ЖК ${canonical.name} в Оскемене ${position + 1}</title>
            <link>${url}</link><guid>${url}</guid><source url="https://example.org">Тестовое городское издание</source></item>`).join('')}</channel></rss>` : html[article]!;
          return { access: { status: 'available', message: 'Captured news index or publisher article', checkedAt: new Date().toISOString() },
            document: { body: new TextEncoder().encode(body), url, requestedUrl: url, contentType: index ? 'application/xml' : 'text/html',
              fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
        } };
        const news = getAdapter(newsSource.adapterId)!;
        const discover = news.discover.bind(news); const fetch = news.fetch.bind(news); const normalize = news.normalize.bind(news);
        const historicalTarget = { projectId: historicalId, projectName: canonical.name, city: canonical.city, address: canonical.address };
        const discovered = await discover({ target: historicalTarget, limit: 2 }, { http, settings: newsSource.config });
        assert.equal(discovered.records.length, 2);
        const previousFetch = await fetch(discovered.records[1]!, { http });
        const previous = await normalize(previousFetch);
        assert.equal(previous.identity?.status, 'matched');
        previous.identity = { ...previous.identity!, method: 'model' };
        const oldSaved = await ingestSourceRecord({ normalized: previous, document: previousFetch.document, projectId: historicalId, target: historicalTarget });
        const canonicalTarget = projectTarget(canonical, []);
        await ingestSourceRecord({ normalized: await normalize({ ...previousFetch, record: { ...previousFetch.record,
          data: { ...previousFetch.record.data, target: canonicalTarget } } }), document: previousFetch.document, projectId: canonicalId, target: canonicalTarget });
        await mutateState(state => {
          state.projects.find(project => project.id === historicalId)!.redirectedTo = canonicalId;
          const material = state.materials.find(material => material.id === oldSaved.materialId)!;
          // Legacy fixture: the alias link was retired, but its current target-local verdict remains as history.
          material.links = material.links.filter(link => link.subject.type !== 'project' || link.subject.id !== historicalId);
        }, { scope: { projectIds: [historicalId], materialIds: [oldSaved.materialId] } });
        const oldVersions = (await readState({ materialIds: [oldSaved.materialId] })).materials.find(material => material.id === oldSaved.materialId)!.versions;
        // The previous source rename leaves the canonical catalogue name unchanged.
        // Discover the current captured card name so native identity, not a stale fixture assertion, drives the redirect.
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: payload.data.basicData.name, cityId: canonical.cityId });
        const pendingId = (await readResearchRequest(request.id))!.projectId!;
        await runCollectionJob(request.id);
        const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
        const newsJob = children.find(job => job.sourceId === newsSource.id)!;
        const nativeJob = children.find(job => job.sourceId === 'homeportal-search')!;
        const checkpoint = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
        let fetches = 0;
        raceTest.mock.method(news, 'discover', (input: DiscoveryInput = {}) => discover(input, { http, settings: newsSource.config }));
        raceTest.mock.method(news, 'fetch', (record: SourceRecord) => { fetches++; return fetch(record, { http }); });
        raceTest.mock.method(news, 'normalize', async (fetched: FetchResult, context?: ConnectorContext) => {
          const normalized = await normalize(fetched, context);
          if (fetched.record.url === urls[1]) {
            const target = z.object({ projectId: z.string() }).parse(fetched.record.data?.target);
            if (target.projectId === pendingId) { checkpoint.resolve(); await resume.promise; }
          }
          return normalized;
        });
        const collecting = runCollectionJob(newsJob.id);
        await Promise.race([checkpoint.promise, collecting.then(() => { throw new Error('News collection finished before the intended in-flight verdict'); })]);
        try {
          assert.equal((await readResearchRequest(request.id))!.sources.find(source => source.id === newsSource.id)!.count, 1, 'The first news item is saved before the redirect');
          await runCollectionJob(nativeJob.id);
          assert.equal((await readResearchRequest(request.id))!.projectId, canonicalId);
        } finally { resume.resolve(); await collecting; }
        await completeMaterialReadings(request.id);
        const detail = (await readResearchRequest(request.id))!;
        const result = detail.sources.find(source => source.id === newsSource.id)!;
        const persistedNewsJob = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [newsJob.id])).rows[0]!.payload;
        const persistedProgress = persistedNewsJob.result as { materials?: unknown; cursor?: unknown; targetIndex?: unknown; targets?: unknown[] };
        const persistedMaterialIds = Array.isArray(persistedProgress?.materials) ? persistedProgress.materials.filter((value): value is string => typeof value === 'string') : [];
        const visibleArticleUrls = detail.materials.filter(material => urls.includes(material.url ?? '')).map(material => ({ url: material.url, association: material.association }));
        assert.equal(result.status, 'completed'); assert.equal(result.count, 2, `A source count includes recorded material IDs still visible in the request: ${JSON.stringify({
          persistedStatus: persistedNewsJob.status, persistedMaterialIds, targetIndex: persistedProgress?.targetIndex, targetCount: persistedProgress?.targets?.length,
          hasCursor: typeof persistedProgress?.cursor === 'string', visibleArticleUrls,
        })}`); assert.equal(result.error, undefined);
        assert.deepEqual(visibleArticleUrls, urls.map(url => ({ url, association: 'confirmed' })));
        assert.equal(fetches, 2, 'Canonical reconciliation neither refetches articles nor retries unrelated failures');
        const current = (await readState({ materialIds: [oldSaved.materialId] })).materials.find(material => material.id === oldSaved.materialId)!;
        for (const version of oldVersions) assert.deepEqual(current.versions.find(item => item.id === version.id), version, 'The semantic cutover may append an immutable extraction, never rewrite historical versions');
        assert.equal(current.links.some(link => link.confirmed && link.subject.type === 'project' && [historicalId, pendingId].includes(link.subject.id)), false);
        assert.ok(current.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === canonicalId));
        const checks = z.record(z.string(), z.object({ status: z.string(), subject: z.object({ type: z.string(), id: z.string() }).nullable() })).parse(current.metadata.identityChecks);
        assert.equal(checks[`project:${canonicalId}`]!.status, 'matched');
      } finally {
        await mutateState(state => { const source = state.sources.find(source => source.id === newsSource.id)!; source.enabled = false; source.discoveryEnabled = false; },
          { scope: { sourceIds: [newsSource.id] } });
      }
    });

    await t.test('migration 007 installs keyless Krisha discovery in existing databases and preserves explicit source/coverage restrictions', async () => {
      const sql = await readFile(new URL('../../../packages/db/migrations/007_krisha_projects.sql', import.meta.url), 'utf8');
      await getPool().query(sql);
      try {
        const installed = (await getPool().query<{ payload: Source }>("SELECT payload FROM sources WHERE id='krisha-projects'")).rows[0]!.payload;
        assert.equal(installed.adapterId, 'krisha-projects');
        assert.equal(installed.enabled, true);
        assert.equal(installed.discoveryEnabled, true);
        assert.equal(installed.authorization, 'none');
        assert.equal(installed.config.automatedCollection, true);
        assert.equal(installed.config.publicDisplay, false);
        assert.equal(installed.config.publicFacts, true);
        assert.equal(installed.config.credentialsEnv, undefined);
        const cities = (await getPool().query<{ id: string }>("SELECT id FROM regions WHERE kind='city' ORDER BY id")).rows.map(row => row.id);
        assert.deepEqual(installed.coverage.map(coverage => coverage.regionId).sort(), cities);
        await mutateState(state => {
          const source = state.sources.find(source => source.id === installed.id)!;
          source.enabled = false;
          source.coverage.find(coverage => coverage.regionId === 'almaty')!.supported = false;
        }, { scope: { sourceIds: [installed.id] } });
        await getPool().query(sql);
        const preserved = (await readState({ sourceIds: [installed.id] })).sources.find(source => source.id === installed.id)!;
        assert.equal(preserved.enabled, false);
        assert.equal(preserved.coverage.find(coverage => coverage.regionId === 'almaty')!.supported, false);
        assert.equal((await getPool().query("SELECT id FROM sources WHERE id='krisha-projects'")).rowCount, 1);
        assert.equal((await getPool().query("SELECT supported FROM source_region_coverage WHERE source_id='krisha-projects' AND region_id='almaty'")).rows[0]!.supported, false);
      } finally {
        await mutateState(state => { state.sources.find(source => source.id === 'krisha-projects')!.enabled = false; }, { scope: { sourceIds: ['krisha-projects'] } });
      }
    });

    await t.test('ordinary name and city research discovers Krisha before Homeportal, fills empty location and queues native images without replacing official facts', async st => {
      const sourceId = 'krisha-projects';
      const cityId = 'krisha-integration-city';
      const nativeName = 'Нативный Неподготовленный Берег 905811';
      const cardUrl = 'https://krisha.kz/complex/show/karaganda/catalogue-card-a9x/';
      const photoUrl = 'https://krisha-photos.kcdn.online/complex/test/native-original.jpeg';
      const layoutUrl = 'https://krisha-photos.kcdn.online/complex/test/native-layout.jpeg';
      const complex = { id: 905811, name: nativeName, region: 'Караганда', address: 'Караганда, ул. Каталожная, 17',
        map: { lat: 49.802, lon: 73.111, zoom: 17 }, stateText: 'Сдан в эксплуатацию', priceSquareFrom: 421000,
        photos: [{ src: photoUrl, w: 1600, h: 1000 }, { src: photoUrl, w: 1600, h: 1000 }],
        layoutsPhotos: [{ src: layoutUrl, w: 1200, h: 900 }], layouts: [{ rooms: 2, square: 70, price: 29470000 }] };
      const firstHtml = `<html><head><link rel="canonical" href="${cardUrl}"></head><body>
        <script>window.data = ${JSON.stringify({ complex })};</script>
        <h1>${complex.name}</h1><div class="complex-docs"><h2 class="complex-docs__title">Есть документы на ЖК</h2>
        <div class="complex-docs__text">ЖК уже сдан в эксплуатацию — заявление площадки, не самостоятельная правовая проверка.</div>
        <div class="complex-docs__list-item">Разрешение МИО: KZ00PDD00090581 от 01.10.2026</div></div></body></html>`;
      const { agent } = mockPublicHttp(st);
      let catalogueName = nativeName;
      let cardHtml = firstHtml;
      const origin = agent.get('https://krisha.kz');
      origin.intercept({ path: /^\/region\/ajaxAutocomplete\?/ }).reply(200, JSON.stringify([
        { id: 721, alias: 'karaganda', name: 'Караганда', type: 'city', hasComplexes: true },
      ]), { headers: { 'content-type': 'application/json' } }).persist();
      origin.intercept({ path: /^\/complex\/ajaxGetComplexesList\?/ }).reply(200, () => JSON.stringify([
        { key: 4511, value: catalogueName, id: complex.id },
      ]), { headers: { 'content-type': 'application/json' } }).persist();
      origin.intercept({ path: /^\/complex\/search\/?\?/ }).reply(200, () => `<html><script>window.data = ${JSON.stringify({ search: { ids: [complex.id] } })};</script>
        <div class="complex-cards--search"><div class="complex-card" data-complex-id="${complex.id}" data-name="${catalogueName}" data-complex-region="${complex.region}">
        <a class="complex-card__main-block" data-complex-id="${complex.id}" href="${cardUrl}">${catalogueName}</a></div></div></html>`,
      { headers: { 'content-type': 'text/html' } }).persist();
      origin.intercept({ path: new URL(cardUrl).pathname }).reply(200, () => cardHtml, { headers: { 'content-type': 'text/html' } }).persist();
      await mutateState(state => {
        const source = state.sources.find(source => source.id === sourceId)!;
        source.enabled = true; source.discoveryEnabled = true; source.schedule.minDelayMs = 0;
        source.config = { ...source.config, aiUse: true, publicImages: false };
        // This city is added after migration: native city resolution needs neither a preconfigured ID nor a curated city entry.
        state.regions.push({ ...createRegions().find(region => region.id === 'oskemen')!, id: cityId, parentId: 'kz', name: 'Караганда', nameKk: 'Қарағанды', externalIds: {} });
      }, { scope: { sourceIds: [sourceId] } });
      try {
        const beganAt = Date.now();
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: nativeName, cityId });
        await runCollectionJob(request.id);
        const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
        const nativeJob = children.find(job => job.sourceId === sourceId)!;
        assert.equal(nativeJob.status, 'queued'); assert.equal(nativeJob.payload.fast, true);
        assert.equal(children.find(job => job.sourceId === 'homeportal-search')!.status, 'queued', 'Krisha starts while Homeportal is still pending');
        const root = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [request.id])).rows[0]!.payload;
        const sourceJobIds = z.array(z.string()).parse(root.payload.sourceJobIds);
        assert.equal(sourceJobIds[0], nativeJob.id);
        await runCollectionJob(nativeJob.id);
        const detail = (await readResearchRequest(request.id))!;
        assert.equal(detail.materialCount, 1); assert.equal(detail.materials[0]!.association, 'confirmed');
        assert.ok(detail.firstResultAt); assert.ok(Date.parse(detail.firstResultAt!) - beganAt < 60_000);
        let projectId = detail.projectId!;
        const project = (await readState({ collectionSubject: { type: 'project', id: projectId } })).projects.find(project => project.id === projectId)!;
        assert.equal(project.identityStatus, 'confirmed'); assert.equal(project.address, complex.address);
        assert.deepEqual(project.point, [complex.map.lon, complex.map.lat]);
        assert.equal(project.stage, 'unknown', 'The aggregator status is not an official commissioning finding');
        assert.deepEqual(project.bases, [], 'A source document badge cannot install a current legal basis');
        assert.ok(project.geometries.some(geometry => geometry.sourceId === sourceId && geometry.accuracy === 'approximate'));
        const material = (await readState({ materialIds: [detail.materials[0]!.id] })).materials.find(material => material.id === detail.materials[0]!.id)!;
        const reported = z.object({ id: z.number(), address: z.string(), map: z.unknown(), documents: z.object({ title: z.string() }) }).parse(material.metadata.sourceReported);
        assert.equal(reported.id, complex.id); assert.equal(reported.address, complex.address);
        assert.deepEqual(reported.map, complex.map);
        assert.match(reported.documents.title, /Есть документы/);
        const version = material.versions.find(version => version.id === material.currentVersionId)!;
        assert.ok(version.storageKey);
        assert.equal(new TextDecoder().decode(await storage.get(version.storageKey!)), firstHtml, 'The actual native HTML is retained privately');
        assert.equal((await getPool().query('SELECT public_storage_key FROM source_versions WHERE id=$1', [version.sourceVersionId])).rows[0]!.public_storage_key, null);
        const origins = (await getPool().query<{ image_url: string; native_project_gallery: boolean; ai_use_permitted: boolean; public_display_permitted: boolean }>(
          'SELECT image_url,native_project_gallery,ai_use_permitted,public_display_permitted FROM image_origins WHERE project_id=$1 AND source_version_id=$2', [projectId, version.sourceVersionId])).rows;
        assert.ok(origins.length > 0);
        assert.ok(origins.every(origin => origin.image_url === photoUrl && origin.native_project_gallery && origin.ai_use_permitted && !origin.public_display_permitted), JSON.stringify(origins));
        assert.equal((await getPool().query("SELECT id FROM jobs WHERE source_id=$1 AND subject_id=$2 AND payload->'payload'->>'operation'='image'", [sourceId, projectId])).rowCount, 1, 'Duplicate gallery URLs use the existing image collection job');
        const repeated = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: nativeName, cityId });
        await runCollectionJob(repeated.id);
        const repeatJob = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [sourceId, repeated.id])).rows[0]!.payload;
        await runCollectionJob(repeatJob.id);
        const repeatedProjectId = (await readResearchRequest(repeated.id))!.projectId;
        assert.equal(repeatedProjectId, projectId, 'The observed native ID reuses the existing real object');
        assert.equal((await getPool().query('SELECT id FROM source_records WHERE source_id=$1 AND external_id=$2', [sourceId, String(complex.id)])).rowCount, 1);
        await st.test('ordinary native confirmation retires historical research aliases without importing their unproved primary company', async () => {
          // Storage-dependent imports intentionally occur after the disposable database/storage environment is selected.
          const { analysisRepository } = await import('../../../packages/db/src/analysis-repository.js');
          const { readCatalog } = await import('../../../packages/db/src/reads.js');
          const govUrl = 'https://example.org/native-reconciliation/government-article';
          const aliases = [0, 1].map(() => `project-research-${randomUUID()}`);
          const independentId = `project-research-${randomUUID()}`;
          const refused = ['address', 'native-id', 'external-identity', 'phase', 'catalogue', 'other-city'].map(kind => ({ kind, id: `project-research-${randomUUID()}` }));
          const staleCompany = structuredClone(createDemoData().companies[0]!);
          Object.assign(staleCompany, { id: `legacy-company-${randomUUID()}`, name: 'ТОО MUZTAUGROUP', projectIds: [aliases[0]!], projects: [], materialIds: [], dataset: 'production', synthetic: false });
          staleCompany.report = { status: 'missing', report: null, history: [], lastError: null };
          const staleEntity = staleCompany.legalEntities[0]!;
          Object.assign(staleEntity, { id: `${staleCompany.id}-legal`, bin: '241240017409', name: staleCompany.name, dataset: 'production' });
          staleCompany.legalEntities = [staleEntity];
          staleCompany.relations = [{ legalEntityId: staleEntity.id, role: 'Юридическое лицо', validFrom: null, validTo: null, basis: 'Старая неподтвержденная гипотеза', evidenceIds: [], confirmed: true }];
          await mutateState(state => {
            const gov = createSources().find(source => source.id === 'gov-publications')!;
            gov.enabled = false; gov.discoveryEnabled = false; gov.config.publicDisplay = true;
            state.sources.push(gov); state.companies.push(staleCompany);
            for (const item of [...aliases.map(id => ({ id, kind: 'alias' })), { id: independentId, kind: 'independent' }, ...refused]) {
              const duplicate: Project = { ...structuredClone(project), id: item.id, address: '', point: null, parts: [], geometries: [], materialIds: [], timeline: [],
                participants: [], companyId: null, companyName: 'Компания не установлена', sourceUrls: [cardUrl], report: { status: 'missing', report: null, history: [], lastError: null } };
              if (item.kind === 'independent') duplicate.sourceUrls = [govUrl];
              if (item.kind === 'address') duplicate.address = 'Совсем другая улица, 999';
              if (item.kind === 'external-identity') duplicate.cadastralNumbers = ['05-085-999-999'];
              if (item.kind === 'phase') duplicate.name += ' очередь 2';
              if (item.kind === 'catalogue') duplicate.sourceUrls = ['https://krisha.kz/complex/search/'];
              if (item.kind === 'other-city') { duplicate.cityId = 'oskemen'; duplicate.city = 'Оскемен'; }
              if (item.id === aliases[0]) {
                duplicate.companyId = staleCompany.id; duplicate.companyName = staleCompany.name;
                duplicate.participants = [{ id: randomUUID(), legalEntityId: staleEntity.id, legalEntityName: staleEntity.name, bin: staleEntity.bin,
                  role: 'developer', projectId: duplicate.id, partIds: [], validFrom: null, validTo: null, evidenceIds: [], basis: 'Старая гипотеза без доказательства роли', confirmed: true }];
              }
              state.projects.push(duplicate);
              const oldRoot = createJobInState(state, { kind: 'discovery', key: `historical-${item.id}`, subject: { type: 'project', id: item.id },
                payload: { operation: 'research-request', projectId: item.id } });
              oldRoot.status = 'completed';
              if (item.kind === 'native-id') state.records.push({ id: `historical-native-${item.id}`, sourceId: 'homeportal-search', externalId: '999905819',
                url: 'https://homeportal.kz/ru/projects/999905819', projectId: item.id, materialId: null, firstSeenAt: oldRoot.createdAt,
                lastSeenAt: oldRoot.createdAt, lastSuccessfulCheckAt: oldRoot.createdAt, metadata: {} });
            }
          }, { scope: {} });
          const text = `В Караганде по ЖК «${nativeName}» упомянуто ТОО «Премиум Строй НС», БИН 000940006645.`;
          const hash = createHash('sha256').update(text).digest('hex');
          const provenance = { sourceUrl: govUrl, locator: 'article:paragraph:1', quote: text };
          const govRecord: NormalizedSourceRecord = { sourceId: 'gov-publications', externalId: `historical-gov-${randomUUID()}`, url: govUrl, title: 'Сообщение о ЖК',
            kind: 'news', fetchedAt: new Date().toISOString(), rawHash: hash, significantHash: hash, normalizedHash: hash, parserVersion: 'historical-alias-regression-1',
            text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: provenance.locator }] }], extractionStatus: 'ready',
            dates: [], participants: [], geometries: [], provenance: [provenance], warnings: [],
            identity: { status: 'matched', subject: { type: 'project', id: projectId }, method: 'programmatic', evidence: [provenance], reasons: ['ЖК и город названы источником'] },
            metadata: { target: { projectId }, namedParticipants: [{ name: 'ТОО «Премиум Строй НС»', bin: '000940006645', role: 'mentioned', provenance }] } };
          const govSaved = await ingestSourceRecord({ normalized: govRecord, projectId });
          const ecoText = `Эко-отель «${nativeName}»: ТОО MUZTAUGROUP, БИН 241240017409. Это гостиница, а не жилой комплекс.`;
          const ecoHash = createHash('sha256').update(ecoText).digest('hex');
          const ecoUrl = 'https://example.org/native-reconciliation/eco-hotel';
          const ecoProvenance = { sourceUrl: ecoUrl, locator: 'hotel:paragraph:1', quote: ecoText };
          const ecoRecord: NormalizedSourceRecord = { ...govRecord, externalId: `historical-hotel-${randomUUID()}`, url: ecoUrl, title: `Эко-отель «${nativeName}»`,
            text: ecoText, rawHash: ecoHash, significantHash: ecoHash, normalizedHash: ecoHash, provenance: [ecoProvenance],
            pages: [{ number: 1, text: ecoText, fragments: [{ text: ecoText, start: 0, end: ecoText.length, locator: ecoProvenance.locator }] }],
            identity: { status: 'matched', subject: { type: 'project', id: aliases[0]! }, method: 'model', evidence: [ecoProvenance],
              reasons: ['Старое ошибочное положительное сопоставление одноимённой гостиницы'] }, metadata: { target: { projectId: aliases[0]! } } };
          const ecoSaved = await ingestSourceRecord({ normalized: ecoRecord, projectId: aliases[0]! });
          await mutateState(state => {
            state.materials.find(material => material.id === ecoSaved.materialId)!.links.push({ id: randomUUID(), subject: { type: 'company', id: staleCompany.id },
              partIds: [], legalEntityId: staleEntity.id, validFrom: null, validTo: null, confirmed: true, basis: 'Юридическое лицо упомянуто в старой статье об отеле, не роль в ЖК' });
          }, { scope: { materialIds: [ecoSaved.materialId] } });
          const ecoBefore = (await readState({ materialIds: [ecoSaved.materialId] })).materials.find(material => material.id === ecoSaved.materialId)!;
          assert.ok((await analysisRepository.readAnalysisContext({ type: 'material', id: ecoSaved.materialId })).projects.some(project => project.id === aliases[0]));
          await mutateState(state => {
            const article = state.materials.find(material => material.id === govSaved.materialId)!;
            const checks = z.record(z.string(), z.unknown()).parse(article.metadata.identityChecks);
            for (const id of [...aliases, independentId]) {
              article.links.push({ id: randomUUID(), subject: { type: 'project', id }, partIds: [], legalEntityId: null, validFrom: null, validTo: null,
                confirmed: true, basis: 'auto:source-identity:programmatic Историческая подтвержденная связь' });
              checks[`project:${id}`] = { ...govRecord.identity!, subject: { type: 'project', id } };
              state.projects.find(project => project.id === id)!.materialIds.push(article.id);
            }
            article.metadata.identityChecks = checks;
          }, { scope: { materialIds: [govSaved.materialId], projectIds: [...aliases, independentId] } });
          const contextBefore = await analysisRepository.readAnalysisContext({ type: 'material', id: govSaved.materialId });
          assert.ok(aliases.every(id => contextBefore.projects.some(project => project.id === id)));
          const untouchedBefore = (await readState({ projectIds: [independentId, ...refused.map(item => item.id)] })).projects;
          const historyBefore = (await readState({ materialIds: [govSaved.materialId] })).materials.find(material => material.id === govSaved.materialId)!.versions;
          origin.intercept({ path: new URL(cardUrl).pathname }).reply(200, firstHtml, { headers: { 'content-type': 'text/html' } });
          const recollection = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: nativeName, cityId });
          await runCollectionJob(recollection.id);
          const recollectJob = (await getPool().query<{ id: string }>("SELECT id FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [sourceId, recollection.id])).rows[0]!;
          await runCollectionJob(recollectJob.id);
          assert.equal((await readResearchRequest(recollection.id))!.projectId, projectId);
          const after = await readState({ projectIds: [projectId, ...aliases, independentId, ...refused.map(item => item.id)] });
          assert.ok(aliases.every(id => after.projects.find(project => project.id === id)!.redirectedTo === projectId));
          const active = await readCatalog({ cityId, q: nativeName, pageSize: 100 });
          assert.ok(aliases.every(id => !active.items.some(project => project.id === id)), 'Retired aliases are no longer separate active catalogue projects');
          assert.ok(active.items.some(project => project.id === independentId), 'A same-name project sharing only an article remains independent');
          const identityFields = (project: Project) => ({
            id: project.id, name: project.name, formerNames: project.formerNames, cityId: project.cityId, city: project.city,
            address: project.address, identityStatus: project.identityStatus, redirectedTo: project.redirectedTo,
            companyId: project.companyId, participants: project.participants, sourceUrls: project.sourceUrls, materialIds: project.materialIds,
          });
          assert.deepEqual(after.projects.filter(project => untouchedBefore.some(before => before.id === project.id)).map(identityFields),
            untouchedBefore.map(identityFields), 'Alias retirement must not mutate independent project identity or evidence; report refreshes are independent');
          const canonical = after.projects.find(project => project.id === projectId)!;
          assert.equal(canonical.companyId, null);
          assert.deepEqual(canonical.participants.filter(participant => participant.confirmed).map(participant => [participant.bin, participant.role]), [['000940006645', 'mentioned']]);
          assert.equal(after.projects.find(project => project.id === aliases[0])!.companyId, staleCompany.id, 'The original legacy assertion is retained, not imported or erased');
          assert.ok(after.companies.some(company => company.id === staleCompany.id));
          const contextAfter = await analysisRepository.readAnalysisContext({ type: 'material', id: govSaved.materialId });
          assert.deepEqual(contextAfter.projects.map(project => project.id).sort(), [projectId, independentId].sort());
          assert.equal(contextAfter.scope.companyBins.includes('241240017409'), false);
          assert.ok(contextAfter.scope.companyBins.includes('000940006645'));
          assert.deepEqual(after.materials.find(material => material.id === govSaved.materialId)!.versions, historyBefore);
          const ecoAfter = after.materials.find(material => material.id === ecoSaved.materialId)!;
          assert.equal(ecoAfter.links.some(link => link.confirmed && link.subject.type === 'project'), false, 'A legacy-only positive verdict is not promoted to the canonical project');
          assert.ok(ecoAfter.links.some(link => link.confirmed && link.subject.type === 'company' && link.subject.id === staleCompany.id), 'Original company evidence is retained without attributing its role to the ЖК');
          assert.deepEqual(ecoAfter.versions, ecoBefore.versions);
          const canonicalContext = await analysisRepository.readAnalysisContext({ type: 'project', id: projectId });
          assert.equal(canonicalContext.materials.some(material => material.id === ecoSaved.materialId), false);
          assert.equal(canonicalContext.scope.companyBins.includes('241240017409'), false);
          await ingestSourceRecord({ normalized: { ...ecoRecord, metadata: { target: { projectId } },
            identity: { status: 'unrelated', subject: null, method: 'programmatic', evidence: [ecoProvenance], reasons: ['Источник относится к отелю, не к ЖК'] } },
          projectId, target: { projectId, projectName: nativeName, city: complex.region } });
          const replayedEco = (await readState({ materialIds: [ecoSaved.materialId] })).materials.find(material => material.id === ecoSaved.materialId)!;
          assert.equal(replayedEco.links.some(link => link.confirmed && link.subject.type === 'project'), false, 'An ordinary unrelated replay cannot reactivate a retired alias verdict');
          assert.ok(replayedEco.links.some(link => link.confirmed && link.subject.type === 'company' && link.subject.id === staleCompany.id));
        });
        const officialAddress = 'Официальный установленный адрес, 42';
        const officialPoint: [number, number] = [73.2, 49.9];
        const canonicalId = `krisha-canonical-${randomUUID()}`;
        const pendingProjectId = projectId;
        await mutateState(state => {
          state.projects.push({ ...structuredClone(project), id: canonicalId, address: officialAddress, point: officialPoint, stage: 'design',
            materialIds: [], geometries: [], timeline: [], sourceUrls: [] });
          state.sources.find(source => source.id === 'homeportal-search')!.coverage.push({ regionId: cityId, supported: true, externalIds: { cityId: 301 }, note: 'Изолированная проверка канонического объекта Homeportal' });
        }, { scope: { sourceIds: ['homeportal-search'] } });
        const homeportalRecord: SourceRecord = { externalId: '905812', url: 'https://homeportal.kz/ru/projects/905812', title: nativeName, kind: 'project' };
        const homeportalCard = JSON.stringify({ success: true, data: { basicData: { name: nativeName, address: officialAddress, city: { id: 301, name: complex.region } }, locationData: { longitude: officialPoint[0], latitude: officialPoint[1] } } });
        const homeportalFetch: FetchResult = { access: { status: 'available', message: 'Captured canonical Homeportal object', checkedAt: new Date().toISOString() }, record: homeportalRecord,
          document: { body: new TextEncoder().encode(homeportalCard), url: 'https://api.homeportal.kz/api/v1/objects-detail/905812', requestedUrl: homeportalRecord.url,
            contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
        await ingestSourceRecord({ normalized: await native.normalize(homeportalFetch), document: homeportalFetch.document, regionId: cityId, projectId: canonicalId });
        st.mock.method(native, 'discover', async (): Promise<DiscoveryResult> => ({ access: homeportalFetch.access, records: [homeportalRecord], coverage: { complete: false, description: 'Captured canonical source object', limitations: [] } }));
        st.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ ...homeportalFetch, record }));
        await runCollectionJob(children.find(job => job.sourceId === 'homeportal-search')!.id);
        const redirected = (await readResearchRequest(request.id))!;
        assert.equal(redirected.projectId, canonicalId);
        assert.equal(redirected.materials.find(candidate => candidate.id === material.id)!.association, 'confirmed', 'Native proof survives the canonical official-address disagreement');
        const redirectedState = await readState({ projectIds: [pendingProjectId, canonicalId] });
        assert.equal(redirectedState.projects.find(project => project.id === pendingProjectId)!.redirectedTo, canonicalId);
        assert.equal(redirectedState.projects.find(project => project.id === pendingProjectId)!.geometries.filter(geometry => geometry.sourceId === sourceId).length, 0);
        const canonical = redirectedState.projects.find(project => project.id === canonicalId)!;
        assert.ok(canonical.geometries.some(geometry => geometry.sourceId === sourceId && geometry.sourceVersionId === version.sourceVersionId));
        assert.equal(canonical.address, officialAddress); assert.deepEqual(canonical.point, officialPoint);
        assert.equal((await getPool().query('SELECT project_id FROM geometries WHERE source_version_id=$1', [version.sourceVersionId])).rows[0]!.project_id, canonicalId);
        assert.equal((await getPool().query('SELECT project_id FROM source_records WHERE source_id=$1 AND external_id=$2', [sourceId, String(complex.id)])).rows[0]!.project_id, canonicalId);
        projectId = canonicalId;
        const revised = { ...complex, address: 'Караганда, рекламный адрес площадки, 99', map: { ...complex.map, lat: 49.812, lon: 73.121 } };
        cardHtml = firstHtml.replace(JSON.stringify({ complex }), JSON.stringify({ complex: revised }));
        await collectOnce({ sourceId, projectId, regionId: cityId, limit: 1 });
        const preserved = (await readState({ collectionSubject: { type: 'project', id: projectId } })).projects.find(project => project.id === projectId)!;
        assert.equal(preserved.address, officialAddress); assert.deepEqual(preserved.point, officialPoint); assert.equal(preserved.stage, 'design');
        assert.ok(preserved.geometries.some(geometry => geometry.sourceId === sourceId && JSON.stringify(geometry.geojson.coordinates) === JSON.stringify([revised.map.lon, revised.map.lat])));
        catalogueName = `${nativeName} Park`;
        cardHtml = firstHtml.replaceAll(nativeName,catalogueName);
        const renamedRequest = await createResearchRequest({ id: 'integration-admin',role: 'admin' },{ name: catalogueName,cityId });
        await runCollectionJob(renamedRequest.id);
        const renamedJob = (await getPool().query<{ id: string }>(
          "SELECT id FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2",[sourceId,renamedRequest.id])).rows[0]!;
        await runCollectionJob(renamedJob.id);
        const renamedDetail = (await readResearchRequest(renamedRequest.id))!;
        assert.equal(renamedDetail.projectId,canonicalId);
        assert.equal(renamedDetail.materials.find(candidate => candidate.id === material.id)?.title,catalogueName);
        assert.equal(renamedDetail.materials.find(candidate => candidate.id === material.id)?.association,'confirmed');
        const renamedState = await readState({ collectionSubject: { type: 'project',id: canonicalId } });
        assert.equal(renamedState.projects.find(project => project.id === canonicalId)!.name,nativeName);
        assert.equal(renamedState.projects.find(project => project.id === canonicalId)!.address,officialAddress);
        await mutateState(state => {
          state.sources.find(source => source.id === sourceId)!.coverage.push({ regionId: cityId, supported: false, externalIds: {}, note: 'Явный запрет изолированной проверки' });
        }, { scope: { sourceIds: [sourceId] } });
        const denied = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: 'Иной Неподготовленный Берег', cityId });
        await runCollectionJob(denied.id);
        const deniedJob = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [sourceId, denied.id])).rows[0]!.payload;
        await runCollectionJob(deniedJob.id);
        const blocked = (await readResearchRequest(denied.id))!;
        assert.equal(blocked.sources.find(source => source.id === sourceId)!.count, 0);
        const blockedJob = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [deniedJob.id])).rows[0]!.payload;
        assert.equal(z.object({ access: z.object({ status: z.string() }) }).parse(blockedJob.result).access.status, 'no_coverage');
      } finally {
        await mutateState(state => {
          state.sources.find(source => source.id === sourceId)!.enabled = false;
          const city = state.regions.find(region => region.id === cityId)!;
          city.discoveryEnabled = false; city.schedulesEnabled = false; city.publicEnabled = false;
        }, { scope: { sourceIds: [sourceId] } });
      }
    });

    await t.test('admin history resumes every bounded page after worker interruption without dropping stored results', async st => {
      await mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = false; }, { scope: { sourceIds: ['homeportal-search'] } });
      try {
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: 'Неподготовленный Архивный Берег' });
        await runCollectionJob(request.id);
        const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rows[0]!.payload;
        const page = getAdapter('developer-page')!;
        const cursors: (string | undefined)[] = [];
        let interruptDiscovery: AbortController | undefined;
        let interruptFetch: AbortController | undefined;
        st.mock.method(page, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
          cursors.push(input.cursor);
          const stopping = interruptDiscovery;
          if (stopping) {
            await Promise.resolve();
            stopping.abort(new Error('Collector stopping during discovery'));
            return { access: { status: 'error', message: 'Discovery transport swallowed the abort', checkedAt: new Date().toISOString() },
              records: [], coverage: { complete: false, description: 'Interrupted archive page', limitations: [] } };
          }
          const start = input.cursor === 'archive-page-3' ? 8 : input.cursor === 'archive-page-2' ? 4 : 0;
          return { access: { status: 'available', message: 'Captured archive page', checkedAt: new Date().toISOString() },
            records: Array.from({ length: start === 8 ? 2 : 4 }, (_, offset) => ({ externalId: `https://example.org/archive/${request.id}/${start + offset}`, url: `https://example.org/archive/${request.id}/${start + offset}`, kind: 'document' as const })),
            ...(start < 8 ? { nextCursor: start === 0 ? 'archive-page-2' : 'archive-page-3' } : {}), coverage: { complete: false, description: 'Captured archive history', limitations: [] } };
        });
        st.mock.method(page, 'fetch', async (record: SourceRecord): Promise<FetchResult> => {
          const stopping = interruptFetch;
          if (stopping) {
            await Promise.resolve();
            stopping.abort(new Error('Collector stopping during fetch'));
            return { access: { status: 'error', message: 'Fetch transport swallowed the abort', checkedAt: new Date().toISOString() }, record };
          }
          const index = Number(record.url.split('/').at(-1));
          return { access: { status: 'available', message: 'Captured archive article', checkedAt: new Date().toISOString() }, record,
            document: { body: new TextEncoder().encode(`<html><h1>Архивная публикация ${index}</h1><article>ЖК Неподготовленный Архивный Берег в Оскемене. Цена от ${500000 + index} тенге за м2.</article></html>`),
              url: record.url, requestedUrl: record.url, contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
        });
        await runCollectionJob(child.id);
        const first = await readResearchRequest(request.id);
        assert.equal(first?.materialCount, 4); assert.ok(first?.firstResultAt);
        assert.equal(first?.status, 'collecting'); assert.deepEqual(cursors, [undefined]);
        assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1', [child.id])).rows[0]!.status, 'queued');
        const checkpoint = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1',[child.id])).rows[0]!.payload;
        assert.equal(checkpoint.payload.critical, false, 'The saved continuation must yield interactive priority without losing its cursor or pending records');
        await dispatchPendingJobs();
        assert.equal((await getQueue('collector').getJob(child.id))?.priority, 100, 'The ordinary dispatcher demotes the resumed source pass');
        interruptDiscovery = new AbortController();
        await assert.rejects(runCollectionJob(child.id, interruptDiscovery.signal), error => error === interruptDiscovery?.signal.reason);
        interruptDiscovery = undefined;
        const interrupted = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1',[child.id])).rows[0]!.payload;
        assert.equal(interrupted.id,child.id); assert.equal(interrupted.status,'queued'); assert.equal(interrupted.cancelRequested,false);
        assert.deepEqual(interrupted.result,checkpoint.result);
        assert.equal((await readResearchRequest(request.id))?.materialCount,4);
        assert.deepEqual(cursors,[undefined,'archive-page-2']);
        interruptFetch = new AbortController();
        await assert.rejects(runCollectionJob(child.id, interruptFetch.signal), error => error === interruptFetch?.signal.reason);
        interruptFetch = undefined;
        const interruptedFetch = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1',[child.id])).rows[0]!.payload;
        assert.equal(interruptedFetch.id,child.id); assert.equal(interruptedFetch.status,'queued'); assert.equal(interruptedFetch.cancelRequested,false);
        const pending = z.object({ pendingRecords: z.array(z.object({ record: z.object({ externalId: z.string() }) })), seenRecordIds: z.array(z.string()) }).parse(interruptedFetch.result);
        assert.equal(pending.pendingRecords.length,4);
        assert.equal(pending.pendingRecords[0]?.record.externalId,`https://example.org/archive/${request.id}/4`);
        assert.equal(pending.seenRecordIds.includes(`https://example.org/archive/${request.id}/4`),false);
        assert.equal((await readResearchRequest(request.id))?.materialCount,4);
        await runCollectionJob(child.id); // Fresh durable reads, as after a worker restart.
        assert.equal((await readResearchRequest(request.id))?.materialCount, 8);
        await runCollectionJob(child.id);
        const last = await readResearchRequest(request.id);
        assert.deepEqual(cursors, [undefined, 'archive-page-2', 'archive-page-2', 'archive-page-3']);
        assert.equal(last?.materialCount, 10); assert.equal(last?.firstResultAt, first?.firstResultAt);
        assert.equal(last?.sources[0]?.status, 'completed'); assert.equal(last?.sources[0]?.count, 10);
        assert.equal((await getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rowCount, 1);
      } finally {
        await mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = true; }, { scope: { sourceIds: ['homeportal-search'] } });
      }
    });

    await t.test('failed discovery checkpoints its retry cursor and partial records without masquerading as a successful page loop', async st => {
      await mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = false; }, { scope: { sourceIds: ['homeportal-search'] } });
      try {
        for (const sample of [
          { status: 'error' as const, nextCursor: 'retry-page', pending: true, jobStatus: 'failed' },
          { status: 'needs_user_action' as const, nextCursor: undefined, pending: false, jobStatus: 'needs_user_action' },
          { status: 'no_coverage' as const, nextCursor: 'next-page', pending: false, jobStatus: 'queued', continuationQueued: true },
          { status: 'available' as const, nextCursor: 'retry-page', pending: false, jobStatus: 'failed' },
        ]) await st.test(sample.status, async caseTest => {
          const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: `Неподготовленный Берег ${sample.status}` });
          await runCollectionJob(request.id);
          const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rows[0]!.payload;
          await mutateState(state => {
            state.jobs.find(candidate => candidate.id === child.id)!.result = { cursor: 'retry-page' };
          }, { scope: { jobIds: [child.id] } });
          const page = getAdapter('developer-page')!;
          const sourceAccess = { status: sample.status, message: 'Captured source access outcome', checkedAt: new Date().toISOString() };
          const partialUrl = `https://example.org/retry/${request.id}`;
          let calls = 0; let resumed = false;
          caseTest.mock.method(page, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
            calls++;
            assert.equal(input.cursor, 'retry-page');
            if (resumed) return { access: { ...sourceAccess, status: 'available' }, records: [],
              coverage: { complete: false, description: 'Recovered final page', limitations: [] } };
            return { access: sourceAccess, records: sample.pending ? [{ externalId: partialUrl, url: partialUrl, kind: 'document' }] : [],
              ...(sample.nextCursor ? { nextCursor: sample.nextCursor } : {}), coverage: { complete: false, description: 'Captured retry access outcome', limitations: [] } };
          });
          caseTest.mock.method(page, 'fetch', async (record: SourceRecord): Promise<FetchResult> => {
            assert.ok(resumed, 'A failed discovery must checkpoint partial records without fetching them');
            return { access: { ...sourceAccess, status: 'available' }, record, document: {
              body: Buffer.from('<html><body><main><p>Сохранённый документ после восстановления доступа.</p></main></body></html>'),
              url: record.url, requestedUrl: record.url, contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
          });
          await runCollectionJob(child.id);
          const finished = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
          const progress = z.object({ cursor: z.string().optional(), targetIndex: z.number(), targetDone: z.boolean(),
            access: z.object({ status: z.string(), message: z.string(), checkedAt: z.string() }),
            pendingRecords: z.array(z.object({ record: z.object({ externalId: z.string() }) })), seenRecordIds: z.array(z.string()) }).parse(finished.result);
          assert.equal(calls, 1, 'Neither an access failure nor an actual page loop may spin or queue unlimited retries');
          assert.equal(finished.status, sample.jobStatus);
          if ('continuationQueued' in sample) {
            assert.deepEqual(progress.access, sourceAccess);
            assert.equal(finished.error, null);
            assert.equal(progress.cursor, sample.nextCursor);
            assert.equal(progress.targetIndex, 0);
            assert.equal(progress.targetDone, false);
            assert.deepEqual(progress.pendingRecords, []);
            assert.deepEqual(progress.seenRecordIds, []);
          } else if (sample.status === 'available') {
            assert.match(progress.access.message, /тот же курсор/);
          } else {
            assert.deepEqual(progress.access, sourceAccess);
            assert.equal(finished.error, sourceAccess.message);
            assert.equal(progress.cursor, 'retry-page');
            assert.equal(progress.targetIndex, 0);
            assert.equal(progress.targetDone, false);
            assert.deepEqual(progress.pendingRecords.map(item => item.record.externalId), sample.pending ? [partialUrl] : []);
            assert.deepEqual(progress.seenRecordIds, []);
            resumed = true;
            await retryJob({ id: 'integration-admin', role: 'admin' }, child.id, 'Доступ восстановлен');
            await runCollectionJob(child.id);
            const recovered = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
            assert.equal(recovered.status, 'completed', `Successful retry must retire only the failed discovery it actually repeated: ${recovered.error}`);
            assert.equal(recovered.error, null);
            if (sample.pending) {
              const retained = await getPool().query('SELECT id FROM source_records WHERE external_id=$1 AND source_id=$2', [partialUrl, 'developer-page']);
              assert.equal(retained.rowCount, 1, 'The checkpointed partial record is acquired once on retry');
            }
            await mutateState(state => {
              state.jobs.find(candidate => candidate.id === child.id)!.result = {
                ...progress, pendingRecords: [], access: { ...sourceAccess, status: 'error', message: 'Earlier unverified legacy target' } };
            }, { scope: { jobIds: [child.id] } });
            await retryJob({ id: 'integration-admin', role: 'admin' }, child.id, 'Проверка сохранившейся старой ошибки');
            await runCollectionJob(child.id);
            const legacy = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
            assert.equal(legacy.status, 'failed');
            assert.equal(legacy.error, 'Earlier unverified legacy target', 'A remaining target success cannot erase an earlier unverified failure');
          }
        });
      } finally {
        await mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = true; }, { scope: { sourceIds: ['homeportal-search'] } });
      }
    });


    await t.test('native uniqueness is decided across all resumed pages, never from the first saved candidate', async st => {
      for (const duplicate of [false, true]) await st.test(duplicate ? 'two exact source objects stay separate candidates' : 'one exact object is promoted only after the final page', async pageTest => {
        const requestedName = duplicate ? 'Новый Двойной Берег 882' : 'Новый Единственный Берег 881';
        const base = duplicate ? 882000 : 881000;
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: requestedName });
        await runCollectionJob(request.id);
        const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='homeportal-search' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rows[0]!.payload;
        const cursors: (string | undefined)[] = [];
        pageTest.mock.method(native, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
          cursors.push(input.cursor);
          return { access: { status: 'available', message: 'Captured paginated native search', checkedAt: new Date().toISOString() },
            records: input.cursor ? duplicate ? [{ externalId: String(base + 9), url: `https://homeportal.kz/ru/projects/${base + 9}`, title: requestedName, kind: 'project' }] : []
              : Array.from({ length: 8 }, (_, index) => ({ externalId: String(base + index + 1), url: `https://homeportal.kz/ru/projects/${base + index + 1}`, title: index === 0 ? requestedName : `Похожий объект ${base + index + 1}`, kind: 'project' as const })),
            ...(input.cursor ? {} : { nextCursor: 'native-last-page' }), coverage: { complete: false, description: 'Captured native pagination', limitations: [] } };
        });
        pageTest.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ access: { status: 'available', message: 'Captured native card', checkedAt: new Date().toISOString() }, record,
          document: { body: new TextEncoder().encode(JSON.stringify({ success: true, data: { basicData: { name: record.title, address: `ул. Источниковая, ${record.externalId}`, city: { id: 73, name: 'Оскемен' } } } })),
            url: `https://api.homeportal.kz/api/v1/objects-detail/${record.externalId}`, requestedUrl: record.url, contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }));
        await runCollectionJob(child.id);
        const first = await readResearchRequest(request.id);
        assert.equal(first?.materialCount, 8); assert.ok(first?.firstResultAt); assert.ok(first?.materials.every(material => material.association === 'candidate'));
        assert.equal((await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [first!.projectId])).rows[0]!.payload.identityStatus, 'needs_review');
        assert.deepEqual(cursors, [undefined]);
        await runCollectionJob(child.id);
        const last = await readResearchRequest(request.id);
        assert.deepEqual(cursors, [undefined, 'native-last-page']); assert.equal(last?.firstResultAt, first?.firstResultAt);
        const project = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [last!.projectId])).rows[0]!.payload;
        assert.equal(project.identityStatus, duplicate ? 'needs_review' : 'confirmed');
        assert.equal(last?.materials.filter(material => material.association === 'confirmed').length, duplicate ? 0 : 1);
        if (duplicate) { assert.equal(project.address, ''); assert.equal(last?.materialCount, 9); }
        else { assert.equal(project.address, `ул. Источниковая, ${base + 1}`); assert.equal(last?.materialCount, 8); }
      });
    });

    await t.test('public web research admits only source-side candidates and revalidates canonical identity', async st => {
      const source = createSources().find(source => source.id === 'public-web-search')!;
      source.enabled = true; source.discoveryEnabled = true; source.schedule.minDelayMs = 0;
      source.config = { ...source.config, automatedCollection: true, aiUse: true, nativeWebSearch: false };
      await mutateState(state => { state.sources.push(source); }, { scope: {} });
      try {
        for(const sample of [
          {id:'plausible index but unrelated fetched document',identity:'unrelated',title:'Шкода Йети — Википедия',text:'Шкода Йети се произведува во Оскемен, Казахстан. Ова е автомобил, а не страница за станбени комплекси или нивна изградба. Текстот ја опишува моделската линија и карактеристиките на возилото.'},
          {id:'genuinely ambiguous same-name document',identity:'ambiguous',title:'Riverside',text:'Riverside — жилой комплекс. Публикация описывает жилое строительство, благоустройство двора и парковку, но не называет город или адрес объекта.'},
          {id:'relevant fetched project document',identity:'matched',title:'Riverside',text:'Riverside в Оскемене — жилой комплекс. В публикации описаны благоустройство территории, входные группы, парковочные места для жителей и современные инженерные системы.'},
        ])await st.test(sample.id,async caseTest=>{
          const request=await createResearchRequest({id:'integration-admin',role:'admin'},{name:'Riverside',cityId:'oskemen'});
          await runCollectionJob(request.id);
          const submitted = (await readResearchRequest(request.id))!;
          assert.equal(submitted.projectUrl, `/projects/${submitted.projectId}`, 'Submitted candidates are immediately visible');
          assert.equal((await readState({ projectIds: [submitted.projectId!] })).projects.find(project => project.id === submitted.projectId)!.identityStatus, 'needs_review');
          const child=(await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'",[source.id,request.id])).rows[0]!.payload;
          const articleUrl=sample.identity==='unrelated'
            ? 'https://mk.wikipedia.org/wiki/%D0%A8%D0%BA%D0%BE%D0%B4%D0%B0_%D0%88%D0%B5%D1%82%D0%B8'
            : `https://example.org/research/${request.id}`;
          const html=`<html><title>${sample.title}</title><main>${sample.text}</main></html>`;
          const web=getAdapter(source.adapterId)!;
          const discover=web.discover.bind(web);const fetch=web.fetch.bind(web);
          const requests:string[]=[];
          const http={async request(url:string){
            requests.push(url);
            const host=new URL(url).hostname;
            const lite=host==='lite.duckduckgo.com';const index=host==='www.bing.com';
            assert.ok(lite||index||url===articleUrl,'The fixture cannot issue unplanned network requests');
            const body=lite?'<html><body><div class="no-results">No results found</div></body></html>'
              :index?`<rss version="2.0"><channel><title>Search</title><item><title>Riverside в Оскемене</title><link>${articleUrl}</link><description>Riverside в Оскемене. INDEX_ONLY_FORECAST</description></item></channel></rss>`:html;
            const fetchedAt=new Date().toISOString();
            return {access:{status:'available' as const,message:'Captured index or actual document',checkedAt:fetchedAt,httpStatus:200},
              document:{body:new TextEncoder().encode(body),url,requestedUrl:url,contentType:index?'text/xml':'text/html',fetchedAt,status:200,headers:{}}};
          }};
          caseTest.mock.method(web, 'discover', async (input: DiscoveryInput = {}, context: Parameters<typeof web.discover>[1]) => {
            assert.equal(input.target?.projectName, 'Riverside'); assert.equal(input.target?.city, 'Оскемен'); assert.deepEqual(input.target?.bins, []);
            return discover(input, { ...context, http, settings: { ...context?.settings, maxQueries: 1 } });
          });
          caseTest.mock.method(web,'fetch',async(record:SourceRecord)=>fetch(record,{http}));
          const callsBefore = semanticCalls;
          await runCollectionJob(child.id);
          const acquired = (await readResearchRequest(request.id))!;
          assert.equal(acquired.projectUrl, `/projects/${acquired.projectId}`);
          assert.ok(acquired.materials.some(material => material.association === 'candidate'), 'Fetched bytes are visible before independent reading confirms identity');
          assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='extract' AND payload->>'status'='queued' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rowCount, 1, 'Acquisition schedules independent reading');
          await completeMaterialReadings(request.id);
          const detail=await readResearchRequest(request.id);
          const sourceResult=detail!.sources.find(item=>item.id===source.id)!;
          assert.equal(semanticCalls > callsBefore, sample.identity === 'matched', 'Only source-identified project bytes reach the target-free semantic fixture');
          const sourceJob = (await readState({ jobIds: [child.id] })).jobs.find(job => job.id === child.id)!;
          assert.equal(sourceJob.status, 'queued', `The bounded first pass retains unsearched query intents; job.error=${sourceJob.error ?? '<none>'}`);
          assert.ok(z.object({ cursor: z.string().min(1) }).parse(sourceJob.result).cursor);
          assert.equal(detail!.projectUrl, `/projects/${detail!.projectId}`, 'Candidate visibility is independent of source confirmation');
          assert.equal((await readState({ projectIds: [detail!.projectId!] })).projects.find(project => project.id === detail!.projectId)!.identityStatus,
            sample.identity === 'matched' ? 'confirmed' : 'needs_review', 'Only a relevant fetched source can confirm the visible candidate');
          assert.equal(requests.filter(url=>url===articleUrl).length,1,'Identity is checked against an actually fetched document');
          const rows=await getPool().query<{project_id:string|null;material_id:string}>('SELECT project_id,material_id FROM source_records WHERE source_id=$1 AND normalized_url=$2',[source.id,articleUrl]);
          if(sample.identity==='unrelated'){
            assert.equal(rows.rowCount,1);assert.equal(rows.rows[0]!.project_id,null);
            assert.equal((await getPool().query('SELECT id FROM materials WHERE url=$1',[articleUrl])).rowCount,1, 'Unrelated originals are retained privately without a project association');
            assert.equal(detail?.materialCount,0);assert.deepEqual(detail?.materials,[]);
            assert.equal(sourceResult.status, 'queued'); assert.equal(sourceResult.count, 0);
          }else{
            assert.equal(rows.rowCount,1);assert.equal(rows.rows[0]!.project_id,sample.identity==='matched'?detail!.projectId:null);
            assert.equal(detail?.materialCount, 1); assert.ok(detail?.firstResultAt); assert.equal(sourceResult.status, 'queued'); assert.equal(sourceResult.count, 1);
            const material=detail!.materials[0]!;
            assert.equal(material.title,sample.title);assert.equal(material.association,sample.identity==='matched'?'confirmed':'candidate');
            const versions=await getPool().query<{storage_key:string}>('SELECT v.storage_key FROM source_versions v JOIN source_records r ON r.id=v.source_record_id WHERE r.material_id=$1',[material.id]);
            assert.equal(new TextDecoder().decode(await storage.get(versions.rows[0]!.storage_key)),html,'Capture provenance retains the actual page, not its plausible index text');
            const identity=await getPool().query<{status:string}>("SELECT payload->'metadata'->'identityChecks'->$1->>'status' AS status FROM materials WHERE id=$2",[`project:${detail!.projectId}`,material.id]);
            assert.equal(identity.rows[0]!.status,sample.identity);
            if(sample.identity==='ambiguous')await caseTest.test('historical request visibility uses only a valid current per-target unrelated decision',async()=>{
              const stored=(await readState({materialIds:[material.id]})).materials.find(item=>item.id===material.id)!;
              const originalMetadata=structuredClone(stored.metadata);
              const hash=stored.versions.find(version=>version.id===stored.currentVersionId)!.significantHash;
              const key=`project:${detail!.projectId}`;
              const unrelated={status:'unrelated',subject:null,method:'programmatic',evidence:[],reasons:['Captured legacy source decision']};
              // Isolated legacy metadata fixtures: never delete records or rewrite captured versions.
              try{
                for(const variant of [
                  {name:'current unrelated',hash,checks:{[key]:unrelated},count:0},
                  {name:'current ambiguous',hash,checks:{[key]:{...unrelated,status:'ambiguous'}},count:1},
                  {name:'stale unrelated',hash:'0'.repeat(64),checks:{[key]:unrelated},count:1},
                  {name:'unknown target decision',hash,checks:{source:unrelated},count:1},
                  {name:'malformed unrelated decision',hash,checks:{[key]:{status:'unrelated'}},count:1},
                ]){
                  await mutateState(state=>{
                    const current=state.materials.find(item=>item.id===material.id)!;
                    current.metadata={...current.metadata,identityContentHash:variant.hash,identityChecks:variant.checks};
                  },{scope:{materialIds:[material.id]}});
                  const projected=(await readResearchRequest(request.id))!;
                  assert.equal(projected.materialCount,variant.count,variant.name);
                  assert.equal(projected.materials.length,variant.count,variant.name);
                  assert.equal(projected.sources.find(item=>item.id===source.id)!.count,variant.count,variant.name);
                  assert.equal(projected.sources.find(item=>item.id===source.id)!.status,'queued',variant.name);
                  if(variant.count)assert.equal(projected.materials[0]!.association,'candidate',variant.name);
                  assert.equal((await getPool().query('SELECT id FROM materials WHERE id=$1',[material.id])).rowCount,1,'Projection does not delete historical evidence');
                }
              }finally{
                await mutateState(state=>{state.materials.find(item=>item.id===material.id)!.metadata=originalMetadata;},{scope:{materialIds:[material.id]}});
              }
            });
          }
        });
        await st.test('a submitted website remains a seed without replacing independent public and document searches', async caseTest => {
          const documents = createSources().find(item => item.id === 'project-documents')!;
          documents.enabled = true; documents.discoveryEnabled = true; documents.schedule.minDelayMs = 0;
          documents.config = { ...documents.config, automatedCollection: true, aiUse: false, maxQueries: 1, maxLandingPages: 2 };
          const original = (await readState({ sourceIds: [source.id] })).sources[0]!;
          await mutateState(state => {
            state.sources.push(documents);
            const web = state.sources.find(item => item.id === source.id)!;
            web.config = { ...web.config, aiUse: false, maxQueries: 1, maxLandingPages: 2 };
          }, { scope: { sourceIds: [source.id, documents.id] } });
          try {
            const name = 'Самостоятельный Берег 749';
            const website = `https://example.org/submitted/${randomUUID()}`;
            const independent = `https://example.org/independent/${randomUUID()}`;
            const calls: string[] = [];
            caseTest.mock.method(SafeHttpClient.prototype, 'request', async (url: string) => {
              calls.push(url);
              const host = new URL(url).hostname;
              const lite = host === 'lite.duckduckgo.com';
              const index = host === 'www.bing.com';
              assert.ok(lite || index || url === website || url === independent, url);
              const body = lite ? '<html><body><div class="no-results">No results found</div></body></html>'
                : index ? `<rss><channel><item><title>${name} в Оскемене</title><link>${independent}</link><description>${name} в Оскемене — жилой комплекс.</description></item></channel></rss>`
                : `<title>${name}</title><main>${name} в Оскемене. Жилой комплекс, цена от 650000 тенге за м2.</main>`;
              const now = new Date().toISOString();
              return { access: { status: 'available' as const, message: 'Captured independent search or source', checkedAt: now },
                document: { body: new TextEncoder().encode(body), url, requestedUrl: url, contentType: index ? 'application/rss+xml' : 'text/html', fetchedAt: now, status: 200, headers: {} } };
            });
            const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'oskemen', website });
            await runCollectionJob(request.id);
            const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=ANY($1::text[]) AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'", [[source.id, documents.id], request.id])).rows.map(row => row.payload);
            assert.equal(children.length, 2);
            for (const child of children) {
              const before = calls.length;
              await runCollectionJob(child.id);
              const fetched = calls.slice(before);
              assert.ok(fetched.some(url => new URL(url).hostname === 'www.bing.com'), `Independent discovery for source ${child.sourceId}`);
              assert.ok(fetched.includes(website), 'The user-supplied site remains a candidate, not a confirmed-domain grant');
              assert.ok(fetched.includes(independent), 'The independent index result must be fetched in addition to the supplied site');
              const captures = await getPool().query<{ normalized_url: string }>('SELECT normalized_url FROM source_records WHERE source_id=$1 AND normalized_url=ANY($2::text[])', [child.sourceId, [website, independent]]);
              assert.deepEqual(new Set(captures.rows.map(row => row.normalized_url)), new Set([website, independent]));
              const paused = (await readState({ jobIds: [child.id] })).jobs[0]!;
              assert.equal(paused.status, 'queued', `Unsearched project query families remain scheduled after the bounded pass; job.error=${paused.error ?? '<none>'}`);
              assert.ok(z.object({ cursor: z.string().min(1) }).parse(paused.result).cursor);
            }
          } finally {
            await mutateState(state => {
              state.sources.find(item => item.id === source.id)!.config = original.config;
              const documentSource = state.sources.find(item => item.id === documents.id)!;
              documentSource.enabled = false; documentSource.discoveryEnabled = false;
            }, { scope: { sourceIds: [source.id, documents.id] } });
          }
        });
        await st.test('a landing deferred by the pass budget is fetched during bounded continuation', async caseTest => {
          const original = (await readState({ sourceIds: [source.id, 'homeportal-search'] })).sources;
          const originalWeb = original.find(candidate => candidate.id === source.id)!;
          const originalNative = original.find(candidate => candidate.id === 'homeportal-search')!;
          await mutateState(state => {
            const webSource = state.sources.find(candidate => candidate.id === source.id)!;
            webSource.schedule.maxRequestsPerRun = 2;
            webSource.config = { ...webSource.config, maxQueries: 1 };
            state.sources.find(candidate => candidate.id === 'homeportal-search')!.discoveryEnabled = false;
          }, { scope: { sourceIds: [source.id, 'homeportal-search'] } });
          try {
            const name = 'Речной Бюджет 730';
            const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'oskemen' });
            await runCollectionJob(request.id);
            const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'", [source.id, request.id])).rows[0]!.payload;
            const landing = `https://example.org/pass-budget/${request.id}`;
            const calls: string[] = [];
            const { SafeHttpClient } = await import('../../../packages/connectors/src/index.js');
            caseTest.mock.method(SafeHttpClient.prototype, 'request', async (url: string) => {
              calls.push(url);
              const now = new Date().toISOString();
              if (new URL(url).hostname.includes('duckduckgo')) return { access: { status: 'forbidden' as const, message: 'Captured index denial', checkedAt: now, httpStatus: 403 } };
              const index = new URL(url).hostname === 'www.bing.com';
              assert.ok(index || url === landing);
              const text = index
                ? `<rss><channel><item><title>${name} в Оскемене</title><link>${landing}</link><description>${name} в Оскемене — жилой комплекс.</description></item></channel></rss>`
                : `<html><title>${name}</title><main><h1>${name}</h1><p>${name} в Оскемене. В публикации описаны благоустройство двора, входные группы, парковочные места для жителей и современные инженерные системы.</p></main></html>`;
              return { access: { status: 'available' as const, message: 'Captured source response', checkedAt: now },
                document: { body: new TextEncoder().encode(text), url, requestedUrl: url, contentType: index ? 'application/rss+xml' : 'text/html', fetchedAt: now, status: 200, headers: {} } };
            });
            await runCollectionJob(child.id);
            assert.equal(calls.includes(landing), false, 'The first pass used its budget on actual search requests, not the landing');
            const paused = (await readState({ jobIds: [child.id] })).jobs[0]!;
            assert.equal(paused.status, 'queued');
            assert.ok(z.object({ cursor: z.string().min(1) }).parse(paused.result).cursor, 'An empty discovery page still checkpoints its durable deferred landing cursor');
            assert.equal((await readResearchRequest(request.id))!.materialCount, 0);
            for (let pass = 0; pass < 8 && !calls.includes(landing); pass++) {
              const continuation = (await readState({ jobIds: [child.id] })).jobs[0]!;
              assert.equal(continuation.status, 'queued', 'A bounded continuation remains available while the landing is deferred');
              await runCollectionJob(child.id);
            }
            assert.equal(calls.filter(url => url === landing).length, 1, 'The deferred landing is fetched once across bounded continuation passes');
            await completeMaterialReadings(request.id);
            const resumed = (await readResearchRequest(request.id))!;
            const bingQueries = calls.filter(url => new URL(url).hostname === 'www.bing.com').map(url => new URL(url).searchParams.get('q'));
            assert.ok(bingQueries.every((query): query is string => !!query));
            assert.equal(new Set(bingQueries).size, bingQueries.length, 'Resume advances to the next query intent without repeating a completed one');
            assert.equal(resumed.materials.some(material => material.association === 'confirmed'), true);
          } finally {
            await mutateState(state => {
              const webSource = state.sources.find(candidate => candidate.id === source.id)!;
              webSource.schedule = originalWeb.schedule; webSource.config = originalWeb.config;
              state.sources.find(candidate => candidate.id === 'homeportal-search')!.discoveryEnabled = originalNative.discoveryEnabled;
            }, { scope: { sourceIds: [source.id, 'homeportal-search'] } });
          }
        });
        await st.test('a pass deadline does not consume an unfinished source record after saving earlier material', async caseTest => {
          const name = 'Самостоятельный Берег 749';
          const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'oskemen' });
          await runCollectionJob(request.id);
          const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'", [source.id, request.id])).rows[0]!.payload;
          const urls = [`https://example.org/deadline/${request.id}/first`, `https://example.org/deadline/${request.id}/second`];
          const now = new Date().toISOString();
          const adapter = getAdapter(source.adapterId)!;
          caseTest.mock.method(adapter, 'discover', async () => ({
            access: { status: 'available' as const, message: 'Captured source page', checkedAt: now },
            records: urls.map((url, index) => ({ externalId: `deadline-${index}`, url, kind: 'project' as const })),
          }));
          const { RESEARCH_LIMITS } = await import('./research-requests.js');
          const setTimeoutBefore = globalThis.setTimeout;
          let expirePass: (() => void) | undefined;
          caseTest.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
            if (args[1] === RESEARCH_LIMITS.sourceTimeoutMs) expirePass = () => Reflect.apply(args[0], undefined, args.slice(2));
            return Reflect.apply(setTimeoutBefore, globalThis, args);
          });
          const { SafeHttpClient } = await import('../../../packages/connectors/src/index.js');
          const calls: string[] = [];
          let expired = false;
          caseTest.mock.method(SafeHttpClient.prototype, 'request', async (url: string) => {
            calls.push(url);
            if (url === urls[1] && !expired) {
              assert.ok(expirePass);
              expired = true;
              expirePass();
              return { access: { status: 'error' as const, message: 'Captured request interrupted by pass deadline', checkedAt: now } };
            }
            assert.ok(urls.includes(url));
            const html = `<title>${name}</title><main>${name} в Оскемене. Жилой комплекс, цена от 650000 тенге за м2.</main>`;
            return { access: { status: 'available' as const, message: 'Captured source document', checkedAt: now },
              document: { body: new TextEncoder().encode(html), url, requestedUrl: url, contentType: 'text/html', fetchedAt: now, status: 200, headers: {} } };
          });
          await runCollectionJob(child.id);
          const paused = (await readState({ jobIds: [child.id] })).jobs[0]!;
          const checkpoint = paused.result as { pendingRecords: { record: SourceRecord }[]; seenRecordIds: string[] };
          assert.equal(paused.status, 'queued');
          assert.deepEqual(checkpoint.pendingRecords.map(item => item.record.url), [urls[1]]);
          assert.equal(checkpoint.seenRecordIds.includes('deadline-1'), false);
          assert.deepEqual((await readResearchRequest(request.id))!.materials.map(material => material.url), [urls[0]]);
          await runCollectionJob(child.id);
          assert.deepEqual(calls, [urls[0], urls[1], urls[1]]);
          assert.deepEqual(new Set((await readResearchRequest(request.id))!.materials.map(material => material.url)), new Set(urls));
          assert.equal((await readState({ jobIds: [child.id] })).jobs[0]!.status, 'completed');
        });
        await st.test('a repeatedly interrupted record exhausts only its own retries and preserves later records and discovery pages', async caseTest => {
          const name = 'Самостоятельный Берег 749';
          const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'oskemen' });
          await runCollectionJob(request.id);
          const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'", [source.id, request.id])).rows[0]!.payload;
          const urls = ['first', 'stuck', 'tail', 'next-page'].map(part => `https://example.org/interrupted/${request.id}/${part}`);
          const now = new Date().toISOString();
          const cursors: (string | undefined)[] = [];
          const adapter = getAdapter(source.adapterId)!;
          caseTest.mock.method(adapter, 'discover', async (input: DiscoveryInput = {}) => {
            cursors.push(input.cursor);
            return { access: { status: 'available' as const, message: 'Captured independent source records', checkedAt: now },
              records: (input.cursor ? [3] : [0, 1, 2]).map(index => ({ externalId: `interrupted-${index}`, url: urls[index]!, kind: 'project' as const })),
              ...(input.cursor ? {} : { nextCursor: 'independent-tail-page' }) };
          });
          const setTimeoutBefore = globalThis.setTimeout;
          let expirePass: (() => void) | undefined;
          caseTest.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
            if (args[1] === RESEARCH_LIMITS.sourceTimeoutMs) expirePass = () => Reflect.apply(args[0], undefined, args.slice(2));
            return Reflect.apply(setTimeoutBefore, globalThis, args);
          });
          const calls: string[] = [];
          let recovered = false;
          caseTest.mock.method(SafeHttpClient.prototype, 'request', async (url: string) => {
            calls.push(url);
            assert.ok(urls.includes(url));
            if (url === urls[1] && !recovered) {
              assert.ok(expirePass);
              expirePass();
              return { access: { status: 'error' as const, message: 'Captured persistent record deadline', checkedAt: now } };
            }
            const html = `<title>${name}</title><main>${name} в Оскемене. Жилой комплекс, цена от 650000 тенге за м2.</main>`;
            return { access: { status: 'available' as const, message: 'Captured independent document', checkedAt: now },
              document: { body: new TextEncoder().encode(html), url, requestedUrl: url, contentType: 'text/html', fetchedAt: now, status: 200, headers: {} } };
          });
          for (let attempts = 1; attempts <= 3; attempts++) {
            await runCollectionJob(child.id); // Every pass reloads the durable checkpoint.
            const paused = (await readState({ jobIds: [child.id] })).jobs[0]!;
            const checkpoint = z.object({
              pendingRecords: z.array(z.object({ record: z.object({ externalId: z.string() }), interruptedAttempts: z.number().optional() })),
              recordFailures: z.array(z.object({ key: z.string(), externalId: z.string(), url: z.string(), targetIndex: z.number(), attempts: z.number(), access: z.object({ status: z.string(), message: z.string() }) })).optional(),
            }).parse(paused.result);
            assert.equal(paused.status, 'queued', 'A slow record must not finish the source before its independent tail');
            if (attempts < 3) {
              assert.deepEqual(checkpoint.pendingRecords.map(item => item.record.externalId), ['interrupted-1', 'interrupted-2']);
              assert.equal(checkpoint.pendingRecords[0]!.interruptedAttempts, attempts);
              assert.equal(checkpoint.recordFailures, undefined);
            } else {
              assert.deepEqual(checkpoint.pendingRecords.map(item => item.record.externalId), ['interrupted-2']);
              assert.equal(checkpoint.recordFailures?.length, 1);
              assert.equal(checkpoint.recordFailures![0]!.externalId, 'interrupted-1');
              assert.equal(checkpoint.recordFailures![0]!.key, 'interrupted-1');
              assert.equal(checkpoint.recordFailures![0]!.url, urls[1]);
              assert.equal(checkpoint.recordFailures![0]!.attempts, 3);
              assert.equal(checkpoint.recordFailures![0]!.targetIndex, 0);
              assert.equal(checkpoint.recordFailures![0]!.access.status, 'error');
              assert.match(checkpoint.recordFailures![0]!.access.message, /Captured persistent record deadline/);
            }
          }
          await runCollectionJob(child.id);
          assert.deepEqual(cursors, [undefined, 'independent-tail-page']);
          assert.deepEqual(calls, [urls[0], urls[1], urls[1], urls[1], urls[2], urls[3]]);
          const detail = (await readResearchRequest(request.id))!;
          assert.deepEqual(new Set(detail.materials.map(material => material.url)), new Set([urls[0], urls[2], urls[3]]));
          const finished = (await readState({ jobIds: [child.id] })).jobs[0]!;
          assert.equal(finished.status, 'failed', 'Saved independent tail materials cannot hide the skipped source record');
          assert.equal(detail.sources.find(item => item.id === source.id)!.status, 'failed');
          assert.match(finished.error ?? '', /пропущена после 3 прерванных проходов/);
          recovered = true;
          await retryJob({ id: 'integration-admin', role: 'admin' }, child.id, 'Captured operator retry after source recovery');
          await runCollectionJob(child.id);
          assert.deepEqual(cursors, [undefined, 'independent-tail-page', undefined, 'independent-tail-page']);
          assert.deepEqual(calls, [urls[0], urls[1], urls[1], urls[1], urls[2], urls[3], urls[1]],
            'The explicit retry fetches the skipped record once without refetching any successfully saved record');
          const recoveredJob = (await readState({ jobIds: [child.id] })).jobs[0]!;
          assert.equal(recoveredJob.status, 'completed');
          assert.equal(recoveredJob.error, null);
          const recoveredCheckpoint = z.object({
            pendingRecords: z.array(z.unknown()), seenRecordIds: z.array(z.string()),
            recordFailures: z.array(z.unknown()).optional(), access: z.object({ status: z.string() }),
          }).parse(recoveredJob.result);
          assert.deepEqual(recoveredCheckpoint.pendingRecords, []);
          assert.equal(recoveredCheckpoint.recordFailures, undefined);
          assert.equal(recoveredCheckpoint.access.status, 'available');
          assert.deepEqual(new Set(recoveredCheckpoint.seenRecordIds), new Set([0, 1, 2, 3].map(index => `interrupted-${index}`)));
          const captures = await getPool().query<{ normalized_url: string; versions: number }>(
            'SELECT r.normalized_url,count(v.id)::integer AS versions FROM source_records r JOIN source_versions v ON v.source_record_id=r.id WHERE r.source_id=$1 AND r.normalized_url=ANY($2::text[]) GROUP BY r.normalized_url', [source.id, urls]);
          assert.deepEqual(new Set(captures.rows.map(row => row.normalized_url)), new Set(urls));
          assert.ok(captures.rows.every(row => row.versions === 1), 'Recovery preserves each earlier capture and saves the failed record exactly once');
          const recoveredDetail = (await readResearchRequest(request.id))!;
          assert.deepEqual(new Set(recoveredDetail.materials.map(material => material.url)), new Set(urls));
          assert.equal(recoveredDetail.sources.find(item => item.id === source.id)!.status, 'completed');
        });
        await st.test('company collection resumes when a non-native project page establishes the company after the first empty lookup', async caseTest => {
          const companySource = createSources().find(source => source.id === 'gov4c-legal')!;
          companySource.enabled = true; companySource.discoveryEnabled = true; companySource.schedule.minDelayMs = 0;
          companySource.config = { ...companySource.config, automatedCollection: true, aiUse: false };
          const nativeEnabled = (await readState({ sourceIds: ['homeportal-search'] })).sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled;
          await mutateState(state => {
            state.sources.push(companySource);
            state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = false;
          }, { scope: { sourceIds: ['homeportal-search', companySource.id] } });
          try {
            const projectName = 'Поздний Речной Берег 729';
            const companyName = 'ТОО «Поздний Застройщик 729»';
            const bin = '987654321098';
            const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: projectName, cityId: 'oskemen' });
            await runCollectionJob(request.id);
            const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
            const companyJob = children.find(job => job.sourceId === companySource.id)!;
            const webJob = children.find(job => job.sourceId === source.id)!;
            await runCollectionJob(companyJob.id);
            assert.equal((await readState({ jobIds: [companyJob.id] })).jobs[0]!.status, 'needs_configuration');

            const url = `https://example.org/late-company/${request.id}`;
            const html = `<html><title>${projectName}</title><main><h1>${projectName}</h1><p>${projectName} в Оскемене. Застройщик ${companyName}, БИН ${bin}.</p></main></html>`;
            const fetchedAt = new Date().toISOString();
            const document = { body: new TextEncoder().encode(html), url, requestedUrl: url, contentType: 'text/html', fetchedAt, status: 200, headers: {} };
            const web = getAdapter(source.adapterId)!;
            caseTest.mock.method(web, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => ({
              access: { status: 'available', message: 'Captured non-native project page', checkedAt: fetchedAt },
              records: [{ externalId: request.id, url, kind: 'project', document, data: { target: input.target } }],
              coverage: { complete: false, description: 'Captured project source', limitations: [] },
            }));
            await runCollectionJob(webJob.id);
            await completeMaterialReadings(request.id);
            const projectId = (await readResearchRequest(request.id))!.projectId!;
            const project = (await readState({ projectIds: [projectId] })).projects.find(project => project.id === projectId)!;
            assert.equal(project.participants.some(participant => participant.confirmed), true, 'The fetched page established a real project participant before the registry is resumed');
            assert.equal((await readState({ jobIds: [companyJob.id] })).jobs[0]!.status, 'queued', 'A registry that lacked BIN must resume after another source establishes the participant');

            const registry = getAdapter(companySource.adapterId)!;
            const discoverCompany = registry.discover.bind(registry);
            const lookups: string[] = [];
            caseTest.mock.method(registry, 'discover', async (input: DiscoveryInput = {}, context: Parameters<typeof discoverCompany>[1]) => discoverCompany(input, { ...context, http: { async request(url: string) {
              assert.equal(new URL(url).searchParams.get('bin'), bin);
              lookups.push(url);
              const at = new Date().toISOString();
              return { access: { status: 'available' as const, message: 'Captured official exact BIN response', checkedAt: at },
                document: { body: new TextEncoder().encode(JSON.stringify({ resultCode: '1', organization: companyName })), url, requestedUrl: url, contentType: 'application/json', fetchedAt: at, status: 200, headers: {} } };
            } } }));
            await runCollectionJob(companyJob.id);
            const detail = (await readResearchRequest(request.id))!;
            assert.equal(detail.materials.some(material => material.sourceName === companySource.name && material.association === 'confirmed'), true);
            assert.equal(lookups.length, 1);
            await reconcileResearchRequest(request.id);
            assert.equal((await readState({ jobIds: [companyJob.id] })).jobs[0]!.status, 'completed', 'A completed lookup is not rescheduled for the same participant');
          } finally {
            await mutateState(state => {
              const retained = state.sources.find(source => source.id === companySource.id)!;
              retained.enabled = false; retained.discoveryEnabled = false;
              state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = nativeEnabled;
            }, { scope: { sourceIds: [companySource.id, 'homeportal-search'] } });
          }
        });
        await st.test('late source-named companies resolve through bounded registry lookup without crossing concurrent project claims', async caseTest => {
          const dataSource = createSources().find(source => source.id === 'data-egov')!;
          const checkSource = createSources().find(source => source.id === 'gov4c-legal')!;
          for (const item of [dataSource, checkSource]) { item.enabled = true; item.discoveryEnabled = true; item.schedule.minDelayMs = 0; item.config = { ...item.config, automatedCollection: true, aiUse: false }; }
          const nativeEnabled = (await readState({ sourceIds: ['homeportal-search'] })).sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled;
          await mutateState(state => {
            state.sources.push(dataSource);
            Object.assign(state.sources.find(source => source.id === checkSource.id)!, checkSource);
            state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = false;
          }, { scope: { sourceIds: ['homeportal-search', checkSource.id] } });
          try {
            // Storage-dependent modules must load after this test's isolated STORAGE_DIR/DATABASE_URL boundary.
            const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
            const { getJob, getMaterial } = await import('../../../packages/db/src/service.js');
            const web = getAdapter(source.adapterId)!;
            const discoverWeb = web.discover.bind(web);
            const registry = getAdapter(dataSource.adapterId)!;
            const discoverRegistry = registry.discover.bind(registry);
            const names = ['ТОО «Cronus Stroy 731»', 'ТОО «Соседний застройщик 732»'];
            const bins = ['220740007731', '220740007732'];
            const projectNames = ['Viva Park 731', 'Соседний Берег 732'];
            const articleUrl = 'https://www.gov.kz/memleket/entities/test/press/news/details/named-company-731';
            const html = `<html><title>Долевое строительство в Оскемене</title><main><h1>Долевое строительство в Оскемене</h1><p>${names[0]} по ЖК «${projectNames[0]}»;</p><p>${names[1]} по ЖК «${projectNames[1]}»;</p></main><footer>Оператор персональных данных ТОО «Приватный оператор 731». PRIVATE_OPERATOR_PROSE</footer></html>`;
            let currentHtml = html;
            caseTest.mock.method(web, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
              const at = new Date().toISOString();
              const document = { body: new TextEncoder().encode(currentHtml), url: articleUrl, requestedUrl: articleUrl, contentType: 'text/html', fetchedAt: at, status: 200, headers: {} };
              return { access: { status: 'available', message: 'Captured target-scoped official company assertions', checkedAt: at },
                records: [{ externalId: articleUrl, url: articleUrl, kind: 'news', document, data: { target: input.target } }],
                coverage: { complete: false, description: 'Captured official article', limitations: [] } };
            });
            const lookups: string[] = [];
            let rowsFor = (name: string): unknown[] => {
              const index = names.findIndex(candidate => legalNameKey(candidate) === legalNameKey(name));
              assert.ok(index >= 0, 'Only actual target-local legal names can reach the registry');
              return [...(index === 0 ? [{ bin: '220740007799', id: '799', nameru: 'ТОО «Неподходящий результат 799»', statusru: 'Зарегистрирован' }] : []),
                { bin: bins[index], id: String(731 + index), nameru: names[index], statusru: 'Зарегистрирован' }];
            };
            let beforeResponse: (() => Promise<void>) | undefined;
            let gated = false;
            caseTest.mock.method(registry, 'discover', async (input: DiscoveryInput = {}, context: Parameters<typeof discoverRegistry>[1]) => {
              assert.equal(input.target, undefined); assert.equal(input.externalIds, undefined); assert.equal(input.limit, 5);
              assert.ok(input.query); lookups.push(input.query!);
              if (beforeResponse) await beforeResponse();
              return discoverRegistry(input, { ...context, credentials: gated ? {} : { apiKey: 'fixture-private-key' }, http: { async request(url: string) {
                const parsed = new URL(url); const query = JSON.parse(parsed.searchParams.get('source')!);
                assert.equal(query.size, 5); assert.equal(query.query.match, undefined, 'No BIN/project target may override the legal-name lookup');
                const at = new Date().toISOString();
                return { access: { status: 'available' as const, message: 'Captured full bounded registry response', checkedAt: at },
                  document: { body: new TextEncoder().encode(JSON.stringify(rowsFor(input.query!))), url, requestedUrl: url, contentType: 'application/json', fetchedAt: at, status: 200, headers: {} } };
              } } });
            });
            const requests = await Promise.all(projectNames.map(name => createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'oskemen' })));
            const jobs: DurableJob[][] = [];
            for (const request of requests) {
              await runCollectionJob(request.id);
              jobs.push((await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload));
            }
            const dataJobs = jobs.map(items => items.find(job => job.sourceId === dataSource.id)!);
            const checkJobs = jobs.map(items => items.find(job => job.sourceId === checkSource.id)!);
            const webJobs = jobs.map(items => items.find(job => job.sourceId === source.id)!);
            for (const job of [...dataJobs, ...checkJobs]) await runCollectionJob(job.id);
            assert.deepEqual(lookups, [], 'An initial no-company research must not query the residential project name as a legal name');
            const noNameResult = (await readState({ jobIds: [dataJobs[0]!.id] })).jobs.find(job => job.id === dataJobs[0]!.id)!.result;
            const progressSchema = z.object({ targets: z.array(z.unknown()).optional(), nameOutcomes: z.array(z.object({ status: z.string() })).optional() });
            const noNameProgress = progressSchema.parse(noNameResult);
            await Promise.all(webJobs.map(job => runCollectionJob(job.id)));
            await caseTest.test('both pre-save identity snapshots preserve shared article links and separate evidence', async raceTest => {
              // This DB module must load after the isolated DATABASE_URL/STORAGE_DIR boundary above.
              const { sourceIdentityChecksSchema } = await import('../../../packages/db/src/source-links.js');
              const projectIds = await Promise.all(requests.map(async request => (await readResearchRequest(request.id))!.projectId!));
              const before = await readState({ projectIds });
              assert.deepEqual(projectIds.map(id => before.projects.find(project => project.id === id)!.identityStatus), ['needs_review', 'needs_review']);
              const reached = requests.map(() => Promise.withResolvers<void>());
              const release = requests.map(() => Promise.withResolvers<void>());
              const snapshots = new Map<number, z.infer<typeof sourceIdentityChecksSchema>>();
              const put = storage.put.bind(storage);
              const retryInputSchema = z.object({ url: z.literal(articleUrl), identityChecks: sourceIdentityChecksSchema });
              const storageMock = raceTest.mock.method(storage, 'put', async (...args: Parameters<typeof storage.put>) => {
                const stored = await put(...args);
                let json: unknown;
                try { json = JSON.parse(new TextDecoder().decode(args[0])); }
                catch { return stored; }
                const parsed = retryInputSchema.safeParse(json);
                if (!parsed.success) return stored;
                const index = projectIds.findIndex(id => parsed.data.identityChecks[`project:${id}`]?.status === 'matched');
                if (index < 0 || snapshots.has(index)) return stored;
                // context archives normalized retry input after candidate resolution, immediately before persist.
                // Both readers must reach this real boundary before either transaction is allowed to save.
                snapshots.set(index, parsed.data.identityChecks);
                reached[index]!.resolve();
                await release[index]!.promise;
                return stored;
              });
              const readings = requests.map(request => completeMaterialReadings(request.id));
              try {
                await Promise.race([
                  Promise.all(reached.map(checkpoint => checkpoint.promise)),
                  ...readings.map(reading => reading.then(() => { throw new Error('Both readings must resolve identities before either save'); })),
                ]);
                for (let index = 0; index < projectIds.length; index++) {
                  assert.deepEqual(Object.keys(snapshots.get(index)!), [`project:${projectIds[index]}`], 'Each pre-save resolver sees only its own unconfirmed research candidate');
                }
                release[0]!.resolve();
                await readings[0];
                const first = (await readResearchRequest(requests[0]!.id))!;
                assert.equal(first.materials.find(material => material.url === articleUrl)?.association, 'confirmed');
                release[1]!.resolve();
                await readings[1];
              } finally {
                for (const gate of release) gate.resolve();
                await Promise.allSettled(readings);
                storageMock.mock.restore();
              }
              const materialId = (await getPool().query<{ material_id: string }>('SELECT material_id FROM source_records WHERE source_id=$1 AND external_id=$2', [source.id, articleUrl])).rows[0]!.material_id;
              const material = (await readState({ materialIds: [materialId] })).materials.find(material => material.id === materialId)!;
              assert.deepEqual(material.links.filter(link => link.confirmed && link.subject.type === 'project').map(link => link.subject.id).sort(), projectIds.slice().sort(), 'The second stale snapshot must not erase the first supported binding');
              const checks = sourceIdentityChecksSchema.parse(material.metadata.identityChecks);
              for (let index = 0; index < requests.length; index++) {
                const detail = (await readResearchRequest(requests[index]!.id))!;
                assert.equal(detail.materials.find(item => item.id === materialId)?.association, 'confirmed', 'Both consumers retain the shared material after the second save');
                const check = checks[`project:${projectIds[index]}`]!;
                assert.equal(check.status, 'matched');
                assert.deepEqual(check.subject, { type: 'project', id: projectIds[index] });
                assert.ok(check.evidence.length > 0);
                assert.ok(check.evidence.every(proof => proof.sourceUrl === articleUrl));
                const quotes = check.evidence.map(proof => proof.quote ?? '').join('\n');
                assert.ok(quotes.includes(projectNames[index]!));
                assert.ok(quotes.includes(names[index]!));
                assert.equal(quotes.includes(projectNames[1 - index]!), false, 'Neighboring project evidence cannot support this identity');
                assert.equal(quotes.includes(names[1 - index]!), false, 'Neighboring company claims cannot cross the identity boundary');
                assert.equal(quotes.includes('PRIVATE_OPERATOR_PROSE'), false);
              }
            });
            for (let index = 0; index < requests.length; index++) {
              const state = await readState({ jobIds: [webJobs[index]!.id, dataJobs[index]!.id] });
              const observed = namedCompanyClaims(state.jobs.find(job => job.id === webJobs[index]!.id)!);
              assert.deepEqual(observed.map(claim => [claim.name, claim.bin, claim.role]), [[names[index], null, 'mentioned']]);
              const resumed = state.jobs.find(job => job.id === dataJobs[index]!.id)!;
              assert.equal(resumed.status, 'queued');
              const resumedProgress = progressSchema.parse(resumed.result);
              assert.deepEqual(resumedProgress.targets, noNameProgress.targets, 'Late names wake the same child without resetting discovery targets');
            }
            const original = (await getPool().query<{ payload: unknown }>("SELECT v.payload FROM source_versions v JOIN source_records r ON r.id=v.source_record_id WHERE r.source_id=$1 AND r.external_id=$2 ORDER BY v.id", [source.id, articleUrl])).rows.map(row => row.payload);
            const materialId = (await getPool().query<{ material_id: string }>('SELECT material_id FROM source_records WHERE source_id=$1 AND external_id=$2', [source.id, articleUrl])).rows[0]!.material_id;
            const originalMaterialVersions = (await readState({ materialIds: [materialId] })).materials.find(material => material.id === materialId)!.versions;
            await Promise.all(dataJobs.map(job => runCollectionJob(job.id)));
            for (let index = 0; index < requests.length; index++) {
              const detail = (await readResearchRequest(requests[index]!.id))!;
              const state = await readState({ projectIds: [detail.projectId!], jobIds: [dataJobs[index]!.id, checkJobs[index]!.id] });
              const project = state.projects.find(project => project.id === detail.projectId)!;
              assert.deepEqual(project.participants.map(participant => [participant.bin, participant.role, participant.confirmed]), [[bins[index], 'mentioned', true]]);
              assert.equal(project.companyId, null); assert.equal(project.companyName, 'Компания не установлена');
              assert.deepEqual(projectTarget(project, state.companies).developerNames, []);
              assert.deepEqual(projectTarget(project, state.companies).bins, [bins[index]]);
              assert.match(project.participants[0]!.basis, /role-source:sv-/); assert.match(project.participants[0]!.basis, /registry:sv-/);
              assert.equal(state.jobs.find(job => job.id === checkJobs[index]!.id)!.status, 'queued', 'The ordinary late-BIN path must now schedule company checks');
              const dataProgress = progressSchema.parse(state.jobs.find(job => job.id === dataJobs[index]!.id)!.result);
              assert.deepEqual(dataProgress.nameOutcomes?.map(outcome => outcome.status), ['resolved']);
              const company = state.companies.find(company => company.legalEntities.some(entity => entity.bin === bins[index]))!;
              assert.deepEqual(company.projectIds, [project.id], 'A common source document must not cross-link neighboring project companies');
            }
            assert.deepEqual(lookups.slice().sort(), names.slice().sort());
            const check = getAdapter(checkSource.adapterId)!; const discoverCheck = check.discover.bind(check);
            const checkedBins: string[] = [];
            caseTest.mock.method(check, 'discover', async (input: DiscoveryInput = {}, context: Parameters<typeof discoverCheck>[1]) => discoverCheck(input, { ...context, http: { async request(url: string) {
              const bin = new URL(url).searchParams.get('bin')!; assert.ok(bins.includes(bin)); checkedBins.push(bin);
              const at = new Date().toISOString();
              return { access: { status: 'available' as const, message: 'Captured ordinary exact-BIN company check', checkedAt: at },
                document: { body: new TextEncoder().encode(JSON.stringify({ resultCode: '1', organization: names[bins.indexOf(bin)] })), url, requestedUrl: url, contentType: 'application/json', fetchedAt: at, status: 200, headers: {} } };
            } } }));
            for (const job of checkJobs) await runCollectionJob(job.id);
            assert.deepEqual(checkedBins.slice().sort(), bins.slice().sort());
            const registryRecords = await getPool().query<{ project_id: string | null; material_id: string }>('SELECT project_id,material_id FROM source_records WHERE source_id=$1', [dataSource.id]);
            assert.ok(registryRecords.rows.length >= 3, 'Every bounded candidate is inspected/preserved, not just a convenient first row');
            for (const record of registryRecords.rows) {
              assert.equal(record.project_id, null);
              const material = (await readState({ materialIds: [record.material_id] })).materials.find(material => material.id === record.material_id)!;
              assert.equal(material.links.some(link => link.subject.type === 'project'), false, 'A registry entry does not prove a project/developer role');
            }
            assert.deepEqual((await getPool().query<{ payload: unknown }>("SELECT v.payload FROM source_versions v JOIN source_records r ON r.id=v.source_record_id WHERE r.source_id=$1 AND r.external_id=$2 ORDER BY v.id", [source.id, articleUrl])).rows.map(row => row.payload), original);
            assert.deepEqual((await readState({ materialIds: [materialId] })).materials.find(material => material.id === materialId)!.versions, originalMaterialVersions);
            assert.equal(JSON.stringify((await getJob(webJobs[0]!.id))!.result).includes('namedCompanyClaims'), false);
            assert.equal(JSON.stringify((await getMaterial(materialId))!.metadata).includes('namedParticipants'), false);
            for (const request of requests) await reconcileResearchRequest(request.id);
            assert.equal(lookups.length, 2, 'Processed legal names never repeat during reconciliation');

            await caseTest.test('fresh article evidence withdraws the first project without dropping the supported neighbor', async () => {
              // Context imports storage, which must capture this fixture's isolated STORAGE_DIR.
              const { createConnectorContext, processCollectedMaterial } = await import('./context.js');
              const { sourceIdentityChecksSchema } = await import('../../../packages/db/src/source-links.js');
              const details = await Promise.all(requests.map(request => readResearchRequest(request.id)));
              const projectIds = details.map(detail => detail!.projectId!);
              const project = (await readState({ projectIds })).projects.find(item => item.id === projectIds[1])!;
              const target = projectTarget(project);
              const at = new Date().toISOString();
              const withdrawnHtml = `<html><title>Долевое строительство в Оскемене</title><main><h1>Долевое строительство в Оскемене</h1><p>${names[1]} по ЖК «${projectNames[1]}»;</p><p>Предыдущее сообщение о другом комплексе отозвано.</p></main></html>`;
              const document = { body: new TextEncoder().encode(withdrawnHtml), url: articleUrl, requestedUrl: articleUrl, contentType: 'text/html', fetchedAt: at, status: 200, headers: {} };
              const record = { externalId: articleUrl, url: articleUrl, kind: 'news' as const, document, data: { target } };
              const context = {
                ...createConnectorContext(source),
                http: { async request() { throw new Error('A retained article must not require another network fetch'); } },
              };
              const normalized = await web.normalize(await web.fetch(record, context), context);
              await processCollectedMaterial({
                source, normalized, document, target, context,
                persist: normalized => ingestSourceRecord({ normalized, document, target, projectId: project.id, regionId: 'oskemen' }),
              });
              const current = (await readState({ materialIds: [materialId] })).materials.find(item => item.id === materialId)!;
              assert.deepEqual(current.links.filter(link => link.confirmed && link.subject.type === 'project').map(link => link.subject.id), [projectIds[1]], 'Fresh resolution must not blindly union previously confirmed identities');
              const checks = sourceIdentityChecksSchema.parse(current.metadata.identityChecks);
              assert.notEqual(checks[`project:${projectIds[0]}`]?.status, 'matched');
              assert.equal(checks[`project:${projectIds[1]}`]?.status, 'matched');
              assert.equal((await readResearchRequest(requests[0]!.id))!.materials.some(item => item.id === materialId && item.association === 'confirmed'), false);
              assert.equal((await readResearchRequest(requests[1]!.id))!.materials.find(item => item.id === materialId)?.association, 'confirmed');
            });

            await caseTest.test('developer role, corporate self-name and registry BIN use three separately preserved sources', async selfTest => {
              const name = 'ТОО «Собственное имя 739»'; const projectName = 'Корпоративный Парк 739'; const bin = '220740007739';
              const projectUrl = 'https://project.example/corporate-park-739'; const corporateUrl = 'https://builder.example/about';
              const parentHtml = `<html><title>${projectName}</title><main><h1>ЖК ${projectName}</h1><p>ЖК ${projectName} в Оскемене. На странице проекта описаны жилые корпуса, благоустройство двора и современные инженерные системы.</p></main><footer><a href="${corporateUrl}">О застройщике</a></footer></html>`;
              const corporateHtml = `<html><title>О компании</title><main><h1>О компании</h1><p>PRIVATE_CORPORATE_PROSE</p></main><footer><p>Юридическое наименование: ${name}</p></footer></html>`;
              rowsFor = query => { assert.equal(query, name); return [{ bin, nameru: name, id: '739', statusru: 'Зарегистрирован' }]; };
              selfTest.mock.method(web, 'discover', async (input: DiscoveryInput = {}, context: Parameters<typeof discoverWeb>[1]) => discoverWeb(input, {
                ...context, settings: { ...context?.settings, maxQueries: 1 }, http: { async request(url: string) {
                  const host = new URL(url).hostname; const index = host === 'www.bing.com'; const lite = host === 'lite.duckduckgo.com';
                  assert.ok(index || lite || url === projectUrl || url === corporateUrl, 'Only the bounded search, project and its developer link may be fetched');
                  const body = lite ? '<html><div class="no-results">No results found</div></html>'
                    : index ? `<rss><channel><item><title>${projectName} в Оскемене</title><link>${projectUrl}</link><description>${projectName} в Оскемене</description></item></channel></rss>`
                      : url === projectUrl ? parentHtml : corporateHtml;
                  const at = new Date().toISOString();
                  return { access: { status: 'available' as const, message: 'Captured project and corporate self-identification documents', checkedAt: at },
                    document: { body: new TextEncoder().encode(body), url, requestedUrl: url, contentType: index ? 'text/xml' : 'text/html', fetchedAt: at, status: 200, headers: {} } };
                } },
              }));
              const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: projectName });
              await runCollectionJob(request.id);
              const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
              const dataJob = children.find(job => job.sourceId === dataSource.id)!; const webJob = children.find(job => job.sourceId === source.id)!;
              await runCollectionJob(dataJob.id); await runCollectionJob(webJob.id);
              await completeMaterialReadings(request.id);
              const collected = (await readResearchRequest(request.id))!;
              const before = await readState({ jobIds: [webJob.id], materialIds: collected.materials.map(material => material.id) });
              const observation = namedCompanyClaims(before.jobs.find(job => job.id === webJob.id)!)[0]!;
              assert.ok(observation, 'A DOM-revalidated developer anchor outside the filtered parent body still owns its named claim');
              const waitingCursor = `existing-public-web-cursor-${request.id}`;
              const pendingRecords = [{ record: { externalId: 'https://pending.example/current', url: 'https://pending.example/current',
                kind: 'news' as const, data: { target: projectTarget(before.projects.find(project => project.id === collected.projectId)!) } } }];
              await mutateState(state => {
                const parent = state.jobs.find(job => job.id === webJob.id)!;
                const previousResult = parent.result;
                parent.result = { ...(previousResult && typeof previousResult === 'object' ? previousResult : {}),
                  targetIndex: 0, cursor: waitingCursor, targetDone: false, pendingRecords };
                parent.status = 'waiting'; parent.stage = 'source-pagination'; parent.finishedAt = null;
              }, { scope: { jobIds: [webJob.id] } });
              await reconcileResearchRequest(request.id);
              await reconcileResearchRequest(request.id);
              const continuationState = await readState({ jobIds: [request.id, webJob.id] });
              const continuedParent = continuationState.jobs.find(job => job.id === webJob.id)!;
              const continuedResult = z.object({ targetIndex: z.number(), cursor: z.string().optional(),
                pendingRecords: z.array(z.unknown()) }).parse(continuedParent.result);
              assert.equal(continuedResult.targetIndex, 0);
              assert.equal(continuedResult.cursor, waitingCursor, 'Dynamic enrichment preserves the exact active public-web cursor');
              assert.deepEqual(continuedResult.pendingRecords, pendingRecords, 'Dynamic enrichment preserves already captured pending records');
              assert.ok(continuedParent.status === 'waiting' || continuedParent.status === 'queued');
              const priorityJobs = (await getPool().query<{ payload: DurableJob }>(
                "SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source' AND id<>$2",
                [request.id, webJob.id])).rows.map(row => row.payload);
              assert.equal(priorityJobs.filter(job => job.idempotencyKey.startsWith(`research-developer-${request.id}-${source.id}-`)).length, 1,
                'The newly confirmed developer starts once in an independent bounded query pass');
              assert.equal((await readResearchRequest(request.id))!.finishedAt, null,
                'The root request stays active while the newly created developer pass is queued');
              const priorityJob = priorityJobs.find(job => job.idempotencyKey.startsWith(`research-developer-${request.id}-${source.id}-`))!;
              const priorityTargets = z.object({ targets: z.array(z.unknown()).optional() }).parse(priorityJob.result).targets ?? [];
              const sourceBackedDeveloperTarget = priorityTargets.find(value => {
                if (!value || typeof value !== 'object' || !('projectId' in value) || value.projectId !== collected.projectId
                  || !('developerNames' in value) || !Array.isArray(value.developerNames)) return false;
                const developerNames: unknown[] = value.developerNames;
                return developerNames.some(name => typeof name === 'string' && legalNameKey(name) === legalNameKey(observation.name));
              });
              assert.ok(sourceBackedDeveloperTarget, "The current source-backed null-BIN developer claim queues an independent project search");
              assert.ok(typeof sourceBackedDeveloperTarget === 'object' && sourceBackedDeveloperTarget !== null && 'bins' in sourceBackedDeveloperTarget);
              assert.deepEqual(sourceBackedDeveloperTarget.bins, [], "Second-stage developer-name discovery does not wait for registry BIN resolution");
              const corporateBefore = before.materials.find(material => material.url === corporateUrl)!;
              const parentBefore = before.materials.find(material => material.url === projectUrl)!;
              assert.ok(parentBefore);
              assert.equal(parentBefore.versions.some(version => version.text.includes('О застройщике') || version.fragments.some(fragment => fragment.text.includes('О застройщике'))), false,
                'The private anchor proof is not fabricated as selected parent text or a public fragment');
              const preservedParent = structuredClone(parentBefore.versions);
              assert.ok(corporateBefore); assert.equal(corporateBefore.links.some(link => link.subject.type === 'project'), false);
              const preserved = structuredClone(corporateBefore.versions);
              await runCollectionJob(dataJob.id);
              const detail = (await readResearchRequest(request.id))!;
              const after = await readState({ projectIds: [detail.projectId!], materialIds: [corporateBefore.id, parentBefore.id], jobIds: [webJob.id] });
              const project = after.projects.find(project => project.id === detail.projectId)!;
              assert.deepEqual(project.participants.map(participant => [participant.bin, participant.role]), [[bin, 'developer']]);
              assert.ok(project.companyId); assert.match(project.participants[0]!.basis, /role-source:sv-/);
              assert.match(project.participants[0]!.basis, /self-name:sv-/); assert.match(project.participants[0]!.basis, /registry:sv-/);
              const corporateAfter = after.materials.find(material => material.id === corporateBefore.id)!;
              assert.deepEqual(corporateAfter.versions, preserved, 'Resolving a BIN never rewrites the self-name document or its original null-BIN facts');
              assert.deepEqual(after.materials.find(material => material.id === parentBefore.id)!.versions, preservedParent, 'Resolving a BIN never rewrites the parent role capture');
              assert.deepEqual(namedCompanyClaims(after.jobs.find(job => job.id === webJob.id)!)[0], observation, 'The original null-BIN observation stays immutable');
              assert.deepEqual(corporateAfter.links.map(link => link.subject.type), ['company']);
              assert.equal(JSON.stringify(await getMaterial(corporateAfter.id)).includes('PRIVATE_CORPORATE_PROSE'), false);
            });

            for (const failure of ['saturated', 'ambiguous', 'withdrawn', 'credentials', 'privacy-only'] as const) await caseTest.test(failure, async () => {
              const name = `ТОО «Проверяемая компания ${failure} 735»`; const projectName = `Новый Берег ${failure} 735`;
              currentHtml = failure === 'privacy-only' ? `<html><title>${projectName}</title><main>${projectName} в Оскемене.</main><footer>Оператор персональных данных ${name}.</footer></html>`
                : `<html><title>${projectName}</title><main><p>${projectName} в Оскемене. Застройщик ${name}.</p></main></html>`;
              rowsFor = () => failure === 'saturated' ? Array.from({ length: 5 }, () => ({ bin: '220740007735', id: '735', nameru: name }))
                : failure === 'ambiguous' ? [{ bin: '220740007736', id: '736', nameru: name }, { bin: '220740007737', id: '737', nameru: name }]
                : [{ bin: '220740007738', id: '738', nameru: name }];
              gated = failure === 'credentials';
              const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: projectName });
              await runCollectionJob(request.id);
              const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
              const dataJob = children.find(job => job.sourceId === dataSource.id)!; const webJob = children.find(job => job.sourceId === source.id)!;
              await runCollectionJob(dataJob.id);
              const beforeLookups = lookups.length;
              await runCollectionJob(webJob.id);
              await completeMaterialReadings(request.id);
              const detail = (await readResearchRequest(request.id))!;
              if (failure === 'withdrawn') beforeResponse = async () => {
                beforeResponse = undefined;
                const project = (await readState({ projectIds: [detail.projectId!] })).projects.find(project => project.id === detail.projectId)!;
                const target = projectTarget(project);
                const at = new Date().toISOString();
                const document = { body: new TextEncoder().encode(`<html><title>${projectName}</title><main>${projectName} в Оскемене. Сведения об участниках отозваны.</main></html>`), url: articleUrl, requestedUrl: articleUrl, contentType: 'text/html', fetchedAt: at, status: 200, headers: {} };
                const record = { externalId: articleUrl, url: articleUrl, kind: 'news' as const, document, data: { target } };
                const normalized = await web.normalize(await web.fetch(record));
                await ingestSourceRecord({ normalized, document, target, regionId: 'oskemen' });
              };
              await runCollectionJob(dataJob.id);
              const state = await readState({ projectIds: [detail.projectId!], jobIds: [dataJob.id] });
              assert.deepEqual(state.projects.find(project => project.id === detail.projectId)!.participants, [], 'Incomplete, ambiguous, withdrawn and privacy-only observations never establish participation');
              if (failure === 'privacy-only') assert.equal(lookups.length, beforeLookups);
              else assert.equal(lookups.length, beforeLookups + 1);
              await reconcileResearchRequest(request.id); await reconcileResearchRequest(request.id);
              const finished = (await readState({ jobIds: [dataJob.id] })).jobs.find(job => job.id === dataJob.id)!;
              assert.equal(finished.status, failure === 'credentials' ? 'needs_configuration' : 'completed');
              assert.equal(lookups.length, beforeLookups + (failure === 'privacy-only' ? 0 : 1), 'Rejected names and missing credentials do not loop on reconciliation');
            });
          } finally {
            await mutateState(state => {
              for (const id of [dataSource.id, checkSource.id]) { const source = state.sources.find(source => source.id === id)!; source.enabled = false; source.discoveryEnabled = false; }
              state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = nativeEnabled;
            }, { scope: { sourceIds: [dataSource.id, checkSource.id, 'homeportal-search'] } });
          }
        });
        await st.test('research document capture crosses former byte caps, preserves private originals and keeps HTML at 15 MiB', async documentTest => {
          const originals = (await readState({ sourceIds: [source.id, 'homeportal-search'] })).sources;
          const originalWeb = originals.find(item => item.id === source.id)!;
          const originalNative = originals.find(item => item.id === 'homeportal-search')!;
          await mutateState(state => {
            const web = state.sources.find(item => item.id === source.id)!;
            web.schedule.minDelayMs = 0; web.schedule.maxRequestsPerRun = 12;
            web.config = { ...web.config, maxQueries: 1, maxLandingPages: 2, aiUse: false, publicDisplay: false };
            state.sources.find(item => item.id === 'homeportal-search')!.discoveryEnabled = false;
          }, { scope: { sourceIds: [source.id, 'homeportal-search'] } });
          try {
            const { agent } = mockPublicHttp(documentTest);
            const projectName = 'Archive Portfolio 746';
            // Keep real search/landing adapters and document transport: only captured index responses are supplied here.
            const originalRequest = SafeHttpClient.prototype.request;
            let queryWebsite = '';
            let queryName = projectName;
            documentTest.mock.method(SafeHttpClient.prototype, 'request', async function(this: InstanceType<typeof SafeHttpClient>, url: string, options: Parameters<typeof originalRequest>[1] = {}) {
              const host = new URL(url).hostname;
              if (host !== 'lite.duckduckgo.com' && host !== 'www.bing.com') return originalRequest.call(this, url, options);
              const index = host === 'www.bing.com';
              const body = index ? `<rss><channel><item><title>${queryName} в Оскемене</title><link>${queryWebsite.replaceAll('&', '&amp;')}</link><description>${queryName} в Оскемене — жилой комплекс.</description></item></channel></rss>`
                : '<html><body><div class="no-results">No results found</div></body></html>';
              const now = new Date().toISOString();
              return { access: { status: 'available' as const, message: 'Captured index finding the submitted site', checkedAt: now },
                document: { body: new TextEncoder().encode(body), url, requestedUrl: url, contentType: index ? 'application/rss+xml' : 'text/html', fetchedAt: now, status: 200, headers: {} } };
            });
            const original = pdfFixture(`${projectName} in Oskemen. Corporate marketing portfolio, not a construction permit.`, 33 * 1024 * 1024);
            const rawHash = createHash('sha256').update(original).digest('hex');
            for (const direct of [false, true]) await documentTest.test(direct ? 'prefetched Drive PDF survives queued discovery archive' : 'parent anchor is automatically downloaded and privately archived', async () => {
              const id = direct ? 'DirectPdfArchive746AbCdEfGhIjKlMn' : 'LinkedPdfArchive746AbCdEfGhIjKlMn';
              const share = `https://drive.google.com/file/d/${id}/view?usp=sharing`;
              const parent = `https://documents.example.com/project-${id}`;
              queryWebsite = direct ? share : parent;
              const finalUrl = `https://drive.usercontent.google.com/download?id=${id}&export=download`;
              if (!direct) agent.get('https://documents.example.com').intercept({ path: `/project-${id}` }).reply(200,
                `<title>${projectName}</title><main><h1>${projectName}</h1><p>${projectName} в Оскемене.</p><a href="${share}">Portfolio</a></main>`,
                { headers: { 'content-type': 'text/html' } });
              agent.get('https://drive.google.com').intercept({ path: `/uc?export=download&id=${id}` }).reply(303, '', { headers: { location: finalUrl } });
              agent.get('https://drive.usercontent.google.com').intercept({ path: `/download?id=${id}&export=download` }).reply(200, original,
                { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="portfolio.pdf"', 'content-length': String(original.length) } });
              const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: projectName, website: direct ? share : parent });
              await runCollectionJob(request.id);
              const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'", [source.id, request.id])).rows[0]!.payload;
              await runCollectionJob(child.id);
              const captures = await getPool().query<{ storage_key: string; material_id: string; payload: { rawHash: string; byteLength: number; contentType: string; publicStorageKey: string | null; metadata: Record<string, unknown> } }>(
                "SELECT v.storage_key,r.material_id,v.payload FROM source_versions v JOIN source_records r ON r.id=v.source_record_id WHERE r.source_id=$1 AND v.payload->'metadata'->>'requestedUrl'=$2", [source.id, share]);
              assert.equal(captures.rowCount, 1, JSON.stringify((await readState({ jobIds: [child.id] })).jobs[0]?.result));
              const capture = captures.rows[0]!;
              assert.match(capture.storage_key, /^private\//); assert.equal(capture.payload.byteLength, original.length);
              assert.equal(capture.payload.rawHash, rawHash); assert.equal(capture.payload.contentType, 'application/pdf');
              assert.equal(capture.payload.publicStorageKey, null); assert.equal(capture.payload.metadata.finalUrl, finalUrl);
              assert.equal(capture.payload.metadata.responseContentType, 'application/octet-stream');
              assert.equal(capture.payload.metadata.rawPublicDisplay, false);
              if (!direct) { assert.equal(capture.payload.metadata.discoveredOn, parent); assert.equal(capture.payload.metadata.linkText, 'Portfolio'); }
              const archived = await storage.get(capture.storage_key);
              assert.equal(archived.length, original.length); assert.equal(createHash('sha256').update(archived).digest('hex'), rawHash);
              const detail = (await readResearchRequest(request.id))!;
              assert.ok(detail.materials.some(material => material.id === capture.material_id));
              const sourceProgress = detail.sources.find(item => item.id === source.id)!;
              const paused = (await readState({ jobIds: [child.id] })).jobs[0]!;
              assert.equal(sourceProgress.status, 'queued', `Captured documents do not hide the remaining bounded search intents; source.error=${sourceProgress.error ?? '<none>'}`);
              assert.equal(paused.status, 'queued', `Captured documents leave continuation queued; job.error=${paused.error ?? '<none>'}`);
              assert.ok(z.object({ cursor: z.string().min(1) }).parse(paused.result).cursor);
            });
            const htmlId = 'OversizedDriveHtml746AbCdEfGhIjKlMn';
            const share = `https://drive.google.com/file/d/${htmlId}/view`;
            agent.get('https://drive.google.com').intercept({ path: `/uc?export=download&id=${htmlId}` }).reply(200, '<title>Sign in</title>',
              { headers: { 'content-type': 'text/html', 'content-length': String(15 * 1024 * 1024 + 1) } });
            const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: 'Oversized Viewer 746', website: share });
            queryWebsite = share; queryName = 'Oversized Viewer 746';
            await runCollectionJob(request.id);
            const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'", [source.id, request.id])).rows[0]!.payload;
            for (let pass = 0; pass < 8; pass++) {
              if ((await readState({ jobIds: [child.id] })).jobs[0]!.status !== 'queued') break;
              await runCollectionJob(child.id);
            }
            const rejected = (await readResearchRequest(request.id))!.sources.find(item => item.id === source.id)!;
            assert.equal(rejected.count, 0); assert.ok(rejected.error, 'An incomplete oversized source remains visible as an acquisition error');
            assert.equal((await getPool().query("SELECT id FROM source_versions WHERE source_id=$1 AND payload->'metadata'->>'requestedUrl'=$2", [source.id, share])).rowCount, 0);
            await documentTest.test('fast preview still rejects PDFs over 8 MiB and validates PDF magic without archiving', async () => {
              const configured = (await readState({})).sources;
              const sourceIds = configured.map(item => item.id);
              const before = (await getPool().query('SELECT count(*) AS total FROM source_versions')).rows[0]!.total;
              await mutateState(state => { for (const item of state.sources) if (item.id !== source.id) item.enabled = false; }, { scope: { sourceIds } });
              try {
                for (const impostor of [false, true]) {
                  const id = impostor ? 'PreviewFalsePdf746AbCdEfGhIjKlMn' : 'PreviewLargePdf746AbCdEfGhIjKlMn';
                  const share = `https://drive.google.com/file/d/${id}/view`;
                  await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.url = share; }, { scope: { sourceIds: [source.id] } });
                  agent.get('https://drive.google.com').intercept({ path: `/uc?export=download&id=${id}` }).reply(200,
                    impostor ? '<title>Sign in</title>' : '%PDF-1.4\n',
                    { headers: { 'content-type': 'application/pdf', ...(impostor ? {} : { 'content-length': String(8 * 1024 * 1024 + 1) }) } });
                  const events: PreviewEvent[] = [];
                  await searchPreview(projectName, event => events.push(event));
                  const done = events.find((event): event is Extract<PreviewEvent, { type: 'source' }> => event.type === 'source' && event.sourceId === source.id && event.phase === 'done');
                  assert.equal(done?.access?.status, 'error');
                  assert.match(done?.access?.message ?? '', impostor ? /invalid_document/ : /response_too_large/);
                  assert.equal(events.some(event => event.type === 'record' && event.sourceId === source.id), false);
                }
                assert.equal((await getPool().query('SELECT count(*) AS total FROM source_versions')).rows[0]!.total, before);
              } finally {
                await mutateState(state => {
                  for (const original of configured) state.sources.find(item => item.id === original.id)!.enabled = original.enabled;
                  const web = state.sources.find(item => item.id === source.id)!;
                  if (originalWeb.config.url === undefined) delete web.config.url; else web.config.url = originalWeb.config.url;
                }, { scope: { sourceIds } });
              }
            });
            agent.assertNoPendingInterceptors();
          } finally {
            await mutateState(state => {
              const web = state.sources.find(item => item.id === source.id)!;
              web.config = originalWeb.config; web.schedule = originalWeb.schedule;
              state.sources.find(item => item.id === 'homeportal-search')!.discoveryEnabled = originalNative.discoveryEnabled;
            }, { scope: { sourceIds: [source.id, 'homeportal-search'] } });
          }
        });
        for (const race of ['fetch', 'commit'] as const) await st.test(race, async raceTest => {
          const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: payload.data.basicData.name });
          const pendingId = (await readResearchRequest(request.id))!.projectId!;
          await runCollectionJob(request.id);
          const jobs = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
          const webJob = jobs.find(job => job.sourceId === source.id)!;
          const nativeJob = jobs.find(job => job.sourceId === 'homeportal-search')!;
          const web = getAdapter(source.adapterId)!;
          const articleUrl = `https://example.org/${race}/${request.id}`;
          const html = `<html><h1>${payload.data.basicData.name}</h1><article>ЖК ${payload.data.basicData.name} в Оскемене, адрес: ул. Источниковая, 28. Цена от 650000 тенге за м2.</article></html>`;
          let reached!: () => void; let release!: () => void;
          const checkpoint = new Promise<void>(resolve => { reached = resolve; });
          const resume = new Promise<void>(resolve => { release = resolve; });
          let fetches = 0;
          raceTest.mock.method(web, 'discover', async (): Promise<DiscoveryResult> => ({ access: { status: 'available', message: 'Captured web index', checkedAt: new Date().toISOString() },
            records: [{ externalId: articleUrl, url: articleUrl, kind: 'news' }], coverage: { complete: false, description: 'Captured web discovery', limitations: [] } }));
          raceTest.mock.method(web, 'fetch', async (record: SourceRecord): Promise<FetchResult> => {
            fetches++;
            const target = record.data?.target;
            assert.ok(target && typeof target === 'object' && 'projectId' in target);
            assert.equal(target.projectId, pendingId);
            if (race === 'fetch') { reached(); await resume; }
            return { access: { status: 'available', message: 'Captured actual publisher HTML', checkedAt: new Date().toISOString() }, record,
              document: { body: new TextEncoder().encode(html), url: articleUrl, requestedUrl: articleUrl, contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
          });
          if (race === 'commit') {
            const put = storage.put.bind(storage); let blocked = false;
            raceTest.mock.method(storage, 'put', async (bytes: Uint8Array, visibility: 'private' | 'public') => {
              if (!blocked && visibility === 'private' && new TextDecoder().decode(bytes) === html) { blocked = true; reached(); await resume; }
              return put(bytes, visibility);
            });
          }
          const collecting = runCollectionJob(webJob.id);
          await Promise.race([checkpoint, collecting.then(() => { throw new Error('Source finished before the intended identity-race checkpoint'); })]);
          try {
            await runCollectionJob(nativeJob.id);
            assert.equal((await readResearchRequest(request.id))!.projectId, partial!.projectId);
          } finally { release(); await collecting; }
          await completeMaterialReadings(request.id);
          const detail = await readResearchRequest(request.id);
          const saved = detail!.materials.find(material => material.url === articleUrl)!;
          assert.equal(saved.association, 'confirmed'); assert.equal(fetches, 1, 'redirect correction reuses captured bytes, never refetches or retries generically');
          assert.equal((await getPool().query("SELECT id FROM material_links WHERE material_id=$1 AND subject_type='project' AND subject_id=$2 AND confirmed", [saved.id, pendingId])).rowCount, 0);
          assert.equal((await getPool().query("SELECT id FROM material_links WHERE material_id=$1 AND subject_type='project' AND subject_id=$2 AND confirmed", [saved.id, partial!.projectId])).rowCount, 1);
        });
      } finally {
        await mutateState(state => { const current = state.sources.find(item => item.id === source.id)!; current.enabled = false; current.discoveryEnabled = false; }, { scope: { sourceIds: [source.id] } });
      }
    });


    await t.test('a new ordinary request independently analyses the current stored extraction after an old failure without a project aggregate', async st => {
      // Storage-dependent imports must follow the disposable database/storage initialization above.
      const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
      const { analysisRepository } = await import('../../../packages/db/src/analysis-repository.js');
      const { processAnalysisJob } = await import('../../analysis/src/pipeline.js');
      const projectId = partial!.projectId!;
      const configured = createSources().find(source => source.id === 'official-page')!;
      configured.enabled = false; configured.discoveryEnabled = false;
      configured.config = { ...configured.config, publicDisplay: true, aiUse: true };
      await mutateState(state => { state.sources.push(configured); }, { scope: {} });
      const originalText = 'Первая программно извлеченная публичная запись из сохраненного оригинала.';
      const revisedText = 'Текущее программное извлечение того же сохраненного оригинала.';
      const original = new TextEncoder().encode(`${originalText}\n${revisedText}`);
      const hash = createHash('sha256').update(original).digest('hex');
      const normalized: NormalizedSourceRecord = {
        sourceId: configured.id, externalId: 'research-current-extraction', url: 'https://example.org/research-current-extraction', title: 'Сохраненный публичный источник',
        kind: 'document', fetchedAt: new Date().toISOString(), rawHash: hash, significantHash: hash, normalizedHash: hash, parserVersion: 'research-current-parser-1',
        text: originalText, pages: [{ number: 1, text: originalText, fragments: [{ text: originalText, start: 0, end: originalText.length, locator: 'page:1' }] }],
        extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata: { aiUsePermitted: true, publicDisplayPermitted: true }, warnings: [],
      };
      const document = { body: original, url: normalized.url!, requestedUrl: normalized.url!, contentType: 'text/plain', fetchedAt: normalized.fetchedAt, status: 200, headers: {} };
      const first = await ingestSourceRecord({ normalized, document, projectId, immediateAnalysis: true });
      const runner: AnalysisRunner = { id: 'recorded-research-current', version: 'recorded-research-current-1',
        async run(_request, prepared) { return recordedResult(prepared, 'research-current-recorded-session'); } };
      const analyze = async (job: DurableJob, selectedRunner = runner) => processAnalysisJob({
        jobId: job.id, subject: job.subject!, sourceVersionIds: job.inputVersionIds, rulesVersion: getConfig().analysisRulesVersion, analysisVersion: getConfig().analysisVersion,
      }, { repository: analysisRepository, runner: selectedRunner, model: 'gpt-6-luna', limits: recoveryLimits });
      const firstJob = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [first.analysisJobId])).rows[0]!.payload;
      const firstResult = await analyze(firstJob);
      assert.equal(firstResult.status, 'published', JSON.stringify(firstResult));
      const firstArchive = (await getPool().query('SELECT payload,analysis_body FROM report_versions WHERE subject_type=$1 AND subject_id=$2', ['material', first.materialId])).rows;
      const revised = await ingestSourceRecord({ normalized: { ...normalized, parserVersion: 'research-current-parser-2', text: revisedText,
        pages: [{ number: 1, text: revisedText, fragments: [{ text: revisedText, start: 0, end: revisedText.length, locator: 'page:1' }] }] }, document, projectId, immediateAnalysis: true });
      assert.equal(revised.sourceVersionId, first.sourceVersionId);
      const failedJob = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [revised.analysisJobId])).rows[0]!.payload;
      const invalidRunner: AnalysisRunner = { ...runner,
        async run(_request, prepared) {
          const result = recordedResult(prepared, 'research-current-invalid-session');
          result.narrative.findings[0]!.evidence[0]!.evidenceId = 'nonexistent-recorded-fragment';
          return result;
        } };
      assert.equal((await analyze(failedJob, invalidRunner)).status, 'failed');
      const before = await readState({ materialIds: [first.materialId] });
      const stored = before.materials.find(material => material.id === first.materialId)!;
      const current = stored.versions.find(version => version.id === stored.currentVersionId)!;
      assert.equal(stored.versions.length, 2);
      assert.equal(current.text, revisedText);
      assert.equal((await analysisRepository.readAnalysisContext({ type: 'project', id: projectId })).materialReports.some(report => report.subject.id === stored.id), false);

      const excluded: string[] = [];
      for (const permission of ['denied', 'private'] as const) {
        const saved = await ingestSourceRecord({ normalized: { ...normalized, externalId: `research-current-${permission}`, url: `https://example.org/research-current-${permission}`,
          metadata: { aiUsePermitted: permission !== 'denied', publicDisplayPermitted: permission !== 'private' } }, projectId, immediateAnalysis: true });
        assert.equal(saved.analysisJobId, null); excluded.push(saved.materialId);
      }
      const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: payload.data.basicData.name, cityId: 'oskemen' });
      await runCollectionJob(request.id);
      const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
      await runCollectionJob(children.find(job => job.sourceId === 'homeportal-search')!.id);
      for (const child of children.filter(job => job.sourceId !== 'homeportal-search')) {
        const source = (await readState({ sourceIds: [child.sourceId!] })).sources.find(source => source.id === child.sourceId)!;
        const adapter = getAdapter(source.adapterId)!;
        st.mock.method(adapter, 'discover', async (): Promise<DiscoveryResult> => ({
          access: { status: 'available', message: 'Captured empty secondary source', checkedAt: new Date().toISOString() }, records: [],
          coverage: { complete: false, description: 'Captured empty secondary source', limitations: [] },
        }));
        await runCollectionJob(child.id);
      }
      assert.equal((await readResearchRequest(request.id))?.projectId, projectId, 'The ordinary request reuses the source-confirmed native object');
      const replay = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='analysis' AND subject_type='material' AND subject_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [stored.id, request.id])).rows.map(row => row.payload);
      assert.equal(replay.length, 1); assert.notEqual(replay[0]!.id, failedJob.id); assert.equal(replay[0]!.status, 'queued');
      assert.deepEqual(replay[0]!.inputVersionIds, [current.sourceVersionId]);
      await reconcileResearchRequest(request.id);
      assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='analysis' AND subject_type='material' AND subject_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [stored.id, request.id])).rowCount, 1);
      assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='analysis' AND subject_id=ANY($1::text[])", [excluded])).rowCount, 0);
      const context = await analysisRepository.readAnalysisContext({ type: 'project', id: projectId });
      assert.equal(context.materials.some(material => excluded.includes(material.id)), false);
      assert.ok((await readResearchRequest(request.id))?.finishedAt, 'Collection completes without waiting for independently scheduled material reports');
      const leaves = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='analysis' AND subject_type='material' AND status='queued' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rows.map(row => row.payload);
      for (const leaf of leaves) {
        const result = await analyze(leaf);
        assert.ok(['published', 'already_published'].includes(result.status), JSON.stringify({ leafId: leaf.id, subject: leaf.subject, result }));
      }
      await reconcileResearchRequest(request.id);
      const detail = (await readResearchRequest(request.id))!;
      assert.ok(detail.finishedAt); assert.equal(detail.error, undefined);
      assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='analysis' AND subject_type='project' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rowCount, 0);
      const after = await readState({ materialIds: [stored.id] });
      assert.deepEqual(after.materials.find(material => material.id === stored.id)!.versions, stored.versions);
      assert.equal(after.materials.find(material => material.id === stored.id)!.report.report?.version, 2, 'The current extraction publishes after, not over, the immutable first report');
      assert.deepEqual((await getPool().query('SELECT payload,analysis_body FROM report_versions WHERE subject_type=$1 AND subject_id=$2 ORDER BY version LIMIT 1', ['material', stored.id])).rows, firstArchive);
      assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1', [failedJob.id])).rows[0]!.status, 'failed', 'Historical failed work is not rewritten');
      const finishedRoot = (await getPool().query('SELECT payload FROM jobs WHERE id=$1', [request.id])).rows;
      await reconcileResearchRequest(request.id);
      assert.deepEqual((await getPool().query('SELECT payload FROM jobs WHERE id=$1', [request.id])).rows, finishedRoot);
    });

    await t.test('targeted discovery resumes unfinished source+target cursor on the next scheduled bounded run', async () => {
      await mutateState(state => { state.sources.find(source => source.id === 'developer-page')!.schedule.maxRequestsPerRun = 2; }, { scope: { sourceIds: ['developer-page'] } });
      const page = getAdapter('developer-page')!;
      const cursors: (string | undefined)[] = [];
      t.mock.method(page, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
        cursors.push(input.cursor);
        return { access: { status: 'available', message: 'Captured bounded pages', checkedAt: new Date().toISOString() },
          records: (input.cursor ? ['last'] : ['first', 'second']).map(id => ({ externalId: `https://example.org/${id}`, url: `https://example.org/${id}`, kind: 'news' as const })),
          ...(input.cursor ? {} : { nextCursor: 'resume-page-2' }), coverage: { complete: false, description: 'Captured pagination', limitations: [] } };
      });
      const now = new Date();
      const first = await enqueueCollection({ projectId: partial!.projectId!, sourceIds: ['developer-page'], limit: 2 }, now);
      await runCollectionJob(first.jobs[0]!.id);
      const afterFirst = await readState({ sourceIds: ['developer-page'], jobIds: [first.jobs[0]!.id] });
      assert.deepEqual(afterFirst.sources.find(source => source.id === 'developer-page')!.config.discoveryCursors, { [`project:${partial!.projectId}`]: 'resume-page-2' });
      const pageJobs = await getPool().query("SELECT id FROM jobs WHERE kind='discovery' AND payload->'payload'->>'cursor'='resume-page-2'");
      assert.equal(pageJobs.rowCount, 0, 'budget exhaustion must persist the cursor without creating an over-budget child');
      await scheduleDueJobs(new Date(now.getTime() + 25 * 3_600_000));
      const scheduled = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND kind='discovery' AND subject_id=$1 AND payload->'payload'->>'cursor'='resume-page-2'", [partial!.projectId]);
      assert.equal(scheduled.rowCount, 1);
      const laterJob = scheduled.rows[0]!.payload;
      assert.equal(laterJob.payload.cursor, 'resume-page-2');
      assert.equal(laterJob.payload.limit, 2); assert.equal(laterJob.payload.remaining, 2);
      await runCollectionJob(laterJob.id);
      assert.deepEqual(cursors, [undefined, 'resume-page-2']);
      const afterLast = await readState({ sourceIds: ['developer-page'] });
      assert.deepEqual(afterLast.sources.find(source => source.id === 'developer-page')!.config.discoveryCursors, {});
    });
    await t.test('legacy research coordinator completes acquired materials without project reports', async () => {
        const materialId = (await getPool().query<{ id: string }>(`SELECT m.id FROM materials m
          JOIN material_versions v ON v.id=m.current_version_id
          WHERE m.source_id='google-news'
            AND v.payload->'metadata'->'pageReview'->>'status'='reviewed'
            AND v.payload->'metadata'->'pageReview'->>'retryable'='false'
            AND v.payload->'metadata'->'pageReview'->>'rawHash'=v.payload->>'rawHash'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(m.payload->'links') AS link
              WHERE link->>'confirmed'='true' AND link->'subject'->>'type'='project' AND link->'subject'->>'id'=$1)
          ORDER BY m.id LIMIT 1`, [savedProject.id])).rows[0]?.id;
        assert.ok(materialId, 'The completion boundary requires a semantically reviewed web article confirmed for this project, not structured API data');
        const root = await mutateState(state => {
          const request = { name: savedProject.name, cityId: savedProject.cityId, city: savedProject.city, actorId: 'integration-admin', analysisRequested: true };
          const root = createJobInState(state, { kind: 'discovery', key: 'collection-only-completion', subject: { type: 'project', id: savedProject.id },
            payload: { operation: 'research-request', projectId: savedProject.id, request } });
          root.result = { status: 'collecting', firstResultAt: root.createdAt, finishedAt: null, planned: true, expanded: true, materialIds: [materialId] } satisfies ResearchProgress;
          const child = createJobInState(state, { kind: 'discovery', key: 'collection-only-source-complete', sourceId: 'homeportal-search', subject: root.subject,
            payload: { operation: 'research-source', researchRequestId: root.id } });
          child.status = 'completed'; child.stage = 'collection_complete'; child.result = { materials: [materialId] };
          return root;
        }, { scope: { projectIds: [savedProject.id], materialIds: [materialId], sourceIds: ['homeportal-search'] } });
        await reconcileResearchRequest(root.id);
        const detail = await readResearchRequest(root.id);
        assert.equal(detail?.status, 'completed'); assert.ok(detail?.finishedAt);
        assert.equal(detail?.materials.find(item => item.id === materialId)?.readingStatus, 'reviewed');
        const completed = (await readState({ jobIds: [root.id] })).jobs.find(job => job.id === root.id)!;
        assert.equal(completed.stage, 'collection_complete');
        assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='analysis' AND subject_type='project' AND payload->'payload'->>'researchRequestId'=$1", [root.id])).rowCount, 0);
        for (const status of ['partial', 'unavailable'] as const) {
          const limited = await mutateState(state => {
            const material = state.materials.find(item => item.id === materialId)!;
            const previous = material.versions.find(version => version.id === material.currentVersionId)!;
            const review = z.object({ rawHash: z.string() }).passthrough().parse(previous.metadata?.pageReview);
            assert.equal(review.rawHash, previous.rawHash, 'Semantic boundary variants retain the acquired capture hash');
            const version = { ...structuredClone(previous), id: `${previous.id}-${status}`, version: Math.max(...material.versions.map(version => version.version)) + 1, extractionVersion: `${previous.extractionVersion}:${status}`,
              metadata: { ...previous.metadata, pageReview: { ...review, status, retryable: true } } };
            material.versions.push(version); material.currentVersionId = version.id;
            const pending = createJobInState(state, { kind: 'discovery', key: `collection-only-${status}`, subject: root.subject, payload: structuredClone(root.payload) });
            pending.result = { status: 'collecting', firstResultAt: pending.createdAt, finishedAt: null, planned: true, expanded: true, materialIds: [materialId] } satisfies ResearchProgress;
            const child = createJobInState(state, { kind: 'discovery', key: `collection-only-${status}-source`, sourceId: 'homeportal-search', subject: pending.subject,
              payload: { operation: 'research-source', researchRequestId: pending.id } });
            child.status = 'completed'; child.result = { materials: [materialId] };
            return pending;
          }, { scope: { projectIds: [savedProject.id], materialIds: [materialId], sourceIds: ['homeportal-search'] } });
          await reconcileResearchRequest(limited.id);
          const projected = await readResearchRequest(limited.id);
          assert.equal(projected?.status, 'partial', 'Raw capture/OCR readiness cannot claim complete semantic collection');
          assert.equal(projected?.materials.find(item => item.id === materialId)?.readingStatus, status);
          assert.ok(projected?.finishedAt);
          const current = (await readState({ jobIds: [limited.id] })).jobs.find(job => job.id === limited.id)!;
          assert.equal(current.stage, 'collection_complete');
        }
    });
  } finally {
    await collectorClaim?.close(); await analysisClaim?.close(); await connection?.quit();
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end(); await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
  }
});
