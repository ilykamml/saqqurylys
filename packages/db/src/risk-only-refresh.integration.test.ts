import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { HomeportalAdapter } from '../../connectors/src/adapters/homeportal.js';
import type { Material, Project } from '../../domain/src/index.js';
import { createSources } from '../../domain/src/sources.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Retained-only replay: owned SQL/storage, no workers, source transport or model runner. */
test('risk-only refresh corrects legacy catalogue R3 without rewriting history or scheduling models; default still queues overview', {
  skip: process.env.SAQ_RISK_ONLY_REFRESH_INTEGRATION !== '1', timeout: 60_000,
}, async t => {
  const environment = { ...process.env };
  const databaseName = `saq_risk_only_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-risk-only-'));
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
    // Initialization boundary: all storage consumers load after private environment selection.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase: close } = await import('./client.js');
    const { demoState, mutateState } = await import('./state.js');
    const { refreshProjectRisk } = await import('./analysis-repository.js');
    const { storage } = await import('./storage.js');
    closeDatabase = close;
    await migrate();
    assert.equal((await getPool().query('SELECT current_database() AS name')).rows[0].name, databaseName);
    const seed = demoState();
    const project = seed.projects.find(value => value.id === 'demo-arly')!;
    project.dataset = 'production'; project.synthetic = false; project.identityStatus = 'confirmed';
    project.participants = []; project.parts = []; project.companyId = null;
    project.overview = null; project.overviewInputFingerprint = 'stale-before-risk-only';
    project.deadlines = []; project.bases = []; project.geometries = []; project.timeline = [];
    const template = seed.materials.find(value => value.id === 'demo-material-3')!;
    const catalogue = structuredClone(template);
    const retain = (material: Material, id: string, sourceId: string, url: string, text: string, metadata: Record<string, unknown>, extractionVersion: string) => {
      material.id = id; material.sourceId = sourceId; material.url = url; material.dataset = 'production'; material.synthetic = false;
      material.metadata = metadata; material.rights = 'public'; material.report = { status: 'missing', lastError: null, report: null, history: [] };
      material.links = [{ ...template.links.find(link => link.subject.id === project.id)!, id: `${id}-link`, subject: { type: 'project', id: project.id }, legalEntityId: null, partIds: [], confirmed: true }];
      const version = structuredClone(template.versions[0]!);
      version.id = `${id}-v1`; version.sourceVersionId = `${id}-sv1`; version.text = text; version.metadata = metadata;
      version.extractionVersion = extractionVersion; version.contentType = 'application/json';
      version.rawHash = createHash('sha256').update(text).digest('hex'); version.significantHash = version.rawHash;
      version.storageKey = null; version.publicStorageKey = null;
      version.fragments = [{ ...version.fragments[0]!, id: `${id}-e1`, materialId: id, sourceVersionId: version.sourceVersionId, extractionVersion, text, locator: 'normalized:text', public: true }];
      material.versions = [version]; material.currentVersionId = version.id;
    };
    retain(catalogue, 'retained-catalogue', 'krisha-projects', 'https://krisha.kz/complex/show/ust-kamenogorsk/retained-catalogue/',
      JSON.stringify({ name: project.name, stateText: 'Строящийся' }), { publicTextOnly: true, nativeIdentityVerified: true, sourceReported: { stateText: 'Строящийся' } }, 'krisha-native-fixture-1');
    catalogue.kind = 'advertisement'; // Deliberate historical misclassification, never rewritten by the refresh.
    const homeportal = await new HomeportalAdapter('homeportal-search').normalize({
      access: { status: 'available', checkedAt: catalogue.versions[0]!.fetchedAt, message: 'Retained synthetic fixture' },
      record: { externalId: '1505', url: 'https://homeportal.kz/ru/projects/1505', kind: 'project' },
      document: { url: 'https://api.homeportal.kz/api/v1/objects-detail/1505', requestedUrl: 'https://api.homeportal.kz/api/v1/objects-detail/1505',
        contentType: 'application/json', fetchedAt: catalogue.versions[0]!.fetchedAt, status: 200, headers: {},
        body: new TextEncoder().encode(JSON.stringify({ success: true, data: { basicData: { name: project.name, address: project.address, act_date: '' } } })) },
    });
    const khc = structuredClone(template);
    retain(khc, 'retained-khc', 'homeportal-search', homeportal.url, homeportal.text, homeportal.metadata, homeportal.parserVersion);
    khc.kind = 'official_notice';
    project.materialIds = [catalogue.id, khc.id];
    const oldReport = project.report.report!;
    oldReport.dataset = 'production';
    assert.equal(project.score, 10);
    assert.equal(project.risk?.factors.find(factor => factor.code === 'R3')?.state, 'confirmed');
    const citation = catalogue.versions[0]!.fragments[0]!;
    const retainedSources = await Promise.all([catalogue, khc].map(async material => {
      const version = material.versions[0]!;
      const original = seed.sourceVersions.find(source => source.id === template.versions[0]!.sourceVersionId)!;
      const raw = Buffer.from(version.text);
      const saved = await storage.put(raw, 'private');
      version.storageKey = saved.key;
      return { material, version, source: { ...original, id: version.sourceVersionId, sourceRecordId: `${material.id}-record`, sourceId: material.sourceId,
        externalId: material.id, url: material.url!, rawHash: version.rawHash, significantHash: version.significantHash, normalizedHash: version.significantHash,
        storageKey: saved.key, publicStorageKey: null, byteLength: raw.length, contentType: version.contentType, metadata: version.metadata ?? {} } };
    }));
    await mutateState(state => {
      state.regions.push(...seed.regions);
      state.sources.push(...createSources().filter(source => ['krisha-projects', 'homeportal-search'].includes(source.id))
        .map(source => ({ ...source, config: { ...source.config, aiUse: true, publicDisplay: true } })));
      state.projects.push(project); state.materials.push(catalogue, khc); state.reportArchive.push(oldReport);
      for (const { material, version, source } of retainedSources) {
        state.records.push({ id: source.sourceRecordId, sourceId: material.sourceId, externalId: material.id, url: material.url!, projectId: project.id,
          materialId: material.id, firstSeenAt: version.fetchedAt, lastSeenAt: version.fetchedAt, lastSuccessfulCheckAt: version.fetchedAt, metadata: {} });
        state.sourceVersions.push(source);
      }
      state.riskFacts.push({ id: 'retained-old-R3', subject: { type: 'material', id: catalogue.id }, sourceVersionIds: [citation.sourceVersionId],
        fact: { factor: 'R3', state: 'confirmed', verifiedBy: 'human', criterion: 'Legacy catalogue interpretation', explanation: 'Historical interpretation retained verbatim',
          scope: { projectId: project.id, partIds: [], companyBins: [] }, evidence: [{ evidenceId: citation.id, sourceVersionId: citation.sourceVersionId, start: 0, end: citation.text.length, quote: citation.text }] } });
    }, { forceDatabase: true });
    const snapshot = async () => ({
      project: (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [project.id])).rows[0]!.payload,
      archives: (await getPool().query('SELECT id,payload FROM report_versions ORDER BY id')).rows,
      facts: (await getPool().query('SELECT id,payload FROM verified_risk_facts ORDER BY id')).rows,
      materials: (await getPool().query('SELECT id,payload FROM materials ORDER BY id')).rows,
      jobs: (await getPool().query('SELECT id,kind,payload FROM jobs ORDER BY id')).rows,
    });
    const before = await snapshot();
    assert.equal(before.jobs.length, 0);
    const result = await refreshProjectRisk(project.id, { enqueueOverview: false });
    const after = await snapshot();
    assert.equal(result.changed, true);
    assert.equal(after.project.score, 0);
    assert.equal(after.project.risk?.factors.find(factor => factor.code === 'R3')?.state, 'unknown');
    assert.equal(after.project.report.report?.body.riskAssessment?.score, 0);
    assert.notEqual(after.project.report.report?.id, before.project.report.report?.id);
    assert.equal(after.archives.length, before.archives.length + 1);
    assert.equal(hash(after.archives.filter(row => before.archives.some(old => old.id === row.id))), hash(before.archives));
    assert.equal(hash(after.facts), hash(before.facts));
    assert.equal(hash(after.materials), hash(before.materials));
    assert.deepEqual(after.jobs, before.jobs);
    assert.equal(after.project.overviewInputFingerprint, before.project.overviewInputFingerprint);
    assert.deepEqual(after.project.overview, before.project.overview);
    const repeated = await refreshProjectRisk(project.id, { enqueueOverview: false });
    assert.equal(repeated.changed, false);
    assert.equal((await snapshot()).jobs.length, 0);
    const normal = await refreshProjectRisk(project.id);
    const final = await snapshot();
    assert.equal(normal.changed, false, 'Default overview enqueue remains effective even when risk checkpoint is already current');
    assert.deepEqual(final.jobs.map(job => job.kind), ['project_overview']);
    assert.equal(hash(final.archives), hash(after.archives));
    t.diagnostic(JSON.stringify({ beforeScore: before.project.score, afterScore: after.project.score, oldArchivesHash: hash(before.archives),
      preservedOldArchivesHash: hash(after.archives.filter(row => before.archives.some(old => old.id === row.id))), retainedFactsHash: hash(after.facts),
      retainedMaterialsHash: hash(after.materials), riskOnlyJobs: after.jobs.length, defaultOverviewJobs: final.jobs.length, checkpointId: result.checkpointId }));
  } finally {
    await closeDatabase?.();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
  }
});
