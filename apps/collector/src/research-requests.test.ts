import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { createDemoData } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { createJobInState } from '../../../packages/db/src/queue.js';
import { emptyState } from '../../../packages/db/src/state.js';
import { researchDetail, researchReportOutcome, researchRequestSchema, type ResearchProgress, type PersistedResearchInput } from '../../../packages/db/src/research-requests.js';
import { projectTarget } from './targets.js';
import { guardResearchPhase, prepareResearchNormalized } from './research-requests.js';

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
  } finally { if (original === undefined) delete process.env.SAQ_RESEARCH_TEST_SECRET; else process.env.SAQ_RESEARCH_TEST_SECRET = original; }
});
