import assert from 'node:assert/strict';
import test from 'node:test';
import { SafeHttpClient } from '../../../packages/connectors/src/index.js';
import { getAdapter } from '../../../packages/connectors/src/registry.js';
import type { DiscoveryResult, FetchResult, HttpRequestOptions, HttpResult, NormalizedSourceRecord, SourceRecord } from '../../../packages/connectors/src/types.js';
import type { Region, Source } from '../../../packages/domain/src/index.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { runMicroSearchHub, type RunMicroSearchHubInput } from './micro-search-hub.js';

const checkedAt = '2026-10-21T00:00:00.000Z';
const access = { status: 'available' as const, message: 'Fixture operation', checkedAt };
const emptyCoverage = { complete: false as const, description: 'Single bounded fixture request', limitations: [] };
const memoryStorage = () => {
  const files = new Map<string, Uint8Array>();
  return {
    async put(bytes: Uint8Array) {
      const key = `private/${files.size.toString(16).padStart(2, '0')}/${String(files.size).padStart(64, '0')}`;
      files.set(key, bytes.slice());
      return { key, hash: String(files.size).padStart(64, '0'), byteLength: bytes.byteLength };
    },
    async get(key: string) { const bytes = files.get(key); if (!bytes) throw new Error('missing fixture key'); return bytes.slice(); },
  };
};
function source(id: string): Source {
  const result = structuredClone(createSources().find(item => item.id === id)!);
  result.enabled = true;
  result.discoveryEnabled = true;
  return result;
}
function input(sources: Source[], signal = new AbortController().signal, acquisitionCutoffAt = new Date(Date.now() + 5_000).toISOString(),
  storage: ReturnType<typeof memoryStorage> = memoryStorage(), name = 'Fixture ЖК'): RunMicroSearchHubInput {
  const region: Region = { id: 'oskemen', name: 'Оскемен', nameKk: 'Өскемен', kind: 'city', parentId: null, discoveryEnabled: true,
    publicEnabled: true, schedulesEnabled: true, fillStatus: 'ready', timezone: 'Asia/Almaty', externalIds: {} };
  return { name, city: 'Оскемен', region, sources, storage, signal,
    runId: 'micro-hub-test', startedAt: new Date().toISOString(), acquisitionCutoffAt,
    endToEndDeadlineAt: new Date(Date.now() + 300_000).toISOString() };
}
function record(externalId: string): SourceRecord {
  return { externalId, url: `https://krisha.kz/a/show/${externalId}`, title: 'Native apartment sale', kind: 'advertisement' };
}
function discovery(records: SourceRecord[], nextCursor?: string): DiscoveryResult {
  return { access, records, ...(nextCursor ? { nextCursor } : {}), coverage: emptyCoverage };
}

test('a fast source remains useful when an independent slow source fails', async t => {
  const krisha = getAdapter('krisha-projects');
  const news = getAdapter('google-news');
  const fastCompleted = Promise.withResolvers<void>();
  t.mock.method(krisha, 'discover', async () => {
    await fastCompleted.promise;
    throw new Error('fixture source failure');
  });
  t.mock.method(news, 'discover', async () => {
    fastCompleted.resolve();
    return discovery([]);
  });
  const result = await runMicroSearchHub(input([source('krisha-projects'), source('google-news')]), async () => {});
  assert.ok(result.attempts.some(attempt => attempt.sourceId === 'google-news' && attempt.access.status === 'available'));
  assert.ok(result.limitations.some(reason => reason.includes('fixture source failure')));
});

test('a repeated native sale continuation adds a discovery path without a second fetch', async t => {
  const adapter = getAdapter('krisha-projects');
  const sale = record('sale-6916');
  let discoveries = 0;
  let fetches = 0;
  t.mock.method(adapter, 'discover', async () => {
    discoveries += 1;
    return discovery([sale], discoveries === 1 ? 'sale-next' : undefined);
  });
  const body = Buffer.from('<main><p>Оригинал объявления.</p></main>');
  const document = { body, url: sale.url, requestedUrl: sale.url, contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} };
  t.mock.method(adapter, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => {
    fetches += 1;
    return { access, record: inputRecord, document };
  });
  const hashes = 'a'.repeat(64);
  const normalized: NormalizedSourceRecord = { sourceId: 'krisha-projects', externalId: sale.externalId, url: sale.url,
    title: 'Native apartment sale', kind: 'advertisement', fetchedAt: checkedAt, rawHash: hashes, normalizedHash: hashes,
    significantHash: hashes, parserVersion: 'fixture', text: 'Оригинал объявления.', pages: [], extractionStatus: 'ready',
    dates: [], participants: [], geometries: [], provenance: [], metadata: {}, warnings: [] };
  t.mock.method(adapter, 'normalize', async () => normalized);
  const result = await runMicroSearchHub(input([source('krisha-projects')]), async () => {});
  const acquired = result.materials.find(material => material.externalId === sale.externalId);
  assert.equal(discoveries, 2);
  assert.equal(fetches, 1);
  assert.equal(acquired?.paths.length, 2);
});

test('native normalization saves captures, resolves a matching project, and keeps unrelated scope unresolved', async t => {
  const adapter = getAdapter('krisha-projects');
  const cards: SourceRecord[] = [
    { externalId: 'matching-project', url: 'https://krisha.kz/complex/show/fixture/matching/', title: 'Fixture ЖК', kind: 'project' },
    { externalId: 'unrelated-project', url: 'https://krisha.kz/complex/show/fixture/unrelated/', title: 'Unrelated ЖК', kind: 'project' },
    { externalId: 'foreign-catalogue', url: 'https://krisha.kz/complex/show/fixture/foreign/', title: 'Навигация ЖК Fixture', kind: 'project' },
  ];
  t.mock.method(adapter, 'discover', async () => discovery(cards));
  t.mock.method(adapter, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => ({
    access, record: inputRecord, document: { body: Buffer.from('<main><p>Original native project phrase.</p></main>'), url: inputRecord.url,
      requestedUrl: inputRecord.url, contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} },
  }));
  t.mock.method(adapter, 'normalize', async (fetched: FetchResult): Promise<NormalizedSourceRecord> => {
    const fetchedRecord = fetched.record;
    const matching = fetchedRecord.externalId === 'matching-project';
    const foreignCatalogue = fetchedRecord.externalId === 'foreign-catalogue';
    const normalizedName = matching ? 'Fixture ЖК' : foreignCatalogue ? 'Fixture ЖК' : 'Unrelated ЖК';
    return { sourceId: 'krisha-projects', externalId: fetchedRecord.externalId, url: fetchedRecord.url,
      title: foreignCatalogue ? 'Навигация ЖК Fixture' : normalizedName, kind: 'project', fetchedAt: checkedAt,
      rawHash: 'b'.repeat(64), normalizedHash: 'c'.repeat(64), significantHash: 'd'.repeat(64),
      parserVersion: 'fixture', text: foreignCatalogue ? 'Foreign Developer mentioned in ЖК Fixture menu.' : normalizedName,
      pages: [], extractionStatus: 'ready', dates: [],
      participants: matching ? [{ name: 'Fixture Developer', bin: null, role: 'developer', provenance: { sourceUrl: fetchedRecord.url, locator: 'html:developer', quote: 'Fixture Developer' } }] :
        foreignCatalogue ? [{ name: 'Foreign Developer', bin: null, role: 'developer', provenance: { sourceUrl: fetchedRecord.url, locator: 'html:developer', quote: 'Foreign Developer' } }] : [],
      geometries: [], provenance: [],
      ...(foreignCatalogue ? {} : { project: { name: normalizedName, address: null, stage: 'construction' as const, parts: [] } }),
      ...(matching ? { identity: { status: 'ambiguous' as const, subject: null, method: 'programmatic' as const, evidence: [], reasons: ['Native card has no local project id.'] } } : {}),
      metadata: matching ? { nativeIdentityVerified: true, nativeDiscovery: { city: { id: 'oskemen-native', alias: 'oskemen', name: 'Оскемен', type: 'city' as const, hasComplexes: true } } } :
        foreignCatalogue ? { nativeCatalogue: { provider: 'korter', sourceUrl: fetchedRecord.url, sourceProjectId: 'foreign-project',
          name: 'Fixture ЖК', city: 'Алматы', developers: ['Foreign Developer'], parts: [{ sourcePartId: 'foreign-part', name: 'Foreign part' }],
          images: [], provenance: { sourceUrl: fetchedRecord.url, locator: 'fixture:native-catalogue', quote: 'Foreign catalogue' } } } : {},
      warnings: [] };
  });

  const storage = memoryStorage();
  const result = await runMicroSearchHub(input([source('krisha-projects')], undefined, undefined, storage), async () => {});
  const matching = result.materials.find(material => material.externalId === 'matching-project');
  const unrelated = result.materials.find(material => material.externalId === 'unrelated-project');
  const foreign = result.materials.find(material => material.externalId === 'foreign-catalogue');
  assert.ok(result.firstUsefulAt.developer);
  assert.equal(result.identity.status, 'resolved');
  assert.ok(matching?.normalizedKey);
  assert.ok(matching?.captureKey);
  const capture = JSON.parse(Buffer.from(await storage.get(matching!.captureKey!)).toString('utf8')) as { text: string; blocks: { start: number; end: number }[] };
  assert.ok(capture.blocks.some(block => capture.text.slice(block.start, block.end).includes('Original native project phrase.')));
  assert.equal(matching?.scope.kind, 'project');
  assert.equal(unrelated?.scope.kind, 'unresolved');
  assert.equal(unrelated?.admission.relation, 'candidate');
  assert.equal(foreign?.scope.kind, 'building');
  assert.equal(foreign?.admission.relation, 'candidate');
  assert.equal(result.buildings.find(building => building.sourcePartId === 'foreign-part')?.targetRelation, 'candidate');
  assert.ok(result.buildings.some(building => building.sourcePartId === 'foreign-part'));
});
test('native cards remain independent across discovery order, conflicting completions, and Homeportal object 84', async t => {
  const krisha = getAdapter('krisha-projects');
  const homeportal = getAdapter('homeportal-search');
  const cards = [record('satti-2'), record('satti')];
  const homeRecord: SourceRecord = { externalId: '84', url: 'https://homeportal.kz/objects-detail/84', title: 'Satti', kind: 'project' };
  t.mock.method(krisha, 'discover', async () => discovery(cards));
  t.mock.method(homeportal, 'discover', async () => discovery([homeRecord]));
  const documentFor = (inputRecord: SourceRecord) => ({ body: Buffer.from(`<main><p>${inputRecord.title}</p></main>`), url: inputRecord.url,
    requestedUrl: inputRecord.url, contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} });
  t.mock.method(krisha, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => ({ access, record: inputRecord, document: documentFor(inputRecord) }));
  t.mock.method(homeportal, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => ({ access, record: inputRecord, document: documentFor(inputRecord) }));
  t.mock.method(krisha, 'normalize', async (fetched: FetchResult): Promise<NormalizedSourceRecord> => {
    const card = fetched.record.externalId === 'satti' ? { id: 'satti', name: 'Satti', year: 2024 } : { id: 'satti-2', name: 'Satti 2', year: 2025 };
    const provenance = { sourceUrl: fetched.record.url, locator: 'fixture:part.completion.year', quote: String(card.year) };
    return { sourceId: 'krisha-projects', externalId: fetched.record.externalId, url: fetched.record.url, title: card.name, kind: 'project',
      fetchedAt: checkedAt, rawHash: '2'.repeat(64), normalizedHash: '3'.repeat(64), significantHash: '4'.repeat(64),
      parserVersion: 'fixture', text: card.name, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [],
      project: { name: card.name, address: null, stage: 'construction', parts: [] },
      metadata: { nativeCatalogue: { provider: 'korter', sourceUrl: fetched.record.url, sourceProjectId: card.id, name: card.name,
        city: 'Оскемен', nameProvenance: { sourceUrl: fetched.record.url, locator: 'fixture:project.name', quote: card.name },
        cityProvenance: { sourceUrl: fetched.record.url, locator: 'fixture:project.city', quote: 'Оскемен' }, developers: [],
        parts: [{ sourcePartId: 'shared', name: 'Очередь', completion: { year: card.year }, completionProvenance: provenance }],
        images: [], provenance: { sourceUrl: fetched.record.url, locator: 'fixture:catalogue', quote: card.name } } }, warnings: [] };
  });
  t.mock.method(homeportal, 'normalize', async (fetched: FetchResult): Promise<NormalizedSourceRecord> => {
    const provenance = { sourceUrl: fetched.record.url, locator: 'json:$.data.basicData.act_date', quote: '2026-01-15' };
    return { sourceId: 'homeportal-search', externalId: fetched.record.externalId, url: fetched.record.url, title: 'Satti', kind: 'project',
      fetchedAt: checkedAt, rawHash: '5'.repeat(64), normalizedHash: '6'.repeat(64), significantHash: '7'.repeat(64),
      parserVersion: 'fixture', text: 'Satti', pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [],
      project: { name: 'Satti', address: null, stage: 'construction', parts: [] },
      metadata: { sourceCity: { name: 'Оскемен' }, completionCard: { actualCompletion: { value: '2026-01-15', precision: 'day', provenance } } }, warnings: [] };
  });
  const result = await runMicroSearchHub(input([source('krisha-projects'), source('homeportal-search')]), async () => {});
  const satti = result.buildings.find(building => building.sourceProjectId === 'satti' && building.sourcePartId === 'shared');
  const satti2 = result.buildings.find(building => building.sourceProjectId === 'satti-2' && building.sourcePartId === 'shared');
  const homeportal84 = result.buildings.find(building => building.sourceId === 'homeportal-search' && building.sourceProjectId === '84');
  assert.deepEqual(satti?.observations.filter(item => item.field === 'completionYear').map(item => item.value), [2024]);
  assert.deepEqual(satti2?.observations.filter(item => item.field === 'completionYear').map(item => item.value), [2025]);
  assert.ok(satti && satti2 && satti.key !== satti2.key);
  assert.deepEqual(satti?.sameAs, []);
  assert.deepEqual(satti2?.sameAs, []);
  assert.equal(homeportal84?.sourcePartId, 'object');
  assert.equal(homeportal84?.observations.find(item => item.field === 'completion.actualCompletion')?.value, '2026-01-15');
});
test('a direct source block assigns an explicit phase to an unallocated part with its quote', async t => {
  const adapter = getAdapter('public-web-search');
  const publicSource = source('public-web-search');
  publicSource.config.automatedCollection = false;
  const post: SourceRecord = { externalId: 'construction-post', url: 'https://example.com/construction-post', title: 'Fixture ЖК3 — 7 очередь', kind: 'news' };
  const text = 'Fixture ЖК3: 7 очередь строится.';
  const document = { body: Buffer.from(`<main><p>${text}</p></main>`), url: post.url, requestedUrl: post.url,
    contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} };
  t.mock.method(adapter, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => ({ access, record: inputRecord, document }));
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: post.externalId, url: post.url, title: 'Fixture ЖК3 — 7 очередь', kind: 'news',
    fetchedAt: checkedAt, rawHash: '8'.repeat(64), normalizedHash: '9'.repeat(64), significantHash: 'a'.repeat(64), parserVersion: 'fixture',
    text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [],
    provenance: [{ sourceUrl: post.url, locator: 'html:main > p', quote: text }], metadata: {}, warnings: [] };
  t.mock.method(adapter, 'normalize', async (fetched: FetchResult) => ({ ...normalized, externalId: fetched.record.externalId }));
  const priorSearxngUrl = process.env.SEARXNG_URL;
  process.env.SEARXNG_URL = 'https://search-fixture.invalid';
  t.after(() => {
    if (priorSearxngUrl === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = priorSearxngUrl;
  });
  const indexJson = JSON.stringify({ results: [{ url: post.url, title: post.title, content: text }] });
  t.mock.method(globalThis, 'fetch', async () => new Response(indexJson, { headers: { 'content-type': 'application/json' } }));
  const liteUrl = 'https://lite.duckduckgo.com/lite/';
  const liteResult: HttpResult = { access, document: { body: Buffer.from(`<table><tr><td><a class="result-link" href="${post.url}">${post.title}</a></td></tr><tr><td class="result-snippet">${text}</td></tr></table>`),
    url: liteUrl, requestedUrl: liteUrl, contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} } };
  t.mock.method(SafeHttpClient.prototype, 'request', async () => liteResult);
  const result = await runMicroSearchHub(input([publicSource]), async () => {});
  const acquired = result.materials.find(material => material.canonicalUrl === post.url);
  assert.equal(acquired?.scope.kind, 'unallocated_part');
  assert.ok(acquired?.scope.kind === 'unallocated_part' && acquired.scope.label.includes('7'));
  assert.ok(acquired?.observations.some(observation => observation.field === 'projectPhase' &&
    observation.proof.some(proof => proof.locator === 'html:main > p' && proof.quote === text)));
});
test('an exact-name brand needs a same-block housing witness while permit text is retained', async t => {
  const adapter = getAdapter('public-web-search');
  const publicSource = source('public-web-search');
  publicSource.config.automatedCollection = false;
  const permitRecord: SourceRecord = { externalId: 'permit-result', url: 'https://example.com/permit-release', title: 'Официальный список разрешений', kind: 'news' };
  const brandUrl = 'https://example.com/consumer-brand';
  const brandTitle = 'Fixture ЖК Brand';
  const brandRecord: SourceRecord = { externalId: 'brand-result', url: brandUrl, title: brandTitle, kind: 'news' };
  const brandText = 'Fixture ЖК is an independent consumer product brand.';
  const text = 'Fixture ЖК включён в перечень объектов с разрешением местного исполнительного органа.';
  const document = { body: Buffer.from(`<main><p>${text}</p></main>`),
    url: permitRecord.url, requestedUrl: permitRecord.url, contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} };
  const brandDocument = { ...document, body: Buffer.from(`<main><p>${brandText}</p></main>`), url: brandRecord.url, requestedUrl: brandRecord.url };
  t.mock.method(adapter, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => ({
    access, record: inputRecord, document: inputRecord.url === brandRecord.url ? brandDocument : document,
  }));
  const normalized: NormalizedSourceRecord = { sourceId: 'public-web-search', externalId: permitRecord.externalId, url: permitRecord.url,
    title: 'Официальный список разрешений', kind: 'news', fetchedAt: checkedAt, rawHash: 'e'.repeat(64), normalizedHash: 'f'.repeat(64),
    significantHash: '1'.repeat(64), parserVersion: 'fixture', text, pages: [], extractionStatus: 'ready', dates: [], participants: [],
    geometries: [], provenance: [{ sourceUrl: permitRecord.url, locator: 'html:main > p', quote: text }], metadata: {}, warnings: [] };
  const brandNormalized: NormalizedSourceRecord = { ...normalized, externalId: brandRecord.externalId, url: brandUrl,
    title: brandTitle, text: brandText, provenance: [{ sourceUrl: brandUrl, locator: 'html:main > p', quote: brandText }] };
  t.mock.method(adapter, 'normalize', async (fetched: FetchResult) => {
    const normalizedRecord = fetched.record.url === brandRecord.url ? brandNormalized : normalized;
    return { ...normalizedRecord, externalId: fetched.record.externalId, url: fetched.record.url };
  });
  const storage = memoryStorage();
  const runInput = input([publicSource], undefined, undefined, storage);
  const permitQuery = `site:gov.kz разрешение "${runInput.name}"`;
  const requestedQueries: string[] = [];
  const priorSearxngUrl = process.env.SEARXNG_URL;
  const priorDdgsExecutable = process.env.DDGS_PYTHON_EXECUTABLE;
  process.env.SEARXNG_URL = 'https://search-fixture.invalid';
  process.env.DDGS_PYTHON_EXECUTABLE = '/bin/false';
  t.after(() => {
    if (priorSearxngUrl === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = priorSearxngUrl;
    if (priorDdgsExecutable === undefined) delete process.env.DDGS_PYTHON_EXECUTABLE;
    else process.env.DDGS_PYTHON_EXECUTABLE = priorDdgsExecutable;
  });
  const hits = [
    { url: permitRecord.url, title: permitRecord.title, content: text },
    { url: brandRecord.url, title: brandRecord.title, content: brandText },
  ];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const query = new URL(String(url)).searchParams.get('q') ?? '';
    requestedQueries.push(query);
    return new Response(JSON.stringify({ results: query === permitQuery ? hits : [] }), { headers: { 'content-type': 'application/json' } });
  });
  const liteUrl = 'https://lite.duckduckgo.com/lite/';
  const liteHtml = `<table><tr><td><a class="result-link" href="${permitRecord.url}">${permitRecord.title}</a></td></tr><tr><td class="result-snippet">${text}</td></tr><tr><td><a class="result-link" href="${brandRecord.url}">${brandRecord.title}</a></td></tr><tr><td class="result-snippet">${brandText}</td></tr></table>`;
  const liteResult: HttpResult = { access, document: { body: Buffer.from(liteHtml), url: liteUrl, requestedUrl: liteUrl,
    contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} } };
  t.mock.method(SafeHttpClient.prototype, 'request', async (_url: string, options?: HttpRequestOptions) => {
    const query = new URLSearchParams(typeof options?.body === 'string' ? options.body : '').get('q') ?? '';
    requestedQueries.push(query);
    const body = query === permitQuery ? liteHtml : '<div class="no-results">No results</div>';
    return { ...liteResult, document: { ...liteResult.document!, body: Buffer.from(body) } };
  });
  const result = await runMicroSearchHub(runInput, async () => {});
  const acquired = result.materials.find(material => material.canonicalUrl === permitRecord.url);
  const brand = result.materials.find(material => material.canonicalUrl === brandRecord.url);
  assert.equal(brand?.admission.relation, 'candidate');
  assert.equal(brand?.admission.matches.includes('project'), false);
  assert.ok(requestedQueries.includes(permitQuery), `Search transports did not receive the intended query: ${JSON.stringify(requestedQueries)}`);
  assert.ok(acquired?.paths.some(path => path.query === permitQuery), `Acquired material paths: ${JSON.stringify(acquired?.paths)}`);
  assert.equal(acquired?.admission.relation, 'supported');
  assert.equal(acquired?.scope.kind, 'unresolved');
  const capture = JSON.parse(Buffer.from(await storage.get(acquired!.captureKey!)).toString('utf8')) as { text: string };
  assert.ok(capture.text.includes('разрешением местного исполнительного органа'));
});
test('a clear sporting-goods primary title is archived before fetch and reopens from a contextual path', async t => {
  const targetName = 'Easton';
  const productUrl = 'https://example.com/easton-store';
  const secondProductUrl = 'https://shop.example.org/easton-gloves';
  const thirdProductUrl = 'https://example.net/easton-sports-wikipedia';
  const title = `${targetName} Official Online Store | Shop Baseball, Fastpitch & Slowpitch Gear`;
  const gloveTitle = `Baseball & Softball Gloves | ${targetName}`;
  const wikiTitle = `${targetName} Sports - Wikipedia`;
  const publicWeb = getAdapter('public-web-search');
  const publicSource = source('public-web-search');
  publicSource.config.automatedCollection = false;
  const storage = memoryStorage();
  const runInput = input([publicSource], undefined, undefined, storage, targetName);
  const permitQuery = `site:gov.kz разрешение "${targetName}"`;
  const contextualResponse = Promise.withResolvers<void>();
  let publicFetches = 0;
  let excludedBeforeFetch = false;
  t.mock.method(publicWeb, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => {
    publicFetches++;
    return { access, record: inputRecord, document: { body: Buffer.from('<main>Sports equipment store.</main>'),
      url: inputRecord.url, requestedUrl: inputRecord.url, contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} } };
  });
  t.mock.method(publicWeb, 'normalize', async (fetched: FetchResult): Promise<NormalizedSourceRecord> => ({
    sourceId: 'public-web-search', externalId: fetched.record.externalId, url: fetched.record.url, title, kind: 'news',
    fetchedAt: checkedAt, rawHash: 'a'.repeat(64), normalizedHash: 'b'.repeat(64), significantHash: 'c'.repeat(64),
    parserVersion: 'fixture', text: 'Sports equipment store.', pages: [], extractionStatus: 'ready', dates: [],
    participants: [], geometries: [], provenance: [], metadata: {}, warnings: [],
  }));
  const priorSearxngUrl = process.env.SEARXNG_URL;
  const priorDdgsExecutable = process.env.DDGS_PYTHON_EXECUTABLE;
  process.env.SEARXNG_URL = 'https://search-fixture.invalid';
  process.env.DDGS_PYTHON_EXECUTABLE = '/bin/false';
  t.after(() => {
    if (priorSearxngUrl === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = priorSearxngUrl;
    if (priorDdgsExecutable === undefined) delete process.env.DDGS_PYTHON_EXECUTABLE;
    else process.env.DDGS_PYTHON_EXECUTABLE = priorDdgsExecutable;
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [] }));
  const liteUrl = 'https://lite.duckduckgo.com/lite/';
  const makeHtml = (contextual: boolean) => {
    const results = contextual
      ? [{ url: productUrl, title, description: `ЖК ${targetName}: магазин рядом` }]
      : [
        { url: productUrl, title, description: 'Shop Baseball, Fastpitch & Slowpitch Gear.' },
        { url: secondProductUrl, title: gloveTitle, description: 'Baseball and softball gloves.' },
        { url: thirdProductUrl, title: wikiTitle, description: `${targetName} Sports, Inc. was an American sports equipment company.` },
      ];
    return `<table>${results.map(item => `<tr><td><a class="result-link" href="${item.url}">${item.title}</a></td></tr><tr><td class="result-snippet">${item.description}</td></tr>`).join('')}</table>`;
  };
  const liteResult: HttpResult = { access, document: { body: Buffer.from(makeHtml(false)), url: liteUrl, requestedUrl: liteUrl,
    contentType: 'text/html', fetchedAt: checkedAt, status: 200, headers: {} } };
  t.mock.method(SafeHttpClient.prototype, 'request', async (url: string, options?: HttpRequestOptions) => {
    const parsed = new URL(url);
    const query = new URLSearchParams(typeof options?.body === 'string' ? options.body : '').get('q') ?? parsed.searchParams.get('q') ?? '';
    const contextual = parsed.hostname !== 'lite.duckduckgo.com' || query !== permitQuery;
    if (contextual) await contextualResponse.promise;
    return { ...liteResult, document: { ...liteResult.document!, body: Buffer.from(makeHtml(contextual)) } };
  });
  const result = await runMicroSearchHub(runInput, async snapshot => {
    if (snapshot.excludedFindings.some(finding => finding.state === 'excluded')) {
      excludedBeforeFetch ||= publicFetches === 0 && snapshot.materials.length === 0;
      contextualResponse.resolve();
    }
  });
  const first = result.excludedFindings.find(finding => finding.url === productUrl);
  const second = result.excludedFindings.find(finding => finding.url === secondProductUrl);
  const third = result.excludedFindings.find(finding => finding.url === thirdProductUrl);
  assert.equal(excludedBeforeFetch, true);
  assert.equal(first?.observation.origin, 'search_index');
  assert.equal(first?.reference?.title, title);
  assert.equal(first?.observation.quote, `${title}\nShop Baseball, Fastpitch & Slowpitch Gear.`);
  assert.equal(first?.state, 'reopened');
  assert.equal(second?.state, 'excluded');
  assert.equal(second?.observation.quote, `${gloveTitle}\nBaseball and softball gloves.`);
  assert.equal(third?.state, 'excluded');
  assert.equal(third?.observation.quote, `${wikiTitle}\n${targetName} Sports, Inc. was an American sports equipment company.`);
  assert.ok(result.materials.some(material => material.canonicalUrl === productUrl));
});
test('Google News refetches embedded index documents to preserve index content and provenance', async t => {
  const adapter = getAdapter('google-news');
  const indexUrl = 'https://news.google.com/rss/search?q=Fixture';
  const title = 'Fixture ЖК: ход строительства';
  const description = 'Редакция сообщает о ходе строительства жилого комплекса.';
  const indexDocument = { body: Buffer.from('<rss><channel><item>Fixture news</item></channel></rss>'), url: indexUrl,
    requestedUrl: indexUrl, contentType: 'application/xml', fetchedAt: checkedAt, status: 200, headers: {} };
  const newsRecord: SourceRecord = { externalId: 'fixture-news', url: 'https://publisher.example/news/fixture', title, kind: 'news',
    data: { news: { provider: 'rss', indexUrl, indexLocator: 'rss:channel:item:0', query: '"Fixture ЖК"', guid: 'fixture-news',
      title, link: 'https://publisher.example/news/fixture', publisher: 'Fixture publisher', publisherUrl: 'https://publisher.example',
      authors: [], publishedRaw: null, dateKind: 'published_at', description, copyright: null, storyId: null, language: 'ru', sourceCountry: null } },
    document: indexDocument };
  let fetches = 0;
  t.mock.method(adapter, 'discover', async () => discovery([newsRecord]));
  t.mock.method(adapter, 'fetch', async (inputRecord: SourceRecord): Promise<FetchResult> => {
    fetches += 1;
    return { access, record: inputRecord, document: indexDocument,
      payload: { transport: 'index', publisherAccess: access, resolutionMethod: 'fixture' } };
  });
  const storage = memoryStorage();
  const result = await runMicroSearchHub(input([source('google-news')], undefined, undefined, storage), async () => {});
  assert.equal(fetches, 1);
  const material = result.materials.find(item => item.externalId === newsRecord.externalId);
  assert.ok(material?.normalizedKey);
  const normalized = JSON.parse(Buffer.from(await storage.get(material!.normalizedKey!)).toString('utf8')) as NormalizedSourceRecord;
  assert.equal(normalized.text, `${title}\n\n${description}`);
  assert.ok(normalized.provenance.some(proof => proof.sourceUrl === indexUrl && proof.locator === 'rss:channel:item:0:title' && proof.quote === title));
  assert.ok(normalized.provenance.some(proof => proof.sourceUrl === indexUrl && proof.locator === 'rss:channel:item:0:description' && proof.quote === description));
});




test('cutoff keeps pending continuation and cancellation keeps the committed snapshot', async () => {
  const expired = new Date(Date.now() - 1).toISOString();
  const partial = await runMicroSearchHub(input([source('krisha-projects')], new AbortController().signal, expired), async () => {});
  assert.equal(partial.state, 'partial');
  assert.ok(partial.pending.length > 0);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await runMicroSearchHub(input([source('krisha-projects')], controller.signal), async () => {});
  assert.equal(cancelled.state, 'cancelled');
  assert.ok(cancelled.pending.length > 0);
  assert.equal(cancelled.analysis, 'not_requested');
});
