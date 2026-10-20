import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import { IDENTITY_POLICY_VERSION } from './identity-contracts.js';
import { identityCacheKey, prepareIdentityInput, resolveSourceIdentity, validateIdentityDecision } from './identity.js';

import { nativeCatalogueProjectAffiliation } from '../../../packages/connectors/src/project-location.js';

const target: SourceTarget = { projectId: 'cedar', projectName: 'CEDAR CREST', city: 'Оскемен',
  companies: [{ id: 'builder', names: ['Cedar Builder'], bins: ['220740026935'] }] };
const limits = { maxMaterialCharacters: 24_000, maxInputTokens: 120_000 };
test('native KN own-card affiliation uses its captured heading and developer, and is whole-complex-only', () => {
  const url = 'https://kn.kz/zhilye-kompleksy/ust-kamenogorsk/renesans';
  const projectTarget: SourceTarget = { projectId: 'renesans', projectName: 'МЖК "Renesans"', projectAliases: ['Renesans'],
    city: 'Оскемен', address: 'Эсенберлина, 20/1', developerNames: ['TOO "Elit Stroy group"'], projectScope: 'whole_complex' };
  const name = 'ЖК Renesans в Усть-Каменогорске';
  const card = { provider: 'kn', sourceUrl: url, name, developers: ['Elit Stroy Group'],
    nameProvenance: { sourceUrl: url, locator: 'html:h1', quote: name },
    developerProvenance: [{ sourceUrl: url, locator: 'html:.kn-complex-aside:Застройщик', quote: 'Elit Stroy Group' }],
    provenance: { sourceUrl: url, locator: 'html:[data-controller~="complex-map"]' }, parts: [] };
  assert.equal(nativeCatalogueProjectAffiliation({ target: projectTarget, sourceUrl: url, catalogue: card })?.status, 'matched');
  assert.equal(nativeCatalogueProjectAffiliation({ target: { ...projectTarget, city: 'Семей' }, sourceUrl: url,
    catalogue: card }), undefined);
  assert.equal(nativeCatalogueProjectAffiliation({ target: { ...projectTarget, developerNames: ['Другой застройщик'] }, sourceUrl: url,
    catalogue: card }), undefined);
  assert.equal(nativeCatalogueProjectAffiliation({ target: { ...projectTarget, projectScope: 'explicit_part' }, sourceUrl: url,
    catalogue: card }), undefined);
});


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

test('model adjudication can resolve independent residential and location evidence across paragraphs', () => {
  const text = 'CEDAR CREST — проект, включающий три многоквартирных дома на 180 квартир.\n\nСтроительная площадка находится в Усть-Каменогорске, работы ведутся на основании проектной документации.';
  const normalized = article(text);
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

test('retained ASYLTAS sources keep generic identity, recognize exact spaced spelling and reject near names or foreign cities', () => {
  const asyltas: SourceTarget = { projectId: 'asyltas', projectName: 'ASYLTAS', city: 'Оскемен' };
  const krisha = 'Жилой комплекс ASYLTAS — это дом клубного формата жизни.\n\n1 очередь\n\nВсего предусмотрено 60 квартир.';
  const krishaInput = prepareIdentityInput({ ...article(krisha), kind: 'official_notice' }, asyltas, limits);
  assert.deepEqual(validateIdentityDecision(matched(krisha, 'p1', { type: 'project', id: 'asyltas' }), krishaInput).subject, { type: 'project', id: 'asyltas' },
    'An unphased project target must not be rejected because the same source describes a queue');

  const gis = 'Asyl Tas\n\nСтроящийся жилой комплекс\n\nТОО AN Groups\n\nУлица Увалиева, 8/2\n\nКомбинат шёлковых тканей м-н, Усть-Каменогорск, 070016';
  const gisSource = { ...article(gis), kind: 'project' as const, url: 'https://2gis.kz/ust-kamenogorsk/firm/70000001109604436' };
  const gisInput = prepareIdentityInput(gisSource, asyltas, limits);
  assert.deepEqual(validateIdentityDecision(matched(gis, 'p1', { type: 'project', id: 'asyltas' }), gisInput).subject, { type: 'project', id: 'asyltas' },
    'Exact separated spelling of a distinctive project name plus its source-side locality identifies the project');

  for (const text of [
    'Asyl Tash — строящийся жилой комплекс в Усть-Каменогорске.',
    'Asyl Tas — строящийся жилой комплекс в Алматы.',
    'Asyl Tas2 — строящийся жилой комплекс в Усть-Каменогорске.',
    '1Asyl Tas — строящийся жилой комплекс в Усть-Каменогорске.',
  ]) {
    const negativeInput = prepareIdentityInput({ ...article(text), kind: 'project' }, asyltas, limits);
    assert.throws(() => validateIdentityDecision(matched(text, 'p1', { type: 'project', id: 'asyltas' }), negativeInput), /типу или идентификаторам/,
      'Similar compound spelling and a same-name project in a foreign city remain rejected');
  }
});

test('model project-card verdicts retain the page location boundary and exact phase scope, never restricting company-only evidence', () => {

  const local = { ...target, address: 'ул. Абая, 10' };
  const text = 'ЖК «CEDAR CREST» в Усть-Каменогорске, ул. Другая, 99. ТОО «Cedar Builder».';
  const normalized = { ...article(text), kind: 'project' as const };
  const input = prepareIdentityInput(normalized, local, limits);
  assert.throws(() => validateIdentityDecision(matched(text), input), /типу или идентификаторам/);
  assert.equal(validateIdentityDecision(matched(text, 'p1', { type: 'company', id: 'builder' }), input).subject?.type, 'company');
  const phased = { ...local, projectName: 'CEDAR CREST, очередь 2', projectAliases: ['CEDAR CREST'] };
  for (const phase of ['', 'Очередь 1.', 'Очередь II.']) {
    const quote = `ЖК «CEDAR CREST» в Усть-Каменогорске, ул. Абая, 10. ${phase}`;
    const scoped = prepareIdentityInput({ ...normalized, text: quote }, phased, limits);
    if (phase === 'Очередь II.') assert.equal(validateIdentityDecision(matched(quote), scoped).subject?.id, local.projectId);
    else assert.throws(() => validateIdentityDecision(matched(quote), scoped), /типу или идентификаторам/);
  }
});

function nativeAdvertisement(id: string): NormalizedSourceRecord {
  const text = 'CEDAR CREST — проект, включающий три многоквартирных дома на 180 квартир.\n\nСтроительная площадка находится в Усть-Каменогорске, работы ведутся на основании проектной документации.';
  const url = `https://www.facebook.com/ads/library/?id=${id}&country=KZ`;
  return { ...article(text), sourceId: 'meta-ads', externalId: id, kind: 'advertisement', url,
    title: `Meta Ads Library — объявление ${id}`, parserVersion: 'advertising-8',
    rawHash: id.padStart(64, '0'), normalizedHash: id.padStart(64, '1'), significantHash: id.padStart(64, '2'),
    metadata: { id, advertiserId: '100088242949424', advertiserName: 'Source-declared page', text, transport: 'browser',
      verifiedFilters: { country: 'KZ' }, creativeTextStatus: 'source_text' } };
}

test('identical native creative copies share only their semantic verdict and rebuild each card citation', () => {
  const first = nativeAdvertisement('1549679196454906');
  const second = nativeAdvertisement('2511074262746069');
  const firstInput = prepareIdentityInput(first, target, limits);
  const secondInput = prepareIdentityInput(second, target, limits);
  assert.equal(identityCacheKey(first, firstInput, 'luna'), identityCacheKey(second, secondInput, 'luna'));
  const verdict = matched(first.text);
  const firstMatch = validateIdentityDecision(verdict, firstInput);
  const secondMatch = validateIdentityDecision(verdict, secondInput);
  assert.equal(firstMatch.evidence[0]?.sourceUrl, first.url);
  assert.equal(secondMatch.evidence[0]?.sourceUrl, second.url);
  assert.notEqual(firstMatch.evidence[0]?.sourceUrl, secondMatch.evidence[0]?.sourceUrl);
  assert.equal(secondMatch.evidence[0]?.quote, second.text);
  const key = identityCacheKey(first, firstInput, 'luna');
  for (const changedTarget of [{ ...target, city: 'Алматы' }, { ...target, address: 'Другая очередь, дом 32' },
    { ...target, companies: [{ id: 'other-builder', names: ['Different Builder'], bins: ['220740026935'] }] }]) {
    assert.notEqual(key, identityCacheKey(first, prepareIdentityInput(first, changedTarget, limits), 'luna'));
  }
  assert.notEqual(key, identityCacheKey(first, firstInput, 'other-model'));
  // Future admitted independent context is part of the whole input, never silently dropped from the key.
  assert.notEqual(identityCacheKey(first, { ...firstInput, targetEvidence: [{ sourceVersionId: 'independent-one' }] } as typeof firstInput, 'luna'),
    identityCacheKey(first, { ...firstInput, targetEvidence: [{ sourceVersionId: 'independent-two' }] } as typeof firstInput, 'luna'));
  const changedCopy = { ...second, text: `${second.text}\nДругой адрес стройки.`, metadata: { ...second.metadata, text: `${second.text}\nДругой адрес стройки.` } };
  assert.notEqual(key, identityCacheKey(changedCopy, prepareIdentityInput(changedCopy, target, limits), 'luna'));
});

test('native semantic caching cannot merge different pages, unverified countries, legacy cards or account prose', () => {
  const first = nativeAdvertisement('1549679196454906');
  const second = nativeAdvertisement('2511074262746069');
  const key = (record: NormalizedSourceRecord) => identityCacheKey(record, prepareIdentityInput(record, target, limits), 'luna');
  assert.notEqual(key(first), key({ ...second, metadata: { ...second.metadata, advertiserId: '100099999999999' } }));
  for (const override of [
    { parserVersion: 'advertising-7' },
    { url: 'https://foreign.example/ads/library/?id=1549679196454906&country=KZ' },
    { metadata: { ...first.metadata, verifiedFilters: { country: 'US' } } },
    { metadata: { ...first.metadata, transport: 'meta-library-api' } },
    { metadata: { ...first.metadata, text: 'Account metadata, not the actual creative.' } },
  ]) {
    const changedFirst = { ...first, ...override };
    const changedSecond = { ...second, ...override, metadata: override.metadata ? { ...override.metadata, id: second.externalId } : second.metadata };
    assert.notEqual(key(changedFirst), key(changedSecond));
  }
});

test('native multi-address copy admits only a source-backed project quote, not the neighboring house or its stage', () => {
  const nativeTarget: SourceTarget = { projectId: 'renesans', projectName: 'МЖК "Renesans"', city: 'Оскемен',
    address: 'г. Усть-Каменогорск, пр. а И. Есенберлина, д. 20/1', developerNames: ['Mercury Construction'] };
  // Literal native ad 4730320957132829 excerpt. The verdict below is a unit fixture, not a retained model response.
  const own = '📍 Усть-Каменогорск, пр. Есенберлина, 20/1';
  const other = '📍 Усть-Каменогорск, пр. Есенберлина, 58';
  const text = `Доступны квартиры в готовом доме:\n\n${own}\n${other}\n\nИпотека на готовые квартиры`;
  const normalized = { ...article(text), kind: 'advertisement' as const,
    url: 'https://www.facebook.com/ads/library/?id=4730320957132829&country=KZ' };
  const input = prepareIdentityInput(normalized, nativeTarget, limits);
  const unitVerdict = matched(own, 'p1', { type: 'project', id: nativeTarget.projectId! });
  const decision = validateIdentityDecision(unitVerdict, input);
  assert.deepEqual(decision.subject, { type: 'project', id: nativeTarget.projectId });
  assert.deepEqual(decision.evidence.map(proof => proof.quote), [own]);
  assert.throws(() => validateIdentityDecision({ ...unitVerdict, evidence: [{ passageId: 'p1', quote: other }] }, input),
    /типу или идентификаторам/, 'A quote about 58 cannot substantiate the target house 20/1');
  for (const prefix of ['ЖК «Другой»:', 'Застройщик: ТОО «Other Builder»']) {
    const conflicting = prepareIdentityInput({ ...normalized, text: `${prefix}\n${own}\n${other}` }, nativeTarget, limits);
    assert.throws(() => validateIdentityDecision(unitVerdict, conflicting), /типу или идентификаторам/);
  }
});
