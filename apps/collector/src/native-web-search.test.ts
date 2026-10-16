import assert from 'node:assert/strict';
import test from 'node:test';
import { searchNativeWebUrls } from './native-web-search.js';

const publisherUrl = 'https://publisher.example.org/arbitrary-project';
const query = '"Arbitrary Project" Astana';
const completedCall = { type: 'web_search_call', status: 'completed', action: { type: 'search', query } };
const citedMessage = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Generated prose is never source evidence https://guessed.example.org/',
  annotations: [{ type: 'url_citation', url: publisherUrl, title: 'Generated title is not publisher text' }] }] };

test('native search uses existing gateway configuration and accepts only actual completed search URL evidence', async t => {
  const settings = { ANALYSIS_API_KEY: 'private-test-key', ANALYSIS_API_KEY_FILE: '/tmp/saq-native-search-test-missing-key',
    ANALYSIS_BASE_URL: 'http://127.0.0.1:8317/v1', ANALYSIS_MODEL: 'gpt-6-luna', ANALYSIS_EVE_URL: 'http://127.0.0.1:3002',
    ANALYSIS_MAX_DURATION_MS: '20000', ANALYSIS_MAX_OUTPUT_TOKENS: '12000' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  try {
    await t.test('one bounded native request, cited URLs only, no report or private metadata', async st => {
      let calls = 0;
      const controller = new AbortController();
      st.mock.method(globalThis, 'fetch', async (_url: unknown, options?: RequestInit) => {
        calls += 1;
        assert.equal(options?.redirect, 'error');
        const body = JSON.parse(String(options?.body));
        assert.ok(body.max_output_tokens > 0 && body.max_output_tokens <= 1000, 'Native search output stays bounded');
        assert.equal(body.tool_choice, 'required');
        assert.equal(body.max_tool_calls, undefined);
        assert.deepEqual(body.tools.map((entry: { type: string }) => entry.type), ['web_search'], 'No non-search tools are enabled');
        return Response.json({ status: 'completed', output: [completedCall, citedMessage] });
      });
      const result = await searchNativeWebUrls({ query, signal: controller.signal });
      assert.equal(calls, 1);
      assert.equal(result.access.status, 'available');
      assert.equal(result.completedSearch, true);
      assert.deepEqual(result.candidates.map(candidate => candidate.url), [publisherUrl]);
      assert.doesNotMatch(JSON.stringify(result), /private-test-key|127\.0\.0\.1|guessed|Generated|gpt-6-luna/u);
    });
    await t.test('fabricated text, incomplete or wrong tool calls, and repeated queries cannot confer search evidence', async st => {
      for (const output of [
        [citedMessage],
        [{ ...completedCall, status: 'in_progress' }, citedMessage],
        [{ ...completedCall, action: { type: 'open_page', url: publisherUrl } }, citedMessage],
        [completedCall, completedCall, citedMessage],
        [{ ...completedCall, action: { type: 'search', queries: [query, 'unrequested query'] } }, citedMessage],
      ]) {
        const mocked = st.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output }));
        const result = await searchNativeWebUrls({ query });
        assert.equal(result.access.status, 'error');
        assert.equal(result.completedSearch, false);
        assert.deepEqual(result.candidates, []);
        mocked.mock.restore();
      }
      st.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output: [completedCall, { ...citedMessage, content: [{ type: 'output_text', text: publisherUrl }] }] }));
      const result = await searchNativeWebUrls({ query });
      assert.equal(result.access.status, 'no_coverage');
      assert.deepEqual(result.candidates, []);
    });
    await t.test('native tool sources accept public URLs and reject invalid or private URLs', async st => {
      const unsafe = ['http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'https://internal.lan/', 'https://user:secret@example.org/', 'https://example.org:8317/', 'javascript:alert(1)', '/relative'];
      st.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output: [{ ...completedCall, action: {
        type: 'search', query, sources: [...unsafe, publisherUrl].map(url => ({ type: 'url', url })),
      } }, { ...citedMessage, content: [{ type: 'output_text', annotations: unsafe.map(url => ({ type: 'url_citation', url })) }] }] }));
      const result = await searchNativeWebUrls({ query });
      assert.equal(result.access.status, 'available');
      assert.deepEqual(result.candidates, [{ url: publisherUrl, evidence: 'tool_source', locator: 'native:web_search_call:0:action:sources:8' }]);
    });
    await t.test('missing key and pre-abort never contact the gateway', async st => {
      st.mock.method(globalThis, 'fetch', async () => { assert.fail('No network request expected'); });
      process.env.ANALYSIS_API_KEY = '';
      assert.equal((await searchNativeWebUrls({ query })).access.status, 'needs_configuration');
      process.env.ANALYSIS_API_KEY = settings.ANALYSIS_API_KEY;
      assert.equal((await searchNativeWebUrls({ query, signal: AbortSignal.abort() })).access.status, 'unavailable');
    });
    await t.test('HTTP errors, cancellation and thrown errors keep honest statuses without leaking details or retrying', async st => {
      for (const [httpStatus, status] of [[401, 'needs_authentication'], [403, 'needs_authentication'], [429, 'rate_limited'], [503, 'unavailable']] as const) {
        let calls = 0;
        const mocked = st.mock.method(globalThis, 'fetch', async () => { calls += 1; return new Response('private-endpoint private-test-key', { status: httpStatus }); });
        const result = await searchNativeWebUrls({ query });
        assert.equal(result.access.status, status);
        assert.equal(result.access.httpStatus, httpStatus);
        assert.equal(calls, 1);
        assert.doesNotMatch(JSON.stringify(result), /private-endpoint|private-test-key/u);
        mocked.mock.restore();
      }
      const controller = new AbortController();
      let gatewaySignal: AbortSignal | undefined;
      const mocked = st.mock.method(globalThis, 'fetch', async (_url: unknown, options?: RequestInit) => {
        gatewaySignal = options?.signal ?? undefined;
        controller.abort();
        throw new Error('private-endpoint private-test-key');
      });
      assert.equal((await searchNativeWebUrls({ query, signal: controller.signal })).access.status, 'unavailable');
      assert.equal(gatewaySignal?.aborted, true);
      mocked.mock.restore();
      st.mock.method(globalThis, 'fetch', async () => { throw new Error('private-endpoint private-test-key'); });
      const result = await searchNativeWebUrls({ query });
      assert.equal(result.access.status, 'error');
      assert.doesNotMatch(JSON.stringify(result), /private-endpoint|private-test-key/u);
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
