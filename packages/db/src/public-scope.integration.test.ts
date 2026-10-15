import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { ANALYSIS_VERSION, RULES_VERSION } from '../../analysis-contracts/src/types.js';
import type { AnalysisRequest, AnalysisRunner } from '../../analysis-contracts/src/types.js';
import { requireDatabaseUrl } from '../../config/src/index.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { createRegions, createSources } from '../../domain/src/demo.js';
import { recordedResult, recoveryLimits } from './test-support/recovery-fixture.js';

function document(sourceId: string, externalId: string, text: string, metadata: Record<string, unknown> = {}): NormalizedSourceRecord {
  const hash = createHash('sha256').update(text).digest('hex');
  return { sourceId, externalId, url: `https://example.test/public-scope/${externalId}`, title: `Искусственный документ ${externalId}`, kind: 'document', fetchedAt: new Date().toISOString(), rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: 'public-scope-regression-1', text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: `page:1:text:0-${text.length}` }] }], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata, warnings: [] };
}

/** Opt-in: only synthetic records in an owned disposable SQL database and storage directory. */
test('public aggregate analysis excludes private captures without changing source rights, links or report history', { skip: process.env.SAQ_PUBLIC_SCOPE_INTEGRATION !== '1', timeout: 60_000 }, async t => {
  const originalEnvironment = { ...process.env };
  const databaseName = `saq_public_scope_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-public-scope-'));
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
    process.env.ANALYSIS_MODEL = 'gpt-6-luna';
    delete process.env.REDIS_URL;
    // Test initialization boundary: storage captures STORAGE_DIR at module import.
    // Import every storage consumer only after the disposable environment is set.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase: close } = await import('./client.js');
    const { mutateState } = await import('./state.js');
    const { ingestSourceRecord } = await import('./ingest.js');
    const { analysisRepository } = await import('./analysis-repository.js');
    const { createProject, getProject, getMaterial, getPublicMaterialFile, getReport, getSignals, getSignal, getAuditEntries, reviewSignal, DataError } = await import('./service.js');
    const { LocalStorage, storage } = await import('./storage.js');
    const { processAnalysisJob } = await import('../../../apps/analysis/src/pipeline.js');
    const { enqueueAnalysisInState } = await import('./queue.js');
    closeDatabase = close;
    await migrate();
    assert.ok(storage instanceof LocalStorage);
    assert.equal(storage.root, directory);
    assert.equal((await getPool().query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name, databaseName);
    await mutateState(state => {
      state.regions.push(...createRegions());
      state.sources.push(...createSources().filter(source => ['homeportal-detail', 'official-page'].includes(source.id)).map(source => ({ ...source, coverage: [], config: { ...source.config, publicDisplay: source.id === 'official-page', aiUse: true } })));
      state.companies.push({ id: 'public-scope-company', name: 'Искусственная тестовая компания', formerNames: [], description: 'Изолированный тест', legalEntities: [], relations: [], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [], report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic: false, dataset: 'production' });
    }, { forceDatabase: true });
    const actor = { id: 'public-scope-analyst', role: 'analyst' as const };
    const project = await createProject(actor, { name: 'Искусственный тестовый объект', address: 'Искусственный адрес', regionId: 'vko', cityId: 'oskemen', companyId: 'public-scope-company', reason: 'Изолированная проверка публичных отчетов и решений сотрудника' });
    const projectSubject = { type: 'project' as const, id: project.id };
    const companySubject = { type: 'company' as const, id: 'public-scope-company' };
    let invocations = 0;
    let reviewedVersionId = '';
    const runner: AnalysisRunner = {
      id: 'recorded-public-scope', version: 'recorded-public-scope-1',
      async run(_request, prepared, options) {
        invocations++;
        const result = recordedResult(prepared, `public-scope-${invocations}`);
        await options.onSession?.(result.sessionId);
        return result;
      },
    };
    const originalDocument = document('homeportal-detail', 'private-original', 'Закрытый оригинал: искусственный секрет, не для публикации.', { publicDisplayPermitted: false, aiUsePermitted: true });
    const original = await ingestSourceRecord({ normalized: originalDocument, projectId: project.id });
    // A separate, explicitly permitted synthetic derivative, never a rights upgrade of the original.
    const publicDocument = document('official-page', 'authorized-public-derivative', 'Разрешенная публичная фактическая выдержка искусственного документа.', { publicDisplayPermitted: true, aiUsePermitted: true });
    const derivative = await ingestSourceRecord({ normalized: publicDocument, projectId: project.id, immediateAnalysis: true });
    const privateRowsBefore = await getPool().query('SELECT payload FROM materials WHERE id=$1', [original.materialId]);
    const linksBefore = await getPool().query('SELECT payload FROM material_links WHERE material_id=ANY($1::text[]) ORDER BY id', [[original.materialId, derivative.materialId]]);
    const sourcesBefore = await getPool().query('SELECT payload FROM sources ORDER BY id');
    const privateApiBefore = await getMaterial(original.materialId);
    assert.ok(privateApiBefore);
    assert.equal(privateApiBefore.rights, 'metadata_only');
    assert.equal(privateApiBefore.versions[0]!.text, '');
    assert.deepEqual(privateApiBefore.versions[0]!.fragments, []);
    assert.equal(await getPublicMaterialFile(original.materialId, privateApiBefore.currentVersionId), null);

    await t.test('one private original does not block the public material, project or company report', async () => {
      const materialRequest: AnalysisRequest = { jobId: derivative.analysisJobId!, subject: { type: 'material', id: derivative.materialId }, sourceVersionIds: [derivative.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      assert.ok(derivative.analysisJobId);
      const materialResult = await processAnalysisJob(materialRequest, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(materialResult.status, 'published', JSON.stringify(materialResult));
      const context = await analysisRepository.readAnalysisContext(projectSubject);
      assert.deepEqual(context.materials.map(material => material.id), [derivative.materialId]);
      assert.deepEqual(context.sourceVersions.map(version => version.id), [derivative.sourceVersionId]);
      assert.deepEqual(context.evidence.map(fragment => fragment.text), [publicDocument.text]);
      assert.deepEqual(context.materialReports.map(report => report.subject.id), [derivative.materialId]);
      assert.equal(JSON.stringify(context).includes(originalDocument.text), false);
      assert.equal(JSON.stringify(context).includes(originalDocument.title), false);
      const requested = await analysisRepository.readAnalysisContext(projectSubject, [original.sourceVersionId, derivative.sourceVersionId]);
      assert.deepEqual(requested.materials, context.materials);
      assert.deepEqual(requested.sourceVersions, context.sourceVersions);
      assert.deepEqual(requested.evidence, context.evidence);
      const directPrivate = await analysisRepository.readAnalysisContext({ type: 'material', id: original.materialId }, [original.sourceVersionId]);
      assert.equal(directPrivate.evidence[0]!.text, originalDocument.text);
      const projectResult = await processAnalysisJob({ ...materialRequest, jobId: randomUUID(), subject: projectSubject, sourceVersionIds: [] }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(projectResult.status, 'published', JSON.stringify(projectResult));
      if (projectResult.status !== 'published') throw new Error('Expected project publication');
      const published = await getReport(projectResult.reportId);
      assert.ok(published);
      assert.deepEqual(published.inputVersionIds, [derivative.sourceVersionId]);
      assert.ok(published.body.coverage.gaps.some(gap => gap.includes('Непубличные материалы и фрагменты исключены')));
      const stored = await getPool().query('SELECT analysis_body FROM report_versions WHERE id=$1', [projectResult.reportId]);
      assert.ok(stored.rows[0]!.analysis_body.coverage.gaps.some((gap: string) => gap.includes('Непубличные материалы и фрагменты исключены')));
      const companyContext = await analysisRepository.readAnalysisContext(companySubject);
      assert.deepEqual(companyContext.materials.map(material => material.id), [derivative.materialId]);
      assert.deepEqual(companyContext.projectReports!.map(report => report.subject.id), [project.id]);
      const companyResult = await processAnalysisJob({ ...materialRequest, jobId: randomUUID(), subject: companySubject, sourceVersionIds: [] }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(companyResult.status, 'published', JSON.stringify(companyResult));
      assert.deepEqual((await getPool().query('SELECT payload FROM materials WHERE id=$1', [original.materialId])).rows, privateRowsBefore.rows);
      assert.deepEqual((await getPool().query('SELECT payload FROM material_links WHERE material_id=ANY($1::text[]) ORDER BY id', [[original.materialId, derivative.materialId]])).rows, linksBefore.rows);
      assert.deepEqual((await getPool().query('SELECT payload FROM sources ORDER BY id')).rows, sourcesBefore.rows);
      assert.deepEqual(await getMaterial(original.materialId), privateApiBefore);
      assert.equal(await getPublicMaterialFile(original.materialId, privateApiBefore.currentVersionId), null);
    });

    await t.test('repeating a published analysis leaves the current public report ready without another model call', async () => {
      const before = (await getProject(project.id))!;
      const callsBefore = invocations;
      const job = await mutateState(state => enqueueAnalysisInState(state, projectSubject, [derivative.sourceVersionId], { immediate: true }), { scope: { subjects: [projectSubject], expandSubjects: true } });
      const result = await processAnalysisJob({ jobId: job.id, subject: projectSubject, sourceVersionIds: [derivative.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(result.status, 'already_published');
      const after = (await getProject(project.id))!;
      assert.equal(after.report.status, 'ready');
      assert.equal(after.updateStatus, 'ready');
      assert.deepEqual(after.report.report, before.report.report);
      assert.equal(invocations, callsBefore);
    });

    await t.test('staff confirmation and return preserve authors, reasons and immutable published versions after reconnect', async () => {
      const signal = (await getSignals()).find(item => item.projectId === project.id)!;
      assert.ok(signal);
      reviewedVersionId = signal.currentVersionId;
      const versionBefore = structuredClone(signal.versions);
      const reportsBefore = await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE subject_type=$1 AND subject_id=$2 ORDER BY id', ['project', project.id]);
      const base = { signalId: signal.id, versionId: reviewedVersionId, action: 'confirm' as const, reason: 'Изолированная проверка: основания карточки сверены' };
      await assert.rejects(reviewSignal({ id: '', role: 'analyst' }, base), error => error instanceof DataError && error.status === 403);
      await assert.rejects(reviewSignal(actor, { ...base, reason: ' ' }), error => error instanceof DataError && error.status === 400);
      const confirmed = await reviewSignal(actor, base);
      assert.equal(confirmed.status, 'confirmed');
      const returned = await reviewSignal(actor, { ...base, action: 'return', reason: 'Изолированная проверка: нужны дополнительные документы' });
      assert.equal(returned.status, 'returned');
      await close();
      const persisted = await getSignal(signal.id);
      assert.ok(persisted);
      assert.equal(persisted.status, 'returned');
      assert.deepEqual(persisted.versions, versionBefore);
      assert.deepEqual(persisted.decisions.map(decision => ({ action: decision.action, reason: decision.reason, actorId: decision.actorId, actorRole: decision.actorRole, versionId: decision.signalVersionId })), [
        { action: 'confirm', reason: base.reason, actorId: actor.id, actorRole: 'analyst', versionId: reviewedVersionId },
        { action: 'return', reason: 'Изолированная проверка: нужны дополнительные документы', actorId: actor.id, actorRole: 'analyst', versionId: reviewedVersionId },
      ]);
      assert.ok(persisted.decisions.every(decision => Number.isFinite(Date.parse(decision.createdAt))));
      const audits = (await getAuditEntries()).filter(entry => entry.action === 'review_signal' && entry.subjectId === signal.id);
      const confirmAudit = audits.find(entry => entry.reason === base.reason);
      const returnAudit = audits.find(entry => entry.reason === 'Изолированная проверка: нужны дополнительные документы');
      assert.equal(confirmAudit?.actorId, actor.id);
      assert.deepEqual(confirmAudit?.after, { status: 'confirmed', versionId: reviewedVersionId });
      assert.equal(returnAudit?.actorId, actor.id);
      assert.deepEqual(returnAudit?.after, { status: 'returned', versionId: reviewedVersionId });
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE subject_type=$1 AND subject_id=$2 ORDER BY id', ['project', project.id])).rows, reportsBefore.rows);
    });

    await t.test('a later closed capture never enters aggregate evidence or replaces it with an older report', async () => {
      const changingPublic = document('official-page', 'changing-capture', 'Первоначальная открытая искусственная запись.');
      const first = await ingestSourceRecord({ normalized: changingPublic, projectId: project.id, immediateAnalysis: true });
      const baseRequest: AnalysisRequest = { jobId: first.analysisJobId!, subject: { type: 'material', id: first.materialId }, sourceVersionIds: [first.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      const materialResult = await processAnalysisJob(baseRequest, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(materialResult.status, 'published', JSON.stringify(materialResult));
      const projectResult = await processAnalysisJob({ ...baseRequest, jobId: randomUUID(), subject: projectSubject, sourceVersionIds: [] }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(projectResult.status, 'published', JSON.stringify(projectResult));
      const historyBefore = await getPool().query('SELECT id,payload,analysis_body FROM report_versions ORDER BY id');
      const closedDocument = document('official-page', 'changing-capture', 'Поздняя закрытая искусственная запись: секретный текст.', { publicDisplayPermitted: false });
      const closed = await ingestSourceRecord({ normalized: closedDocument, projectId: project.id });
      assert.equal(closed.materialId, first.materialId);
      const context = await analysisRepository.readAnalysisContext(projectSubject);
      assert.deepEqual(context.materials.map(material => material.id), [derivative.materialId]);
      assert.deepEqual(context.sourceVersions.map(version => version.id), [derivative.sourceVersionId]);
      assert.deepEqual(context.evidence.map(fragment => fragment.text), [publicDocument.text]);
      assert.deepEqual(context.materialReports.map(report => report.subject.id), [derivative.materialId]);
      assert.equal(context.previousReport, null);
      assert.equal(JSON.stringify(context).includes(closedDocument.text), false);
      assert.equal(JSON.stringify(context).includes(changingPublic.text), false);
      const requestedClosed = await analysisRepository.readAnalysisContext(projectSubject, [closed.sourceVersionId]);
      assert.deepEqual(requestedClosed.materials, []);
      assert.deepEqual(requestedClosed.sourceVersions, []);
      assert.deepEqual(requestedClosed.evidence, []);
      assert.deepEqual(requestedClosed.materialReports, []);
      const requestedPublic = await analysisRepository.readAnalysisContext(projectSubject, [first.sourceVersionId]);
      assert.deepEqual(requestedPublic.evidence.map(fragment => fragment.text), [changingPublic.text]);
      const companyContext = await analysisRepository.readAnalysisContext(companySubject);
      assert.deepEqual(companyContext.materials.map(material => material.id), [derivative.materialId]);
      assert.deepEqual(companyContext.projectReports, []);
      assert.equal(companyContext.previousReport?.source_versions.includes(closed.sourceVersionId) ?? false, false);
      const publicMaterial = await getMaterial(closed.materialId);
      assert.equal(publicMaterial!.rights, 'public');
      const closedVersion = publicMaterial!.versions.find(version => version.sourceVersionId === closed.sourceVersionId)!;
      assert.equal(closedVersion.text, '');
      assert.deepEqual(closedVersion.fragments, []);
      assert.equal(await getPublicMaterialFile(closed.materialId, closedVersion.id), null);
      const latest = await processAnalysisJob({ ...baseRequest, jobId: randomUUID(), subject: projectSubject, sourceVersionIds: [] }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.ok(['published', 'already_published'].includes(latest.status), JSON.stringify(latest));
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE id=ANY($1::text[]) ORDER BY id', [historyBefore.rows.map(row => row.id)])).rows, historyBefore.rows);
    });

    await t.test('a new signal version rejects a decision on the previous version without erasing history', async () => {
      const signal = (await getSignals()).find(item => item.projectId === project.id)!;
      assert.notEqual(signal.currentVersionId, reviewedVersionId);
      assert.equal(signal.status, 'new');
      await assert.rejects(reviewSignal(actor, { signalId: signal.id, versionId: reviewedVersionId, action: 'confirm', reason: 'Решение по устаревшей версии должно быть отклонено' }), error => error instanceof DataError && error.status === 409);
      assert.deepEqual((await getSignal(signal.id))!.decisions.map(decision => decision.signalVersionId), [reviewedVersionId, reviewedVersionId]);
    });

    await t.test('current source AI revocation still denies direct material analysis', async () => {
      await mutateState(state => { state.sources.find(source => source.id === 'official-page')!.config.aiUse = false; }, { scope: { sourceIds: ['official-page'] } });
      await assert.rejects(analysisRepository.readAnalysisContext({ type: 'material', id: derivative.materialId }, [derivative.sourceVersionId]), /ИИ|разреш|доступ/);
      await assert.rejects(analysisRepository.readAnalysisContext(projectSubject), /ИИ|разреш|доступ/);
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
