import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import type { NormalizedSourceRecord, SourceTarget } from '../../connectors/src/types.js';
import { createSources } from '../../domain/src/sources.js';
import { createRegions } from '../../domain/src/demo.js';
import { pdfFixture } from '../../connectors/src/test-support/pdf.js';
import { capturePublicDocumentPermission } from '../../connectors/src/public-documents.js';

function document(sourceId: string, externalId: string, text: string, metadata: Record<string, unknown>): NormalizedSourceRecord {
  const hash = createHash('sha256').update(text).digest('hex');
  return { sourceId, externalId, url: `https://example.test/${externalId}`, title: 'Искусственный документ проверки прав', kind: 'document', fetchedAt: new Date().toISOString(), rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: 'permission-regression-1', text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: `page:1:text:0-${text.length}` }] }], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata, warnings: [] };
}

test('collection permissions survive storage, direct analysis and changed public display rights', { skip: process.env.SAQ_PERMISSIONS_INTEGRATION !== '1', timeout: 60_000 }, async t => {
  const originalEnvironment = { ...process.env };
  const databaseName = `saq_permissions_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-permissions-'));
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
    // Test initialization boundary: storage captures STORAGE_DIR at module import.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase: close } = await import('./client.js');
    const { mutateState } = await import('./state.js');
    const { ingestSourceRecord, saveMaterialExtraction } = await import('./ingest.js');
    const { analysisRepository } = await import('./analysis-repository.js');
    const { getMaterial, getPublicMaterialFile, getProject } = await import('./service.js');
    closeDatabase = close;
    await migrate();
    await mutateState(state => {
      state.regions.push(...createRegions());
      state.sources.push(...createSources().map(source => ({ ...source, coverage: [], config: { ...source.config, publicDisplay: true, aiUse: true } })));
    }, { forceDatabase: true });

    for (const sourceId of ['google-ads', 'meta-ads', 'telegram-web', 'official-page']) await t.test(`${sourceId}: denied text cannot be queued or read for direct analysis`, async () => {
      const normalized = document(sourceId, `denied-${sourceId}`, 'Этот искусственный текст запрещено передавать модели.', { aiUsePermitted: false });
      const result = await ingestSourceRecord({ normalized, immediateAnalysis: true });
      assert.equal(result.analysisJobId, null);
      await assert.rejects(analysisRepository.readAnalysisContext({ type: 'material', id: result.materialId }, [result.sourceVersionId]), /ИИ|разреш|доступ/);
      const reextracted = await saveMaterialExtraction({ materialId: result.materialId, sourceVersionId: result.sourceVersionId, extraction: { status: 'ready', text: normalized.text, pages: normalized.pages, needsOcrPages: [], language: 'ru', parserVersion: 'permission-reextraction-2', warnings: [] } });
      assert.equal(reextracted.analysisJobId, null);
      const jobs = await getPool().query('SELECT id FROM jobs WHERE subject_id=$1 AND kind=\'analysis\'', [result.materialId]);
      assert.equal(jobs.rowCount, 0);
    });

    await t.test('a current source revocation blocks an already collected permitted advertisement', async () => {
      const normalized = document('google-ads', 'formerly-permitted', 'Разрешенный искусственный рекламный текст.', { aiUsePermitted: true });
      const result = await ingestSourceRecord({ normalized, immediateAnalysis: true });
      assert.ok(result.analysisJobId);
      const subject = { type: 'material' as const, id: result.materialId };
      const context = await analysisRepository.readAnalysisContext(subject, [result.sourceVersionId]);
      assert.equal(context.evidence[0]?.text, normalized.text);
      await mutateState(state => { state.sources.find(source => source.id === 'google-ads')!.config.aiUse = false; }, { scope: { sourceIds: ['google-ads'] } });
      await assert.rejects(analysisRepository.readAnalysisContext(subject, [result.sourceVersionId]), /ИИ|разреш|доступ/);
    });

    await t.test('a new private capture never appears through a previously public material', async () => {
      const publicDocument = document('official-page', 'display-change', 'Первоначальная открытая искусственная запись.', {});
      const first = await ingestSourceRecord({ normalized: publicDocument });
      await mutateState(state => { state.sources.find(source => source.id === 'official-page')!.config.publicDisplay = false; }, { scope: { sourceIds: ['official-page'] } });
      const privateDocument = document('official-page', 'display-change', 'Поздняя закрытая искусственная запись, не для публикации.', { publicDisplayPermitted: false });
      const second = await ingestSourceRecord({ normalized: privateDocument });
      assert.equal(second.materialId, first.materialId);
      const material = await getMaterial(second.materialId);
      assert.ok(material);
      const publicVersion = material.versions.find(version => version.sourceVersionId === first.sourceVersionId)!;
      const privateVersion = material.versions.find(version => version.sourceVersionId === second.sourceVersionId)!;
      assert.equal(publicVersion.text, publicDocument.text);
      assert.equal(privateVersion.text, '');
      assert.deepEqual(privateVersion.fragments, []);
      assert.deepEqual(privateVersion.terms, []);
      assert.equal(privateVersion.publicFileAvailable, false);
      assert.equal(await getPublicMaterialFile(material.id, privateVersion.id), null);
      const reextracted = await saveMaterialExtraction({ materialId: second.materialId, sourceVersionId: second.sourceVersionId, extraction: { status: 'ready', text: privateDocument.text, pages: privateDocument.pages, needsOcrPages: [], language: 'ru', parserVersion: 'private-reextraction-2', warnings: [] } });
      const after = await getMaterial(second.materialId);
      const reextractedVersion = after!.versions.find(version => version.id === reextracted.materialVersionId)!;
      assert.equal(reextractedVersion.text, '');
      assert.deepEqual(reextractedVersion.fragments, []);
      assert.equal(await getPublicMaterialFile(second.materialId, reextractedVersion.id), null);
      const publicReextracted = await saveMaterialExtraction({ materialId: first.materialId, sourceVersionId: first.sourceVersionId, extraction: { status: 'ready', text: publicDocument.text, pages: publicDocument.pages, needsOcrPages: [], language: 'ru', parserVersion: 'public-reextraction-2', warnings: [] } });
      const retainedPublic = (await getMaterial(first.materialId))!.versions.find(version => version.id === publicReextracted.materialVersionId)!;
      assert.equal(retainedPublic.text, publicDocument.text);
      assert.equal(retainedPublic.fragments[0]?.text, publicDocument.text);
      const publicFile = await getPublicMaterialFile(first.materialId, retainedPublic.id);
      assert.ok(publicFile);
      assert.equal(Buffer.from(publicFile.bytes).toString('utf8'), publicDocument.text);
    });

    await t.test('a public official PDF is served by exact bytes and filename independently of HTML rights, with live source and city revocation', async () => {
      const native = { ...document('homeportal-detail', 'public-document-project', 'Искусственный ЖК документов', {}), kind: 'project' as const,
        project: { name: 'Искусственный ЖК документов', address: 'Искусственная улица, 15', stage: 'construction' as const, parts: [] } };
      const project = await ingestSourceRecord({ normalized: native, regionId: 'oskemen' });
      assert.ok(project.projectId);
      await mutateState(state => {
        const source = state.sources.find(source => source.id === 'gov-publications')!;
        source.enabled = true;
        source.config = { ...source.config, publicDisplay: false, publicFacts: false, publicQuotations: false };
      }, { scope: { sourceIds: ['gov-publications'] } });
      const normalized = document('gov-publications', 'official-public-pdf', 'Public construction notice.', {});
      normalized.url = 'https://www.gov.kz/uploads/public-construction-notice.pdf';
      const bytes = pdfFixture(normalized.text);
      normalized.rawHash = createHash('sha256').update(bytes).digest('hex');
      normalized.metadata = { requestedUrl: normalized.url, finalUrl: normalized.url, filename: 'Публичное уведомление.pdf',
        publicDisplayPermitted: false, target: { projectId: project.projectId } };
      const fetched = { body: bytes, url: normalized.url, requestedUrl: normalized.url, contentType: 'application/pdf', fetchedAt: normalized.fetchedAt, status: 200, headers: {} };
      normalized.metadata.publicDocument = capturePublicDocumentPermission(normalized, fetched);
      const saved = await ingestSourceRecord({ normalized, document: fetched, projectId: project.projectId });
      const material = (await getMaterial(saved.materialId))!;
      const version = material.versions.find(version => version.sourceVersionId === saved.sourceVersionId)!;
      assert.equal(version.publicFileAvailable, true);
      assert.equal(version.text, normalized.text);
      const original = (await getPublicMaterialFile(material.id, version.id))!;
      assert.equal(original.contentType, 'application/pdf');
      assert.equal(original.filename, 'Публичное уведомление.pdf');
      assert.deepEqual(Buffer.from(original.bytes), bytes);
      const refreshed = await ingestSourceRecord({ normalized: { ...normalized, metadata: { ...normalized.metadata, publicDocument: undefined } }, document: fetched, projectId: project.projectId });
      assert.equal((await getMaterial(refreshed.materialId))!.versions.find(item => item.id === version.id)!.publicFileAvailable, true);
      const extracted = await saveMaterialExtraction({ materialId: material.id, sourceVersionId: saved.sourceVersionId,
        extraction: { status: 'ready', text: normalized.text, pages: normalized.pages, needsOcrPages: [], language: 'unknown', parserVersion: 'document-reextraction-2', warnings: [] } });
      assert.equal((await getMaterial(material.id))!.versions.find(version => version.id === extracted.materialVersionId)!.text, normalized.text);
      await mutateState(state => { state.sources.find(source => source.id === 'gov-publications')!.config.publicDocuments = false; }, { scope: { sourceIds: ['gov-publications'] } });
      assert.equal(await getPublicMaterialFile(material.id, version.id), null);
      const revoked = (await getMaterial(material.id))!.versions.find(item => item.id === version.id)!;
      assert.equal(revoked.publicFileAvailable, false);
      assert.equal(revoked.text, '');
      assert.ok(revoked.metadata?.publicOriginalRestriction);
      await mutateState(state => {
        state.sources.find(source => source.id === 'gov-publications')!.config.publicDocuments = true;
        state.regions.find(region => region.id === 'oskemen')!.publicEnabled = false;
      }, { scope: { sourceIds: ['gov-publications'], regionIds: ['oskemen'] } });
      assert.equal(await getPublicMaterialFile(material.id, version.id), null);
      await mutateState(state => { state.regions.find(region => region.id === 'oskemen')!.publicEnabled = true; }, { scope: { regionIds: ['oskemen'] } });
      assert.deepEqual(Buffer.from((await getPublicMaterialFile(material.id, version.id))!.bytes), bytes);
    });

    await t.test('associated project sites need current independent native contacts without opening their HTML', async () => {
      const { HomeportalAdapter } = await import('../../connectors/src/adapters/homeportal.js');
      const { publicWebSearchAdapter } = await import('../../connectors/src/adapters/public-web.js');
      const { loadTargetWebPresence } = await import('./web-presence.js');
      await mutateState(state => {
        state.sources.find(source => source.id === 'homeportal-detail')!.enabled = true;
        const web = state.sources.find(source => source.id === 'public-web-search')!;
        web.enabled = true; web.config.publicDisplay = false; web.config.publicFacts = false;
      },{ scope: { sourceIds: ['homeportal-detail','public-web-search'] } });
      const nativeUrl = 'https://api.homeportal.kz/api/v1/objects-detail/900001';
      const fetchedAt = new Date().toISOString();
      const access = { status: 'available' as const,message: 'Synthetic native capture',checkedAt: fetchedAt,httpStatus: 200 };
      const nativeDocument = { url: nativeUrl,requestedUrl: nativeUrl,contentType: 'application/json',status: 200,fetchedAt,headers: {},
        body: Buffer.from(JSON.stringify({ data: { basicData: { name: 'Cedar Meadow',address: 'ул. Искусственная, 20',
          city: { id: 73,name_ru: 'Усть-Каменогорск',name_kz: 'Өскемен' },region: { id: 16 },developerData: { phone: '+7 (700) 000-00-00' } } } })) };
      const native = await new HomeportalAdapter('homeportal-detail').normalize({ access,record: { externalId: '900001',url: nativeUrl,kind: 'project' },document: nativeDocument });
      assert.equal(native.text.includes('77000000000'),false);
      const anchor = await ingestSourceRecord({ normalized: native,document: nativeDocument,regionId: 'oskemen' });
      const project = (await getProject(anchor.projectId!))!;
      const target: SourceTarget = { projectId: project.id,projectName: project.name,city: project.city,address: project.address };
      const siteUrl = 'https://builder.example.org/projects/cedar-meadow';
      const siteDocument = { url: siteUrl,requestedUrl: siteUrl,contentType: 'text/html',status: 200,fetchedAt,headers: {},
        body: Buffer.from('<html><head><title>Cedar Meadow</title></head><body><main><h1>Cedar Meadow</h1><p>Усть-Каменогорск, ул. Искусственная, 20</p><a href="https://wa.me/77000000000">Contact</a></main></body></html>') };
      const site = await publicWebSearchAdapter.normalize({ access,record: { externalId: siteUrl,url: siteUrl,kind: 'project',data: { target } },document: siteDocument });
      const saved = await ingestSourceRecord({ normalized: site,document: siteDocument,target });
      assert.deepEqual((await loadTargetWebPresence(target)).domains,['builder.example.org']);
      const publicSite = (await getMaterial(saved.materialId))!;
      assert.equal(publicSite.versions.find(version => version.id === publicSite.currentVersionId)!.publicFileAvailable,false);
      await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.enabled = false; },{ scope: { sourceIds: ['homeportal-detail'] } });
      assert.deepEqual((await loadTargetWebPresence(target)).domains,[]);
      await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.enabled = true; },{ scope: { sourceIds: ['homeportal-detail'] } });
      assert.deepEqual((await loadTargetWebPresence(target)).domains,['builder.example.org']);
      await mutateState(state => { state.materials.find(material => material.id === anchor.materialId)!.links.forEach(link => { link.confirmed = false; }); },{ scope: { materialIds: [anchor.materialId] } });
      assert.deepEqual((await loadTargetWebPresence(target)).domains,[]);
      await mutateState(state => { state.materials.find(material => material.id === anchor.materialId)!.links.forEach(link => { link.confirmed = true; }); },{ scope: { materialIds: [anchor.materialId] } });
      await mutateState(state => { state.sources.find(source => source.id === 'public-web-search')!.enabled = false; },{ scope: { sourceIds: ['public-web-search'] } });
      assert.deepEqual((await loadTargetWebPresence(target)).domains,[]);
      await mutateState(state => { state.sources.find(source => source.id === 'public-web-search')!.enabled = true; },{ scope: { sourceIds: ['public-web-search'] } });
    });

    await t.test('project markers use current whole-project parcel evidence in either collection order and lose it on revocation', async () => {
      const polygon = { type: 'Polygon', coordinates: [[[82,49],[83,49],[83,50],[82,50],[82,49]]] };
      for (const order of [0,1]) {
        const externalId = `location-fixture-${order}`;
        const anchor: NormalizedSourceRecord = { ...document('homeportal-detail', externalId, `Искусственный ЖК географии ${order}`, { sourceCity: { id: 73 } }), kind: 'project',
          project: { name: `Искусственный ЖК географии ${order}`, address: 'Искусственная улица, 42', stage: 'construction', externalCityId: '73', parts: [] } };
        const created = await ingestSourceRecord({ normalized: anchor, regionId: 'oskemen' });
        const projectId = created.projectId!;
        assert.ok(projectId);
        const capture = (sourceId: string, id: string, text: string): NormalizedSourceRecord => ({
          ...document(sourceId, id, text, sourceId === 'homeportal-detail' ? { sourceCity: { id: 73 } } : {}),
          identity: { status: 'matched', subject: { type: 'project', id: projectId }, method: 'programmatic', evidence: [], reasons: ['Authored geometry fixture'] },
        });
        const home = capture('homeportal-detail', externalId, 'Исходная точка первичного источника вне участка');
        home.kind = 'project';
        home.geometries = [{ kind: 'project_point', geometry: { type: 'Point', coordinates: [84,48] }, crs: 'EPSG:4326', originalCrs: 'EPSG:4326',
          accuracy: 'source_reported', validation: 'valid', warnings: [], provenance: { sourceUrl: home.url, locator: 'json:locationData' } }];
        const krisha = capture('krisha-projects', `${externalId}-listing`, 'Точка подтверждённой карточки внутри участка');
        krisha.kind = 'project';
        krisha.geometries = [{ ...home.geometries[0]!, geometry: { type: 'Point', coordinates: [82.25,49.25] },
          provenance: { sourceUrl: krisha.url, locator: 'json:listing:point' } }];
        const parcel = capture('egkn', `${externalId}-parcel`, 'Точный официальный участок');
        parcel.kind = 'geometry';
        parcel.geometries = [{ kind: 'land_parcel', geometry: polygon, crs: 'EPSG:4326', originalCrs: 'EPSG:4326',
          accuracy: 'official', relation: 'confirmed', validation: 'valid', warnings: [], provenance: { sourceUrl: parcel.url, locator: 'geojson:geometry' } }];
        let parcelMaterialId = '';
        let krishaMaterialId = '';
        let hasKrisha = false;
        for (const normalized of order === 0 ? [home,parcel,krisha] : [parcel,krisha,home]) {
          const saved = await ingestSourceRecord({ normalized, projectId });
          if (normalized === parcel) parcelMaterialId = saved.materialId;
          if (normalized === krisha) { krishaMaterialId = saved.materialId; hasKrisha = true; }
          if (normalized === parcel && !hasKrisha) {
            const projected = (await getProject(projectId))!;
            assert.ok(projected.point && projected.point[0] > 82 && projected.point[0] < 83 && projected.point[1] > 49 && projected.point[1] < 50);
            assert.ok(projected.geometries.some(geometry => geometry.method.startsWith('postgis:ST_PointOnSurface:')));
          }
        }
        const projected = (await getProject(projectId))!;
        assert.deepEqual(projected.point, [82.25,49.25]);
        assert.deepEqual(projected.geometries.find(geometry => geometry.kind === 'land_parcel')!.geojson, polygon);
        assert.deepEqual(projected.geometries.find(geometry => geometry.sourceId === 'homeportal-detail')!.geojson.coordinates, [84,48], 'The conflicting source fact is not rewritten');
        await mutateState(state => {
          state.materials.find(material => material.id === parcelMaterialId)!.links.forEach(link => { link.partIds = ['different-body']; });
          state.materials.find(material => material.id === krishaMaterialId)!.links.forEach(link => { link.confirmed = false; });
        }, { scope: { materialIds: [parcelMaterialId,krishaMaterialId], projectIds: [projectId] } });
        const withdrawn = (await getProject(projectId))!;
        assert.deepEqual(withdrawn.point, [84,48], 'A parcel scoped to another body and a withdrawn listing cannot retain a trusted marker');
        assert.equal(withdrawn.geometries.some(geometry => geometry.method.startsWith('postgis:ST_PointOnSurface:')), false);
        const candidate = capture('egkn', `${externalId}-candidate`, 'Неподтверждённый участок не переносит метку');
        candidate.kind = 'geometry';
        candidate.geometries = [{ ...parcel.geometries[0]!, relation: 'candidate' }];
        await ingestSourceRecord({ normalized: candidate, projectId });
        assert.deepEqual((await getProject(projectId))!.point, [84,48]);
        await mutateState(state => { state.materials.find(material => material.id === parcelMaterialId)!.links.forEach(link => { link.partIds = []; link.confirmed = false; }); },
          { scope: { materialIds: [parcelMaterialId], projectIds: [projectId] } });
        assert.deepEqual((await getProject(projectId))!.point, [84,48]);
      }
      const wrongCity: NormalizedSourceRecord = { ...document('homeportal-detail', 'foreign-city-fixture', 'ЖК другого города', { sourceCity: { id: 99 } }), kind: 'project',
        project: { name: 'ЖК другого города', address: 'Другая улица, 1', stage: 'construction', externalCityId: '99', parts: [] } };
      assert.equal((await ingestSourceRecord({ normalized: wrongCity, regionId: 'oskemen' })).projectId, null, 'A selected city never overrides a conflicting native city ID');
    });
  } finally {
    await closeDatabase?.();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  }
});
