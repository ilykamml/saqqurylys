import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { getAdapter, krishaProjectsAdapter } from '../../../packages/connectors/src/index.js';
import { createDemoData } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { createJobInState } from '../../../packages/db/src/queue.js';
import { emptyState } from '../../../packages/db/src/state.js';
import { ensureResearchMaterialAnalysesInState, researchDetail, researchRequestSchema, type ResearchProgress, type PersistedResearchInput } from '../../../packages/db/src/research-requests.js';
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

test('generic complex affiliation preserves its own part material while explicit phases reject other phases', async () => {
  const target = { projectId: 'pending-project', projectName: 'Берег', city: 'Оскемен', projectScope: 'whole_complex' as const };
  const text = 'ЖК Берег в Оскемене. Очередь 2 строится отдельно.';
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: 'article', url: 'https://example.org/article', title: 'Берег — очередь 2', kind: 'news', fetchedAt: new Date().toISOString(),
    rawHash: 'a'.repeat(64), significantHash: 'b'.repeat(64), normalizedHash: 'c'.repeat(64), parserVersion: 'test', text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata: {}, warnings: [],
    identity: matchSourceTarget(text, target, 'https://example.org/article') };
  assert.equal(normalized.identity?.status, 'matched');
  guardResearchPhase(normalized, target);
  assert.equal(normalized.identity?.status, 'matched', 'a generic complex target may retain material for its named phase');
  for (const body of ['ЖК Берег в Оскемене, очередь 2, строится отдельно.', 'ЖК Берег в Оскемене. Очередь 2 строится отдельно.']) {
    const article = { ...structuredClone(normalized), title: 'Новости строительства', text: body, identity: matchSourceTarget(body, target, normalized.url) };
    assert.equal(article.identity.status, 'matched');
    guardResearchPhase(article, target);
    assert.equal(article.identity.status, 'matched', 'a generic target does not reject its own part-specific article');
  }
  const otherBody = 'ЖК Берег в Оскемене получил новый парк, рядом ЖК Дальний строит очередь 2.';
  const other = { ...structuredClone(normalized), title: 'Новости строительства', text: otherBody, identity: matchSourceTarget(otherBody, target, normalized.url) };
  guardResearchPhase(other, target);
  assert.equal(other.identity.status, 'matched', 'another named project owns its own phase, not the target article as a whole');
  const explicitPart = { ...target, projectName: 'Берег очередь 1', projectAliases: ['Берег'], projectScope: 'explicit_part' as const };
  const otherPhase = { ...structuredClone(normalized), identity: matchSourceTarget(text, explicitPart, normalized.url) };
  assert.equal(otherPhase.identity.status, 'matched');
  guardResearchPhase(otherPhase, explicitPart);
  assert.equal(otherPhase.identity.status, 'ambiguous', 'an explicit phase request rejects a differently named phase');
  const model = { ...structuredClone(otherPhase), identity: { ...matchSourceTarget(text, explicitPart, normalized.url), method: 'model' as const } };
  guardResearchPhase(model, explicitPart);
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

test('verified native Krisha sale proof survives only same-project representation changes', {
  skip: process.env.SAQ_KRISHA_NATIVE_SALE_IDENTITY_INTEGRATION !== '1', timeout: 120_000,
}, async () => {
  // This fixture import is delayed because it imports database configuration; the fixture must install isolated env first.
  const { withRiskE2e } = await import('../../../packages/db/src/test-support/risk-e2e-fixture.js');
  await withRiskE2e('krisha_saleid', ['krisha-projects'], async f => {
    const request = await f.createResearchRequest({ id: 'native-sale-proof-test', role: 'admin' }, { name: 'ASYLTAS', cityId: 'oskemen' });
    const snapshot = await f.research.loadResearchSnapshot(request.id);
    assert.ok(snapshot?.project);
    const originalTarget = projectTarget(snapshot.project, snapshot.state.companies);
    assert.ok(originalTarget.projectId);
    await f.mutateState(state => {
      const project = state.projects.find(candidate => candidate.id === originalTarget.projectId);
      assert.ok(project);
      project.address = 'Увалиева 8/3';
    });
    const catalogueUrl = 'https://krisha.kz/complex/search/?regionAlias=ust-kamenogorsk&mapComplexId=3975';
    const complexUrl = 'https://krisha.kz/complex/show/ust-kamenogorsk/asyltas/';
    const listingUrl = 'https://krisha.kz/a/show/1016623270';
    const evidence = [
      { sourceUrl: catalogueUrl, locator: 'html:.complex-cards--search .complex-card[data-complex-id="23169746"] a.complex-card__main-block', quote: '/complex/show/ust-kamenogorsk/asyltas/' },
      { sourceUrl: complexUrl, locator: 'json:window.data.complex.id', quote: '23169746' },
      { sourceUrl: listingUrl, locator: 'html:.offer__advert-short-info a[href]', quote: '/complex/show/ust-kamenogorsk/asyltas/' },
      { sourceUrl: listingUrl, locator: 'json:window.data.advert.complexId', quote: '23169746' },
    ];
    const normalized: NormalizedSourceRecord = {
      sourceId: 'krisha-projects', externalId: '1016623270', url: listingUrl, title: 'Продаётся квартира', kind: 'advertisement',
      fetchedAt: new Date().toISOString(), rawHash: 'a'.repeat(64), significantHash: 'b'.repeat(64), normalizedHash: 'c'.repeat(64),
      parserVersion: 'krisha-apartment-sale-1', text: 'Объявление о продаже квартиры.', pages: [], extractionStatus: 'ready',
      dates: [], participants: [], geometries: [], provenance: [], warnings: [],
      metadata: { nativeIdentityVerified: true, krishaSale: { nativeId: '1016623270', complexId: '23169746' } },
      identity: { status: 'matched', method: 'programmatic', subject: { type: 'project', id: originalTarget.projectId },
        evidence, reasons: ['Native sale listing and catalogue identify the exact project.'] },
    };
    const prepared = await prepareResearchNormalized(normalized, { requestId: request.id, sourceJobId: request.id,
      regionId: 'oskemen', target: originalTarget });
    assert.deepEqual(prepared, originalTarget);
    assert.equal(normalized.identity?.status, 'matched');
    assert.equal(normalized.identity?.subject?.id, originalTarget.projectId);

    const staleProof = structuredClone(normalized);
    staleProof.identity!.evidence = staleProof.identity!.evidence.filter(proof => proof.locator !== 'json:window.data.advert.complexId');
    const stalePrepared = await prepareResearchNormalized(staleProof, { requestId: request.id, sourceJobId: request.id,
      regionId: 'oskemen', target: originalTarget });
    assert.notDeepEqual(stalePrepared, originalTarget);
    assert.notEqual(staleProof.identity?.status === 'matched' ? staleProof.identity.subject?.id : null, originalTarget.projectId);
  });
});

test('a phase-scoped parcel query remains candidate evidence instead of asserting a whole-project parcel', async () => {
  const target = { projectId: 'root-project', projectName: 'Берег — Очередь 1', city: 'Оскемен', cadastralNumbers: ['05-085-102-2617'] };
  const normalized: NormalizedSourceRecord = {
    sourceId: 'egkn', externalId: 'parcel', url: 'https://map.gov4c.kz/geoserver/wfs', title: 'Участок очереди',
    kind: 'geometry', fetchedAt: new Date().toISOString(), rawHash: 'a'.repeat(64), significantHash: 'b'.repeat(64),
    normalizedHash: 'c'.repeat(64), parserVersion: 'test', text: '05-085-102-2617', pages: [], extractionStatus: 'ready',
    dates: [], participants: [], geometries: [], provenance: [], metadata: {}, warnings: [],
    identity: { status: 'matched', subject: { type: 'project', id: target.projectId }, method: 'programmatic', evidence: [], reasons: ['Exact query number'] },
  };
  const phase = { partName: 'Очередь 1', sourceVersionId: 'official-version', sourceUrl: 'https://api.homeportal.kz/api/v1/objects-detail/1331' };
  assert.deepEqual(await prepareResearchNormalized(normalized, { requestId: 'request', sourceJobId: 'source', regionId: 'oskemen', target, nativePhase: phase }), target);
  assert.equal(normalized.identity?.status, 'ambiguous');
  assert.equal(normalized.identity?.subject, null);
  assert.deepEqual(normalized.metadata.researchNativePhaseQuery, phase);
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
    assert.equal(detail.projectUrl, `/projects/${encodeURIComponent(project.id)}`, 'The project card is available immediately, even while its materials remain candidates');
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

test('linked profile work remains visible after web discovery completes and clears only when resolved', () => {
  const state = emptyState('production');
  const source = createSources().find(source => source.id === 'developer-page')!;
  state.sources.push(source);
  const request: PersistedResearchInput = { name: 'Новый объект', cityId: 'oskemen', city: 'Оскемен', actorId: 'admin' };
  const root = createJobInState(state, { kind: 'discovery', key: 'social-projection-root', payload: { operation: 'research-request', request } });
  const progress: ResearchProgress = { status: 'collecting', firstResultAt: null, finishedAt: null, planned: true, expanded: true, materialIds: [] };
  const parent = createJobInState(state, { kind: 'discovery', key: 'social-projection-source', sourceId: source.id, payload: { operation: 'research-source', researchRequestId: root.id } });
  parent.status = 'completed'; parent.result = { access: { status: 'available' }, materials: [] };
  const profile = createJobInState(state, { kind: 'discovery', key: 'social-projection-profile', sourceId: source.id,
    payload: { researchRequestId: root.id, researchSourceJobId: parent.id, linkedSocialProfile: { url: 'https://www.instagram.com/example' } } });
  const snapshot = { root, request, progress, jobs: [parent, profile], state, project: undefined };
  assert.equal(researchDetail(snapshot).sources[0]?.status, 'collecting');
  profile.status = 'needs_configuration'; profile.error = 'Нужна сессия Instagram';
  assert.equal(researchDetail(snapshot).sources[0]?.status, 'needs_configuration');
  assert.equal(researchDetail(snapshot).sources[0]?.error, 'Нужна сессия Instagram');
  profile.status = 'completed'; profile.error = null;
  assert.equal(researchDetail(snapshot).sources[0]?.status, 'no_results');
  assert.equal(researchDetail(snapshot).sources[0]?.error, undefined);
  parent.status = 'failed'; parent.error = 'Поиск недоступен';
  assert.equal(researchDetail(snapshot).sources[0]?.status, 'failed');
  assert.equal(researchDetail(snapshot).sources[0]?.error, 'Поиск недоступен');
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

