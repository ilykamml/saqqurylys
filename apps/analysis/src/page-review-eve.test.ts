import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PAGE_REVIEW_MODEL, type PageReviewInput } from './page-review-contracts.js';
import { runEvePageReview } from './page-review-eve.js';

function fixture(text: string): PageReviewInput {
  const hash = createHash('sha256').update(text).digest('hex');
  return { capture: {
    captureHash: hash, parserVersion: 'single-flight-test',
    origin: { sourceUrl: 'https://publisher.example/article', requestedUrl: 'https://publisher.example/article', rawHash: hash, contentType: 'text/html', textOrigin: 'publisher_body' },
    text, blocks: [{ index: 0, start: 0, end: text.length, locator: 'p:0', page: null, group: null, kind: 'paragraph' }],
    metadata: [],
    links: [{ index: 0, rawUrl: 'https://publisher.example/document', resolvedUrl: 'https://publisher.example/document', text: 'документ', locator: 'p:0 > a:nth-child(1)', blockIndices: [0], fetchAllowed: false }],
    images: [], attachments: [],
    completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
  } };
}

function reviewedResult() {
  return {
    status: 'reviewed', reason: null,
    material: { kind: 'news_article', subtype: null, title: null, language: 'ru', summary: 'Материал источника.', publisher: null, authors: [] },
    contentGroups: [], entities: [], mentions: [], dates: [], statements: [],
    links: [{ linkIndex: 0, relation: 'project', entityIndices: [], evidence: [] }],
    attachments: [],
    coverage: { blocks: [{ index: 0, status: 'processed', reason: null }], limitations: [] },
    unknowns: [],
  };
}

test('Eve page review single-flight isolates waiters, configuration, failures, and results', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'page-review-single-flight-'));
  const keys = [
    'STORAGE_DIR', 'ANALYSIS_API_KEY', 'ANALYSIS_SERVICE_TOKEN', 'ANALYSIS_INPUT_USD_PER_MILLION',
    'ANALYSIS_OUTPUT_USD_PER_MILLION', 'ANALYSIS_MODEL', 'ANALYSIS_BASE_URL', 'ANALYSIS_EVE_URL',
    'ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS',
  ];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    STORAGE_DIR: temporary,
    ANALYSIS_API_KEY: 'single-flight-test-key',
    ANALYSIS_SERVICE_TOKEN: 'single-flight-test-service-token-with-sufficient-length',
    ANALYSIS_INPUT_USD_PER_MILLION: '0',
    ANALYSIS_OUTPUT_USD_PER_MILLION: '0',
    ANALYSIS_MODEL: PAGE_REVIEW_MODEL,
    ANALYSIS_BASE_URL: 'http://127.0.0.1:8317/v1',
    ANALYSIS_EVE_URL: 'http://127.0.0.1:3002',
    ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS: '100000',
  })) process.env[key] = value;

  type StreamMode = 'hold' | 'failure' | 'success';
  type StreamRecord = { signal?: AbortSignal; cancelled: boolean; complete?: () => void };
  let mode: StreamMode = 'hold';
  let sessionCount = 0;
  let cancelCount = 0;
  let eventCount = 0;
  const streams: StreamRecord[] = [];
  const deliveries = new Map<string, string>();
  const streamWaiters: { count: number; resolve: () => void }[] = [];
  const cancelWaiters: { count: number; resolve: () => void }[] = [];
  const waitForCount = (current: () => number, waiters: { count: number; resolve: () => void }[], count: number): Promise<void> => {
    if (current() >= count) return Promise.resolve();
    return new Promise(resolve => waiters.push({ count, resolve }));
  };
  const notify = (current: () => number, waiters: { count: number; resolve: () => void }[]): void => {
    for (let index = waiters.length - 1; index >= 0; index--) {
      if (current() >= waiters[index]!.count) waiters.splice(index, 1)[0]!.resolve();
    }
  };
  const waitForStreams = (count: number) => waitForCount(() => streams.length, streamWaiters, count);
  const waitForCancels = (count: number) => waitForCount(() => cancelCount, cancelWaiters, count);
  const event = (type: string, data: unknown, deliveryId: string): string => JSON.stringify({
    type, data, meta: { at: '2026-01-01T00:00:00.000Z', id: `fixture-${++eventCount}`, deliveryIds: [deliveryId] },
  });
  const responseStream = (sessionId: string, deliveryId: string, record: StreamRecord): Response => {
    const events = mode === 'failure'
      ? [event('turn.failed', { code: 'FIXTURE_FAILURE', message: 'fixture failure', sequence: 0, turnId: 'turn-1' }, deliveryId)]
      : [
        event('step.started', { modelId: `saq-codex-proxy/${PAGE_REVIEW_MODEL}`, sequence: 0, stepIndex: 0, turnId: 'turn-1' }, deliveryId),
        event('result.completed', { result: reviewedResult(), sequence: 0, stepIndex: 0, turnId: 'turn-1' }, deliveryId),
        event('step.completed', { finishReason: 'stop', sequence: 0, stepIndex: 0, turnId: 'turn-1', usage: { inputTokens: 10, outputTokens: 8, costUsd: 0 } }, deliveryId),
        event('turn.completed', { sequence: 0, turnId: 'turn-1' }, deliveryId),
      ];
    const headers = {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'x-eve-session-id': sessionId,
      'x-eve-stream-format': 'ndjson', 'x-eve-stream-tail-index': String(events.length - 1), 'x-eve-stream-version': '26',
    };
    if (mode !== 'hold') {
      streams.push(record);
      notify(() => streams.length, streamWaiters);
      return new Response(`${events.join('\n')}\n`, { headers });
    }
    const bytes = new TextEncoder().encode(`${events.join('\n')}\n`);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streams.push(record);
        record.complete = () => { controller.enqueue(bytes); controller.close(); };
        notify(() => streams.length, streamWaiters);
      },
      cancel() { record.cancelled = true; },
    });
    return new Response(body, { headers });
  };

  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    const method = init?.method ?? request?.method ?? 'GET';
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: PAGE_REVIEW_MODEL }] });
    if (url.pathname === '/eve/v1/health') return Response.json({ ok: true, status: 'ready', workflowId: 'fixture' });
    if (url.pathname === '/eve/v1/session' && method === 'POST') {
      const id = `session-${++sessionCount}`;
      return Response.json({ sessionId: id });
    }
    const session = /^\/eve\/v1\/session\/([^/]+)$/u.exec(url.pathname);
    if (session && method === 'POST') {
      const deliveryId = `delivery-${session[1]}`;
      deliveries.set(session[1]!, deliveryId);
      return Response.json({ sessionId: session[1], deliveryId });
    }
    const cancelled = /^\/eve\/v1\/session\/([^/]+)\/cancel$/u.exec(url.pathname);
    if (cancelled && method === 'POST') {
      cancelCount++;
      notify(() => cancelCount, cancelWaiters);
      return Response.json({});
    }
    const streamed = /^\/eve\/v1\/session\/([^/]+)\/stream$/u.exec(url.pathname);
    if (streamed && method === 'GET') {
      const deliveryId = deliveries.get(streamed[1]!);
      assert.ok(deliveryId, 'stream follows an accepted session delivery');
      return responseStream(streamed[1]!, deliveryId, { signal: init?.signal ?? request?.signal ?? undefined, cancelled: false });
    }
    return new Response(`Unexpected fixture request: ${method} ${url.pathname}`, { status: 404 });
  });

  try {
    const sameCapture = fixture('Статья содержит описание объекта и ссылку на документ.');
    const firstController = new AbortController();
    const secondController = new AbortController();
    const firstStream = streams.length + 1;
    const sameStreamReady = waitForStreams(firstStream);
    const firstWaiter = runEvePageReview({ ...sameCapture, signal: firstController.signal });
    const secondWaiter = runEvePageReview({ ...sameCapture, signal: secondController.signal });
    await sameStreamReady;
    assert.equal(sessionCount, 1, 'identical active captures start one Eve session');
    const sharedStream = streams[firstStream - 1]!;
    firstController.abort();
    await assert.rejects(firstWaiter, { name: 'AbortError' });
    assert.equal(sharedStream.signal?.aborted, false, 'one cancelled waiter does not abort shared work');
    sharedStream.complete!();
    const completedWaiter = await secondWaiter;
    assert.deepEqual(completedWaiter.coverage.unprocessedLinkIndices, [0]);

    const allCancelCapture = fixture('Материал для проверки отмены последнего ожидающего.');
    const allCancelControllers = [new AbortController(), new AbortController()];
    const allCancelStreamTarget = streams.length + 1;
    const allCancelStreamReady = waitForStreams(allCancelStreamTarget);
    const allCancelWaiters = allCancelControllers.map(controller => runEvePageReview({ ...allCancelCapture, signal: controller.signal }));
    await allCancelStreamReady;
    assert.equal(sessionCount, 2, 'two identical waiters still use one session before all-cancel');
    const allCancelStream = streams[allCancelStreamTarget - 1]!;
    const firstAllCancelWaiter = assert.rejects(allCancelWaiters[0]!, { name: 'AbortError' });
    allCancelControllers[0]!.abort();
    await firstAllCancelWaiter;
    assert.equal(allCancelStream.signal?.aborted, false, 'one remaining waiter keeps the shared request active');
    const allCancelled = waitForCancels(cancelCount + 1);
    const lastAllCancelWaiter = assert.rejects(allCancelWaiters[1]!, { name: 'AbortError' });
    allCancelControllers[1]!.abort();
    await lastAllCancelWaiter;
    await allCancelled;
    assert.equal(allCancelStream.signal?.aborted, true, 'cancelling the final waiter aborts the shared request');

    const distinctA = fixture('Первый материал о строительстве жилого дома.');
    const distinctB = fixture('Второй материал о строительстве жилого дома.');
    const distinctControllers = [new AbortController(), new AbortController()];
    const distinctStreamTarget = streams.length + 2;
    const distinctStreamsReady = waitForStreams(distinctStreamTarget);
    const distinctWaiters = [
      runEvePageReview({ ...distinctA, signal: distinctControllers[0]!.signal }),
      runEvePageReview({ ...distinctB, signal: distinctControllers[1]!.signal }),
    ];
    await distinctStreamsReady;
    assert.equal(sessionCount, 4, 'distinct immutable captures start separate Eve sessions');
    const distinctCancelDone = waitForCancels(cancelCount + 2);
    distinctControllers.forEach(controller => controller.abort());
    await Promise.all(distinctWaiters.map(waiter => assert.rejects(waiter, { name: 'AbortError' })));
    await distinctCancelDone;

    const configA = fixture('Материал с конфигурацией для первого запуска.');
    const configControllerA = new AbortController();
    const configStreamTargetA = streams.length + 1;
    const configStreamReadyA = waitForStreams(configStreamTargetA);
    const configWaiterA = runEvePageReview({ ...configA, signal: configControllerA.signal });
    await configStreamReadyA;
    process.env.ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS = '99999';
    const configControllerB = new AbortController();
    const configStreamTargetB = streams.length + 1;
    const configStreamReadyB = waitForStreams(configStreamTargetB);
    const configWaiterB = runEvePageReview({ ...configA, signal: configControllerB.signal });
    await configStreamReadyB;
    assert.equal(sessionCount, 6, 'the same capture under distinct configuration scopes starts separate sessions');
    const configCancelDone = waitForCancels(cancelCount + 2);
    configControllerA.abort();
    configControllerB.abort();
    await Promise.all([configWaiterA, configWaiterB].map(waiter => assert.rejects(waiter, { name: 'AbortError' })));
    await configCancelDone;

    mode = 'success';
    const resultCapture = fixture('Материал для проверки независимых результатов и покрытия ссылок.');
    const resultSessions = sessionCount;
    const [resultA, resultB] = await Promise.all([runEvePageReview(resultCapture), runEvePageReview(resultCapture)]);
    assert.equal(sessionCount, resultSessions + 1, 'identical successful captures also share one active analysis');
    assert.deepEqual(resultA.coverage.unprocessedLinkIndices, [0], 'an unsupported link claim remains unprocessed');
    resultA.material.summary = 'caller mutation';
    assert.equal(resultB.material.summary, 'Материал источника.', 'each waiter receives an independent result');

    mode = 'failure';
    const retryCapture = fixture('Материал для проверки повторного запуска после сбоя.');
    const retrySessions = sessionCount;
    const failed = await runEvePageReview(retryCapture);
    assert.equal(failed.status, 'unavailable');
    mode = 'success';
    const retried = await runEvePageReview(retryCapture);
    assert.notEqual(retried.status, 'unavailable');
    assert.equal(sessionCount, retrySessions + 2, 'a failed flight is removed so a later caller retries');
  } finally {
    fetchMock.mock.restore();
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temporary, { recursive: true, force: true });
  }
});
