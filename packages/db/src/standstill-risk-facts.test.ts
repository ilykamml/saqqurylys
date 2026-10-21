import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnalysisReport, EvidenceCitation, EvidenceFragment, SourceReadingContext, SourceVersionInput } from '../../analysis-contracts/src/types.js';
import type { Material, MaterialVersion, Project } from '../../domain/src/index.js';
import { scoreRisk } from '../../analysis-contracts/src/scoring.js';
import { deriveSelectedStandstillFactors } from './standstill-risk-facts.js';
import type { SelectedOfferSource } from './offer-facts.js';

const cutoff = '2026-10-21T00:00:00.000Z';
interface StandstillFixture { selected: SelectedOfferSource; source: SourceVersionInput; material: Material; version: MaterialVersion; report: AnalysisReport; evidence: EvidenceFragment[]; readingContexts: SourceReadingContext[] }
const phrase = 'Сейчас здание простаивает.';
let sequence = 0;
function fixture(options: { state?: 'ongoing_standstill' | 'works_in_progress' | 'commissioned' | 'unknown'; temporal?: 'current_at_source_date' | 'historical' | 'uncertain';
  extent?: 'whole_project' | 'part_set' | 'unqualified'; sourceParts?: string[]; findingParts?: string[]; publishedAt?: string; type?: 'source_fact' | 'author_claim' | 'analysis_inference' | 'uncertainty'; quote?: string } = {}): StandstillFixture {
  const id = `standstill-${++sequence}`;
  const sourceVersionId = `${id}-source`;
  const versionId = `${id}-version`;
  const extractionVersion = 'extract-1';
  const parts = options.sourceParts ?? ['A', 'B'];
  const findingParts = options.findingParts ?? parts;
  const quote = options.quote ?? phrase;
  const fragment: EvidenceFragment = { id: `${id}-evidence`, materialId: id, sourceVersionId, extractionVersion, text: phrase,
    locator: 'text:0-27' };
  const version = { id: versionId, sourceVersionId, extractionVersion, text: phrase, extractionStatus: 'ready',
    fragments: [{ ...fragment, public: true }], rawHash: `${id}-raw`, significantHash: `${id}-significant`, metadata: {} } as unknown as MaterialVersion;
  const material = { id, sourceId: 'informburo', rights: 'public', currentVersionId: versionId, versions: [version],
    links: [{ id: `${id}-link`, subject: { type: 'project', id: 'project' }, partIds: parts, confirmed: true }] } as unknown as Material;
  const source: SourceVersionInput = { id: sourceVersionId, materialId: id, contentHash: `${id}-content`, fetchedAt: '2026-10-21T00:00:00.000Z',
    issuedAt: null, eventAt: null, publishedAt: options.publishedAt ?? '2026-02-24T03:44:04.000Z', mediaType: 'text/html',
    sourceUrl: `https://news.example/${id}`, extractionStatus: 'ready', identityStatus: 'verified',
    subjects: [{ type: 'material', id }, { type: 'project', id: 'project' }], scope: { projectId: 'project', partIds: parts, companyBins: [] }, kind: 'news' };
  const selected = { material, version, source } as SelectedOfferSource;
  const citation: EvidenceCitation = { evidenceId: fragment.id, sourceVersionId, quote, start: 0, end: quote.length };
  const report = { subject: { type: 'material', id }, source_versions: [sourceVersionId], analysis_version: `${id}-analysis`,
    findings: [{ id: `${id}-finding`, type: options.type ?? 'source_fact', subject: { type: 'material', id },
      scope: { projectId: 'project', partIds: findingParts, companyBins: [] }, evidence: [citation],
      constructionObservation: { state: options.state ?? 'ongoing_standstill', temporal: options.temporal ?? 'current_at_source_date',
        extent: options.extent ?? (findingParts.length ? 'part_set' : 'whole_project'), materialityBasis: 'источник сообщает о продолжающемся простое незавершённого здания' } }],
  } as unknown as AnalysisReport;
  const evidence = [fragment];
  const readingContexts: SourceReadingContext[] = [];
  return { selected, source, material, version, report, evidence, readingContexts };
}
function derive(...items: StandstillFixture[]) {
  return deriveSelectedStandstillFactors({ selected: items.map(item => item.selected), projects: [{ id: 'project', identityStatus: 'confirmed',
    redirectedTo: null, parts: [{ id: 'A' }, { id: 'B' }, { id: 'C' }] } as unknown as Project], materialReports: items.map(item => item.report),
    evidence: items.flatMap(item => item.evidence), sourceFacts: [], readingContexts: items.flatMap(item => item.readingContexts), observationCutoffAt: cutoff });
}
test('admits exact selected public evidence and dates “сейчас” at publication, not fetch time', () => {
  const item = fixture();
  const facts = derive(item);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.factor, 'R6');
  assert.equal(facts[0]!.details?.verificationMethod, 'selected_documented_standstill_v1');
  assert.equal(facts[0]!.details?.observationAt, '2026-02-24T03:44:04.000Z');
  assert.match(facts[0]!.explanation, /не осмотр на дату получения/u);
  assert.equal(facts[0]!.scope.partIds.join(','), 'A,B');
  const scored = scoreRisk(facts);
  assert.equal(scored.factors.filter(factor => factor.id === 'R6').length, 1);
  assert.equal(scored.factors.find(factor => factor.id === 'R6')!.weight, 5);
});
test('admits a quotation supplement only through its selected private-reading lineage', () => {
  const item = fixture();
  const contentHash = 'a'.repeat(64);
  const baseExtractionVersion = item.version.extractionVersion;
  item.version.extractionVersion = `${baseExtractionVersion}:private-reading-1:${contentHash}`;
  item.version.fragments = [];
  item.version.metadata = { analysisInput: { contentHash, sourceVersionId: item.source.id, rawHash: item.version.rawHash,
    significantHash: item.version.significantHash, extractionVersion: baseExtractionVersion } };
  const quotationExtractionVersion = `${baseExtractionVersion}:public-quotation-selected-1:${'b'.repeat(64)}`;
  const quotation = { id: `${item.material.id}-quotation`, materialId: item.material.id, sourceVersionId: item.source.id,
    extractionVersion: quotationExtractionVersion, text: phrase, locator: 'text:offset:0-27', public: true, origin: 'article_quotation' } as unknown as EvidenceFragment;
  item.material.versions.push({ ...item.version, id: `${item.version.id}-quotation`, extractionVersion: quotationExtractionVersion,
    fragments: [quotation], metadata: { publicQuotation: { materialVersionId: item.version.id, sourceVersionId: item.source.id,
      contentHash, extractionVersion: baseExtractionVersion } } } as unknown as MaterialVersion);
  item.readingContexts.push({ materialId: item.material.id, materialVersionId: item.version.id, sourceVersionId: item.source.id,
    extractionVersion: baseExtractionVersion, contentHash, text: phrase } as unknown as SourceReadingContext);
  item.evidence = [quotation];
  item.report.findings[0]!.evidence = [{ evidenceId: quotation.id, sourceVersionId: item.source.id, quote: phrase, start: 0, end: phrase.length }];
  const facts = derive(item);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.evidence[0]!.evidenceId, quotation.id);
});


test('rejects inference, unknown, uncertain or historical observations, undated/future publication and non-exact evidence', () => {
  assert.deepEqual(derive(fixture({ type: 'analysis_inference' })), []);
  assert.deepEqual(derive(fixture({ state: 'unknown' })), []);
  assert.deepEqual(derive(fixture({ temporal: 'uncertain' })), []);
  assert.deepEqual(derive(fixture({ temporal: 'historical' })), []);
  assert.deepEqual(derive(fixture({ publishedAt: '' })), []);
  const privateEvidence = fixture();
  privateEvidence.version.fragments[0]!.public = false;
  assert.deepEqual(derive(privateEvidence), []);
  assert.deepEqual(derive(fixture({ publishedAt: '2026-11-01T00:00:00.000Z' })), []);
  assert.deepEqual(derive(fixture({ quote: 'fabricated quotation' })), []);
  assert.deepEqual(derive(fixture({ extent: 'whole_project', sourceParts: ['A'], findingParts: ['A'] })), []);
  assert.deepEqual(derive(fixture({ extent: 'unqualified', sourceParts: [], findingParts: [] })), []);
});

test('requires the current selected capture and ignores an obsolete report capture', () => {
  const item = fixture();
  item.material.currentVersionId = 'newer-version';
  assert.deepEqual(derive(item), []);
});

test('newer and equal-date part counterevidence removes only the overlapping part', () => {
  const idle = fixture({ publishedAt: '2026-02-24T03:44:04.000Z' });
  const resumed = fixture({ state: 'works_in_progress', sourceParts: ['B', 'C'], findingParts: ['B', 'C'], publishedAt: '2026-03-01T00:00:00.000Z' });
  const facts = derive(idle, resumed);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]!.scope.partIds.join(','), 'A');
  const sameDay = fixture({ state: 'commissioned', sourceParts: ['B'], findingParts: ['B'], publishedAt: '2026-02-24T03:44:04.000Z' });
  assert.equal(derive(idle, sameDay)[0]!.scope.partIds.join(','), 'A');
});

test('whole-project claims are not cleared by part counterevidence or a union of known parts', () => {
  const whole = fixture({ sourceParts: [], findingParts: [], extent: 'whole_project' });
  const first = fixture({ state: 'commissioned', sourceParts: ['A'], findingParts: ['A'], publishedAt: '2026-03-01T00:00:00.000Z' });
  const second = fixture({ state: 'commissioned', sourceParts: ['B'], findingParts: ['B'], publishedAt: '2026-03-02T00:00:00.000Z' });
  const facts = derive(whole, first, second);
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0]!.scope.partIds, []);
  assert.match(facts[0]!.explanation, /commissioned A; дата публикации|commissioned B; дата публикации/u);
  assert.match(facts[0]!.explanation, /не подтверждает состояние всего проекта на дату получения/u);
  assert.doesNotMatch(facts[0]!.explanation, /спорный объём исключён/u);
});
