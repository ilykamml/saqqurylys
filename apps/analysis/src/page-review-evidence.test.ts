import assert from 'node:assert/strict';
import test from 'node:test';
import { PAGE_REVIEW_MODEL, unavailablePageReview, validateModelPageReview, validatePageReview, validateStoredPageReview, type CaptureEvidence, type ModelPageReviewResponse, type PageReviewInput } from './page-review-contracts.js';

function inputFor(text: string): PageReviewInput {
  return { capture: {
    captureHash: 'a'.repeat(64), parserVersion: 'evidence-fixture',
    origin: { sourceUrl: 'https://publisher.example/article', requestedUrl: 'https://publisher.example/article', rawHash: 'b'.repeat(64), contentType: 'text/plain', textOrigin: 'publisher_body' },
    text, blocks: [{ index: 0, start: 0, end: text.length, locator: 'p:0', page: null, group: null, kind: 'paragraph' }],
    metadata: [], links: [], images: [], attachments: [],
    completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
  } };
}
type SourceReference = Pick<CaptureEvidence, 'kind' | 'index'>;
function resultFor(input: PageReviewInput, evidence: SourceReference): ModelPageReviewResponse {
  return {
    status: 'reviewed', reason: null,
    material: { kind: 'article', subtype: null, title: null, language: null, summary: '', publisher: null, authors: [] },
    contentGroups: [], entities: [], mentions: [], dates: [],
    statements: [{ index: 0, kind: 'fact', text: input.capture.text, subjectEntityIndices: [], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence: [evidence] }],
    links: [], images: [], attachments: [],
    coverage: { blocks: input.capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null })), limitations: [] }, unknowns: [],
  };
}

test('model references select the original block, not a rewritten or ambiguous quotation', () => {
  const input = inputFor('😀 Сдан. Сдан.');
  const value = resultFor(input, { kind: 'block', index: 0 });
  const resolved = validateModelPageReview(input, value);
  assert.deepEqual(resolved.statements[0]!.evidence, [
    { kind: 'block', index: 0, start: 0, end: input.capture.text.length, quote: input.capture.text },
  ]);
  assert.deepEqual(value.statements[0]!.evidence, [{ kind: 'block', index: 0 }]);
  assert.doesNotThrow(() => validatePageReview(input, resolved));
});

test('duplicate model statement IDs retain every claim and dependency in response order', () => {
  const input = inputFor('Срок сдачи: 2025.');
  const evidence: SourceReference = { kind: 'block', index: 0 };
  const value = resultFor(input, evidence);
  value.entities = [{ index: 7, kind: 'project', name: 'Проект', identifiers: [], city: null, address: null, evidence: [evidence] }];
  value.dates = [{ index: 9, raw: evidence, value: '2025', end: null, precision: 'year', timezone: null, role: 'planned', evidence: [evidence] }];
  value.statements = [0, 1, 2, 3, 3].map((index, position) => ({
    ...value.statements[0]!, index, kind: position === 4 ? 'event' : 'fact',
    text: `Подтверждённое утверждение ${position}.`, subjectEntityIndices: [7],
    objectEntityIndices: [], attributedToEntityIndex: 7, dateIndices: [9],
  }));
  const original = structuredClone(value);
  const resolved = validateModelPageReview(input, value);
  assert.equal(resolved.status, 'reviewed');
  assert.equal(resolved.dates[0]!.raw, input.capture.text);
  assert.deepEqual(resolved.statements.map(statement => statement.index), [0, 1, 2, 3, 4]);
  for (const [position, statement] of resolved.statements.entries()) {
    assert.deepEqual(statement, {
      ...original.statements[position]!, index: position,
      evidence: [{ kind: 'block', index: 0, start: 0, end: input.capture.text.length, quote: input.capture.text }],
    });
  }
  assert.deepEqual(value, original);
  assert.deepEqual(validateModelPageReview(input, value), resolved);
  const duplicateStored = structuredClone(resolved);
  duplicateStored.statements[4]!.index = 3;
  assert.throws(() => validatePageReview(input, duplicateStored), /duplicate statement index/);
  assert.throws(() => validateModelPageReview(input, { ...value, entities: [...value.entities, ...value.entities] }), /duplicate entity index/);
  assert.throws(() => validateModelPageReview(input, { ...value, dates: [...value.dates, ...value.dates] }), /duplicate date index/);
});

test('statement ID normalization never repairs unsupported evidence or dependencies', () => {
  const input = inputFor('Подтверждённый факт.');
  const value = resultFor(input, { kind: 'block', index: 0 });
  value.statements.push(
    { ...value.statements[0]!, evidence: [{ kind: 'block', index: 99 }] },
    { ...value.statements[0]!, subjectEntityIndices: [99] },
    { ...value.statements[0]!, dateIndices: [99] },
  );
  const resolved = validateModelPageReview(input, value);
  assert.equal(resolved.status, 'partial');
  assert.equal(resolved.statements.length, 1);
  assert.equal(resolved.statements[0]!.evidence[0]!.quote, input.capture.text);
  assert.match(resolved.reason!, /3 \(statement\)/);
  assert.equal(resolved.unknowns.some(unknown => unknown.status === 'unprocessed'), true);
});

test('missing or invisible source references reject only their dependent claims', () => {
  const input = inputFor('Первый.\nВторой.');
  input.capture.blocks = [
    { index: 0, start: 0, end: 7, locator: 'p:0', page: null, group: null, kind: 'paragraph' },
    { index: 1, start: 8, end: 15, locator: 'p:1', page: null, group: null, kind: 'paragraph' },
  ];
  const value = resultFor(input, { kind: 'block', index: 99 });
  value.statements.push({ ...value.statements[0]!, index: 1, evidence: [{ kind: 'block', index: 0 }] });
  const partial = validateModelPageReview(input, value);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.statements.map(statement => statement.index), [1]);
  assert.equal(partial.statements[0]!.evidence[0]!.quote, 'Первый.');
  assert.equal(partial.unknowns.some(unknown => unknown.status === 'unprocessed'), true);
  const scope = { blockIndices: [0], metadataIndices: [], linkIndices: [], imageIndices: [], attachmentIndices: [] };
  const invisible = resultFor(input, { kind: 'block', index: 1 });
  invisible.coverage.blocks = invisible.coverage.blocks.filter(block => block.index === 0);
  assert.deepEqual(validateModelPageReview(input, invisible, scope).statements, []);
});

test('foreign optional attachments do not discard supported facts or become source inventory', () => {
  const input = inputFor('Цена квартиры — 430000 тенге за квадратный метр.');
  const value = resultFor(input, { kind: 'block', index: 0 });
  value.attachments = [{ attachmentIndex: 99, role: 'document', entityIndices: [] }];
  const partial = validateModelPageReview(input, value);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.statements[0]!.evidence[0]!.quote, input.capture.text);
  assert.deepEqual(partial.attachments, []);
  assert.deepEqual(partial.coverage.unprocessedAttachmentIndices, []);
  assert.throws(() => validatePageReview(input, { ...partial, attachments: value.attachments }), /attachment/i);
  assert.throws(() => validateModelPageReview(input, { ...value, attachments: [...value.attachments, ...value.attachments] }), /duplicate/i);
});
test('host preserves links while HTML image inventory stays unprocessed by text review', () => {
  const input = inputFor('Официальный сайт компании.');
  input.capture.origin.contentType = 'text/html';
  const urls = ['https://www.instagram.com/tumar.group.astana/', 'https://www.instagram.com/tumar.oskemen/'];
  input.capture.links = urls.map((rawUrl, offset) => {
    const index = 47 + offset;
    return { index, rawUrl, resolvedUrl: rawUrl, text: '', locator: `a:${index}`, blockIndices: [], fetchAllowed: true };
  });
  input.capture.images = Array.from({ length: 133 }, (_, index) => ({ index, locator: `img:${index}`, blockIndices: [],
    candidates: [], alt: null, caption: null, width: null, height: null }));
  const evidence: SourceReference = { kind: 'block', index: 0 };
  const value = resultFor(input, evidence);
  value.links = [47, 48].map(linkIndex => ({ linkIndex, relation: 'context', entityIndices: [], evidence: [evidence] }));
  const { images: _discarded, ...textOnlyValue } = value;
  void _discarded;

  const partial = validateModelPageReview(input, textOnlyValue);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.coverage.unprocessedImageIndices, input.capture.images.map(image => image.index));
  assert.deepEqual(partial.images, []);
  assert.deepEqual(partial.links.map(link => link.linkIndex), [47, 48]);
  assert.deepEqual(partial.links.map(link => input.capture.links.find(source => source.index === link.linkIndex)?.rawUrl), urls);

  assert.throws(() => validateModelPageReview(input, { ...textOnlyValue, images: [{ imageIndex: 0, role: 'gallery', entityIndices: [], blockIndices: [] }] }));
  assert.throws(() => validateModelPageReview(input, { ...textOnlyValue, links: [...textOnlyValue.links, textOnlyValue.links[0]!] }), /duplicate link index/);
  const foreignLink = { linkIndex: 99, relation: 'context' as const, entityIndices: [], evidence: [evidence] };
  const rejected = validateModelPageReview(input, { ...textOnlyValue, links: [...textOnlyValue.links, foreignLink] });
  assert.deepEqual(rejected.links.map(link => link.linkIndex), [47, 48]);
  assert.equal(rejected.reason?.includes('link_source_reference'), true);
});

test('host materializes metadata and astral text without altering the source or weakening stored validation', () => {
  const input = inputFor('😀 Сип');
  input.capture.metadata = [{ index: 0, key: 'publisher', rawValue: '😀 Издатель', locator: 'meta:publisher' }];
  const value = resultFor(input, { kind: 'block', index: 0 });
  value.material.publisher = { name: 'Издатель', evidence: [{ kind: 'metadata', index: 0 }] };
  const resolved = validateModelPageReview(input, value);
  assert.equal(resolved.statements[0]!.evidence[0]!.quote, '😀 Сип');
  assert.equal(resolved.material.publisher!.evidence[0]!.quote, '😀 Издатель');
  resolved.statements[0]!.evidence[0] = { kind: 'block', index: 0, start: 1, end: 2, quote: input.capture.text.slice(1, 2) };
  assert.throws(() => validateStoredPageReview(input, {
    ...unavailablePageReview(input, 'initial'), ...resolved, modelObserved: PAGE_REVIEW_MODEL,
  }), /UTF-16/);
});

test('orphan navigation and unknown links can be fully inventoried without invented citations', () => {
  const input = inputFor('Факт.');
  input.capture.links = [{ index: 7, rawUrl: '/icon', resolvedUrl: 'https://publisher.example/icon', text: '', locator: 'iframe:0', blockIndices: [], fetchAllowed: false }];
  const evidence: SourceReference = { kind: 'block', index: 0 };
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
  const evidence: SourceReference = { kind: 'block', index: 0 };
  for (const relation of ['primary_source', 'document', 'project', 'developer', 'context'] as const) {
    const value = resultFor(input, evidence);
    value.links = [{ linkIndex: 7, relation, entityIndices: [], evidence: [] }];
    const partial = validateModelPageReview(input, value);
    assert.equal(partial.status, 'partial');
    assert.deepEqual(partial.links, []);
    assert.deepEqual(partial.coverage.unprocessedLinkIndices, [7]);
    assert.equal(partial.statements[0]!.evidence[0]!.quote, input.capture.text);
    value.links[0]!.evidence = [evidence];
    assert.doesNotThrow(() => validateModelPageReview(input, value));
  }
  for (const relation of ['navigation', 'unknown'] as const) {
    const value = resultFor(input, evidence);
    value.entities = [{ index: 0, kind: 'document', name: 'Факт', identifiers: [], city: null, address: null, evidence: [evidence] }];
    value.links = [{ linkIndex: 7, relation, entityIndices: [0], evidence: [] }];
    const unsupported = validateModelPageReview(input, value);
    assert.equal(unsupported.status, 'partial');
    assert.deepEqual(unsupported.links, []);
    assert.deepEqual(unsupported.coverage.unprocessedLinkIndices, [7]);
    value.links[0]!.evidence = [{ kind: 'block', index: 99 }];
    const partial = validateModelPageReview(input, value);
    assert.equal(partial.status, 'partial');
    assert.deepEqual(partial.links, []);
    assert.deepEqual(partial.coverage.unprocessedLinkIndices, [7]);
    assert.equal(partial.statements[0]!.evidence[0]!.quote, input.capture.text);
  }
});

test('orphan link exception does not relax publisher, entity, date or statement evidence', () => {
  const input = inputFor('2025');
  const evidence: SourceReference = { kind: 'block', index: 0 };
  const publisher = resultFor(input, evidence);
  publisher.material.publisher = { name: 'Издатель', evidence: [] };
  assert.throws(() => validateModelPageReview(input, publisher));
  const entity = resultFor(input, evidence);
  entity.entities = [{ index: 0, kind: 'document', name: 'Документ', identifiers: [], city: null, address: null, evidence: [] }];
  assert.throws(() => validateModelPageReview(input, entity));
  const date = resultFor(input, evidence);
  date.dates = [{ index: 0, raw: evidence, value: '2025', end: null, precision: 'year', timezone: null, role: 'mentioned', evidence: [] }];
  assert.throws(() => validateModelPageReview(input, date));
  const statement = resultFor(input, evidence);
  statement.statements[0]!.evidence = [];
  assert.throws(() => validateModelPageReview(input, statement));
});
