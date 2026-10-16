import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveSelectedProgressFactors } from './progress-risk-facts.js';
import { extractProgressMeasurements, progressFactsProjection, type ProgressMeasurementCandidate } from '../../connectors/src/progress-facts.js';
import type { EvidenceFragment, SourceVersionInput } from '../../analysis-contracts/src/types.js';
import type { Material, MaterialVersion } from '../../domain/src/index.js';

interface ProgressFixture {
  selected: { material: Material; version: MaterialVersion; source: SourceVersionInput };
  evidence: EvidenceFragment[];
  measurements: ProgressMeasurementCandidate[];
}

const cutoff = '2025-05-01T00:00:00Z';
const statement = (actual = 40, month = '03') => `ЖК "Проверочный", блок А. По состоянию на 01.${month}.2025 по заявлению застройщика строительная готовность блока А составляет 80%. Независимая проверка установила на дату 10.${month}.2025: фактическая строительная готовность блока А составляет ${actual}%.`;
function fixture(id = 'inspection', text = statement(), adjust?: (measurements: ProgressMeasurementCandidate[]) => void, role?: 'developer_statement'): ProgressFixture {
  const sourceUrl = role ? `https://developer.example/${id}` : `https://www.gov.kz/${id}.pdf`;
  const measurements = extractProgressMeasurements({ sourceUrl, text, ...(role ? { role } : {}) });
  adjust?.(measurements);
  const metadata = progressFactsProjection({ sourceUrl, measurements });
  const projection = metadata.publicProjection as { text: string };
  const extractionVersion = 'native-1:public-facts-1';
  const sourceVersionId = `${id}-source-1`;
  const unknown = { value: null, precision: 'unknown' as const, provenance: 'not stated' };
  const version: MaterialVersion = { id: `${id}-material-1`, sourceVersionId, version: 1, title: id, text: projection.text, extractionVersion,
    extractionStatus: 'ready', fragments: [{ id: `${id}-evidence`, materialId: id, sourceVersionId, extractionVersion,
      text: projection.text, locator: 'public-facts:text', page: 1, public: true }], createdAt: cutoff, sourceCreatedAt: unknown, publishedAt: unknown,
    fetchedAt: '2025-04-20T00:00:00Z', storageKey: null, publicStorageKey: null, contentType: 'application/pdf', rawHash: `${id}-raw`, significantHash: `${id}-significant`, metadata, terms: [] };
  const material: Material = { id, title: id, kind: role ? 'news' : 'official_notice', sourceId: role ? 'developer-page' : 'official-page', sourceName: role ? 'Developer site' : 'Inspection', url: sourceUrl, author: null,
    language: 'ru', rights: 'public', versions: [version], currentVersionId: version.id,
    links: [{ id: `${id}-link`, subject: { type: 'project', id: 'project' }, partIds: ['block-a'], legalEntityId: null, confirmed: true, basis: 'confirmed project and block', validFrom: null, validTo: null }],
    report: { status: 'missing', lastError: null, report: null, history: [] }, timeline: [], synthetic: true, dataset: 'demo', originalPublicationId: null, repostIds: [], metadata: {} };
  const source: SourceVersionInput = { id: sourceVersionId, materialId: id, contentHash: `${id}-exact-selected-extraction`, fetchedAt: version.fetchedAt,
    issuedAt: null, eventAt: null, publishedAt: null, mediaType: 'application/pdf', sourceUrl, extractionStatus: 'ready', identityStatus: 'verified',
    subjects: [{ type: 'material', id }, { type: 'project', id: 'project' }], scope: { projectId: 'project', partIds: ['block-a'], companyBins: [] }, kind: material.kind };
  const evidence: EvidenceFragment[] = version.fragments.map(({ public: _public, ...fragment }) => fragment);
  return { selected: { material, version, source }, evidence, measurements };
}
function derive(...fixtures: ProgressFixture[]) {
  return deriveSelectedProgressFactors({ selected: fixtures.map(value => value.selected), evidence: fixtures.flatMap(value => value.evidence), observationCutoffAt: cutoff });
}

test('one selected inspection retains exact serialized citations, original provenance and original input without invented fragments', () => {
  const input = fixture();
  const before = JSON.stringify(input);
  const facts = derive(input);
  assert.equal(facts.length, 1);
  assert.equal(JSON.stringify(input), before);
  for (const citation of facts[0]!.evidence) {
    assert.equal(input.evidence[0]!.text.slice(citation.start, citation.end), citation.quote);
    assert.equal(citation.evidenceId, input.evidence[0]!.id);
  }
  const lineage = facts[0]!.details!.progressMeasurements as { materialVersionId: string; provenance: unknown }[];
  assert.equal(lineage[0]!.materialVersionId, input.selected.version.id);
  assert.deepEqual(lineage.map(item => item.provenance), input.measurements.map(item => item.provenance));
});

test('JSON object key reordering in saved metadata does not invent a new extraction or break exact public values', () => {
  const input = fixture();
  input.selected.version.metadata!.progressMeasurements = input.measurements.map(measurement => Object.fromEntries(Object.entries(measurement).reverse()));
  assert.equal(derive(input).length, 1);
});

test('material-level metadata, private fragments, stale evidence and unmatched public values cannot admit a reading', () => {
  const mutations = [
    (input: ProgressFixture) => { input.selected.material.metadata = input.selected.version.metadata!; input.selected.version.metadata = {}; },
    (input: ProgressFixture) => { input.selected.version.fragments[0]!.public = false; },
    (input: ProgressFixture) => { input.evidence[0]!.extractionVersion = 'older-extraction'; },
    (input: ProgressFixture) => { input.evidence[0]!.origin = 'article_quotation'; },
    (input: ProgressFixture) => { input.measurements[0]!.readyPercent = 99; },
    (input: ProgressFixture) => { input.selected.material.rights = 'restricted'; },
    (input: ProgressFixture) => { input.selected.source.fetchedAt = '2025-05-02T00:00:00Z'; },
  ];
  for (const mutate of mutations) { const input = fixture(); mutate(input); assert.deepEqual(derive(input), []); }
});

test('only an actual single confirmed project link and identical selected source part scope permit attribution', () => {
  const mutations = [
    (input: ProgressFixture) => { input.selected.material.links[0]!.confirmed = false; },
    (input: ProgressFixture) => { input.selected.material.links.push({ ...input.selected.material.links[0]!, id: 'other-link', subject: { type: 'project', id: 'other-project' } }); },
    (input: ProgressFixture) => { input.selected.source.scope.partIds = ['block-b']; },
    (input: ProgressFixture) => { input.selected.source.scope.partIds = []; input.selected.material.links[0]!.partIds = []; },
    (input: ProgressFixture) => { input.selected.source.scope.projectId = 'other-project'; },
    (input: ProgressFixture) => { input.selected.source.identityStatus = 'uncertain'; },
  ];
  for (const mutate of mutations) { const input = fixture(); mutate(input); assert.deepEqual(derive(input), []); }
  const unqualified = fixture('unqualified', statement().replaceAll(', блок А', '').replaceAll('блока А ', ''));
  unqualified.selected.material.links[0]!.partIds = [];
  unqualified.selected.source.scope.partIds = [];
  assert.equal(unqualified.measurements[0]!.extent, 'unqualified');
  assert.deepEqual(derive(unqualified), []);
});

test('even matching public and private metadata cannot borrow original provenance from another source', () => {
  const input = fixture('foreign', statement(), measurements => {
    for (const measurement of measurements) for (const proofs of Object.values(measurement.provenance)) for (const proof of proofs) proof.sourceUrl = 'https://other.example/inspection';
  });
  assert.deepEqual(derive(input), []);
});

test('new observations and contradictory latest observations prevent choosing an older larger gap', () => {
  const old = fixture('old', statement());
  const current = fixture('current', statement(75, '04'));
  assert.equal(derive(old).length, 1);
  assert.deepEqual(derive(old, current), []);
  const conflict = fixture('conflict', statement(40, '04'));
  assert.deepEqual(derive(old, current, conflict), []);
});

test('metrics with different denominators remain separate even when the two visible numbers diverge', () => {
  const input = fixture('different-metrics', statement(), measurements => {
    measurements[1]!.metricKind = 'cumulative_smr';
    measurements[1]!.measurementBasisId = 'khc_table3:cumulative_smr';
    measurements[1]!.denominatorLabel = 'Всего (только СМР)';
  });
  assert.deepEqual(derive(input), []);
});

test('project and part comparison survives different publisher participants without changing either source scope', () => {
  const developer = fixture('developer', 'ЖК «Проверочный», блок А: на дату 10.03.2025 строительная готовность составляет 80%.', undefined, 'developer_statement');
  const engineering = fixture('engineering', 'ЖК «Проверочный», блок А. Независимая проверка на дату 10.03.2025 установила: строительная готовность составляет 40%.');
  developer.selected.source.scope.companyBins = ['240140001234'];
  engineering.selected.source.scope.companyBins = ['240140001234', '050140003046'];
  const before = JSON.stringify([developer.selected.source, engineering.selected.source]);
  const facts = derive(developer, engineering);
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0]!.scope, { projectId: 'project', partIds: ['block-a'], companyBins: [] });
  assert.equal(JSON.stringify([developer.selected.source, engineering.selected.source]), before);
  const lineage = facts[0]!.details!.progressMeasurements as { sourceScope: SourceVersionInput['scope'] }[];
  assert.deepEqual(lineage.map(item => item.sourceScope.companyBins), [['240140001234'], ['240140001234', '050140003046']]);
});
