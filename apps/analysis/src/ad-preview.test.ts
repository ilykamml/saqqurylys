import assert from 'node:assert/strict';
import test from 'node:test';
import { AD_PREVIEW_POLICY_VERSION,adPreviewResultSchema,isSafeAdPreview } from './ad-preview-contracts.js';
import { IMAGE_REVIEW_MODEL } from './image-review-contracts.js';

test('ad preview rejects unsafe, uncertain and malformed decisions without inventing photo scores',() => {
  const input = { model: IMAGE_REVIEW_MODEL,policyVersion: AD_PREVIEW_POLICY_VERSION,observedSha256: 'a'.repeat(64),reviewedAt: '2026-01-01T00:00:00.000Z',
    verdict: { safeForPublicAdPreview: true,confidence: 0.95,reason: 'Synthetic privacy decision' },usage: { inputTokens: null,outputTokens: null,costUsd: null } };
  assert.equal(isSafeAdPreview(adPreviewResultSchema.parse(input)),true);
  assert.equal(isSafeAdPreview(adPreviewResultSchema.parse({ ...input,verdict: { ...input.verdict,safeForPublicAdPreview: false } })),false);
  assert.equal(isSafeAdPreview(adPreviewResultSchema.parse({ ...input,verdict: { ...input.verdict,confidence: 0.79 } })),false);
  for (const verdict of [undefined,null,{}, { ...input.verdict,safeForPublicAdPreview: 'true' },{ ...input.verdict,beautyScore: 0 }]) {
    assert.equal(adPreviewResultSchema.safeParse({ ...input,verdict }).success,false);
  }
});
