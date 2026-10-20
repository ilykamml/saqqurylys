import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergePageReviewBatches, pageReviewFailureReason, validatePageReview, type PageReviewInput, type PageReviewScope, type PageReviewSemanticResult } from './page-review-contracts.js';
import { persistPageReviewValidationFailure } from './page-review-eve.js';
import { PAGE_REVIEW_INSTRUCTION_FINGERPRINT, PAGE_REVIEW_MODEL } from './page-review-contracts.js';

const input: PageReviewInput = { capture: {
  captureHash: 'a'.repeat(64), parserVersion: 'fixture',
  origin: { sourceUrl: 'https://publisher.example/article', requestedUrl: 'https://publisher.example/article', rawHash: 'b'.repeat(64), contentType: 'text/plain', textOrigin: 'publisher_body' },
  text: 'Первый.\nВторой.',
  blocks: [
    { index: 0, start: 0, end: 7, locator: 'p:0', page: null, group: null, kind: 'paragraph' },
    { index: 1, start: 8, end: 15, locator: 'p:1', page: null, group: null, kind: 'paragraph' },
  ],
  metadata: [], links: [], images: [], attachments: [],
  completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
} };
const scope: PageReviewScope = { blockIndices: [0], metadataIndices: [], linkIndices: [], imageIndices: [], attachmentIndices: [] };
const semantic: PageReviewSemanticResult = {
  status: 'reviewed', reason: null,
  material: { kind: 'article', subtype: null, title: null, language: null, summary: '', publisher: null, authors: [] },
  contentGroups: [], entities: [], mentions: [], dates: [],
  statements: [{ index: 0, kind: 'fact', text: 'Первый.', subjectEntityIndices: [], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [], evidence: [{ kind: 'block', index: 0, start: 0, end: 7, quote: 'Первый.' }] }],
  links: [], images: [], attachments: [],
  coverage: { blocks: [{ index: 0, status: 'processed', reason: null }], unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] }, unknowns: [],
};

test('exact-evidence failure exposes safe phase and batch while preserving valid batches', () => {
  const valid = validatePageReview(input, semantic, scope);
  const invalid = structuredClone(semantic);
  invalid.statements[0]!.evidence[0]!.quote = 'SECRET_SOURCE_RESPONSE';
  let reason = '';
  try { validatePageReview(input, invalid, scope); }
  catch (error) { reason = pageReviewFailureReason(error, 'batch_validation', 1); }
  assert.match(reason, /phase=batch_validation; batch=1; kind=exact_evidence_mismatch/);
  assert.doesNotMatch(reason, /SECRET_SOURCE_RESPONSE/);
  const partial = mergePageReviewBatches(input, [{ scope, result: valid }], reason);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.statements, valid.statements);
  assert.equal(partial.coverage.blocks[1]!.status, 'unprocessed');
  assert.equal(partial.reason, reason);
});

test('schema failure identifies validation path without echoing invalid values', () => {
  const statement = semantic.statements[0]!;
  const invalid = { ...semantic, statements: [{ ...statement, evidence: [{ ...statement.evidence[0], start: 'SECRET_COOKIE_VALUE' }] }] };
  assert.throws(() => validatePageReview(input, invalid, scope), error => {
    const reason = pageReviewFailureReason(error, 'batch_validation', 0);
    assert.match(reason, /kind=schema_invalid_type/);
    assert.match(reason, /path=statements\.0\.evidence\.0\.start/);
    assert.doesNotMatch(reason, /SECRET_COOKIE_VALUE/);
    return true;
  });
});

test('validator invariant diagnostics expose a safe check without echoing response data', () => {
  const invalid = structuredClone(semantic);
  invalid.coverage.blocks[0]!.reason = 'SECRET_RESPONSE_VALUE';
  assert.throws(() => validatePageReview(input, invalid, scope), error => {
    const reason = pageReviewFailureReason(error, 'batch_validation', 0);
    assert.match(reason, /kind=contract_validation_failed; check=coverage_reason_must_describe_every_excluded_or_unprocessed_block/);
    assert.doesNotMatch(reason, /SECRET_RESPONSE_VALUE/);
    return true;
  });
});
test('private validator artifacts are opt-in and preserve rejected response without weakening validation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'saq-page-review-diagnostics-'));
  const directory = join(root, 'page-reviews');
  const scopeHash = 'c'.repeat(64);
  const invalid = structuredClone(semantic);
  invalid.coverage.blocks[0]!.reason = 'PRIVATE_SOURCE_VALUE';
  let validationError: unknown;
  try { validatePageReview(input, invalid, scope); } catch (error) { validationError = error; }
  assert.ok(validationError);
  const usage = { inputTokens: 12, outputTokens: 3, costUsd: 0, durationMs: 50, toolCalls: 0, accounting: 'provider' as const };
  const priorSetting = process.env.ANALYSIS_PAGE_REVIEW_FAILURE_DIAGNOSTICS;
  try {
    delete process.env.ANALYSIS_PAGE_REVIEW_FAILURE_DIAGNOSTICS;
    await persistPageReviewValidationFailure(directory, scopeHash, input, scope, invalid, validationError, usage, 0);
    await assert.rejects(readdir(join(directory, 'validation-failures')), { code: 'ENOENT' });

    process.env.ANALYSIS_PAGE_REVIEW_FAILURE_DIAGNOSTICS = '1';
    await assert.rejects(
      persistPageReviewValidationFailure(directory, '../' + scopeHash, input, scope, invalid, validationError, usage, 0),
      /scope hash is invalid/,
    );
    await assert.rejects(readdir(join(directory, 'validation-failures')), { code: 'ENOENT' });
    await persistPageReviewValidationFailure(directory, scopeHash, input, scope, invalid, validationError, usage, 0);
    const failureDirectory = join(directory, 'validation-failures');
    assert.equal((await stat(failureDirectory)).mode & 0o777, 0o700);
    const [filename] = await readdir(failureDirectory);
    assert.ok(filename);
    const artifactPath = join(failureDirectory, filename);
    assert.equal((await stat(artifactPath)).mode & 0o777, 0o600);
    const artifact = JSON.parse(await readFile(artifactPath, 'utf8')) as Record<string, unknown>;
    assert.equal(artifact.captureHash, input.capture.captureHash);
    assert.equal(artifact.scopeHash, scopeHash);
    assert.equal(artifact.model, PAGE_REVIEW_MODEL);
    assert.equal(artifact.instructionFingerprint, PAGE_REVIEW_INSTRUCTION_FINGERPRINT);
    assert.deepEqual(artifact.scope, scope);
    assert.deepEqual(artifact.usage, usage);
    assert.deepEqual(artifact.structuredResponse, invalid);
    assert.equal(artifact.responseSha256, createHash('sha256').update(JSON.stringify(invalid)).digest('hex'));
    assert.match(String(artifact.failure), /check=coverage_reason_must_describe_every_excluded_or_unprocessed_block/);
    assert.doesNotMatch(String(artifact.failure), /PRIVATE_SOURCE_VALUE/);
  } finally {
    if (priorSetting === undefined) delete process.env.ANALYSIS_PAGE_REVIEW_FAILURE_DIAGNOSTICS;
    else process.env.ANALYSIS_PAGE_REVIEW_FAILURE_DIAGNOSTICS = priorSetting;
    await rm(root, { recursive: true, force: true });
  }
});


test('model, local budget, provider refusal and runtime failures remain distinguishable without raw messages', () => {
  assert.match(pageReviewFailureReason(new Error('PAGE_REVIEW_MODEL_MISMATCH'), 'model_stream', 0), /kind=model_mismatch/);
  assert.match(pageReviewFailureReason(new Error('ANALYSIS_LIMIT: SECRET_HEADER'), 'model_stream', 0), /kind=local_budget_limit/);
  for (const message of [
    'ANALYSIS_TIME_LIMIT: immutable snapshot deadline expired',
    'ANALYSIS_LIMIT: duration exhausted before model invocation',
    'ANALYSIS_LIMIT: duration exhausted during model invocation',
  ]) assert.match(pageReviewFailureReason(new Error(message), 'model_stream', 0), /kind=local_time_limit/);
  assert.match(pageReviewFailureReason(new Error('ANALYSIS_LIMIT: reserved input 500001 exceeds 500000 SECRET'), 'model_stream', 0), /kind=local_input_token_limit/);
  assert.match(pageReviewFailureReason(new Error('ANALYSIS_LIMIT: reserved cost 3 exceeds 2 SECRET'), 'document_summary', null), /kind=local_cost_limit/);
  assert.match(pageReviewFailureReason(new Error('ANALYSIS_LIMIT: previous model invocation has unconfirmed provider usage; its reservation remains held'), 'model_stream', 0), /kind=provider_usage_unconfirmed/);
  assert.match(pageReviewFailureReason(new Error('ANALYSIS_PROVIDER_QUOTA: SECRET'), 'model_stream', 0), /kind=provider_quota_exhausted/);
  assert.match(pageReviewFailureReason(new Error('ANALYSIS_PROVIDER_UNAVAILABLE: SECRET'), 'model_stream', 0), /kind=provider_unavailable/);
  assert.doesNotMatch(pageReviewFailureReason(new Error('ANALYSIS_LIMIT: reserved input SECRET'), 'model_stream', 0), /SECRET/);
  assert.match(pageReviewFailureReason(new TypeError('SECRET_HEADER'), 'session_create', 0), /kind=TypeError/);
  assert.match(pageReviewFailureReason(new DOMException('SECRET_HEADER', 'TimeoutError'), 'model_stream', 0), /kind=TimeoutError/);
  const malicious = new Error('SECRET_HEADER');
  malicious.name = 'SECRET_COOKIE';
  const reason = pageReviewFailureReason(malicious, 'SECRET/PHASE', null);
  assert.match(reason, /phase=unknown; kind=provider_or_runtime_error/);
  assert.doesNotMatch(reason, /SECRET/);
});
