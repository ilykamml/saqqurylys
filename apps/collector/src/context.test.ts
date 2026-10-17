import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMaterialDates } from './context.js';
import { buildMaterialCapture } from '../../../packages/connectors/src/material-capture.js';
import type { NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import type { PageReviewResult } from '../../../packages/connectors/src/page-review.js';
import { contentHashes } from '../../../packages/connectors/src/hash.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../analysis/src/page-review-contracts.js';

async function fixture() {
  const body = Buffer.from('<meta property="article:published_time" content="2026-10-17"><meta name="datePublished" content="2026-10-18"><main><p>Опубликовано 2026-10-17. Плановый ввод 2028.</p></main>');
  const url = 'https://example.org/date';
  const capture = await buildMaterialCapture({ document: { body, url, requestedUrl: url, contentType: 'text/html', fetchedAt: '2026-10-17T00:00:00Z', status: 200, headers: {} } });
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: url, url, title: 'Материал', kind: 'news', fetchedAt: '2026-10-17T00:00:00Z', ...contentHashes(body, {}), parserVersion: 'fixture', text: capture.text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata: {}, warnings: [] };
  const field = capture.metadata.find(field => field.key === 'article:published_time' && field.rawValue === '2026-10-17')!;
  const review: PageReviewResult = { ...unavailablePageReview({ capture }, 'fixture'), status: 'partial', modelObserved: PAGE_REVIEW_MODEL,
    dates: [{ index: 0, raw: '2026-10-17', value: '2026-10-17', end: null, precision: 'day', timezone: null, role: 'published', evidence: [{ kind: 'metadata', index: field.index, start: 0, end: 10, quote: '2026-10-17' }] }] };
  return { capture, normalized, review };
}

test('verified material publication date retains exact evidence and precision without creating event/deadline facts', async () => {
  const f = await fixture();
  f.review.dates.push({ ...f.review.dates[0]!, index: 1, role: 'planned', value: '2028', precision: 'year' });
  projectMaterialDates(f.normalized, f.capture, f.review);
  assert.equal(f.normalized.dates.length, 1);
  assert.equal(f.normalized.dates[0]!.kind, 'published_at');
  assert.equal(f.normalized.dates[0]!.value, '2026-10-17');
  assert.equal(f.normalized.dates[0]!.precision, 'day');
  assert.equal(f.normalized.dates[0]!.timeZone, null);
  assert.equal(f.normalized.dates[0]!.provenance.quote, '2026-10-17');
  assert.deepEqual(f.normalized.participants, []);
});

test('conflicting publication dates remain explicit without selecting an arbitrary Luna date or hiding adapter evidence', async () => {
  const f = await fixture();
  f.normalized.dates.push({ kind: 'published_at', value: '2026-10-16', precision: 'day', timeZone: null, provenance: { sourceUrl: f.normalized.url, locator: 'adapter:publication-date', quote: '16.10.2026' } });
  projectMaterialDates(f.normalized, f.capture, f.review);
  assert.equal(f.normalized.dates.length, 1); assert.equal(f.normalized.dates[0]!.value, '2026-10-16');
  assert.match(f.normalized.warnings[0]!, /MATERIAL_DATE_CONFLICT:published/u);
  const noAdapter = await fixture();
  const competing = noAdapter.capture.metadata.find(field => field.rawValue === '2026-10-18')!;
  noAdapter.review.dates.push({ ...noAdapter.review.dates[0]!, index: 1, raw: '2026-10-18', value: '2026-10-18',
    evidence: [{ kind: 'metadata', index: competing.index, start: 0, end: 10, quote: '2026-10-18' }] });
  projectMaterialDates(noAdapter.normalized, noAdapter.capture, noAdapter.review);
  assert.deepEqual(noAdapter.normalized.dates, []);
  assert.match(noAdapter.normalized.warnings[0]!, /MATERIAL_DATE_CONFLICT/u);
});

test('another entity owns its date and a forged source slice cannot establish the surrounding material date', async () => {
  const f = await fixture();
  f.review.statements.push({ index: 0, kind: 'event', text: 'Упомянутый документ опубликован отдельно', subjectEntityIndices: [3], objectEntityIndices: [], attributedToEntityIndex: null, dateIndices: [0], evidence: f.review.dates[0]!.evidence });
  projectMaterialDates(f.normalized, f.capture, f.review);
  assert.deepEqual(f.normalized.dates, []);
  f.review.statements = [];
  f.review.dates[0]!.evidence[0]!.quote = 'forged';
  projectMaterialDates(f.normalized, f.capture, f.review);
  assert.deepEqual(f.normalized.dates, []);
});
