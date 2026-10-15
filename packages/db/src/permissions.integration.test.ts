import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { createSources } from '../../domain/src/sources.js';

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
    const { getMaterial, getPublicMaterialFile } = await import('./service.js');
    closeDatabase = close;
    await migrate();
    await mutateState(state => { state.sources.push(...createSources().map(source => ({ ...source, coverage: [], config: { ...source.config, publicDisplay: true, aiUse: true } }))); }, { forceDatabase: true });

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
  } finally {
    await closeDatabase?.();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  }
});
