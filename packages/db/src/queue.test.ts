import assert from 'node:assert/strict';
import test from 'node:test';
import { createJobInState, enqueueAnalysisInState, nextAnalysisWindow } from './queue.js';
import { emptyState } from './state.js';

test('analysis windows follow Almaty local midnight and keep the current processing hour', () => {
  assert.equal(nextAnalysisWindow('Asia/Almaty', 1, new Date('2026-10-14T18:59:59.999Z')), '2026-10-14T20:00:00.000Z');
  assert.equal(nextAnalysisWindow('Asia/Almaty', 0, new Date('2026-10-14T18:59:59.999Z')), '2026-10-14T19:00:00.000Z');
  assert.equal(nextAnalysisWindow('Asia/Almaty', 1, new Date('2026-10-14T20:35:12.345Z')), '2026-10-14T20:35:12.345Z');
  assert.equal(nextAnalysisWindow('Asia/Almaty', 1, new Date('2026-10-14T21:00:00.000Z')), '2026-10-15T20:00:00.000Z');
});

test('a skipped DST hour waits for the next existing local window instead of throwing', () => {
  assert.equal(nextAnalysisWindow('America/New_York', 2, new Date('2026-03-07T08:00:00.000Z')), '2026-03-09T06:00:00.000Z');
  assert.equal(nextAnalysisWindow('America/New_York', 1, new Date('2026-11-01T04:59:59.000Z')), '2026-11-01T05:00:00.000Z');
  assert.equal(nextAnalysisWindow('America/New_York', 1, new Date('2026-11-01T06:15:00.000Z')), '2026-11-01T06:15:00.000Z');
});

test('repeated scheduling preserves job identity, dependencies, cancellation and completed results', () => {
  const state = emptyState('production');
  const job = createJobInState(state, { kind: 'fetch', key: 'record-slot-1', dependencies: ['prerequisite'], inputVersionIds: ['v2', 'v1', 'v1'], nextRunAt: '2026-10-15T20:00:00.000Z' });
  assert.deepEqual(job.inputVersionIds, ['v1', 'v2']);
  job.status = 'cancelled'; job.cancelRequested = true;
  assert.equal(createJobInState(state, { kind: 'fetch', key: 'record-slot-1' }), job);
  assert.equal(job.cancelRequested, true);
  assert.deepEqual(job.dependencies, ['prerequisite']);
  job.status = 'completed'; job.result = { savedVersion: 'v2' };
  assert.equal(createJobInState(state, { kind: 'fetch', key: 'record-slot-1' }).status, 'completed');
  assert.deepEqual(job.result, { savedVersion: 'v2' });
  assert.equal(state.jobs.length, 1);
});

test('unchanged analysis inputs share one job despite JSON field order, while changed inputs schedule another', () => {
  const state = emptyState('production');
  const subject = { type: 'material' as const, id: 'material-test' };
  const first = enqueueAnalysisInState(state, subject, ['v2', 'v1', 'v1'], { immediate: true });
  const repeated = enqueueAnalysisInState(state, { id: subject.id, type: subject.type }, ['v1', 'v2'], { immediate: true });
  assert.equal(repeated.id, first.id);
  const changed = enqueueAnalysisInState(state, subject, ['v3'], { immediate: true });
  assert.notEqual(changed.id, first.id);
  assert.deepEqual(changed.inputVersionIds, ['v3']);
  assert.equal(state.jobs.length, 2);
});
