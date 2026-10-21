import assert from 'node:assert/strict';
import test from 'node:test';
import type { MaterialCapture, PageReviewResult } from '../../connectors/src/page-review.js';
import { shouldRetainMaterialReview } from './material-review-retention.js';

function fixture(indices: number[], status: PageReviewResult['status'] = 'partial') {
  const processed = new Set(indices);
  const capture: MaterialCapture = {
    captureHash: '6181b7cd949a571a50f6734b1a8be6aecee1f617525e4bbf11d173fa1f45de42', parserVersion: 'fixture-parser',
    origin: { sourceUrl: 'https://example.test/document', requestedUrl: 'https://example.test/document', rawHash: 'a'.repeat(64), contentType: 'application/pdf', textOrigin: 'ocr' },
    text: '', blocks: [], metadata: [], links: [
      { index: 0, rawUrl: '/document', resolvedUrl: null, text: '', locator: 'link:0', blockIndices: [], fetchAllowed: false },
      { index: 1, rawUrl: '/related', resolvedUrl: null, text: '', locator: 'link:1', blockIndices: [], fetchAllowed: false },
    ],
    images: [], attachments: [], completeness: { text: 'partial', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [8, 9, 10, 11, 12], limitations: ['Partial OCR'] },
  };
  const review: PageReviewResult = {
    status, reason: status === 'reviewed' ? null : 'Partial OCR',
    material: { kind: 'document', subtype: null, title: null, language: null, summary: 'First wording', publisher: null, authors: [] },
    contentGroups: [], entities: [], mentions: [], dates: [], statements: [], links: [], images: [], attachments: [], unknowns: [],
    coverage: { blocks: Array.from({ length: 1081 }, (_, index) => ({ index, status: processed.has(index) ? 'processed' : 'unprocessed', reason: null })), unprocessedLinkIndices: [0], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: ['Partial OCR'] },
    contractVersion: 'page-review-2', captureHash: capture.captureHash, modelRequested: 'fixture-model', modelObserved: 'fixture-model',
    instructionFingerprint: 'fixture-instructions', parsedAt: '2026-10-17T00:00:00Z',
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0, accounting: 'provider' },
  };
  return { capture, review };
}
const first = (count: number) => Array.from({ length: count }, (_, index) => index);

test('254 → 126 processed blocks retains current review before facts and links can be mutated', () => {
  // Counts/capture from the reported v6→v7 failure; synthetic coverage, no live storage.
  assert.equal(shouldRetainMaterialReview(fixture(first(254)), fixture(first(126))), true);
  assert.equal(shouldRetainMaterialReview(fixture(first(254)), fixture([], 'unavailable')), true);
});

test('disjoint or larger incomparable partials do not win by count', () => {
  assert.equal(shouldRetainMaterialReview(fixture(first(126)), fixture(first(254).map(index => index + 126))), true);
});

test('dominating and equal rephrased coverage can advance without synthesizing complete', () => {
  const current = fixture(first(126));
  const dominating = fixture(first(254));
  assert.equal(shouldRetainMaterialReview(current, dominating), false);
  assert.equal(dominating.review.status, 'partial');
  const rephrased = fixture(first(126));
  rephrased.review.material.summary = 'Independent stochastic rephrasing';
  assert.equal(shouldRetainMaterialReview(current, rephrased), false);
  const complete = fixture(first(1081), 'reviewed');
  assert.equal(shouldRetainMaterialReview(current, complete), false);
  assert.equal(complete.review.status, 'reviewed');
});

test('a previously classified link cannot become unprocessed', () => {
  const current = fixture(first(126));
  current.review.links = [{ linkIndex: 0, relation: 'navigation', entityIndices: [], evidence: [] }];
  current.review.coverage.unprocessedLinkIndices = [];
  assert.equal(shouldRetainMaterialReview(current, fixture(first(254))), true);
});

test('a historical review omitting a filtered link does not block a newer partial classification', () => {
  const current = fixture(first(126));
  const attempted = fixture(first(126));
  const classified = { linkIndex: 0, relation: 'navigation' as const, entityIndices: [], evidence: [] };
  current.review.links = [classified];
  current.review.coverage.unprocessedLinkIndices = [];
  attempted.review.links = [classified];
  attempted.review.coverage.unprocessedLinkIndices = [1];
  assert.equal(shouldRetainMaterialReview(current, attempted), false);
});

test('new capture, raw bytes, parser, model, contract, or instructions follow normal replacement', () => {
  const current = fixture(first(254));
  for (const change of [
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.capture.captureHash = 'b'.repeat(64); },
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.capture.origin.rawHash = 'b'.repeat(64); },
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.capture.parserVersion = 'new-parser'; },
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.review.modelRequested = 'new-model'; },
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.review.modelObserved = 'new-model'; },
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.review.contractVersion = 'new-contract'; },
    (value: { capture: MaterialCapture; review: PageReviewResult }) => { value.review.instructionFingerprint = 'new-instructions'; },
  ]) {
    const attempted = fixture(first(126));
    change(attempted);
    assert.equal(shouldRetainMaterialReview(current, attempted), false);
  }
});

test('an unavailable current review does not pin the material', () => {
  assert.equal(shouldRetainMaterialReview(fixture([], 'unavailable'), fixture(first(126))), false);
});

test('timeout before an observed model preserves the original zero-reading protection', () => {
  const current = fixture(first(254));
  const attempted = fixture([], 'unavailable');
  attempted.review.modelObserved = null;
  assert.equal(shouldRetainMaterialReview(current, attempted), true);
  // Even a changed policy cannot replace useful data with no reading.
  attempted.review.contractVersion = 'new-contract';
  attempted.review.instructionFingerprint = 'new-instructions';
  assert.equal(shouldRetainMaterialReview(current, attempted), true);
  attempted.capture.captureHash = 'b'.repeat(64);
  assert.equal(shouldRetainMaterialReview(current, attempted), false);
  attempted.capture.captureHash = current.capture.captureHash;
  attempted.capture.origin.rawHash = 'b'.repeat(64);
  assert.equal(shouldRetainMaterialReview(current, attempted), false);
});
