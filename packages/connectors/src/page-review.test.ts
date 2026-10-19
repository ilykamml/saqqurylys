import test from 'node:test';
import assert from 'node:assert/strict';
import { INSTAGRAM_POST_TYPE } from '../../analysis-contracts/src/structured-facts.js';
import { reviewedMaterialKind, validateSocialPromotionProof, type CaptureEvidence, type MaterialCapture,
  type PageReviewResult, type SocialPromotionContext, type SocialPromotionProof } from './page-review.js';

// Authored proof-contract fixtures, not a live Instagram or ownership acceptance receipt.
function fixture() {
  const caption = 'Ход строительства ЖК Север: завершены работы над фасадом.';
  const contact = 'Контакты отдела продаж';
  const sourceUrl = 'https://www.instagram.com/reel/AbCdE123456/';
  const capture: MaterialCapture = {
    captureHash: 'a'.repeat(64), parserVersion: 'fixture',
    origin: { sourceUrl, requestedUrl: sourceUrl, rawHash: 'b'.repeat(64), contentType: INSTAGRAM_POST_TYPE, textOrigin: 'api' },
    text: `${caption}\n${contact}`,
    blocks: [
      { index: 0, start: 0, end: caption.length, locator: 'tool:gallery-dl:description', page: null, group: 'post', kind: 'paragraph' },
      { index: 1, start: caption.length + 1, end: caption.length + 1 + contact.length, locator: 'fixture:footer', page: null, group: 'footer', kind: 'paragraph' },
    ],
    metadata: [{ index: 0, key: 'post:uploader', rawValue: 'developer.fixture', locator: 'tool:gallery-dl:uploader' }],
    links: [], images: [], attachments: [],
    completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
  };
  const review: PageReviewResult = {
    status: 'reviewed', reason: null,
    material: { kind: 'social_media_post', subtype: 'construction_progress', title: null, language: 'ru', summary: caption, publisher: null, authors: [] },
    contentGroups: [{ label: 'Ход строительства', role: 'project_presentation', blockIndices: [0] }],
    entities: [], mentions: [], dates: [], statements: [], links: [], images: [], attachments: [], unknowns: [],
    coverage: { blocks: [{ index: 0, status: 'processed', reason: null }, { index: 1, status: 'excluded', reason: 'contact footer' }],
      unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] },
    contractVersion: 'fixture', captureHash: capture.captureHash, modelRequested: 'fixture', modelObserved: 'fixture',
    parsedAt: '2026-10-16T00:00:00.000Z', instructionFingerprint: 'fixture',
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0, accounting: 'provider' },
  };
  const project = 'ЖК Север';
  const evidence: CaptureEvidence = { kind: 'block', index: 0, start: 0, end: caption.length, quote: caption };
  const proof: SocialPromotionProof = {
    version: 1, captureHash: capture.captureHash, rawHash: capture.origin.rawHash,
    scope: { projectId: 'project-fixture', partIds: ['part-fixture'] },
    profileUrl: 'https://www.instagram.com/developer.fixture/',
    account: { subject: { type: 'project', id: 'project-fixture' }, sourceVersionId: 'website-version-fixture', rawHash: 'c'.repeat(64),
      provenance: { sourceUrl: 'https://developer.example/', locator: 'a[href]', quote: 'https://www.instagram.com/developer.fixture/' } },
    publisher: { sourceUrl, locator: 'tool:gallery-dl:uploader', quote: 'developer.fixture' },
    promotion: { kind: 'promotion', evidence: [evidence] },
    projectEvidence: [{ kind: 'block', index: 0, start: caption.indexOf(project), end: caption.indexOf(project) + project.length, quote: project }],
  };
  const context: SocialPromotionContext = { capture, scope: proof.scope, proof };
  return { capture, review, proof, context };
}

test('source-backed project presentation needs no paid flag, offer or CTA', () => {
  const { review, proof, context } = fixture();
  assert.equal(review.statements.length, 0);
  assert.equal(reviewedMaterialKind(review, 'official_notice'), 'news');
  assert.deepEqual(validateSocialPromotionProof(review, context), proof);
  assert.equal(reviewedMaterialKind(review, 'official_notice', context), 'advertisement');
  assert.equal(reviewedMaterialKind(review, 'official_notice', { ...context, proof: undefined }), 'news');
  assert.equal(validateSocialPromotionProof({ ...review, modelObserved: null }, context), undefined);
});

test('proof is bound to the exact capture, project and phase, not every post by the author', () => {
  const { review, proof, context } = fixture();
  for (const invalid of [
    { ...proof, rawHash: 'd'.repeat(64) },
    { ...proof, captureHash: 'd'.repeat(64) },
    { ...proof, scope: { ...proof.scope, projectId: 'other-project' } },
    { ...proof, scope: { ...proof.scope, partIds: ['other-part'] } },
    { ...proof, account: { ...proof.account, subject: { type: 'project', id: 'other-project' } } },
  ]) assert.equal(reviewedMaterialKind(review, 'official_notice', { ...context, proof: invalid }), 'news');
});

test('publisher must be native username, not display name, numeric ID or namesake', () => {
  const { review, proof, context, capture } = fixture();
  assert.equal(validateSocialPromotionProof(review, { ...context, proof: { ...proof, profileUrl: 'https://www.instagram.com/namesake/' } }), undefined);
  assert.equal(validateSocialPromotionProof(review, { ...context, capture: { ...capture, origin: { ...capture.origin, contentType: 'text/html' } } }), undefined);
  capture.metadata[0] = { index: 0, key: 'post:channel', rawValue: 'developer.fixture', locator: 'tool:gallery-dl:channel' };
  proof.publisher.locator = 'tool:gallery-dl:channel';
  assert.equal(validateSocialPromotionProof(review, context), undefined);
  capture.metadata[0] = { index: 0, key: 'post:uploaderId', rawValue: '1234567', locator: 'tool:yt-dlp:uploader_id' };
  proof.publisher = { ...proof.publisher, locator: 'tool:yt-dlp:uploader_id', quote: '1234567' };
  proof.profileUrl = 'https://www.instagram.com/1234567/';
  assert.equal(validateSocialPromotionProof(review, context), undefined);
});

test('evidence offsets must be exact and processed; contact footer cannot supply project scope', () => {
  const { review, proof, context } = fixture();
  proof.promotion.evidence[0].end += 1;
  assert.equal(validateSocialPromotionProof(review, context), undefined);
  proof.promotion.evidence[0].end -= 1;
  review.coverage.blocks[0].status = 'unprocessed';
  assert.equal(validateSocialPromotionProof(review, context), undefined);
  review.coverage.blocks[0].status = 'processed';
  proof.projectEvidence = [{ kind: 'block', index: 1, start: 0, end: 8, quote: 'Контакты' }];
  assert.equal(validateSocialPromotionProof(review, context), undefined);
  review.coverage.blocks[1].status = 'processed';
  assert.equal(validateSocialPromotionProof(review, context), undefined);
});

test('linked candidate without website-version attribution is not an ownership proof', () => {
  const { review, proof, context } = fixture();
  assert.equal(validateSocialPromotionProof(review, { ...context, proof: { ...proof, account: undefined } }), undefined);
  proof.account.provenance.sourceUrl = 'https://www.instagram.com/developer.fixture/';
  assert.equal(validateSocialPromotionProof(review, context), undefined);
});
