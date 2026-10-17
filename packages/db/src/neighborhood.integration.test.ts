import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { neighborhoodAdapter, type NeighborhoodCapture, type NeighborhoodPlace } from '../../connectors/src/adapters/neighborhood.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import { createInternalAuthFixture } from './test-support/internal-auth-fixture.js';
import type { GET as NeighborhoodGET } from '../../../apps/web/app/api/projects/[projectId]/neighborhood/route.js';

const center: [number, number] = [82.619097, 49.917561];
const initialObservedAt = '2026-10-15T12:00:00.000Z';
const place: NeighborhoodPlace = { id: `neighborhood-state_schools-${'a'.repeat(24)}`, category: 'school', name: 'Государственная школа', address: 'Сатпаева 82',
  point: [82.62280297822622, 49.91731266593605], distanceMeters: 0, sourceUrl: 'https://data.egov.kz/datasets/view?index=state_schools',
  sourceName: 'data.egov.kz — государственные школы', sourceUpdatedAt: '2024-04-26T21:31:56.797Z', observedAt: initialObservedAt,
  details: { 'Учащихся': 722, 'Профиль обучения': 'ОСО', 'Город': 'Оскемен', director: 'PRIVATE DIRECTOR', email: 'private@example.kz' } };

function document(projectId: string, revision: string, places: NeighborhoodPlace[] | null, observedAt = initialObservedAt): NormalizedSourceRecord {
  const neighborhood: NeighborhoodCapture = { schemaVersion: 1, relation: 'project_surroundings', projectIdentityClaim: false, projectId, city: 'Оскемен', center, radiusMeters: 2000,
    category: 'school', status: 'available', observedAt, places: places ?? [], coverageComplete: false, limitations: [], datasets: [{ datasetId: 'state_schools', sourceName: 'data.egov.kz — государственные школы',
      selectedVersion: 'v1', latestPublishedVersion: 'v1', metadataUrl: 'https://data.egov.kz/meta/state_schools/v1', versionCatalogueUrl: 'https://data.egov.kz/datasets/view?index=state_schools', sourceModifiedAt: '2024-04-26T21:31:56.797Z', sourceAsOf: null, staleSnapshot: false,
      status: 'available', accessStatus: 'available', message: 'Ограниченная городом публикация', returnedRows: places?.length ?? 0, relevantRows: places?.length ?? 0, missingCoordinates: 0, truncated: false, queryUrls: ['https://data.egov.kz/api/v4/state_schools/v1?source=%7B%22size%22%3A100%7D'] }] };
  const text = `Искусственная проверка сохраненного окружения ${revision}`;
  const hash = createHash('sha256').update(JSON.stringify({ neighborhood, text, places })).digest('hex');
  const basis = 'https://data.egov.kz/meta/state_schools/v1 — институциональные факты изолированного теста';
  return { sourceId: 'neighborhood-data', externalId: `${projectId}:school`, url: place.sourceUrl, title: 'Школы: окружение ЖК', kind: 'official_notice', fetchedAt: observedAt,
    rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: 'neighborhood-sql-regression-1', text,
    pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: 'neighborhood:institutional-facts' }] }], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [],
    identity: { status: 'matched', subject: { type: 'project', id: projectId }, method: 'programmatic', evidence: [], reasons: ['Географическое окружение, не идентичность учреждения и ЖК'] },
    metadata: { ...(places === null ? {} : { neighborhood }), rawPublicDisplay: false, publicDisplayPermitted: false, publicFactsPermitted: true, publicFactsBasis: basis, publicProjection: { kind: 'facts', text, basis } }, warnings: [] };
}

/** Real SQL + ordinary ingestion, isolated from production and opt-in like the existing persistence regressions. */
test('saved neighborhood respects current versions, publication permission, geography and public project scope', { skip: process.env.SAQ_NEIGHBORHOOD_INTEGRATION !== '1', timeout: 60_000 }, async t => {
  const originalEnvironment = { ...process.env };
  const databaseName = `saq_neighborhood_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-neighborhood-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let created = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let cleanupAuth: (() => void) | undefined;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    const url = new URL(requireDatabaseUrl());
    url.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = url.href;
    process.env.DEMO_MODE = 'false';
    process.env.STORAGE_DIR = directory;
    delete process.env.REDIS_URL;
    const access = createInternalAuthFixture(directory);
    cleanupAuth = access.cleanup;
    // Test initialization boundary: storage captures STORAGE_DIR on import, so static imports would bind production storage.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase: close } = await import('./client.js');
    const { mutateState, readState } = await import('./state.js');
    const { ingestSourceRecord } = await import('./ingest.js');
    const { createProject } = await import('./service.js');
    const { readProjectNeighborhood } = await import('./neighborhood.js');
    const { mayAnalyzeMaterialVersion } = await import('./analysis-repository.js');
    // The real server route must load after the server-only resolution boundary, not through a static runtime import.
    const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
      return nextResolve(specifier, specifier === 'server-only' ? { ...context, conditions: [...context.conditions, 'react-server'] } : context);
    } });
    let GET: typeof NeighborhoodGET;
    try { ({ GET } = await import('../../../apps/web/app/api/projects/[projectId]/neighborhood/route.js')); }
    finally { hooks.deregister(); }
    closeDatabase = close;
    await migrate();
    await mutateState(state => {
      state.regions.push(...createRegions().map(region => ({ ...region, publicEnabled: region.id === 'vko' || region.id === 'oskemen' })));
      const template = createSources().find(source => source.id === 'official-page')!;
      state.sources.push({ ...template, id: 'neighborhood-data', adapterId: 'neighborhood-data', coverage: [], config: { ...template.config, publicDisplay: false, publicFacts: true, aiUse: false } });
    }, { forceDatabase: true });
    const project = await createProject({ id: 'neighborhood-test-analyst', role: 'analyst' }, { name: 'Искусственный объект проверки окружения', address: 'Изолированный тестовый адрес', regionId: 'vko', cityId: 'oskemen', reason: 'Изолированная проверка фактического окружения' });
    await mutateState(state => {
      const saved = state.projects.find(candidate => candidate.id === project.id)!;
      saved.point = center;
      saved.city = 'Оскемен';
    }, { scope: { projectIds: [project.id] } });
    const target = { projectId: project.id, city: 'Оскемен', point: center };
    const request = new Request(`${access.origin}/api/projects/${project.id}/neighborhood`, { headers: access.headers });
    const context = { params: Promise.resolve({ projectId: project.id }) };

    await t.test('anonymous and foreign-host requests cannot read saved neighborhood facts', async () => {
      for (const method of ['GET', 'HEAD']) {
        const anonymous = await GET(new Request(request.url, { method, headers: { host: access.host } }), context);
        assert.equal(anonymous.status, 401);
        assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await anonymous.json(), { error: 'unauthorized' });
      }
      const foreign = await GET(new Request(request.url, { headers: { ...access.headers, host: 'foreign.example.test', 'x-forwarded-host': access.host } }), context);
      assert.equal(foreign.status, 401);
    });

    await t.test('uncaptured public projects have no fabricated institutions and perform no collection', async () => {
      const before = (await getPool().query('SELECT count(*)::integer AS count FROM jobs')).rows[0]!.count;
      const result = await readProjectNeighborhood(project.id);
      assert.ok(result);
      assert.deepEqual(result.center, center);
      assert.equal(result.radiusMeters, 2000);
      assert.deepEqual(result.groups.map(group => group.status), ['not_collected', 'not_collected', 'not_collected']);
      assert.ok(result.groups.every(group => group.places.length === 0 && group.updatedAt === null));
      const response = await GET(request, context);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), result);
      assert.equal((await getPool().query('SELECT count(*)::integer AS count FROM jobs')).rows[0]!.count, before);
    });

    const originalProject = (await getPool().query('SELECT payload FROM projects WHERE id=$1', [project.id])).rows[0]!.payload;
    const normalized = document(project.id, 'first', [place]);
    const saved = await ingestSourceRecord({ normalized, target });
    await t.test('ordinary material snapshots expose only safe projections with recomputed distances and capture dates', async () => {
      const result = await readProjectNeighborhood(project.id);
      assert.ok(result);
      const school = result.groups.find(group => group.category === 'school')!;
      assert.equal(school.status, 'available');
      assert.equal(school.updatedAt, initialObservedAt);
      assert.equal(school.places[0]!.distanceMeters, 267);
      assert.equal(school.places[0]!.sourceUpdatedAt, '2024-04-26T21:31:56.797Z');
      assert.equal(school.places[0]!.observedAt, initialObservedAt);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE DIRECTOR|private@example|storageKey|private\//);
      const after = (await getPool().query('SELECT payload FROM projects WHERE id=$1', [project.id])).rows[0]!.payload;
      assert.deepEqual(after.point, originalProject.point);
      assert.deepEqual(after.geometries, originalProject.geometries);
      assert.deepEqual(after.deadlines, originalProject.deadlines);
      assert.deepEqual(after.participants, originalProject.participants);
      assert.equal(saved.analysisJobId, null);
      const response = await GET(request, context);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await response.json(), result);
    });

    await t.test('an unchanged source observation advances observedAt without inventing a source-modified date or content version', async () => {
      await ingestSourceRecord({ normalized: { ...normalized, fetchedAt: '2026-10-16T12:00:00.000Z' }, target });
      const result = await readProjectNeighborhood(project.id);
      const school = result!.groups.find(group => group.category === 'school')!;
      assert.equal(school.updatedAt, '2026-10-16T12:00:00.000Z');
      assert.equal(school.places[0]!.observedAt, '2026-10-16T12:00:00.000Z');
      assert.equal(school.places[0]!.sourceUpdatedAt, '2024-04-26T21:31:56.797Z');
      assert.equal((await getPool().query('SELECT count(*)::integer AS count FROM source_versions WHERE source_id=$1', ['neighborhood-data'])).rows[0]!.count, 1);
    });

    await t.test('a current empty capture replaces old places without deleting immutable history', async () => {
      await ingestSourceRecord({ normalized: document(project.id, 'current-empty', [], '2026-10-17T12:00:00.000Z'), target });
      const result = await readProjectNeighborhood(project.id);
      assert.equal(result!.groups[0]!.status, 'available');
      assert.deepEqual(result!.groups[0]!.places, []);
      const history = (await getPool().query('SELECT payload FROM material_versions WHERE material_id=$1 ORDER BY version', [saved.materialId])).rows;
      assert.equal(history.length, 2);
      assert.equal(history[0]!.payload.metadata.neighborhood.places.length, 1);
    });

    await t.test('missing current-version neighborhood never falls back to stale mutable material metadata', async () => {
      await ingestSourceRecord({ normalized: document(project.id, 'current-no-neighborhood', null, '2026-10-18T12:00:00.000Z'), target });
      const material = (await getPool().query('SELECT payload FROM materials WHERE id=$1', [saved.materialId])).rows[0]!.payload;
      assert.ok(material.metadata.neighborhood, 'Legacy mutable metadata deliberately retains the earlier capture');
      assert.equal((await readProjectNeighborhood(project.id))!.groups[0]!.status, 'not_collected');
    });

    await ingestSourceRecord({ normalized: document(project.id, 'restored', [place], '2026-10-19T12:00:00.000Z'), target });
    await t.test('current publication revocation and unconfirmed material links prevent publication', async () => {
      await mutateState(state => { state.sources.find(source => source.id === 'neighborhood-data')!.config.publicFacts = false; }, { scope: { sourceIds: ['neighborhood-data'] } });
      assert.equal((await readProjectNeighborhood(project.id))!.groups[0]!.status, 'not_collected');
      await mutateState(state => { state.sources.find(source => source.id === 'neighborhood-data')!.config.publicFacts = true; }, { scope: { sourceIds: ['neighborhood-data'] } });
      await getPool().query('UPDATE material_links SET confirmed=false WHERE material_id=$1', [saved.materialId]);
      assert.equal((await readProjectNeighborhood(project.id))!.groups[0]!.status, 'not_collected');
      await getPool().query('UPDATE material_links SET confirmed=true WHERE material_id=$1', [saved.materialId]);
    });

    await t.test('public parent region, public city, confirmed identity and nonsynthetic production scope are required', async () => {
      for (const regionId of ['vko', 'oskemen']) {
        await mutateState(state => { state.regions.find(region => region.id === regionId)!.publicEnabled = false; }, { scope: { regionIds: [regionId] } });
        assert.equal(await readProjectNeighborhood(project.id), null);
        assert.equal((await GET(request, context)).status, 404);
        await mutateState(state => { state.regions.find(region => region.id === regionId)!.publicEnabled = true; }, { scope: { regionIds: [regionId] } });
      }
      await mutateState(state => { state.projects.find(candidate => candidate.id === project.id)!.identityStatus = 'needs_review'; }, { scope: { projectIds: [project.id] } });
      assert.equal(await readProjectNeighborhood(project.id), null);
      assert.equal((await GET(request, context)).status, 404);
      await mutateState(state => { const saved = state.projects.find(candidate => candidate.id === project.id)!; saved.identityStatus = 'confirmed'; saved.synthetic = true; }, { scope: { projectIds: [project.id] } });
      assert.equal(await readProjectNeighborhood(project.id), null);
      assert.equal((await GET(request, context)).status, 404);
      await mutateState(state => { const saved = state.projects.find(candidate => candidate.id === project.id)!; saved.synthetic = false; saved.point = [82.7, 49.9]; }, { scope: { projectIds: [project.id] } });
      assert.equal((await readProjectNeighborhood(project.id))!.groups[0]!.status, 'not_collected', 'A moved source point must not reuse a differently scoped capture');
    });

    await t.test('ordinary empty capture withdraws evidence and returning institutions restore analysis without overriding source denial', async () => {
      await mutateState(state => {
        state.projects.find(candidate => candidate.id === project.id)!.point = center;
        state.sources.find(source => source.id === 'neighborhood-data')!.config.aiUse = true;
      }, { forceDatabase: true });
      const normalize = async (places: NeighborhoodPlace[], observedAt: string) => {
        const capture = document(project.id, observedAt, places, observedAt).metadata.neighborhood as NeighborhoodCapture;
        for (const dataset of capture.datasets) dataset.queryUrls = [];
        const record = { externalId: `${project.id}:school`, url: place.sourceUrl, title: 'Школы: окружение ЖК', kind: 'official_notice' as const,
          document: { url: place.sourceUrl, requestedUrl: place.sourceUrl, contentType: 'application/json', fetchedAt: observedAt, status: 200, headers: {},
            body: new TextEncoder().encode(JSON.stringify(capture)) },
          data: { target, neighborhoodCapture: capture } };
        return neighborhoodAdapter.normalize(await neighborhoodAdapter.fetch(record));
      };
      const admitted = async () => {
        const state = await readState({ materialIds: [saved.materialId], sourceIds: ['neighborhood-data'] });
        const material = state.materials.find(candidate => candidate.id === saved.materialId)!;
        return mayAnalyzeMaterialVersion(state, material, material.versions.find(version => version.id === material.currentVersionId)!);
      };
      const historyBefore = (await getPool().query('SELECT count(*)::integer AS count FROM material_versions WHERE material_id=$1', [saved.materialId])).rows[0]!.count;
      await ingestSourceRecord({ normalized: await normalize([], '2026-10-20T12:00:00.000Z'), target });
      assert.equal(await admitted(), false);
      assert.equal((await readProjectNeighborhood(project.id))!.groups[0]!.status, 'not_collected');
      await ingestSourceRecord({ normalized: await normalize([place], '2026-10-21T12:00:00.000Z'), target });
      assert.equal(await admitted(), true);
      assert.equal((await readProjectNeighborhood(project.id))!.groups[0]!.places[0]!.distanceMeters, 267);
      assert.equal((await getPool().query('SELECT count(*)::integer AS count FROM material_versions WHERE material_id=$1', [saved.materialId])).rows[0]!.count, historyBefore + 2);
      await mutateState(state => { state.sources.find(source => source.id === 'neighborhood-data')!.config.aiUse = false; }, { forceDatabase: true });
      assert.equal(await admitted(), false);
    });
  } finally {
    cleanupAuth?.();
    await closeDatabase?.();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  }
});
