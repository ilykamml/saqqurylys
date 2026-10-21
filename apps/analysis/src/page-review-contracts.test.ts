import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPageReviewBatches, canReusePageReview, fullPageReviewScope, mergePageReviewBatches, pageReviewCacheKey, pageReviewPrompt, PAGE_REVIEW_MODEL, PAGE_REVIEW_VERSION, scopedPageReviewModelSchema, unavailablePageReview, validateArchivedPageReview, validateMaterialCapture, validatePageReview, validateStoredPageReview, type CaptureEvidence, type MaterialCapture, type PageReviewInput, type PageReviewScope, type PageReviewSemanticResult } from './page-review-contracts.js';

function fixture(paragraphs = ['Альфа и Бета строятся компанией Строй. Строй сменил директора в 2025 году.']): PageReviewInput {
  let start = 0;
  const blocks: MaterialCapture['blocks'] = paragraphs.map((text, index) => {
    const block = { index, start, end: start + text.length, locator: `p:${index}`, page: null, group: null, kind: 'paragraph' as const };
    start += text.length + 1;
    return block;
  });
  return { capture: { captureHash: 'a'.repeat(64), parserVersion: 'fixture-1', origin: { sourceUrl: 'https://publisher.example/article', requestedUrl: 'https://publisher.example/article', rawHash: 'b'.repeat(64), contentType: 'text/html', textOrigin: 'publisher_body' }, text: paragraphs.join('\n'), blocks, metadata: [{ index: 0, key: 'publisher', rawValue: 'Издатель', locator: 'meta:publisher' }], links: [], images: [], attachments: [], completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] } } };
}
function quote(input: PageReviewInput, text: string, index = 0, start?: number): CaptureEvidence {
  const block = input.capture.blocks.find(item => item.index === index)!;
  const local = input.capture.text.slice(block.start, block.end);
  const offset = start ?? local.indexOf(text);
  return { kind: 'block', index, start: offset, end: offset + text.length, quote: text };
}
function semantic(input: PageReviewInput, scope: PageReviewScope = fullPageReviewScope(input.capture)): PageReviewSemanticResult {
  return { status: 'reviewed', reason: null, material: { kind: 'news_article', subtype: null, title: null, language: 'ru', summary: 'Сообщения источника.', publisher: scope.metadataIndices.includes(0) ? { name: 'Издатель', evidence: [{ kind: 'metadata', index: 0, start: 0, end: 8, quote: 'Издатель' }] } : null, authors: [] }, contentGroups: [], entities: [], mentions: [], dates: [], statements: [], links: [], images: [], attachments: [], coverage: { blocks: scope.blockIndices.map(index => ({ index, status: 'processed', reason: null })), unprocessedLinkIndices: [...scope.linkIndices], unprocessedImageIndices: [...scope.imageIndices], unprocessedAttachmentIndices: [...scope.attachmentIndices], limitations: [] }, unknowns: [] };
}

test('one multi-project material preserves company-only subject scope for consumers', () => {
  const input = fixture();
  const value = semantic(input);
  value.entities = ['Альфа', 'Бета', 'Строй'].map((name, index) => ({ index, kind: index === 2 ? 'company' : 'project', name, identifiers: [], city: null, address: null, evidence: [quote(input, name)] }));
  value.dates = [{ index: 0, raw: '2025', value: '2025', end: null, precision: 'year', timezone: null, role: 'event', evidence: [quote(input, '2025')] }];
  value.statements = [{ index: 0, kind: 'fact', text: 'Компания строит два ЖК.', subjectEntityIndices: [2], objectEntityIndices: [0, 1], attributedToEntityIndex: null, dateIndices: [], evidence: [quote(input, 'Альфа и Бета строятся компанией Строй.')] }, { index: 1, kind: 'event', text: 'Строй сменил директора.', subjectEntityIndices: [2], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [0], evidence: [quote(input, 'Строй сменил директора в 2025 году.')] }];
  const result = validatePageReview(input, value);
  assert.deepEqual(result.statements[1]!.subjectEntityIndices.map(index => result.entities.find(entity => entity.index === index)!.kind), ['company']);
  assert.deepEqual(result.statements[1]!.objectEntityIndices, []);
  assert.equal(result.entities.filter(entity => entity.kind === 'project').length, 2);
});

test('typed dates preserve year, month, quarter, day, instant, interval and unknown precision', () => {
  const values = ['2025', '2025-04', '2025-Q2', '2025-04-17', '2025-04-17T10:00:00+05:00', '2025–2026', 'позже'];
  const input = fixture(values);
  const result = semantic(input);
  const precisions = ['year', 'month', 'quarter', 'day', 'instant', 'interval', 'unknown'] as const;
  result.dates = values.map((raw, index) => ({ index, raw, value: index === 6 ? null : index === 5 ? '2025' : raw, end: index === 5 ? '2026' : null, precision: precisions[index]!, timezone: index === 4 ? '+05:00' : null, role: index === 2 ? 'planned' : 'mentioned', evidence: [quote(input, raw, index)] }));
  assert.deepEqual(validatePageReview(input, result).dates.map(date => date.precision), precisions);
  const invalid = structuredClone(result);
  invalid.dates[0]!.precision = 'day';
  assert.throws(() => validatePageReview(input, invalid), /precision/);
  invalid.dates[0] = { ...result.dates[0]!, value: '2025-02-30', precision: 'day' };
  assert.throws(() => validatePageReview(input, invalid), /precision/);
  invalid.dates[0] = { ...result.dates[0]!, raw: '2026' };
  assert.throws(() => validatePageReview(input, invalid), /raw text/);
});

test('invented evidence, indices, URLs and host fields are rejected', () => {
  const input = fixture();
  input.capture.links = [{ index: 7, rawUrl: '/alpha', resolvedUrl: 'https://publisher.example/alpha', text: 'Альфа', locator: 'a:1', blockIndices: [0], fetchAllowed: true }];
  const base = semantic(input);
  base.coverage.unprocessedLinkIndices = [];
  base.links = [{ linkIndex: 7, relation: 'project', entityIndices: [], evidence: [quote(input, 'Альфа')] }];
  const result = validatePageReview(input, base);
  assert.equal(input.capture.links.find(link => link.index === result.links[0]!.linkIndex)!.resolvedUrl, 'https://publisher.example/alpha');
  const invented = structuredClone(base);
  invented.links[0]!.evidence[0]!.quote = 'Не было в источнике';
  assert.throws(() => validatePageReview(input, invented), /UTF-16/);
  assert.throws(() => validatePageReview(input, { ...base, links: [{ ...base.links[0], linkIndex: 99 }] }), /unknown/);
  assert.throws(() => validatePageReview(input, { ...base, links: [{ ...base.links[0], url: 'https://invented.example/' }] }));
  assert.throws(() => validatePageReview(input, { ...base, captureHash: input.capture.captureHash }));
  assert.throws(() => validatePageReview(input, { ...base, links: [base.links[0], base.links[0]] }), /duplicate/);
  invented.links[0]!.evidence = [{ ...quote(input, 'Альфа'), index: 99 }];
  assert.throws(() => validatePageReview(input, invented), /unknown/);
});

test('duplicate quotes retain their exact UTF16 occurrence through deterministic merging', () => {
  const input = fixture(['😀 Сдан. Сдан.', 'Сдан.']);
  const scopes = input.capture.blocks.map(block => ({ blockIndices: [block.index], metadataIndices: [0], linkIndices: [], imageIndices: [], attachmentIndices: [] }));
  const batches = scopes.map(scope => {
    const result = semantic(input, scope);
    const index = scope.blockIndices[0]!;
    const evidence = index === 0 ? [quote(input, 'Сдан.', 0, 9)] : [quote(input, 'Сдан.', 1)];
    result.statements = [{ index: 0, kind: 'status' as const, text: 'Сдан.', subjectEntityIndices: [], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence }];
    return { scope, result: validatePageReview(input, result, scope) };
  });
  const merged = mergePageReviewBatches(input, batches);
  assert.equal(merged.statements.length, 2);
  assert.deepEqual(merged.statements.map(item => item.evidence[0]!.start), [9, 0]);
  assert.deepEqual(mergePageReviewBatches(input, batches), merged);
  const invalid = semantic(input);
  invalid.material.authors = [{ name: 'bad', evidence: [{ kind: 'block', index: 0, start: 1, end: 2, quote: input.capture.text.slice(1, 2) }] }];
  assert.throws(() => validatePageReview(input, invalid), /UTF-16/);
});

test('merged duplicate entities and dates keep unique references without losing distinct subjects', () => {
  const input = fixture(['Строй и Бета строятся в 2025 и 2026 году.']);
  const result = semantic(input);
  result.entities = ['Строй', 'Строй', 'Бета'].map((name, index) => ({
    index, kind: 'company', name, identifiers: [], city: null, address: null,
    evidence: [quote(input, name)],
  }));
  result.dates = ['2025', '2025', '2026'].map((raw, index) => ({
    index, raw, value: raw, end: null, precision: 'year', timezone: null,
    role: 'event', evidence: [quote(input, raw)],
  }));
  result.statements = [{
    index: 0, kind: 'event', text: 'Строй и Бета строятся.',
    subjectEntityIndices: [0, 1, 2], objectEntityIndices: [1, 0],
    attributedToEntityIndex: 1, dateIndices: [0, 1, 2],
    evidence: [quote(input, 'Строй и Бета строятся в 2025 и 2026 году.')],
  }];
  const scope = fullPageReviewScope(input.capture);
  const validated = validatePageReview(input, result, scope);
  const merged = mergePageReviewBatches(input, [{ scope, result: validated }]);
  assert.deepEqual(merged.entities.map(entity => entity.name), ['Строй', 'Бета']);
  assert.deepEqual(merged.dates.map(date => date.value), ['2025', '2026']);
  assert.deepEqual(merged.statements[0]!.subjectEntityIndices, [0, 1]);
  assert.deepEqual(merged.statements[0]!.objectEntityIndices, [0]);
  assert.deepEqual(merged.statements[0]!.dateIndices, [0, 1]);
  assert.equal(merged.statements[0]!.attributedToEntityIndex, 0);
  assert.deepEqual(merged.statements[0]!.evidence, validated.statements[0]!.evidence);
});

test('partial transport, index-only text and omitted inventory never claim complete coverage', () => {
  const input = fixture();
  input.capture.completeness.text = 'partial';
  input.capture.completeness.missingPages = [2];
  input.capture.origin.textOrigin = 'index_only';
  const result = validatePageReview(input, semantic(input));
  assert.equal(result.status, 'partial');
  assert.match(result.reason!, /partial/);
  assert.match(result.coverage.limitations.join(' '), /publisher body/);
  const missing = semantic(input);
  missing.coverage.blocks = [];
  assert.throws(() => validatePageReview(input, missing), /omits a block/);
  const unavailable = unavailablePageReview(input, 'Provider temporarily unavailable');
  assert.equal(validateStoredPageReview(input, unavailable).coverage.blocks[0]!.status, 'unprocessed');
});

test('unavailable HTML review covers only links in its semantic review scope', () => {
  const input = fixture();
  input.capture.links = [{ index: 0, rawUrl: '/article', resolvedUrl: 'https://publisher.example/article', text: 'Article',
    locator: 'html:a:0', blockIndices: [], fetchAllowed: true }];
  const unavailable = unavailablePageReview(input, 'Provider temporarily unavailable');
  assert.deepEqual(fullPageReviewScope(input.capture).linkIndices, []);
  assert.deepEqual(unavailable.coverage.unprocessedLinkIndices, []);
  assert.equal(validateStoredPageReview(input, unavailable).status, 'unavailable');
});

test('cache identity and stored validation are target-free, immutable and exact-model bound', () => {
  const input = fixture();
  const first = pageReviewCacheKey({ ...input, signal: new AbortController().signal });
  assert.equal(first, pageReviewCacheKey({ ...input, target: { projectId: 'other' } } as PageReviewInput));
  const envelope = { ...unavailablePageReview(input, 'initial'), ...semantic(input), modelObserved: PAGE_REVIEW_MODEL };
  const cached = validateStoredPageReview(input, envelope);
  assert.equal(cached.contractVersion, PAGE_REVIEW_VERSION);
  assert.equal(validateStoredPageReview({ ...input, target: { companyId: 'different' } } as PageReviewInput, cached).status, 'reviewed');
  assert.throws(() => validateStoredPageReview(input, { ...cached, modelObserved: 'another-model' }));
  assert.throws(() => validateStoredPageReview(input, { ...cached, instructionFingerprint: 'old' }));
  assert.throws(() => validateStoredPageReview(input, { ...cached, contractVersion: 'page-review-1' }));
  assert.throws(() => validateStoredPageReview(input, { ...cached, captureHash: 'c'.repeat(64) }), /hash mismatch/);
  const changed = structuredClone(input);
  changed.capture.metadata[0]!.rawValue = 'Другое';
  assert.notEqual(pageReviewCacheKey(changed), first);
});

test('historical instructions remain readable without becoming current cache entries', () => {
  const input = fixture();
  const statement = { index: 0, kind: 'event', text: 'Строй сменил директора.', subjectEntityIndices: [], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence: [quote(input, 'Строй сменил директора в 2025 году.')] };
  const archived = { ...unavailablePageReview(input, 'initial'), ...semantic(input), modelObserved: PAGE_REVIEW_MODEL, instructionFingerprint: '0'.repeat(64), statements: [statement] };
  const result = validateArchivedPageReview(input, archived);
  assert.equal(result.instructionFingerprint, archived.instructionFingerprint);
  assert.deepEqual(result.statements, [statement]);
  assert.throws(() => validateStoredPageReview(input, archived));
  assert.throws(() => validateArchivedPageReview(input, { ...archived, instructionFingerprint: 'invalid' }));
  assert.throws(() => validateArchivedPageReview(input, { ...archived, captureHash: 'c'.repeat(64) }), /hash mismatch/);
  const corrupted = structuredClone(archived);
  corrupted.statements[0]!.evidence[0]!.quote = 'Другой факт';
  assert.throws(() => validateArchivedPageReview(input, corrupted));
});

test('archived HTML review link indices stay bound to the original capture inventory', () => {
  const input = fixture();
  input.capture.links = [
    { index: 3, rawUrl: 'https://publisher.example/recommendations', resolvedUrl: 'https://publisher.example/recommendations',
      text: '', locator: 'nav:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 7, rawUrl: 'https://publisher.example/project', resolvedUrl: 'https://publisher.example/project',
      text: 'ЖК', locator: 'main > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 9, rawUrl: 'https://publisher.example/project/second', resolvedUrl: 'https://publisher.example/project/second',
      text: 'ЖК', locator: 'main > a:nth-child(2)', blockIndices: [], fetchAllowed: true },
  ];
  const originalScope = { ...fullPageReviewScope(input.capture), linkIndices: [3, 7] };
  const historicalSemantic = semantic(input, originalScope);
  const archived = { ...unavailablePageReview(input, 'initial'), ...historicalSemantic,
    modelObserved: PAGE_REVIEW_MODEL, instructionFingerprint: '0'.repeat(64) };
  assert.deepEqual(fullPageReviewScope(input.capture).linkIndices, [7, 9]);
  assert.throws(() => validatePageReview(input, historicalSemantic));
  assert.deepEqual(validateArchivedPageReview(input, archived).coverage.unprocessedLinkIndices, [3, 7]);
  const invalid = structuredClone(archived);
  invalid.coverage.unprocessedLinkIndices = [3, 99];
  assert.throws(() => validateArchivedPageReview(input, invalid));
});

test('HTML page text requests omit image records while document captures retain their existing image path', () => {
  const input = fixture(['Застройщик сообщил о начале продаж.']);
  input.capture.images = Array.from({ length: 133 }, (_, index) => ({
    index, locator: `img:${index}`, blockIndices: [0],
    candidates: [{ rawUrl: `https://images.example.test/private-image-${index}-${'x'.repeat(240)}`, resolvedUrl: null, origin: 'srcset' as const }],
    alt: `PRIVATE_ALT_${index}`, caption: `PRIVATE_CAPTION_${index}`, width: 4096, height: 3072,
  }));
  const scopes = buildPageReviewBatches(input.capture, 20_000);
  assert.equal(scopes.length, 1);
  assert.deepEqual(scopes[0]!.imageIndices, input.capture.images.map(image => image.index));
  const prompt = pageReviewPrompt(input, scopes[0]!, 0, scopes.length);
  const data = JSON.parse(prompt.slice(prompt.indexOf('{')));
  assert.equal(data.capture.images, undefined);
  assert.equal(data.batch.imageIndices, undefined);
  assert.equal(prompt.includes('private-image-'), false);
  assert.equal(prompt.includes('PRIVATE_ALT_'), false);
  assert.equal(prompt.includes('PRIVATE_CAPTION_'), false);
  assert.equal('images' in scopedPageReviewModelSchema(scopes[0]!, input.capture).shape, false);

  const document = structuredClone(input.capture);
  document.origin.contentType = 'application/pdf';
  for (const textOrigin of ['document_text', 'ocr'] as const) {
    document.origin.textOrigin = textOrigin;
    const documentPrompt = pageReviewPrompt({ capture: document }, scopes[0]!, 0, 1);
    const documentData = JSON.parse(documentPrompt.slice(documentPrompt.indexOf('{')));
    assert.equal(documentData.capture.images.length, 133);
    assert.deepEqual(documentData.batch.imageIndices, scopes[0]!.imageIndices);
    assert.equal('images' in scopedPageReviewModelSchema(scopes[0]!, document).shape, true);
  }
});

test('HTML image:srcset metadata is excluded from text review without dropping other metadata or capture', () => {
  const input = fixture();
  input.capture.metadata.push(
    { index: 1, key: 'image:srcset', rawValue: 'https://images.example.test/large.jpg 2x', locator: 'meta:image:srcset' },
    { index: 2, key: 'og:title', rawValue: 'Источник о стройке', locator: 'meta:og:title' },
    { index: 3, key: 'image:srcset:width', rawValue: '1200', locator: 'meta:image:srcset:width' },
  );
  const capturedMetadata = structuredClone(input.capture.metadata);
  const scopes = buildPageReviewBatches(input.capture, 20_000);
  assert.deepEqual(fullPageReviewScope(input.capture).metadataIndices, [0, 2, 3]);
  assert.deepEqual(scopes.flatMap(scope => scope.metadataIndices), [0, 2, 3]);
  const prompt = pageReviewPrompt(input, scopes[0]!, 0, scopes.length);
  assert.equal(prompt.includes('images.example.test'), false);
  assert.match(prompt, /Источник о стройке/);
  assert.match(prompt, /1200/);
  assert.deepEqual(input.capture.metadata, capturedMetadata);
  const pdf = structuredClone(input.capture);
  pdf.origin.contentType = 'application/pdf';
  assert.deepEqual(fullPageReviewScope(pdf).metadataIndices, [0, 1, 2, 3]);


  const reviewed = mergePageReviewBatches(input, scopes.map(scope => ({ scope, result: semantic(input, scope) })));
  assert.equal(reviewed.status, 'reviewed');
  assert.equal(reviewed.coverage.limitations.some(item => /image:srcset metadata is intentionally excluded; image contents were not reviewed/u.test(item)), true);

  const missing = { ...scopes[0]!, metadataIndices: [0] };
  const incomplete = mergePageReviewBatches(input, [{ scope: missing, result: semantic(input, missing) }]);
  assert.equal(canReusePageReview(incomplete, input.capture), false, 'missing non-image metadata must not become cacheable');
});

test('stable batches retain metadata evidence and all related image/link/attachment blocks', () => {
  const input = fixture(Array.from({ length: 8 }, (_, index) => `Раздел ${index}: ${'материал '.repeat(120)}`));
  input.capture.origin.contentType = 'application/pdf';
  input.capture.origin.textOrigin = 'document_text';
  input.capture.links = [{ index: 5, rawUrl: '/permit', resolvedUrl: 'https://publisher.example/permit', text: 'Разрешение', locator: 'a:5', blockIndices: [0, 1], fetchAllowed: true }];
  input.capture.images = [{ index: 9, locator: 'img:9', blockIndices: [1, 2], candidates: [], alt: null, caption: null, width: null, height: null }];
  input.capture.attachments = [{ index: 4, linkIndices: [5], locator: 'a:5', declaredMediaType: 'application/pdf', label: null }];
  const scopes = buildPageReviewBatches(input.capture, 5500);
  assert.ok(scopes.length > 1);
  assert.deepEqual(buildPageReviewBatches(input.capture, 5500), scopes);
  assert.deepEqual(scopes.flatMap(scope => scope.blockIndices).sort((a, b) => a - b), input.capture.blocks.map(block => block.index));
  const linked = scopes.find(scope => scope.linkIndices.includes(5))!;
  assert.ok([0, 1, 2].every(index => linked.blockIndices.includes(index)));
  assert.deepEqual(linked.imageIndices, [9]);
  assert.deepEqual(linked.attachmentIndices, [4]);
  assert.deepEqual(scopes.flatMap(scope => scope.metadataIndices), [0]);
  for (const [index, scope] of scopes.entries()) {
    const prompt = pageReviewPrompt(input, scope, index, scopes.length);
    const data = JSON.parse(prompt.slice(prompt.indexOf('{')));
    assert.equal(data.capture.text, undefined);
    assert.deepEqual(data.capture.metadata.map((item: { index: number }) => item.index), scope.metadataIndices);
    assert.deepEqual(data.batch.blockIndices, scope.blockIndices);
    assert.doesNotThrow(() => validatePageReview(input, semantic(input, scope), scope));
  }
});

test('one configured fitting capture remains one scope beyond the former item count', () => {
  const input = fixture(Array.from({ length: 129 }, (_, index) => `Абзац ${index}.`));
  input.capture.images = [{ index: 3, locator: 'img:3', blockIndices: [128], candidates: [], alt: null, caption: null, width: null, height: null }];
  const scopes = buildPageReviewBatches(input.capture, 100_000);
  assert.equal(scopes.length, 1);
  assert.deepEqual(scopes[0]!.blockIndices, input.capture.blocks.map(block => block.index));
  assert.deepEqual(scopes[0]!.imageIndices, [3]);
});
test('ordinary captures need one parse and budget-omitted indivisible blocks remain honestly partial', () => {
  const ordinary = fixture();
  assert.equal(buildPageReviewBatches(ordinary.capture, 24_000).length, 1);
  const input = fixture(['малый', 'б'.repeat(50_000)]);
  const scopes = buildPageReviewBatches(input.capture, 24_000);
  assert.equal(scopes.length, 2);
  assert.ok(pageReviewPrompt(input, scopes[1]!, 1, 2).length > 24_000);
  const merged = mergePageReviewBatches(input, [{ scope: scopes[0]!, result: semantic(input, scopes[0]!) }], 'Insufficient remaining token budget for the indivisible block.');
  assert.equal(merged.status, 'partial');
  assert.equal(merged.coverage.blocks[1]!.status, 'unprocessed');
  assert.equal(mergePageReviewBatches(input, [], 'No budget.').status, 'unavailable');
});

test('HTML text review filters navigation and duplicate runtime links without shrinking captured inventory', () => {
  const input = fixture();
  input.capture.links = [
    { index: 0, rawUrl: '#details', resolvedUrl: 'https://publisher.example/article#details', text: 'Details', locator: 'main > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 1, rawUrl: '/housing', resolvedUrl: 'https://publisher.example/housing', text: 'Жилые комплексы', locator: 'html > body > header:nth-child(1) > nav:nth-child(1) > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 2, rawUrl: '/related', resolvedUrl: 'https://publisher.example/related', text: 'Похожие материалы', locator: 'html > body > footer:nth-child(1) > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 3, rawUrl: 'mailto:press@publisher.example', resolvedUrl: 'mailto:press@publisher.example', text: 'Контакты редакции', locator: 'html > body > footer:nth-child(1) > a:nth-child(2)', blockIndices: [], fetchAllowed: true },
    { index: 4, rawUrl: 'https://www.instagram.com/publisher', resolvedUrl: 'https://www.instagram.com/publisher', text: 'Instagram', locator: 'html > body > footer:nth-child(1) > a:nth-child(3)', blockIndices: [], fetchAllowed: true },
    { index: 5, rawUrl: 'https://publisher.example/report', resolvedUrl: 'https://publisher.example/report', text: 'Материал о проекте', locator: 'html > body > main:nth-child(1) > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 6, rawUrl: 'https://publisher.example/article', resolvedUrl: 'https://publisher.example/article', text: '', locator: 'html > head > link:nth-child(1)@href', blockIndices: [], fetchAllowed: true },
    { index: 7, rawUrl: 'https://www.instagram.com/publisher', resolvedUrl: 'https://www.instagram.com/publisher', text: 'Профиль источника', locator: 'html > body > main:nth-child(1) > a:nth-child(2)', blockIndices: [], fetchAllowed: true },
    { index: 8, rawUrl: 'https://www.instagram.com/publisher?utm_source=site', resolvedUrl: 'https://www.instagram.com/publisher?utm_source=site', text: 'Instagram', locator: 'html > body > main:nth-child(1) > a:nth-child(3)', blockIndices: [], fetchAllowed: true },
    { index: 9, rawUrl: 'https://static.cdninstagram.com/rsrc.php/app.js', resolvedUrl: 'https://static.cdninstagram.com/rsrc.php/app.js', text: 'module_url', locator: 'html > body > script:nth-child(1)/json/module_url', blockIndices: [], fetchAllowed: true },
    { index: 10, rawUrl: 'https://tinyurl.com/3hakpctd', resolvedUrl: 'https://tinyurl.com/3hakpctd', text: 'block_list_url_prefix[3]', locator: 'html > body > script:nth-child(1)/json/block_list_url_prefix/3', blockIndices: [], fetchAllowed: true },
    { index: 11, rawUrl: 'https://www.instagram.com/stories/highlights/123456789/', resolvedUrl: 'https://www.instagram.com/stories/highlights/123456789/', text: 'Ход работ', locator: 'html > body > main:nth-child(1) > a:nth-child(4)', blockIndices: [], fetchAllowed: true },
    { index: 12, rawUrl: 'https://www.threads.com/@publisher', resolvedUrl: 'https://www.threads.com/@publisher', text: 'publisher', locator: 'html > body > main:nth-child(1) > header:nth-child(1) > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 13, rawUrl: 'https://publisher.example/article?hl=en', resolvedUrl: 'https://publisher.example/article?hl=en', text: 'English', locator: 'html > head > link:nth-child(2)@href', blockIndices: [], fetchAllowed: true },
    { index: 14, rawUrl: 'https://www.instagram.com/accounts/login/?next=%2Fpublisher', resolvedUrl: 'https://www.instagram.com/accounts/login/?next=%2Fpublisher', text: 'Log In', locator: 'html > body > div:nth-child(1) > a:nth-child(1)', blockIndices: [], fetchAllowed: true },
    { index: 15, rawUrl: 'https://www.instagram.com/', resolvedUrl: 'https://www.instagram.com/', text: '', locator: 'html > body > div:nth-child(1) > a:nth-child(2)', blockIndices: [], fetchAllowed: true },
  ];
  const originalIndices = input.capture.links.map(link => link.index);
  const scopes = buildPageReviewBatches(input.capture, 24_000);
  assert.deepEqual(fullPageReviewScope(input.capture).linkIndices, [5, 7, 11, 12]);
  assert.deepEqual(scopes.flatMap(scope => scope.linkIndices), [5, 7, 11, 12]);
  const prompt = pageReviewPrompt(input, scopes[0]!, 0, scopes.length);
  const data = JSON.parse(prompt.slice(prompt.indexOf('{')));
  assert.deepEqual(data.capture.links.map((link: { index: number }) => link.index), [5, 7, 11, 12]);
  assert.deepEqual(input.capture.links.map(link => link.index), originalIndices);
  const result = semantic(input, scopes[0]!);
  result.coverage.unprocessedLinkIndices = [];
  result.links = scopes[0]!.linkIndices.map(linkIndex => ({ linkIndex, relation: 'navigation', entityIndices: [], evidence: [] }));
  assert.equal(mergePageReviewBatches(input, [{ scope: scopes[0]!, result }]).status, 'reviewed');
});

test('semantic validation does not impose old link, fact or result-byte cutoffs', () => {
  const input = fixture(['Доказательство.']);
  input.capture.links = Array.from({ length: 301 }, (_, index) => ({ index, rawUrl: `/link/${index}`, resolvedUrl: `https://publisher.example/link/${index}`, text: 'Доказательство', locator: `a:${index}`, blockIndices: [0], fetchAllowed: true }));
  const result = semantic(input);
  result.coverage.unprocessedLinkIndices = [];
  result.links = input.capture.links.map(link => ({ linkIndex: link.index, relation: 'context', entityIndices: [], evidence: [quote(input, 'Доказательство.')] }));
  result.statements = Array.from({ length: 20 }, (_, index) => ({ index, kind: 'fact', text: `Утверждение ${index}`, subjectEntityIndices: [], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence: [quote(input, 'Доказательство.')] }));
  const validated = validatePageReview(input, result);
  assert.equal(validated.links.length, 301);
  assert.equal(validated.statements.length, 20);
  assert.ok(Buffer.byteLength(JSON.stringify(validated)) > 32_000);
});

test('capture validation rejects uncovered source and foreign inventory references', () => {
  const input = fixture();
  assert.deepEqual(validateMaterialCapture(input.capture), input.capture);
  assert.throws(() => validateMaterialCapture({ ...input.capture, text: `${input.capture.text} hidden` }), /not covered/);
  assert.throws(() => validateMaterialCapture({ ...input.capture, attachments: [{ index: 0, linkIndices: [99], locator: 'x', declaredMediaType: null, label: null }] }), /unknown/);
});

test('batch evidence cannot cite invisible metadata or blocks and omissions stay partial', () => {
  const input = fixture(['Первый', 'Второй']);
  const scope: PageReviewScope = { blockIndices: [0], metadataIndices: [], linkIndices: [], imageIndices: [], attachmentIndices: [] };
  const invisibleMetadata = semantic(input);
  invisibleMetadata.coverage.blocks = invisibleMetadata.coverage.blocks.filter(block => block.index === 0);
  assert.throws(() => validatePageReview(input, invisibleMetadata, scope), /unknown evidence/);
  const result = semantic(input, scope);
  result.material.publisher = null;
  result.material.authors = [{ name: 'Второй', evidence: [quote(input, 'Второй', 1)] }];
  assert.throws(() => validatePageReview(input, result, scope), /unknown evidence/);
  input.capture.links = [{ index: 0, rawUrl: '/x', resolvedUrl: 'https://publisher.example/x', text: '', locator: 'a:0', blockIndices: [], fetchAllowed: true }];
  const partial = validatePageReview(input, semantic(input));
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.coverage.unprocessedLinkIndices, [0]);
});

test('attachments keep orphan and body-linked destinations together for batch visibility', () => {
  const input = fixture(['Начало '.repeat(200), 'Конец '.repeat(200)]);
  input.capture.links = [
    { index: 0, rawUrl: '/orphan', resolvedUrl: 'https://publisher.example/orphan', text: '', locator: 'a:0', blockIndices: [], fetchAllowed: true },
    { index: 1, rawUrl: '/body', resolvedUrl: 'https://publisher.example/body', text: '', locator: 'a:1', blockIndices: [1], fetchAllowed: true },
  ];
  input.capture.attachments = [{ index: 0, linkIndices: [0, 1], locator: 'file:0', declaredMediaType: null, label: null }];
  const scopes = buildPageReviewBatches(input.capture, 3000);
  const attachment = scopes.find(scope => scope.attachmentIndices.includes(0))!;
  assert.deepEqual(attachment.linkIndices, [0, 1]);
  assert.ok(attachment.blockIndices.includes(1));
});

test('cache never makes transient unavailable or model-unprocessed coverage permanent', () => {
  const input = fixture();
  input.capture.origin.contentType = 'application/pdf';
  assert.equal(canReusePageReview(unavailablePageReview(input, 'Temporary provider failure'), input.capture), false);
  const complete = validateStoredPageReview(input, { ...unavailablePageReview(input, 'initial'), ...semantic(input), modelObserved: PAGE_REVIEW_MODEL });
  assert.equal(canReusePageReview(complete, input.capture), true);
  for (const kind of ['unprocessedLinkIndices', 'unprocessedImageIndices', 'unprocessedAttachmentIndices'] as const) {
    const result = structuredClone(complete);
    result.status = 'partial';
    result.coverage[kind] = [0];
    assert.equal(canReusePageReview(result, input.capture), false);
  }
  const omitted = structuredClone(complete);
  omitted.coverage.blocks[0] = { index: 0, status: 'unprocessed', reason: 'Output budget' };
  assert.equal(canReusePageReview(omitted, input.capture), false);
  input.capture.completeness.text = 'partial';
  const immutablePartial = validateStoredPageReview(input, { ...complete, ...semantic(input) });
  assert.equal(immutablePartial.status, 'partial');
  assert.equal(canReusePageReview(immutablePartial, input.capture), true);
  immutablePartial.unknowns.push({ question: 'Что показано в нескачанном видео?', status: 'unprocessed', entityIndices: [], blockIndices: [] });
  assert.equal(canReusePageReview(immutablePartial, input.capture), true, 'An open question outside captured coverage cannot advance by rereading identical caption bytes');
});

test('complete HTML text review is reusable with unprocessed images; PDF image coverage stays strict', () => {
  const html = fixture();
  html.capture.images = [{ index: 0, locator: 'img:0', blockIndices: [], candidates: [], alt: null, caption: null, width: null, height: null }];
  const webReview = validateStoredPageReview(html, { ...unavailablePageReview(html, 'initial'), ...semantic(html), modelObserved: PAGE_REVIEW_MODEL });
  assert.equal(webReview.status, 'partial');
  assert.deepEqual(webReview.coverage.unprocessedImageIndices, [0]);
  assert.equal(canReusePageReview(webReview, html.capture), true);

  const pdf = fixture();
  pdf.capture.origin.contentType = 'application/pdf';
  pdf.capture.origin.textOrigin = 'document_text';
  pdf.capture.images = structuredClone(html.capture.images);
  const incompletePdf = validateStoredPageReview(pdf, { ...unavailablePageReview(pdf, 'initial'), ...semantic(pdf), modelObserved: PAGE_REVIEW_MODEL });
  assert.equal(canReusePageReview(incompletePdf, pdf.capture), false);
});
