import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePageReview, type PageReviewInput } from './page-review-contracts.js';

const input: PageReviewInput = {
  sourceUrl: 'https://builder.example/projects/alpha', rawHash: 'a'.repeat(64),
  target: { projectId: 'alpha', projectName: 'Альфа' },
  text: 'ЖК Альфа. Разрешение KZ26VWE00002487 от 17 апреля 2025 года. Узнать больше.',
  links: [
    { url: 'https://alpha.example/', text: 'Узнать больше', locator: 'a:1' },
    { url: 'https://builder.example/files/permit.pdf', text: 'Материалы', locator: 'a:2' },
  ],
};

test('page review resolves differently named buttons only from captured link indices', () => {
  const result = validatePageReview(input, {
    summary: 'Страница сообщает номер разрешения для Альфы.',
    facts: [{ quote: 'Разрешение KZ26VWE00002487 от 17 апреля 2025 года.' }],
    links: [{ index: 0, relation: 'project' }, { index: 1, relation: 'document' }],
  });
  assert.deepEqual(result.links, [
    { url: 'https://alpha.example/', locator: 'a:1', relation: 'project' },
    { url: 'https://builder.example/files/permit.pdf', locator: 'a:2', relation: 'document' },
  ]);
  assert.equal(result.facts[0]?.quote, 'Разрешение KZ26VWE00002487 от 17 апреля 2025 года.');
});

test('page review rejects invented citations, destinations and duplicate destinations', () => {
  const base = { summary: '', facts: [], links: [] };
  assert.throws(() => validatePageReview(input, { ...base, facts: [{ quote: 'Разрешение проверено государством.' }] }), /absent/);
  assert.throws(() => validatePageReview(input, { ...base, links: [{ index: 2, relation: 'project' }] }), /unknown/);
  assert.throws(() => validatePageReview(input, { ...base, links: [{ index: 0, relation: 'project' }, { index: 0, relation: 'developer' }] }), /duplicate/);
  assert.throws(() => validatePageReview(input, { ...base, links: [{ url: 'https://invented.example/', index: 0, relation: 'project' }] }));
});
