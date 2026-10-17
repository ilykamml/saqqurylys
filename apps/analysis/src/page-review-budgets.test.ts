import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { buildPageReviewBatches, mergePageReviewBatches, pageReviewPrompt, pageReviewModelSchema, PAGE_REVIEW_INSTRUCTIONS, PAGE_REVIEW_MODEL, validatePageReview, type PageReviewInput, type PageReviewScope, type PageReviewSemanticResult } from './page-review-contracts.js';
import { assertProviderReservationFits, prepareProviderRequest } from './request-tokens.js';
import { assertProviderRequestReady } from './provider-errors.js';

function fixture(paragraphs: string[]): PageReviewInput {
  let start = 0;
  const blocks = paragraphs.map((text, index) => {
    const block = { index, start, end: start + text.length, locator: `p:${index}`, page: null, group: null, kind: 'paragraph' as const };
    start += text.length + 1;
    return block;
  });
  return { capture: {
    captureHash: 'a'.repeat(64), parserVersion: 'budget-fixture',
    origin: { sourceUrl: 'https://publisher.example/article', requestedUrl: 'https://publisher.example/article', rawHash: 'b'.repeat(64), contentType: 'text/plain', textOrigin: 'publisher_body' },
    text: paragraphs.join('\n'), blocks, metadata: [], links: [], images: [], attachments: [],
    completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
  } };
}
function reviewed(scope: PageReviewScope): PageReviewSemanticResult {
  return { status: 'reviewed', reason: null, material: { kind: 'article', subtype: null, title: null, language: null, summary: '', publisher: null, authors: [] }, contentGroups: [], entities: [], mentions: [], dates: [], statements: [], links: [], images: [], attachments: [], coverage: { blocks: scope.blockIndices.map(index => ({ index, status: 'processed', reason: null })), unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] }, unknowns: [] };
}

test('metadata larger than a target is packed exactly once rather than repeated in every batch', () => {
  const input = fixture(Array.from({ length: 27 }, (_, index) => `${index}: ${'текст '.repeat(160)}`));
  input.capture.metadata = Array.from({ length: 80 }, (_, index) => ({ index, key: `metadata-${index}`, rawValue: `значение-${index}: ${'данные '.repeat(75)}`, locator: `meta:${index}` }));
  const scopes = buildPageReviewBatches(input.capture, 24_000);
  assert.ok(scopes.length > 1);
  assert.ok(scopes.length <= 6, `Unexpected metadata repetition: ${scopes.length} batches`);
  assert.deepEqual(scopes.flatMap(scope => scope.metadataIndices), input.capture.metadata.map(item => item.index));
  assert.deepEqual(scopes.flatMap(scope => scope.blockIndices), input.capture.blocks.map(block => block.index));
  const batches = scopes.map((scope, index) => {
    const prompt = pageReviewPrompt(input, scope, index, scopes.length);
    assert.ok(prompt.length <= 24_000);
    const data = JSON.parse(prompt.slice(prompt.indexOf('{')));
    assert.deepEqual(data.capture.metadata.map((item: { index: number }) => item.index), scope.metadataIndices);
    return { scope, result: validatePageReview(input, reviewed(scope), scope) };
  });
  assert.equal(mergePageReviewBatches(input, batches).status, 'reviewed');
  const omittedMetadata = mergePageReviewBatches(input, batches.filter(batch => batch !== batches[0]));
  assert.equal(omittedMetadata.status, 'partial');
  assert.ok(omittedMetadata.coverage.limitations.includes('Some captured metadata remains unprocessed.'));
});

test('indivisible source above character target is preserved and admitted by real token/cost budget', () => {
  const input = fixture(['Материал '.repeat(6_000)]);
  const scopes = buildPageReviewBatches(input.capture, 24_000);
  assert.equal(scopes.length, 1);
  const prompt = pageReviewPrompt(input, scopes[0]!, 0, 1);
  assert.ok(prompt.length > 24_000);
  assert.ok(prompt.includes(input.capture.text));
  const body = { model: PAGE_REVIEW_MODEL, max_tokens: 40_000, messages: [{ role: 'system', content: PAGE_REVIEW_INSTRUCTIONS }, { role: 'user', content: prompt }], response_format: { type: 'json_schema', json_schema: { name: 'material', strict: true, schema: z.toJSONSchema(pageReviewModelSchema) } } };
  const reservation = prepareProviderRequest(body);
  const reservedCost = (reservation.inputTokenReservation + body.max_tokens * 2) / 1_000_000;
  const used = { inputTokens: 7_000, costUsd: 0.25 };
  const limits = { maxInputTokens: 500_000, maxCostUsd: 2 };
  assert.doesNotThrow(() => assertProviderReservationFits(used, limits, reservation.inputTokenReservation, reservedCost, reservation.encoding));
  assert.throws(() => assertProviderReservationFits(used, { ...limits, maxInputTokens: used.inputTokens + reservation.inputTokenReservation - 1 }, reservation.inputTokenReservation, reservedCost, reservation.encoding), /ANALYSIS_LIMIT: reserved input/);
  assert.throws(() => assertProviderReservationFits(used, { ...limits, maxCostUsd: used.costUsd + reservedCost - 0.000001 }, reservation.inputTokenReservation, reservedCost, reservation.encoding), /ANALYSIS_LIMIT: reserved cost/);
  assert.throws(() => assertProviderRequestReady({ reservedInput: 0, reservedOutput: 0, reservedCost: 0 }, Date.now() - 1), /duration exhausted/);
});

test('an indivisible metadata value above character target is retained in its own exact scope', () => {
  const input = fixture(['Текст']);
  input.capture.metadata = [{ index: 7, key: 'structured', rawValue: 'значение '.repeat(7_000), locator: 'meta:structured' }];
  const scopes = buildPageReviewBatches(input.capture, 24_000);
  assert.deepEqual(scopes.flatMap(scope => scope.metadataIndices), [7]);
  const metadataScope = scopes.find(scope => scope.metadataIndices.includes(7))!;
  const prompt = pageReviewPrompt(input, metadataScope, 0, scopes.length);
  const data = JSON.parse(prompt.slice(prompt.indexOf('{')));
  assert.equal(data.capture.metadata[0].rawValue, input.capture.metadata[0]!.rawValue);
  assert.ok(prompt.length > 24_000);
});
