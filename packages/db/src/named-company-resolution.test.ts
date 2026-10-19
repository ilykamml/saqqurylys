import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { publicWebSearchAdapter } from '../../connectors/src/adapters/public-web.js';
import { createDemoData, UNKNOWN_DATE } from '../../domain/src/demo.js';
import { createJobInState } from './queue.js';
import { emptyState } from './state.js';
import { applySourceIdentity } from './source-links.js';
import { claimEvidenceIds, currentNamedCompanyClaim, namedCompanyClaims, observeNamedCompanies, pendingNamedCompanies, projectDeveloperStatements } from './named-company-resolution.js';

function fixture() {
  const state = emptyState('production');
  const demo = createDemoData();
  const project = structuredClone(demo.projects[0]!);
  Object.assign(project, { id: 'named-project-a', name: 'Берег А', participants: [], companyId: null, dataset: 'production', synthetic: false, redirectedTo: null });
  state.projects.push(project);
  const root = createJobInState(state, { kind: 'discovery', key: 'named-request-a', subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id } });
  const child = createJobInState(state, { kind: 'discovery', key: 'named-source-a', sourceId: 'public-web-search', payload: { operation: 'research-source', researchRequestId: root.id } });
  const name = 'ТОО «Компания Берега А»';
  const quote = `${name} по ЖК «Берег А»`;
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: 'shared-official-article', url: 'https://www.gov.kz/article', title: 'Строительство в Оскемене', kind: 'news', fetchedAt: '2026-10-16T00:00:00.000Z',
    rawHash: 'a'.repeat(64), significantHash: 'b'.repeat(64), normalizedHash: 'c'.repeat(64), parserVersion: 'captured-assertion-1', text: `${quote}. ТОО «Компания Берега Б» по ЖК «Берег Б». О застройщике`, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [],
    identity: { status: 'matched', subject: { type: 'project', id: project.id }, method: 'programmatic', evidence: [{ sourceUrl: 'https://www.gov.kz/article', locator: 'html:p:0', quote }], reasons: ['Captured target identity'] },
    metadata: { namedParticipants: [{ name, bin: null, role: 'mentioned', provenance: { sourceUrl: 'https://www.gov.kz/article', locator: 'html:p:0', quote } }] } };
  const material = structuredClone(demo.materials[0]!);
  Object.assign(material, { id: 'named-material', sourceId: normalized.sourceId, url: normalized.url, links: [], metadata: {}, dataset: 'production', synthetic: false });
  const version = structuredClone(material.versions[0]!);
  Object.assign(version, { id: 'named-material-v1', sourceVersionId: 'named-source-version', text: normalized.text, rawHash: normalized.rawHash, significantHash: normalized.significantHash, metadata: structuredClone(normalized.metadata),
    fragments: [{ id: 'preserved-original-fragment', materialId: material.id, sourceVersionId: 'named-source-version', extractionVersion: normalized.parserVersion, page: 1, locator: 'html:p:0', text: quote, public: false }] });
  material.versions = [version]; material.currentVersionId = version.id; state.materials.push(material);
  state.sourceVersions.push({ id: version.sourceVersionId, sourceRecordId: 'named-record', sourceId: normalized.sourceId, externalId: normalized.externalId, url: normalized.url, rawHash: normalized.rawHash, significantHash: normalized.significantHash,
    normalizedHash: normalized.normalizedHash, storageKey: null, publicStorageKey: null, contentType: 'text/html', byteLength: 100, fetchedAt: normalized.fetchedAt,
    sourceCreatedAt: UNKNOWN_DATE, publishedAt: UNKNOWN_DATE, sourceModifiedAt: UNKNOWN_DATE, status: 'available', metadata: structuredClone(normalized.metadata) });
  const target = { projectId: project.id, projectName: project.name, city: 'Оскемен' };
  applySourceIdentity(state, material, normalized, target);
  return { state, project, root, child, normalized, material, version, target, name };
}

test('observations retain target-local original null-BIN assertions before shared material metadata changes', () => {
  const { state, project, root, child, normalized, material, version, target, name } = fixture();
  const original = structuredClone(normalized);
  observeNamedCompanies(state, normalized, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
  observeNamedCompanies(state, normalized, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
  assert.equal(namedCompanyClaims(child).length, 1);
  assert.deepEqual(normalized, original, 'Claim observation never rewrites source text, hashes or bin:null');
  const otherProject = { ...structuredClone(project), id: 'named-project-b', name: 'Берег Б' }; state.projects.push(otherProject);
  const otherRoot = createJobInState(state, { kind: 'discovery', key: 'named-request-b', subject: { type: 'project', id: otherProject.id }, payload: { operation: 'research-request', projectId: otherProject.id } });
  const otherChild = createJobInState(state, { kind: 'discovery', key: 'named-source-b', sourceId: normalized.sourceId, payload: { operation: 'research-source', researchRequestId: otherRoot.id } });
  const other = structuredClone(normalized);
  other.identity!.subject = { type: 'project', id: otherProject.id };
  other.metadata.namedParticipants = [{ name: 'ТОО «Компания Берега Б»', bin: null, role: 'mentioned', provenance: { sourceUrl: other.url, locator: 'html:p:1', quote: 'ТОО «Компания Берега Б» по ЖК «Берег Б»' } }];
  const otherTarget = { ...target, projectId: otherProject.id, projectName: otherProject.name };
  applySourceIdentity(state, material, other, otherTarget);
  material.metadata.namedParticipants = other.metadata.namedParticipants;
  observeNamedCompanies(state, other, otherTarget, { requestId: otherRoot.id, sourceJobId: otherChild.id }, material.id, version.sourceVersionId);
  assert.deepEqual(pendingNamedCompanies(state, root.id).map(claim => claim.name), [name]);
  assert.deepEqual(pendingNamedCompanies(state, otherRoot.id).map(claim => claim.name), ['ТОО «Компания Берега Б»']);
  const claim = namedCompanyClaims(child)[0]!;
  assert.deepEqual(claimEvidenceIds(material, claim), ['preserved-original-fragment']);
  assert.equal(currentNamedCompanyClaim(state, otherRoot.id, claim), false, 'One request cannot reuse another target claim');
  material.links.find(link => link.subject.id === project.id)!.confirmed = false;
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), false);
  assert.equal(pendingNamedCompanies(state, otherRoot.id).length, 1, 'Withdrawing one target decision does not withdraw another on identical bytes');
});

test('an ambiguous identity, unrelated participant list, changed capture and removed source version cannot resolve a named graph claim', () => {
  const { state, root, child, normalized, material, version, target } = fixture();
  const unrelated = structuredClone(normalized);
  unrelated.metadata = {}; unrelated.participants = [{ name: 'ТОО «Посторонняя компания»', bin: null, role: 'mentioned', provenance: { sourceUrl: unrelated.url, locator: 'footer', quote: 'Посторонняя компания' } }];
  observeNamedCompanies(state, unrelated, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
  assert.deepEqual(namedCompanyClaims(child), [], 'Only explicit scoped namedParticipants/developer-link observations are eligible');
  normalized.identity!.status = 'ambiguous';
  observeNamedCompanies(state, normalized, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
  assert.deepEqual(namedCompanyClaims(child), []);
  normalized.identity!.status = 'matched';
  observeNamedCompanies(state, normalized, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
  const claim = namedCompanyClaims(child)[0]!;
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), true);
  state.sourceVersions[0]!.status = 'removed';
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), false);
  state.sourceVersions[0]!.status = 'available';
  version.rawHash = 'd'.repeat(64);
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), false, 'An older valid claim cannot resolve against a new selected capture');
});

test('a developer link needs its separately preserved self-name capture, including redirects; no synthetic public citation is added', () => {
  const { state, root, child, normalized, material, version, target } = fixture();
  const href = 'https://builder.example/about'; const finalUrl = 'https://builder.example/about-us?utm_source=project';
  const identification = { name: 'ТОО «Компания с собственного сайта»', bin: null, rawHash: 'd'.repeat(64), requestedUrl: href,
    provenance: { sourceUrl: finalUrl, locator: 'html:footer:identification', quote: 'ТОО «Компания с собственного сайта»' } };
  normalized.metadata = { developerLinks: [{ url: href, relation: 'developer', status: 'candidate', provenance: { sourceUrl: normalized.url, locator: 'html:a:0', quote: 'О застройщике' }, selfIdentification: identification }] };
  normalized.text = normalized.text.replace('О застройщике', '').trim();
  version.text = normalized.text;
  const original = structuredClone(normalized);
  observeNamedCompanies(state, normalized, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
  const claim = namedCompanyClaims(child)[0]!;
  assert.ok(claim); assert.equal(claim.role, 'developer'); assert.equal(currentNamedCompanyClaim(state, root.id, claim), false);
  const corporate = structuredClone(material); corporate.id = 'corporate-material'; corporate.url = 'https://builder.example/about-us'; corporate.links = []; corporate.metadata = { publisherIdentificationOnly: true, selfIdentification: identification };
  const capture = { ...structuredClone(version), id: 'corporate-material-v1', sourceVersionId: 'corporate-source-version', rawHash: identification.rawHash, metadata: { selfIdentification: identification }, fragments: [] };
  corporate.versions = [capture]; corporate.currentVersionId = capture.id; state.materials.push(corporate);
  state.sourceVersions.push({ ...structuredClone(state.sourceVersions[0]!), id: capture.sourceVersionId, rawHash: capture.rawHash, url: finalUrl, metadata: { selfIdentification: identification } });
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), true);
  version.rawHash = 'e'.repeat(64);
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), false, 'A DOM-only anchor cannot outlive its selected parent raw capture');
  version.rawHash = normalized.rawHash;
  assert.deepEqual(claimEvidenceIds(material, claim), [], 'Missing public role/self-name fragments must not be fabricated');
  assert.deepEqual(capture.fragments, []); assert.equal(identification.bin, null);
  assert.deepEqual(normalized, original, 'The DOM-only anchor never gets copied into the selected body');
  capture.rawHash = 'e'.repeat(64);
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), false, 'A different raw corporate capture cannot identify the parent developer link');
  capture.rawHash = identification.rawHash;
  capture.metadata.selfIdentification = { ...identification, name: 'ТОО «Оператор обработки персональных данных»' };
  assert.equal(currentNamedCompanyClaim(state, root.id, claim), false, 'A changed corporate self-identification cannot inherit the original legal-name match');
});

test('only a current DOM-revalidated developer anchor can observe a self-name outside the filtered parent body', async () => {
  for (const scenario of ['current', 'href', 'locator', 'removed', 'text', 'parent-url', 'ordinary-participant'] as const) {
    const { state, root, child, normalized: original, material, version, target } = fixture();
    const corporateUrl = 'https://builder.example/about';
    const identification = { name: 'ТОО «Компания Берега А»', bin: null, rawHash: 'd'.repeat(64),
      provenance: { sourceUrl: corporateUrl, locator: 'html:footer:identification', quote: 'ТОО «Компания Берега А»' } };
    const link = { url: corporateUrl, relation: 'developer', provenance: { sourceUrl: original.url, locator: 'html:a:0', quote: 'О застройщике' }, selfIdentification: identification };
    if (scenario === 'href') link.url = 'https://fabricated.example/about';
    if (scenario === 'locator') link.provenance.locator = 'html:a:99';
    if (scenario === 'parent-url') link.provenance.sourceUrl = 'https://unrelated.example/project';
    const anchor = scenario === 'removed' ? '' : `<a href="${corporateUrl}">${scenario === 'text' ? 'О девелопере' : 'О застройщике'}</a>`;
    const html = `<html><title>${target.projectName}</title><main><h1>ЖК ${target.projectName}</h1><p>ЖК ${target.projectName} в Оскемене.</p></main><footer>${anchor}</footer></html>`;
    const document = { body: new TextEncoder().encode(html), url: original.url, requestedUrl: original.url,
      contentType: 'text/html', fetchedAt: original.fetchedAt, status: 200, headers: {} };
    const normalized = await publicWebSearchAdapter.normalize({
      access: { status: 'available', message: 'Captured parent DOM', checkedAt: original.fetchedAt },
      record: { externalId: original.externalId, url: original.url, data: { target, developerLinks: [link] } }, document,
    });
    assert.equal(normalized.identity?.status, 'matched', scenario);
    assert.equal(normalized.text.includes('О застройщике'), false, 'Footer text remains excluded from the selected body');
    if (scenario === 'ordinary-participant') {
      normalized.metadata.developerLinks = [];
      normalized.metadata.namedParticipants = [{ name: identification.name, bin: null, role: 'mentioned', provenance: link.provenance }];
    }
    Object.assign(version, { rawHash: normalized.rawHash, significantHash: normalized.significantHash, text: normalized.text, metadata: structuredClone(normalized.metadata) });
    Object.assign(state.sourceVersions[0]!, { rawHash: normalized.rawHash, significantHash: normalized.significantHash, normalizedHash: normalized.normalizedHash });
    applySourceIdentity(state, material, normalized, target);
    observeNamedCompanies(state, normalized, target, { requestId: root.id, sourceJobId: child.id }, material.id, version.sourceVersionId);
    const claims = namedCompanyClaims(child);
    assert.equal(claims.length, scenario === 'current' ? 1 : 0, `${scenario}: stale record data and ordinary participants cannot borrow the developer-anchor exception`);
    if (scenario === 'current') {
      assert.equal(claims[0]!.bin, null); assert.equal(claims[0]!.role, 'developer');
      assert.equal(currentNamedCompanyClaim(state, root.id, claims[0]!), false, 'DOM proof alone does not replace the separately preserved corporate capture');
      assert.deepEqual(claimEvidenceIds(material, claims[0]!), [], 'No synthetic public anchor fragment is created');
    }
  }
});

test('6104 a current confirmed non-KHC source displays its developer name and provenance without inventing a legal identity', () => {
  const { state, project, material, version } = fixture();
  const name = 'ATQ corporate', quote = `Застройщик: ${name}`;
  const provenance = { sourceUrl: material.url!, locator: 'html:.developer-name', quote };
  version.metadata = { namedParticipants: [{ name, bin: null, role: 'developer', provenance }] };
  version.text = quote;
  version.fragments[0]!.text = quote;
  const legalBefore = structuredClone({ companyId: project.companyId, participants: project.participants, companies: state.companies });
  const statements = projectDeveloperStatements(project.id, [material], true);
  assert.equal(statements.length, 1);
  assert.deepEqual({ name: statements[0]!.name, bin: statements[0]!.bin, status: statements[0]!.status },
    { name, bin: null, status: 'source_reported' });
  assert.equal(statements[0]!.materialVersionId, version.id);
  assert.equal(statements[0]!.sourceVersionId, version.sourceVersionId);
  assert.equal(statements[0]!.rawHash, version.rawHash);
  assert.deepEqual(statements[0]!.provenance, provenance);
  assert.deepEqual({ companyId: project.companyId, participants: project.participants, companies: state.companies }, legalBefore);
  assert.deepEqual(projectDeveloperStatements(project.id, [material], false), [], 'A private original is not a public developer disclosure');
  material.rights = 'public';
  version.fragments[0]!.public = true;
  assert.equal(projectDeveloperStatements(project.id, [material], false).length, 1);
  material.links[0]!.confirmed = false;
  assert.deepEqual(projectDeveloperStatements(project.id, [material], true), [], 'Unconfirmed project candidates remain candidates');
  material.links[0]!.confirmed = true;
  provenance.sourceUrl = 'https://other.example/project';
  assert.deepEqual(projectDeveloperStatements(project.id, [material], true), [], 'A foreign source cannot supply this capture claim');
  provenance.sourceUrl = material.url!;
  version.text = 'Другой выбранный текст';
  assert.deepEqual(projectDeveloperStatements(project.id, [material], true), [], 'A stale quotation cannot survive the current text');
  version.text = quote;
  material.metadata.namedParticipants = version.metadata.namedParticipants;
  version.metadata = {};
  assert.deepEqual(projectDeveloperStatements(project.id, [material], true), [], 'Mutable material metadata cannot replace a missing current-version assertion');
});
