import assert from 'node:assert/strict';
import test from 'node:test';
import { PAGE_REVIEW_MODEL, unavailablePageReview, validateModelPageReview, validatePageReview, validateStoredPageReview, type CaptureEvidence, type PageReviewInput, type PageReviewSemanticResult } from './page-review-contracts.js';

function inputFor(text: string): PageReviewInput {
  return { capture: {
    captureHash: 'a'.repeat(64), parserVersion: 'evidence-fixture',
    origin: { sourceUrl: 'https://publisher.example/article', requestedUrl: 'https://publisher.example/article', rawHash: 'b'.repeat(64), contentType: 'text/plain', textOrigin: 'publisher_body' },
    text, blocks: [{ index: 0, start: 0, end: text.length, locator: 'p:0', page: null, group: null, kind: 'paragraph' }],
    metadata: [], links: [], images: [], attachments: [],
    completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
  } };
}
function resultFor(input: PageReviewInput, evidence: CaptureEvidence): PageReviewSemanticResult {
  return {
    status: 'reviewed', reason: null,
    material: { kind: 'article', subtype: null, title: null, language: null, summary: '', publisher: null, authors: [] },
    contentGroups: [], entities: [], mentions: [], dates: [],
    statements: [{ index: 0, kind: 'fact', text: evidence.quote, subjectEntityIndices: [], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence: [evidence] }],
    links: [], images: [], attachments: [],
    coverage: { blocks: input.capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null })), unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] }, unknowns: [],
  };
}

// Actual erroneous spans from the retained random-news result.completed on 2026-10-17.
const observed = [
  { text: '@type (string): Article', quote: 'Article', start: 17, end: 24, expected: 16 },
  { text: 'headline (string): Белоголовый сип: шанс на спасение', quote: 'Белоголовый сип: шанс на спасение', start: 20, end: 51, expected: 19 },
  { text: '@context (string): https://schema.org', quote: 'https://schema.org', start: 23, end: 36, expected: 19 },
  { text: '@id (string): https://vkcyprus.com/#organization', quote: 'https://vkcyprus.com/#organization', start: 24, end: 47, expected: 14 },
  { text: 'datePublished (string): 2025-12-31T10:42:00+00:00', quote: '2025-12-31T10:42:00+00:00', start: 27, end: 52, expected: 24 },
  { text: 'dateModified (string): 2025-12-31T13:58:57+00:00', quote: '2025-12-31T13:58:57+00:00', start: 27, end: 52, expected: 23 },
];

test('observed model prefix-count errors resolve to unique exact spans, then pass strict validation', () => {
  for (const row of observed) {
    const input = inputFor(row.text);
    const value = resultFor(input, { kind: 'block', index: 0, start: row.start, end: row.end, quote: row.quote });
    assert.throws(() => validatePageReview(input, value), /UTF-16/);
    const resolved = validateModelPageReview(input, value);
    const evidence = resolved.statements[0]!.evidence[0]!;
    assert.equal(evidence.start, row.expected);
    assert.equal(evidence.end, row.expected + row.quote.length);
    assert.equal(row.text.slice(evidence.start, evidence.end), evidence.quote);
    assert.doesNotThrow(() => validatePageReview(input, resolved));
    assert.equal(value.statements[0]!.evidence[0]!.start, row.start);
    const stored = { ...unavailablePageReview(input, 'initial'), ...value, modelObserved: PAGE_REVIEW_MODEL };
    assert.throws(() => validateStoredPageReview(input, stored), /UTF-16/);
  }
});

test('repeated exact quotes require valid disambiguating offsets, including overlapping matches', () => {
  const input = inputFor('😀 Сдан. Сдан.');
  const precise = resultFor(input, { kind: 'block', index: 0, start: 9, end: 14, quote: 'Сдан.' });
  assert.equal(validateModelPageReview(input, precise).statements[0]!.evidence[0]!.start, 9);
  const ambiguous = resultFor(input, { kind: 'block', index: 0, start: 1, end: 6, quote: 'Сдан.' });
  assert.throws(() => validateModelPageReview(input, ambiguous), /UTF-16/);
  const overlapping = inputFor('ааа');
  assert.throws(() => validateModelPageReview(overlapping, resultFor(overlapping, { kind: 'block', index: 0, start: 2, end: 4, quote: 'аа' })), /UTF-16/);
});

test('resolver cannot invent quotes, choose another block or access invisible batch evidence', () => {
  const input = inputFor('Первый.\nВторой.');
  input.capture.blocks = [
    { index: 0, start: 0, end: 7, locator: 'p:0', page: null, group: null, kind: 'paragraph' },
    { index: 1, start: 8, end: 15, locator: 'p:1', page: null, group: null, kind: 'paragraph' },
  ];
  for (const evidence of [
    { kind: 'block' as const, index: 0, start: 0, end: 7, quote: 'Второй.' },
    { kind: 'block' as const, index: 0, start: 0, end: 7, quote: 'Первый!' },
    { kind: 'block' as const, index: 99, start: 0, end: 7, quote: 'Первый.' },
  ]) assert.throws(() => validateModelPageReview(input, resultFor(input, evidence)), /UTF-16|unknown evidence/);
  const scope = { blockIndices: [0], metadataIndices: [], linkIndices: [], imageIndices: [], attachmentIndices: [] };
  const invisible = resultFor(input, { kind: 'block', index: 1, start: 1, end: 8, quote: 'Второй.' });
  invisible.coverage.blocks = invisible.coverage.blocks.filter(block => block.index === 0);
  assert.throws(() => validateModelPageReview(input, invisible, scope), /unknown evidence/);
});

test('unique metadata and astral text resolve with UTF16 offsets without splitting surrogates', () => {
  const input = inputFor('😀 Сип');
  input.capture.metadata = [{ index: 0, key: 'publisher', rawValue: '😀 Издатель', locator: 'meta:publisher' }];
  const value = resultFor(input, { kind: 'block', index: 0, start: 2, end: 5, quote: 'Сип' });
  value.material.publisher = { name: 'Издатель', evidence: [{ kind: 'metadata', index: 0, start: 2, end: 10, quote: 'Издатель' }] };
  const resolved = validateModelPageReview(input, value);
  assert.deepEqual(resolved.statements[0]!.evidence[0], { kind: 'block', index: 0, start: 3, end: 6, quote: 'Сип' });
  assert.equal(resolved.material.publisher!.evidence[0]!.start, 3);
  const broken = resultFor(input, { kind: 'block', index: 0, start: 1, end: 2, quote: input.capture.text.slice(1, 2) });
  assert.throws(() => validateModelPageReview(input, broken), /UTF-16/);
});

test('orphan navigation and unknown links can be fully inventoried without invented citations', () => {
  const input = inputFor('Факт.');
  input.capture.links = [{ index: 7, rawUrl: '/icon', resolvedUrl: 'https://publisher.example/icon', text: '', locator: 'iframe:0', blockIndices: [], fetchAllowed: false }];
  const evidence: CaptureEvidence = { kind: 'block', index: 0, start: 0, end: 5, quote: 'Факт.' };
  for (const relation of ['navigation', 'unknown'] as const) {
    const value = resultFor(input, evidence);
    value.links = [{ linkIndex: 7, relation, entityIndices: [], evidence: [] }];
    const reviewed = validateModelPageReview(input, value);
    assert.equal(reviewed.status, 'reviewed');
    assert.deepEqual(reviewed.links[0]!.evidence, []);
    assert.deepEqual(reviewed.coverage.unprocessedLinkIndices, []);
    assert.doesNotThrow(() => validateStoredPageReview(input, { ...unavailablePageReview(input, 'initial'), ...reviewed, modelObserved: PAGE_REVIEW_MODEL }));
  }
});

test('substantive link relations and any entity attribution still require exact evidence', () => {
  const input = inputFor('Факт.');
  input.capture.links = [{ index: 7, rawUrl: '/file', resolvedUrl: 'https://publisher.example/file', text: 'Факт.', locator: 'a:0', blockIndices: [0], fetchAllowed: true }];
  const evidence: CaptureEvidence = { kind: 'block', index: 0, start: 0, end: 5, quote: 'Факт.' };
  for (const relation of ['primary_source', 'document', 'project', 'developer', 'context'] as const) {
    const value = resultFor(input, evidence);
    value.links = [{ linkIndex: 7, relation, entityIndices: [], evidence: [] }];
    assert.throws(() => validateModelPageReview(input, value), /requires evidence/);
    value.links[0]!.evidence = [evidence];
    assert.doesNotThrow(() => validateModelPageReview(input, value));
  }
  for (const relation of ['navigation', 'unknown'] as const) {
    const value = resultFor(input, evidence);
    value.entities = [{ index: 0, kind: 'document', name: 'Факт', identifiers: [], city: null, address: null, evidence: [evidence] }];
    value.links = [{ linkIndex: 7, relation, entityIndices: [0], evidence: [] }];
    assert.throws(() => validateModelPageReview(input, value), /requires evidence/);
    value.links[0]!.evidence = [{ ...evidence, quote: 'Выдумка' }];
    assert.throws(() => validateModelPageReview(input, value), /UTF-16/);
  }
});

test('orphan link exception does not relax publisher, entity, date or statement evidence', () => {
  const input = inputFor('2025');
  const evidence: CaptureEvidence = { kind: 'block', index: 0, start: 0, end: 4, quote: '2025' };
  const publisher = resultFor(input, evidence);
  publisher.material.publisher = { name: 'Издатель', evidence: [] };
  assert.throws(() => validateModelPageReview(input, publisher));
  const entity = resultFor(input, evidence);
  entity.entities = [{ index: 0, kind: 'document', name: 'Документ', identifiers: [], city: null, address: null, evidence: [] }];
  assert.throws(() => validateModelPageReview(input, entity));
  const date = resultFor(input, evidence);
  date.dates = [{ index: 0, raw: '2025', value: '2025', end: null, precision: 'year', timezone: null, role: 'mentioned', evidence: [] }];
  assert.throws(() => validateModelPageReview(input, date));
  const statement = resultFor(input, evidence);
  statement.statements[0]!.evidence = [];
  assert.throws(() => validateModelPageReview(input, statement));
});
