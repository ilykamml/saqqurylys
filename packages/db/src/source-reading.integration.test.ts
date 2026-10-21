import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { ANALYSIS_VERSION, RULES_VERSION } from '../../analysis-contracts/src/types.js';
import type { AnalysisRunner } from '../../analysis-contracts/src/types.js';
import { articleReadingReference, resolveEvidenceSelections } from '../../../apps/analysis/src/evidence-references.js';
import { extractDocument } from '../../connectors/src/extraction.js';
import type { FetchedDocument, NormalizedSourceRecord } from '../../connectors/src/types.js';
import type { Material } from '../../domain/src/index.js';
import { createSources } from '../../domain/src/sources.js';
import { recordedResult, recoveryLimits } from './test-support/recovery-fixture.js';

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
    metadata: { aiUsePermitted: true, publicDisplayPermitted: false, rawPublicDisplay: false, publicFactsPermitted: false, eventAt: revision === 'А' ? '2026-09-01' : '2026-10-01',
      publisher: 'Искусственное тестовое издание', publisherArticleUrl: url, textOrigin: 'publisher_article', articleTextAvailable: true,
      authors: [`Редакция ${revision}`], publicProjection: { kind: 'quotation', text: quotation, sourceUrl: url, title: `Искусственная статья ${revision}`, authors: [`Редакция ${revision}`],
        basis: 'Разрешенная короткая цитата искусственной статьи с указанием источника.' } }, warnings: [] };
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
    const { mutateState, readState } = await import('./state.js');
    const { ingestSourceRecord, saveMaterialExtraction, recordSourceAccess } = await import('./ingest.js');
    const { analysisRepository, contextFromState } = await import('./analysis-repository.js');
    const { loadSourceReading } = await import('./analysis-input.js');
    const { getMaterial, getPublicMaterialFile, getPublicMaterialFileMetadata } = await import('./service.js');
    const { prepareAnalysis } = await import('../../../apps/analysis/src/preprocess.js');
    const { processAnalysisJob } = await import('../../../apps/analysis/src/pipeline.js');
    const { storage } = await import('./storage.js');
    closeDatabase = close;
    await migrate();
    await mutateState(state => {
      const source = createSources().find(source => source.id === 'google-news')!;
      delete source.config.aiUse;
      state.sources.push({ ...source, coverage: [] });
    }, { forceDatabase: true });
    const firstArticle = await article('persisted-article', 'А');
    assert.ok(firstArticle.quotation.length < firstArticle.normalized.text.length * 0.2);
    // Public projection creates a separate owner, not a rewrite of this private extraction.
    const privateArticle = { ...firstArticle, normalized: structuredClone(firstArticle.normalized) };
    delete privateArticle.normalized.metadata.publicProjection;
    const internalArticle = await article('private-only-article', 'Б');
    delete internalArticle.normalized.metadata.publicProjection;
    const privateCapture = await ingestSourceRecord(privateArticle);
    assert.equal((await ingestSourceRecord(privateArticle)).extractionChanged, false);
    const legacy = await ingestSourceRecord(firstArticle);
    assert.notEqual(legacy.materialId, privateCapture.materialId);
    assert.equal(legacy.sourceVersionId, privateCapture.sourceVersionId);
    const recordId = `record-${createHash('sha256').update(`production:google-news:${firstArticle.normalized.externalId}`).digest('hex').slice(0, 40)}`;
    assert.equal(privateCapture.materialId, `material-${createHash('sha256').update(recordId).digest('hex').slice(0, 32)}`);
    assert.equal(legacy.materialId, `material-${createHash('sha256').update(`${recordId}:public`).digest('hex').slice(0, 32)}`);
    assert.equal((await ingestSourceRecord(firstArticle)).extractionChanged, false);
    const subject = { type: 'material' as const, id: legacy.materialId };
    const legacyContext = await analysisRepository.readAnalysisContext(subject);
    assert.deepEqual(legacyContext.readingContexts, []);
    assert.deepEqual(legacyContext.evidence.map(fragment => fragment.text), [firstArticle.quotation]);
    const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
    assert.equal(before.originalPublicationId, privateCapture.materialId);
    const originalVersion = structuredClone(before.versions[0]!);
    const sourceVersionBefore = (await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [legacy.sourceVersionId])).rows;
    await mutateState(state => { state.sources.find(source => source.id === 'google-news')!.config.aiUse = true; }, { scope: { sourceIds: ['google-news'] } });
    const internalCapture = await ingestSourceRecord({ ...internalArticle, immediateAnalysis: true });
    assert.ok(internalCapture.analysisJobId);
    const internalContext = await analysisRepository.readAnalysisContext({ type: 'material', id: internalCapture.materialId });
    assert.equal(internalContext.readingContexts[0]!.text, internalArticle.normalized.text);
    assert.equal(internalContext.readingContexts[0]!.sourceVersionId, internalCapture.sourceVersionId);
    const internalStored = await getMaterial(internalCapture.materialId);
    assert.ok(internalStored);
    assert.equal(internalStored.rights, 'metadata_only');
    assert.ok(internalStored.versions.find(version => version.id === internalStored.currentVersionId)!.fragments.every(fragment => !fragment.public));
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

    await t.test('changed raw capture with unchanged source text gets its own immutable extraction', async () => {
      const original = await article('unchanged-text-new-capture', 'А');
      const first = await ingestSourceRecord({ ...original, immediateAnalysis: false });
      const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [first.materialId])).rows[0]!.payload;
      const firstVersion = structuredClone(before.versions.find(version => version.id === before.currentVersionId)!);
      const body = Buffer.concat([Buffer.from(original.document.body), Buffer.from('\n<!-- changed publisher shell, unchanged article -->')]);
      const rawHash = createHash('sha256').update(body).digest('hex');
      const fetchedAt = new Date(Date.parse(original.document.fetchedAt) + 1_000).toISOString();
      const refreshed = {
        normalized: { ...structuredClone(original.normalized), rawHash, fetchedAt },
        document: { ...original.document, body, fetchedAt },
        immediateAnalysis: false,
      };
      const second = await ingestSourceRecord(refreshed);
      assert.equal(second.materialId, first.materialId);
      assert.equal(second.sourceVersionId, first.sourceVersionId);
      assert.equal(second.changed, false);
      assert.equal(second.extractionChanged, true);
      const after = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [first.materialId])).rows[0]!.payload;
      const current = after.versions.find(version => version.id === after.currentVersionId)!;
      assert.equal(after.versions.length, before.versions.length + 1);
      assert.deepEqual(after.versions.find(version => version.id === firstVersion.id), firstVersion);
      assert.notEqual(current.id, firstVersion.id);
      assert.equal(current.sourceVersionId, firstVersion.sourceVersionId);
      assert.notEqual(current.extractionVersion, firstVersion.extractionVersion);
      const firstReading = firstVersion.metadata?.analysisInput as {extractionVersion:string};
      const currentReading = current.metadata?.analysisInput as {extractionVersion:string};
      assert.equal(currentReading.extractionVersion, firstReading.extractionVersion);
      assert.ok(current.extractionVersion.startsWith(`${currentReading.extractionVersion}:capture-1:${rawHash}:private-reading-1:`));
      assert.equal(current.significantHash, firstVersion.significantHash);
      assert.equal(current.rawHash, rawHash);
      assert.notEqual(current.rawHash, firstVersion.rawHash);
      assert.equal(current.fetchedAt, fetchedAt);
      assert.deepEqual(Buffer.from(await storage.get(current.storageKey!)), body);
      assert.equal((await ingestSourceRecord(refreshed)).extractionChanged, false);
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
        const expectedHash = createHash('sha256').update(firstArticle.quotation).digest('hex');
        assert.equal(Buffer.from(file.bytes).toString('utf8'), firstArticle.quotation);
        assert.equal(createHash('sha256').update(file.bytes).digest('hex'), expectedHash);
        assert.equal(file.contentType, 'text/plain; charset=utf-8');
        const descriptor = await getPublicMaterialFileMetadata(api.id, version.id);
        assert.equal(descriptor?.sha256, expectedHash);
        assert.equal(descriptor?.contentType, file.contentType);
      }
      const serialized = JSON.stringify(api);
      for (const hidden of [firstArticle.normalized.text, 'ТОО «Подрядчик А»', 'person@example.test', '990101123456', 'private/']) assert.equal(serialized.includes(hidden), false);
      const current = internal.versions.find(version => version.id === internal.currentVersionId)!;
      assert.ok(current.metadata?.analysisInput);
      assert.equal(Buffer.from(await storage.get(current.storageKey!)).toString('utf8'), Buffer.from(firstArticle.document.body).toString('utf8'));
    });

    await t.test('model-selected end-of-article quote persists before report citation without changing original capture or current version', async () => {
      const selectedQuote = 'Основание сообщения — ответ вымышленного городского управления на редакционный запрос. Позицию подрядчика объясняет представитель ТОО «Подрядчик А».';
      assert.ok(firstArticle.normalized.text.indexOf(selectedQuote) > 4_000);
      assert.equal(firstArticle.quotation.includes(selectedQuote), false);
      const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      const versionsBefore = structuredClone(before.versions);
      let calls = 0;
      let selectedEvidenceId = '';
      const runner: AnalysisRunner = { id: 'recorded-article-quotation', version: 'recorded-article-quotation-1',
        async run(_request, prepared, options) {
          calls++;
          const original = prepared.context.readingContexts[0]!;
          const citations = await resolveEvidenceSelections([{ readingReference: articleReadingReference(original), quote: selectedQuote }], prepared.context, options.selectArticleQuotations);
          selectedEvidenceId = citations[0]!.evidenceId;
          const saved = await getPool().query('SELECT id,source_version_id,text_content,public FROM evidence_fragments WHERE id=$1', [selectedEvidenceId]);
          assert.equal(saved.rows[0]!.text_content, selectedQuote);
          assert.equal(saved.rows[0]!.source_version_id, original.sourceVersionId);
          assert.equal(saved.rows[0]!.public, true);
          const result = recordedResult(prepared);
          result.narrative.findings[0]!.title = 'Тестовое издание приводит ответ городского управления и позицию подрядчика';
          result.narrative.findings[0]!.explanation = 'В конце сохранённой статьи названы основание сообщения и участник.';
          result.narrative.findings[0]!.evidence = citations;
          return result;
        } };
      const request = { jobId: `selected-quote-${randomUUID()}`, subject, sourceVersionIds: [legacy.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      const result = await processAnalysisJob(request, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(result.status, 'published');
      const after = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      assert.equal(after.currentVersionId, before.currentVersionId);
      assert.deepEqual(after.versions.slice(0, versionsBefore.length), versionsBefore);
      assert.equal(after.versions.length, versionsBefore.length + 1);
      const selected = after.versions.at(-1)!;
      assert.equal(selected.text, selectedQuote);
      assert.equal(selected.storageKey, null);
      assert.equal(selected.rawHash, firstArticle.normalized.rawHash);
      assert.equal(selected.significantHash, firstArticle.normalized.significantHash);
      const quotationLineage = selected.metadata?.publicQuotation;
      assert.ok(quotationLineage && typeof quotationLineage === 'object' && 'contentHash' in quotationLineage);
      assert.equal(quotationLineage.contentHash, reading.contentHash);
      assert.equal(selected.fragments[0]!.origin, 'article_quotation');
      assert.equal(selected.fragments[0]!.attribution!.publisher, 'Искусственное тестовое издание');
      assert.equal(selected.fragments[0]!.attribution!.sourceUrl, firstArticle.normalized.url);
      assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [legacy.sourceVersionId])).rows, sourceVersionBefore);
      const fresh = await analysisRepository.readAnalysisContext(subject);
      assert.deepEqual(fresh.sourceVersions, context.sourceVersions);
      assert.equal(fresh.readingContexts[0]!.text, firstArticle.normalized.text);
      assert.ok(fresh.evidence.some(fragment => fragment.id === selectedEvidenceId));
      const api = (await getMaterial(legacy.materialId))!;
      const publicVersion = api.versions.find(version => version.id === selected.id)!;
      assert.equal(publicVersion.text, selectedQuote);
      assert.equal(publicVersion.metadata?.publicQuotation, undefined);
      assert.equal(publicVersion.fragments[0]!.attribution!.publisher, 'Искусственное тестовое издание');
      const file = await getPublicMaterialFile(api.id, selected.id);
      assert.ok(file);
      const quoteBytes = Buffer.from(selectedQuote, 'utf8');
      const quoteHash = createHash('sha256').update(quoteBytes).digest('hex');
      assert.equal(Buffer.from(file.bytes).toString('utf8'), selectedQuote);
      assert.equal(createHash('sha256').update(file.bytes).digest('hex'), quoteHash);
      assert.equal(file.contentType, 'text/plain; charset=utf-8');
      assert.ok(file.filename && !/[\\/\u0000-\u001f\u007f]/u.test(file.filename));
      const descriptor = await getPublicMaterialFileMetadata(api.id, selected.id);
      assert.equal(descriptor?.sha256, quoteHash);
      assert.equal(descriptor?.storageKey, selected.publicStorageKey);
      assert.equal(descriptor?.contentType, file.contentType);
      const wrongCopy = await storage.put(Buffer.from('unapproved quotation object', 'utf8'), 'public');
      await assert.rejects(mutateState(state => {
        state.materials.find(material => material.id === legacy.materialId)!.versions.find(version => version.id === selected.id)!.publicStorageKey = wrongCopy.key;
      }, { scope: { materialIds: [legacy.materialId] } }));
      assert.equal(Buffer.from((await getPublicMaterialFile(api.id, selected.id))!.bytes).toString('utf8'), selectedQuote);
      const publicPath = join(directory, selected.publicStorageKey!);
      await writeFile(publicPath, Buffer.from('tampered public quotation', 'utf8'));
      try {
        await assert.rejects(getPublicMaterialFile(api.id, selected.id));
      } finally {
        await writeFile(publicPath, quoteBytes);
      }
      await rm(publicPath);
      try {
        await assert.rejects(getPublicMaterialFile(api.id, selected.id));
      } finally {
        await writeFile(publicPath, quoteBytes);
      }
      const originalFile = await getPublicMaterialFile(api.id, originalVersion.id, { id: 'source-reading-admin', role: 'admin' });
      assert.ok(originalFile);
      assert.equal(Buffer.from(originalFile.bytes).toString('utf8'), Buffer.from(firstArticle.document.body).toString('utf8'));
      assert.equal(createHash('sha256').update(originalFile.bytes).digest('hex'), originalVersion.rawHash);
      for (const hidden of [firstArticle.normalized.text, 'person@example.test', '+7 777 123 45 67', '990101123456', 'private/']) assert.equal(JSON.stringify(api).includes(hidden), false);
      const repeated = await processAnalysisJob({ ...request, jobId: `repeated-quote-${randomUUID()}` }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(repeated.status, 'already_published');
      assert.equal(calls, 1);
      if (result.status === 'published') {
        const body = (await getPool().query('SELECT analysis_body FROM report_versions WHERE id=$1', [result.reportId])).rows[0]!.analysis_body;
        assert.equal(body.findings[0].evidence[0].evidenceId, selectedEvidenceId);
        assert.equal(body.findings[0].evidence[0].quote, selectedQuote);
      }
      const excessQuotes = firstArticle.normalized.text.split(/\n\s*\n/u).filter(paragraph => /^Эпизод [123]:/u.test(paragraph));
      assert.equal(excessQuotes.length, 3);
      const overBudget: AnalysisRunner = { id: 'recorded-article-quotation-budget', version: 'recorded-article-quotation-budget-1',
        async run(_request, prepared, options) {
          const original = prepared.context.readingContexts[0]!;
          await resolveEvidenceSelections(excessQuotes.map(quote => ({ readingReference: articleReadingReference(original), quote })), prepared.context, options.selectArticleQuotations);
          return recordedResult(prepared);
        } };
      const rejected = await processAnalysisJob({ ...request, jobId: `over-budget-quote-${randomUUID()}` }, { repository: analysisRepository, runner: overBudget, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(rejected.status, 'failed');
      const unchanged = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      assert.deepEqual(unchanged.versions, after.versions);
      assert.equal(unchanged.currentVersionId, before.currentVersionId);
    });

    await t.test('listing reclassification refreshes existing material without leaking its private description', async () => {
      const listing = await article('listing-reclassification', 'А');
      const first = await ingestSourceRecord(listing);
      listing.normalized.kind = 'advertisement';
      listing.normalized.metadata.publicFactsPermitted = true;
      listing.normalized.metadata.saleListing = { sourceUrl: listing.normalized.url, price: { amount: 48_000_000, currency: 'KZT' }, description: listing.normalized.text, provenance: [{ sourceUrl: listing.normalized.url, locator: 'article', quote: listing.normalized.text }] };
      const refreshed = await ingestSourceRecord(listing);
      assert.equal(refreshed.materialId, first.materialId);
      assert.equal(refreshed.sourceVersionId, first.sourceVersionId);
      let api = (await getMaterial(first.materialId))!;
      assert.equal(api.kind, 'advertisement');
      assert.deepEqual(api.metadata.saleListing, { sourceUrl: listing.normalized.url, price: { amount: 48_000_000, currency: 'KZT' }, provenance: [] });
      listing.normalized.metadata.saleListing = { ...(listing.normalized.metadata.saleListing as object), description: listing.quotation };
      await ingestSourceRecord(listing);
      api = (await getMaterial(first.materialId))!;
      assert.equal((api.metadata.saleListing as { description: string }).description, listing.quotation);
      listing.normalized.metadata.publicFactsPermitted = false;
      await ingestSourceRecord(listing);
      assert.equal((await getMaterial(first.materialId))!.metadata.saleListing, undefined);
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
      assert.equal(selected.readingContexts[0]!.text, firstArticle.normalized.text);
      assert.equal(selected.evidence.some(fragment => fragment.origin === 'article_quotation'), false);
      const prepared = await contextFromState(await readState({ materialIds: [internal.id] }), subject, [legacy.sourceVersionId], undefined, historical.sourceVersions);
      assert.equal(prepared.readingContexts[0]!.materialVersionId, historical.readingContexts[0]!.materialVersionId,
        'Publication validation retains the exact prepared extraction when the same selected capture gains a newer extraction');
      assert.ok(prepared.evidence.some(fragment => historical.evidence.some(previous =>
        previous.id === fragment.id && previous.extractionVersion === fragment.extractionVersion)),
      'Citations from the prepared report remain resolvable; the publisher still compares against current fingerprint before publishing');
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

    await t.test('a private replay on the public successor owns its extraction without collisions, duplicates or history leaks', async () => {
      const materialIds = [privateCapture.materialId, legacy.materialId];
      const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      const capturesBefore = (await getPool().query('SELECT id,payload FROM material_versions WHERE material_id=ANY($1::text[]) ORDER BY id', [materialIds])).rows;
      const fragmentsBefore = (await getPool().query('SELECT * FROM evidence_fragments WHERE material_id=ANY($1::text[]) ORDER BY id', [materialIds])).rows;
      const reportsBefore = (await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE subject_id=$1 ORDER BY id', [legacy.materialId])).rows;
      assert.ok(reportsBefore.length > 0);
      const checkedAt = new Date(Date.now() + 120_000).toISOString();
      const replay = { ...privateArticle,
        normalized: { ...privateArticle.normalized, metadata: { ...privateArticle.normalized.metadata, retainedPublisherCapture: { sourceVersionId: legacy.sourceVersionId } } },
        observation: { status: 'forbidden' as const, checkedAt, httpStatus: 403, message: 'Publisher forbidden; retained bytes have no current public projection' } };
      const results = await Promise.all([ingestSourceRecord(replay), ingestSourceRecord(replay)]);
      for (const result of results) {
        assert.equal(result.materialId, legacy.materialId);
        assert.equal(result.sourceVersionId, legacy.sourceVersionId);
        assert.equal(result.changed, false);
        assert.equal(result.analysisJobId === null, result.extractionChanged === false);
      }
      assert.deepEqual(results.map(result => result.extractionChanged).sort(), [false, true]);
      const after = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      assert.deepEqual(after.versions.slice(0, before.versions.length), before.versions);
      assert.equal(after.versions.length, before.versions.length + 1);
      const current = after.versions.at(-1)!;
      assert.equal(current.id, `${legacy.materialId}-v${before.versions.length + 1}`);
      assert.equal(after.currentVersionId, current.id);
      assert.ok(current.extractionVersion.startsWith(`${privateArticle.normalized.parserVersion}:capture-1:${current.rawHash}:private-reading-1:`));
      assert.equal(current.text, firstArticle.normalized.text);
      assert.ok(current.fragments.length > 0);
      assert.ok(current.fragments.every(fragment => !fragment.public && fragment.materialId === legacy.materialId));
      const owners = (await getPool().query<{ id: string; material_id: string }>(
        'SELECT id,material_id FROM material_versions WHERE source_version_id=$1 AND extraction_version=$2 ORDER BY id',
        [legacy.sourceVersionId, current.extractionVersion],
      )).rows;
      assert.deepEqual(owners.map(owner => owner.material_id), [legacy.materialId]);
      assert.ok(owners.some(owner => owner.id === current.id));
      const persistedFragments = (await getPool().query<{ id: string; text_content: string; public: boolean }>(
        'SELECT id,text_content,public FROM evidence_fragments WHERE material_version_id=$1 ORDER BY id', [current.id],
      )).rows;
      assert.deepEqual(persistedFragments, current.fragments.map(fragment => ({ id: fragment.id, text_content: fragment.text, public: false })).sort((a, b) => a.id.localeCompare(b.id)));
      assert.deepEqual((await getPool().query('SELECT id,payload FROM material_versions WHERE id=ANY($1::text[]) ORDER BY id', [capturesBefore.map(capture => capture.id)])).rows, capturesBefore);
      assert.deepEqual((await getPool().query('SELECT * FROM evidence_fragments WHERE id=ANY($1::text[]) ORDER BY id', [fragmentsBefore.map(fragment => fragment.id)])).rows, fragmentsBefore);
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE subject_id=$1 ORDER BY id', [legacy.materialId])).rows, reportsBefore);
      assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [legacy.sourceVersionId])).rows, sourceVersionBefore);
      assert.deepEqual(after.report.history, before.report.history);
      const api = (await getMaterial(legacy.materialId))!;
      const privateVersion = api.versions.find(version => version.id === current.id)!;
      assert.equal(privateVersion.text, '');
      assert.deepEqual(privateVersion.fragments, []);
      assert.equal(await getPublicMaterialFile(api.id, current.id), null);
      const originalApi = (await getMaterial(privateCapture.materialId))!;
      assert.ok(originalApi.versions.every(version => !version.text && !version.fragments.length));
      assert.equal(await getPublicMaterialFile(originalApi.id), null);
      const historicalApi = (await getMaterial(api.id, { versionId: originalVersion.id }))!;
      assert.equal(historicalApi.selectedVersionId, originalVersion.id);
      assert.deepEqual(historicalApi.versions.find(version => version.id === originalVersion.id)!.fragments.map(fragment => fragment.id), originalVersion.fragments.map(fragment => fragment.id));
      assert.equal(Buffer.from((await getPublicMaterialFile(api.id, originalVersion.id))!.bytes).toString('utf8'), firstArticle.quotation);
      const privateContext = await analysisRepository.readAnalysisContext({ type: 'material', id: api.id }, [legacy.sourceVersionId]);
      assert.deepEqual(privateContext.evidence, []);
      assert.equal(privateContext.readingContexts[0]!.text, firstArticle.normalized.text);
      assert.equal(privateContext.readingContexts[0]!.sourceVersionId, legacy.sourceVersionId);
      for (const hidden of [firstArticle.normalized.text, 'person@example.test', '+7 777 123 45 67', '990101123456', 'private/']) {
        assert.equal(JSON.stringify([api, originalApi, historicalApi]).includes(hidden), false);
      }
      const repeated = await ingestSourceRecord(replay);
      assert.equal(repeated.extractionChanged, false);
      assert.deepEqual((await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload.versions, after.versions);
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
