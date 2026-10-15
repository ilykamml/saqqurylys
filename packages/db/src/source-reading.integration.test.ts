import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { extractDocument } from '../../connectors/src/extraction.js';
import type { FetchedDocument, NormalizedSourceRecord } from '../../connectors/src/types.js';
import type { Material } from '../../domain/src/index.js';
import { createSources } from '../../domain/src/sources.js';
import { recoveryLimits } from './test-support/recovery-fixture.js';

async function article(externalId: string, revision: string): Promise<{ normalized: NormalizedSourceRecord; document: FetchedDocument; quotation: string }> {
  const quotation = 'Искусственная редакция сообщила об обсуждении проекта и запросила позицию участников.';
  const paragraphs = [quotation, ...Array.from({ length: 16 }, (_, index) => `Эпизод ${index + 1}: редакция описала последовательность обсуждения вымышленного проекта. Представители сторон направили пояснения и предложили сверить сведения с документами. В публикации отделяются позиции участников от выводов журналиста; сами пояснения не заменяют независимой проверки.`),
    `Основание сообщения — ответ вымышленного городского управления на редакционный запрос. Позицию подрядчика объясняет представитель ТОО «Подрядчик ${revision}». Это атрибуция из конца статьи, которой нет в разрешенной публичной цитате.`,
    'Закрытые контакты для проверки фильтра: person@example.test, +7 777 123 45 67, ИИН 990101123456.'];
  const body = Buffer.from(`<html><head><title>Искусственная статья ${revision}</title></head><body><article>${paragraphs.map(text => `<p>${text}</p>`).join('')}</article></body></html>`, 'utf8');
  const url = `https://example.test/article/${externalId}`;
  const fetchedAt = new Date().toISOString();
  const extraction = await extractDocument({ bytes: body, mediaType: 'text/html', sourceUrl: url });
  const hash = createHash('sha256').update(extraction.text).digest('hex');
  const normalized: NormalizedSourceRecord = { sourceId: 'google-news', externalId, url, title: `Искусственная статья ${revision}`, kind: 'news', fetchedAt, rawHash: createHash('sha256').update(body).digest('hex'), significantHash: hash, normalizedHash: hash, parserVersion: extraction.parserVersion, text: extraction.text, pages: extraction.pages, extractionStatus: extraction.status, dates: [], participants: [], geometries: [], provenance: [],
    metadata: { aiUsePermitted: true, publicDisplayPermitted: false, rawPublicDisplay: false, publicFactsPermitted: false, eventAt: revision === 'А' ? '2026-09-01' : '2026-10-01', authors: [`Редакция ${revision}`], publicProjection: { kind: 'quotation', text: quotation, basis: 'Разрешенная короткая цитата искусственной статьи с указанием источника.' } }, warnings: [] };
  return { normalized, quotation, document: { body, url, requestedUrl: url, contentType: 'text/html; charset=utf-8', fetchedAt, status: 200, headers: {} } };
}

/** Real extractor, private storage and SQL; no runner echoes or manually supplied production article text. */
test('projected source keeps full private reading with immutable capture provenance and public quote only', { skip: process.env.SAQ_SOURCE_READING_INTEGRATION !== '1', timeout: 60_000 }, async t => {
  const originalEnvironment = { ...process.env };
  const databaseName = `saq_source_reading_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-source-reading-'));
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
    // Module-loading boundary: LocalStorage captures STORAGE_DIR, so imports must follow disposable environment setup.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase: close } = await import('./client.js');
    const { mutateState } = await import('./state.js');
    const { ingestSourceRecord, saveMaterialExtraction, recordSourceAccess } = await import('./ingest.js');
    const { analysisRepository } = await import('./analysis-repository.js');
    const { loadSourceReading } = await import('./analysis-input.js');
    const { getMaterial, getPublicMaterialFile } = await import('./service.js');
    const { prepareAnalysis } = await import('../../../apps/analysis/src/preprocess.js');
    const { storage } = await import('./storage.js');
    closeDatabase = close;
    await migrate();
    await mutateState(state => {
      const source = createSources().find(source => source.id === 'google-news')!;
      delete source.config.aiUse;
      state.sources.push({ ...source, coverage: [] });
    }, { forceDatabase: true });
    const firstArticle = await article('persisted-article', 'А');
    assert.ok(firstArticle.normalized.text.length >= 3530);
    assert.ok(firstArticle.quotation.length < firstArticle.normalized.text.length * 0.2);
    const legacy = await ingestSourceRecord(firstArticle);
    const subject = { type: 'material' as const, id: legacy.materialId };
    const legacyContext = await analysisRepository.readAnalysisContext(subject);
    assert.deepEqual(legacyContext.readingContexts, []);
    assert.deepEqual(legacyContext.evidence.map(fragment => fragment.text), [firstArticle.quotation]);
    const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
    const originalVersion = structuredClone(before.versions[0]!);
    const sourceVersionBefore = (await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [legacy.sourceVersionId])).rows;
    await mutateState(state => { state.sources.find(source => source.id === 'google-news')!.config.aiUse = true; }, { scope: { sourceIds: ['google-news'] } });
    const reprocessed = await ingestSourceRecord({ ...firstArticle, immediateAnalysis: true });
    assert.equal(reprocessed.materialId, legacy.materialId);
    assert.equal(reprocessed.sourceVersionId, legacy.sourceVersionId);
    assert.equal(reprocessed.changed, false);
    assert.equal(reprocessed.extractionChanged, true);
    assert.ok(reprocessed.analysisJobId);
    assert.notEqual(reprocessed.analysisJobId, legacy.analysisJobId);
    assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [legacy.sourceVersionId])).rows, sourceVersionBefore);
    const context = await analysisRepository.readAnalysisContext(subject);
    const reading = context.readingContexts[0]!;
    assert.equal(reading.text, firstArticle.normalized.text);
    assert.equal(reading.sourceVersionId, legacy.sourceVersionId);
    assert.equal(reading.extractionVersion, firstArticle.normalized.parserVersion);
    assert.deepEqual(reading.authors, ['Редакция А']);
    assert.deepEqual(context.evidence.map(fragment => fragment.text), [firstArticle.quotation]);
    assert.notEqual(context.sourceVersions[0]!.contentHash, legacyContext.sourceVersions[0]!.contentHash);
    const prepared = prepareAnalysis(context, recoveryLimits);
    assert.equal(prepared.readingContexts[0]!.text.length, firstArticle.normalized.text.length);
    assert.equal(prepared.readingContexts[0]!.truncated, false);
    assert.ok(prepared.readingContexts[0]!.text.includes('ТОО «Подрядчик А»'));
    for (const secret of ['person@example.test', '+7 777 123 45 67', '990101123456']) assert.equal(prepared.readingContexts[0]!.text.includes(secret), false);
    assert.deepEqual(prepared.excerpts.map(fragment => fragment.text), [firstArticle.quotation]);
    const bounded = prepareAnalysis(context, { ...recoveryLimits, maxMaterialCharacters: firstArticle.quotation.length + 100 });
    assert.equal(bounded.readingContexts[0]!.text.length, 100);
    assert.equal(bounded.readingContexts[0]!.truncated, true);

    await t.test('a failed refresh records its observation without replacing the last readable capture', async () => {
      const checkedAt = new Date(Date.parse(firstArticle.document.fetchedAt) + 1_000).toISOString();
      await recordSourceAccess('google-news', { status: 'unavailable', checkedAt, httpStatus: 503, message: 'Publisher temporarily unavailable' }, { externalId: firstArticle.normalized.externalId });
      const observation = (await getPool().query<{ last_seen_at: Date; lastSeenAt: string; status: string; http_status: number; sourceVersionId: string | null }>(
        `SELECT r.last_seen_at, r.payload->>'lastSeenAt' AS "lastSeenAt", o.status, o.http_status, o.payload->>'sourceVersionId' AS "sourceVersionId"
         FROM source_records r JOIN fetch_observations o ON o.source_record_id=r.id
         WHERE r.source_id=$1 AND r.external_id=$2 ORDER BY o.observed_at DESC LIMIT 1`,
        ['google-news', firstArticle.normalized.externalId],
      )).rows[0]!;
      assert.equal(observation.last_seen_at.toISOString(), checkedAt);
      assert.equal(observation.lastSeenAt, checkedAt);
      assert.equal(observation.status, 'unavailable');
      assert.equal(observation.http_status, 503);
      assert.equal(observation.sourceVersionId, null);
      const afterFailure = await analysisRepository.readAnalysisContext(subject);
      assert.deepEqual(afterFailure.sourceVersions, context.sourceVersions);
      assert.deepEqual(afterFailure.readingContexts, context.readingContexts);
    });

    await t.test('public material and downloadable projection never expose original text, contacts or private storage pointers', async () => {
      const internal = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      assert.deepEqual(internal.versions[0], originalVersion);
      const api = (await getMaterial(legacy.materialId))!;
      assert.equal(api.rights, 'public');
      for (const version of api.versions) {
        assert.equal(version.text, firstArticle.quotation);
        assert.deepEqual(version.fragments.map(fragment => fragment.text), [firstArticle.quotation]);
        assert.equal(version.storageKey, null);
        assert.equal(version.metadata?.analysisInput, undefined);
        const file = (await getPublicMaterialFile(api.id, version.id))!;
        assert.equal(Buffer.from(file.bytes).toString('utf8'), firstArticle.quotation);
      }
      const serialized = JSON.stringify(api);
      for (const hidden of [firstArticle.normalized.text, 'ТОО «Подрядчик А»', 'person@example.test', '990101123456', 'private/']) assert.equal(serialized.includes(hidden), false);
      const current = internal.versions.find(version => version.id === internal.currentVersionId)!;
      assert.ok(current.metadata?.analysisInput);
      assert.equal(Buffer.from(await storage.get(current.storageKey!)).toString('utf8'), Buffer.from(firstArticle.document.body).toString('utf8'));
    });

    await t.test('historical article reading and attribution never switch to the current capture', async () => {
      const nextArticle = await article('persisted-article', 'Б');
      const next = await ingestSourceRecord(nextArticle);
      assert.notEqual(next.sourceVersionId, legacy.sourceVersionId);
      const historical = await analysisRepository.readAnalysisContext(subject, [legacy.sourceVersionId]);
      const current = await analysisRepository.readAnalysisContext(subject);
      assert.equal(historical.readingContexts[0]!.text, firstArticle.normalized.text);
      assert.deepEqual(historical.readingContexts[0]!.authors, ['Редакция А']);
      assert.equal(historical.materials[0]!.title, firstArticle.normalized.title);
      assert.equal(historical.sourceVersions[0]!.eventAt, '2026-09-01');
      assert.equal(current.readingContexts[0]!.text, nextArticle.normalized.text);
      assert.deepEqual(current.readingContexts[0]!.authors, ['Редакция Б']);
      assert.equal(current.sourceVersions[0]!.eventAt, '2026-10-01');
      const internal = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      const older = internal.versions.find(version => version.id === historical.readingContexts[0]!.materialVersionId)!;
      const newer = internal.versions.find(version => version.id === current.readingContexts[0]!.materialVersionId)!;
      await assert.rejects(loadSourceReading(internal.id, { ...older, metadata: { ...older.metadata, analysisInput: newer.metadata!.analysisInput } }, nextArticle.normalized.url), /не соответствует/);
      const olderInput = older.metadata!.analysisInput as Record<string, unknown>;
      await assert.rejects(loadSourceReading(internal.id, { ...older, metadata: { ...older.metadata, analysisInput: { ...olderInput, extractionVersion: 'unrelated-parser' } } }, firstArticle.normalized.url), /не соответствует/);
      const updatedExtraction = await saveMaterialExtraction({ materialId: internal.id, sourceVersionId: legacy.sourceVersionId, extraction: { status: 'ready', text: firstArticle.normalized.text, pages: firstArticle.normalized.pages, needsOcrPages: [], language: 'ru', parserVersion: 'article-reextraction-2', warnings: [] } });
      const selected = await analysisRepository.readAnalysisContext(subject, [legacy.sourceVersionId]);
      assert.equal(selected.readingContexts[0]!.extractionVersion, 'article-reextraction-2');
      assert.equal(selected.readingContexts[0]!.text, firstArticle.normalized.text);
      assert.equal((await getMaterial(internal.id))!.currentVersionId, newer.id);
      const reextractedPublic = (await getMaterial(internal.id))!.versions.find(version => version.id === updatedExtraction.materialVersionId)!;
      assert.equal(reextractedPublic.text, firstArticle.quotation);
      assert.deepEqual(reextractedPublic.fragments.map(fragment => fragment.text), [firstArticle.quotation]);
      assert.equal(Buffer.from((await getPublicMaterialFile(internal.id, updatedExtraction.materialVersionId))!.bytes).toString('utf8'), firstArticle.quotation);
    });

    await t.test('a retained replay reselects readable history without a new successful download or rewritten versions', async () => {
      const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      const previousVersions = structuredClone(before.versions);
      const sourceHistory = (await getPool().query('SELECT payload FROM source_versions WHERE source_record_id=(SELECT id FROM source_records WHERE material_id=$1) ORDER BY id', [legacy.materialId])).rows;
      const checkedAt = new Date(Date.now() + 60_000).toISOString();
      const replay = await ingestSourceRecord({ ...firstArticle, observation: {
        status: 'unavailable', checkedAt, httpStatus: 503, message: 'Publisher unavailable; replaying retained bytes, not a new download',
      } });
      assert.equal(replay.sourceVersionId, legacy.sourceVersionId);
      assert.equal(replay.changed, false);
      assert.equal(replay.extractionChanged, true);
      const selected = await analysisRepository.readAnalysisContext(subject);
      assert.equal(selected.readingContexts[0]!.text, firstArticle.normalized.text);
      assert.equal(selected.readingContexts[0]!.sourceVersionId, legacy.sourceVersionId);
      assert.deepEqual(selected.readingContexts[0]!.authors, ['Редакция А']);
      const after = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      assert.deepEqual(after.versions, previousVersions);
      const current = after.versions.find(version => version.id === after.currentVersionId)!;
      assert.equal(current.fetchedAt, firstArticle.document.fetchedAt);
      assert.equal(Buffer.from((await getPublicMaterialFile(after.id, current.id))!.bytes).toString('utf8'), firstArticle.quotation);
      assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE source_record_id=(SELECT id FROM source_records WHERE material_id=$1) ORDER BY id', [legacy.materialId])).rows, sourceHistory);
      const observation = (await getPool().query<{ status: string; source_version_id: string | null; raw_hash: string | null; observed_at: Date; http_status: number }>(
        `SELECT o.status,o.source_version_id,o.raw_hash,o.observed_at,o.http_status
         FROM fetch_observations o JOIN source_records r ON r.id=o.source_record_id
         WHERE r.material_id=$1 ORDER BY o.observed_at DESC LIMIT 1`, [legacy.materialId],
      )).rows[0]!;
      assert.equal(observation.status, 'unavailable');
      assert.equal(observation.http_status, 503);
      assert.equal(observation.source_version_id, null);
      assert.equal(observation.raw_hash, null);
      assert.equal(observation.observed_at.toISOString(), checkedAt);
    });

    await t.test('capture denial and current source revocation block full reading before a model can receive it', async () => {
      const deniedArticle = await article('denied-article', 'А');
      deniedArticle.normalized.metadata.aiUsePermitted = false;
      const denied = await ingestSourceRecord(deniedArticle);
      assert.equal(denied.analysisJobId, null);
      await assert.rejects(analysisRepository.readAnalysisContext({ type: 'material', id: denied.materialId }), /ИИ|разреш/);
      const deniedRow = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [denied.materialId])).rows[0]!.payload;
      assert.equal(deniedRow.versions[0]!.metadata?.analysisInput, undefined);
      await mutateState(state => { state.sources.find(source => source.id === 'google-news')!.config.aiUse = false; }, { scope: { sourceIds: ['google-news'] } });
      await assert.rejects(analysisRepository.readAnalysisContext(subject, [legacy.sourceVersionId]), /ИИ|разреш/);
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
