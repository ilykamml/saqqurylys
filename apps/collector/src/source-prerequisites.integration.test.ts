import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { z } from 'zod';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import type { ConnectorContext, DiscoveryInput, DiscoveryResult } from '../../../packages/connectors/src/types.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { mockPublicHttp } from '../../../packages/connectors/src/test-support/http.js';

const execute = promisify(execFile);

/** Real durable coordinator/queue/HTTP budgets in disposable PostgreSQL, Redis and storage. */
test('research source prerequisites and bounded continuations', { skip: process.env.SAQ_COLLECTOR_INTEGRATION !== '1', timeout: 120_000 }, async t => {
  const environment = { ...process.env };
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `saq_prerequisites_${suffix}`;
  const redisName = `saq-prerequisites-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-prerequisites-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let databaseCreated = false; let redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${databaseName}`); databaseCreated = true;
    const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.href; process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/); process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    // Storage and queue modules capture environment on import; load only after installing disposable paths.
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { getPool, closeDatabase: closeDb } = await import('../../../packages/db/src/client.js');
    const { mutateState } = await import('../../../packages/db/src/state.js');
    const { closeQueues: closeQueueConnections } = await import('../../../packages/db/src/queue.js');
    const { createResearchRequest, readResearchRequest } = await import('../../../packages/db/src/research-requests.js');
    const { getAdapter } = await import('../../../packages/connectors/src/index.js');
    const { runCollectionJob } = await import('./worker.js');
    closeDatabase = closeDb; closeQueues = closeQueueConnections;
    await migrate();
    await mutateState(state => {
      state.regions.push(...createRegions());
      for (const source of state.sources) { source.enabled = false; source.discoveryEnabled = false; }
    }, { forceDatabase: true });
    await t.test('document and publication source budgets retain the exact continuation and stop stagnant retries', async st => {
      for (const sourceId of ['project-documents', 'gov-publications']) await st.test(sourceId, async budgetTest => {
        const source = createSources().find(source => source.id === sourceId)!;
        source.enabled = true; source.discoveryEnabled = true;
        source.config = { ...source.config, automatedCollection: true, searchable: true };
        source.schedule.maxRequestsPerRun = 12; source.schedule.minDelayMs = 0;
        const sourceIds = ['homeportal-search', 'developer-page', sourceId];
        const originals = await mutateState(state => {
          const originals = structuredClone(state.sources.filter(item => sourceIds.includes(item.id)));
          for (const item of state.sources) if (sourceIds.includes(item.id)) item.enabled = false;
          const existing = state.sources.find(item => item.id === sourceId);
          if (existing) Object.assign(existing, source); else state.sources.push(source);
          return originals;
        }, { scope: { sourceIds } });
        try {
          const { agent } = mockPublicHttp(budgetTest);
          agent.get('https://example.org').intercept({ path: '/bounded-budget' }).reply(200, 'captured', { headers: { 'content-type': 'text/plain' } }).persist();
          const adapter = getAdapter(source.adapterId)!;
          const cursors: (string | undefined)[] = [];
          let stalled = false;
          budgetTest.mock.method(adapter, 'discover', async (input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> => {
            cursors.push(input.cursor);
            if (!input.cursor || stalled) {
              let access;
              for (let index = 0; index < 13; index++) access = (await context!.http!.request('https://example.org/bounded-budget')).access;
              return { access: access!, records: [], nextCursor: input.cursor ?? 'bounded-next-page',
                coverage: { complete: false, description: 'Interrupted bounded page', limitations: [] } };
            }
            return { access: { status: 'available', message: 'Last targeted page', checkedAt: new Date().toISOString() },
              records: [], coverage: { complete: false, description: 'End of target pages', limitations: [] } };
          });
          for (const stop of [false, true]) {
            stalled = stop;
            const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: `Бюджетный Берег ${sourceId} ${stop}` });
            await runCollectionJob(request.id);
            const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [sourceId, request.id])).rows[0]!.payload;
            await runCollectionJob(child.id);
            const paused = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
            assert.equal(paused.status, 'queued');
            assert.equal(z.object({ cursor: z.string(), targetIndex: z.number() }).parse(paused.result).cursor, 'bounded-next-page');
            assert.equal(z.object({ targetIndex: z.number() }).parse(paused.result).targetIndex, 0);
            await runCollectionJob(child.id);
            if (stop) await runCollectionJob(child.id);
            const finished = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
            assert.equal(finished.status, stop ? 'failed' : 'completed');
            if (stop) assert.equal(z.object({ cursor: z.string() }).parse(finished.result).cursor, 'bounded-next-page');
          }
          assert.deepEqual(cursors, [undefined, 'bounded-next-page', undefined, 'bounded-next-page', 'bounded-next-page']);
        } finally {
          await mutateState(state => {
            for (const id of sourceIds) {
              const existing = state.sources.find(item => item.id === id);
              const original = originals.find(item => item.id === id);
              if (existing && original) Object.assign(existing, original);
              else if (existing) { existing.enabled = false; existing.discoveryEnabled = false; }
            }
          }, { scope: { sourceIds } });
        }
      });
    });

    await t.test('explicit root resume recovers only the proven legacy lost-budget cursor once on its last saved target', async st => {
      const source = createSources().find(source => source.id === 'gov-publications')!;
      source.enabled = true; source.discoveryEnabled = true; source.schedule.minDelayMs = 0;
      const original = await mutateState(state => {
        const existing = state.sources.find(item => item.id === source.id)!;
        const original = structuredClone(existing); Object.assign(existing, source);
        return original;
      }, { scope: { sourceIds: [source.id] } });
      try {
        // Both imports must follow installation of this suite's disposable database/storage environment.
        const { retryJob } = await import('../../../packages/db/src/service.js');
        const { reconcileResearchRequest } = await import('./research-requests.js');
        const request = await createResearchRequest({ id: 'integration-analyst', role: 'analyst' }, { name: 'Возобновляемый Берег' });
        await runCollectionJob(request.id);
        const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [source.id, request.id])).rows[0]!.payload;
        const projectId = (await readResearchRequest(request.id))!.projectId!;
        const savedTarget = { projectId, projectName: 'Сохранённая целевая выдача', city: 'Оскемен', bins: ['740000000001'] };
        const seen = ['already-collected'];
        const legacy = { materials: [], targets: [{ projectId, projectName: 'Не повторять предыдущую цель', city: 'Другой город' }, savedTarget],
          targetIndex: 2, targetDone: false, pendingRecords: [], seenRecordIds: seen,
          access: { status: 'no_coverage', message: 'Достигнут лимит обращений этого прохода источника', checkedAt: new Date().toISOString() } };
        await mutateState(state => {
          const job = state.jobs.find(job => job.id === child.id)!;
          job.status = 'waiting'; job.stage = 'source-finished'; job.result = legacy; job.error = legacy.access.message;
        }, { scope: { jobIds: [child.id] } });
        await reconcileResearchRequest(request.id);
        const untouched = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
        assert.equal(untouched.status, 'waiting');
        assert.equal(z.object({ targetIndex: z.number() }).parse(untouched.result).targetIndex, 2, 'Automatic reconciliation cannot arm legacy replay');
        const inputs: DiscoveryInput[] = [];
        const adapter = getAdapter(source.adapterId)!;
        st.mock.method(adapter, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
          inputs.push(structuredClone(input));
          return { access: { status: 'available', message: 'Saved target page only', checkedAt: new Date().toISOString() },
            records: [{ externalId: seen[0]!, url: 'https://www.gov.kz/memleket/entities/vko-gask/press/news/details/1?lang=ru' }],
            coverage: { complete: false, description: 'One bounded recovered target', limitations: [] } };
        });
        st.mock.method(adapter, 'fetch', async () => { assert.fail('Previously collected source IDs must not be fetched again'); });
        await retryJob({ id: 'integration-admin', role: 'admin' }, request.id, 'Однократное восстановление потерянного курсора после лимита');
        await runCollectionJob(request.id);
        const resumed = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
        const checkpoint = z.object({ legacyBudgetRecoveryUsed: z.boolean(), targetIndex: z.number(), seenRecordIds: z.array(z.string()), materials: z.array(z.string()) }).parse(resumed.result);
        assert.equal(resumed.status, 'queued'); assert.equal(checkpoint.targetIndex, 1);
        assert.equal(checkpoint.legacyBudgetRecoveryUsed, true); assert.deepEqual(checkpoint.seenRecordIds, seen); assert.deepEqual(checkpoint.materials, legacy.materials);
        await runCollectionJob(child.id);
        assert.deepEqual(inputs.map(input => input.target), [savedTarget], 'No earlier target or foreign-city/catalogue request is replayed');
        await mutateState(state => {
          const job = state.jobs.find(job => job.id === child.id)!;
          job.status = 'waiting'; job.stage = 'source-finished'; job.result = { ...legacy, legacyBudgetRecoveryUsed: true }; job.error = legacy.access.message;
        }, { scope: { jobIds: [child.id] } });
        await retryJob({ id: 'integration-admin', role: 'admin' }, request.id, 'Повторный явный запуск не должен повторять однократное восстановление');
        await runCollectionJob(request.id);
        const stopped = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
        assert.equal(stopped.status, 'waiting');
        assert.equal(z.object({ targetIndex: z.number() }).parse(stopped.result).targetIndex, 2);
        assert.equal(inputs.length, 1);
        for (const blocked of [
          { result: { ...legacy, access: { ...legacy.access, status: 'needs_user_action', message: 'SearXNG CAPTCHA' } }, error: 'SearXNG CAPTCHA' },
          { result: legacy, error: 'Upstream CAPTCHA is not a local budget interruption' },
          { result: { ...legacy, cursor: 'existing-exact-cursor' }, error: legacy.access.message },
        ]) {
          await mutateState(state => {
            const job = state.jobs.find(job => job.id === child.id)!;
            job.status = 'waiting'; job.stage = 'source-finished'; job.result = blocked.result; job.error = blocked.error;
          }, { scope: { jobIds: [child.id] } });
          await retryJob({ id: 'integration-admin', role: 'admin' }, request.id, 'Проверка: барьер доступа и сохранённый курсор не восстанавливаются эвристикой');
          await runCollectionJob(request.id);
          const unchanged = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
          assert.equal(unchanged.status, 'waiting');
          assert.deepEqual(unchanged.result, blocked.result);
          assert.equal(inputs.length, 1);
        }
      } finally {
        await mutateState(state => { Object.assign(state.sources.find(item => item.id === source.id)!, original); }, { scope: { sourceIds: [source.id] } });
      }
    });

    await t.test('public web research queries every confirmed related company separately, including supervisors', async st => {
      const sourceIds = ['homeportal-search', 'developer-page', 'public-web-search'];
      const source = createSources().find(source => source.id === 'public-web-search')!;
      source.enabled = true; source.discoveryEnabled = true;
      source.config = { ...source.config, automatedCollection: true, searchable: true };
      const originals = await mutateState(state => {
        const originals = structuredClone(state.sources.filter(item => sourceIds.includes(item.id)));
        for (const item of state.sources) if (sourceIds.includes(item.id)) item.enabled = false;
        const existing = state.sources.find(item => item.id === source.id);
        if (existing) Object.assign(existing, source); else state.sources.push(source);
        return originals;
      }, { scope: { sourceIds } });
      try {
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' },
          { name: 'Связанный Корпоративный Берег', website: 'https://example.org/project-only' });
        const projectId = (await readResearchRequest(request.id))!.projectId!;
        const companies = structuredClone(createDemoData().companies.slice(0, 4));
        const roles = ['developer', 'authorized_company', 'designer_supervisor', 'technical_supervisor'] as const;
        await mutateState(state => {
          const project = state.projects.find(project => project.id === projectId)!;
          project.companyId = null;
          for (const [index, company] of companies.entries()) {
            company.id = `company-web-check-${index}-${request.id}`; company.dataset = 'production'; company.synthetic = false;
            company.projectIds = [projectId]; company.projects = [];
            state.companies.push(company);
            const entity = company.legalEntities[0]!;
            entity.id = `${company.id}-legal`; entity.bin = `74000000000${index}`; entity.dataset = 'production';
            company.legalEntities = [entity];
            company.relations = [{ legalEntityId: entity.id, role: 'Участник группы', validFrom: null, validTo: null,
              basis: 'Synthetic test-only company/entity relation', evidenceIds: [], confirmed: true }];
            company.materialIds = []; company.timeline = []; company.metrics = [];
            company.report = { status: 'missing', report: null, history: [], lastError: null };
            project.participants.push({ id: `participant-web-${index}`, legalEntityId: entity.id, legalEntityName: entity.name,
              bin: entity.bin, role: roles[index]!, projectId, partIds: [], validFrom: null, validTo: null,
              evidenceIds: [], basis: 'Captured test-only company relation', confirmed: true });
          }
        }, { scope: { projectIds: [projectId] } });
        const inputs: DiscoveryInput[] = [];
        st.mock.method(getAdapter(source.adapterId)!, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
          inputs.push(structuredClone(input));
          return { access: { status: 'available', message: 'Captured bounded target query', checkedAt: new Date().toISOString() },
            records: [], coverage: { complete: false, description: 'Target query only', limitations: [] } };
        });
        await runCollectionJob(request.id);
        const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2", [source.id, request.id])).rows[0]!.payload;
        await runCollectionJob(child.id);
        assert.equal(inputs.length, 5);
        assert.equal(inputs[0]!.url, 'https://example.org/project-only');
        for (const company of companies) {
          const input = inputs.find(input => !input.target?.projectId && input.target?.companyId === company.id);
          assert.ok(input);
          assert.equal(input.url, undefined, 'A project website must not replace a company BIN search');
          assert.deepEqual(input.target!.bins, company.legalEntities.map(entity => entity.bin));
        }
        // Service imports storage-backed modules; load only after this test's isolated STORAGE_DIR is installed.
        const { retryJob } = await import('../../../packages/db/src/service.js');
        await st.test('a finished HTTP 403 project target does not block four new company targets or get revisited', async () => {
          await mutateState(state => {
            const blocked = state.jobs.find(job => job.id === child.id)!;
            blocked.status = 'needs_user_action'; blocked.error = 'Source returned HTTP 403';
            blocked.result = { materials: [], targetIndex: 1, targetDone: false, pendingRecords: [], seenRecordIds: [],
              targets: [{ ...inputs[0]!.target, bins: [], companies: [], developerNames: [] }],
              access: { status: 'forbidden', message: 'Source returned HTTP 403', checkedAt: new Date().toISOString(), httpStatus: 403 } };
          }, { scope: { jobIds: [child.id] } });
          await retryJob({ id: 'integration-admin', role: 'admin' }, request.id, 'Продолжить независимые запросы компаний после отказа страницы проекта');
          await runCollectionJob(request.id);
          const resumed = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
          assert.equal(resumed.status, 'queued');
          const saved = z.object({ targetIndex: z.number(), targets: z.array(z.unknown()) }).parse(resumed.result);
          assert.equal(saved.targetIndex, 1); assert.equal(saved.targets.length, 5);
          const before = inputs.length;
          await runCollectionJob(child.id);
          const added = inputs.slice(before);
          assert.equal(added.length, 4);
          assert.ok(added.every(input => !input.target?.projectId && input.target?.companyId && input.url === undefined));
          assert.deepEqual(added.flatMap(input => input.target!.bins!).sort(), companies.flatMap(company => company.legalEntities.map(entity => entity.bin)).sort());
        });
        const beforeLate = inputs.length;
        const extra = structuredClone(companies[0]!);
        extra.id = `company-web-check-late-${request.id}`;
        extra.legalEntities[0]!.id = `${extra.id}-legal`; extra.legalEntities[0]!.bin = '740000000009';
        extra.relations[0]!.legalEntityId = extra.legalEntities[0]!.id;
        await mutateState(state => {
          state.companies.push(extra);
          const project = state.projects.find(project => project.id === projectId)!;
          project.participants.push({ ...project.participants[0]!, id: 'participant-web-late', role: 'mentioned',
            bin: extra.legalEntities[0]!.bin, legalEntityId: extra.legalEntities[0]!.id });
        }, { scope: { projectIds: [projectId] } });
        await retryJob({ id: 'integration-admin', role: 'admin' }, request.id, 'Явное продолжение того же исследования по позднему БИН');
        await runCollectionJob(request.id);
        assert.equal((await readResearchRequest(request.id))!.finishedAt, null);
        const resumed = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
        assert.equal(resumed.status, 'queued');
        assert.equal(z.object({ targetIndex: z.number() }).parse(resumed.result).targetIndex, 5);
        await runCollectionJob(child.id);
        assert.equal(inputs.length, beforeLate + 1, 'Only the newly confirmed company is searched after explicit resume');
        assert.equal(inputs.at(-1)!.target!.companyId, extra.id);
        assert.equal((await getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rowCount, 1);
      } finally {
        await mutateState(state => {
          for (const id of sourceIds) {
            const existing = state.sources.find(item => item.id === id);
            const original = originals.find(item => item.id === id);
            if (existing && original) Object.assign(existing, original);
            else if (existing) { existing.enabled = false; existing.discoveryEnabled = false; }
          }
        }, { scope: { sourceIds } });
      }
    });
  } finally {
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end(); await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
  }
});
