import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createPageAdapter } from './adapters/page.js';
import { publicWebSearchAdapter } from './adapters/public-web.js';
import type { FetchResult, NormalizedSourceRecord, SourceTarget } from './types.js';

const target: SourceTarget = { projectId: 'project', projectName: 'Проверочный', city: 'Астана' };
const fetchedAt = '2025-04-01T00:00:00Z';
const inspection = (name = 'Проверочный') => `ЖК «${name}» в Астане, блок А. По состоянию на 01.03.2025 по заявлению застройщика строительная готовность блока А составляет 80%. Независимая проверка установила на дату 10.03.2025: фактическая строительная готовность блока А составляет 40%.`;
const publicProjectionSchema = z.object({ kind: z.string(), text: z.string() });
const measurementSchema = z.object({ role: z.string(), measuredAt: z.string(),
  provenance: z.object({ value: z.array(z.object({ quote: z.string(), sourceUrl: z.string() }).passthrough()) }).passthrough(),
  comparison: z.object({ basis: z.string() }).passthrough().optional() }).passthrough();
const publicFactsSchema = z.object({ progressMeasurements: z.array(measurementSchema).optional(),
  commercial: z.array(z.object({ value: z.number(), unit: z.string() })), dates: z.array(z.object({ value: z.string() })) });
function fetched(url: string, html: string, data: Record<string, unknown> = {}): FetchResult {
  return { access: { status: 'available', message: 'Captured page', checkedAt: fetchedAt, httpStatus: 200 },
    record: { externalId: url, url, data: { target, ...data } },
    document: { url, requestedUrl: url, fetchedAt, status: 200, contentType: 'text/html', headers: {}, body: new TextEncoder().encode(html) } };
}
function projection(normalized: NormalizedSourceRecord) {
  const published = publicProjectionSchema.parse(normalized.metadata.publicProjection);
  return publicFactsSchema.parse(JSON.parse(published.text));
}

test('developer page normalization adds dated source-owned statements without replacing payment, date facts or original permissions', async () => {
  const text = 'ЖК «Проверочный» в Астане, блок А: на дату 01.03.2025 строительная готовность составляет 80%.';
  const adapter = createPageAdapter({ id: 'developer-page', name: 'Confirmed developer site', domains: ['developer.test'] });
  const normalized = await adapter.normalize(fetched('https://developer.test/project', `<title>ЖК Проверочный в Астане</title><main><p>${text}</p><p>Стоимость м2: от 695 000 тг.</p><p>Ввод: IV квартал 2027.</p></main>`));
  const publicFacts = projection(normalized);
  assert.equal(publicFacts.progressMeasurements!.length, 1);
  const measurement = publicFacts.progressMeasurements![0]!;
  assert.equal(measurement.role, 'developer_statement');
  assert.equal(measurement.provenance.value[0]!.quote, text);
  assert.deepEqual(normalized.metadata.progressMeasurements, publicFacts.progressMeasurements);
  assert.ok(publicFacts.commercial.some(fact => fact.value === 695000 && fact.unit === 'KZT/m2'));
  assert.ok(publicFacts.dates.some(date => date.value === '2027-Q4'));
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
});

test('an authored fetched inspection keeps factual, separately attributed comparisons instead of replacing them with an article quotation', async () => {
  const text = inspection();
  const normalized = await publicWebSearchAdapter.normalize(fetched('https://www.gov.kz/inspection', `<title>Проверка ЖК Проверочный в Астане</title><meta name="author" content="Государственная инспекция"><article><p>${text}</p></article>`));
  assert.equal(publicProjectionSchema.parse(normalized.metadata.publicProjection).kind, 'facts');
  const measurements = projection(normalized).progressMeasurements!;
  assert.deepEqual(measurements.map(item => [item.role, item.measuredAt]), [['developer_statement', '2025-03-01'], ['independent_measurement', '2025-03-10']]);
  assert.equal(measurements[0]!.comparison!.basis, text);
  assert.equal(measurements[0]!.provenance.value[0]!.sourceUrl, normalized.url);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
});

test('index snippets and neighboring project measurements do not become the fetched target project progress', async () => {
  for (const html of [
    '<title>ЖК Проверочный в Астане</title><main><p>ЖК «Проверочный» в Астане. Строительство продолжается.</p></main>',
    `<title>ЖК Проверочный в Астане</title><main><p>ЖК «Проверочный» в Астане. Строительство продолжается.</p><p>${inspection('Чужой')}</p></main>`,
  ]) {
    const normalized = await publicWebSearchAdapter.normalize(fetched('https://example.test/projects', html, {
      searchReferences: [{ title: inspection(), snippet: inspection(), url: 'https://example.test/projects', indexUrl: 'https://index.example/search' }],
    }));
    assert.deepEqual(normalized.metadata.progressMeasurements, []);
  }
});
