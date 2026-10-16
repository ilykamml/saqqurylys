import assert from 'node:assert/strict';
import test from 'node:test';
import type { Material, MaterialVersion, Project } from '../../domain/src/index.js';
import { refreshOverdueFactsInState } from './overdue-facts.js';
import { demoState, type StoreState } from './state.js';

interface CalendarFixture {
  state: StoreState;
  project: Project;
  material: Material;
  version: MaterialVersion;
}

function calendarFixture(planned = '2025-12-31', rawPlanned = '31.12.2025'): CalendarFixture {
  const state = demoState();
  const project = state.projects.find(project => project.id === 'demo-arly')!;
  const material = state.materials.find(material => material.id === 'demo-material-3')!;
  const version = material.versions.find(version => version.id === material.currentVersionId)!;
  const source = structuredClone(state.sources[0]!);
  source.id = 'r6-homeportal';
  source.adapterId = 'homeportal-detail';
  source.config = { aiUse: true };
  state.sources = [source];
  state.projects = [project];
  state.materials = [material];
  state.riskFacts = [];
  project.identityStatus = 'confirmed';
  project.redirectedTo = null;
  material.sourceId = source.id;
  material.rights = 'public';
  material.metadata = {};
  material.links = [{ id: 'r6-link', subject: { type: 'project', id: project.id }, partIds: [], legalEntityId: null,
    basis: 'verified fixture identity', confirmed: true, validFrom: null, validTo: null }];
  version.extractionVersion = 'homeportal-json-3';
  version.extractionStatus = 'ready';
  version.contentType = 'application/json';
  version.text = `basicData.name: AINALAIYN\nplanned_completion: ${rawPlanned}`;
  version.fragments = [{ id: `${version.id}-r6`, materialId: material.id, sourceVersionId: version.sourceVersionId,
    extractionVersion: version.extractionVersion, text: version.text, page: 1, locator: 'normalized:public-fields', public: true }];
  version.metadata = { completionCard: { scope: 'object_card', partNames: ['Пятно 1'],
    planned: { raw: rawPlanned, value: planned, precision: 'day', provenance: { sourceUrl: 'https://homeportal.kz/ru/projects/1241', locator: 'json:$.data.basicData.commissioning_date', quote: rawPlanned } },
    actualCompletion: { state: 'absent', raw: '', value: null, precision: null,
      provenance: { sourceUrl: 'https://homeportal.kz/ru/projects/1241', locator: 'json:$.data.basicData.act_date', quote: '' } } } };
  return { state, project, material, version };
}

function genericMaterial(fixture: CalendarFixture, planned: string): Material {
  const material = structuredClone(fixture.material);
  material.id = 'generic-material';
  material.sourceId = 'r6-krisha';
  material.currentVersionId = 'generic-version';
  const version = structuredClone(fixture.version);
  version.id = material.currentVersionId;
  version.sourceVersionId = 'generic-capture';
  version.extractionVersion = 'normalized-2';
  version.metadata = {};
  version.text = JSON.stringify({ completion: { value: planned } });
  version.fragments = [{ id: 'generic-fragment', materialId: material.id, sourceVersionId: version.sourceVersionId,
    extractionVersion: version.extractionVersion, text: version.text, page: 1, locator: 'json:$.completion.value', public: true }];
  material.versions = [version];
  fixture.state.materials.push(material);
  fixture.state.sources.push({ ...structuredClone(fixture.state.sources[0]!), id: material.sourceId, adapterId: 'krisha-projects' });
  return material;
}

test('AINALAIYN-shaped card persists one project factor with exact selected public evidence and blank-date provenance', () => {
  const fixture = calendarFixture();
  const result = refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  assert.equal(result.changed, true);
  assert.ok(result.inputFingerprint);
  const [row] = fixture.state.riskFacts;
  assert.ok(row);
  assert.ok(row.id.startsWith(`calendar-overdue-${fixture.project.id}-`));
  assert.deepEqual(row.subject, { type: 'project', id: fixture.project.id });
  assert.deepEqual(row.sourceVersionIds, [fixture.version.sourceVersionId]);
  assert.deepEqual(row.fact.scope.partIds, []);
  assert.equal(row.fact.details?.delayDays, 289);
  assert.equal(row.fact.evidence[0]?.quote, 'planned_completion: 31.12.2025');
  const dependencies = row.fact.details?.sourceDependencies as { materialVersionId: string; extractionVersion: string; actual: { raw: string; provenance: { quote: string; locator: string } } }[];
  assert.equal(dependencies[0]?.materialVersionId, fixture.version.id);
  assert.equal(dependencies[0]?.extractionVersion, fixture.version.extractionVersion);
  assert.equal(dependencies[0]?.actual.raw, '');
  assert.equal(dependencies[0]?.actual.provenance.quote, '');
  assert.equal(dependencies[0]?.actual.provenance.locator, 'json:$.data.basicData.act_date');
  assert.equal(row.fact.evidence.some(citation => !citation.quote), false);
});

test('repeat and following days preserve the original dated row and fingerprint without daily churn', () => {
  const { state, project } = calendarFixture();
  const first = refreshOverdueFactsInState(state, project.id, '2026-10-16');
  const row = state.riskFacts[0]!;
  assert.deepEqual(refreshOverdueFactsInState(state, project.id, '2026-10-16'), { changed: false, inputFingerprint: first.inputFingerprint });
  assert.deepEqual(refreshOverdueFactsInState(state, project.id, '2026-10-17'), { changed: false, inputFingerprint: first.inputFingerprint });
  assert.equal(state.riskFacts[0], row);
  assert.equal(row.fact.details?.asOf, '2026-10-16');
  assert.equal(row.fact.details?.delayDays, 289);
});

test('an unchanged capture crosses its calendar deadline exactly once', () => {
  const { state, project } = calendarFixture('2026-10-16', '16.10.2026');
  const before = refreshOverdueFactsInState(state, project.id, '2026-10-16');
  assert.equal(before.changed, false);
  assert.equal(state.riskFacts.length, 0);
  const crossed = refreshOverdueFactsInState(state, project.id, '2026-10-17');
  assert.equal(crossed.changed, true);
  assert.notEqual(crossed.inputFingerprint, before.inputFingerprint);
  assert.equal(state.riskFacts[0]?.fact.details?.delayDays, 1);
  assert.equal(refreshOverdueFactsInState(state, project.id, '2026-10-18').changed, false);
});

test('Asyl-shaped future cards stay negative and retain independent source inputs', () => {
  const fixture = calendarFixture('2027-07-31', '31.07.2027');
  genericMaterial(fixture, '2026-Q4');
  const first = refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  assert.equal(first.changed, false);
  assert.ok(first.inputFingerprint);
  assert.deepEqual(fixture.state.riskFacts, []);
  assert.deepEqual(refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-17'), first);
});

test('generic missing actual fields do not veto authoritative absence, but their future planned date does', () => {
  const fixture = calendarFixture();
  const generic = genericMaterial(fixture, '2026-Q3');
  refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  const row = fixture.state.riskFacts[0]!;
  assert.equal(row.fact.details?.deadlineDisagreement, true);
  assert.equal(row.fact.details?.delayDays, 16);
  assert.equal(row.fact.evidence.length, 2);
  assert.deepEqual(row.sourceVersionIds, [fixture.version.sourceVersionId, 'generic-capture'].sort());
  const version = generic.versions[0]!;
  version.text = JSON.stringify({ completion: { value: '2026-Q4' } });
  version.fragments[0]!.text = version.text;
  const result = refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  assert.equal(result.changed, true);
  assert.deepEqual(fixture.state.riskFacts, []);
});

test('participant tags do not hide a same-object future deadline from another source', () => {
  const fixture = calendarFixture();
  const entity = fixture.state.companies.flatMap(company => company.legalEntities)[0]!;
  fixture.material.links[0]!.legalEntityId = entity.id;
  refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  assert.equal(fixture.state.riskFacts[0]?.fact.state, 'confirmed');
  const counter = genericMaterial(fixture, '2027-Q1');
  counter.links[0]!.legalEntityId = null;
  assert.equal(refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16').changed, true);
  assert.deepEqual(fixture.state.riskFacts, []);
});

test('multi-phase prose never becomes one deadline or an invented part assertion', () => {
  const fixture = calendarFixture();
  genericMaterial(fixture, '1 очередь — IV квартал 2025, 2 очередь — IV квартал 2026');
  refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  const row = fixture.state.riskFacts[0]!;
  assert.equal(row.fact.details?.deadlineDisagreement, false);
  assert.deepEqual(row.sourceVersionIds, [fixture.version.sourceVersionId]);
  assert.deepEqual(row.fact.scope.partIds, []);
});

test('new same-scope actual evidence removes only the owned calendar factor', () => {
  const fixture = calendarFixture();
  refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  const manual = structuredClone(fixture.state.riskFacts[0]!);
  manual.id = 'manual-r6';
  manual.fact.verifiedBy = 'human';
  fixture.state.riskFacts.push(manual);
  const actual = structuredClone(fixture.material);
  actual.id = 'actual-material';
  actual.currentVersionId = 'actual-version';
  const version = structuredClone(fixture.version);
  version.id = actual.currentVersionId;
  version.sourceVersionId = 'actual-capture';
  version.text = 'commissioning_act_date: 15.01.2026';
  version.fragments = [{ ...version.fragments[0]!, id: 'actual-evidence', materialId: actual.id,
    sourceVersionId: version.sourceVersionId, text: version.text }];
  version.metadata = { completionCard: { scope: 'object_card', partNames: [], planned: { raw: null, value: null },
    actualCompletion: { state: 'present', raw: '15.01.2026', value: '2026-01-15',
      provenance: { sourceUrl: 'https://homeportal.kz/ru/projects/1241', locator: 'json:$.data.basicData.act_date', quote: '15.01.2026' } } } };
  actual.versions = [version];
  fixture.state.materials.push(actual);
  assert.equal(refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16').changed, true);
  assert.deepEqual(fixture.state.riskFacts, [manual]);
});

test('invalid nonempty authoritative actual data blocks, while unavailable data alone never establishes absence', () => {
  const fixture = calendarFixture();
  const counter = structuredClone(fixture.material);
  counter.id = 'invalid-actual-material';
  const version = structuredClone(fixture.version);
  version.id = 'invalid-actual-version';
  version.sourceVersionId = 'invalid-actual-capture';
  version.fragments = [{ ...version.fragments[0]!, materialId: counter.id, sourceVersionId: version.sourceVersionId }];
  version.metadata = { completionCard: { scope: 'object_card', partNames: [], planned: { raw: null, value: null },
    actualCompletion: { state: 'unavailable', raw: 'неразборчивая дата', value: null,
      provenance: { sourceUrl: 'https://homeportal.kz/ru/projects/1241', locator: 'json:$.data.basicData.act_date', quote: 'неразборчивая дата' } } } };
  counter.currentVersionId = version.id;
  counter.versions = [version];
  fixture.state.materials.push(counter);
  refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  assert.deepEqual(fixture.state.riskFacts, []);
  fixture.state.materials = [counter];
  assert.equal(refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16').changed, false);
  assert.deepEqual(fixture.state.riskFacts, []);
});

test('part-scoped counters do not negate whole-project dates, and descriptive partNames create no mappings', () => {
  const fixture = calendarFixture();
  const generic = genericMaterial(fixture, '2027');
  generic.links[0]!.partIds = [fixture.project.parts[0]!.id];
  refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  assert.equal(fixture.state.riskFacts.length, 1);
  assert.deepEqual(fixture.state.riskFacts[0]!.fact.scope.partIds, []);
  fixture.material.links[0]!.partIds = ['nonexistent-part'];
  assert.equal(refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16').changed, true);
  assert.deepEqual(fixture.state.riskFacts, []);
});

test('loss of rights, binding or exact public extraction support removes stale owned facts', () => {
  for (const loss of ['rights', 'ai', 'binding', 'multiple-projects', 'private', 'extraction', 'source-version'] as const) {
    const fixture = calendarFixture();
    refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
    if (loss === 'rights') fixture.material.rights = 'restricted';
    if (loss === 'ai') fixture.version.metadata!.aiUsePermitted = false;
    if (loss === 'binding') fixture.project.identityStatus = 'needs_review';
    if (loss === 'multiple-projects') fixture.material.links.push({ ...fixture.material.links[0]!, id: 'second-link', subject: { type: 'project', id: 'another-project' } });
    if (loss === 'private') fixture.version.fragments[0]!.public = false;
    if (loss === 'extraction') fixture.version.fragments[0]!.extractionVersion = 'obsolete-extraction';
    if (loss === 'source-version') fixture.version.fragments[0]!.sourceVersionId = 'obsolete-capture';
    assert.equal(refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16').changed, true, loss);
    assert.deepEqual(fixture.state.riskFacts, [], loss);
  }
});

test('a newly selected extraction changes dependencies even when the source capture and deadline are unchanged', () => {
  const fixture = calendarFixture();
  const first = refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-16');
  const next = structuredClone(fixture.version);
  next.id = 'replacement-extraction';
  next.extractionVersion = 'homeportal-json-4';
  next.fragments[0]!.id = 'replacement-evidence';
  next.fragments[0]!.extractionVersion = next.extractionVersion;
  fixture.material.versions.push(next);
  fixture.material.currentVersionId = next.id;
  const second = refreshOverdueFactsInState(fixture.state, fixture.project.id, '2026-10-17');
  assert.equal(second.changed, true);
  assert.notEqual(second.inputFingerprint, first.inputFingerprint);
  assert.equal(fixture.state.riskFacts[0]?.fact.details?.asOf, '2026-10-17');
  assert.equal(fixture.state.riskFacts[0]?.fact.evidence[0]?.evidenceId, next.fragments[0]!.id);
});

test('invalid evaluation days are rejected before mutating facts', () => {
  const { state, project } = calendarFixture();
  for (const day of ['2026-Q4', '2026-02-29', '0000-01-01', '2026-10-16T00:00:00Z']) {
    assert.throws(() => refreshOverdueFactsInState(state, project.id, day), /YYYY-MM-DD/);
    assert.deepEqual(state.riskFacts, []);
  }
});
