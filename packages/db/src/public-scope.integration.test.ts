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
import type { DurableJob, Material, Project } from '../../domain/src/index.js';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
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
    const { mutateState, readState } = await import('./state.js');
    const { ingestSourceRecord } = await import('./ingest.js');
    const { analysisRepository, refreshProjectRisk } = await import('./analysis-repository.js');
    const { createProject, getProject, getCompany, getMaterial, getPublicMaterialFile, getReport, getSignals, getSignal, getAuditEntries, reviewSignal, DataError } = await import('./service.js');
    const { LocalStorage, storage } = await import('./storage.js');
    const { processAnalysisJob } = await import('../../../apps/analysis/src/pipeline.js');
    const { createJobInState } = await import('./queue.js');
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
    const checkpoint = async (projectId: string) => {
      const report = (await getProject(projectId))?.report.report;
      assert.ok(report, 'Current project evidence must be published automatically');
      assert.equal(report.runnerVersion, 'deterministic-project-risk-1');
      return report;
    };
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
    await t.test('project acquisition lists hide only a fresh rejection for this project', async () => {
      const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [original.materialId])).rows[0]!.payload;
      const projectMaterialIds = [...(await getProject(project.id))!.materialIds];
      const acquisition = await mutateState(state => {
        // This branch tests unconfirmed request acquisitions, not the confirmed evidence list.
        const material = state.materials.find(item => item.id === original.materialId)!;
        material.links = material.links.filter(link => link.subject.type !== 'project' || link.subject.id !== project.id);
        const owner = state.projects.find(item => item.id === project.id)!;
        owner.materialIds = owner.materialIds.filter(id => id !== original.materialId);
        const job = createJobInState(state, { kind: 'discovery', key: `acquisition-visibility-${project.id}`,
          subject: projectSubject, payload: { operation: 'research-request', projectId: project.id } });
        job.result = { materialIds: [original.materialId] };
        return job.id;
      }, { forceDatabase: true });
      for (const scenario of [
        { name: 'fresh unrelated', status: 'unrelated', fresh: true, target: project.id, visible: false },
        { name: 'ambiguous candidate', status: 'ambiguous', fresh: true, target: project.id, visible: true },
        { name: 'stale rejection', status: 'unrelated', fresh: false, target: project.id, visible: true },
        { name: 'other target rejection', status: 'unrelated', fresh: true, target: 'another-project', visible: true },
      ]) {
        await mutateState(state => {
          const material = state.materials.find(item => item.id === original.materialId)!;
          const version = material.versions.find(item => item.id === material.currentVersionId)!;
          material.metadata.identityContentHash = scenario.fresh ? version.significantHash : 'old-content';
          material.metadata.identityChecks = { [`project:${scenario.target}`]: {
            status: scenario.status, subject: null, method: 'programmatic', evidence: [], reasons: ['Synthetic visibility regression'],
          } };
        }, { scope: { materialIds: [original.materialId] } });
        const first = (await getProject(project.id))!.acquiredMaterialIds!;
        const repeated = (await getProject(project.id))!.acquiredMaterialIds!;
        assert.equal(first.includes(original.materialId), scenario.visible, scenario.name);
        assert.deepEqual(repeated, first, 'Read repetition does not add duplicate acquisitions');
        assert.ok(await getMaterial(original.materialId), 'Rejection never deletes the saved original');
      }
      await mutateState(state => {
        delete state.materials.find(item => item.id === original.materialId)!.metadata.identityContentHash;
      }, { scope: { materialIds: [original.materialId] } });
      assert.ok((await getProject(project.id))!.acquiredMaterialIds!.includes(original.materialId),
        'A missing current identity hash does not suppress an acquisition');
      const secondProject = await createProject(actor, { name: 'Второй искусственный тестовый объект', address: 'Другой искусственный адрес', regionId: 'vko', cityId: 'oskemen', companyId: 'public-scope-company', reason: 'Регрессионная проверка области запроса' });
      const secondRequestId = await mutateState(state => {
        const job = createJobInState(state, { kind: 'discovery', key: `acquisition-visibility-second-${secondProject.id}`,
          subject: { type: 'project', id: secondProject.id }, payload: { operation: 'research-request', projectId: secondProject.id } });
        job.result = { materialIds: [original.materialId] };
        const material = state.materials.find(item => item.id === original.materialId)!;
        const version = material.versions.find(item => item.id === material.currentVersionId)!;
        material.metadata.identityContentHash = version.significantHash;
        material.metadata.identityChecks = Object.fromEntries([project.id, secondProject.id].map(projectId => [`project:${projectId}`, {
          status: 'unrelated', subject: null, method: 'programmatic', evidence: [], reasons: ['Synthetic visibility regression'],
        }]));
        return job.id;
      }, { forceDatabase: true });
      const multiProject = await readState({ subjects: [projectSubject, { type: 'project', id: secondProject.id }],
        projectIds: [project.id, secondProject.id], expandSubjects: true, projectOverview: true });
      assert.equal(multiProject.materials.some(material => material.id === original.materialId), false,
        'A fresh unrelated result for every requesting project is excluded');
      await mutateState(state => {
        const material = state.materials.find(item => item.id === original.materialId)!;
        const checks = material.metadata.identityChecks as Record<string, unknown>;
        delete checks[`project:${secondProject.id}`];
      }, { scope: { materialIds: [original.materialId] } });
      const oneProjectUnresolved = await readState({ subjects: [projectSubject, { type: 'project', id: secondProject.id }],
        projectIds: [project.id, secondProject.id], expandSubjects: true, projectOverview: true });
      assert.equal(oneProjectUnresolved.materials.some(material => material.id === original.materialId), true,
        'One requesting project without an unrelated verdict retains the candidate');
      const versionsBefore = await getPool().query<{id:string;current_version_id:string}>('SELECT id,current_version_id FROM materials WHERE id=ANY($1::text[])', [[original.materialId, derivative.materialId]]);
      const wrongOwnerVersionId = versionsBefore.rows.find(row => row.id === derivative.materialId)!.current_version_id;
      const originalVersionId = versionsBefore.rows.find(row => row.id === original.materialId)!.current_version_id;
      await getPool().query('UPDATE materials SET current_version_id=$1 WHERE id=$2', [wrongOwnerVersionId, original.materialId]);
      try {
        const wrongOwner = await readState({ subjects: [projectSubject, { type: 'project', id: secondProject.id }],
          projectIds: [project.id, secondProject.id], expandSubjects: true, projectOverview: true });
        assert.equal(wrongOwner.materials.some(material => material.id === original.materialId), false,
          'A current version owned by another material is excluded');
      } finally {
        await getPool().query('UPDATE materials SET current_version_id=$1 WHERE id=$2', [originalVersionId, original.materialId]);
      }
      await mutateState(state => {
        const material = state.materials.find(item => item.id === original.materialId)!;
        material.metadata = before.metadata;
      }, { scope: { materialIds: [original.materialId] } });
      await getPool().query("DELETE FROM jobs WHERE payload#>>'{payload,projectId}'=$1", [secondProject.id]);
      await mutateState(state => {
        const material = state.materials.find(item => item.id === original.materialId)!;
        material.links = before.links;
        material.metadata = before.metadata;
        state.projects.find(item => item.id === project.id)!.materialIds = projectMaterialIds;
      }, { scope: { materialIds: [original.materialId], projectIds: [project.id] } });
      await getPool().query('DELETE FROM jobs WHERE id=$1', [acquisition]);
    });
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
      const published = await getReport((await checkpoint(project.id)).id);
      assert.ok(published);
      assert.deepEqual(published.inputVersionIds, [derivative.sourceVersionId]);
      const companyContext = await analysisRepository.readAnalysisContext(companySubject);
      assert.deepEqual(companyContext.materials.map(material => material.id), [derivative.materialId]);
      assert.deepEqual(companyContext.projectReports ?? [], []);
      const companyResult = await processAnalysisJob({ ...materialRequest, jobId: randomUUID(), subject: companySubject, sourceVersionIds: [] }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(companyResult.status, 'published', JSON.stringify(companyResult));
      assert.deepEqual((await getPool().query('SELECT payload FROM materials WHERE id=$1', [original.materialId])).rows, privateRowsBefore.rows);
      assert.deepEqual((await getPool().query('SELECT payload FROM material_links WHERE material_id=ANY($1::text[]) ORDER BY id', [[original.materialId, derivative.materialId]])).rows, linksBefore.rows);
      assert.deepEqual((await getPool().query('SELECT payload FROM sources ORDER BY id')).rows, sourcesBefore.rows);
      assert.deepEqual(await getMaterial(original.materialId), privateApiBefore);
      assert.equal(await getPublicMaterialFile(original.materialId, privateApiBefore.currentVersionId), null);
    });

    await t.test('repeating a project risk refresh leaves the current checkpoint ready without a model call', async () => {
      const before = (await getProject(project.id))!;
      const callsBefore = invocations;
      const result = await refreshProjectRisk(project.id);
      assert.deepEqual(result, { changed: false, checkpointId: before.report.report!.id });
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

    await t.test('a later closed capture never enters aggregate evidence or replaces it with an older report', async subtest => {
      const changingPublic = document('official-page', 'changing-capture', 'Первоначальная открытая искусственная запись.');
      const first = await ingestSourceRecord({ normalized: changingPublic, projectId: project.id, immediateAnalysis: true });
      const baseRequest: AnalysisRequest = { jobId: first.analysisJobId!, subject: { type: 'material', id: first.materialId }, sourceVersionIds: [first.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      const materialResult = await processAnalysisJob(baseRequest, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(materialResult.status, 'published', JSON.stringify(materialResult));
      await checkpoint(project.id);
      await subtest.test('a new signal version rejects a decision on the previous version without erasing history', async () => {
        const signal = (await getSignals()).find(item => item.projectId === project.id)!;
        assert.notEqual(signal.currentVersionId, reviewedVersionId);
        assert.equal(signal.status, 'new');
        await assert.rejects(reviewSignal(actor, { signalId: signal.id, versionId: reviewedVersionId, action: 'confirm', reason: 'Решение по устаревшей версии должно быть отклонено' }), error => error instanceof DataError && error.status === 409);
        assert.deepEqual((await getSignal(signal.id))!.decisions.map(decision => decision.signalVersionId), [reviewedVersionId, reviewedVersionId]);
      });
      const historyBefore = await getPool().query('SELECT id,payload,analysis_body FROM report_versions ORDER BY id');
      const closedDocument = document('official-page', 'changing-capture', 'Поздняя закрытая искусственная запись: секретный текст.', { publicDisplayPermitted: false });
      const closed = await ingestSourceRecord({ normalized: closedDocument, projectId: project.id });
      assert.equal(closed.materialId, first.materialId);
      const context = await analysisRepository.readAnalysisContext(projectSubject);
      assert.deepEqual(context.materials.map(material => material.id), [derivative.materialId]);
      assert.deepEqual(context.sourceVersions.map(version => version.id), [derivative.sourceVersionId]);
      assert.deepEqual(context.evidence.map(fragment => fragment.text), [publicDocument.text]);
      assert.deepEqual(context.materialReports.map(report => report.subject.id), [derivative.materialId]);
      assert.deepEqual(context.previousReport?.source_versions, [derivative.sourceVersionId]);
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
      assert.deepEqual(companyContext.projectReports ?? [], []);
      assert.equal(companyContext.previousReport?.source_versions.includes(closed.sourceVersionId) ?? false, false);
      const publicMaterial = await getMaterial(closed.materialId);
      assert.equal(publicMaterial!.rights, 'public');
      const closedVersion = publicMaterial!.versions.find(version => version.sourceVersionId === closed.sourceVersionId)!;
      assert.equal(closedVersion.text, '');
      assert.deepEqual(closedVersion.fragments, []);
      assert.equal(await getPublicMaterialFile(closed.materialId, closedVersion.id), null);
      assert.deepEqual(await refreshProjectRisk(project.id), { changed: false, checkpointId: (await checkpoint(project.id)).id });
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE id=ANY($1::text[]) ORDER BY id', [historyBefore.rows.map(row => row.id)])).rows, historyBefore.rows);
    });


    await t.test('project descriptors use current confirmed subject identities, not every project mentioned in an article', async () => {
      const named: Project[] = [];
      for (const [index, name] of ['Выбранный ЖК', 'Второй подтверждённый ЖК', 'Неподтверждённый ЖК', 'Перенаправленный ЖК'].entries()) {
        named.push(await createProject(actor, { name, address: `Тестовая улица, ${40 + index}`, regionId: 'vko', cityId: 'oskemen', reason: 'Проверка именованных границ анализа' }));
      }
      const [selected, second, draft, redirected] = named;
      assert.ok(selected && second && draft && redirected);
      const article = document('official-page', 'named-project-context', `Издание перечисляет ${selected.name}, ${second.name} и посторонний ${project.name}.`);
      article.title = `Общая статья о проектах, включая ${project.name}`;
      const saved = await ingestSourceRecord({ normalized: article, projectId: selected.id });
      const subject = { type: 'material' as const, id: saved.materialId };
      const descriptor = ({ id, name, city }: Pick<Project, 'id' | 'name' | 'city'>) => ({ id, name, city });
      const single = await analysisRepository.readAnalysisContext(subject);
      assert.equal(single.scope.projectId, selected.id);
      assert.deepEqual(single.projects.map(descriptor), [descriptor(selected)]);
      await mutateState(state => {
        state.projects.find(candidate => candidate.id === draft.id)!.identityStatus = 'needs_review';
        state.projects.find(candidate => candidate.id === redirected.id)!.redirectedTo = second.id;
        const material = state.materials.find(material => material.id === saved.materialId)!;
        for (const [id, confirmed] of [[second.id, true], [draft.id, true], [redirected.id, true], [project.id, false]] as const) {
          material.links.push({ id: randomUUID(), subject: { type: 'project', id }, partIds: [], legalEntityId: null, validFrom: null, validTo: null, basis: 'Синтетическая проверка области', confirmed });
        }
      }, { scope: { materialIds: [saved.materialId], projectIds: [draft.id, redirected.id] } });
      const multiple = await analysisRepository.readAnalysisContext(subject);
      assert.equal(multiple.scope.projectId, null);
      assert.deepEqual(multiple.projects.map(descriptor), [selected, second].map(descriptor).sort((a, b) => a.id.localeCompare(b.id)));
      const selectedContext = await analysisRepository.readAnalysisContext({ type: 'project', id: selected.id });
      assert.deepEqual(selectedContext.projects.map(descriptor), [descriptor(selected)]);
      assert.equal(selectedContext.sourceVersions[0]!.scope.projectId, null);
      assert.deepEqual((await analysisRepository.readAnalysisContext({ type: 'project', id: draft.id })).projects, []);
      assert.deepEqual((await analysisRepository.readAnalysisContext({ type: 'project', id: redirected.id })).projects, []);
      await mutateState(state => {
        const material = state.materials.find(material => material.id === saved.materialId)!;
        for (const link of material.links) link.confirmed = false;
      }, { scope: { materialIds: [saved.materialId] } });
      const unlinked = await analysisRepository.readAnalysisContext(subject);
      assert.equal(unlinked.scope.projectId, null);
      assert.deepEqual(unlinked.projects, []);
    });

    await t.test('corrected project labels invalidate prepared analysis and an in-flight stale identity cannot publish', async () => {
      const named = await createProject(actor, { name: 'Имя до исправления', address: 'Тестовая улица, 50', regionId: 'vko', cityId: 'oskemen', reason: 'Проверка обновления имен в анализе' });
      const saved = await ingestSourceRecord({ normalized: document('official-page', 'named-project-fingerprint', 'Искусственная публичная запись о выбранном проекте.'), projectId: named.id });
      const subject = { type: 'material' as const, id: saved.materialId };
      const request = { jobId: randomUUID(), subject, sourceVersionIds: [saved.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      const execute = () => processAnalysisJob({ ...request, jobId: randomUUID() }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      const first = await execute();
      assert.equal(first.status, 'published', JSON.stringify(first));
      const beforeRepeat = invocations;
      assert.equal((await execute()).status, 'already_published');
      assert.equal(invocations, beforeRepeat);
      let previousRunId = first.runId;
      for (const correction of [{ name: 'Исправленное имя' }, { city: 'Исправленный город' }]) {
        await mutateState(state => { Object.assign(state.projects.find(project => project.id === named.id)!, correction); }, { scope: { projectIds: [named.id] } });
        const corrected = await execute();
        assert.equal(corrected.status, 'published', JSON.stringify(corrected));
        assert.notEqual(corrected.runId, previousRunId);
        previousRunId = corrected.runId;
      }
      assert.equal(invocations, beforeRepeat + 2);
      const racingRunner: AnalysisRunner = {
        id: 'recorded-named-scope-race', version: 'recorded-named-scope-race-1',
        async run(_request, prepared) {
          const result = recordedResult(prepared, 'named-scope-race');
          await mutateState(state => { state.projects.find(project => project.id === named.id)!.name = 'Имя изменено во время анализа'; }, { scope: { projectIds: [named.id] } });
          return result;
        },
      };
      const stale = await processAnalysisJob({ ...request, jobId: saved.analysisJobId! }, { repository: analysisRepository, runner: racingRunner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(stale.status, 'superseded', JSON.stringify(stale));
      assert.equal((await getMaterial(saved.materialId))!.report.history.length, 3);
      const originalJob = (await getPool().query<{ payload: { payload: { supersededByJobId?: string } } }>('SELECT payload FROM jobs WHERE id=$1', [saved.analysisJobId])).rows[0]!.payload;
      const replacementId = originalJob.payload.supersededByJobId;
      assert.ok(replacementId);
      assert.notEqual(replacementId, saved.analysisJobId, 'A superseded running job cannot replace itself');
      const replacement = await processAnalysisJob({ ...request, jobId: replacementId }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(replacement.status, 'published', JSON.stringify(replacement));
      assert.equal((await getMaterial(saved.materialId))!.report.status, 'ready');
      assert.equal((await getMaterial(saved.materialId))!.report.history.length, 4);
    });

    await t.test('company analysis schedules missing material publication while project risk is already available', async () => {
      const pendingCompanyId = 'pending-publication-company';
      await mutateState(state => {
        state.companies.push({ id: pendingCompanyId, name: 'Тестовая компания очереди', formerNames: [], description: '',
          legalEntities: [], relations: [], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [],
          report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic: false, dataset: 'production' });
      }, { scope: { companyIds: [pendingCompanyId] } });
      const pendingProject = await createProject(actor, { name: 'Искусственный объект очереди', address: 'Тестовая улица, 72', regionId: 'vko', cityId: 'oskemen', companyId: pendingCompanyId, reason: 'Проверка автоматических зависимостей' });
      const captured = await ingestSourceRecord({ normalized: document('official-page', 'pending-dependency', 'Подтверждённые сведения для автоматической сводки.'), projectId: pendingProject.id, immediateAnalysis: false });
      assert.ok(captured.analysisJobId);
      const parent = await mutateState(state => {
        state.jobs.find(job => job.id === captured.analysisJobId)!.nextRunAt = '2099-01-01T00:00:00.000Z';
        return createJobInState(state, { kind: 'analysis', key: `pending-company-${pendingCompanyId}`, subject: { type: 'company', id: pendingCompanyId } });
      }, { scope: { subjects: [{ type: 'company', id: pendingCompanyId }], expandSubjects: true } });
      await checkpoint(pendingProject.id);
      const before = invocations;
      const waiting = await processAnalysisJob({ jobId: parent.id, subject: parent.subject!, sourceVersionIds: [], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(waiting.status, 'failed');
      if (waiting.status !== 'failed') throw new Error('Expected dependency wait');
      assert.equal(waiting.code, 'dependency_missing');
      assert.equal(invocations, before, 'The aggregate must not invoke a model before its material is ready');
      const prerequisite = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [captured.analysisJobId])).rows[0]!.payload;
      assert.equal(prerequisite.status, 'queued');
      assert.ok(Date.parse(prerequisite.nextRunAt) <= Date.now(), 'An explicitly needed dependency must not wait for the next nightly window');
      const materialResult = await processAnalysisJob({ jobId: prerequisite.id, subject: prerequisite.subject!, sourceVersionIds: prerequisite.inputVersionIds, rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(materialResult.status, 'published');
      const resumed = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE subject_type='company' AND subject_id=$1 AND status='queued' ORDER BY created_at DESC LIMIT 1", [pendingCompanyId])).rows[0]!.payload;
      const result = await processAnalysisJob({ jobId: resumed.id, subject: resumed.subject!, sourceVersionIds: [], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(result.status, 'published', JSON.stringify(result));
    });

    await t.test('restoring an extraction reuses material analysis but publishes fresh immutable project checkpoints without model calls', async () => {
      const selectedProject = await createProject(actor, { name: 'Тестовый выбор извлечения', address: 'Тестовая улица, 51', regionId: 'vko', cityId: 'oskemen', reason: 'Проверка выбора текущего извлечения одного оригинала' });
      const firstDocument = document('official-page', 'selected-extraction', 'Первый программный разбор одного искусственного оригинала.');
      const revisedDocument = document('official-page', 'selected-extraction', 'Пересмотренный программный разбор того же искусственного оригинала.');
      const originalBytes = new TextEncoder().encode(`${firstDocument.text}\n${revisedDocument.text}`);
      firstDocument.rawHash = revisedDocument.rawHash = createHash('sha256').update(originalBytes).digest('hex');
      revisedDocument.significantHash = firstDocument.significantHash;
      revisedDocument.parserVersion = 'public-scope-regression-2';
      const capturedOriginal = { body: originalBytes, url: firstDocument.url!, requestedUrl: firstDocument.url!, contentType: 'text/plain', fetchedAt: firstDocument.fetchedAt, status: 200, headers: { 'content-type': 'text/plain' } };
      const first = await ingestSourceRecord({ normalized: firstDocument, document: capturedOriginal, projectId: selectedProject.id, immediateAnalysis: true });
      const subject = { type: 'material' as const, id: first.materialId };
      const firstResult = await processAnalysisJob({ jobId: first.analysisJobId!, subject, sourceVersionIds: [first.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(firstResult.status, 'published', JSON.stringify(firstResult));
      if (firstResult.status !== 'published') throw new Error('Expected first material publication');
      const firstProject = await checkpoint(selectedProject.id);
      const initialRisk = (await getProject(selectedProject.id))!.risk;
      const revised = await ingestSourceRecord({ normalized: revisedDocument, document: capturedOriginal, projectId: selectedProject.id, immediateAnalysis: true });
      assert.equal(revised.sourceVersionId, first.sourceVersionId);
      const revisedResult = await processAnalysisJob({ jobId: revised.analysisJobId!, subject, sourceVersionIds: [revised.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(revisedResult.status, 'published', JSON.stringify(revisedResult));
      if (revisedResult.status !== 'published') throw new Error('Expected revised material publication');
      const revisedProject = await checkpoint(selectedProject.id);
      assert.notEqual(revisedProject.id, firstProject.id);
      const beforeRestoration = invocations;
      const archiveBefore = (await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE subject_id=ANY($1::text[]) ORDER BY id', [[first.materialId, selectedProject.id]])).rows;
      const versionsBefore = (await getMaterial(first.materialId))!.versions;
      const restored = await ingestSourceRecord({ normalized: firstDocument, document: capturedOriginal, projectId: selectedProject.id, immediateAnalysis: true });
      assert.equal(restored.sourceVersionId, first.sourceVersionId);
      assert.ok(restored.analysisJobId);
      assert.notEqual(restored.analysisJobId, revised.analysisJobId, 'Changing the selected extraction must not reuse its completed predecessor');
      const selected = await analysisRepository.readAnalysisContext(subject);
      const pinned = await analysisRepository.readAnalysisContext(subject, [restored.sourceVersionId]);
      assert.deepEqual(pinned.evidence, selected.evidence);
      assert.equal(pinned.evidence[0]!.text, firstDocument.text);
      const restoredAggregate = await analysisRepository.readAnalysisContext({ type: 'project', id: selectedProject.id });
      assert.equal(restoredAggregate.materialReports.find(report => report.subject.id === first.materialId)?.findings[0]?.evidence[0]?.quote,
        firstDocument.text,
        'A restored extraction must reuse its matching published dependency before the material job runs');
      const result = await processAnalysisJob({ jobId: restored.analysisJobId, subject, sourceVersionIds: [restored.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(result.status, 'already_published', JSON.stringify(result));
      const after = (await getMaterial(first.materialId))!;
      assert.equal(after.report.status, 'ready');
      assert.equal(after.report.report?.id, firstResult.reportId);
      assert.equal(after.report.history.length, 2);
      assert.deepEqual(after.versions, versionsBefore);
      const restoredProject = await checkpoint(selectedProject.id);
      assert.notEqual(restoredProject.id, firstProject.id, 'A restored extraction is a new current checkpoint, not historical republication');
      assert.notEqual(restoredProject.id, revisedProject.id);
      assert.deepEqual(restoredProject.body.riskAssessment?.factors, initialRisk?.factors);
      const signal = (await getSignals()).find(signal => signal.projectId === selectedProject.id)!;
      assert.equal(signal.versions.find(version => version.id === signal.currentVersionId)!.reportVersionId, restoredProject.id);
      assert.equal(invocations, beforeRestoration);
      const repeated = await ingestSourceRecord({ normalized: revisedDocument, document: capturedOriginal, projectId: selectedProject.id, immediateAnalysis: true });
      assert.ok(repeated.analysisJobId);
      assert.equal((await getPool().query<{ status: string }>('SELECT status FROM jobs WHERE id=$1', [repeated.analysisJobId])).rows[0]!.status, 'queued');
      const repeatedResult = await processAnalysisJob({ jobId: repeated.analysisJobId, subject, sourceVersionIds: [repeated.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(repeatedResult.status, 'already_published', JSON.stringify(repeatedResult));
      assert.equal((await getMaterial(first.materialId))!.report.report?.id, revisedResult.reportId);
      assert.notEqual((await checkpoint(selectedProject.id)).id, restoredProject.id);
      assert.equal(invocations, beforeRestoration);
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE id=ANY($1::text[]) ORDER BY id', [archiveBefore.map(row => row.id)])).rows, archiveBefore);
      const earlier=await ingestSourceRecord({normalized:firstDocument,document:capturedOriginal,projectId:selectedProject.id,immediateAnalysis:true});
      const earlierResult=await processAnalysisJob({jobId:earlier.analysisJobId!,subject,sourceVersionIds:[earlier.sourceVersionId],rulesVersion:RULES_VERSION,analysisVersion:ANALYSIS_VERSION},{repository:analysisRepository,runner,model:'gpt-6-luna',limits:recoveryLimits});
      assert.equal(earlierResult.status,'already_published',JSON.stringify(earlierResult));
      assert.notEqual((await checkpoint(selectedProject.id)).id, restoredProject.id);
      assert.equal((await getMaterial(first.materialId))!.report.report?.version,1);
      assert.ok((await checkpoint(selectedProject.id)).version > revisedProject.version);
      const thirdDocument = document('official-page', 'selected-extraction', new TextDecoder().decode(originalBytes));
      thirdDocument.rawHash=firstDocument.rawHash;thirdDocument.significantHash=firstDocument.significantHash;thirdDocument.parserVersion='public-scope-regression-3';
      const third = await ingestSourceRecord({ normalized: thirdDocument, document: capturedOriginal, projectId: selectedProject.id, immediateAnalysis: true });
      const thirdResult = await processAnalysisJob({ jobId: third.analysisJobId!, subject, sourceVersionIds: [third.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(thirdResult.status, 'published', JSON.stringify(thirdResult));
      if(thirdResult.status!=='published')throw new Error('Expected third material publication');
      assert.equal((await getMaterial(first.materialId))!.report.report?.version, 3);
      assert.ok((await checkpoint(selectedProject.id)).version > restoredProject.version);
    });

    await t.test('shared-source membership changes invalidate company cache and supersede in-flight publication without changing project labels or scope', async () => {
      const ownerId = 'shared-membership-company';
      await mutateState(state => {
        state.companies.push({ id: ownerId, name: 'Искусственная группа общих публикаций', formerNames: [], description: 'Изолированная проверка принадлежности источника', legalEntities: [], relations: [], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [], report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic: false, dataset: 'production' });
      }, { scope: { companyIds: [ownerId] } });
      const named: Project[] = [];
      for (const [index, name] of ['ЖК общего источника А', 'ЖК общего источника Б', 'ЖК общего источника В'].entries()) {
        named.push(await createProject(actor, { name, address: `Тестовая улица, ${60 + index}`, regionId: 'vko', cityId: 'oskemen', companyId: ownerId, reason: 'Проверка изменения принадлежности общей статьи' }));
      }
      const [a, b, c] = named;
      assert.ok(a && b && c);
      const saved = await ingestSourceRecord({ normalized: document('official-page', 'shared-membership-article', `Искусственная общая публикация о ${a.name}, ${b.name} и ${c.name}.`), projectId: a.id });
      await mutateState(state => {
        const material = state.materials.find(material => material.id === saved.materialId)!;
        for (const project of [b, c]) material.links.push({ id: randomUUID(), subject: { type: 'project', id: project.id }, partIds: [], legalEntityId: null, validFrom: null, validTo: null, basis: 'Синтетическая подтвержденная принадлежность общей статьи', confirmed: true });
      }, { scope: { materialIds: [saved.materialId] } });
      const subject = { type: 'company' as const, id: ownerId };
      const request: AnalysisRequest = { jobId: randomUUID(), subject, sourceVersionIds: [], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      // Company dependencies are material publications, never project model reports.
      for (const dependency of [{ type: 'material' as const, id: saved.materialId }]) {
        const result = await processAnalysisJob({ ...request, jobId: randomUUID(), subject: dependency }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
        assert.equal(result.status, 'published', JSON.stringify(result));
      }
      let companyCalls = 0;
      const membershipRunner: AnalysisRunner = {
        id: 'recorded-shared-membership', version: 'recorded-shared-membership-1',
        async run(_request, prepared) {
          companyCalls++;
          const result = recordedResult(prepared, `shared-membership-${companyCalls}`);
          const source = prepared.context.sourceVersions.find(version => version.id === saved.sourceVersionId)!;
          result.narrative.findings[0]!.scope.projectId = source.subjects.some(subject => subject.type === 'project' && subject.id === b.id) ? b.id : a.id;
          return result;
        },
      };
      const execute = () => processAnalysisJob({ ...request, jobId: randomUUID() }, { repository: analysisRepository, runner: membershipRunner, model: 'gpt-6-luna', limits: recoveryLimits });
      const first = await execute();
      assert.equal(first.status, 'published', JSON.stringify(first));
      if (first.status !== 'published') throw new Error('Expected initial company publication');
      const previous = await getReport(first.reportId);
      assert.ok(previous);
      assert.deepEqual(previous.body.findings.map(finding => finding.projectId), [b.id]);
      const immutable = await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE id=$1', [first.reportId]);
      const repeat = await execute();
      assert.equal(repeat.status, 'already_published', JSON.stringify(repeat));
      assert.equal(companyCalls, 1);
      const before = await analysisRepository.readAnalysisContext(subject);
      assert.deepEqual(before.projects.map(({ id, name, city }) => ({ id, name, city })), named.map(({ id, name, city }) => ({ id, name, city })).sort((left, right) => left.id.localeCompare(right.id)));
      assert.equal(before.scope.projectId, null);
      assert.equal(before.sourceVersions[0]!.scope.projectId, null);
      assert.equal(before.sourceVersions[0]!.identityStatus, 'verified');
      assert.deepEqual(before.sourceVersions[0]!.subjects.filter(subject => subject.type === 'project').map(subject => subject.id).sort(), named.map(project => project.id).sort());
      let raceCalls = 0;
      const racingRunner: AnalysisRunner = {
        id: 'recorded-shared-membership-race', version: 'recorded-shared-membership-race-1',
        async run(_request, prepared) {
          raceCalls++;
          const result = recordedResult(prepared, 'shared-membership-race');
          // A remains supported on both sides of the race, so only freshness, not validation, rejects publication.
          result.narrative.findings[0]!.scope.projectId = a.id;
          await mutateState(state => {
            const material = state.materials.find(material => material.id === saved.materialId)!;
            material.links.find(link => link.subject.type === 'project' && link.subject.id === b.id)!.confirmed = false;
          }, { scope: { materialIds: [saved.materialId] } });
          return result;
        },
      };
      const stale = await processAnalysisJob({ ...request, jobId: randomUUID() }, { repository: analysisRepository, runner: racingRunner, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(stale.status, 'superseded', JSON.stringify(stale));
      if (stale.status !== 'superseded') throw new Error('Expected stale company publication to be superseded');
      assert.equal(raceCalls, 1);
      assert.equal(stale.reportId, first.reportId);
      assert.deepEqual((await getCompany(ownerId))!.report.history.map(report => report.id), [first.reportId]);
      assert.deepEqual((await getCompany(ownerId))!.report.report, previous);
      const after = await analysisRepository.readAnalysisContext(subject);
      assert.deepEqual(after.projects, before.projects);
      assert.deepEqual(after.scope, before.scope);
      assert.deepEqual(after.sourceVersions.map(source => ({ ...source, subjects: [] })), before.sourceVersions.map(source => ({ ...source, subjects: [] })));
      assert.deepEqual(after.sourceVersions[0]!.subjects, before.sourceVersions[0]!.subjects.filter(subject => subject.type !== 'project' || subject.id !== b.id));
      assert.deepEqual(after.evidence, before.evidence);
      assert.deepEqual(after.readingContexts, before.readingContexts);
      assert.deepEqual(after.legalChunks, before.legalChunks);
      assert.deepEqual(after.riskFacts, before.riskFacts);
      const fresh = await execute();
      assert.equal(fresh.status, 'published', JSON.stringify(fresh));
      if (fresh.status !== 'published') throw new Error('Expected fresh company publication');
      assert.equal(companyCalls, 2);
      assert.notEqual(fresh.runId, first.runId);
      assert.notEqual(fresh.reportId, first.reportId);
      const current = await getReport(fresh.reportId);
      assert.ok(current);
      assert.deepEqual(current.body.findings.map(finding => finding.projectId), [a.id]);
      assert.deepEqual(current.inputVersionIds, previous.inputVersionIds);
      assert.deepEqual(current.body.findings.map(finding => finding.evidenceIds), previous.body.findings.map(finding => finding.evidenceIds));
      assert.equal((await getCompany(ownerId))!.report.report!.id, fresh.reportId);
      assert.deepEqual((await getCompany(ownerId))!.report.history.map(report => report.id), [first.reportId, fresh.reportId]);
      assert.deepEqual(await getReport(first.reportId), previous);
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE id=$1', [first.reportId])).rows, immutable.rows);
    });

    await t.test('corporate evidence reaches only projects with the confirmed legal entity and keeps company scope', async () => {
      const ownerId = 'corporate-context-owner';
      const entities = [
        { id: 'corporate-context-legal-a', bin: '990540000001', name: 'Искусственное юридическое лицо А' },
        { id: 'corporate-context-legal-b', bin: '990540000002', name: 'Искусственное юридическое лицо Б' },
      ];
      await mutateState(state => {
        state.companies.push({ id: ownerId, name: 'Искусственная группа', formerNames: [], description: 'Изолированная проверка', legalEntities: entities.map(entity => ({ ...entity, formerNames: [], registrationEvents: [], dataset: 'production' })), relations: entities.map(entity => ({ legalEntityId: entity.id, role: 'Участник группы', validFrom: null, validTo: null, basis: 'Синтетические данные', evidenceIds: [], confirmed: true })), projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [], report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic: false, dataset: 'production' });
      }, { scope: { companyIds: [ownerId] } });
      const related = await createProject(actor, { name: 'Искусственный проект юридического лица А', address: 'Тестовая улица, 11', regionId: 'vko', cityId: 'oskemen', companyId: ownerId, reason: 'Изолированная проверка границ сведений компании' });
      const other = await createProject(actor, { name: 'Искусственный проект юридического лица Б', address: 'Тестовая улица, 12', regionId: 'vko', cityId: 'oskemen', companyId: ownerId, reason: 'Изолированная проверка другого юридического лица' });
      await mutateState(state => {
        for (const [index, id] of [related.id, other.id].entries()) {
          const entity = entities[index]!;
          state.projects.find(project => project.id === id)!.participants = [{ id: `participation-${entity.id}`, legalEntityId: entity.id, legalEntityName: entity.name, bin: entity.bin, role: 'developer', projectId: id, partIds: [], validFrom: null, validTo: null, evidenceIds: [], basis: 'Синтетические данные', confirmed: true }];
        }
      }, { scope: { projectIds: [related.id, other.id] } });
      const corporate = document('official-page', 'corporate-context', 'Искусственное регистрационное событие юридического лица А, БИН 990540000001.');
      corporate.participants = [{ name: entities[0]!.name, bin: entities[0]!.bin, role: 'organization', provenance: { sourceUrl: corporate.url, locator: 'test:company', quote: entities[0]!.bin } }];
      corporate.identity = { status: 'matched', subject: { type: 'company', id: ownerId }, method: 'programmatic', reasons: ['Точный БИН'], evidence: [corporate.participants[0]!.provenance] };
      const saved = await ingestSourceRecord({ normalized: corporate, target: { companyId: ownerId, bins: [entities[0]!.bin] } });
      const direct = await analysisRepository.readAnalysisContext({ type: 'material', id: saved.materialId });
      assert.deepEqual(direct.scope.companyBins, [entities[0]!.bin]);
      assert.deepEqual(direct.projects, []);
      const context = await analysisRepository.readAnalysisContext({ type: 'project', id: related.id });
      assert.deepEqual(context.evidence.map(fragment => fragment.text), [corporate.text]);
      assert.deepEqual(context.projects.map(({ id, name, city }) => ({ id, name, city })), [{ id: related.id, name: related.name, city: related.city }]);
      assert.deepEqual(context.sourceVersions[0]!.scope, { projectId: null, partIds: [], companyBins: [entities[0]!.bin] });
      assert.ok(context.sourceVersions[0]!.subjects.some(subject => subject.type === 'project' && subject.id === related.id));
      const otherContext = await analysisRepository.readAnalysisContext({ type: 'project', id: other.id });
      assert.deepEqual(otherContext.sourceVersions, []);
      const links = await getPool().query('SELECT subject_type,subject_id,legal_entity_id FROM material_links WHERE material_id=$1', [saved.materialId]);
      assert.deepEqual(links.rows, [{ subject_type: 'company', subject_id: ownerId, legal_entity_id: entities[0]!.id }]);
      const counterpartyId = 'corporate-context-counterparty';
      const counterparty = { id: 'corporate-context-legal-c', bin: '990540000003', name: 'Искусственный соучастник проекта' };
      await mutateState(state => {
        const owner = state.companies.find(company => company.id === ownerId)!;
        state.companies.push({ ...structuredClone(owner), id: counterpartyId, name: counterparty.name,
          legalEntities: [{ ...counterparty, formerNames: [], registrationEvents: [], dataset: 'production' }],
          relations: [{ legalEntityId: counterparty.id, role: 'Участник', validFrom: null, validTo: null, basis: 'Синтетические данные', evidenceIds: [], confirmed: true }] });
        state.projects.find(project => project.id === related.id)!.participants.push({ id: 'participation-counterparty', legalEntityId: counterparty.id,
          legalEntityName: counterparty.name, bin: counterparty.bin, role: 'authorized_company', projectId: related.id, partIds: [],
          validFrom: null, validTo: null, evidenceIds: [], basis: 'Синтетические данные', confirmed: true });
      }, { scope: { companyIds: [ownerId, counterpartyId], projectIds: [related.id] } });
      const counterpartDocument = document('official-page', 'counterparty-context', 'Искусственная регистрационная запись соучастника, БИН 990540000003.');
      counterpartDocument.participants = [{ name: counterparty.name, bin: counterparty.bin, role: 'organization', provenance: { sourceUrl: counterpartDocument.url, locator: 'test:company', quote: counterparty.bin } }];
      counterpartDocument.identity = { status: 'matched', subject: { type: 'company', id: counterpartyId }, method: 'programmatic', reasons: ['Точный БИН'], evidence: [counterpartDocument.participants[0]!.provenance] };
      const counterpartSaved = await ingestSourceRecord({ normalized: counterpartDocument, target: { companyId: counterpartyId, bins: [counterparty.bin] } });
      for (const item of [saved, counterpartSaved]) {
        const result = await processAnalysisJob({ jobId: randomUUID(), subject: { type: 'material', id: item.materialId }, sourceVersionIds: [item.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION }, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits });
        assert.equal(result.status, 'published', JSON.stringify(result));
      }
      await checkpoint(related.id);
      const companyContext = await analysisRepository.readAnalysisContext({ type: 'company', id: ownerId });
      assert.deepEqual(companyContext.projects.map(({ id, name, city }) => ({ id, name, city })), [related, other].map(({ id, name, city }) => ({ id, name, city })).sort((a, b) => a.id.localeCompare(b.id)));
      assert.ok(companyContext.sourceVersions.some(version => version.id === counterpartSaved.sourceVersionId));
      assert.deepEqual(companyContext.projectReports ?? [], []);
      assert.ok(companyContext.materialReports.some(report => report.subject.id === counterpartSaved.materialId));
      assert.deepEqual((await analysisRepository.readAnalysisContext({ type: 'project', id: other.id })).sourceVersions, []);
      const outside = await createProject(actor, { name: 'Посторонний проект соучастника', address: 'Тестовая улица, 99', regionId: 'vko', cityId: 'oskemen', companyId: counterpartyId, reason: 'Проверка границ связанных проектов' });
      const scopedDocument = document('official-page', 'counterparty-outside-scope', 'Искусственная запись соучастника о постороннем проекте.');
      scopedDocument.participants = counterpartDocument.participants;
      scopedDocument.identity = counterpartDocument.identity;
      const scoped = await ingestSourceRecord({ normalized: scopedDocument, target: { companyId: counterpartyId, bins: [counterparty.bin] } });
      await mutateState(state => {
        state.materials.find(material => material.id === scoped.materialId)!.links.push({ id: randomUUID(), subject: { type: 'project', id: outside.id },
          partIds: [], legalEntityId: null, validFrom: null, validTo: null, basis: 'Синтетическая явная привязка', confirmed: true });
      }, { scope: { materialIds: [scoped.materialId] } });
      assert.equal((await analysisRepository.readAnalysisContext({ type: 'company', id: ownerId })).sourceVersions.some(version => version.id === scoped.sourceVersionId),false);
      assert.equal((await analysisRepository.readAnalysisContext({ type: 'project', id: related.id })).sourceVersions.some(version => version.id === scoped.sourceVersionId),false);
      await mutateState(state => {
        state.materials.find(material => material.id === scoped.materialId)!.links.push({ id: randomUUID(), subject: { type: 'project', id: related.id },
          partIds: [], legalEntityId: null, validFrom: null, validTo: null, basis: 'Синтетическая совместная привязка', confirmed: true });
      }, { scope: { materialIds: [scoped.materialId] } });
      const jointContext = await analysisRepository.readAnalysisContext({ type: 'company', id: ownerId });
      assert.deepEqual(jointContext.materials.find(material => material.id === scoped.materialId)!.projectIds,[related.id]);
    });

    await t.test('withdrawn automatic identity clears the record association and invalidates the published aggregate without rewriting history', async () => {
      const withdrawn = await createProject(actor, { name: 'Искусственный объект для отзыва связи', address: 'Тестовая улица, 21', regionId: 'vko', cityId: 'oskemen', companyId: companySubject.id, reason: 'Изолированная проверка отзыва принадлежности' });
      const target = { projectId: withdrawn.id, projectName: withdrawn.name, address: withdrawn.address, city: withdrawn.city };
      const normalized = document('official-page', 'withdrawn-identity', 'Искусственный объект для отзыва связи расположен по адресу Тестовая улица, 21.');
      normalized.identity = { status: 'matched', subject: { type: 'project', id: withdrawn.id }, method: 'programmatic', reasons: ['Название и адрес'], evidence: [{ sourceUrl: normalized.url, locator: 'test:project', quote: withdrawn.address }] };
      const saved = await ingestSourceRecord({ normalized, target, immediateAnalysis: true });
      const request: AnalysisRequest = { jobId: saved.analysisJobId!, subject: { type: 'material', id: saved.materialId }, sourceVersionIds: [saved.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION };
      assert.equal((await processAnalysisJob(request, { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits })).status, 'published');
      await checkpoint(withdrawn.id);
      const history = await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE subject_id=$1 ORDER BY id', [withdrawn.id]);
      normalized.identity = { ...normalized.identity, status: 'ambiguous', subject: null, reasons: ['Принадлежность отозвана'] };
      await ingestSourceRecord({ normalized, target });
      const record = await getPool().query('SELECT project_id FROM source_records WHERE material_id=$1', [saved.materialId]);
      assert.equal(record.rows[0]!.project_id, null);
      const current = (await getPool().query('SELECT payload FROM projects WHERE id=$1', [withdrawn.id])).rows[0]!.payload;
      assert.equal(current.report.status, 'ready');
      assert.equal(current.updateStatus, 'ready');
      assert.deepEqual(current.report.report.inputVersionIds, []);
      assert.equal(current.unknownCount, 6);
      assert.deepEqual((await analysisRepository.readAnalysisContext({ type: 'project', id: withdrawn.id })).sourceVersions, []);
      assert.deepEqual((await getPool().query('SELECT id,payload,analysis_body FROM report_versions WHERE id=ANY($1::text[]) ORDER BY id', [history.rows.map(row => row.id)])).rows, history.rows);
    });

    await t.test('superseded public material remains readable but cannot enter a new project or company report', async () => {
      const replacementProject = await createProject(actor, { name: 'Искусственный объект замены выписки', address: 'Тестовая улица, 22', regionId: 'vko', cityId: 'oskemen', companyId: companySubject.id, reason: 'Проверка замены промежуточного материала исходными данными' });
      const old = await ingestSourceRecord({ normalized: document('official-page', 'superseded-excerpt', 'Прежняя промежуточная выписка тестового источника.'), projectId: replacementProject.id });
      const replacement = await ingestSourceRecord({ normalized: document('official-page', 'automatic-replacement', 'Новая автоматически полученная версия тестового источника.'), projectId: replacementProject.id });
      await mutateState(state => {
        state.materials.find(material => material.id === old.materialId)!.metadata.supersededByMaterialId = replacement.materialId;
      }, { scope: { materialIds: [old.materialId] } });
      const projectContext = await analysisRepository.readAnalysisContext({ type: 'project', id: replacementProject.id });
      assert.deepEqual(projectContext.sourceVersions.map(version => version.id), [replacement.sourceVersionId]);
      const companyContext = await analysisRepository.readAnalysisContext(companySubject);
      assert.equal(companyContext.sourceVersions.some(version => version.id === old.sourceVersionId), false);
      assert.equal(companyContext.sourceVersions.some(version => version.id === replacement.sourceVersionId), true);
      const historical = await analysisRepository.readAnalysisContext({ type: 'material', id: old.materialId }, [old.sourceVersionId]);
      assert.deepEqual(historical.sourceVersions.map(version => version.id), [old.sourceVersionId]);
    });

    await t.test('source-defined author and technical supervision remain project participants and enter its analysis scope without becoming the developer', async () => {
      const supervised = await createProject(actor, { name: 'Искусственный объект с надзором', address: 'Тестовая улица, 28', regionId: 'vko', cityId: 'oskemen', companyId: 'public-scope-company', reason: 'Изолированная проверка ролей участников источника' });
      const text = 'Авторский надзор: ТОО «Проект Восток», БИН 510740008285.\nТехнический надзор: ТОО «Контроль Восток», БИН 510740008286.';
      const normalized = document('homeportal-detail', 'source-supervision-roles', text, { publicFactsPermitted: true, publicFactsBasis: 'Искусственные институциональные сведения изолированной проверки ролей, без персональных данных.' });
      normalized.identity = { status: 'matched', subject: { type: 'project', id: supervised.id }, method: 'programmatic', evidence: [], reasons: ['Authored synthetic project-identity proof'] };
      normalized.participants = [
        { name: 'ТОО «Проект Восток»', bin: '510740008285', role: 'designer_supervisor', provenance: { sourceUrl: normalized.url, locator: 'json:$.companyData.supervisingData', quote: '510740008285' } },
        { name: 'ТОО «Контроль Восток»', bin: '510740008286', role: 'technical_supervisor', provenance: { sourceUrl: normalized.url, locator: 'json:$.companyData.technicalSupervisingData', quote: '510740008286' } },
      ];
      const ingested = await ingestSourceRecord({ normalized, projectId: supervised.id });
      const saved = await getProject(supervised.id);
      assert.equal(saved!.participants.find(participant => participant.role === 'designer_supervisor')?.bin, '510740008285');
      assert.equal(saved!.participants.find(participant => participant.role === 'technical_supervisor')?.bin, '510740008286');
      assert.equal(saved!.companyId, 'public-scope-company');
      const context = await analysisRepository.readAnalysisContext({ type: 'project', id: supervised.id });
      assert.ok(context.scope.companyBins.includes('510740008285'));
      assert.ok(context.scope.companyBins.includes('510740008286'));
      assert.ok(context.sourceVersions.some(version => version.id === ingested.sourceVersionId));
    });

    await t.test('publishing dependent analysis cancels only obsolete analysis, never the waiting research root or capture work', async () => {
      const ownerId = 'protected-dependency-company';
      await mutateState(state => {
        state.companies.push({ id: ownerId, name: 'Тестовая компания продолжения сбора', formerNames: [], description: '',
          legalEntities: [], relations: [], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [],
          report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic: false, dataset: 'production' });
      }, { scope: { companyIds: [ownerId] } });
      const protectedProject = await createProject(actor, { name: 'Объект продолжения сбора', address: 'Тестовая улица, 88',
        regionId: 'vko', cityId: 'oskemen', companyId: ownerId, reason: 'Изолированная проверка отмены устаревшего анализа' });
      const protectedSubject = { type: 'project' as const, id: protectedProject.id };
      const ownerSubject = { type: 'company' as const, id: ownerId };
      const dependentMaterial = await ingestSourceRecord({ normalized: document('official-page', 'protected-dependent-material',
        'Искусственная публикация для проверки продолжения сбора.'), projectId: protectedProject.id, immediateAnalysis: true });
      assert.equal((await processAnalysisJob({ jobId: dependentMaterial.analysisJobId!, subject: { type: 'material', id: dependentMaterial.materialId },
        sourceVersionIds: [dependentMaterial.sourceVersionId], rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION },
        { repository: analysisRepository, runner, model: 'gpt-6-luna', limits: recoveryLimits })).status, 'published');
      const waiting = await mutateState(state => {
        const specifications = [
          { kind: 'discovery' as const, operation: 'research', key: 'protected-research-root' },
          { kind: 'discovery' as const, operation: 'research-source', key: 'protected-research-source' },
          { kind: 'fetch' as const, operation: 'capture', key: 'protected-capture-child' },
          { kind: 'analysis' as const, operation: 'analysis', key: 'obsolete-dependent-analysis' },
        ];
        return specifications.map(specification => {
          const job = createJobInState(state, { kind: specification.kind, key: specification.key, subject: specification.kind === 'analysis' ? ownerSubject : protectedSubject, payload: { operation: specification.operation } });
          job.status = 'waiting';
          return { id: job.id, kind: job.kind, operation: specification.operation };
        });
      }, { scope: { subjects: [protectedSubject, ownerSubject] } });
      await analysisRepository.enqueueDependentAnalysis({ type: 'material', id: dependentMaterial.materialId }, [dependentMaterial.sourceVersionId], RULES_VERSION);
      const rows = await getPool().query<{ payload: { id: string; status: string; cancelRequested: boolean; error: string | null; payload: { operation: string } } }>('SELECT payload FROM jobs WHERE id=ANY($1::text[])', [waiting.map(job => job.id)]);
      for (const expected of waiting) {
        const actual = rows.rows.find(row => row.payload.id === expected.id)!.payload;
        assert.equal(actual.payload.operation, expected.operation);
        assert.equal(actual.status, expected.kind === 'analysis' ? 'cancelled' : 'waiting');
        assert.equal(actual.cancelRequested, expected.kind === 'analysis');
        if (expected.kind !== 'analysis') assert.equal(actual.error, null);
      }
      const triggerReportId=(await getMaterial(dependentMaterial.materialId))!.report.report!.id;
      const dependent=(await getPool().query<{id:string}>("SELECT id FROM jobs WHERE subject_type='company' AND subject_id=$1 AND payload->'payload'->>'triggerReportId'=$2 AND status='queued'",[ownerId,triggerReportId])).rows[0]!;
      assert.ok(dependent);
      await mutateState(state=>{state.jobs.find(job=>job.id===dependent.id)!.status='waiting';},{scope:{jobIds:[dependent.id]}});
      const newer=await ingestSourceRecord({normalized:document('official-page','new-dependent-trigger','Новый искусственный источник для проверки продолжения сбора.'),projectId:protectedProject.id,immediateAnalysis:true});
      const published=await processAnalysisJob({jobId:newer.analysisJobId!,subject:{type:'material',id:newer.materialId},sourceVersionIds:[newer.sourceVersionId],rulesVersion:RULES_VERSION,analysisVersion:ANALYSIS_VERSION},{repository:analysisRepository,runner,model:'gpt-6-luna',limits:recoveryLimits});
      assert.equal(published.status,'published',JSON.stringify(published));
      assert.equal((await getPool().query<{status:string}>('SELECT status FROM jobs WHERE id=$1',[dependent.id])).rows[0]!.status,'cancelled');
      await analysisRepository.enqueueDependentAnalysis({type:'material',id:dependentMaterial.materialId},[dependentMaterial.sourceVersionId],RULES_VERSION);
      const runnable=async()=> (await getPool().query<{id:string}>("SELECT id FROM jobs WHERE subject_type='company' AND subject_id=$1 AND payload->'payload'->>'triggerReportId'=$2 AND status='queued'",[ownerId,triggerReportId])).rows.map(row=>row.id);
      const replacement=await runnable();
      assert.equal(replacement.length,1,'A restored trigger needs exactly one runnable dependent');
      assert.notEqual(replacement[0],dependent.id);
      await analysisRepository.enqueueDependentAnalysis({type:'material',id:dependentMaterial.materialId},[dependentMaterial.sourceVersionId],RULES_VERSION);
      assert.deepEqual(await runnable(),replacement);
      await mutateState(state=>{const job=state.jobs.find(job=>job.id===replacement[0])!;job.status='cancelled';job.cancelRequested=true;job.error='Отменено пользователем';},{scope:{jobIds:replacement}});
      await analysisRepository.enqueueDependentAnalysis({type:'material',id:dependentMaterial.materialId},[dependentMaterial.sourceVersionId],RULES_VERSION);
      assert.deepEqual(await runnable(),[],'An operator cancellation must not be revived');
    });

    await t.test('current source AI revocation denies direct analysis and removes its evidence from aggregates', async () => {
      await mutateState(state => { state.sources.find(source => source.id === 'official-page')!.config.aiUse = false; }, { scope: { sourceIds: ['official-page'] } });
      await assert.rejects(analysisRepository.readAnalysisContext({ type: 'material', id: derivative.materialId }, [derivative.sourceVersionId]), /ИИ|разреш|доступ/);
      const context = await analysisRepository.readAnalysisContext(projectSubject);
      const admitted = new Set(context.sourceVersions.map(version => version.id));
      assert.ok(!admitted.has(derivative.sourceVersionId));
      assert.ok(!context.materials.some(material => material.id === derivative.materialId));
      for (const fragment of context.evidence) assert.ok(admitted.has(fragment.sourceVersionId));
      for (const reading of context.readingContexts) assert.ok(admitted.has(reading.sourceVersionId));
      for (const report of [...context.materialReports, ...(context.projectReports ?? []), ...(context.previousReport ? [context.previousReport] : [])]) {
        for (const versionId of report.source_versions) assert.ok(admitted.has(versionId), 'An old report must not reintroduce a revoked source');
        for (const finding of report.findings) for (const citation of finding.evidence) assert.ok(admitted.has(citation.sourceVersionId));
      }
    });

    await t.test('an exact parcel confirmation replaces an existing candidate without duplicating its immutable capture', async () => {
      const parcelProject = await createProject(actor, { name: 'Искусственная проверка участка', address: 'Тестовый адрес участка', regionId: 'vko', cityId: 'oskemen', companyId: 'public-scope-company', reason: 'Изолированная проверка повторного сопоставления участка' });
      const capture = document('official-page', 'parcel-binding-transition', 'Искусственный контур земельного участка.');
      capture.geometries = [{
        kind: 'land_parcel', geometry: { type: 'Polygon', coordinates: [[[82.619, 49.917], [82.620, 49.917], [82.620, 49.918], [82.619, 49.918], [82.619, 49.917]]] },
        crs: 'EPSG:4326', originalCrs: 'EPSG:4326', accuracy: 'official', validation: 'valid', warnings: [],
        provenance: { sourceUrl: capture.url, locator: 'feature:test-parcel:geometry', quote: 'Искусственный контур земельного участка.' },
      }];
      const first = await ingestSourceRecord({ normalized: capture, projectId: parcelProject.id });
      const candidate = (await getProject(parcelProject.id))!.geometries.find(geometry => geometry.kind === 'land_parcel')!;
      assert.equal(candidate.relation, 'candidate');
      const immutableBefore = (await getPool().query('SELECT id,payload FROM source_versions WHERE id=$1', [first.sourceVersionId])).rows;

      capture.geometries[0]!.relation = 'confirmed';
      const refreshed = await ingestSourceRecord({ normalized: capture, projectId: parcelProject.id });
      const parcels = (await getProject(parcelProject.id))!.geometries.filter(geometry => geometry.kind === 'land_parcel');
      assert.equal(parcels.length, 1, 'Refining a binding must not draw two copies of the same parcel');
      assert.equal(parcels[0]!.id, candidate.id);
      assert.equal(parcels[0]!.relation, 'confirmed');
      assert.equal(refreshed.sourceVersionId, first.sourceVersionId);
      assert.deepEqual((await getPool().query('SELECT id,payload FROM source_versions WHERE id=$1', [first.sourceVersionId])).rows, immutableBefore);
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
