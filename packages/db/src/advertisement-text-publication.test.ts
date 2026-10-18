import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { contentHashes, sha256 } from '../../connectors/src/hash.js';
import type { FetchedDocument, NormalizedSourceRecord, SourceTarget } from '../../connectors/src/types.js';
import { createRegions, UNKNOWN_DATE } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import type { Material, MaterialVersion, Project, Source } from '../../domain/src/index.js';
import { hasNativeAdvertisementQuotationPurpose, prepareNativeAdvertisementQuotation } from './advertisement-text-publication.js';
import { prepareSourcePublication, publicNativeAdvertisementQuotation, quotationPublicationSize } from './publication.js';
import { createInternalAuthFixture } from './test-support/internal-auth-fixture.js';

interface QuotationFixture { source: Source; target: SourceTarget; normalized: NormalizedSourceRecord; document: FetchedDocument; first: string; second: string }

/** Typed acquisition fixture: publication is exercised here, not publisher DOM discovery or a live model. */
function fixture(platform: 'meta-ads' | 'google-ads', selectedTarget?: SourceTarget): QuotationFixture {
  const target = selectedTarget ?? { projectId: 'quotation-project', projectName: 'Сынақ', city: 'Оскемен' };
  const first = `ЖК «${target.projectName}» в городе ${target.city}.`;
  const second = `В городе ${target.city} показаны квартиры ЖК «${target.projectName}».`;
  const text = `${first}\n\n${second}\n\n${'Приватное пояснение условий креатива. '.repeat(5)}`.trim();
  const nativeId = platform === 'meta-ads' ? '123456' : 'CR654321';
  const actor = platform === 'meta-ads' ? '987654' : 'AR123456';
  const url = platform === 'meta-ads' ? `https://www.facebook.com/ads/library/?id=${nativeId}&country=KZ`
    : `https://adstransparency.google.com/advertiser/${actor}/creative/${nativeId}?region=KZ`;
  const captureUrl = platform === 'meta-ads' ? 'https://www.facebook.com/ads/library/?country=KZ&q=Сынақ'
    : 'https://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById?authuser=0';
  const locator = platform === 'meta-ads' ? `html:library-id:${nativeId}` : `json:1[id=${nativeId}]/native-creative`;
  const cardText = `Source account, Астана. Library ID: ${nativeId}\n${text}`;
  const body = Buffer.from(platform === 'meta-ads' ? `<html><body>${cardText}</body></html>` : JSON.stringify({ '1': {
    '1': actor, '2': nativeId, '5': [{ '3': { '2': `<div>${text}</div>` } }], '17': [{ '1': 2398 }],
  } }));
  const fetchedAt = '2026-10-16T12:00:00.000Z';
  const hashes = contentHashes(body, { nativeId, actor, text });
  const source = createSources().find(item => item.id === platform)!;
  source.enabled = true;
  source.config = { ...source.config, automatedCollection: true, aiUse: false, publicDisplay: false, publicFacts: true };
  delete source.config.publicQuotations;
  const normalized: NormalizedSourceRecord = { sourceId: platform, externalId: nativeId, url,
    title: `${platform === 'meta-ads' ? 'Meta Ads Library' : 'Google Ads Transparency'} — объявление ${nativeId}`,
    kind: 'advertisement', fetchedAt, ...hashes, parserVersion: 'advertising-8', text,
    pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator }] }], extractionStatus: 'ready',
    dates: [], participants: [], geometries: [], provenance: [{ sourceUrl: url, locator, quote: cardText }], warnings: [],
    identity: { status: 'matched', subject: { type: 'project', id: target.projectId! }, method: 'programmatic',
      evidence: [{ sourceUrl: url, locator: `text:offset:0-${first.length}`, quote: first }], reasons: [] },
    metadata: { id: nativeId, advertiserId: actor, text, cardText, adUrl: url, sourceUrl: captureUrl, target, transport: platform === 'meta-ads' ? 'browser' : 'google-native-http',
      verifiedFilters: { country: 'KZ', ...(platform === 'google-ads' ? { countryProof: 'lookup:1.17[1=2398]' } : {}) },
      creativeTextStatus: 'source_text', aiUsePermitted: false, publicDisplayPermitted: false, rawPublicDisplay: false, publicFactsPermitted: true,
      publicProjection: { kind: 'facts', text: JSON.stringify({ creativeId: nativeId, country: 'KZ' }), basis: 'Фактические нативные поля без копии креатива.' },
      nativeCreativeTextProof: { version: 'native-creative-text-1', platform, nativeId, advertiserId: actor, country: 'KZ',
        countryProof: platform === 'meta-ads' ? 'visible-native-country-filter' : 'lookup:1.17[1=2398]', transport: platform === 'meta-ads' ? 'browser' : 'google-native-http',
        sourceUrl: url, captureUrl, captureRawHash: hashes.rawHash, copyTextHash: sha256(text), locator, mode: 'source_text' },
      ...(platform === 'google-ads' ? { googleNative: { lookupResponseSha256: hashes.rawHash, countryEntry: { '1': 2398 } } } : {}) } };
  return { source, target, normalized, first, second, document: { body, url: captureUrl, requestedUrl: captureUrl,
    contentType: platform === 'meta-ads' ? 'text/html' : 'application/json', fetchedAt, status: 200, headers: {} } };
}

function published(value: QuotationFixture): { material: Material; version: MaterialVersion } {
  const grant = prepareNativeAdvertisementQuotation(value.source, value.normalized, value.target, value.document);
  assert.ok(grant);
  value.normalized.metadata.nativeAdQuotation = grant;
  const publication = prepareSourcePublication(value.source, value.normalized, value.document);
  assert.ok(publication);
  const version: MaterialVersion = { id: 'native-mv', sourceVersionId: 'native-sv', version: 1, title: value.normalized.title,
    text: publication.text, extractionVersion: publication.extractionVersion, extractionStatus: 'ready',
    fragments: publication.pages.flatMap(page => page.fragments.map((fragment, index) => ({ id: `native-fragment-${index}`, materialId: 'native-material',
      sourceVersionId: 'native-sv', extractionVersion: publication.extractionVersion, page: page.number, locator: fragment.locator ?? '', text: fragment.text, public: true }))),
    createdAt: value.normalized.fetchedAt, sourceCreatedAt: UNKNOWN_DATE, publishedAt: UNKNOWN_DATE, fetchedAt: value.normalized.fetchedAt,
    storageKey: `private/${value.normalized.rawHash.slice(0, 2)}/${value.normalized.rawHash}`, publicStorageKey: null, contentType: 'text/plain',
    rawHash: value.normalized.rawHash, significantHash: value.normalized.significantHash, metadata: { ...value.normalized.metadata, publicTextOnly: true }, terms: [] };
  const material: Material = { id: 'native-material', title: value.normalized.title, kind: 'advertisement', sourceId: value.source.id,
    sourceName: value.source.name, url: value.normalized.url, author: null, language: 'ru', rights: 'public', versions: [version], currentVersionId: version.id,
    links: [{ id: 'native-link', subject: { type: 'project', id: value.target.projectId! }, confirmed: true, partIds: [], legalEntityId: null,
      basis: 'Synthetic subject association, not advertiser ownership', validFrom: null, validTo: null }],
    report: { status: 'missing', lastError: null, report: null, history: [] }, timeline: [], synthetic: true, dataset: 'production',
    originalPublicationId: null, repostIds: [], metadata: {} };
  return { material, version };
}

for (const platform of ['meta-ads', 'google-ads'] as const) test(`${platform} publishes exact bounded native copy with publisher attribution, not account prose or whole HTML`, () => {
  const value = fixture(platform);
  const { material, version } = published(value);
  const quote = publicNativeAdvertisementQuotation(value.source, material, version)!;
  assert.ok(quote);
  assert.equal(quote.text, value.first);
  assert.equal(quote.authors.length, 0);
  assert.match(quote.publisher, platform === 'meta-ads' ? /страница 987654/ : /рекламодатель AR123456/);
  assert.ok(version.fragments.some(fragment => fragment.locator === 'public-facts:text'));
  assert.ok(version.fragments.some(fragment => fragment.text === value.first && fragment.locator?.startsWith('public-native-ad-quotation:')));
  assert.equal(version.text.includes(value.normalized.text), false);
  assert.equal(version.text.includes('Source account'), false);
  assert.ok(quote.text.length <= value.normalized.text.length * 0.2);
  material.metadata.nativeAdQuotation = { text: 'Current metadata must not replace the selected capture' };
  assert.equal(publicNativeAdvertisementQuotation(value.source, material, version)?.text, value.first);
  assert.equal(publicNativeAdvertisementQuotation({ ...value.source, config: { ...value.source.config, publicQuotations: false } }, material, version), undefined);
  material.links[0]!.confirmed = false;
  assert.equal(publicNativeAdvertisementQuotation(value.source, material, version), undefined);
});

test('ready Meta collector preserves its permitted native quotation through publication and selected-version reading', () => {
  const value = fixture('meta-ads');
  value.normalized.parserVersion = 'meta-ready-1';
  value.normalized.metadata.transport = 'meta-ready-collector';
  const body = Buffer.from(JSON.stringify({ id: value.normalized.externalId, text: value.normalized.text }));
  value.document = { ...value.document, contentType: 'application/json', body };
  value.normalized.rawHash = sha256(body);
  value.normalized.metadata.nativeCreativeTextProof = {
    ...value.normalized.metadata.nativeCreativeTextProof as Record<string, unknown>,
    transport: 'meta-ready-collector', countryProof: 'request:countries=[KZ]',
    captureRawHash: value.normalized.rawHash, locator: `json:meta-ad:${value.normalized.externalId}`,
  };
  const { material, version } = published(value);
  assert.ok(version.fragments.some(fragment => fragment.text === value.first && fragment.locator?.startsWith('public-native-ad-quotation:')));
  assert.equal(publicNativeAdvertisementQuotation(value.source, material, version)?.text, value.first);
  assert.equal(publicNativeAdvertisementQuotation({ ...value.source, config: { ...value.source.config, publicQuotations: false } }, material, version), undefined);
  material.links[0]!.confirmed = false;
  assert.equal(publicNativeAdvertisementQuotation(value.source, material, version), undefined);
});

test('native quotation never promotes a legacy private version or empty creative from account-city metadata', () => {
  const value = fixture('meta-ads');
  const { material, version } = published(value);
  const legacy = { ...version, id: 'legacy-mv', extractionVersion: 'advertising-7:public-facts-1', metadata: { ...version.metadata, nativeAdQuotation: null } };
  material.metadata = { ...value.normalized.metadata };
  assert.equal(publicNativeAdvertisementQuotation(value.source, material, legacy), undefined);
  value.normalized.parserVersion = 'advertising-7';
  assert.equal(prepareNativeAdvertisementQuotation(value.source, value.normalized, value.target, value.document), undefined);
  value.normalized.parserVersion = 'advertising-8';
  value.normalized.text = '';
  value.normalized.extractionStatus = 'partial';
  assert.ok(String(value.normalized.metadata.cardText).includes('Астана'));
  assert.equal(prepareNativeAdvertisementQuotation(value.source, value.normalized, value.target, value.document), undefined);
});

test('native quotation rejects failed captures, unverified country, forged copy and wrong native IDs', () => {
  for (const platform of ['meta-ads', 'google-ads'] as const) {
    const value = fixture(platform);
    assert.equal(prepareNativeAdvertisementQuotation(value.source, value.normalized, value.target, { ...value.document, status: 403 }), undefined);
    for (const metadata of [
      { ...value.normalized.metadata, verifiedFilters: { country: 'US' } },
      { ...value.normalized.metadata, text: 'Account prose replacing the captured creative' },
      { ...value.normalized.metadata, id: '999999' },
      { ...value.normalized.metadata, transport: 'meta-library-api' },
    ]) assert.equal(prepareNativeAdvertisementQuotation(value.source, { ...value.normalized, metadata }, value.target, value.document), undefined);
    assert.equal(prepareNativeAdvertisementQuotation(value.source, { ...value.normalized, identity: { status: 'ambiguous', subject: null, method: 'programmatic', evidence: [], reasons: [] } }, value.target, value.document), undefined);
  }
});

test('native quotations share the source-copy union allowance across derived versions and duplicate excerpts cost no fresh allowance', () => {
  const first = fixture('meta-ads');
  const { material, version } = published(first);
  const next = fixture('meta-ads');
  next.normalized.identity!.evidence = [{ sourceUrl: next.normalized.url, locator: `text:offset:${next.normalized.text.indexOf(next.second)}-${next.normalized.text.indexOf(next.second) + next.second.length}`, quote: next.second }];
  const second = published(next).version;
  second.id = 'native-mv-two';
  assert.ok(quotationPublicationSize(first.normalized.text, [first.first, next.second]) > Math.floor(first.normalized.text.length * 0.2));
  material.versions.push(second);
  assert.equal(publicNativeAdvertisementQuotation(first.source, material, version), undefined);
  second.fragments = structuredClone(version.fragments);
  assert.equal(publicNativeAdvertisementQuotation(first.source, material, version)?.text, first.first);
});

test('a malformed native-purpose marker stays file-restricted rather than becoming an original', () => {
  assert.equal(hasNativeAdvertisementQuotationPurpose({ metadata: { nativeAdQuotation: { damaged: true } } }), true);
  assert.equal(hasNativeAdvertisementQuotationPurpose({ fragments: [{ locator: 'public-native-ad-quotation:text:0-20' }] }), true);
  assert.equal(hasNativeAdvertisementQuotationPurpose({ metadata: { nativeAdQuotation: null }, fragments: [{ locator: 'public-facts:text' }] }), false);
});

/** Real isolated SQL/archive/authenticated route: no source fetch, model or production source mutation. */
test('native quotation ingestion preserves old private versions, enforces cumulative budget and blocks authenticated GET/HEAD originals before DTO filtering',
  { skip: process.env.SAQ_NATIVE_AD_QUOTATION_INTEGRATION !== '1', timeout: 60_000 }, async t => {
    const savedEnvironment = { ...process.env };
    const databaseName = `saq_native_quote_${randomUUID().replaceAll('-', '')}`;
    const directory = await mkdtemp(join(tmpdir(), 'saq-native-quote-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    let cleanupAccess: (() => void) | undefined;
    try {
      await admin.connect(); await admin.query(`CREATE DATABASE ${databaseName}`); created = true;
      const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = databaseUrl.href; process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory; delete process.env.REDIS_URL;
      const access = createInternalAuthFixture(directory); cleanupAccess = access.cleanup;
      const { migrate } = await import('./migrate.js');
      const { getPool, closeDatabase: close } = await import('./client.js'); closeDatabase = close;
      const { mutateState } = await import('./state.js');
      const { ingestSourceRecord } = await import('./ingest.js');
      const { getMaterial, getPublicMaterialFileMetadata } = await import('./service.js');
      const { storage } = await import('./storage.js');
      await migrate();
      await mutateState(state => {
        state.regions = createRegions();
        for (const region of state.regions) if (region.id === 'oskemen' || region.id === 'east-kazakhstan') region.publicEnabled = true;
        state.sources = createSources().filter(source => source.id === 'meta-ads' || source.id === 'homeportal-detail').map(source => ({ ...source, enabled: true,
          coverage: [], config: { ...source.config, automatedCollection: true, aiUse: false, publicDisplay: false, publicFacts: true } }));
      }, { forceDatabase: true });
      const initial = fixture('meta-ads');
      const projectRecord: NormalizedSourceRecord = { ...initial.normalized, sourceId: 'homeportal-detail', externalId: 'quotation-native-project',
        url: 'https://homeportal.kz/ru/projects/quotation-native-project', kind: 'project', identity: undefined,
        metadata: { aiUsePermitted: false, publicDisplayPermitted: false }, project: { name: 'Сынақ', address: 'Искусственная улица, 10', stage: 'unknown', parts: [] } };
      const projectSaved = await ingestSourceRecord({ normalized: projectRecord, regionId: 'oskemen' });
      assert.ok(projectSaved.projectId);
      const project = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [projectSaved.projectId])).rows[0]!.payload;
      const value = fixture('meta-ads', { projectId: project.id, projectName: project.name, city: project.city });
      const legacyNormalized = { ...value.normalized, parserVersion: 'advertising-7' };
      const legacy = await ingestSourceRecord({ normalized: legacyNormalized, document: value.document, target: value.target, regionId: 'oskemen' });
      const before = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [legacy.materialId])).rows[0]!.payload;
      const oldVersion = structuredClone(before.versions[0]!);
      const current = await ingestSourceRecord({ normalized: value.normalized, document: value.document, target: value.target, regionId: 'oskemen' });
      assert.equal(current.materialId, legacy.materialId);
      assert.equal((await ingestSourceRecord({ normalized: value.normalized, document: value.document, target: value.target, regionId: 'oskemen' })).extractionChanged, false);
      const internal = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [current.materialId])).rows[0]!.payload;
      assert.deepEqual(internal.versions[0], oldVersion);
      const nativeVersion = internal.versions.find(version => version.id === internal.currentVersionId)!;
      assert.ok(nativeVersion.fragments.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')));
      assert.equal(nativeVersion.publicStorageKey, null);
      const publicCopyHash = sha256(nativeVersion.text);
      await assert.rejects(storage.get(`public/${publicCopyHash.slice(0, 2)}/${publicCopyHash}`), { code: 'ENOENT' });
      const api = (await getMaterial(current.materialId))!;
      assert.equal(api.versions.find(version => version.id === nativeVersion.id)?.publicFileAvailable, false);
      assert.equal(JSON.stringify(api).includes(value.normalized.text), false);
      assert.equal(JSON.stringify(api).includes('Source account'), false);
      assert.equal(api.versions[0]!.fragments.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')), false);
      const nativeFragment = api.versions.find(version => version.id === nativeVersion.id)!.fragments.find(fragment => fragment.locator?.startsWith('public-native-ad-quotation:'))!;
      assert.equal(nativeFragment.text, value.first);
      assert.equal(nativeFragment.attribution?.publisher, 'Meta Ad Library — страница 987654');
      // Seed an additional derived version in this isolated DB; persisted versions stay immutable.
      // Its stale public pointer must not bypass purpose admission on direct GET or HEAD.
      const staleFile = await storage.put(Buffer.from(value.normalized.text), 'public');
      const staleVersion: MaterialVersion = { ...structuredClone(nativeVersion), id: `${current.materialId}-v${nativeVersion.version + 1}`,
        version: nativeVersion.version + 1, createdAt: new Date().toISOString(), publicStorageKey: staleFile.key,
        extractionVersion: `${nativeVersion.extractionVersion}:stale-public-pointer-fixture`, fragments: [] };
      staleVersion.fragments = nativeVersion.fragments.map((fragment, index) => ({ ...fragment, id: `${staleVersion.id}-fragment-${index + 1}`,
        materialVersionId: staleVersion.id, extractionVersion: staleVersion.extractionVersion }));
      await mutateState(state => {
        const material = state.materials.find(item => item.id === current.materialId)!;
        material.versions.push(staleVersion); material.currentVersionId = staleVersion.id;
      }, { scope: { materialIds: [current.materialId] } });
      const seeded = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [current.materialId])).rows[0]!.payload;
      assert.deepEqual(seeded.versions.find(version => version.id === nativeVersion.id), nativeVersion);
      assert.equal((await getMaterial(current.materialId))!.versions.find(version => version.id === staleVersion.id)?.publicFileAvailable, false);
      const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
        return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : nextResolve(specifier, context);
      } });
      let fileRoute: typeof import('../../../apps/web/app/api/materials/[id]/file/route.js');
      try { fileRoute = await import('../../../apps/web/app/api/materials/[id]/file/route.js'); } finally { hooks.deregister(); }
      const file = (method: 'GET' | 'HEAD', authenticated = true) => fileRoute.GET(new Request(
        `${access.origin}/api/materials/${current.materialId}/file?version=${staleVersion.id}`, { method, headers: authenticated ? access.headers : { host: access.host } }),
      { params: Promise.resolve({ id: current.materialId }) });
      assert.equal((await file('GET', false)).status, 401);
      const assertRestricted = async () => {
        assert.equal(await getPublicMaterialFileMetadata(current.materialId, staleVersion.id), null);
        for (const method of ['GET', 'HEAD'] as const) {
          const response = await file(method);
          assert.equal(response.status, 404);
          assert.equal((await response.text()).includes(value.normalized.text), false);
        }
      };
      await assertRestricted();
      await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.publicQuotations = false; }, { scope: { sourceIds: ['meta-ads'] } });
      assert.equal((await getMaterial(current.materialId))!.versions.find(version => version.id === nativeVersion.id)!.fragments.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')), false);
      await assertRestricted();
      await mutateState(state => { delete state.sources.find(source => source.id === 'meta-ads')!.config.publicQuotations; state.regions.find(region => region.id === 'oskemen')!.publicEnabled = false; }, { forceDatabase: true });
      assert.equal((await getMaterial(current.materialId))!.versions.find(version => version.id === nativeVersion.id)!.fragments.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')), false);
      await assertRestricted();
      await mutateState(state => { state.regions.find(region => region.id === 'oskemen')!.publicEnabled = true; state.materials.find(material => material.id === current.materialId)!.links.forEach(link => { link.confirmed = false; }); }, { forceDatabase: true });
      assert.equal((await getMaterial(current.materialId))!.versions.find(version => version.id === nativeVersion.id)!.fragments.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')), false);
      await assertRestricted();
      await mutateState(state => { state.materials.find(material => material.id === current.materialId)!.links.forEach(link => { link.confirmed = true; }); }, { scope: { materialIds: [current.materialId] } });
      const next = structuredClone(value.normalized);
      next.identity!.evidence = [{ sourceUrl: next.url, locator: `text:offset:${next.text.indexOf(value.second)}-${next.text.indexOf(value.second) + value.second.length}`, quote: value.second }];
      assert.ok(prepareNativeAdvertisementQuotation(value.source, next, value.target, value.document), 'Each quote alone is valid');
      assert.ok(quotationPublicationSize(next.text, [value.first, value.second]) > Math.floor(next.text.length * 0.2));
      const bounded = await ingestSourceRecord({ normalized: next, document: value.document, target: value.target, regionId: 'oskemen' });
      const afterBudget = (await getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=$1', [bounded.materialId])).rows[0]!.payload;
      assert.equal(afterBudget.versions.find(version => version.id === afterBudget.currentVersionId)!.fragments.some(fragment => fragment.locator?.startsWith('public-native-ad-quotation:')), false);
      assert.deepEqual(afterBudget.versions[0], oldVersion);
    } finally {
      cleanupAccess?.();
      if (closeDatabase) await closeDatabase();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end(); await rm(directory, { recursive: true, force: true });
      for (const key of Object.keys(process.env)) if (!(key in savedEnvironment)) delete process.env[key];
      Object.assign(process.env, savedEnvironment);
    }
  });
