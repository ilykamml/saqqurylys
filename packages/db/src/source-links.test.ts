import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMaterialCapture } from '../../connectors/src/material-capture.js';
import type { MaterialCapture, PageReviewResult, CaptureEvidence } from '../../connectors/src/page-review.js';
import { INSTAGRAM_POST_TYPE } from '../../analysis-contracts/src/structured-facts.js';
import { canonicalJson, contentHashes, sha256 } from '../../connectors/src/hash.js';
import { createDemoData } from '../../domain/src/demo.js';
import { emptyState } from './state.js';
import { applySourceIdentity, materialEvidence, nativeAdvertisementImageContext, resolveMaterialIdentities } from './source-links.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../../apps/analysis/src/page-review-contracts.js';
import { IMAGE_REVIEW_MODEL, IMAGE_REVIEW_POLICY_VERSION, type ImageReviewResult } from '../../../apps/analysis/src/image-review-contracts.js';
import { createMetaAdsAdapter } from '../../connectors/src/meta-ads.js';
import type { NormalizedSourceRecord, SourceRecord } from '../../connectors/src/types.js';

async function fixture() {
  const demo = createDemoData();
  const first = { ...structuredClone(demo.projects[0]!), id: 'local-first', name: 'Лунный Берег', formerNames: [], city: 'Оскемен', address: 'ул. Абая, 10', materialIds: [] as string[], redirectedTo: null };
  const second = { ...structuredClone(first), id: 'local-second', name: 'Лесной Квартал', address: 'ул. Лесная, 25' };
  const company = { ...structuredClone(demo.companies[0]!), id: 'local-company', name: 'ТОО «Самостоятельная Компания»', formerNames: [], materialIds: [] as string[] };
  company.legalEntities = [{ ...company.legalEntities[0]!, id: 'local-legal', name: company.name, formerNames: [], bin: '240140001234' }];
  const paragraphs = [
    `ЖК «${first.name}» в Оскемене, ${first.address}. Работы продолжаются.`,
    `ЖК «${second.name}» в Оскемене, ${second.address}. Отдельный объект.`,
    `${company.name}, БИН 240140001234, заключила корпоративный договор, без связи с ЖК.`,
  ];
  const body = Buffer.from(paragraphs.join('\n\n'));
  const url = 'https://example.org/offline-material';
  const document = { body, url, requestedUrl: url, contentType: 'application/octet-stream', fetchedAt: '2026-10-17T00:00:00Z', status: 200, headers: {} };
  let offset = 0;
  const fragments = paragraphs.map((text, index) => {
    const start = offset;
    offset += text.length + (index < paragraphs.length - 1 ? 2 : 0);
    return { text, start, end: start + text.length, locator: `fixture:paragraph:${index}` };
  });
  const extraction = { status: 'ready' as const, text: paragraphs.join('\n\n'),
    pages: [{ number: 1, text: paragraphs.join('\n\n'), fragments }], needsOcrPages: [], language: 'ru' as const, parserVersion: 'fixture', warnings: [] };
  const capture = await buildMaterialCapture({ document, extraction });
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: url, url, title: 'Разные субъекты', kind: 'news', fetchedAt: document.fetchedAt,
    ...contentHashes(body, { text: capture.text }), parserVersion: 'offline', text: capture.text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [], metadata: {} };
  const review: PageReviewResult = { ...unavailablePageReview({ capture }, 'fixture'), status: 'reviewed', reason: null, modelObserved: PAGE_REVIEW_MODEL,
    coverage: { blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null })), unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] } };
  const evidence = (literal: string): CaptureEvidence[] => {
    const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(literal))!;
    return [{ kind: 'block', index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) }];
  };
  for (const [index, project] of [first, second].entries()) review.entities.push({ index, kind: 'project', name: project.name, identifiers: [], city: null, address: null, evidence: evidence(project.name) });
  review.entities.push({ index: 2, kind: 'company', name: company.name, city: null, address: null, evidence: evidence(company.name),
    identifiers: [{ kind: 'bin', value: '240140001234', evidence: evidence(company.name) }] });
  return { demo, first, second, company, capture, normalized, review, evidence };
}

test('archived project is not an identity candidate for a new research request', async () => {
  const f = await fixture();
  const archived = { ...f.first, archivedAt: '2026-10-19T05:00:00.000Z' };
  const before = JSON.stringify(archived);
  const result = resolveMaterialIdentities({ ...f, projects: [archived, f.second], companies: [f.company] });
  assert.equal(result.checks[`project:${archived.id}`], undefined);
  assert.equal(result.checks[`project:${f.second.id}`]?.status, 'matched');
  assert.equal(JSON.stringify(archived), before, 'Archival must not mutate preserved evidence or identity');
});

test('short association is bound to the exact capture, target and literal source evidence without pretending a detailed reading', async () => {
  const f = await fixture();
  const target = { projectId: f.first.id };
  const decision = { status: 'matched', subject: { type: 'project', id: f.first.id }, method: 'model',
    evidence: [{ sourceUrl: f.normalized.url, locator: 'identity:passage', quote: f.capture.text }], reasons: ['Recorded source-local identity'] };
  f.normalized.metadata.materialRelevance = { captureHash: f.capture.captureHash,targetHash: sha256(canonicalJson(target)),decision };
  const review = unavailablePageReview({capture:f.capture},'Detailed reading has not run');
  const resolve = (currentTarget = target,capture = f.capture) => resolveMaterialIdentities({ ...f,review,target:currentTarget,capture,projects:[f.first,f.second],companies:[f.company] });
  assert.equal(resolve().identity.subject?.id,f.first.id);
  assert.equal(review.status,'unavailable','Association does not manufacture a complete reading');
  assert.equal(resolve({projectId:f.second.id}).identity.subject,null,'A shared material cannot transfer a decision to another target');
  assert.equal(resolve(target,{...f.capture,captureHash:'a'.repeat(64)}).identity.subject,null,'Changed acquired bytes invalidate the association');
  decision.evidence[0]!.quote = 'An invented quote which is not present in this source';
  assert.equal(resolve().identity.subject,null);
  decision.evidence[0]!.quote = f.capture.text;
  decision.evidence[0]!.sourceUrl = 'https://other.example/source';
  assert.equal(resolve().identity.subject,null,'Neighboring source evidence is not this material');
});

test('only exact selected native Meta creative copy escapes neighboring-ad exclusion', async () => {
  const f = await fixture();
  const nativeId = '123456', siblingId = '654321', advertiserId = '987654';
  const ownText = `ЖК «${f.first.name}» в Оскемене, ${f.first.address}. Узнайте условия покупки квартир.`;
  const relatedText = `ЖК «${f.second.name}» в Оскемене, ${f.second.address}. Соседний рекламный блок.`;
  const siblingText = 'ЖК «Чужой native creative» в Алматы, ул. Другая, 99.';
  const row = { ad_archive_id: nativeId, page_id: advertiserId, page_name: 'Издатель',
    snapshot: { body: { text: ownText }, extra_texts: [relatedText] } };
  const captureUrl = 'https://www.facebook.com/ads/library/?country=KZ&q=offline';
  const body = Buffer.from(JSON.stringify({ data: { ad_library_main: { search_results_connection: {
    edges: [{ node: { collated_results: [row, { ...row, ad_archive_id: siblingId, snapshot: { body: { text: siblingText } } }] } }],
  } } } }));
  const document = { body, url: captureUrl, requestedUrl: captureUrl, contentType: 'application/json',
    fetchedAt: f.normalized.fetchedAt, status: 200, headers: {} };
  const context = { permissions: { automatedCollection: true, aiUse: true, publicDisplay: false },
    http: { request: async () => { throw new Error('Offline native fixture must never fetch'); } } };
  const adapter = createMetaAdsAdapter();
  const record: SourceRecord = { externalId: nativeId, url: `https://www.facebook.com/ads/library/?id=${nativeId}&country=KZ`,
    kind: 'advertisement', title: 'Выбранное объявление', document, data: { transport: 'meta-ready-collector',
      metaAd: { id: nativeId, page: { id: advertiserId, name: 'Издатель' }, creatives: [{ body: ownText }],
        delivery_start_time: null, delivery_stop_time: null, api_fields: { ...row.snapshot, ...row } } } };
  const normalized = await adapter.normalize(await adapter.fetch(record, context), context);
  const capture = await buildMaterialCapture({ document, normalized });
  assert.equal(capture.text.includes(siblingText), false, 'A sibling native ID is not the selected material');
  const proof = (literal: string): CaptureEvidence[] => {
    const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(literal))!;
    return [{ kind: 'block', index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) }];
  };
  const review: PageReviewResult = { ...f.review, material: { ...f.review.material, kind: 'advertisement' },
    entities: [{ ...f.review.entities[0]!, evidence: proof(ownText) }, { ...f.review.entities[1]!, evidence: proof(relatedText) }],
    contentGroups: [{ label: 'Реклама', role: 'advertisement', blockIndices: capture.blocks.map(block => block.index) }],
    coverage: { ...f.review.coverage, blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null })) } };
  const resolve = () => resolveMaterialIdentities({ capture, review, normalized, projects: [f.first, f.second], companies: [], target: { projectId: f.first.id } });
  const matched = resolve();
  assert.deepEqual(matched.identity.subject, { type: 'project', id: f.first.id });
  assert.equal(matched.checks[`project:${f.second.id}`], undefined, 'Noncreative snapshot fields cannot inherit the ad exception');
  assert.ok(matched.identity.evidence.every(entry => entry.quote?.includes(ownText) && !entry.quote.includes(relatedText)));
  assert.equal(normalized.metadata.publicDisplayPermitted, false, 'Identity does not grant publication permission');
  for (const role of ['navigation', 'related', 'related_advertisement']) {
    review.contentGroups[0]!.role = role;
    assert.equal(resolve().identity.subject, null, `${role} remains excluded`);
  }
  review.contentGroups[0]!.role = 'advertisement';
  const originalProof = normalized.metadata.nativeCreativeTextProof;
  assert.ok(originalProof && typeof originalProof === 'object' && !Array.isArray(originalProof));
  for (const changed of [{ nativeId: siblingId }, { captureRawHash: 'b'.repeat(64) }, { captureUrl: 'https://www.facebook.com/ads/library/?country=KZ&q=other' }]) {
    normalized.metadata.nativeCreativeTextProof = { ...originalProof, ...changed };
    assert.equal(resolve().identity.subject, null, 'Wrong native ID, capture or origin cannot authorize own-ad evidence');
  }
  normalized.metadata.nativeCreativeTextProof = originalProof;
  review.coverage.blocks.find(block => block.index === proof(ownText)[0]!.index)!.status = 'unprocessed';
  assert.equal(resolve().identity.subject, null, 'An unread own creative is not identity proof');
});

test('one immutable target-free review resolves independent existing subjects without transferring corporate claims', async () => {
  const f = await fixture();
  const before = structuredClone(f.review);
  for (const target of [f.first, f.second]) {
    const result = resolveMaterialIdentities({ ...f, projects: [f.first, f.second], companies: [f.company], target: { projectId: target.id } });
    assert.equal(result.identity.subject?.id, target.id);
    assert.deepEqual(Object.keys(result.checks).sort(), ['company:local-company', 'project:local-first', 'project:local-second']);
    assert.ok(result.checks['company:local-company']!.evidence.every(proof => proof.quote?.includes('корпоративный договор')));
    assert.ok(result.checks[`project:${target.id}`]!.evidence.every(proof => !proof.quote?.includes('корпоративный договор')));
  }
  assert.deepEqual(f.review, before, 'Resolution never mutates or reruns the shared semantic review');
  assert.deepEqual(f.normalized.participants, [], 'Semantic company mentions do not create developer roles');
  assert.deepEqual(f.normalized.dates, [], 'Semantic statements do not create deadlines');
});

test('housing-row locality follows captured heading order, not the semantic evidence array', async () => {
  const f = await fixture();
  f.first.address = ''; f.second.address = '';
  const heading = '<h1>Долевое строительство в Оскемене</h1>';
  const rows = `<p>ТОО «Первая Компания» по ЖК «${f.first.name}»;</p><p>ТОО «Вторая Компания» по ЖК «${f.second.name}»;</p>`;
  for (const headingFirst of [true, false]) {
    const capture = await buildMaterialCapture({ document: {
      body: Buffer.from(`<main>${headingFirst ? heading + rows : rows + heading}</main>`),
      url: f.normalized.url, requestedUrl: f.normalized.url, contentType: 'text/html',
      fetchedAt: f.normalized.fetchedAt, status: 200, headers: {},
    } });
    const proof = (text: string): CaptureEvidence => {
      const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(text))!;
      return { kind: 'block', index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) };
    };
    const review = { ...f.review, entities: [f.first, f.second].map((project, index) => ({
      index, kind: 'project' as const, name: project.name, city: null, address: null, identifiers: [],
      evidence: [proof(project.name), proof('Долевое строительство')],
    })), coverage: { ...f.review.coverage, blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed' as const, reason: null })) } };
    const before = structuredClone(review);
    for (const project of [f.first, f.second]) {
      const resolved = resolveMaterialIdentities({ capture, review, normalized: { ...f.normalized, text: capture.text },
        projects: [f.first, f.second], companies: [], target: { projectId: project.id } });
      assert.equal(resolved.identity.status, headingFirst ? 'matched' : 'ambiguous');
      assert.deepEqual(resolved.identity.subject, headingFirst ? { type: 'project', id: project.id } : null);
    }
    assert.deepEqual(review, before, 'Source-order projection does not rewrite the immutable semantic review');
  }
});

test('a reviewed literal namesake without the existing subject location stays ambiguous, never confirmed or silently discarded', async () => {
  const f = await fixture();
  f.first.city = 'Алматы'; f.first.address = 'ул. Другая, 99';
  const resolved = resolveMaterialIdentities({ ...f, projects: [f.first], companies: [], target: { projectId: f.first.id } });
  assert.equal(resolved.identity.status, 'ambiguous');
  assert.equal(resolved.identity.subject, null);
  assert.equal(Object.values(resolved.checks).some(check => check.status === 'matched'), false);
});

// Authored resolver/proof fixture only; this is not a live publisher-chain or real-source-quality result.
test('validated native Instagram promotion attribution can resolve unknown location only for its exact target and capture', async () => {
  const f = await fixture();
  const postUrl = 'https://www.instagram.com/reel/AbCdE123456/';
  const sourceBlock = f.capture.blocks.find(block => f.capture.text.slice(block.start, block.end).includes(f.first.name))!;
  const quote = f.capture.text.slice(sourceBlock.start, sourceBlock.end);
  const evidence: CaptureEvidence = { kind: 'block', index: sourceBlock.index, start: 0, end: quote.length, quote };
  const capture: MaterialCapture = {
    ...f.capture, origin: { ...f.capture.origin, sourceUrl: postUrl, requestedUrl: postUrl,
      contentType: INSTAGRAM_POST_TYPE },
    metadata: [...f.capture.metadata, { index: f.capture.metadata.length, key: 'post:uploader',
      rawValue: 'developer.fixture', locator: 'tool:gallery-dl:uploader' }],
  };
  const review: PageReviewResult = { ...f.review, captureHash: capture.captureHash };
  const proof = {
    version: 1 as const, captureHash: capture.captureHash, rawHash: capture.origin.rawHash,
    scope: { projectId: f.first.id, partIds: [] as string[] }, profileUrl: 'https://www.instagram.com/developer.fixture/',
    account: { subject: { type: 'project' as const, id: f.first.id }, sourceVersionId: 'website-version-fixture',
      rawHash: 'c'.repeat(64), provenance: { sourceUrl: 'https://developer.example/', locator: 'a[href]',
        quote: 'https://www.instagram.com/developer.fixture/' } },
    publisher: { sourceUrl: postUrl, locator: 'tool:gallery-dl:uploader', quote: 'developer.fixture' },
    promotion: { kind: 'promotion' as const, evidence: [evidence] }, projectEvidence: [evidence],
  };
  const normalized = { ...f.normalized, metadata: { ...f.normalized.metadata, socialPromotionProof: proof } };
  const resolve = (project = f.first, currentCapture = capture, promotion = proof) =>
    resolveMaterialIdentities({ capture: currentCapture, review, normalized: { ...normalized,
      metadata: { ...normalized.metadata, socialPromotionProof: promotion } }, projects: [project],
      companies: [], target: { projectId: project.id } });

  f.first.city = ''; f.first.address = '';
  assert.deepEqual(resolve().identity.subject, { type: 'project', id: f.first.id },
    'Authored proof fixture resolves project attribution without asserting a location or payment');
  assert.ok(resolve().identity.reasons.join(' ').includes('местоположение проекта этой публикацией не установлено'));
  assert.equal(resolve(f.first, { ...capture, captureHash: 'd'.repeat(64) }).identity.subject, null,
    'A proof cannot transfer to a changed capture');
  assert.equal(resolve(f.first, capture, { ...proof, profileUrl: 'https://www.instagram.com/wrong.account/' }).identity.subject, null,
    'A mismatched publisher account fails validation');
  assert.equal(resolve(f.first, capture, { ...proof, scope: { projectId: 'other-project', partIds: [] } }).identity.subject, null,
    'A proof scoped to another project fails validation');
  f.second.city = ''; f.second.address = '';
  assert.equal(resolve(f.second).identity.subject, null, 'A validated account/project chain does not transfer to another project');
  assert.equal(resolve(f.first, capture, { ...proof, scope: { projectId: f.first.id, partIds: ['wrong-phase'] } }).identity.subject, null,
    'A part-scoped proof cannot resolve the project-wide target');

  f.first.city = 'Алматы'; f.first.address = 'ул. Другая, 99';
  assert.equal(resolve().identity.subject, null, 'An explicit conflicting city/address cannot be overridden');
});

test('a partial peripheral inventory does not obscure a processed but inconclusive project mention', async () => {
  const f = await fixture();
  const text = `В Восточно-Казахстанской области ЖК «${f.first.name}» привлекает средства с участием банков второго уровня.`;
  const capture = await buildMaterialCapture({ document: { body: Buffer.from(`<main><p>${text}</p></main>`),
    url: f.normalized.url, requestedUrl: f.normalized.url, contentType: 'text/html', fetchedAt: f.normalized.fetchedAt, status: 200, headers: {} } });
  const block = capture.blocks[0]!;
  const proof: CaptureEvidence = { kind: 'block', index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) };
  const review: PageReviewResult = { ...f.review, status: 'partial', reason: 'Empty link labels cannot be classified.',
    entities: [{ ...f.review.entities[0]!, evidence: [proof] }], mentions: [], statements: [],
    coverage: { ...f.review.coverage, blocks: [{ index: block.index, status: 'processed', reason: null }] } };
  const input = { capture, review, normalized: f.normalized, projects: [f.first], companies: [],
    target: { projectId: f.first.id } };
  const result = resolveMaterialIdentities(input);
  assert.equal(result.identity.status, 'ambiguous');
  assert.equal(result.identity.subject, null, 'A region and name do not identify the target city/project');
  assert.deepEqual(result.identity.evidence.map(item => item.quote), [text]);
  assert.match(result.identity.reasons.join(' '), /Название упомянуто в разобранном тексте/u);
  assert.doesNotMatch(result.identity.reasons.join(' '), /Неполный\/недоступный/u);
  assert.deepEqual(Object.keys(result.checks), [`project:${f.first.id}`], 'No corporate or neighboring-project attribution');
  review.coverage.blocks[0]!.status = 'unprocessed';
  const pending = resolveMaterialIdentities(input);
  assert.equal(pending.identity.status, 'ambiguous');
  assert.deepEqual(pending.identity.evidence, []);
  assert.match(pending.identity.reasons.join(' '), /Неполный\/недоступный/u);
});

test('a processed organization mention proves only its exact existing company despite partial reading', async () => {
  const f = await fixture();
  const entity = { ...f.review.entities[2]!, kind: 'organization' as const, identifiers: [] };
  f.review.status = 'partial';
  f.review.entities = [entity];
  const companyBlock = entity.evidence[0]!.index;
  f.review.coverage.blocks = f.review.coverage.blocks.map(block => ({
    ...block, status: block.index === companyBlock ? 'processed' : 'unprocessed',
  }));
  const input = { ...f, projects: [f.first], companies: [f.company], target: { companyId: f.company.id } };
  const before = structuredClone(f.review);
  const matched = resolveMaterialIdentities(input);
  assert.deepEqual(matched.identity.subject, { type: 'company', id: f.company.id });
  assert.deepEqual(Object.keys(matched.checks), [`company:${f.company.id}`]);
  assert.deepEqual(f.review, before, 'Association does not complete or rewrite the retained partial review');
  assert.deepEqual(f.normalized.participants, [], 'An organization mention cannot create a developer role');
  assert.deepEqual(f.normalized.dates, []);

  const duplicate = { ...f.company, id: 'same-name-company' };
  assert.equal(resolveMaterialIdentities({ ...input, companies: [f.company, duplicate] }).identity.status, 'ambiguous');
  entity.name = `${f.company.name} и партнёры`;
  assert.equal(resolveMaterialIdentities(input).identity.status, 'ambiguous', 'A name substring is not an exact legal identity');
  entity.name = f.company.name;
  entity.evidence = f.evidence(f.first.name);
  assert.equal(resolveMaterialIdentities(input).identity.status, 'ambiguous', 'A generated name without its own source mention is not proof');
  entity.evidence = before.entities[0]!.evidence;
  f.review.coverage.blocks.forEach(block => { block.status = 'unprocessed'; });
  assert.equal(resolveMaterialIdentities(input).identity.status, 'ambiguous', 'An unread block cannot prove the company');
  f.review.coverage.blocks.forEach(block => { block.status = 'processed'; });
  f.review.contentGroups = [{ label: 'Related organizations', role: 'related', blockIndices: [companyBlock] }];
  assert.equal(resolveMaterialIdentities(input).identity.status, 'ambiguous', 'Peripheral recommendations are not own mentions');
  f.review.contentGroups = [];
  f.review.entities = [];
  assert.equal(resolveMaterialIdentities(input).identity.status, 'ambiguous', 'Raw text alone is not a validated semantic mention');
});

test('changed capture revokes obsolete automatic subjects while preserving manual links and immutable old checks', async () => {
  const f = await fixture();
  const state = emptyState('production');
  state.projects.push(f.first, f.second); state.companies.push(f.company);
  const material = structuredClone(f.demo.materials[0]!);
  material.id = 'captured-material'; material.links = []; material.metadata = {};
  state.materials.push(material);
  const first = resolveMaterialIdentities({ ...f, projects: [f.first, f.second], companies: [f.company] });
  f.normalized.identityChecks = first.checks;
  f.normalized.metadata.pageReview = { captureHash: f.capture.captureHash, fingerprint: 'first' };
  applySourceIdentity(state, material, f.normalized, { projectId: f.first.id });
  material.links.push({ id: 'manual', subject: { type: 'project', id: f.first.id }, partIds: [], legalEntityId: null, basis: 'Ручная связь', confirmed: true, validFrom: null, validTo: null });
  const historical = structuredClone(first.checks);
  const changed = { ...structuredClone(f.normalized), identityChecks: {}, metadata: { pageReview: { captureHash: 'b'.repeat(64), fingerprint: 'second' } } };
  applySourceIdentity(state, material, changed, { projectId: f.first.id });
  assert.deepEqual(material.links.map(link => link.id), ['manual']);
  assert.deepEqual(f.second.materialIds, []); assert.deepEqual(f.company.materialIds, []);
  assert.deepEqual(first.checks, historical);
});

test('unprocessed, excluded, wrong UTF-16 slices and unverified native cards cannot supply public association', async () => {
  const f = await fixture();
  const proof = f.evidence(f.first.name)[0]!;
  assert.equal(materialEvidence(f.capture, { ...proof, quote: `${proof.quote}!` }), undefined);
  const astral: MaterialCapture = { ...f.capture, text: '🏠ЖК', blocks: [{ ...f.capture.blocks[0]!, index: 0, start: 0, end: 4 }] };
  assert.equal(materialEvidence(astral, { kind: 'block', index: 0, start: 2, end: 4, quote: 'ЖК' })?.quote, 'ЖК');
  assert.equal(materialEvidence(astral, { kind: 'block', index: 0, start: 1, end: 3, quote: 'ЖК' }), undefined);
  f.review.coverage.blocks = f.review.coverage.blocks.map(block => ({ ...block, status: 'unprocessed', reason: 'OCR pending' }));
  let result = resolveMaterialIdentities({ ...f, projects: [f.first, f.second], companies: [f.company], target: { projectId: f.first.id } });
  assert.equal(result.identity.subject, null);
  f.review.coverage.blocks = f.review.coverage.blocks.map(block => ({ ...block, status: 'processed', reason: null }));
  f.review.contentGroups = [{ label: 'Навигация', role: 'navigation', blockIndices: f.capture.blocks.map(block => block.index) }];
  result = resolveMaterialIdentities({ ...f, projects: [f.first], companies: [], target: { projectId: f.first.id } });
  assert.equal(result.identity.subject, null, 'Excluded navigation never supplies a local project proof');
  f.review.contentGroups = [];
  f.normalized.sourceId = 'krisha-projects'; f.normalized.metadata.nativeIdentityVerified = false;
  result = resolveMaterialIdentities({ ...f, projects: [f.first], companies: [], target: { projectId: f.first.id } });
  assert.equal(result.identity.subject, null, 'Advertising text never replaces the native city/catalogue protocol');
  f.review.entities = []; f.review.mentions = []; f.review.statements = [];
  result = resolveMaterialIdentities({ ...f, projects: [f.first], companies: [], target: { projectId: f.first.id } });
  assert.equal(result.identity.status, 'ambiguous', 'Reviewed native candidates without a selected ID remain visible candidates until the full catalogue cursor is processed');
});

test('native Krisha sale identity survives unavailable semantics only with its exact captured advert link', async () => {
  const f = await fixture();
  const target = { projectId: f.first.id, projectName: f.first.name };
  const advertUrl = 'https://krisha.kz/a/show/101';
  const complexPath = '/complex/show/ust-kamenogorsk/muztau/';
  const complexUrl = `https://krisha.kz${complexPath}`;
  const cardSearchUrl = 'https://krisha.kz/complex/search?regionAlias=ust-kamenogorsk&mapComplexId=3297';
  const record: SourceRecord = { externalId: '101', url: advertUrl, kind: 'advertisement', data: { target,
    krishaSaleDiscovery: {
      queryUrl: 'https://krisha.kz/prodazha/kvartiry/ust-kamenogorsk/?das[map.complex]=3297',
      complexId: '20173115', verifiedComplexId: '20173115', verifiedCardUrl: complexUrl,
      verifiedProjectId: f.first.id, verifiedTargetHash: sha256(canonicalJson(target)), sellerRole: 'owner',
      queryProvenance: [
        { sourceUrl: cardSearchUrl, locator: 'html:.complex-cards--search .complex-card[data-complex-id="20173115"] a.complex-card__main-block', quote: complexPath },
        { sourceUrl: complexUrl, locator: 'json:window.data.complex.id', quote: '20173115' },
      ],
    } } };
  const body = Buffer.from(`<script>window.data=${JSON.stringify({ advert: { id: 101, storage: 'live', sectionAlias: 'prodazha',
    categoryAlias: 'kvartiry', complexId: 20173115, hasPrice: true, price: 10000000, photos: [] } })};</script>
    <h1>Продажа квартиры, Казыбек би 1/3</h1><div class="offer__short-description">Усть-Каменогорск, ул. Казыбек би 1/3</div>
    <div class="offer__advert-short-info"><a href="${complexPath}">Muztau</a></div>
    <div class="offer__price">10 000 000 ₸</div><div class="offer__description"><div class="js-description">Продаю квартиру.</div></div>`);
  const document = { body, url: advertUrl, requestedUrl: advertUrl, contentType: 'text/html', fetchedAt: '2026-10-19T00:00:00Z', status: 200, headers: {} };
  const { normalizeKrishaApartmentSale } = await import('../../connectors/src/adapters/google-news.js');
  const normalized = normalizeKrishaApartmentSale({ access: { status: 'available', message: 'fixture', checkedAt: document.fetchedAt },
    record, document }, 'krisha-projects');
  assert.ok(normalized?.identity?.status === 'matched' && normalized.metadata.nativeIdentityVerified === true);
  const capture = await buildMaterialCapture({ document, normalized });
  const unavailable = unavailablePageReview({ capture }, 'Offline semantic read is unavailable');
  const resolve = (currentCapture: MaterialCapture) => resolveMaterialIdentities({ capture: currentCapture, review: unavailable,
    normalized, target, projects: [f.first], companies: [] });
  const preserved = resolve(capture);
  assert.equal(preserved.identity.subject?.id, f.first.id);
  assert.deepEqual(preserved.identity.evidence.map(proof => proof.locator), ['html:.offer__advert-short-info a[href]']);
  const wrongLink = { ...capture, links: capture.links.map(link => link.resolvedUrl === complexUrl
    ? { ...link, rawUrl: '/complex/show/ust-kamenogorsk/other/', resolvedUrl: 'https://krisha.kz/complex/show/ust-kamenogorsk/other/' }
    : link) };
  const rejected = resolve(wrongLink);
  assert.equal(rejected.identity.status, 'ambiguous');
  assert.equal(rejected.identity.subject, null);
});

test('radius-bound Krisha sale identity requires the captured advert own-city and exact address, not nearby candidate position', async () => {
  const f = await fixture();
  const project = { ...f.first, city: 'Оскемен', address: 'Усть-Каменогорск, ул. Увалиева, 8/3' };
  const target = { projectId: project.id, city: project.city, address: project.address };
  const sourceUrl = 'https://krisha.kz/a/show/1016589610';
  const queryUrl = 'https://krisha.kz/prodazha/kvartiry/ust-kamenogorsk/?bounds=49.890525758674,82.608329926496,49.886525758674,82.612329926496';
  const resolveListing = async (city: string, fullAddress: string, houseNumber: string) => {
    const ownData = { advert: { id: 1016589610, storage: 'live', sectionAlias: 'prodazha', categoryAlias: 'kvartiry',
      hasPrice: true, price: 10000000, photos: [], address: { city: 'Ust-Kamenogorsk', street: 'Uvalieva', house_num: houseNumber },
      map: { lat: 49.888027, lon: 82.610125, zoom: 16 } },
    adverts: [{ id: 1016589610, city, address: `${city}, Увалиева ${houseNumber}`, fullAddress }] };
    const body = Buffer.from(`<script>window.data=${JSON.stringify(ownData)};</script><h1>Продажа квартиры, Увалиева ${houseNumber}</h1>
      <div class="offer__short-description">${fullAddress}</div><div class="offer__price">10 000 000 ₸</div>`);
    const document = { body, url: sourceUrl, requestedUrl: sourceUrl, contentType: 'text/html', fetchedAt: '2026-10-19T00:00:00Z', status: 200, headers: {} };
    const record: SourceRecord = { externalId: '1016589610', url: sourceUrl, kind: 'advertisement',
      data: { target, krishaSaleDiscovery: { queryUrl, radiusBound: true, sellerRole: 'owner' } } };
    const { normalizeKrishaApartmentSale } = await import('../../connectors/src/adapters/google-news.js');
    const normalized = normalizeKrishaApartmentSale({ access: { status: 'available', message: 'offline fixture', checkedAt: document.fetchedAt },
      record, document }, 'krisha-projects');
    assert.ok(normalized);
    assert.notEqual(normalized.metadata.nativeIdentityVerified, true, 'A radius candidate is never promoted to native binding');
    const capture = await buildMaterialCapture({ document, normalized });
    const review = unavailablePageReview({ capture }, 'Offline semantic read is unavailable');
    return { normalized, capture, result: resolveMaterialIdentities({ capture, review, normalized, target,
      projects: [project], companies: [] }) };
  };
  const own = await resolveListing('Усть-Каменогорск', 'Усть-Каменогорск, Увалиева 8/3', '8/3');
  assert.equal(own.capture.parserVersion.endsWith('/krisha-sale-location-1'), true);
  assert.equal(own.capture.metadata.find(field => field.key === 'krisha-sale:own-city')?.rawValue, 'Усть-Каменогорск');
  assert.deepEqual(own.result.identity.subject, { type: 'project', id: project.id });
  assert.deepEqual(own.result.identity.evidence.map(proof => proof.quote), [
    'Усть-Каменогорск', 'Усть-Каменогорск, Увалиева 8/3',
  ]);
  assert.ok(own.result.identity.evidence.every(proof => proof.locator.startsWith('json:window.data.adverts[0]')));
  const neighboringBuilding = await resolveListing('Усть-Каменогорск', 'Усть-Каменогорск, Увалиева 8/4', '8/4');
  assert.equal(neighboringBuilding.result.identity.subject, null, 'An adjacent house number is not the target address');
  const conflictingCity = await resolveListing('Семей', 'Семей, Увалиева 8/3', '8/3');
  assert.equal(conflictingCity.result.identity.subject, null, 'The advert own-city must match the project city');
});

test('an existing exact institutional BIN check survives unavailable semantics but cannot transfer to a project or changed returned name', async () => {
  const f = await fixture();
  f.normalized.sourceId = 'gov4c-legal';
  f.normalized.metadata.identityBasis = 'exact_official_bin_lookup';
  const proof = { sourceUrl: f.capture.origin.sourceUrl, locator: 'gov4c-legal:field:name', quote: f.company.name };
  f.normalized.participants = [{ name: f.company.name, bin: '240140001234', role: 'mentioned', provenance: proof }];
  f.normalized.identity = { status: 'matched', subject: { type: 'company', id: f.company.id }, method: 'programmatic', evidence: [proof], reasons: ['Successful exact official BIN lookup'] };
  const unavailable = unavailablePageReview({ capture: f.capture }, 'Offline unavailable semantics');
  const resolve = () => resolveMaterialIdentities({ ...f, review: unavailable, projects: [f.first], companies: [f.company], target: { companyId: f.company.id } });
  assert.equal(resolve().identity.subject?.id, f.company.id);
  assert.equal(Object.keys(resolve().checks).some(key => key.startsWith('project:')), false);
  f.capture.text = f.capture.text.replace(f.company.name, 'Иное возвращённое юридическое лицо');
  assert.equal(resolve().identity.status, 'ambiguous', 'Changed returned source bytes revoke the old company proof');
  f.normalized.sourceId = 'public-web-search';
  f.capture.text = `${f.capture.text}\n${f.company.name}`;
  assert.equal(resolve().identity.status, 'ambiguous', 'Generic source prose cannot claim the institutional exact-query protocol');
});

test('current corroborated location binds only project media and revocation restores candidate status', async () => {
  const f = await fixture();
  const canonical = 'ул. Другая, 99';
  const alternate = f.first.address;
  f.first.address = canonical;
  const text = `ЖК «${f.first.name}» в Оскемене, ${alternate}, застройщик Elit Stroy Group. Очередь 2.`;
  const capture = await buildMaterialCapture({ document: { body: Buffer.from(`<main><p>${text}</p></main>`),
    url: f.normalized.url, requestedUrl: f.normalized.url, contentType: 'text/html', fetchedAt: f.normalized.fetchedAt, status: 200, headers: {} } });
  const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(f.first.name))!;
  const proof: CaptureEvidence = { kind: 'block', index: block.index, start: 0, end: block.end - block.start,
    quote: capture.text.slice(block.start, block.end) };
  const review = { ...f.review, material: { ...f.review.material, kind: 'advertisement' },
    entities: [{ ...f.review.entities[0]!, address: alternate, evidence: [proof] }],
    coverage: { ...f.review.coverage, blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed' as const, reason: null })) } };
  const witness = { projectId: f.first.id, address: alternate, documentIdentifier: 'KZ25PDD00004205', scope: 'project_media_only' as const,
    sources: [{ materialId: 'independent', sourceId: 'krisha-projects', sourceVersionId: 'independent-version', rawHash: 'a'.repeat(64),
      evidence: [{ sourceUrl: 'https://krisha.kz/complex/show/test/', locator: 'html:permit', quote: 'KZ25PDD00004205' }] }] };
  const input = { capture, review, normalized: f.normalized, projects: [f.first], companies: [],
    target: { projectId: f.first.id, developerNames: ['Elit Stroy Group'] } };
  const matched = resolveMaterialIdentities({ ...input, projectLocationWitnesses: [witness] });
  assert.equal(matched.identity.subject?.id, f.first.id);
  assert.equal(f.normalized.metadata.projectLocationScope, 'project_media_only');
  assert.ok(matched.identity.evidence.some(proof => proof.sourceUrl.startsWith('https://krisha.kz/')));
  assert.equal(f.first.address, canonical);
  assert.deepEqual(f.normalized.dates, []);
  assert.deepEqual(f.normalized.participants, []);
  assert.equal(resolveMaterialIdentities({ ...input, projectLocationWitnesses: [] }).identity.subject, null);
  assert.equal(f.normalized.metadata.projectLocationScope, undefined);
});

test('validated news name and city remain sufficient when no project location is claimed', async () => {
  const f = await fixture();
  for (const city of ['Оскемене', 'Алматы']) {
    const text = `Жители ЖК «${f.first.name}» в ${city} направили коллективное обращение.`;
    const capture = await buildMaterialCapture({ document: { body: Buffer.from(`<main><p>${text}</p></main>`),
      url: f.normalized.url, requestedUrl: f.normalized.url, contentType: 'text/html', fetchedAt: f.normalized.fetchedAt, status: 200, headers: {} } });
    const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(f.first.name))!;
    const proof: CaptureEvidence = { kind: 'block', index: block.index, start: 0, end: block.end - block.start,
      quote: capture.text.slice(block.start, block.end) };
    const review = { ...f.review, material: { ...f.review.material, kind: 'news' },
      entities: [{ ...f.review.entities[0]!, evidence: [proof] }],
      coverage: { ...f.review.coverage, blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed' as const, reason: null })) } };
    const input = { capture, review, normalized: f.normalized, projects: [f.first], companies: [],
      target: { projectId: f.first.id } };
    const result = resolveMaterialIdentities(input);
    assert.equal(result.identity.subject?.id ?? null, city === 'Оскемене' ? f.first.id : null);
    assert.equal(f.normalized.metadata.projectLocationScope, undefined, 'Independent semantic news proof is not a media-only location match');
    review.material.kind = 'project_card';
    f.normalized.kind = 'project';
    assert.equal(resolveMaterialIdentities(input).identity.subject, null, 'A project card without corroborated location remains a candidate');
    f.normalized.kind = 'news';
  }
});

test('a generic project alias cannot establish a requested phase without its own exact phase evidence', async () => {
  const f = await fixture();
  const name = f.first.name;
  const project = { ...f.first, name: `${name}, очередь 2`, formerNames: [name] };
  for (const phase of ['', 'Очередь 1.', 'Очередь II.']) {
    const text = `ЖК «${name}» в Оскемене, ${f.first.address}. ${phase}`;
    const capture = await buildMaterialCapture({ document: { body: Buffer.from(`<main><p>${text}</p></main>`),
      url: f.normalized.url, requestedUrl: f.normalized.url, contentType: 'text/html', fetchedAt: f.normalized.fetchedAt, status: 200, headers: {} } });
    const block = capture.blocks[0]!;
    const proof: CaptureEvidence = { kind: 'block', index: block.index, start: 0, end: block.end - block.start,
      quote: capture.text.slice(block.start, block.end) };
    const review = { ...f.review, entities: [{ ...f.review.entities[0]!, evidence: [proof] }],
      coverage: { ...f.review.coverage, blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed' as const, reason: null })) } };
    const result = resolveMaterialIdentities({ capture, review, normalized: f.normalized, projects: [project], companies: [],
      target: { projectId: f.first.id } });
    assert.equal(result.identity.subject?.id ?? null, phase === 'Очередь II.' ? f.first.id : null);
  }
});

test('native image rejection is exact-target/capture/image bound and never supplies positive identity', async () => {
  const f = await fixture();
  const rawHash = 'a'.repeat(64), imageSha = 'b'.repeat(64), id = 'CR123';
  const sourceUrl = 'https://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById?authuser=0';
  const imageUrl = 'https://tpc.googlesyndication.com/archive/simgad/123';
  const locator = `json:creative:${id}:native-creative:1.5[*].3.2:capture-sha256:${rawHash}:[data-saq-image-region]:0:img:0`;
  Object.assign(f.normalized, { sourceId: 'google-ads', externalId: id, kind: 'advertisement', rawHash,
    url: `https://adstransparency.google.com/advertiser/AR123/creative/${id}?region=KZ` });
  f.normalized.imageCandidates = [{ url: imageUrl, placement: 'advertisement', provenance: { sourceUrl, locator, quote: imageUrl } }];
  f.normalized.metadata = { id, transport: 'google-native-http', aiUsePermitted: true, verifiedFilters: { country: 'KZ' },
    creativeImageStatus: 'source_candidates', creativeImageIdentities: [imageUrl],
    googleNative: { nativeFormat: 1, lookupResponseSha256: rawHash, media: [{ url: imageUrl, responseSha256: imageSha }] } };
  f.capture.parserVersion = 'material-capture-4/google-native-material-1';
  Object.assign(f.capture.origin, { sourceUrl, rawHash, textOrigin: 'ocr', contentType: 'application/json' });
  f.capture.images = [{ index: 0, locator, blockIndices: [], candidates: [{ rawUrl: imageUrl, resolvedUrl: imageUrl, origin: 'src' }],
    alt: null, caption: null, width: 760, height: 520 }];
  f.capture.metadata = [{ index: 0, key: 'image:responseSha256', locator, rawValue: imageSha }];
  f.review.status = 'partial'; f.review.entities = [];
  const target = { projectId: f.first.id, projectName: f.first.name, city: f.first.city };
  const context = nativeAdvertisementImageContext({ ...f, target, project: f.first });
  assert.ok(context);
  const result: ImageReviewResult = { model: IMAGE_REVIEW_MODEL, policyVersion: IMAGE_REVIEW_POLICY_VERSION,
    reviewedAt: '2026-10-18T00:00:00Z', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    verdict: { relevance: 'unrelated', category: 'other', beautyScore: 0, confidence: 1, displayQuality: 'usable', reason: 'Synthetic unit fixture: another project.' } };
  f.normalized.metadata.materialRelevance = { captureHash: f.capture.captureHash, targetHash: sha256(canonicalJson(target)),
    decision: { status: 'unrelated', subject: null, method: 'model', evidence: [], reasons: [result.verdict.reason] },
    image: { index: 0, sha256: imageSha, contextHash: context.contextHash, result } };
  const resolve = (currentTarget = target) => resolveMaterialIdentities({ ...f, target: currentTarget, projects: [f.first], companies: [] });
  assert.equal(resolve().identity.status, 'unrelated');
  assert.equal(resolve({ ...target, city: 'Алматы' }).identity.status, 'ambiguous', 'Another target context cannot inherit rejection');
  const captureHash = f.capture.captureHash;
  f.capture.captureHash = 'c'.repeat(64);
  assert.equal(resolve().identity.status, 'ambiguous', 'A new capture cannot inherit rejection');
  f.capture.captureHash = captureHash;
  f.capture.metadata[0]!.rawValue = 'd'.repeat(64);
  assert.equal(resolve().identity.status, 'ambiguous', 'A different observed image SHA cannot inherit rejection');
  f.capture.metadata[0]!.rawValue = imageSha;
  result.verdict.relevance = 'uncertain';
  assert.equal(resolve().identity.status, 'ambiguous');
  result.verdict.relevance = 'project';
  assert.equal(resolve().identity.status, 'ambiguous', 'Vision alone does not confirm a project or its events');
  f.normalized.imageCandidates = [];
  assert.equal(resolve().identity.status, 'ambiguous', 'A withdrawn candidate has no usable image verdict');
});
