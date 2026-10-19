import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { findDirectHousingOffer, scoreRisk } from '../../analysis-contracts/src/index.js';
import { snapshotSourceFacts } from '../../analysis-contracts/src/structured-facts.js';
import type { EvidenceFragment, SourceReadingContext } from '../../analysis-contracts/src/types.js';
import { HomeportalAdapter } from '../../connectors/src/adapters/homeportal.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import type { Material, MaterialLink, Project } from '../../domain/src/index.js';
import { deriveSelectedOfferFactors, recordOfferFactsInState } from './offer-facts.js';
import type { SelectedOfferSource } from './offer-facts.js';
import { demoState } from './state.js';
import type { StoreState } from './state.js';
import { contextFromState, mayAnalyzeMaterialVersion } from './analysis-repository.js';
import { nativeAdPublisherEvidence } from './native-ad-reading.js';

type AdvertisementFixture = { state: StoreState; project: Project; material: Material; link: MaterialLink };

function advertisementFixture(): AdvertisementFixture {
  const state = demoState();
  const project = state.projects.find(value => value.id === 'demo-arly')!;
  const material = state.materials.find(value => value.id === 'demo-material-3')!;
  const link = material.links.find(value => value.subject.id === project.id)!;
  project.stage = 'construction';
  project.parts.forEach(part => { part.stage = 'unknown'; });
  link.partIds = [];
  state.riskFacts = [];
  return { state, project, material, link };
}

test('project-wide construction advertisement is not hidden by unknown block stages', () => {
  const { state, project, material } = advertisementFixture();
  const version = material.versions.find(value => value.id === material.currentVersionId)!;
  version.text = JSON.stringify({ sourceUrl: 'https://example.test/projects/arly', name: project.name, stateText: 'Строящийся', nativeId: 12345 });
  version.fragments[0]!.text = version.text;
  recordOfferFactsInState(state, material);
  const facts = state.riskFacts.map(row => row.fact);
  assert.deepEqual(facts.map(fact => fact.factor), ['R3']);
  assert.equal(facts[0]!.scope.projectId, project.id);
  assert.deepEqual(facts[0]!.scope.partIds, []);
  const evidence = facts[0]!.evidence[0]!;
  assert.equal(evidence.quote, 'Строящийся');
  const original = material.versions.find(version => version.id === material.currentVersionId)!.fragments.find(fragment => fragment.id === evidence.evidenceId)!;
  assert.equal(original.text.slice(evidence.start, evidence.end), evidence.quote);
  const risk = scoreRisk(facts);
  assert.equal(risk.score, 10);
  assert.deepEqual(risk.unknownFactors, ['R1', 'R2', 'R4', 'R5', 'R6']);
});

test('a block-specific advertisement never inherits the project-wide stage', () => {
  const { state, project, material, link } = advertisementFixture();
  link.partIds = [project.parts[0]!.id];
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts.map(row => row.fact.factor), []);
  project.parts[0]!.stage = 'construction';
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts.map(row => row.fact.scope.partIds), [[project.parts[0]!.id]]);
  link.partIds.push(project.parts[1]!.id);
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts.map(row => row.fact.factor), []);
});

test('unknown block references and a later completed project cannot keep construction advertising confirmed', () => {
  const { state, project, material, link } = advertisementFixture();
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts.map(row => row.fact.factor), ['R3']);
  link.partIds = ['missing-block'];
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts.map(row => row.fact.factor), []);
  link.partIds = [];
  project.stage = 'commissioned';
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts.map(row => row.fact.factor), []);
});

type NativeCapture = Pick<NormalizedSourceRecord, 'sourceId' | 'url' | 'text' | 'metadata' | 'parserVersion' | 'fetchedAt'>;

function selectedCapture(fixture: AdvertisementFixture, id: string, capture: NativeCapture, partIds: string[] = []): SelectedOfferSource {
  const material = structuredClone(fixture.material);
  material.id = id;
  material.sourceId = capture.sourceId;
  material.url = capture.url;
  material.kind = capture.sourceId.startsWith('homeportal-') ? 'official_notice' : 'advertisement';
  material.metadata = capture.metadata;
  material.links = [{ ...fixture.link, id: `${id}-link`, partIds: [...partIds] }];
  const version = { ...material.versions[0]!, id: `${id}-v1`, sourceVersionId: `${id}-sv1`,
    text: capture.text, fetchedAt: capture.fetchedAt, extractionVersion: capture.parserVersion, metadata: capture.metadata,
    rawHash: createHash('sha256').update(capture.text).digest('hex'), significantHash: createHash('sha256').update(capture.text).digest('hex') };
  version.fragments = [{ ...version.fragments[0]!, id: `${id}-e1`, materialId: id, sourceVersionId: version.sourceVersionId,
    extractionVersion: version.extractionVersion, text: version.text, locator: 'normalized:text', public: true }];
  material.versions = [version];
  material.currentVersionId = version.id;
  return { material, version, source: { id: version.sourceVersionId, materialId: id,
    contentHash: createHash('sha256').update(`${version.significantHash}:${version.extractionVersion}:${version.id}`).digest('hex'),
    fetchedAt: version.fetchedAt, issuedAt: null, eventAt: null, publishedAt: null, mediaType: version.contentType,
    sourceUrl: material.url, extractionStatus: 'ready', identityStatus: 'verified',
    subjects: [{ type: 'material', id }, { type: 'project', id: fixture.project.id }],
    scope: { projectId: fixture.project.id, partIds: [...partIds], companyBins: [] }, kind: material.kind } };
}

function nativeStageCapture(fixture: AdvertisementFixture, id: string, stateText: string, partIds: string[] = []): SelectedOfferSource {
  const text = JSON.stringify({ name: fixture.project.name, stateText });
  return selectedCapture(fixture, id, { sourceId: 'krisha-projects', url: `https://krisha.kz/complex/show/ust-kamenogorsk/${id}/`,
    text, parserVersion: 'krisha-native-fixture-1', fetchedAt: '2026-10-16T09:00:00Z',
    metadata: { publicTextOnly: true, nativeIdentityVerified: true, sourceReported: { stateText } } }, partIds);
}

async function officialCapture(fixture: AdvertisementFixture, fields: Record<string, unknown>,
  extra: Record<string, unknown> = {}, partIds: string[] = [], fetchedAt = '2026-10-16T09:00:00Z'): Promise<SelectedOfferSource> {
  const url = 'https://homeportal.kz/ru/projects/1505';
  const normalized = await new HomeportalAdapter('homeportal-search').normalize({
    access: { status: 'available', checkedAt: fetchedAt, message: 'OK' }, record: { externalId: '1505', url, kind: 'project' },
    document: { url: 'https://api.homeportal.kz/api/v1/objects-detail/1505', requestedUrl: 'https://api.homeportal.kz/api/v1/objects-detail/1505',
      contentType: 'application/json', fetchedAt, status: 200, headers: {},
      body: new TextEncoder().encode(JSON.stringify({ success: true, data: {
        basicData: { name: fixture.project.name, address: fixture.project.address, ...fields }, ...extra,
      } })) },
  });
  return selectedCapture(fixture, 'selected-homeportal', normalized, partIds);
}

function selectedInput(project: Project, selected: SelectedOfferSource[]) {
  const evidence: EvidenceFragment[] = selected.flatMap(capture => capture.version.fragments);
  const sourceFacts = selected.flatMap(({ material, version, source }) => snapshotSourceFacts({ sourceId: material.sourceId,
    materialId: material.id, materialVersionId: version.id, sourceVersionId: source.id, contentType: version.contentType,
    extractionVersion: version.extractionVersion, text: version.text, metadata: version.metadata, scope: source.scope, evidence, companyBins: [] }));
  return { selected, projects: [project], evidence, sourceFacts, readingContexts: [] as SourceReadingContext[] };
}
test('6069 interprets an empty or omitted actual date only in the selected native object card', async t => {
  for (const [name, fields] of [['empty', { act_date: '' }], ['null', { act_date: null }],
    ['whitespace', { act_date: '  ' }], ['omitted', {}]] as const) await t.test(name, async () => {
    const fixture = advertisementFixture();
    fixture.project.stage = 'commissioned';
    const official = await officialCapture(fixture, fields);
    const ad = selectedCapture(fixture, 'selected-housing-ad', { sourceId: 'document-import',
      url: 'https://example.test/ad', text: 'Купите квартиру в готовом доме.\nАдреса: Есенберлина 20/1 и 58.',
      metadata: {}, parserVersion: 'housing-ad-1', fetchedAt: official.version.fetchedAt });
    const input = selectedInput(fixture.project, [official, ad]);
    const facts = deriveSelectedOfferFactors(input);
    assert.deepEqual(facts.map(fact => fact.factor), ['R3']);
    assert.equal(scoreRisk(facts).score, 10);
    assert.equal(facts[0]?.details?.projectStage, 'not_commissioned');
    assert.match(facts[0]!.explanation, /По правилу сервиса: фактическая дата сдачи в КЖК не указана/u);
    const claim = facts[0]?.details?.stageClaim as Record<string, unknown>;
    assert.equal(claim.objectId, '1505');
    assert.equal(claim.origin, 'service_rule_6069');
    assert.equal(claim.materialId, official.material.id);
    assert.equal(claim.materialVersionId, official.version.id);
    assert.equal(claim.sourceVersionId, official.source.id);
    assert.equal(claim.rawHash, official.version.rawHash);
    assert.equal(claim.sourceUrl, official.source.sourceUrl);
    assert.equal(fixture.project.stage, 'commissioned', 'An interpretation must not rewrite mutable physical-stage fields');
    for (const citation of facts[0]!.evidence) {
      const fragment = input.evidence.find(fragment => fragment.id === citation.evidenceId)!;
      assert.ok(citation.quote.length > 0, 'An absent field never fabricates an empty public quotation');
      assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
    }
  });
});

test('6069 does not turn an existing date, invalid field or unavailable record into absent completion', async t => {
  for (const fields of [{ act_date: '2020-01-02' }, { act_date: '2099-01-02' },
    { act_date: 'неразборчивое значение' }, { act_date: 2020 }]) await t.test(JSON.stringify(fields), async () => {
    const fixture = advertisementFixture();
    const official = await officialCapture(fixture, fields);
    const ad = nativeStageCapture(fixture, 'selected-ad', 'Сдан в эксплуатацию');
    assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [official, ad])), []);
    assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [ad])), [], 'No record is not an empty record field');
  });
  const adapter = new HomeportalAdapter('homeportal-search');
  for (const [name, status, body] of [
    ['failed access', 'error', { success: true, data: { basicData: { name: 'Дом', act_date: '' } } }],
    ['failed native query', 'available', { success: false, data: { basicData: { name: 'Дом', act_date: '' } } }],
    ['missing native record', 'available', { success: true, data: {} }],
  ] as const) await t.test(name, async () => {
    await assert.rejects(adapter.normalize({ access: { status, checkedAt: '2026-10-16T09:00:00Z', message: name },
      record: { externalId: '1505', url: 'https://homeportal.kz/ru/projects/1505', kind: 'project' },
      document: { url: 'https://api.homeportal.kz/api/v1/objects-detail/1505', requestedUrl: 'https://api.homeportal.kz/api/v1/objects-detail/1505',
        contentType: 'application/json', fetchedAt: '2026-10-16T09:00:00Z', status: status === 'available' ? 200 : 500, headers: {},
        body: new TextEncoder().encode(JSON.stringify(body)) } }));
  });
});

test('6069 requires exact selected card provenance, extraction, identity and quotation', async t => {
  for (const invalid of ['foreign object', 'foreign parser', 'flagged record', 'unverified identity',
    'failed extraction', 'name fact missing', 'foreign material version', 'actual-date counterevidence'] as const) await t.test(invalid, async () => {
    const fixture = advertisementFixture();
    const official = await officialCapture(fixture, { act_date: '' });
    const ad = nativeStageCapture(fixture, 'selected-ad', 'Сдан в эксплуатацию');
    const input = selectedInput(fixture.project, [official, ad]);
    if (invalid === 'foreign object') {
      const card = official.version.metadata!.completionCard as { actualCompletion: { provenance: { sourceUrl: string } } };
      card.actualCompletion.provenance.sourceUrl = 'https://api.homeportal.kz/api/v1/objects-detail/9999';
    }
    if (invalid === 'foreign parser') official.version.extractionVersion = 'other-parser-1';
    if (invalid === 'flagged record') official.version.metadata!.sourceFlagged = true;
    if (invalid === 'unverified identity') official.source.identityStatus = 'uncertain';
    if (invalid === 'failed extraction') official.source.extractionStatus = 'unavailable';
    if (invalid === 'name fact missing') input.sourceFacts = input.sourceFacts.filter(fact => fact.key !== 'basicData.name');
    if (invalid === 'foreign material version') {
      const fact = input.sourceFacts.find(fact => fact.key === 'basicData.name')!;
      fact.materialVersionId = 'not-selected';
    }
    if (invalid === 'actual-date counterevidence') {
      const name = input.sourceFacts.find(fact => fact.key === 'basicData.name')!;
      input.sourceFacts.push({ ...name, key: 'commissioning_act_date', value: '2020-01-02' });
    }
    assert.deepEqual(deriveSelectedOfferFactors(input), []);
  });
});

test('6069 never transfers an object-card interpretation to another part or a wider advertisement', async t => {
  for (const [cardScope, adScope, expected] of [
    [[], [], true], [[], [0], false], [[0], [], false], [[0], [1], false], [[0], [0], true], [[0], [0, 1], false],
  ] as const) await t.test(`${cardScope.join('+') || 'whole'} -> ${adScope.join('+') || 'whole'}`, async () => {
    const fixture = advertisementFixture();
    const parts = (indexes: readonly number[]) => indexes.map(index => fixture.project.parts[index]!.id);
    const official = await officialCapture(fixture, { act_date: '' }, {}, parts(cardScope));
    const ad = nativeStageCapture(fixture, 'selected-ad', 'Сдан в эксплуатацию', parts(adScope));
    const facts = deriveSelectedOfferFactors(selectedInput(fixture.project, [official, ad]));
    assert.equal(facts.some(fact => fact.factor === 'R3'), expected);
  });
});

test('6069 keeps one R3 weight for multiple ads and prefers its service interpretation over an advertising stage', async () => {
  const fixture = advertisementFixture();
  const official = await officialCapture(fixture, { act_date: '' });
  const first = nativeStageCapture(fixture, 'selected-ad-A', 'Сдан в эксплуатацию');
  const second = nativeStageCapture(fixture, 'selected-ad-B', 'Строящийся');
  const facts = deriveSelectedOfferFactors(selectedInput(fixture.project, [first, second, official]));
  assert.equal(facts.filter(fact => fact.factor === 'R3').length, 1);
  assert.equal(facts.find(fact => fact.factor === 'R3')?.details?.projectStage, 'not_commissioned');
  assert.equal(scoreRisk(facts).score, 10, 'Two advertising grounds do not turn R3+10 into +20');
});

test('native Meta R3 cites its exact private publisher sales invitation, never the public registry JSON or a foreign creative', () => {
  const fixture = advertisementFixture();
  const stage = nativeStageCapture(fixture, 'selected-stage', 'Строящийся');
  const offer = 'Жоба және пәтер сатып алудың қазіргі шарттары туралы толығырақ білу үшін 📞 333 нөміріне хабарласыңыз.';
  for (const body of [`${fixture.project.name} - Өскемендегі жоба.\n\n${offer}`, '', `${fixture.project.name} - Өскемендегі жоба. Жаңалықтар мен абаттандыру.`]) {
    const nativeId = '123456', advertiserId = '987654';
    const url = `https://www.facebook.com/ads/library/?id=${nativeId}&country=KZ`;
    const ad = selectedCapture(fixture, 'selected-meta', { sourceId: 'meta-ads', url, text: body,
      parserVersion: 'meta-ready-1:public-facts-1', fetchedAt: '2026-10-16T09:00:00Z', metadata: {} });
    const contentHash = createHash('sha256').update(body).digest('hex');
    const reading: SourceReadingContext = { materialId: ad.material.id, materialVersionId: ad.version.id, sourceVersionId: ad.source.id,
      extractionVersion: ad.version.extractionVersion, contentHash, sourceUrl: url, title: ad.material.title, authors: [], text: body };
    ad.version.metadata = { id: nativeId, advertiserId, text: body, adUrl: url, transport: 'meta-ready-collector',
      verifiedFilters: { country: 'KZ' }, creativeTextStatus: 'source_text', nativeAdQuotation: null,
      nativeCreativeTextProof: { version: 'native-creative-text-1', platform: 'meta-ads', nativeId, advertiserId,
        country: 'KZ', countryProof: 'request:countries=[KZ]', transport: 'meta-ready-collector', sourceUrl: url,
        captureUrl: 'https://www.facebook.com/ads/library/?country=KZ&q=offline', captureRawHash: ad.version.rawHash,
        copyTextHash: contentHash, locator: `json:meta-ad:${nativeId}`, mode: 'source_text' } };
    ad.version.extractionVersion += `:private-reading-1:${contentHash}`;
    ad.version.text = JSON.stringify({ creativeId: nativeId, country: 'KZ', dates: [] });
    ad.version.fragments[0] = { ...ad.version.fragments[0]!, extractionVersion: ad.version.extractionVersion,
      locator: 'public-facts:text', text: ad.version.text };
    const input = selectedInput(fixture.project, [ad, stage]);
    input.readingContexts.push(reading);
    const publisher = nativeAdPublisherEvidence(ad.material, ad.version, reading);
    if (publisher) input.evidence.push(publisher);
    const citations = deriveSelectedOfferFactors(input).filter(fact => fact.factor === 'R3').flatMap(fact => fact.evidence)
      .filter(citation => citation.sourceVersionId === ad.source.id);
    if (!body.includes(offer)) { assert.deepEqual(citations, [], 'Empty/non-sales body cannot become Meta R3 evidence'); continue; }
    assert.equal(citations.length, 1);
    assert.equal(citations[0]!.quote, offer);
    assert.equal(reading.text.slice(citations[0]!.start, citations[0]!.end), offer);
    assert.equal(citations[0]!.evidenceId, publisher!.id);
    assert.equal(ad.version.fragments.some(fragment => fragment.text.includes(offer)), false, 'No public quotation or quota is required');
    const original = ad.version.metadata.nativeCreativeTextProof;
    assert.ok(original && typeof original === 'object');
    ad.version.metadata.nativeCreativeTextProof = { ...original, nativeId: '654321' };
    assert.equal(nativeAdPublisherEvidence(ad.material, ad.version, reading), undefined);
    assert.ok(deriveSelectedOfferFactors(input).every(fact => fact.evidence.every(citation => citation.sourceVersionId !== ad.source.id)),
      'An already-added fragment cannot outlive its exact-native proof');
    ad.version.metadata.nativeCreativeTextProof = original;
    reading.materialVersionId = 'foreign-material-version';
    assert.equal(nativeAdPublisherEvidence(ad.material, ad.version, reading), undefined);
  }
});

test('housing sales selection requires literal current apartment terms or direct payment, not technical or non-sales body', () => {
  for (const text of ['Узнайте условия покупки квартир по телефону 333.', 'Купите квартиру в новом доме.',
    'Доступны квартиры в готовом доме.', 'Новый уровень жизни!\n\nДоступны квартиры в готовом доме.',
    'Пәтер сатып алудың шарттары туралы хабарласыңыз.', 'Первоначальный взнос: 20%.']) {
    const literal = findDirectHousingOffer(text);
    assert.ok(literal);
    assert.equal(text.slice(literal.start, literal.end), literal.quote);
  }
  for (const text of ['', '{"creativeId":"123456","country":"KZ"}', '{"body":"Купите квартиру."}',
    'ЖК предлагает современный образ жизни.', 'Условия покупки квартир обсуждали на уроке.',
    'Не продаём квартиры.', 'Если купите квартиру.', 'Архивное предложение: купите квартиру.',
    'Раньше были доступны квартиры в готовом доме.', 'Если доступны квартиры, сообщите.',
    'Доступны сведения о квартирах.', 'Доступны квартиры в архивном предложении.',
    'Пәтер сатып алмаймыз.']) assert.equal(findDirectHousingOffer(text), undefined, text);
});

test('selected R3 honors native Homeportal act validation rather than an isolated date', async t => {
  for (const [name, fields, extra, fetchedAt, retained] of [
    ['missing act number', { act_date: '2020-01-02' }, {}, '2026-10-16T09:00:00Z', true],
    ['year-only act date', { act_number: 'Акт 40', act_date: '2020' }, {}, '2026-10-16T09:00:00Z', true],
    ['multi-part object card', { act_number: 'Акт первой очереди 40', act_date: '2020-01-02' },
      { apartmentData: [{ spot_number: 'Корпус А' }, { spot_number: 'Корпус Б' }] }, '2026-10-16T09:00:00Z', true],
    ['complete numbered whole-card act', { act_number: 'Акт 40', act_date: '2020-01-02' }, {}, '2026-10-16T09:00:00Z', false],
    ['Almaty day has arrived before UTC midnight', { act_number: 'Акт 40', act_date: '17.10.2026' }, {}, '2026-10-16T20:30:00Z', false],
    ['the same source day is still in the future in Almaty', { act_number: 'Акт 40', act_date: '17.10.2026' }, {}, '2026-10-16T18:30:00Z', true],
  ] as const) await t.test(name, async () => {
    const fixture = advertisementFixture();
    const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся');
    const official = await officialCapture(fixture, fields, extra, [], fetchedAt);
    const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, official]));
    assert.equal(factors.some(fact => fact.factor === 'R3'), retained);
  });
});

test('selected R3 respects retained act evidence across supported native capture generations', async t => {
  for (const [parserVersion, retained] of [
    ['homeportal-json-4', false], ['homeportal-json-5', false],
    ['homeportal-json-6', false], ['homeportal-json-7', false], ['homeportal-json-8', true],
  ] as const) await t.test(parserVersion, async () => {
    const fixture = advertisementFixture();
    const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся');
    const current = await officialCapture(fixture, { act_number: 'Акт 40', act_date: '2020-01-02' });
    const metadata = structuredClone(current.version.metadata!);
    metadata.sourceReported = { ...(metadata.sourceReported as Record<string, unknown>), parser: parserVersion };
    const retainedCapture = selectedCapture(fixture, 'retained-native-act', {
      sourceId: current.material.sourceId, url: current.material.url!, text: current.version.text,
      metadata, parserVersion, fetchedAt: current.version.fetchedAt,
    });
    const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, retainedCapture]));
    assert.equal(factors.some(fact => fact.factor === 'R3'), retained);
  });
});

test('selected commissioning must cover the advertisement scope, not merely intersect it', async t => {
  for (const proof of ['native', 'official'] as const) {
    for (const scope of ['whole', 'both', 'A'] as const) await t.test(`${proof} part A against ${scope} advertisement`, async () => {
      const fixture = advertisementFixture();
      const [partA, partB] = fixture.project.parts;
      assert.ok(partA && partB);
      const partIds = scope === 'whole' ? [] : scope === 'both' ? [partA.id, partB.id] : [partA.id];
      const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся', partIds);
      const commissioned = proof === 'native' ? nativeStageCapture(fixture, 'selected-commissioned', 'Сдан в эксплуатацию', [partA.id]) :
        await officialCapture(fixture, { act_number: 'Акт А', act_date: '2020-01-02' }, {}, [partA.id]);
      const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, commissioned]));
      assert.equal(factors.some(fact => fact.factor === 'R3'), scope !== 'A');
    });
  }
  const fixture = advertisementFixture();
  const parts = fixture.project.parts.map(part => part.id);
  const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся', parts);
  const both = nativeStageCapture(fixture, 'selected-both', 'Сдан в эксплуатацию', parts);
  const whole = await officialCapture(fixture, { act_number: 'Акт всего объекта', act_date: '2020-01-02' });
  for (const proof of [both, whole]) assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, proof]))
    .some(fact => fact.factor === 'R3'), false, 'Both explicit parts or whole-project proof cover the part-scoped advertisement');
  const commissionedA = nativeStageCapture(fixture, 'selected-A', 'Сдан в эксплуатацию', [parts[0]!]);
  const commissionedB = await officialCapture(fixture, { act_number: 'Акт Б', act_date: '2020-01-02' }, {}, [parts[1]!]);
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, commissionedA, commissionedB]))
    .some(fact => fact.factor === 'R3'), false, 'Independent selected proofs for A and B jointly cover an explicit A+B advertisement');
  const wholeAdvertisement = nativeStageCapture(fixture, 'selected-whole-construction', 'Строящийся');
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project, [wholeAdvertisement, commissionedA, commissionedB]))
    .some(fact => fact.factor === 'R3'), true, 'Even every currently known part does not replace a whole-project commissioning proof');
});

test('selected R3 ignores later mutable project and part stages but still requires a quoted native claim', () => {
  for (const partScoped of [false, true]) {
    const fixture = advertisementFixture();
    const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся',
      partScoped ? [fixture.project.parts[0]!.id] : []);
    const input = selectedInput(fixture.project, [construction]);
    const before = deriveSelectedOfferFactors(input);
    assert.equal(before[0]?.factor, 'R3');
    fixture.project.stage = 'commissioned';
    fixture.project.parts.forEach(part => { part.stage = 'commissioned'; });
    assert.deepEqual(deriveSelectedOfferFactors(input), before);
    fixture.project.stage = 'construction';
    fixture.project.parts.forEach(part => { part.stage = 'construction'; });
    input.sourceFacts = [];
    assert.deepEqual(deriveSelectedOfferFactors(input), [], 'Metadata and mutable stages without selected quoted facts cannot confirm R3');
  }
});

test('Homeportal metadata cannot withdraw R3 without its selected source identity and exact act-field evidence', async t => {
  for (const invalid of ['act-number fact missing', 'date from another source version', 'foreign source', 'flagged record', 'foreign detail endpoint'] as const) {
    await t.test(invalid, async () => {
      const fixture = advertisementFixture();
      const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся');
      const official = await officialCapture(fixture, { act_number: 'Акт 40', act_date: '2020-01-02' });
      const input = selectedInput(fixture.project, [construction, official]);
      if (invalid === 'act-number fact missing') input.sourceFacts = input.sourceFacts.filter(fact => fact.key !== 'basicData.act_number');
      if (invalid === 'date from another source version') {
        const date = input.sourceFacts.find(fact => fact.key === 'commissioning_act_date')!;
        date.evidence[0]!.sourceVersionId = 'unselected-source-version';
      }
      if (invalid === 'foreign source') official.material.sourceId = 'public-web';
      if (invalid === 'flagged record') official.version.metadata!.sourceFlagged = true;
      if (invalid === 'foreign detail endpoint') {
        const completion = official.version.metadata!.completionCard as { actualCompletion: { provenance: { sourceUrl: string } } };
        completion.actualCompletion.provenance.sourceUrl = 'https://api.homeportal.kz/api/v1/objects-detail/9999';
      }
      assert.equal(deriveSelectedOfferFactors(input).some(fact => fact.factor === 'R3'), true);
    });
  }
});

test('selected R2 is independent of missing construction stage and selected official commissioning', async () => {
  const fixture = advertisementFixture();
  fixture.project.stage = 'unknown';
  const payment = selectedCapture(fixture, 'selected-payment', { sourceId: 'meta-ads', url: 'https://www.facebook.com/ads/library/?id=123456&country=KZ',
    text: 'Первоначальный взнос: 20%.', metadata: {}, parserVersion: 'meta-ads-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [payment])).map(fact => fact.factor), ['R2']);
  const official = await officialCapture(fixture, { act_number: 'Акт 40', act_date: '2020-01-02' });
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [payment, official])).map(fact => fact.factor), ['R2']);
});

test('selected R2 never borrows a payment fragment from a sibling or unselected extraction', () => {
  const fixture = advertisementFixture();
  const capture = selectedCapture(fixture, 'selected-payment', { sourceId: 'meta-ads',
    url: 'https://www.facebook.com/ads/library/?id=123456&country=KZ', text: 'Первоначальный взнос: 20%.',
    metadata: {}, parserVersion: 'meta-ads-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
  for (const invalid of ['materialId', 'sourceVersionId', 'extractionVersion'] as const) {
    const input = selectedInput(fixture.project, [capture]);
    input.evidence = input.evidence.map(fragment => ({ ...fragment, [invalid]: 'not-the-selected-capture' }));
    assert.deepEqual(deriveSelectedOfferFactors(input), [], invalid);
  }
  const input = selectedInput(fixture.project, [capture]);
  capture.source.identityStatus = 'uncertain';
  assert.deepEqual(deriveSelectedOfferFactors(input), [], 'An unverified binding cannot supply the automatic R2 fact');
});

test('selected context recomputes stale automatic R2 under zero/archive guards and preserves human precedence', async () => {
    for (const [text, confirmed] of [
      ['Платная бронь — 0 тенге.', false],
      ['Архивное предложение 2024 года: «Внесите 100 000 тенге за бронь».', false],
      ['Первоначальный взнос: 20%.', true],
    ] as const) {
      const fixture = advertisementFixture();
      fixture.project.stage = 'unknown';
      const capture = selectedCapture(fixture, 'cached-payment', { sourceId: 'document-import', url: 'https://example.test/payment',
        text, metadata: {}, parserVersion: 'payment-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
      fixture.state.materials = [capture.material];
      fixture.state.projects = [fixture.project];
      fixture.state.sourceVersions = [];
      const fragment = capture.version.fragments[0]!;
      const cached = { id: 'legacy-automatic-payment', subject: { type: 'material' as const, id: capture.material.id },
        sourceVersionIds: [capture.source.id], fact: { factor: 'R2' as const, state: 'confirmed' as const, verifiedBy: 'deterministic' as const,
          scope: capture.source.scope, criterion: 'literal payment', explanation: 'Stale ingestion cache',
          evidence: [{ evidenceId: fragment.id, sourceVersionId: capture.source.id, start: 0, end: text.length, quote: text }],
          details: { verificationMethod: 'literal_first_party_payment_offer_v1' } } };
      fixture.state.riskFacts = [cached];
      const context = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id }, [capture.source.id]);
      const automatic = context.riskFacts.find(fact => fact.factor === 'R2');
      assert.equal(!!automatic, confirmed, text);
      if (automatic) assert.notEqual(automatic.explanation, cached.fact.explanation, 'Selected evidence replaces the cached automatic fact');
      const human = { ...cached, id: 'human-payment-review', fact: { ...cached.fact, state: 'not_confirmed' as const, verifiedBy: 'human' as const } };
      fixture.state.riskFacts.push(human);
      const reviewed = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id }, [capture.source.id]);
      assert.equal(reviewed.riskFacts.find(fact => fact.factor === 'R2')?.verifiedBy, 'human');
      assert.equal(reviewed.riskFacts.find(fact => fact.factor === 'R2')?.state, 'not_confirmed');
    }
});

test('a verified manual advertisement without an original URL can prove payment, but an unrelated capture cannot', async () => {
  for (const [url, manual, expectedScore] of [
    ['import:manual-payment', true, 25],
    ['import:manual-payment', false, 0],
    ['import:another-material', true, 0],
    ['https://example.test/unrelated-publication', true, 0],
  ] as const) {
    const fixture = advertisementFixture();
    const capture = selectedCapture(fixture, 'manual-payment', {
      sourceId: 'document-import', url, text: 'Первоначальный взнос: 30%.',
      metadata: {}, parserVersion: 'manual-1', fetchedAt: '2026-10-16T09:00:00Z',
    });
    capture.material.url = null;
    fixture.state.sourceVersions = [{
      ...fixture.state.sourceVersions[0]!, id: capture.source.id,
      sourceRecordId: 'manual-payment-record', sourceId: capture.material.sourceId, url,
      rawHash: capture.version.rawHash, significantHash: capture.version.significantHash,
      normalizedHash: capture.version.significantHash, metadata: { manual },
    }];
    fixture.state.materials = [capture.material];
    fixture.state.projects = [fixture.project];
    const context = await contextFromState(fixture.state, { type: 'material', id: capture.material.id });
    assert.equal(scoreRisk(context.riskFacts).score, expectedScore, `${url}, manual=${manual}`);
    for (const fact of context.riskFacts) for (const citation of fact.evidence) {
      const fragment = context.evidence.find(fragment => fragment.id === citation.evidenceId)!;
      assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
    }
  }
});

test('project-media-only binding cannot produce cached or aggregate risk facts but remains readable as a material', async () => {
  const { state, project, material } = advertisementFixture();
  const version = material.versions.find(value => value.id === material.currentVersionId)!;
  version.text = JSON.stringify({ sourceUrl: 'https://example.test/projects/arly', name: project.name, stateText: 'Строящийся' });
  version.fragments[0]!.text = version.text;
  recordOfferFactsInState(state, material);
  assert.equal(state.riskFacts.length, 1);
  material.metadata.projectLocationScope = 'project_media_only';
  version.metadata = { ...version.metadata, projectLocationScope: 'project_media_only' };
  recordOfferFactsInState(state, material);
  assert.deepEqual(state.riskFacts, []);
  assert.equal(mayAnalyzeMaterialVersion(state, material, version), false);
  state.materials = [material]; state.projects = [project];
  const aggregate = await contextFromState(state, { type: 'project', id: project.id });
  assert.deepEqual(aggregate.materials, []);
  assert.deepEqual(aggregate.sourceFacts, []);
  const leaf = await contextFromState(state, { type: 'material', id: material.id });
  assert.equal(leaf.materials.length, 1);
  assert.equal(leaf.sourceVersions[0]!.scope.projectId, null);
  assert.deepEqual(leaf.riskFacts, []);
});
