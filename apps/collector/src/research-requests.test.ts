import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { getAdapter, krishaProjectsAdapter } from '../../../packages/connectors/src/index.js';
import { createDemoData } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { createJobInState } from '../../../packages/db/src/queue.js';
import { emptyState } from '../../../packages/db/src/state.js';
import { ensureResearchMaterialAnalysesInState, researchDetail, researchReportOutcome, researchRequestSchema, type ResearchProgress, type PersistedResearchInput } from '../../../packages/db/src/research-requests.js';
import { projectTarget } from './targets.js';
import { prepareResearchNormalized } from './research-requests.js';
import { guardResearchPhase } from '../../../packages/db/src/source-links.js';

test('arbitrary unprepared names need neither an existing project nor a BIN; unknown address stays absent', () => {
  assert.equal(researchRequestSchema.safeParse({ name: 'Неподготовленный берег 42 / очередь Б', knownFacts: 'БИН и адрес пока неизвестны' }).success, true);
  assert.equal(researchRequestSchema.safeParse({ name: 'A' }).success, true);
  assert.equal(researchRequestSchema.safeParse({ name: 'Дом', website: 'https://user:password@example.org' }).success, false);
  assert.equal(researchRequestSchema.safeParse({ name: 'Дом', website: 'http://127.0.0.1/internal' }).success, false);
  const project = structuredClone(createDemoData().projects[0]!);
  Object.assign(project, { address: '', participants: [], companyId: null, identityStatus: 'needs_review' });
  const target = projectTarget(project, []);
  assert.equal(Object.hasOwn(target, 'address'), false);
  assert.deepEqual(target.bins, []);
  assert.deepEqual(target.companies, []);
});

test('the keyless Krisha catalogue is an ordinary project source with limited factual publication, not a whole-site licence', () => {
  const source = createSources().find(source => source.id === 'krisha-projects')!;
  assert.ok(source);
  assert.equal(source.adapterId, 'krisha-projects');
  assert.equal(getAdapter(source.adapterId), krishaProjectsAdapter);
  assert.equal(source.enabled, true);
  assert.equal(source.discoveryEnabled, true);
  assert.equal(source.authorization, 'none');
  assert.equal(source.config.automatedCollection, true);
  assert.equal(source.config.searchable, true);
  assert.equal(source.config.targetRequirements, 'project');
  assert.equal(source.config.publicFacts, true);
  assert.equal(source.config.publicDisplay, false);
  assert.equal(source.config.credentialsEnv, undefined);
  assert.match(source.rights, /не означает лицензию/);
});

test('same-name other construction phases and unconfirmed native city/object selection remain candidates', async () => {
  const target = { projectId: 'pending-project', projectName: 'Берег', city: 'Оскемен' };
  const text = 'ЖК Берег в Оскемене. Очередь 2 строится отдельно.';
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: 'article', url: 'https://example.org/article', title: 'Берег — очередь 2', kind: 'news', fetchedAt: new Date().toISOString(),
    rawHash: 'a'.repeat(64), significantHash: 'b'.repeat(64), normalizedHash: 'c'.repeat(64), parserVersion: 'test', text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata: {}, warnings: [],
    identity: matchSourceTarget(text, target, 'https://example.org/article') };
  assert.equal(normalized.identity?.status, 'matched');
  guardResearchPhase(normalized, target);
  assert.equal(normalized.identity?.status, 'ambiguous');
  assert.equal(normalized.identity?.subject, null);
  for (const body of ['ЖК Берег в Оскемене, очередь 2, строится отдельно.', 'ЖК Берег в Оскемене. Очередь 2 строится отдельно.']) {
    const article = { ...structuredClone(normalized), title: 'Новости строительства', text: body, identity: matchSourceTarget(body, target, normalized.url) };
    assert.equal(article.identity.status, 'matched');
    guardResearchPhase(article, target);
    assert.equal(article.identity.status, 'ambiguous', 'a generic title must not hide the phase declared in the target body');
  }
  const otherBody = 'ЖК Берег в Оскемене получил новый парк, рядом ЖК Дальний строит очередь 2.';
  const other = { ...structuredClone(normalized), title: 'Новости строительства', text: otherBody, identity: matchSourceTarget(otherBody, target, normalized.url) };
  guardResearchPhase(other, target);
  assert.equal(other.identity.status, 'matched', 'another named project owns its own phase, not the target article as a whole');
  const model = { ...structuredClone(normalized), identity: { ...matchSourceTarget(text, target, normalized.url), method: 'model' as const } };
  guardResearchPhase(model, target);
  assert.equal(model.identity.status, 'ambiguous', 'a semantic verdict cannot promote an explicit other-phase binding');
  for (const sample of [{ cityId: 99, unique: true, name: 'Берег' }, { cityId: 73, unique: false, name: 'Берег' }, { cityId: 73, unique: true, name: 'Берег очередь 2' }]) {
    const native = { ...structuredClone(normalized), sourceId: 'homeportal-search', title: sample.name, project: { name: sample.name, address: null, stage: 'unknown' as const, parts: [] }, metadata: { sourceCity: { id: sample.cityId } } };
    await prepareResearchNormalized(native, { requestId: 'request', sourceJobId: 'source', regionId: 'oskemen', target, nativeUnique: sample.unique, nativeCityId: '73' });
    assert.equal(native.identity?.status, 'ambiguous');
    assert.equal(native.identity?.subject, null);
    assert.equal('researchNativeIdentityConfirmed' in native.metadata, false);
  }
});

test('Krisha native identity cannot be manufactured from matching advertising text or an unverified native candidate', async () => {
  const target = { projectId: 'krisha-pending-project', projectName: 'Новый Горизонт', city: 'Оскемен' };
  const text = 'ЖК Новый Горизонт в Оскемене. Рекламное описание и отметка «Есть документы на ЖК» не подтверждают конкретный объект каталога.';
  const normalized: NormalizedSourceRecord = { sourceId: 'krisha-projects', externalId: '905811', url: 'https://krisha.kz/complex/show/ust-kamenogorsk/native-catalogue-result/',
    title: target.projectName, kind: 'project', fetchedAt: new Date().toISOString(), rawHash: 'a'.repeat(64), significantHash: 'b'.repeat(64), normalizedHash: 'c'.repeat(64),
    parserVersion: 'test', text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [],
    project: { name: target.projectName, address: null, stage: 'construction', parts: [], externalCityId: '224' },
    metadata: { nativeIdentityVerified: true, sourceReported: { id: 905811, name: target.projectName, region: 'Усть-Каменогорск' } },
    identity: matchSourceTarget(text, target, 'https://krisha.kz/complex/show/ust-kamenogorsk/native-catalogue-result/') };
  assert.equal(normalized.identity?.status, 'matched', 'Generic advertising text can match words but cannot substitute for the native protocol');
  for (const variant of [
    { name: 'native discovery missing', apply(record: NormalizedSourceRecord) { delete record.metadata.nativeIdentityVerified; } },
    { name: 'other native city', apply(record: NormalizedSourceRecord) { record.metadata.sourceReported = { id: 905811, name: target.projectName, region: 'Алматы' }; } },
    { name: 'other native ID', apply(record: NormalizedSourceRecord) { record.metadata.sourceReported = { id: 905812, name: target.projectName, region: 'Усть-Каменогорск' }; } },
    { name: 'another queue', apply(record: NormalizedSourceRecord) { record.project!.name += ' очередь 2'; } },
    { name: 'model verdict', apply(record: NormalizedSourceRecord) { record.identity!.method = 'model'; } },
    { name: 'ambiguous catalog entry', apply(record: NormalizedSourceRecord) { record.identity = { ...record.identity!, status: 'ambiguous', subject: null }; } },
  ]) {
    const candidate = structuredClone(normalized);
    variant.apply(candidate);
    await prepareResearchNormalized(candidate, { requestId: 'unused-request', sourceJobId: 'unused-source', regionId: 'oskemen', target });
    assert.equal(candidate.identity?.status, 'ambiguous', variant.name);
    assert.equal(candidate.identity?.subject, null, variant.name);
    assert.equal(candidate.metadata.researchNativeIdentityConfirmed, undefined, variant.name);
  }
});

test('source-backed supervision participants are query targets, never promoted developer names', () => {
  const data = createDemoData();
  const project = structuredClone(data.projects[0]!);
  const companies = structuredClone(data.companies.slice(0, 4));
  const roles = ['developer', 'authorized_company', 'designer_supervisor', 'technical_supervisor'] as const;
  assert.equal(companies.length, roles.length);
  for (const company of companies) { company.dataset = 'production'; company.synthetic = false; }
  project.companyId = companies[0]!.id;
  project.participants = companies.map((company, index) => ({ ...project.participants[0]!, role: roles[index]!, confirmed: true,
    legalEntityId: company.legalEntities[0]!.id, legalEntityName: company.legalEntities[0]!.name, bin: company.legalEntities[0]!.bin }));
  const target = projectTarget(project, companies);
  assert.deepEqual(target.companies?.map(company => company.id), companies.map(company => company.id));
  for (const company of companies) assert.ok(target.bins?.includes(company.legalEntities[0]!.bin));
  assert.ok(target.developerNames?.includes(companies[0]!.name));
  assert.ok(!target.developerNames?.includes(companies[2]!.name));
  assert.ok(!target.developerNames?.includes(companies[3]!.name));
});

test('a confirmed mentioned organization is a legal-company check target, never a developer alias or primary company', () => {
  const data = createDemoData();
  const project = structuredClone(data.projects[0]!);
  const company = structuredClone(data.companies[0]!);
  company.dataset = 'production'; company.synthetic = false;
  const entity = company.legalEntities[0]!;
  project.companyId = null; project.companyName = 'Компания не установлена';
  project.participants = [{ ...project.participants[0]!, legalEntityId: entity.id, legalEntityName: entity.name, bin: entity.bin, role: 'mentioned', confirmed: true }];
  const target = projectTarget(project, [company]);
  assert.deepEqual(target.bins, [entity.bin]);
  assert.deepEqual(target.companies?.map(mapping => mapping.id), [company.id]);
  assert.deepEqual(target.developerNames, []);
  assert.equal(target.companyId, undefined); assert.equal(project.companyId, null);
});

test('a superseded aggregate and failed replacement cannot advertise an overlapping old report; an exact cache success can', () => {
  const data = createDemoData();
  const state = emptyState('production');
  const project = structuredClone(data.projects[0]!);
  const report = project.report.report!;
  const existing = structuredClone(data.materials[0]!);
  const additional = structuredClone(data.materials[1]!);
  additional.versions[0]!.sourceVersionId = 'new-collected-source-version';
  report.inputVersionIds = [existing.versions[0]!.sourceVersionId];
  state.projects.push(project); state.materials.push(existing, additional); state.reportArchive.push(report);
  const request: PersistedResearchInput = { name: project.name, cityId: project.cityId, city: project.city, actorId: 'admin' };
  const root = createJobInState(state, { kind: 'discovery', key: 'superseded-research', subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id, request } });
  root.createdAt = '2026-10-15T08:00:00.000Z';
  const aggregate = createJobInState(state, { kind: 'analysis', key: 'superseded-aggregate', subject: root.subject, payload: { researchRequestId: root.id } });
  const replacement = createJobInState(state, { kind: 'analysis', key: 'failed-replacement', subject: root.subject, payload: { researchRequestId: root.id } });
  aggregate.status = 'completed'; aggregate.result = { status: 'superseded', reportId: report.id }; aggregate.payload.supersededByJobId = replacement.id;
  replacement.status = 'failed'; replacement.error = 'Provider failed while analysing the additional source';
  const progress: ResearchProgress = { status: 'analysing', firstResultAt: root.createdAt, finishedAt: null, planned: true, expanded: true, materialIds: [existing.id, additional.id], aggregateJobId: aggregate.id };
  root.result = progress;
  const snapshot = { root, request, progress, jobs: [aggregate, replacement], state, project };
  for (const timestamp of ['2025-01-01T00:00:00.000Z', '2026-10-15T08:01:00.000Z']) {
    report.publishedAt = timestamp;
    assert.deepEqual(researchReportOutcome(snapshot), { status: 'failed', reportId: null, error: replacement.error });
    assert.equal(researchDetail(snapshot).reportUrl, null, 'neither one shared native version nor a later publication timestamp proves this request succeeded');
  }
  aggregate.status = 'cancelled'; aggregate.cancelRequested = true; aggregate.error = 'analysis_validation_or_processing_failed: Задание остановлено оператором';
  replacement.status = 'queued';
  assert.deepEqual(researchReportOutcome(snapshot), { status: 'pending', reportId: null }, 'Automatic cancellation supersession follows the replacement');
  replacement.status = 'completed'; replacement.result = { status: 'published', reportId: report.id };
  assert.deepEqual(researchReportOutcome(snapshot), { status: 'published', reportId: report.id });
  root.payload.researchMaterialSelectionFingerprint = 'new-current-extraction-and-labels';
  replacement.payload.researchMaterialSelectionFingerprint = 'previous-selection';
  assert.deepEqual(researchReportOutcome(snapshot), { status: 'pending', reportId: null }, 'A previously published aggregate cannot settle a newly selected material attempt');
  assert.equal(researchDetail(snapshot).reportUrl, null);
  replacement.payload.researchMaterialSelectionFingerprint = root.payload.researchMaterialSelectionFingerprint;
  assert.deepEqual(researchReportOutcome(snapshot), { status: 'published', reportId: report.id });
  replacement.status = 'cancelled'; replacement.cancelRequested = true;
  assert.equal(researchReportOutcome(snapshot).status, 'failed', 'A stopped replacement is not permission to resume another job');
  delete root.payload.researchMaterialSelectionFingerprint;
  aggregate.status = 'completed'; aggregate.cancelRequested = false; aggregate.error = null;
  aggregate.result = { status: 'already_published', reportId: report.id };
  progress.materialIds = [existing.id]; state.materials = [existing];
  report.publishedAt = '2025-01-01T00:00:00.000Z';
  assert.deepEqual(researchReportOutcome(snapshot), { status: 'published', reportId: report.id });
  assert.equal(researchDetail(snapshot).reportUrl, `/reports/${report.id}`);
  aggregate.result = { reportId: report.id };
  assert.equal(researchReportOutcome(snapshot).status, 'failed', 'durable completed without an explicit successful pipeline result is not success');
  aggregate.result = { status: 'published', reportId: report.id };
  progress.reportId = report.id; progress.finishedAt = '2026-10-15T08:02:00.000Z'; progress.status = 'completed'; root.status = 'completed';
  project.report.report = { ...structuredClone(report), id: 'later-independent-report' };
  assert.equal(researchDetail(snapshot).reportUrl, `/reports/${report.id}`, 'a finished request retains its exact saved historical report');
});

test('research detail reports saved candidates and actual source failures without private text or credentials', () => {
  const original = process.env.SAQ_RESEARCH_TEST_SECRET;
  process.env.SAQ_RESEARCH_TEST_SECRET = 'test-research-private-secret';
  try {
    const data = createDemoData();
    const state = emptyState('production');
    state.regions = data.regions;
    const source = createSources().find(source => source.id === 'developer-page')!;
    source.config.credentialsEnv = { bearerToken: 'SAQ_RESEARCH_TEST_SECRET' };
    state.sources.push(source);
    const project = structuredClone(data.projects[0]!);
    Object.assign(project, { id: 'pending-research', identityStatus: 'needs_review', address: '', materialIds: [], participants: [], companyId: null, report: { status: 'missing', report: null, history: [], lastError: null } });
    state.projects.push(project);
    const material = structuredClone(data.materials[0]!);
    material.id = 'saved-candidate'; material.sourceId = source.id; material.sourceName = source.name; material.links = []; material.rights = 'metadata_only';
    material.url = 'https://example.org/article?token=test-research-private-secret';
    material.versions[0]!.text = 'Непубличный текст не должен попасть в JSON';
    material.versions[0]!.fragments = [{ id: 'private', materialId: material.id, sourceVersionId: material.versions[0]!.sourceVersionId, extractionVersion: 'test', locator: 'private', page: 1, text: 'Непубличный текст', public: false }];
    material.currentVersionId = material.versions[0]!.id;
    state.materials.push(material);
    const request: PersistedResearchInput = { name: 'Новый объект', cityId: 'oskemen', city: 'Оскемен', actorId: 'admin', knownFacts: 'Непроверенное утверждение не должно стать источником' };
    const root = createJobInState(state, { kind: 'discovery', key: 'projection-request', subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id, request } });
    const progress: ResearchProgress = { status: 'collecting', firstResultAt: new Date().toISOString(), finishedAt: null, planned: true, expanded: true, materialIds: [material.id] };
    root.result = progress;
    const child = createJobInState(state, { kind: 'discovery', key: 'projection-child', sourceId: source.id, payload: { operation: 'research-source', researchRequestId: root.id } });
    child.status = 'failed'; child.error = 'Authorization: Bearer test-research-private-secret\nОшибка /home/service/storage/private/ab/' + 'c'.repeat(64);
    child.result = { materials: [material.id], access: { status: 'error', message: child.error } };
    const snapshot = { root, request, progress, jobs: [child], state, project };
    let detail = researchDetail(snapshot);
    assert.equal(detail.materialCount, 1);
    assert.equal(detail.materials[0]?.association, 'candidate');
    assert.equal(detail.materials[0]?.excerpt, undefined);
    assert.equal(detail.materials[0]?.url, null);
    assert.equal(detail.sources[0]?.status, 'failed');
    assert.equal(detail.sources[0]?.count, 1);
    assert.equal(detail.projectUrl, null);
    assert.equal(detail.reportUrl, null);
    assert.equal(JSON.stringify(detail).includes(process.env.SAQ_RESEARCH_TEST_SECRET!), false);
    assert.equal(JSON.stringify(detail).includes('/home/service'), false);
    assert.equal(JSON.stringify(detail).includes('Непроверенное утверждение'), false);
    material.rights = 'public';
    material.versions[0]!.fragments.push({ ...material.versions[0]!.fragments[0]!, id: 'public', text: 'Разрешенный факт из источника', public: true });
    detail = researchDetail(snapshot);
    assert.equal(detail.materials[0]?.excerpt, 'Разрешенный факт из источника');
    assert.equal(JSON.stringify(detail).includes('Непубличный текст'), false);
    const selected = material.versions.find(version => version.id === material.currentVersionId)!;
    for (const status of ['partial', 'unavailable', 'reviewed'] as const) {
      selected.metadata = { pageReview: { rawHash: selected.rawHash, status, storageKey: `private/ab/${'c'.repeat(64)}`, reason: 'PRIVATE_MODEL_REASON', captureHash: 'PRIVATE_CAPTURE_HASH' } };
      const projected = researchDetail(snapshot);
      assert.equal(projected.materials[0]?.readingStatus, status);
      assert.doesNotMatch(JSON.stringify(projected), /private\/ab|PRIVATE_MODEL_REASON|PRIVATE_CAPTURE_HASH|storageKey|pageReview/u);
    }
    selected.metadata = { pageReview: { rawHash: 'different-immutable-capture', status: 'reviewed' } };
    material.metadata = { pageReview: { rawHash: selected.rawHash, status: 'reviewed' } };
    assert.equal(researchDetail(snapshot).materials[0]?.readingStatus, undefined, 'Neither a stale version pointer nor latest material metadata can declare this capture reviewed');
    selected.metadata.materialCaptureStatus = 'unavailable';
    assert.equal(researchDetail(snapshot).materials[0]?.readingStatus, 'unavailable');
  } finally { if (original === undefined) delete process.env.SAQ_RESEARCH_TEST_SECRET; else process.env.SAQ_RESEARCH_TEST_SECRET = original; }
});

test('current material attempts follow extraction selection and shared labels, share active work and never retry one failed request indefinitely', () => {
  const data = createDemoData();
  const state = emptyState('production');
  const source = createSources().find(source => source.id === 'official-page')!;
  source.config = { ...source.config, aiUse: true };
  state.sources.push(source);
  const project = structuredClone(data.projects[0]!);
  project.companyId = null; project.participants = []; project.identityStatus = 'confirmed';
  state.projects.push(project);
  const material = structuredClone(data.materials[0]!);
  material.sourceId = source.id; material.rights = 'public'; material.metadata = {};
  material.links = [{ id: 'current-project-link', subject: { type: 'project', id: project.id }, confirmed: true, partIds: [], legalEntityId: null, basis: 'Stored source identity', validFrom: null, validTo: null }];
  const version = material.versions.find(version => version.id === material.currentVersionId)!;
  version.extractionStatus = 'ready'; version.metadata = {}; version.text = 'Stored public source.';
  version.fragments = [{ id: 'current-public-fragment', materialId: material.id, sourceVersionId: version.sourceVersionId, extractionVersion: version.extractionVersion, page: 1, locator: 'page:1', text: version.text, public: true }];
  material.versions = [version];
  state.materials.push(material);
  const root = createJobInState(state, { kind: 'discovery', key: 'current-selection-request', subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id } });
  const [first] = ensureResearchMaterialAnalysesInState(state, root);
  assert.ok(first); assert.equal(first.status, 'queued');
  assert.equal(ensureResearchMaterialAnalysesInState(state, root)[0]?.id, first.id);
  const shared = createJobInState(state, { kind: 'discovery', key: 'shared-current-selection-request', subject: root.subject, payload: { operation: 'research-request', projectId: project.id } });
  assert.equal(ensureResearchMaterialAnalysesInState(state, shared)[0]?.id, first.id, 'Concurrent requests share the same current attempt');
  first.status = 'failed'; first.error = 'Captured invalid narrative'; first.result = { status: 'failed' };
  assert.equal(ensureResearchMaterialAnalysesInState(state, root)[0]?.id, first.id);
  assert.equal(ensureResearchMaterialAnalysesInState(state, shared)[0]?.id, first.id);
  const next = createJobInState(state, { kind: 'discovery', key: 'new-current-selection-request', subject: root.subject, payload: { operation: 'research-request', projectId: project.id } });
  const [replacement] = ensureResearchMaterialAnalysesInState(state, next);
  assert.ok(replacement); assert.notEqual(replacement.id, first.id); assert.equal(first.status, 'failed');
  assert.equal(ensureResearchMaterialAnalysesInState(state, next)[0]?.id, replacement.id);
  assert.equal(replacement.payload.researchMaterialAttemptKey, replacement.id, 'A fresh durable attempt carries its own run namespace');
  const legacyStopped = createJobInState(state, { kind: 'analysis', key: 'legacy-cancelled-extraction', subject: { type: 'material', id: material.id }, inputVersionIds: [version.sourceVersionId] });
  legacyStopped.status = 'cancelled'; legacyStopped.cancelRequested = true;
  const legacyBefore = structuredClone(legacyStopped);

  const revised = { ...structuredClone(version), id: `${material.id}-revised-extraction`, extractionVersion: 'revised-parser', version: version.version + 1 };
  revised.fragments = version.fragments.map(fragment => ({ ...fragment, id: 'revised-fragment', extractionVersion: revised.extractionVersion }));
  material.versions.push(revised); material.currentVersionId = revised.id;
  const [reselected] = ensureResearchMaterialAnalysesInState(state, next);
  assert.ok(reselected); assert.notEqual(reselected.id, replacement.id);
  assert.deepEqual(reselected.inputVersionIds, replacement.inputVersionIds, 'Semantic source IDs alone cannot identify an extraction');
  assert.deepEqual(legacyStopped, legacyBefore, 'A legacy cancellation stays cancelled but cannot cancel a later immutable extraction with the same semantic ID');
  project.name = 'Corrected shared-source project label';
  const [renamed] = ensureResearchMaterialAnalysesInState(state, next);
  assert.ok(renamed); assert.notEqual(renamed.id, reselected.id);
  const other = { ...structuredClone(project), id: 'other-shared-project', name: 'Another confirmed project' };
  state.projects.push(other);
  material.links.push({ ...material.links[0]!, id: 'shared-project-link', subject: { type: 'project', id: other.id } });
  const [expanded] = ensureResearchMaterialAnalysesInState(state, next);
  assert.ok(expanded); assert.notEqual(expanded.id, renamed.id);
  assert.deepEqual(legacyStopped, legacyBefore, 'New shared-source bindings do not reactivate or inherit the legacy cancellation');
  expanded.status = 'cancelled'; expanded.cancelRequested = true;
  const later = createJobInState(state, { kind: 'discovery', key: 'after-explicit-current-cancellation', subject: root.subject, payload: { operation: 'research-request', projectId: project.id } });
  const count = state.jobs.length;
  assert.equal(ensureResearchMaterialAnalysesInState(state, later)[0]?.id, expanded.id);
  assert.equal(state.jobs.length, count, 'A new request does not silently reverse an explicit material cancellation');
  assert.equal(expanded.status, 'cancelled');
});

test('automatic current attempts exclude denied/private captures and do not change finished or cancelled requests', () => {
  const data = createDemoData();
  const state = emptyState('production');
  const source = createSources().find(source => source.id === 'official-page')!;
  source.config = { ...source.config, aiUse: true };
  state.sources.push(source);
  const project = structuredClone(data.projects[0]!);
  state.projects.push(project);
  for (const [id, denied] of [['denied-current-material', true], ['private-current-material', false]] as const) {
    const material = structuredClone(data.materials[0]!);
    material.id = id; material.sourceId = source.id; material.rights = denied ? 'public' : 'metadata_only'; material.metadata = { aiUsePermitted: !denied };
    material.links = [{ id: `${id}-link`, subject: { type: 'project', id: project.id }, confirmed: true, partIds: [], legalEntityId: null, basis: 'Stored source identity', validFrom: null, validTo: null }];
    const version = material.versions.find(version => version.id === material.currentVersionId)!;
    version.extractionStatus = 'ready'; version.metadata = {};
    version.fragments = [{ id: `${id}-fragment`, materialId: id, sourceVersionId: version.sourceVersionId, extractionVersion: version.extractionVersion, page: 1, locator: 'page:1', text: 'Not admitted to automatic analysis.', public: denied }];
    state.materials.push(material);
  }
  const root = createJobInState(state, { kind: 'discovery', key: 'rights-current-request', subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id } });
  assert.deepEqual(ensureResearchMaterialAnalysesInState(state, root), []);
  state.materials[0]!.metadata.aiUsePermitted = true;
  root.result = { status: 'partial', firstResultAt: root.createdAt, finishedAt: root.createdAt, planned: true, expanded: true, materialIds: [state.materials[0]!.id] } satisfies ResearchProgress;
  const before = structuredClone(root);
  assert.deepEqual(ensureResearchMaterialAnalysesInState(state, root), []);
  assert.deepEqual(root, before);
  root.result = null; root.cancelRequested = true;
  assert.deepEqual(ensureResearchMaterialAnalysesInState(state, root), []);
  assert.equal(state.jobs.filter(job => job.kind === 'analysis').length, 0);
});

test('collection-only request freezes analysis opt-out independently of later configuration; legacy requests keep analysis route', () => {
  const previous = process.env.RESEARCH_ANALYSIS_ENABLED;
  try {
    process.env.RESEARCH_ANALYSIS_ENABLED = 'true';
    const data = createDemoData();
    const state = emptyState('production');
    const project = structuredClone(data.projects[0]!);
    const material = structuredClone(data.materials[0]!);
    const source = createSources().find(source => source.id === 'official-page')!;
    source.config.aiUse = true;
    material.sourceId = source.id; material.rights = 'public'; material.metadata = { aiUsePermitted: true };
    material.links = [{ id: 'collection-only-link', subject: { type: 'project', id: project.id }, confirmed: true, partIds: [], legalEntityId: null, basis: 'Verified source', validFrom: null, validTo: null }];
    const version = material.versions.find(version => version.id === material.currentVersionId)!;
    version.extractionStatus = 'ready'; version.metadata = {};
    version.fragments = [{ id: 'collection-only-fact', materialId: material.id, sourceVersionId: version.sourceVersionId, extractionVersion: version.extractionVersion, page: 1, locator: 'source:fact', text: 'Проверенный публичный факт источника.', public: true }];
    state.sources.push(source); state.projects.push(project); state.materials.push(material);
    const request: PersistedResearchInput = { name: project.name, cityId: project.cityId, city: project.city, actorId: 'admin', analysisRequested: false };
    const root = createJobInState(state, { kind: 'discovery', key: 'frozen-collection-only', subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id, request } });
    assert.deepEqual(ensureResearchMaterialAnalysesInState(state, root), []);
    assert.equal(state.jobs.some(job => job.kind === 'analysis'), false);
    const legacy = createJobInState(state, { kind: 'discovery', key: 'legacy-analysis-default', subject: root.subject, payload: { operation: 'research-request', projectId: project.id, request: { ...request, analysisRequested: undefined } } });
    assert.equal(ensureResearchMaterialAnalysesInState(state, legacy).length, 1);
  } finally {
    if (previous === undefined) delete process.env.RESEARCH_ANALYSIS_ENABLED;
    else process.env.RESEARCH_ANALYSIS_ENABLED = previous;
  }
});
