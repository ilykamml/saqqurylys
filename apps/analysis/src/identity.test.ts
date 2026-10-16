import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { IDENTITY_POLICY_VERSION } from './identity-contracts.js';
import { prepareIdentityInput, resolveSourceIdentity, validateIdentityDecision } from './identity.js';

const target: SourceTarget = { projectId: 'cedar', projectName: 'CEDAR CREST', city: 'Оскемен',
  companies: [{ id: 'builder', names: ['Cedar Builder'], bins: ['220740026935'] }] };
const limits = { maxMaterialCharacters: 24_000, maxInputTokens: 120_000 };

function article(text: string): NormalizedSourceRecord {
  const url = 'https://publisher.example.com/news/tourism';
  return { sourceId: 'google-news', externalId: 'identity-fixture', url, title: 'Усть-Каменогорск — новости региона', kind: 'news',
    fetchedAt: '2026-10-15T09:00:00Z', rawHash: 'a'.repeat(64), normalizedHash: 'b'.repeat(64), significantHash: 'c'.repeat(64),
    parserVersion: 'programmatic-news-2', text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [],
    identity: matchSourceTarget(text, target, url, 'publication'), metadata: { articleTextAvailable: true, textOrigin: 'publisher_article' } };
}

function matched(quote: string, passageId = 'p1', subject = { type: 'project', id: target.projectId! }) {
  return { status: 'matched', subject, reasons: ['Принадлежность установлена по тексту.'], evidence: [{ passageId, quote }] };
}

test('identity input carries every available publisher passage, explicit residential target and completeness', () => {
  const body = `${'Подробности программы развития региона. '.repeat(90)}\n\nСтроят ресторан на территории эко-отеля «Cedar Crest» в селе Кедровое.`;
  const input = prepareIdentityInput(article(body), target, limits);
  assert.equal(input.targetProjectType, 'residential');
  assert.equal(input.source.textOrigin, 'publisher_article');
  assert.equal(input.source.textComplete, true);
  assert.ok(input.passages.length > 1);
  assert.equal(input.passages.map(passage => passage.text).join(''), body);
  assert.ok(input.passages.at(-1)!.text.includes('селе Кедровое'));
  assert.ok(!input.passages.some(passage => passage.text.includes(input.source.title)), 'Portal title geography stays metadata, not source-body proof');
  assert.notEqual(IDENTITY_POLICY_VERSION, 'identity-1', 'The incorrect legacy model cache cannot be replayed');
});

test('configured identity text and input limits never silently advertise a partial article as complete', () => {
  const normalized = article('Подробное описание источника. '.repeat(300));
  for (const constrained of [{ ...limits, maxMaterialCharacters: 1700 }, { ...limits, maxInputTokens: 8000 }]) {
    const input = prepareIdentityInput(normalized, target, constrained);
    assert.equal(input.source.textComplete, false);
    assert.ok(input.passages.length);
    assert.ok(normalized.text.startsWith(input.passages.map(passage => passage.text).join('')));
  }
});

test('a model project verdict cannot treat a namesake hotel or airport destination as residential identity', () => {
  const quote = 'Строительство ресторана на территории эко-отеля «Cedar Crest» в селе Кедровое.';
  const input = prepareIdentityInput(article(`Из аэропорта планируются рейсы в Усть-Каменогорск.\n\n${quote}`), target, limits);
  assert.throws(() => validateIdentityDecision(matched(quote), input), /типу или идентификаторам/);
  const unrelated = validateIdentityDecision({ status: 'unrelated', subject: null, reasons: ['Описан отель в другом населённом пункте.'], evidence: [{ passageId: 'p1', quote }] }, input);
  assert.equal(unrelated.status, 'unrelated');
  assert.equal(unrelated.subject, null);
});

test('mixed local reporting admits independent residential evidence but not a hotel-only quotation', () => {
  const hotel = 'Ресторан при эко-отеле «Cedar Crest» в селе Кедровое.';
  const residential = 'В Усть-Каменогорске проверили ЖК «CEDAR CREST».';
  const input = prepareIdentityInput(article(`${hotel}\n\n${residential}`), target, limits);
  assert.deepEqual(validateIdentityDecision(matched(residential), input).subject, { type: 'project', id: 'cedar' });
  assert.throws(() => validateIdentityDecision(matched(hotel), input), /типу или идентификаторам/);
  const company = 'ТОО «Cedar Builder», БИН 220740026935, сообщает об инвестициях в гостиницу.';
  const companyInput = prepareIdentityInput(article(company), target, limits);
  assert.deepEqual(validateIdentityDecision(matched(company, 'p1', { type: 'company', id: 'builder' }), companyInput).subject, { type: 'company', id: 'builder' });
  assert.throws(() => validateIdentityDecision(matched(company), companyInput), /типу или идентификаторам/, "A company's tourism fact cannot confirm any of its residential projects");
});

test('ambiguous publisher context stays available for adjudication but explicit AI denial prevents model use', async () => {
  const normalized = article('В Усть-Каменогорске прошёл строительный форум.\n\nCEDAR CREST объявил о начале строительства нового объекта.');
  assert.equal(normalized.identity?.status, 'ambiguous');
  assert.ok(prepareIdentityInput(normalized, target, limits).passages.length);
  normalized.metadata.aiUsePermitted = false;
  assert.deepEqual(await resolveSourceIdentity(normalized, target), normalized.identity);
  const input = prepareIdentityInput(normalized, target, limits);
  const unresolved = validateIdentityDecision({ status: 'ambiguous', subject: null, reasons: ['Тип и место объекта не установлены.'], evidence: [] }, input);
  assert.equal(unresolved.status, 'ambiguous');
  assert.equal(unresolved.subject, null);
});

test('a model can resolve genuine cross-paragraph residential context without a generic matcher promotion', () => {
  const text = 'CEDAR CREST — проект, включающий три многоквартирных дома на 180 квартир.\n\nСтроительная площадка находится в Усть-Каменогорске, работы ведутся на основании проектной документации.';
  const normalized = article(text);
  assert.equal(normalized.identity?.status, 'ambiguous');
  const input = prepareIdentityInput(normalized, target, limits);
  const decision = validateIdentityDecision(matched(text), input);
  assert.equal(decision.method, 'model');
  assert.deepEqual(decision.subject, { type: 'project', id: target.projectId });
  assert.equal(decision.evidence[0]!.quote, text);
});

test('a namesake corporate BIN cannot hide a non-residential object behind a brand-only model quote', () => {
  const body = 'ТОО «CEDAR CREST», БИН 220740026935, сообщает о строительстве эко-отеля в селе Кедровое.';
  const input = prepareIdentityInput(article(body), target, limits);
  assert.throws(() => validateIdentityDecision(matched('CEDAR CREST'), input), /типу или идентификаторам/);
  assert.deepEqual(validateIdentityDecision(matched(body, 'p1', { type: 'company', id: 'builder' }), input).subject, { type: 'company', id: 'builder' });
});
