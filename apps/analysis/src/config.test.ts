import assert from 'node:assert/strict';
import test from 'node:test';
import { getAnalysisConfiguration } from './config.js';

test('analysis limits and worker concurrency honor their supported bounds', async () => {
  const names = ['ANALYSIS_MAX_INPUT_TOKENS', 'ANALYSIS_MAX_OUTPUT_TOKENS', 'ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS', 'ANALYSIS_MAX_MATERIAL_CHARACTERS', 'ANALYSIS_WORKER_CONCURRENCY', 'ANALYSIS_API_KEY', 'ANALYSIS_BASE_URL', 'ANALYSIS_EVE_URL'] as const;
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.ANALYSIS_API_KEY = 'configuration-test-only';
    process.env.ANALYSIS_BASE_URL = 'http://127.0.0.1:8317/v1';
    process.env.ANALYSIS_EVE_URL = 'http://127.0.0.1:3002';
    process.env.ANALYSIS_MAX_INPUT_TOKENS = '123456';
    process.env.ANALYSIS_MAX_OUTPUT_TOKENS = '23456';
    const defaults = await getAnalysisConfiguration();
    assert.equal(defaults.maxPageReviewCharacters, 100_000);
    assert.equal(defaults.limits.maxMaterialCharacters, 24_000);
    assert.equal(defaults.workerConcurrency, 30);
    process.env.ANALYSIS_WORKER_CONCURRENCY = '31';
    assert.equal((await getAnalysisConfiguration()).workerConcurrency, 31);
    for (const invalid of ['0', '-1', '1.5', '9007199254740992']) {
      process.env.ANALYSIS_WORKER_CONCURRENCY = invalid;
      await assert.rejects(getAnalysisConfiguration(), /ANALYSIS_WORKER_CONCURRENCY/);
    }
    delete process.env.ANALYSIS_WORKER_CONCURRENCY;
    assert.equal(defaults.limits.maxMaterialCharacters, 24_000);
    process.env.ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS = '100001';
    await assert.rejects(getAnalysisConfiguration(), /ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS/);
    delete process.env.ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS;
    const explicit = await getAnalysisConfiguration();
    assert.equal(explicit.limits.maxInputTokens, 123_456);
    assert.equal(explicit.limits.maxOutputTokens, 23_456);
    process.env.ANALYSIS_MAX_INPUT_TOKENS = '1000001';
    await assert.rejects(getAnalysisConfiguration(), /ANALYSIS_MAX_INPUT_TOKENS/);
    process.env.ANALYSIS_MAX_INPUT_TOKENS = '300000';
    process.env.ANALYSIS_MAX_OUTPUT_TOKENS = '100001';
    await assert.rejects(getAnalysisConfiguration(), /ANALYSIS_MAX_OUTPUT_TOKENS/);
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
