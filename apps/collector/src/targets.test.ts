import assert from 'node:assert/strict';
import test from 'node:test';
import { matchSourceTarget, sourceTargetFromRecord } from '../../../packages/connectors/src/entity-match.js';
import { createJobInState } from '../../../packages/db/src/queue.js';
import { emptyState } from '../../../packages/db/src/state.js';
import { createDemoData } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { activeCities, automaticCollectionSchema, collectionRequestSchema, companyTarget, discoveryDefaults, projectTarget, researchPhaseParcelTargets, queuedRecordSchema, requestedTarget, scheduledAt, scheduledTargets, sourceCredentials, sourceTargetSchema, storedDiscoveryDocumentSchema, targetJobKey, targetRecord } from './targets.js';

function fixture() {
  const data = createDemoData();
  const state = emptyState('production');
  state.regions = data.regions;
  const project = structuredClone(data.projects[0]!);
  Object.assign(project, { id: 'collector-project-01', name: 'Тестовый Берег', formerNames: ['Прежний Берег'], address: 'ул. Абая, 10', cityId: 'oskemen', city: 'Оскемен', companyId: 'collector-company', synthetic: false, dataset: 'production', participants: [] });
  const company = structuredClone(data.companies[0]!);
  Object.assign(company, { id: 'collector-company', name: 'Тестовый Застройщик', formerNames: [], projectIds: [project.id], projects: [], synthetic: false, dataset: 'production', legalEntities: [{ id: 'collector-legal', name: 'ТОО «Тестовый Застройщик»', bin: '123456789012', formerNames: [], registrationEvents: [], dataset: 'production' }] });
  project.companyName = company.name;
  state.projects = [project]; state.companies = [company];
  const source = structuredClone(createSources().find(candidate => candidate.id === 'developer-page')!);
  source.enabled = true; source.discoveryEnabled = true; source.config = { collectionScope: 'project' };
  source.schedule.maxRequestsPerRun = 4;
  state.sources = [source];
  return { state, source, project, company };
}

test('verified native phase parcels become separate bounded query targets, not root location facts', () => {
  const { project, company } = fixture();
  const sample = createDemoData().materials[0]!;
  const bridge = structuredClone(sample);
  bridge.id = 'bridge'; bridge.sourceId = 'krisha-projects';
  const bridgeVersion = bridge.versions.find(version => version.id === bridge.currentVersionId)!;
  bridge.metadata = { nativeIdentityVerified: true, identityContentHash: bridgeVersion.significantHash,
    identityChecks: { [`project:${project.id}`]: { status: 'matched', method: 'programmatic', subject: { type: 'project', id: project.id } } } };
  bridge.links = [{ ...bridge.links[0]!, confirmed: true, subject: { type: 'project', id: project.id } }];
  const phases = ['1', '2'].map((number, index) => {
    const material = structuredClone(sample);
    material.id = `phase-${number}`; material.sourceId = 'homeportal-search';
    material.url = `https://api.homeportal.kz/api/v1/objects-detail/${index + 1}`;
    const version = material.versions.find(version => version.id === material.currentVersionId)!;
    material.metadata = {
      sourceReported: { warrantyNumber: `notification-${number}`, cadastralNumber: `05-085-102-261${number}`,
        address: `ул. Источниковая, ${number}`, parts: [{ name: `Очередь ${number}` }],
        coordinates: [{ type: 'Point', coordinates: [82.61 + index / 1000, 49.88] }] },
      researchNativePhaseLink: { projectId: project.id, bridgeMaterialId: bridge.id,
        bridgeSourceVersionId: bridgeVersion.sourceVersionId, officialSourceVersionId: version.sourceVersionId,
        notification: `notification-${number}`, partName: `Очередь ${number}`, scope: 'common_participants_only' },
    };
    return material;
  });
  const before = structuredClone(project);
  const targets = researchPhaseParcelTargets(project, [company], [bridge, ...phases]);
  assert.equal(targets.length, 2);
  assert.deepEqual(targets.map(item => item.target.cadastralNumbers), [['05-085-102-2611'], ['05-085-102-2612']]);
  assert.deepEqual(targets.map(item => item.target.address), ['ул. Источниковая, 1', 'ул. Источниковая, 2']);
  assert.deepEqual(targets.map(item => item.target.point), [[82.61, 49.88], [82.611, 49.88]]);
  assert.ok(targets.every(item => item.target.sourceUrls?.length === 0 && item.phase.sourceUrl.startsWith('https://api.homeportal.kz/')));
  assert.deepEqual(project, before);
  const stale = structuredClone(phases);
  stale[0]!.metadata.researchNativePhaseLink = { ...stale[0]!.metadata.researchNativePhaseLink as object, officialSourceVersionId: 'withdrawn' };
  assert.equal(researchPhaseParcelTargets(project, [company], [bridge, ...stale]).length, 1);
  assert.deepEqual(researchPhaseParcelTargets(project, [company], phases), [], 'An unbridged same-name native phase is not query evidence');
});

test('collection parameters and persisted queue payloads are runtime validated', () => {
  assert.equal(collectionRequestSchema.safeParse({ sourceId: 'news', limit: '2' }).success, false);
  assert.equal(collectionRequestSchema.safeParse({ sourceId: 'news', projectId: 'p', companyId: 'c' }).success, false);
  assert.equal(collectionRequestSchema.safeParse({ sourceId: 'news', url: 'https://user:secret@example.org/article' }).success, false);
  assert.equal(sourceTargetSchema.safeParse({ projectId: 'p', bins: ['not-a-bin'] }).success, false);
  assert.equal(sourceTargetSchema.safeParse({ projectId: 'p', credentials: { apiKey: 'secret' } }).success, false);
  assert.equal(automaticCollectionSchema.safeParse({ projectId: 'p', sourceIds: Array(51).fill('news') }).success, false);
  assert.equal(automaticCollectionSchema.safeParse({ companyId: 'c', sourceIds: ['news'], limit: 2 }).success, true);
  assert.equal(queuedRecordSchema.safeParse({ externalId: 'post-1', url: 'https://example.org/articles/1', document: { body: [1] } }).success, false);
  assert.equal(storedDiscoveryDocumentSchema.safeParse({ storageKey: '../../secret' }).success, false);
});

test('all adapters receive configured discovery defaults, explicit external IDs and actual target context', () => {
  const { source, project, company } = fixture();
  source.adapterId = 'court';
  source.config = { query: 'запрос источника', domain: 'example.org', url: 'https://example.org/search', advertiserId: 'verified-advertiser', externalIds: { district: 'official-code', cityId: 1 } };
  const target = projectTarget(project, [company]);
  const input = discoveryDefaults(source, { target, region: { externalIds: { cityId: 73, area: 16 } }, externalIds: { cityId: 88 }, domain: 'override.example.org' });
  assert.equal(input.query, 'запрос источника');
  assert.equal(input.url, 'https://example.org/search');
  assert.equal(input.domain, 'override.example.org');
  assert.equal(input.advertiserId, 'verified-advertiser');
  assert.deepEqual(input.externalIds, { cityId: 88, area: 16, district: 'official-code' });
  assert.deepEqual(input.target, target);
  source.config = {};
  assert.equal(discoveryDefaults(source, { target }).query, project.name);
  assert.equal(discoveryDefaults(source, { target: companyTarget(company) }).query, '123456789012');
});
test('native multi-intent discovery keeps its query unset while Meta receives a separate developer query', () => {
  const { source, project, company } = fixture();
  const target = projectTarget(project, [company], ['Группа компаний Biryza.kz'], 'whole_complex');
  for (const adapterId of ['google-news', 'gdelt-news', 'google-ads']) {
    source.adapterId = adapterId;
    source.config = {};
    assert.equal(discoveryDefaults(source, { target }).query, undefined);
  }
  source.adapterId = 'meta-ads';
  source.config = {};
  assert.equal(discoveryDefaults(source, { target: projectTarget(project, [company]) }).query, project.name);
  const namedTarget = { ...target, address: 'Усть-Каменогорск, ул. К. Сатпаева, 84/4', point: [82.620857068879, 49.920979922064] as [number, number] };
  assert.equal(discoveryDefaults(source, { target: namedTarget }).query, project.name);
  const input = discoveryDefaults(source, { target: namedTarget, query: 'Группа компаний Biryza.kz' });
  assert.equal(input.query, 'Группа компаний Biryza.kz');
  assert.equal(input.target?.projectName, project.name);
  assert.equal(input.target?.projectScope, 'whole_complex');
  assert.equal(input.target?.address, namedTarget.address);
  assert.deepEqual(input.target?.point, namedTarget.point);
  source.config = { query: 'configured query', domain: 'configured.example', advertiserId: 'configured-page' };
  const configured = discoveryDefaults(source, { target: namedTarget });
  assert.equal(configured.query, 'configured query');
  assert.equal(configured.domain, 'configured.example');
  assert.equal(configured.advertiserId, 'configured-page');
});

test('credentials resolve environment names only and never enter the target or queued record', () => {
  const { source, project, company } = fixture();
  const previous = process.env.SAQ_COLLECTOR_TEST_TOKEN;
  try {
    process.env.SAQ_COLLECTOR_TEST_TOKEN = 'test-secret-must-stay-in-memory';
    source.config.credentialsEnv = { bearerToken: 'SAQ_COLLECTOR_TEST_TOKEN', apiKey: 'SAQ_COLLECTOR_TEST_MISSING' };
    assert.deepEqual(sourceCredentials(source), { bearerToken: process.env.SAQ_COLLECTOR_TEST_TOKEN });
    const record = targetRecord({ externalId: 'article-1', url: 'https://example.org/articles/1' }, projectTarget(project, [company]));
    assert.equal(JSON.stringify(record).includes(process.env.SAQ_COLLECTOR_TEST_TOKEN), false);
    source.config.credentialsEnv = { bearerToken: 'not a variable name' };
    assert.equal(sourceCredentials(source), undefined);
  } finally {
    if (previous === undefined) delete process.env.SAQ_COLLECTOR_TEST_TOKEN;
    else process.env.SAQ_COLLECTOR_TEST_TOKEN = previous;
  }
});

test('E-License credential references resolve only in memory while endpoint IDs remain explicit settings', () => {
  const source = createSources().find(candidate => candidate.id === 'elicense')!;
  const names = ['SAQ_ELICENSE_TEST_SENDER', 'SAQ_ELICENSE_TEST_P12_FILE', 'SAQ_ELICENSE_TEST_P12_PASSWORD'] as const;
  const previous = names.map(name => process.env[name]);
  try {
    process.env[names[0]] = 'fixture-sender-password';
    process.env[names[1]] = '/tmp/fixture-certificate.p12';
    process.env[names[2]] = 'fixture-certificate-password';
    source.config.credentialsEnv = { elicenseSenderPassword: names[0], elicenseP12File: names[1], elicenseP12Password: names[2] };
    assert.deepEqual(sourceCredentials(source), { elicenseSenderPassword: 'fixture-sender-password', elicenseP12File: '/tmp/fixture-certificate.p12', elicenseP12Password: 'fixture-certificate-password' });
    assert.equal(JSON.stringify(source).includes('fixture-sender-password'), false);
    assert.equal(JSON.stringify(source).includes('fixture-certificate-password'), false);
    assert.equal(source.config.elicenseSoapEndpoint, null);
    assert.equal(source.config.elicenseSignerUrl, null);
    assert.equal(source.config.elicenseFileDataServiceId, null);
    assert.equal(source.config.elicenseFileDataSessionId, null);
  } finally {
    names.forEach((name, index) => previous[index] === undefined ? delete process.env[name] : process.env[name] = previous[index]!);
  }
});

test('actual persisted descriptors override caller identity assertions and survive a queue JSON round trip', () => {
  const { state, project, company } = fixture();
  const selected = requestedTarget({ target: { projectId: project.id, projectName: 'Подставное имя', bins: ['999999999999'] } }, state)!;
  assert.equal(selected.target.projectName, project.name);
  assert.deepEqual(selected.target.companies?.map(mapping => [mapping.id, mapping.bins]), [[company.id, ['123456789012']]]);
  const record = queuedRecordSchema.parse(JSON.parse(JSON.stringify(targetRecord({ externalId: 'article-1', url: 'https://example.org/articles/1', kind: 'news', data: { parsed: 'preserved' } }, selected.target))));
  assert.deepEqual(sourceTargetFromRecord(record), selected.target);
  assert.equal(record.data?.parsed, 'preserved');
  assert.throws(() => requestedTarget({ projectId: project.id, regionId: 'almaty' }, state), /городу проекта/);
});

test('automatic cadastral targets retain only stable native Homeportal project provenance, not a growing article list', () => {
  const { state, project } = fixture();
  project.cadastralNumbers = ['05-085-091-1463'];
  project.sourceUrls = [
    'https://homeportal.kz/ru/projects/1505?from=registry',
    'https://api.homeportal.kz/api/v1/objects-detail/1505',
    'https://homeportal.kz/kk/projects/42/',
    'https://api.homeportal.kz/api/v1/getobjects',
    'https://homeportal.kz/ru/illegal-objects#1505',
    'https://homeportal.kz.evil.example/ru/projects/1505',
    'https://user:private@homeportal.kz/ru/projects/1505',
    'https://news.example.org/story',
  ];
  const target = projectTarget(project);
  assert.deepEqual(target.sourceUrls, ['https://api.homeportal.kz/api/v1/objects-detail/1505', 'https://api.homeportal.kz/api/v1/objects-detail/42']);
  assert.deepEqual(target.cadastralNumbers, ['05-085-091-1463']);
  const queued = queuedRecordSchema.parse(JSON.parse(JSON.stringify(targetRecord({ externalId: 'parcel', url: 'https://map.gov4c.kz/geoserver/wfs' }, target))));
  assert.deepEqual(sourceTargetFromRecord(queued), target);
  project.sourceUrls.push('https://news.example.org/another-story', 'https://developer.example.org/projects/1505');
  assert.deepEqual(projectTarget(project), target, 'Unrelated source growth must not churn identity caches or model context');
  assert.deepEqual(requestedTarget({ target: { projectId: project.id, sourceUrls: ['https://homeportal.kz/ru/projects/9999'] } }, state)?.target.sourceUrls, target.sourceUrls);
  assert.equal(sourceTargetSchema.safeParse({ projectId: project.id, sourceUrls: ['https://user:private@homeportal.kz/ru/projects/1505'] }).success, false);
});


test('source-backed developer names enter project search context without requiring a BIN', () => {
  const { project } = fixture();
  const target = projectTarget(project, [], ['BTS Architects']);
  assert.deepEqual(target.developerNames, ['BTS Architects']);
  assert.deepEqual(target.bins, []);
  assert.deepEqual(projectTarget(project).developerNames, [], 'Names without source-backed input are not invented from the project request');
});

test('target alone and unrelated company news never become a project match', () => {
  const { project, company } = fixture();
  const target = projectTarget(project, [company]);
  const url = 'https://example.org/articles/1';
  assert.equal(matchSourceTarget('Материал посвящен другому зданию и другому застройщику.', target, url).status, 'unrelated');
  assert.equal(matchSourceTarget('Тестовый Берег: сроки работ пока уточняются.', target, url).status, 'ambiguous');
  const companyNews = matchSourceTarget('ТОО «Тестовый Застройщик», БИН 123456789012, объявило о новом корпоративном договоре.', target, url);
  assert.deepEqual(companyNews.subject, { type: 'company', id: company.id });
  const projectNews = matchSourceTarget('Тестовый Берег в Оскемене расположен по адресу ул. Абая, 10. Продолжается строительство.', target, url);
  assert.deepEqual(projectNews.subject, { type: 'project', id: project.id });
  assert.ok(projectNews.evidence.every(evidence => evidence.quote && 'Тестовый Берег в Оскемене расположен по адресу ул. Абая, 10. Продолжается строительство.'.includes(evidence.quote)));
});

test('subject schedules are bounded, cyclic and scoped to supported active city descriptors', () => {
  const { state, source, project } = fixture();
  state.projects = Array.from({ length: 7 }, (_, index) => ({ ...structuredClone(project), id: `collector-project-0${index + 1}` }));
  source.config = { collectionScope: 'project', maxTargetsPerRun: 2, targetCursor: 'collector-project-01', targetIds: ['collector-project-01', 'collector-project-03', 'collector-project-05'] };
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-03', 'collector-project-05']);
  source.config.targetCursor = 'collector-project-05';
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-01', 'collector-project-03']);
  state.projects[0]!.synthetic = true;
  state.projects[2]!.redirectedTo = 'another-project';
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-05']);
  state.regions.find(region => region.id === 'vko')!.schedulesEnabled = false;
  assert.deepEqual(activeCities(state.regions), []);
  assert.deepEqual(scheduledTargets(source, state), []);
});

test('unfinished source+target pages precede new targets within the existing cyclic cap', () => {
  const { state, source, project } = fixture();
  state.projects = Array.from({ length: 7 }, (_, index) => ({ ...structuredClone(project), id: `collector-project-0${index + 1}` }));
  source.config = { collectionScope: 'project', maxTargetsPerRun: 2, targetCursor: 'collector-project-01',
    discoveryCursors: { 'project:collector-project-04': 'page-4', 'project:collector-project-06': 'page-6', 'project:collector-project-07': 'page-7' } };
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-04', 'collector-project-06']);
  source.config.targetCursor = 'collector-project-06';
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-07', 'collector-project-04']);
  source.config.targetIds = ['collector-project-01', 'collector-project-07'];
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-07', 'collector-project-01']);
  source.config.discoveryCursors = { 'company:collector-project-07': 'different-subject-page' };
  source.config.targetCursor = 'collector-project-07';
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-01', 'collector-project-07']);
  source.config.discoveryCursors = {};
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject.id), ['collector-project-01', 'collector-project-07']);
});

test('company slots deduplicate projects and include confirmed participant company mappings only', () => {
  const { state, source, project, company } = fixture();
  const second = { ...structuredClone(project), id: 'collector-project-02' };
  state.projects.push(second);
  source.config = { collectionScope: 'company' };
  assert.deepEqual(scheduledTargets(source, state).map(target => target.subject), [{ type: 'company', id: company.id }]);
  project.companyId = null; second.companyId = null; company.projectIds = [];
  assert.deepEqual(scheduledTargets(source, state), []);
  project.participants = [{ id: 'participant', legalEntityId: 'collector-legal', legalEntityName: company.name, bin: '123456789012', role: 'developer', projectId: project.id, partIds: [], validFrom: null, validTo: null, evidenceIds: [], basis: 'Synthetic test source', confirmed: true }];
  assert.equal(scheduledTargets(source, state)[0]?.subject.id, company.id);
  assert.deepEqual(projectTarget(project, [company]).companies?.map(mapping => mapping.id), [company.id]);
  project.participants[0]!.confirmed = false;
  assert.deepEqual(scheduledTargets(source, state), []);
  assert.deepEqual(projectTarget(project, [company]).companies, []);
});

test('stable source subject slots preserve cancellation and completed results instead of requeueing duplicates', () => {
  const { state, source, project, company } = fixture();
  const subject = { type: 'project' as const, id: project.id };
  const now = new Date('2026-10-15T09:00:00.000Z');
  const key = targetJobKey(source, subject, now);
  const payload = { target: projectTarget(project, [company]), limit: 3, remaining: 3 };
  const first = createJobInState(state, { kind: 'discovery', key, subject, sourceId: source.id, regionId: project.cityId, payload });
  first.status = 'cancelled'; first.cancelRequested = true;
  assert.equal(createJobInState(state, { kind: 'discovery', key, payload }).cancelRequested, true);
  first.cancelRequested = false; first.status = 'completed'; first.result = { records: 3 };
  assert.deepEqual(createJobInState(state, { kind: 'discovery', key, payload }).result, { records: 3 });
  assert.equal(state.jobs.length, 1);
  assert.equal(scheduledAt(source, project.id, now), scheduledAt(source, project.id, now));
  assert.notEqual(targetJobKey(source, subject, new Date('2026-10-16T09:00:00.000Z')), key);
});

test('captured document metadata is valid for every discovered material kind, not only advertising', () => {
  for (const kind of ['project', 'document', 'official_notice', 'advertisement', 'news', 'telegram_post', 'court_act', 'geometry']) {
    const record = queuedRecordSchema.parse({ externalId: `record-${kind}`, url: `https://example.org/materials/${kind}`, kind });
    const document = storedDiscoveryDocumentSchema.parse({ storageKey: `private/${'a'.repeat(2)}/${'a'.repeat(64)}`, url: record.url, requestedUrl: record.url, contentType: 'text/plain', fetchedAt: '2026-10-15T09:00:00.000Z', status: 200, headers: {} });
    assert.equal(document.url, record.url);
  }
});

test('bounded target batches keep advancing in the same slot without resurrecting completed or cancelled roots', () => {
  const { state, source, project } = fixture();
  state.projects = Array.from({ length: 7 }, (_, index) => ({ ...structuredClone(project), id: `collector-project-0${index + 1}` }));
  source.config = { collectionScope: 'project', maxTargetsPerRun: 2 };
  const now = new Date('2026-10-15T09:00:00.000Z');
  const seen: string[] = [];
  for (const expected of [2, 2, 2, 1, 0]) {
    const batch = scheduledTargets(source, state, now);
    assert.equal(batch.length, expected);
    for (const selected of batch) {
      seen.push(selected.subject.id);
      const job = createJobInState(state, { kind: 'discovery', sourceId: source.id, subject: selected.subject,
        key: targetJobKey(source, selected.subject, now), payload: { target: selected.target } });
      if (seen.length === 1) { job.status = 'cancelled'; job.cancelRequested = true; }
      else job.status = 'completed';
    }
    if (batch.length) source.config.targetCursor = batch.at(-1)!.subject.id;
  }
  assert.equal(new Set(seen).size, 7);
  assert.equal(state.jobs.length, 7);
  assert.equal(scheduledTargets(source, state, new Date('2026-10-16T09:00:00.000Z')).length, 2);
});
