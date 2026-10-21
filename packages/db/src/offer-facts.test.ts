import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { findDirectHousingOffer, scoreRisk } from '../../analysis-contracts/src/index.js';
import { INSTAGRAM_POST_TYPE, snapshotSourceFacts } from '../../analysis-contracts/src/structured-facts.js';
import type { AnalysisReport, EvidenceFragment, SourceReadingContext } from '../../analysis-contracts/src/types.js';
import type { MaterialCapture, PageReviewResult, SocialPromotionProof } from '../../connectors/src/page-review.js';
import { HomeportalAdapter } from '../../connectors/src/adapters/homeportal.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import type { Material, MaterialLink, Project } from '../../domain/src/index.js';
import { deriveSelectedOfferFactors, recordOfferFactsInState } from './offer-facts.js';
import type { SelectedOfferSource } from './offer-facts.js';
import { demoState } from './state.js';
import type { StoreState } from './state.js';
import { contextFromState, mayAnalyzeMaterialVersion } from './analysis-repository.js';
import { nativeAdPublisherEvidence } from './native-ad-reading.js';
import { krishaHousingPageKind } from '../../analysis-contracts/src/offer-factors.js';
import { normalizeKrishaApartmentSale } from '../../connectors/src/adapters/google-news.js';
import { buildProjectOverviewInput } from './project-overview.js';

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
  material.kind = capture.sourceId.startsWith('homeportal-') || krishaHousingPageKind(capture.url) === 'catalogue' ? 'official_notice' : 'advertisement';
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

function nativeHousingCatalogueCapture(fixture: AdvertisementFixture, id: string, partIds: string[] = [],
  completedParts = false): SelectedOfferSource {
  const url = 'https://korter.kz/жк-fixture-усть-каменогорск';
  const sourceUrl = url;
  const nativeCatalogue = { provider: 'korter', sourceUrl, name: fixture.project.name, developers: [], status: 'Построен',
    ...(completedParts ? { parts: [
      { sourcePartId: 'one', status: 'Построен', provenance: { sourceUrl, locator: 'house-one' } },
      { sourcePartId: 'two', status: 'Построен', provenance: { sourceUrl, locator: 'house-two' } },
    ] } : { parts: [] }), images: [], provenance: { sourceUrl, locator: 'catalogue' } };
  return selectedCapture(fixture, id, { sourceId: 'public-web', url, text: fixture.project.name,
    parserVersion: 'public-web-fixture-1', fetchedAt: '2026-10-16T09:00:00Z', metadata: { nativeCatalogue } }, partIds);
}


/** An independent advertising capture, never an implicit reclassification of the stage catalogue. */
function housingAdCapture(fixture: AdvertisementFixture, partIds: string[] = [], id = 'independent-housing-ad'): SelectedOfferSource {
  return selectedCapture(fixture, id, { sourceId: 'document-import', url: `https://example.test/${id}`,
    text: `Купите квартиру в ЖК ${fixture.project.name}.`, metadata: {}, parserVersion: 'housing-ad-fixture-1',
    fetchedAt: '2026-10-16T09:00:00Z' }, partIds);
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

test('explicit Krisha catalogue payment terms produce R2 without classifying the catalogue as an advertisement', () => {
  const { project } = advertisementFixture();
  const terms = 'При первоначальном взносе от 50% можно зафиксировать квартиру и её стоимость, а оставшуюся сумму не оплачивать ежемесячно — после сдачи объекта оформить ипотеку на остаток платежа.';
  const text = JSON.stringify({ name: project.name, stateText: 'Строящийся', paymentOffer: { quote: terms } });
  const selected = selectedCapture({ ...advertisementFixture(), project }, 'krisha-catalogue-payment', {
    sourceId: 'krisha-projects', url: 'https://krisha.kz/complex/show/ust-kamenogorsk/easton/',
    text, parserVersion: 'krisha-native-fixture-1', fetchedAt: '2026-10-21T03:00:00Z',
    metadata: { publicTextOnly: true, sourceReported: { stateText: 'Строящийся' } },
  });
  const input = selectedInput(project, [selected]);
  const facts = deriveSelectedOfferFactors(input);
  assert.deepEqual(facts.map(fact => fact.factor), ['R2']);
  assert.equal(selected.material.kind, 'official_notice');
  assert.equal(facts[0]!.details?.verificationMethod, 'selected_native_catalogue_payment_terms_v1');
  assert.equal(facts[0]!.details?.materialVersionId, selected.version.id);
  assert.equal(facts[0]!.details?.sourceVersionId, selected.source.id);
  assert.ok(facts[0]!.evidence.some(citation => citation.quote.includes(terms)));
});

test('explicit catalogue payment terms do not override a commissioned native stage', () => {
  const { project } = advertisementFixture();
  const terms = 'При первоначальном взносе от 50% можно зафиксировать квартиру, а остаток оформить ипотекой.';
  const selected = selectedCapture({ ...advertisementFixture(), project }, 'krisha-catalogue-commissioned', {
    sourceId: 'krisha-projects', url: 'https://krisha.kz/complex/show/ust-kamenogorsk/easton/',
    text: JSON.stringify({ name: project.name, stateText: 'Сдан в эксплуатацию', paymentOffer: { quote: terms } }),
    parserVersion: 'krisha-native-fixture-1', fetchedAt: '2026-10-21T03:00:00Z',
    metadata: { publicTextOnly: true, sourceReported: { stateText: 'Сдан в эксплуатацию' } },
  });
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(project, [selected])), []);
});
function retainedSocialAd(fixture: AdvertisementFixture, text: string, statementText: string, statementStart: number): SelectedOfferSource {
  const url = 'https://www.instagram.com/reel/AbCdE123456/';
  const selected = selectedCapture(fixture, 'selected-social-ad', { sourceId: 'instagram', url, text,
    metadata: {}, parserVersion: 'instagram-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
  const evidence = { kind: 'block' as const, index: 0, start: statementStart, end: statementStart + statementText.length, quote: statementText };
  const capture: MaterialCapture = {
    captureHash: 'a'.repeat(64), parserVersion: 'fixture',
    origin: { sourceUrl: url, requestedUrl: url, rawHash: selected.version.rawHash, contentType: INSTAGRAM_POST_TYPE, textOrigin: 'api' },
    text, blocks: [{ index: 0, start: 0, end: text.length, locator: 'tool:gallery-dl:description', page: null, group: 'post', kind: 'caption' }],
    metadata: [{ index: 0, key: 'post:uploader', rawValue: 'an.groups', locator: 'tool:gallery-dl:uploader' }],
    links: [], images: [], attachments: [],
    completeness: { text: 'complete', links: 'complete', images: 'complete', attachments: 'complete', missingPages: [], limitations: [] },
  };
  const review: PageReviewResult = {
    status: 'reviewed', reason: null,
    material: { kind: 'social_media_post', subtype: 'construction_progress', title: null, language: 'ru', summary: text, publisher: null, authors: [] },
    contentGroups: [{ label: 'Ход строительства', role: 'project_presentation', blockIndices: [0] }],
    entities: [{ index: 0, kind: 'project', name: fixture.project.name, identifiers: [], city: fixture.project.city,
      address: fixture.project.address, evidence: [{ kind: 'block', index: 0, start: 0, end: text.length, quote: text }] }],
    mentions: [], dates: [], statements: [{ index: 0, kind: 'status', text: statementText, subjectEntityIndices: [0], objectEntityIndices: [],
      attributedToEntityIndex: null, dateIndices: [], evidence: [evidence] }],
    links: [], images: [], attachments: [], unknowns: [],
    coverage: { blocks: [{ index: 0, status: 'processed', reason: null }], unprocessedLinkIndices: [], unprocessedImageIndices: [],
      unprocessedAttachmentIndices: [], limitations: [] },
    contractVersion: 'fixture', captureHash: capture.captureHash, modelRequested: 'fixture', modelObserved: 'fixture',
    parsedAt: '2026-10-16T00:00:00.000Z', instructionFingerprint: 'fixture',
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0, accounting: 'provider' },
  };
  const proof: SocialPromotionProof = {
    version: 1, captureHash: capture.captureHash, rawHash: selected.version.rawHash,
    scope: { projectId: fixture.project.id, partIds: [] }, profileUrl: 'https://www.instagram.com/an.groups/',
    account: { subject: { type: 'project', id: fixture.project.id }, sourceVersionId: 'developer-homepage-v1', rawHash: 'b'.repeat(64),
      provenance: { sourceUrl: 'https://an-groups.example/', locator: 'html:a:1', quote: 'https://www.instagram.com/an.groups/' } },
    publisher: { sourceUrl: url, locator: 'tool:gallery-dl:uploader', quote: 'an.groups' },
    promotion: { kind: 'promotion', evidence: [{ kind: 'block', index: 0, start: 0, end: text.length, quote: text }] },
    projectEvidence: [{ kind: 'block', index: 0, start: text.indexOf(fixture.project.name), end: text.indexOf(fixture.project.name) + fixture.project.name.length,
      quote: fixture.project.name }],
  };
  selected.version.metadata = { socialPromotionProof: proof };
  selected.socialReview = { capture, review };
  return selected;
}

test('same-project promoted social status confirms R3 from ongoing construction but not completion-only status', () => {
  const fixture = advertisementFixture();
  fixture.project.stage = 'unknown';
  fixture.project.parts.forEach(part => { part.stage = 'unknown'; });
  const active = 'В 4 блоке II очереди устанавливаются окна.';
  const ongoing = retainedSocialAd(fixture, `Ход строительства ${fixture.project.name}. ${active}`, active,
    `Ход строительства ${fixture.project.name}. `.length);
  const facts = deriveSelectedOfferFactors(selectedInput(fixture.project, [ongoing]));
  assert.deepEqual(facts.map(fact => fact.factor), ['R3']);
  const citation = facts[0]!.evidence[0]!;
  const fragment = ongoing.version.fragments.find(candidate => candidate.id === citation.evidenceId)!;
  assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
  const completed = 'В третьем блоке первой очереди работы завершены.';
  const completedOnly = retainedSocialAd(fixture, `${fixture.project.name}. ${completed}`, completed, `${fixture.project.name}. `.length);
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [completedOnly])), []);
  const nounOnly = retainedSocialAd(fixture, `Ход строительства ${fixture.project.name} завершено.`,
    `Ход строительства ${fixture.project.name} завершено.`, 0);
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [nounOnly])), []);
  const wrongProject = retainedSocialAd(fixture, `Ход строительства ${fixture.project.name}. ${active}`, active,
    `Ход строительства ${fixture.project.name}. `.length);
  const wrongProof = wrongProject.version.metadata!.socialPromotionProof as SocialPromotionProof;
  wrongProject.version.metadata!.socialPromotionProof = { ...wrongProof, scope: { ...wrongProof.scope, projectId: 'another-project' } };
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [wrongProject])), []);
});

test('project risk uses exact retained metadata-only R3 evidence without adding it to public analysis context', async () => {
  const fixture = advertisementFixture();
  const construction = nativeStageCapture(fixture, 'retained-metadata-construction', 'Строящийся');
  construction.material.rights = 'metadata_only';
  construction.version.fragments.forEach(fragment => { fragment.public = false; });
  const ad = housingAdCapture(fixture);
  fixture.state.materials = [ad.material, construction.material];
  fixture.state.projects = [fixture.project];
  fixture.state.sourceVersions = [];

  const context = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id });
  assert.equal(context.sourceVersions.some(source => source.id === construction.source.id), false);
  const fact = context.riskFacts.find(candidate => candidate.factor === 'R3');
  assert.ok(fact);
  const privateEvidence = construction.version.fragments[0]!;
  const citation = fact.evidence.find(evidence => evidence.evidenceId === privateEvidence.id);
  assert.ok(citation);
  assert.equal(context.evidence.some(fragment => fragment.id === privateEvidence.id), false);
  assert.equal(privateEvidence.public, false);
  assert.equal(privateEvidence.text.slice(citation.start, citation.end), citation.quote);
});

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
    assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [official, ad, housingAdCapture(fixture)])), []);
    assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [ad, housingAdCapture(fixture)])), [], 'No record is not an empty record field');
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
    const ad = housingAdCapture(fixture);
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
    const facts = deriveSelectedOfferFactors(selectedInput(fixture.project, [official, ad, housingAdCapture(fixture, parts(adScope))]));
    assert.equal(facts.some(fact => fact.factor === 'R3'), expected);
  });
});

test('6069 treats retained completed catalogues as source claims with project and part scope', async () => {
  const fixture = advertisementFixture();
  const official = await officialCapture(fixture, { act_date: '' });
  const wholeCatalogue = nativeHousingCatalogueCapture(fixture, 'completed-whole', [], true);
  const wholeAd = housingAdCapture(fixture);
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [official, wholeCatalogue, wholeAd])), [],
    'The current project-level catalogue status covers a project-wide ad without requiring address equality');
  const partialInventory = nativeHousingCatalogueCapture(fixture, 'partial-inventory', [], true);
  delete (partialInventory.version.metadata!.nativeCatalogue as Record<string, unknown>).status;
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [official, partialInventory, wholeAd])).some(fact => fact.factor === 'R3'), true,
  'A list of completed parts without a whole-project status is not evidence that the inventory is complete');
  const krishaCompleted = nativeStageCapture(fixture, 'completed-krisha', 'Сдан в эксплуатацию');
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [official, krishaCompleted, wholeCatalogue, wholeAd])), [],
  'Independent current Krisha/Korter completion claims suppress R3 despite an empty Homeportal date');

  const partA = fixture.project.parts[0]!.id, partB = fixture.project.parts[1]!.id;
  const scopedOfficial = await officialCapture(fixture, { act_date: '' }, {}, [partA]);
  const scopedCatalogue = nativeHousingCatalogueCapture(fixture, 'completed-part-a', [partA]);
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [scopedOfficial, scopedCatalogue, housingAdCapture(fixture, [partA])])), []);
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [scopedOfficial, scopedCatalogue, housingAdCapture(fixture, [partB])])).some(fact => fact.factor === 'R3'), false,
  'A completion claim scoped to another part does not inherit onto this advertisement');
});


test('part commissioning suppresses only matching building risk in a mixed catalogue', () => {
  const fixture = advertisementFixture();
  const catalogue = nativeHousingCatalogueCapture(fixture, 'mixed-parts', [], true);
  const metadata = catalogue.version.metadata!.nativeCatalogue as Record<string, unknown>;
  delete metadata.status;
  const partRows = metadata.parts as { sourcePartId: string; status: string; provenance: { sourceUrl: string; locator: string } }[];
  const url = catalogue.source.sourceUrl!;
  const partIds = partRows.map(part => `${fixture.project.id}-part-${createHash('sha256')
    .update(`korter:${part.sourcePartId}`).digest('hex').slice(0, 16)}`);
  fixture.project.parts.push(...partIds.map((id, index) => ({ id, name: `Дом ${index + 1}`, stage: 'unknown' as const,
    deadlines: [], bases: [], geometries: [] })));
  const constructionId = `${fixture.project.id}-part-${createHash('sha256').update('korter:building-84').digest('hex').slice(0, 16)}`;
  fixture.project.parts.push({ id: constructionId, name: 'Есенберлина, 84', stage: 'unknown', deadlines: [], bases: [], geometries: [] });
  partRows[0]!.status = 'Сдан';
  partRows[1]!.status = 'Сдан';
  partRows.push({ sourcePartId: 'building-84', status: 'Строится', provenance: { sourceUrl: url, locator: 'house-84' } });

  const construction = nativeStageCapture(fixture, 'construction-in-84', 'Строящийся', [constructionId]);
  const completedPartAd = housingAdCapture(fixture, [partIds[0]!], 'completed-part-ad');
  const constructionAd = housingAdCapture(fixture, [constructionId], 'construction-part-ad');
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [catalogue, construction, completedPartAd])).some(fact => fact.factor === 'R3'), false);
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [catalogue, construction, constructionAd])).some(fact => fact.factor === 'R3'), true);
  const scopedCatalogue = structuredClone(catalogue);
  scopedCatalogue.source.scope.partIds = [partIds[0]!];
  scopedCatalogue.material.links[0]!.partIds = [partIds[0]!];
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [scopedCatalogue, construction, constructionAd])).some(fact => fact.factor === 'R3'), true);
  const projectWideConstruction = nativeStageCapture(fixture, 'project-wide-construction', 'Строящийся');
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [catalogue, projectWideConstruction, housingAdCapture(fixture, [], 'unscoped-ad')])).some(fact => fact.factor === 'R3'), true);
});
test('6069 keeps catalogue disagreement and ignores stale completed versions', async () => {
  const fixture = advertisementFixture();
  const official = await officialCapture(fixture, { act_date: '' });
  const construction = nativeStageCapture(fixture, 'construction-claim', 'Строящийся');
  const completed = nativeHousingCatalogueCapture(fixture, 'completed-catalogue', [], true);
  const disagreement = deriveSelectedOfferFactors(selectedInput(fixture.project, [official, construction, completed, housingAdCapture(fixture)]));
  assert.equal(disagreement.some(fact => fact.factor === 'R3' && fact.details?.projectStage === 'construction'), true);
  assert.equal(disagreement.some(fact => fact.details?.verificationMethod === 'selected_khc_missing_actual_completion_6069'), false);

  const stale = nativeHousingCatalogueCapture(fixture, 'stale-completed-catalogue', [], true);
  stale.material.currentVersionId = 'newer-version';
  const current = deriveSelectedOfferFactors(selectedInput(fixture.project, [official, stale, housingAdCapture(fixture)]));
  assert.equal(current.some(fact => fact.details?.verificationMethod === 'selected_khc_missing_actual_completion_6069'), true);
});

test('6069 keeps one R3 weight for multiple independent ads and prefers its service interpretation over the native catalogue stage', async () => {
  const fixture = advertisementFixture();
  const official = await officialCapture(fixture, { act_date: '' });
  const first = housingAdCapture(fixture, [], 'selected-ad-A');
  const second = housingAdCapture(fixture, [], 'selected-ad-B');
  const catalogue = nativeStageCapture(fixture, 'selected-native-stage', 'Строящийся');
  const facts = deriveSelectedOfferFactors(selectedInput(fixture.project, [first, second, official, catalogue]));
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
    const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, official, housingAdCapture(fixture)]));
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
    const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, retainedCapture, housingAdCapture(fixture)]));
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
      const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, commissioned, housingAdCapture(fixture, partIds)]));
      assert.equal(factors.some(fact => fact.factor === 'R3'), scope !== 'A');
    });
  }
  const fixture = advertisementFixture();
  const parts = fixture.project.parts.map(part => part.id);
  const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся', parts);
  const both = nativeStageCapture(fixture, 'selected-both', 'Сдан в эксплуатацию', parts);
  const whole = await officialCapture(fixture, { act_number: 'Акт всего объекта', act_date: '2020-01-02' });
  for (const proof of [both, whole]) assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, proof, housingAdCapture(fixture, parts)]))
    .some(fact => fact.factor === 'R3'), false, 'Both explicit parts or whole-project proof cover the part-scoped advertisement');
  const commissionedA = nativeStageCapture(fixture, 'selected-A', 'Сдан в эксплуатацию', [parts[0]!]);
  const commissionedB = await officialCapture(fixture, { act_number: 'Акт Б', act_date: '2020-01-02' }, {}, [parts[1]!]);
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project, [construction, commissionedA, commissionedB, housingAdCapture(fixture, parts)]))
    .some(fact => fact.factor === 'R3'), false, 'Independent selected proofs for A and B jointly cover an explicit A+B advertisement');
  const wholeAdvertisement = nativeStageCapture(fixture, 'selected-whole-construction', 'Строящийся');
  assert.equal(deriveSelectedOfferFactors(selectedInput(fixture.project, [wholeAdvertisement, commissionedA, commissionedB, housingAdCapture(fixture)]))
    .some(fact => fact.factor === 'R3'), true, 'Even every currently known part does not replace a whole-project commissioning proof');
});

test('selected R3 ignores later mutable project and part stages but still requires a quoted native claim', () => {
  for (const partScoped of [false, true]) {
    const fixture = advertisementFixture();
    const construction = nativeStageCapture(fixture, 'selected-construction', 'Строящийся',
      partScoped ? [fixture.project.parts[0]!.id] : []);
    const input = selectedInput(fixture.project, [construction, housingAdCapture(fixture, construction.source.scope.partIds)]);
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
      const input = selectedInput(fixture.project, [construction, official, housingAdCapture(fixture)]);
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
test('selected negative booking claims do not add R2, while separate affirmative payment terms do', () => {
  const fixture = advertisementFixture();
  const cases = [
    ['Платная бронь отсутствует.', false],
    ['Ақылы бронь жоқ.', false],
    ['Бронь бесплатная, ақылы бронь емес.', false],
    ['Бронь бесплатная, первоначальный взнос 30%.', true],
    ['Покупатель внес первоначальный взнос 20%, но внесите первоначальный взнос 30%.', true],
  ] as const;
  for (const [text, paymentConfirmed] of cases) {
    const capture = selectedCapture(fixture, `payment-${paymentConfirmed}`, { sourceId: 'meta-ads',
      url: 'https://www.facebook.com/ads/library/?id=123456&country=KZ', text, metadata: {},
      parserVersion: 'meta-ads-negation-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
    const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [capture]));
    assert.equal(factors.some(fact => fact.factor === 'R2'), paymentConfirmed, text);
    assert.equal(scoreRisk(factors).score, paymentConfirmed ? 25 : 0, text);
    const payment = factors.find(fact => fact.factor === 'R2');
    if (paymentConfirmed) {
      const evidence = payment!.evidence[0]!;
      assert.equal(text.slice(evidence.start, evidence.end), evidence.quote);
      assert.match(evidence.quote, /(?:взнос|жарна)/iu);
    }
  }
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

test('6104 a native apartment sale produces only R2 from its bound public source, never a payment fact or catalogue R3', async () => {
  const fixture = advertisementFixture();
  fixture.project.stage = 'unknown';
  const url = 'https://krisha.kz/a/show/888888';
  const native = { id: 888888, sectionAlias: 'prodazha', categoryAlias: 'kvartiry', storage: 'live', hasPrice: true, price: 30000000 };
  const fetched = {
    access: { status: 'available' as const, checkedAt: '2026-10-16T09:00:00Z', message: 'Offline native capture' },
    record: { externalId: '888888', url, data: { target: { projectId: fixture.project.id, projectName: fixture.project.name, city: fixture.project.city, address: fixture.project.address } } },
    document: { url, requestedUrl: url, contentType: 'text/html', fetchedAt: '2026-10-16T09:00:00Z', status: 200, headers: {},
      body: Buffer.from(`<html><script>window.data=${JSON.stringify({ advert: native })};</script><h1>Продажа квартиры</h1><div class="offer__short-description">${fixture.project.city}, ${fixture.project.address}</div><div class="offer__price">30 000 000 ₸</div></html>`) },
  };
  const normalized = normalizeKrishaApartmentSale(fetched, 'krisha-projects')!;
  assert.equal(normalized.identity?.status, 'matched', 'Native offer still needs exact project/address identity');
  const projection = normalized.metadata.publicProjection as { text: string };
  const capture = selectedCapture(fixture, 'native-sale', { ...normalized, text: projection.text });
  const uncommissioned = await officialCapture(fixture, { act_date: '' });
  const factors = deriveSelectedOfferFactors(selectedInput(fixture.project, [uncommissioned, capture]));
  assert.deepEqual(factors.map(factor => factor.factor), ['R2']);
  assert.match(factors[0]!.explanation, /предложение продажи, не подтверждение внесения или получения денег/u);
  assert.equal(factors[0]!.details?.nativeId, '888888');
  assert.equal(factors[0]!.evidence[0]?.quote, url);
  const commissioned = nativeStageCapture(fixture, 'commissioned-sale-project', 'Сдан в эксплуатацию');
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [commissioned, capture])), [],
    'A current completion claim in the same scope blocks this native Krisha R2');
  const partA = fixture.project.parts[0]!.id, partB = fixture.project.parts[1]!.id;
  const partSale = structuredClone(capture);
  partSale.material.links[0]!.partIds = [partA];
  partSale.source.scope.partIds = [partA];
  const scopedFallback = await officialCapture(fixture, { act_date: '' }, {}, [partA]);
  const otherPartCompleted = nativeStageCapture(fixture, 'completed-other-sale-part', 'Сдан в эксплуатацию', [partB]);
  assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project,
    [scopedFallback, otherPartCompleted, partSale])).map(factor => factor.factor), ['R2'],
  'Completion of another part does not block an otherwise supported sale R2');
  const reportSource = selectedCapture(fixture, 'commissioning-report-source', { sourceId: 'public-web',
    url: 'https://example.com/commissioning-report', text: 'The project was commissioned.',
    metadata: {}, parserVersion: 'public-report-fixture', fetchedAt: '2026-10-16T09:00:00Z' });
  const citationFor = (source: SelectedOfferSource) => {
    const fragment = source.version.fragments[0]!;
    return { evidenceId: fragment.id, sourceVersionId: source.source.id, quote: fragment.text, start: 0, end: fragment.text.length };
  };
  const citation = citationFor(reportSource);
  const reportInput = { ...selectedInput(fixture.project, [uncommissioned, reportSource, capture]), materialReports: [] as AnalysisReport[] };
  const selectReportSources = (selected: SelectedOfferSource[]) => {
    const materialReports = reportInput.materialReports;
    Object.assign(reportInput, selectedInput(fixture.project, selected), { materialReports });
  };
  const assertNoR2 = (message: string) =>
    assert.equal(deriveSelectedOfferFactors(reportInput).some(factor => factor.factor === 'R2'), false, message);
  const assertHasR2 = (message: string) =>
    assert.equal(deriveSelectedOfferFactors(reportInput).some(factor => factor.factor === 'R2'), true, message);
  const commissioningReport = (source: SelectedOfferSource,
    scope: { projectId: string; partIds: string[]; companyBins: string[] } = { projectId: fixture.project.id, partIds: [], companyBins: [] },
    evidence = [citationFor(source)], temporal: 'current_at_source_date' | 'historical' | 'uncertain' = 'current_at_source_date') => ({
    subject: { type: 'material', id: source.material.id }, source_versions: [source.source.id],
    findings: [{ id: 'commissioning-counterclaim', type: 'author_claim', subject: { type: 'material', id: source.material.id },
      scope, constructionObservation: { state: 'commissioned', temporal, extent: scope.partIds.length ? 'part_set' : 'whole_project',
        materialityBasis: 'explicit commissioning claim' }, evidence }],
  } as unknown as AnalysisReport);
  reportInput.materialReports = [commissioningReport(reportSource)];
  assertNoR2('An exact admitted commissioning counterclaim blocks sale R2 even without a publication date');
  const unqualifiedReport = commissioningReport(reportSource);
  unqualifiedReport.findings[0]!.constructionObservation!.extent = 'unqualified';
  reportInput.materialReports = [unqualifiedReport];
  assertNoR2('An explicit commissioning claim with unresolved extent prevents a confirmed R2 without promoting project stage');
  for (const temporal of ['historical', 'uncertain'] as const) {
    reportInput.materialReports = [commissioningReport(reportSource, undefined, [citation], temporal)];
    assertHasR2(`${temporal} commissioning is not a current counterclaim`);
  }
  reportInput.materialReports = [commissioningReport(reportSource, undefined, [{ ...citation, sourceVersionId: 'foreign-source' }])];
  assertHasR2('A foreign citation is not counterevidence');
  const partReportSource = selectedCapture(fixture, 'commissioning-part-report-source', { sourceId: 'public-web',
    url: 'https://example.com/commissioning-part-report', text: 'Part A was commissioned.',
    metadata: {}, parserVersion: 'public-report-fixture', fetchedAt: '2026-10-16T09:00:00Z' }, [partA]);
  const partCommissioned = commissioningReport(partReportSource, { projectId: fixture.project.id, partIds: [partA], companyBins: [] });
  selectReportSources([uncommissioned, partReportSource, capture]);
  reportInput.materialReports = [partCommissioned];
  assertNoR2('A root-only sale overlapping a commissioned part remains unresolved rather than being assigned to an unfinished part');
  const partABSale = structuredClone(capture);
  partABSale.material.links[0]!.partIds = [partA, partB];
  partABSale.source.scope.partIds = [partA, partB];
  const unfinishedAB = await officialCapture(fixture, { act_date: '' }, {}, [partA, partB]);
  selectReportSources([unfinishedAB, partReportSource, partABSale]);
  assertNoR2('An A+B sale overlapping commissioned part A remains unresolved');
  const disjointPartSale = structuredClone(capture);
  disjointPartSale.material.links[0]!.partIds = [partB];
  disjointPartSale.source.scope.partIds = [partB];
  const unfinishedB = await officialCapture(fixture, { act_date: '' }, {}, [partB]);
  selectReportSources([unfinishedB, partReportSource, capture, disjointPartSale]);
  reportInput.materialReports = [partCommissioned];
  assertHasR2('Commissioning part A does not block a verified unfinished sale in disjoint part B');
  selectReportSources([uncommissioned, partReportSource, capture]);
  reportInput.materialReports = [commissioningReport(partReportSource)];
  assertHasR2('A project-wide report claim cannot survive rebinding its cited source to one part');
  const unlinkedReportSource = structuredClone(partReportSource);
  unlinkedReportSource.source.identityStatus = 'uncertain';
  selectReportSources([uncommissioned, unlinkedReportSource, capture]);
  reportInput.materialReports = [partCommissioned];
  assertHasR2('An unadmitted report source cannot countermand the sale');
  selectReportSources([uncommissioned, partReportSource, capture]);
  reportInput.materialReports = [commissioningReport(partReportSource)];
  reportInput.materialReports[0]!.subject = { type: 'material', id: fixture.material.id };
  assertHasR2('A report not bound to an admitted source material is not counterevidence');
  for (const invalid of ['inactive', 'rental', 'foreign-id', 'foreign-provenance', 'unconfirmed', 'foreign-version', 'private-fragment'] as const) {
    const rejected = structuredClone(capture);
    const sale = rejected.version.metadata!.krishaSale as Record<string, unknown>;
    if (invalid === 'inactive') sale.active = false;
    if (invalid === 'rental') sale.section = 'arenda';
    if (invalid === 'foreign-id') sale.nativeId = '999999';
    if (invalid === 'foreign-provenance') {
      const listing = rejected.version.metadata!.saleListing;
      assert.ok(listing && typeof listing === 'object' && 'provenance' in listing && Array.isArray(listing.provenance));
      const entry = listing.provenance[0];
      assert.ok(entry && typeof entry === 'object' && 'sourceUrl' in entry);
      entry.sourceUrl = 'https://krisha.kz/a/show/999999';
    }
    if (invalid === 'unconfirmed') rejected.material.links[0]!.confirmed = false;
    if (invalid === 'foreign-version') rejected.source.id = 'not-the-selected-source-version';
    if (invalid === 'private-fragment') rejected.version.fragments[0]!.public = false;
    assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, [uncommissioned, rejected])), [], invalid);
  }
  const rental = { ...fetched, document: { ...fetched.document, body: Buffer.from(`<script>window.data=${JSON.stringify({ advert: { ...native, sectionAlias: 'arenda' } })};</script>`) } };
  assert.equal(normalizeKrishaApartmentSale(rental, 'krisha-projects'), undefined, 'A rental does not enter the native sale contract');
});


test('ready Korter houses block ambiguous Krisha sale R2 but leave a distinct construction phase eligible', () => {
  const fixture = advertisementFixture();
  const sourceUrl = 'https://korter.kz/жк-fixture-усть-каменогорск';
  const houseIds = ['44176', '44597', '44598'].map(sourcePartId => `${fixture.project.id}-part-${createHash('sha256')
    .update(`korter:${sourcePartId}`).digest('hex').slice(0, 16)}`);
  fixture.project.parts.push(...houseIds.map((id, index) => ({ id, name: `Дом ${index + 1}`, stage: 'unknown' as const,
    deadlines: [], bases: [], geometries: [] })));
  const catalogue = nativeHousingCatalogueCapture(fixture, 'ready-korter-houses');
  const nativeCatalogue = catalogue.version.metadata!.nativeCatalogue as Record<string, unknown>;
  nativeCatalogue.status = 'ready';
  nativeCatalogue.parts = ['44176', '44597', '44598'].map(sourcePartId => ({
    sourcePartId,
    status: 'ready',
    provenance: { sourceUrl, locator: `house-${sourcePartId}` },
    statusProvenance: { sourceUrl, locator: `house-${sourcePartId}.constructionStatus`, quote: 'ready' },
  }));
  const url = 'https://krisha.kz/a/show/888888';
  const native = { id: 888888, sectionAlias: 'prodazha', categoryAlias: 'kvartiry', storage: 'live', hasPrice: true, price: 30000000 };
  const fetched = {
    access: { status: 'available' as const, checkedAt: '2026-10-16T09:00:00Z', message: 'Offline native capture' },
    record: { externalId: '888888', url, data: { target: { projectId: fixture.project.id, projectName: fixture.project.name,
      city: fixture.project.city, address: fixture.project.address } } },
    document: { url, requestedUrl: url, contentType: 'text/html', fetchedAt: '2026-10-16T09:00:00Z', status: 200, headers: {},
      body: Buffer.from(`<html><script>window.data=${JSON.stringify({ advert: native })};</script><h1>Продажа квартиры</h1><div class="offer__short-description">${fixture.project.city}, ${fixture.project.address}</div><div class="offer__price">30 000 000 ₸</div></html>`) },
  };
  const normalized = normalizeKrishaApartmentSale(fetched, 'krisha-projects')!;
  const listingProjection = normalized.metadata.publicProjection as { text: string };
  const listing = selectedCapture(fixture, 'ready-korter-ambiguous-sale', { ...normalized, text: listingProjection.text });
  const construction = nativeStageCapture(fixture, 'krisha-construction-whole', 'Строящийся');
  const ambiguous = deriveSelectedOfferFactors(selectedInput(fixture.project, [catalogue, construction, listing]));
  assert.deepEqual(ambiguous.map(factor => factor.factor), ['R3'],
    'The ambiguous ready-house sale adds no R2; independent construction advertising remains intact');
  assert.equal(scoreRisk(ambiguous).score, 10, 'Only the independently supported R3 contributes to the score');

  const unrelatedId = `${fixture.project.id}-part-unrelated-phase`;
  fixture.project.parts.push({ id: unrelatedId, name: 'Не завершённая очередь', stage: 'unknown', deadlines: [], bases: [], geometries: [] });
  const scopedListing = structuredClone(listing);
  scopedListing.material.links[0]!.partIds = [unrelatedId];
  scopedListing.source.scope.partIds = [unrelatedId];
  const phaseConstruction = nativeStageCapture(fixture, 'krisha-construction-unrelated-phase', 'Строящийся', [unrelatedId]);
  const phaseFactors = deriveSelectedOfferFactors(selectedInput(fixture.project, [catalogue, phaseConstruction, scopedListing]));
  assert.deepEqual(phaseFactors.map(factor => factor.factor), ['R2']);
  assert.equal(scoreRisk(phaseFactors).score, 25, 'A directly scoped, still-construction phase retains valid sale R2');
});

test('6104 current recalculation excludes old catalogue R2/R3 interpretations without rewriting stored facts or snapshots', async () => {
  for (const verifiedBy of ['deterministic', 'human'] as const) for (const mixed of ['none', 'official-stage', 'unrelated-news'] as const) {
    const fixture = advertisementFixture();
    const catalogue = nativeStageCapture(fixture, 'legacy-catalogue', 'Строящийся');
    catalogue.material.kind = 'advertisement'; // Exact legacy persisted classification, deliberately not migrated in place.
    const additional = mixed === 'none' ? null : mixed === 'official-stage' ? await officialCapture(fixture, { act_date: '' }) :
      selectedCapture(fixture, 'unrelated-news', { sourceId: 'google-news', url: 'https://example.test/news',
        text: 'Новость об объекте, не рекламное предложение.', metadata: {}, parserVersion: 'news-fixture-1', fetchedAt: catalogue.version.fetchedAt });
    if (additional && mixed === 'unrelated-news') { additional.material.kind = 'news'; additional.source.kind = 'news'; }
    const captures = additional ? [catalogue, additional] : [catalogue];
    fixture.state.materials = captures.map(capture => capture.material);
    fixture.state.projects = [fixture.project];
    fixture.state.sourceVersions = [];
    const fragment = catalogue.version.fragments[0]!;
    fixture.state.riskFacts = (['R2', 'R3'] as const).map(factor => ({
      id: `legacy-catalogue-${factor}`, subject: { type: 'material', id: catalogue.material.id }, sourceVersionIds: [catalogue.source.id],
      fact: { factor, state: 'confirmed', verifiedBy, criterion: 'Old catalogue interpretation', scope: catalogue.source.scope,
        explanation: 'Historical interpretation', evidence: [{ evidenceId: fragment.id, sourceVersionId: catalogue.source.id,
          quote: fragment.text, start: 0, end: fragment.text.length }] },
    }));
    if (additional) for (const row of fixture.state.riskFacts) {
      const extra = additional.version.fragments[0]!;
      row.sourceVersionIds.push(additional.source.id);
      row.fact.evidence.push({ evidenceId: extra.id, sourceVersionId: additional.source.id, quote: extra.text, start: 0, end: extra.text.length });
    }
    const requested = captures.map(capture => capture.source.id);
    const before = structuredClone(fixture.state.riskFacts);
    const context = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id }, requested);
    assert.deepEqual(context.riskFacts.filter(fact => fact.factor === 'R2' || fact.factor === 'R3'), []);
    assert.equal(context.materials.find(material => material.id === catalogue.material.id)?.kind, 'official_notice');
    assert.deepEqual(fixture.state.riskFacts, before, 'Old facts remain available as historical records');
    assert.equal(catalogue.material.kind, 'advertisement', 'Read projection must not rewrite the legacy stored material');
    assert.deepEqual(deriveSelectedOfferFactors(selectedInput(fixture.project, captures)), []);
    if (verifiedBy === 'human') {
      for (const row of fixture.state.riskFacts) row.fact.state = 'not_confirmed';
      const negative = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id }, requested);
      assert.deepEqual(negative.riskFacts.filter(fact => fact.factor === 'R2' || fact.factor === 'R3').map(fact => fact.state),
        ['not_confirmed', 'not_confirmed'], 'An explicit negative human decision remains negative');
    }
  }
});

function microAdvertisingClassification(selected: SelectedOfferSource): NonNullable<Parameters<typeof deriveSelectedOfferFactors>[0]['advertisingFacts']>[number] {
  const fragment = selected.version.fragments[0]!;
  return { factor: 'R3', state: 'confirmed', criterion: 'construction_advertising', verifiedBy: 'deterministic',
    scope: { ...selected.source.scope }, explanation: 'Exact retained advertising classification; stage must be re-derived.',
    evidence: [{ evidenceId: fragment.id, sourceVersionId: selected.source.id, quote: fragment.text, start: 0, end: fragment.text.length }],
    details: { verificationMethod: 'micro_selected_advertising_stage_v1', advertisingClaim: {
      materialId: selected.material.id, materialVersionId: selected.version.id, sourceVersionId: selected.source.id, rawHash: selected.version.rawHash,
    } } };
}

test('micro advertising classification re-derives R3 from separate native stage without publishing private captions', () => {
  const fixture = advertisementFixture();
  const ad = housingAdCapture(fixture);
  ad.material.kind = ad.source.kind = 'official_notice';
  ad.material.rights = 'metadata_only';
  ad.version.fragments.forEach(fragment => { fragment.public = false; });
  const stage = nativeStageCapture(fixture, 'micro-stage', 'Строящийся');
  const input = selectedInput(fixture.project, [stage, ad]);
  const classification = microAdvertisingClassification(ad);
  ad.material.metadata = { ...ad.material.metadata, ...classification.details };
  assert.deepEqual(deriveSelectedOfferFactors(input), [], 'Untrusted source metadata cannot promote an advertisement');
  const facts = deriveSelectedOfferFactors({ ...input, advertisingFacts: [classification] });
  assert.deepEqual(facts.map(fact => fact.factor), ['R3']);
  assert.equal(scoreRisk(facts).score, 10);
  assert.deepEqual(new Set(facts[0]!.evidence.map(citation => citation.sourceVersionId)), new Set([ad.source.id, stage.source.id]));
  for (const citation of facts[0]!.evidence) {
    const fragment = input.evidence.find(fragment => fragment.id === citation.evidenceId)!;
    assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
  }
  assert.equal(ad.material.kind, 'official_notice');
  assert.equal(ad.material.rights, 'metadata_only');
  assert.ok(ad.version.fragments.every(fragment => !fragment.public));
});

test('micro advertising classification cannot outlive its exact capture, verified scope or current extraction', () => {
  const fixture = advertisementFixture();
  const ad = housingAdCapture(fixture);
  ad.material.kind = ad.source.kind = 'official_notice';
  const stage = nativeStageCapture(fixture, 'micro-current-stage', 'Строящийся');
  for (const key of ['materialId', 'materialVersionId', 'sourceVersionId', 'rawHash'] as const) {
    const classification = microAdvertisingClassification(ad);
    (classification.details!.advertisingClaim as Record<string, unknown>)[key] = 'not-the-classified-capture';
    assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [stage, ad]), advertisingFacts: [classification] }), [], key);
  }
  const classification = microAdvertisingClassification(ad);
  for (const scope of [{ ...classification.scope, projectId: 'other-project' },
    { ...classification.scope, partIds: [fixture.project.parts[0]!.id] }]) {
    assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [stage, ad]),
      advertisingFacts: [{ ...classification, scope }] }), []);
  }
  const forgedQuote = structuredClone(classification);
  forgedQuote.evidence[0]!.quote = 'Not present in the retained capture';
  assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [stage, ad]), advertisingFacts: [forgedQuote] }), []);
  ad.material.currentVersionId = 'newer-extraction';
  assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [stage, ad]), advertisingFacts: [classification] }), []);
});

test('micro advertising classification never promotes project catalogues or overrides a commissioned capture', () => {
  const fixture = advertisementFixture();
  const stage = nativeStageCapture(fixture, 'micro-construction', 'Строящийся');
  const nativeCatalogue = nativeHousingCatalogueCapture(fixture, 'micro-native-catalogue');
  (nativeCatalogue.version.metadata!.nativeCatalogue as Record<string, unknown>).status = 'Строящийся';
  for (const catalogue of [stage, nativeCatalogue]) {
    catalogue.material.kind = catalogue.source.kind = 'official_notice';
    assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [stage, catalogue]),
      advertisingFacts: [microAdvertisingClassification(catalogue)] }), []);
  }
  const ad = housingAdCapture(fixture);
  ad.material.kind = ad.source.kind = 'official_notice';
  const classification = microAdvertisingClassification(ad);
  assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [ad]), advertisingFacts: [classification] }), [],
    'Advertising classification alone is not construction evidence');
  const completed = nativeStageCapture(fixture, 'micro-completed', 'Сдан в эксплуатацию');
  assert.deepEqual(deriveSelectedOfferFactors({ ...selectedInput(fixture.project, [stage, ad, completed]),
    advertisingFacts: [classification] }), []);
});

test('current offer scope ignores retired project links but keeps active and unknown project ambiguity', async () => {
  for (const status of ['archived', 'redirected', 'active', 'unknown'] as const) {
    const fixture = advertisementFixture();
    const capture = selectedCapture(fixture, 'retired-link-payment', { sourceId: 'document-import',
      url: 'https://example.test/current-payment', text: 'Первоначальный взнос: 30%.', metadata: {},
      parserVersion: 'payment-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
    const other = { ...structuredClone(fixture.project), id: 'previous-project-card',
      archivedAt: status === 'archived' ? '2026-10-15T09:00:00Z' : undefined,
      redirectedTo: status === 'redirected' ? fixture.project.id : null };
    capture.material.links.push({ ...structuredClone(capture.material.links[0]!), id: 'historical-link',
      subject: { type: 'project', id: other.id } });
    fixture.state.projects = status === 'unknown' ? [fixture.project] : [fixture.project, other];
    fixture.state.materials = [capture.material];
    fixture.state.sourceVersions = [];
    const originalLinks = structuredClone(capture.material.links);
    const context = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id }, [capture.source.id]);
    const retired = status === 'archived' || status === 'redirected';
    assert.equal(context.sourceVersions[0]!.scope.projectId, retired ? fixture.project.id : null, status);
    assert.equal(scoreRisk(context.riskFacts).score, retired ? 25 : 0, status);
    assert.deepEqual(capture.material.links, originalLinks, 'Historical bindings are not rewritten');
  }
});

test('current offer evidence uses the exact current extraction when a source version ID is reused', async () => {
  const fixture = advertisementFixture();
  const capture = selectedCapture(fixture, 'reused-version-payment', { sourceId: 'document-import',
    url: 'https://example.test/current-payment', text: 'Первоначальный взнос: 30%.', metadata: {},
    parserVersion: 'payment-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
  const older = structuredClone(capture.version);
  older.id = 'previous-material-version';
  older.rawHash = createHash('sha256').update('previous capture').digest('hex');
  older.text = 'Первоначальный взнос: 20%.';
  older.fragments = older.fragments.map(fragment => ({ ...fragment, id: 'previous-fragment', text: older.text }));
  capture.material.versions.unshift(older);
  fixture.state.materials = [capture.material];
  fixture.state.projects = [fixture.project];
  fixture.state.sourceVersions = [];
  const context = await contextFromState(fixture.state, { type: 'project', id: fixture.project.id }, [capture.source.id]);
  assert.equal(context.sourceVersions[0]!.contentHash, capture.source.contentHash);
  assert.equal(scoreRisk(context.riskFacts).score, 25);
  const payment = context.riskFacts.find(fact => fact.factor === 'R2')!;
  assert.ok(payment.evidence.every(citation => citation.evidenceId !== 'previous-fragment'));
  assert.ok(payment.evidence.some(citation => citation.quote.includes('30%')));
  assert.notEqual(capture.version.rawHash, older.rawHash);
  assert.equal(capture.version.sourceVersionId, older.sourceVersionId);
});

test('retired-target overview keeps an explicit gap when effective project and company bindings are absent', async () => {
  const fixture = advertisementFixture();
  const capture = selectedCapture(fixture, 'retired-target-payment', { sourceId: 'document-import',
    url: 'https://example.test/retired-payment', text: 'Первоначальный взнос: 30%.', metadata: {},
    parserVersion: 'payment-fixture-1', fetchedAt: '2026-10-16T09:00:00Z' });
  fixture.project.archivedAt = '2026-10-15T09:00:00Z';
  fixture.state.projects = [fixture.project];
  fixture.state.materials = [capture.material];
  fixture.state.sourceVersions = [];
  const originalLinks = structuredClone(capture.material.links);
  const input = await buildProjectOverviewInput(fixture.state, fixture.project.id);
  assert.deepEqual(input.sources, []);
  assert.ok(input.gaps.some(gap => gap.includes('после исключения исторических привязок')));
  assert.deepEqual(capture.material.links, originalLinks, 'The filtered view must not erase historical bindings');
});
