import assert from 'node:assert/strict';
import test from 'node:test';
import { googleNewsAdapter, gdeltNewsAdapter } from '../../../packages/connectors/src/index.js';
import type { ConnectorContext, FetchedDocument, SourceRecord } from '../../../packages/connectors/src/types.js';
import { collectionRecordAdapter } from './worker.js';

const target = { projectId: 'routing-project', projectName: 'ЖК «Сынақ»', city: 'Оскемен' };
const continuation: SourceRecord = { externalId: 'article-link', url: 'https://example.org/portal/', kind: 'document',
  data: { materialContinuation: true, target, discoveredOn: 'https://publisher.example/article',
    linkLocator: 'html:article:a:0@href', linkText: 'портале', linkRelation: 'document',
    parentRawHash: 'a'.repeat(64), parentCaptureHash: 'b'.repeat(64),
    provenance: { sourceUrl: 'https://publisher.example/article', locator: 'html:article:a:0@href', quote: 'портале' } } };
const document: FetchedDocument = { body: Buffer.from('<html><head><title>Общий портал</title></head><body><main><p>Информация о публичном реестре документов.</p></main></body></html>'),
  url: continuation.url, requestedUrl: continuation.url, contentType: 'text/html', fetchedAt: '2026-10-18T00:00:00.000Z', status: 200, headers: {} };

test('article continuations use generic fetching and retain acquisition witnesses through re-extraction', async () => {
  for (const news of [googleNewsAdapter, gdeltNewsAdapter]) {
    const adapter = collectionRecordAdapter(news.id, news, continuation);
    const calls: string[] = [];
    const context: ConnectorContext = { http: { async request(url, options) {
      calls.push(url);
      assert.ok(options?.acceptedMediaTypes?.includes('application/pdf'));
      return { access: { status: 'available', message: 'Local captured bytes', checkedAt: document.fetchedAt }, document };
    } } };
    const fetched = await adapter.fetch(continuation, context);
    assert.equal(fetched.access.status, 'available');
    assert.deepEqual(calls, [continuation.url]);
    assert.deepEqual(fetched.record, continuation);
    assert.equal(fetched.payload, undefined, 'A child is not assigned publisher/index news transport');
    const normalized = await adapter.normalize(fetched, context);
    assert.equal(normalized.sourceId, news.id);
    assert.equal(normalized.kind, 'project', 'An HTML candidate is not asserted to be a fetched document file');
    assert.notEqual(normalized.identity?.status, 'matched', 'The parent target is not a child identity witness');
    for (const key of ['target', 'discoveredOn', 'linkLocator', 'linkText', 'linkRelation', 'materialContinuation', 'parentRawHash', 'parentCaptureHash', 'provenance']) {
      assert.deepEqual(normalized.metadata[key], continuation.data?.[key]);
    }
    const retainedRecord: SourceRecord = { externalId: normalized.externalId, url: normalized.url, data: normalized.metadata };
    const retainedAdapter = collectionRecordAdapter(news.id, news, retainedRecord);
    const reparsed = await retainedAdapter.normalize({ ...fetched, record: retainedRecord }, context);
    assert.equal(reparsed.sourceId, news.id);
    assert.equal(reparsed.rawHash, normalized.rawHash);
    assert.equal(reparsed.metadata.parentRawHash, continuation.data?.parentRawHash);
    assert.equal(reparsed.metadata.materialContinuation, true);
  }
});

test('continuation dispatch retains public URL and redirect checks', async () => {
  const adapter = collectionRecordAdapter(googleNewsAdapter.id, googleNewsAdapter, continuation);
  let calls = 0;
  const context: ConnectorContext = { http: { async request() {
    calls++;
    return { access: { status: 'available', message: 'Rejected redirect fixture', checkedAt: document.fetchedAt },
      document: { ...document, url: 'http://127.0.0.1/private' } };
  } } };
  assert.equal((await adapter.fetch({ ...continuation, url: 'http://127.0.0.1/private' }, context)).access.status, 'error');
  assert.equal(calls, 0);
  assert.equal((await adapter.fetch(continuation, context)).access.status, 'error');
  assert.equal(calls, 1);
});

test('ordinary news records keep the original strict index adapter', async () => {
  for (const news of [googleNewsAdapter, gdeltNewsAdapter]) {
    const record: SourceRecord = { externalId: 'index-entry', url: 'https://publisher.example/article', kind: 'news' };
    assert.equal(collectionRecordAdapter(news.id, news, record), news);
    assert.equal(collectionRecordAdapter(news.id, news, { ...record, data: { materialContinuation: false } }), news);
    assert.equal((await news.fetch(record)).access.message, 'News record lacks a valid index item');
  }
});
