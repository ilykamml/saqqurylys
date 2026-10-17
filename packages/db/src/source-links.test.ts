import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMaterialCapture } from '../../connectors/src/material-capture.js';
import type { MaterialCapture, PageReviewResult, CaptureEvidence } from '../../connectors/src/page-review.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { contentHashes } from '../../connectors/src/hash.js';
import { createDemoData } from '../../domain/src/demo.js';
import { emptyState } from './state.js';
import { applySourceIdentity, materialEvidence, resolveMaterialIdentities } from './source-links.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../../apps/analysis/src/page-review-contracts.js';

async function fixture() {
  const demo = createDemoData();
  const first = { ...structuredClone(demo.projects[0]!), id: 'local-first', name: 'Лунный Берег', formerNames: [], city: 'Оскемен', address: 'ул. Абая, 10', materialIds: [] as string[], redirectedTo: null };
  const second = { ...structuredClone(first), id: 'local-second', name: 'Лесной Квартал', address: 'ул. Лесная, 25' };
  const company = { ...structuredClone(demo.companies[0]!), id: 'local-company', name: 'ТОО «Самостоятельная Компания»', formerNames: [], materialIds: [] as string[] };
  company.legalEntities = [{ ...company.legalEntities[0]!, id: 'local-legal', name: company.name, formerNames: [], bin: '240140001234' }];
  const body = Buffer.from(`<main><p>ЖК «${first.name}» в Оскемене, ${first.address}. Работы продолжаются.</p><p>ЖК «${second.name}» в Оскемене, ${second.address}. Отдельный объект.</p><p>${company.name}, БИН 240140001234, заключила корпоративный договор, без связи с ЖК.</p></main><nav>Алматы — другие проекты</nav>`);
  const url = 'https://example.org/offline-material';
  const document = { body, url, requestedUrl: url, contentType: 'text/html', fetchedAt: '2026-10-17T00:00:00Z', status: 200, headers: {} };
  const capture = await buildMaterialCapture({ document });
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
