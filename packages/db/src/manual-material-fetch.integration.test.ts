import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import { queuedRecordSchema } from '../../../apps/collector/src/targets.js';

/** Real service/SQL producer contract; no collector transport, workers or model calls. */
test('manual URL import and material refresh retain the fetch record, own source and unambiguous project', {
  skip: process.env.SAQ_MANUAL_MATERIAL_FETCH_INTEGRATION !== '1', timeout: 60_000,
}, async () => {
  const environment = { ...process.env };
  const databaseName = `saq_manual_fetch_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-manual-fetch-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let created = false;
  let closeDatabase: (() => Promise<void>) | undefined;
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
    // Storage consumers must load after selecting the disposable environment.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase: close } = await import('./client.js');
    const { mutateState, readState } = await import('./state.js');
    const { addMaterial, createProject, requestRefresh } = await import('./service.js');
    closeDatabase = close;
    await migrate();
    assert.equal((await getPool().query('SELECT current_database() AS name')).rows[0].name, databaseName);
    const regions = createRegions();
    const city = regions.find(region => region.id === 'oskemen')!;
    await mutateState(state => {
      state.regions.push(...regions);
      state.sources.push(...createSources());
    }, { forceDatabase: true });
    const actor = { id: 'manual-fetch-regression', role: 'admin' as const };
    const project = await createProject(actor, { name: 'Synthetic manual URL project', address: 'Synthetic address, 1',
      regionId: city.parentId!, cityId: city.id, reason: 'Test manual URL import contract' });
    const otherProject = await createProject(actor, { name: 'Synthetic second project', address: 'Synthetic address, 2',
      regionId: city.parentId!, cityId: city.id, reason: 'Test ambiguous confirmed project links' });
    const material = await addMaterial(actor, { title: 'Synthetic official notice', kind: 'official_notice',
      url: 'https://www.gov.kz/org/example/press/news/details/1', sourceId: 'public-web-search', rights: 'metadata_only',
      subject: { type: 'project', id: project.id }, reason: 'Test normal URL-only material import' });
    const subject = { type: 'material' as const, id: material.id };
    const imported = await readState({ materialIds: [material.id] });
    const record = imported.records.find(value => value.materialId === material.id)!;
    const initial = imported.jobs.find(job => job.kind === 'fetch' && job.subject?.id === material.id)!;
    assert.ok(record);
    assert.ok(initial);
    assert.equal(queuedRecordSchema.parse(initial.payload.record).url, record.url);
    assert.equal(initial.payload.materialId, material.id);
    assert.equal(initial.payload.recordId, record.id);
    assert.equal(initial.payload.projectId, project.id);
    const refreshed = await requestRefresh(actor, { kind: 'fetch', subject, sourceId: material.sourceId, reason: 'Test normal material fetch refresh' });
    const persisted = (await readState({ jobIds: [refreshed.id] })).jobs.find(job => job.id === refreshed.id)!;
    assert.deepEqual(queuedRecordSchema.parse(persisted.payload.record), { externalId: record.externalId, url: record.url });
    assert.equal(persisted.sourceId, material.sourceId);
    assert.equal(persisted.payload.materialId, material.id);
    assert.equal(persisted.payload.recordId, record.id);
    assert.equal(persisted.payload.projectId, project.id);
    assert.equal(persisted.payload.manual, true);
    assert.equal((await requestRefresh(actor, { kind: 'fetch', subject, reason: 'Own source can be inferred' })).sourceId, material.sourceId);
    await assert.rejects(requestRefresh(actor, { kind: 'fetch', subject, sourceId: 'krisha-projects', reason: 'Wrong source must not be substituted' }), /собственный источник/);
    await mutateState(state => {
      const current = state.materials.find(value => value.id === material.id)!;
      current.links.push({ ...structuredClone(current.links[0]!), id: randomUUID(), subject: { type: 'project', id: otherProject.id }, confirmed: false });
    }, { scope: { materialIds: [material.id] } });
    assert.equal((await requestRefresh(actor, { kind: 'fetch', subject, reason: 'Ignore an unconfirmed project link' })).payload.projectId, project.id);
    await mutateState(state => {
      state.materials.find(value => value.id === material.id)!.links[1]!.confirmed = true;
    }, { scope: { materialIds: [material.id] } });
    assert.equal((await requestRefresh(actor, { kind: 'fetch', subject, reason: 'Do not guess between confirmed projects' })).payload.projectId, undefined);
    await mutateState(state => {
      state.materials.find(value => value.id === material.id)!.links.forEach(link => { link.confirmed = false; });
    }, { scope: { materialIds: [material.id] } });
    assert.equal((await requestRefresh(actor, { kind: 'fetch', subject, reason: 'Do not reuse a stale record project association' })).payload.projectId, undefined);
    assert.equal((await readState({ materialIds: [material.id] })).materials[0]!.rights, 'metadata_only');
  } finally {
    await closeDatabase?.();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
  }
});
