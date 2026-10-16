import assert from 'node:assert/strict';
import test from 'node:test';
import { withRiskE2e } from '../../../packages/db/src/test-support/risk-e2e-fixture.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import type { HttpResult } from '../../../packages/connectors/src/types.js';

const city = { id: 224, name: 'Усть-Каменогорск', alias: 'ust-kamenogorsk', type: 'city', hasComplexes: true };
const complexes = [
  { id: 810002, key: 102, value: 'Региональный Берег' },
  { id: 810001, key: 101, value: 'Региональный Сад' },
];

// Only transport is synthetic. Native indexes, card checks, scheduler, canonical intake,
// durable research planning, SQL and storage use production implementations.
test('bounded regional scheduler discovers projects without names, reuses native identities and starts ordinary research', {
  skip: process.env.SAQ_REGIONAL_DISCOVERY_INTEGRATION !== '1', timeout: 120_000,
}, async t => {
  await withRiskE2e('regional', ['krisha-projects'], async f => {
    const calls: string[] = [];
    t.mock.method(f.SafeHttpClient.prototype, 'request', async (url: string): Promise<HttpResult> => {
      calls.push(url);
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://krisha.kz');
      let body: string;
      let contentType = 'text/html';
      if (parsed.pathname === '/region/ajaxAutocomplete') { body = JSON.stringify([city]); contentType = 'application/json'; }
      else if (parsed.pathname === '/complex/ajaxGetComplexesList') { body = JSON.stringify(complexes); contentType = 'application/json'; }
      else {
        const row = parsed.pathname === '/complex/search'
          ? complexes.find(row => String(row.key) === parsed.searchParams.get('mapComplexId'))!
          : complexes.find(row => parsed.pathname.endsWith(`/${row.id}/`))!;
        assert.ok(row);
        const path = `/complex/show/${city.alias}/${row.id}/`;
        if (parsed.pathname === '/complex/search') body = `<script>window.data=${JSON.stringify({ search: { ids: [row.id] } })};</script>
          <div class="complex-cards--search"><div class="complex-card" data-complex-id="${row.id}" data-name="${row.value}" data-complex-region="${city.name}">
          <a class="complex-card__main-block" data-complex-id="${row.id}" href="${path}">ЖК</a></div></div>`;
        else body = `<link rel="canonical" href="https://krisha.kz${path}"><script>window.data=${JSON.stringify({ complex: {
          id: row.id, name: row.value, region: city.name, address: 'Усть-Каменогорск, ул. Синтетическая, 7', photos: [], layouts: [], layoutsPhotos: [],
        } })};</script>`;
      }
      const checkedAt = new Date().toISOString();
      return { access: { status: 'available', message: 'Synthetic native transport', checkedAt }, document: {
        url, requestedUrl: url, body: new TextEncoder().encode(body), contentType, fetchedAt: checkedAt, status: 200, headers: {},
      } };
    });
    await f.mutateState(state => {
      const source = state.sources.find(source => source.id === 'krisha-projects')!;
      source.config.regionalDiscoveryLimit = 1;
    }, { scope: { sourceIds: ['krisha-projects'] } });
    assert.equal((await f.getPool().query('SELECT id FROM projects')).rowCount, 0);
    const now = new Date();
    await f.worker.scheduleDueJobs(now);
    const scheduled = (await f.getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'regionalDiscovery'='true'")).rows;
    assert.equal(scheduled.length, 1);
    const regional = scheduled[0]!.payload;
    assert.equal(regional.regionId, 'oskemen');
    assert.equal(regional.payload.limit, 1);
    assert.equal(regional.payload.target, undefined);
    await f.runCollectionJob(regional.id);
    const fetch = (await f.getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='fetch'")).rows[0]!.payload;
    const saved = await f.runCollectionJob(fetch.id) as { projectId: string; materialId: string };
    assert.ok(saved.projectId);
    const project = await f.getProject(saved.projectId);
    assert.equal(project?.name, 'Региональный Сад');
    assert.equal(project?.cityId, 'oskemen');
    const requests = (await f.getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'operation'='research-request'")).rows;
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.payload.payload.projectId, saved.projectId);
    await f.runCollectionJob(requests[0]!.payload.id);
    assert.equal((await f.getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'operation'='research-source'")).rowCount, 1);
    const firstSource = (await f.readState({ sourceIds: ['krisha-projects'] })).sources.find(source => source.id === 'krisha-projects')!;
    assert.deepEqual(firstSource.config.regionalDiscoveryCursors, { oskemen: 'krisha:224:810001' });
    const repeat = await f.collectOnce({ sourceId: 'krisha-projects', regionId: 'oskemen', limit: 1 });
    assert.equal(repeat.discovered, 1);
    assert.equal((await f.getPool().query('SELECT id FROM projects WHERE redirected_to IS NULL')).rowCount, 1);
    assert.equal((await f.getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'operation'='research-request'")).rowCount, 1);
    const targeted = await f.collectOnce({ sourceId: 'krisha-projects', projectId: saved.projectId, limit: 1 });
    assert.equal(targeted.discovered, 1);
    assert.deepEqual(targeted.materials, [saved.materialId]);
    assert.ok(calls.length > 0);
    // No immediate pagination of the city: the saved cursor is for the next daily slot.
    assert.equal((await f.getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'regionalDiscovery'='true'")).rowCount, 1);
    await f.worker.scheduleDueJobs(now);
    assert.equal((await f.getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'regionalDiscovery'='true'")).rowCount, 1);
    await f.worker.scheduleDueJobs(new Date(now.getTime() + 24 * 3_600_000));
    const next = (await f.getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'regionalDiscovery'='true' AND id<>$1", [regional.id])).rows[0]!.payload;
    assert.equal(next.payload.cursor, 'krisha:224:810001');
    await f.runCollectionJob(next.id);
    const nextFetch = (await f.getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='fetch' AND payload->'payload'->>'discoveryJobId'=$1", [next.id])).rows[0]!.payload;
    const nextSaved = await f.runCollectionJob(nextFetch.id) as { projectId: string };
    assert.notEqual(nextSaved.projectId, saved.projectId);
    assert.equal((await f.getProject(nextSaved.projectId))?.name, 'Региональный Берег');
    await f.mutateState(state => { state.sources.find(source => source.id === 'krisha-projects')!.coverage[0]!.supported = false; }, { scope: { sourceIds: ['krisha-projects'] } });
    const before = calls.length;
    const denied = await f.collectOnce({ sourceId: 'krisha-projects', regionId: 'oskemen', limit: 1 });
    assert.equal(denied.access.status, 'no_coverage');
    assert.equal(calls.length, before);
    await f.mutateState(state => { state.sources.find(source => source.id === 'krisha-projects')!.coverage[0]!.supported = true; state.regions.find(region => region.id === 'oskemen')!.schedulesEnabled = false; }, { scope: { sourceIds: ['krisha-projects'], regionIds: ['oskemen'] } });
    const disabled = await f.collectOnce({ sourceId: 'krisha-projects', regionId: 'oskemen', limit: 1 });
    assert.equal(disabled.access.status, 'no_coverage');
    assert.equal(calls.length, before);
  });
});
