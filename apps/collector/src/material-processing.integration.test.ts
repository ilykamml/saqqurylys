import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { contentHashes } from '../../../packages/connectors/src/hash.js';
import type { DocumentExtraction, FetchedDocument, NormalizedSourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import type { PageReviewInput, PageReviewResult } from '../../../packages/connectors/src/page-review.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../analysis/src/page-review-contracts.js';
import { INSTAGRAM_POST_TYPE } from '../../../packages/analysis-contracts/src/structured-facts.js';
import { publicWebSearchAdapter } from '../../../packages/connectors/src/adapters/public-web.js';
import { getAdapter } from '../../../packages/connectors/src/registry.js';

const execute = promisify(execFile);

/** Offline captures and injected semantic responses; SQL/storage/ingestion/retry consumers are real and isolated. */
test('material boundary retains unlinked captures, reuses target-free review, retries stored bytes and binds late OCR immutably', { skip: process.env.SAQ_COLLECTOR_INTEGRATION !== '1', timeout: 120_000 }, async t => {
  const environment = { ...process.env };
  const name = `saq_material_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-material-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  const redisName = `saq-material-${randomUUID().replaceAll('-', '')}`;
  let redisCreated = false;
  let created = false;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); created = true;
    const url = new URL(requireDatabaseUrl()); url.pathname = `/${name}`;
    Object.assign(process.env, { DATABASE_URL: url.href, DEMO_MODE: 'false', STORAGE_DIR: directory });
    // Never inherit the workstation queue. An explicit test-only URL must name an owned Redis.
    if (environment.SAQ_MATERIAL_TEST_REDIS_URL) process.env.REDIS_URL = environment.SAQ_MATERIAL_TEST_REDIS_URL;
    else {
      await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
      redisCreated = true;
      const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
      assert.match(port, /^\d+$/);
      process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    }
    // Intentionally exercise module-loading boundaries: storage/database consumers load only after isolated configuration.
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { getPool, closeDatabase: close } = await import('../../../packages/db/src/client.js'); closeDatabase = close;
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { ingestSourceRecord, saveMaterialExtraction, readArchivedMaterialReview } = await import('../../../packages/db/src/ingest.js');
    const { confirmedMaterialRelevance } = await import('../../../packages/db/src/source-links.js');
    const { storage } = await import('../../../packages/db/src/storage.js');
    const { getMaterial } = await import('../../../packages/db/src/service.js');
    const { processCollectedMaterial, materialRelevanceMatcher, materialParser } = await import('./context.js');
    const { researchDetail } = await import('../../../packages/db/src/research-requests.js');
    const { runCollectionJob } = await import('./worker.js');
    const { createJobInState, closeQueues: closeQueueConnections } = await import('../../../packages/db/src/queue.js');
    closeQueues = closeQueueConnections;
    await migrate();
    const demo = createDemoData();
    const project = { ...structuredClone(demo.projects[0]!), id: 'material-first', name: 'Лунный Берег', formerNames: [], city: 'Оскемен', cityId: 'oskemen', regionId: 'oskemen', address: 'ул. Абая, 10', materialIds: [] as string[], participants: [], companyId: null, dataset: 'production' as const, synthetic: false };
    const second = { ...structuredClone(project), id: 'material-second', name: 'Лесной Квартал', address: 'ул. Лесная, 25' };
    project.geometries = []; second.geometries = []; project.parts = []; second.parts = []; project.timeline = []; second.timeline = [];
    project.report = { status: 'missing', report: null, history: [], lastError: null };
    second.report = { status: 'missing', report: null, history: [], lastError: null };
    for (const item of [project, second]) {
      item.bases = []; item.deadlines = []; item.risk = null; item.sourceUrls = []; item.point = null; item.cadastralNumbers = [];
      item.redirectedTo = null; item.stage = 'unknown';
    }
    const source = createSources().find(source => source.id === 'public-web-search')!;
    source.schedule.minDelayMs = 0; source.config = { ...source.config, automatedCollection: true, aiUse: true, publicDisplay: false };
    await mutateState(state => { state.regions.push(...createRegions()); state.sources.push(source); state.projects.push(project, second); }, { forceDatabase: true });
    const document = (body: string, path = 'portfolio', contentType = 'text/html'): FetchedDocument => ({ body: Buffer.from(body), url: `https://example.org/${path}`, requestedUrl: `https://example.org/${path}`, contentType, fetchedAt: '2026-10-17T00:00:00Z', status: 200, headers: {} });
    const normalize = (document: FetchedDocument, text: string): NormalizedSourceRecord => ({ sourceId: source.id, externalId: document.url, url: document.url, title: 'Source material', kind: 'news', fetchedAt: document.fetchedAt,
      ...contentHashes(document.body, { text }), parserVersion: 'offline-native', text, pages: [{ number: 1, text, fragments: text.split('\n').map((line, index, lines) => {
        const start = lines.slice(0, index).reduce((length, value) => length + value.length + 1, 0);
        return { text: line, start, end: start + line.length, locator: `native:paragraph:${index + 1}` };
      }) }], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [],
      identity: { status: 'unrelated', method: 'programmatic', subject: null, evidence: [], reasons: ['Deliberately unrelated preliminary precheck'] }, metadata: { aiUsePermitted: true, publicDisplayPermitted: false } });
    let calls = 0;
    const extractMaterial = async (input: PageReviewInput): Promise<PageReviewResult> => {
      calls++;
      const { capture } = input;
      const review = unavailablePageReview(input, 'fixture'); review.status = 'reviewed'; review.reason = null; review.modelObserved = PAGE_REVIEW_MODEL;
      review.coverage = { blocks: capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null })), unprocessedLinkIndices: [], unprocessedImageIndices: [], unprocessedAttachmentIndices: [], limitations: [] };
      for (const [index, item] of [project, second].entries()) {
        const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(item.name));
        if (block) review.entities.push({ index, kind: 'project', name: item.name, city: null, address: null, identifiers: [], evidence: [{ kind: 'block', index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) }] });
      }
      review.images = capture.images.map(image => ({ imageIndex: image.index, role: 'illustration', entityIndices: [], blockIndices: image.blockIndices }));
      review.links = capture.links.map(link => ({ linkIndex: link.index, relation: 'document', entityIndices: [], evidence: review.entities[0]!.evidence }));
      review.attachments = capture.attachments.map(attachment => ({ attachmentIndex: attachment.index, role: 'document', entityIndices: [] }));
      return review;
    };
    const context = { extractMaterial };
    const target = { projectId: project.id, projectName: project.name, city: project.city, address: project.address };
    const text = `ЖК «${project.name}» в Оскемене, ${project.address}.`;
    const other = `ЖК «${second.name}» в Оскемене, ${second.address}.`;
    const original = document(`<main><p>${text}</p><p>${other}</p><a href="/permit.pdf">Разрешение</a></main>`);
    const normalized = normalize(original, `${text}\n${other}`);
    const first = await processCollectedMaterial({ source, context, normalized, document: original, target, persist: value => ingestSourceRecord({ normalized: value, document: original, target }) });
    assert.ok(first.capture);
    assert.equal(calls, 1, 'An unrelated precheck cannot skip the complete parse');
    assert.equal(first.attachments[0]?.url, 'https://example.org/permit.pdf');
    assert.equal(first.attachments[0]?.data?.materialContinuation, true);
    const before = await readState({ materialIds: [first.saved.materialId] });
    const material = before.materials.find(item => item.id === first.saved.materialId)!;
    assert.deepEqual(material.links.filter(link => link.confirmed).map(link => link.subject.id).sort(), [project.id, second.id].sort());
    const previousVersion = structuredClone(material.versions.find(version => version.id === material.currentVersionId)!);
    const next = structuredClone(normalized);
    const secondTarget = { ...target, projectId: second.id, projectName: second.name, address: second.address };
    await processCollectedMaterial({ source, context, normalized: next, document: original, target: secondTarget, persist: value => ingestSourceRecord({ normalized: value, document: original, target: secondTarget }) });
    assert.equal(calls, 1, 'The validated private semantic archive is reused for another target');
    const publicJson = JSON.stringify(await getMaterial(first.saved.materialId));
    assert.doesNotMatch(publicJson, /pageReview|captureHash|materialInputStorageKey|instructionFingerprint|private\//u);
    const archived = await readArchivedMaterialReview(previousVersion.metadata!.pageReview);
    assert.equal(archived.capture.captureHash, first.capture.captureHash);
    assert.deepEqual(await storage.get(previousVersion.storageKey!), original.body);

    await t.test('a repeated collection refreshes live projects without resolving a retained removed-project link', async () => {
      const removedProjectId = 'removed-material-project';
      await mutateState(state => {
        state.materials.find(item => item.id === first.saved.materialId)!.links.push({
          id: randomUUID(),subject: { type: 'project',id: removedProjectId },partIds: [],legalEntityId: null,
          basis: 'Historical association retained after explicit project removal',confirmed: true,validFrom: null,validTo: null,
        });
      },{ scope: { materialIds: [first.saved.materialId] } });
      const refreshed = await processCollectedMaterial({ source,context,normalized: structuredClone(normalized),document: original,target,
        persist: value => ingestSourceRecord({ normalized: value,document: original,target }) });
      assert.equal(refreshed.saved.materialId,first.saved.materialId);
      const state = await readState({ materialIds: [first.saved.materialId],projectIds: [project.id,second.id,removedProjectId] });
      assert.equal(state.projects.some(item => item.id === removedProjectId),false,'A historical link must not resurrect a removed project');
      const retained = state.materials.find(item => item.id === first.saved.materialId)!;
      assert.ok(retained.links.some(link => link.confirmed && link.subject.id === project.id),'The current collection remains associated with its live target');
      assert.deepEqual(retained.versions.find(version => version.id === previousVersion.id),previousVersion,'The retained capture history is unchanged');
      assert.equal(calls,1,'Reusing the capture does not invoke the model');
    });

    await t.test('same-version semantic titles reach staff lists without archive reads and keep historical/PDF fallbacks', async titleTest => {
      const actor = { id: 'semantic-title-reader', role: 'analyst' as const };
      const collect = async (revision: string, title: string, pdf = false) => {
        const body = `${text} Редакция ${revision}.`;
        const acquired = document(pdf ? '%PDF-offline-semantic-title' : `<main><p>${body}</p></main>`,
          pdf ? 'semantic-title.pdf' : 'semantic-title', pdf ? 'application/pdf' : 'text/html');
        const candidate = normalize(acquired, body);
        if (pdf) candidate.kind = 'document';
        return processCollectedMaterial({ source, document: acquired, normalized: candidate, target,
          context: { extractMaterial: async input => { const review = await extractMaterial(input); review.material.title = title; return review; } },
          persist: value => ingestSourceRecord({ normalized: value, document: acquired, target }) });
      };
      const first = await collect('А', '**Ход строительства — первая публикация**');
      const oldMaterial = (await readState({ materialIds: [first.saved.materialId] })).materials[0]!;
      const oldVersion = structuredClone(oldMaterial.versions.find(version => version.id === oldMaterial.currentVersionId)!);
      const second = await collect('Б', '  Уточнённый ход строительства  ');
      assert.equal(second.saved.materialId, first.saved.materialId);
      const current = (await readState({ materialIds: [first.saved.materialId] })).materials[0]!;
      const currentVersion = current.versions.find(version => version.id === current.currentVersionId)!;
      assert.ok(currentVersion.metadata?.pageReviewTitle);
      assert.deepEqual(current.versions.find(version => version.id === oldVersion.id), oldVersion);
      const { archiveMaterialReview } = await import('../../../packages/db/src/ingest.js');
      const retained = await readArchivedMaterialReview(oldVersion.metadata!.pageReview);
      retained.review.material.title = 'Уточнение сохранённой первой публикации';
      const originalText = `${text} Редакция А.`;
      const originalDocument = document(`<main><p>${originalText}</p></main>`, 'semantic-title');
      const extractionInput = normalize(originalDocument, originalText);
      extractionInput.metadata.pageReview = await archiveMaterialReview(retained.capture, retained.review);
      const reextracted = await saveMaterialExtraction({ materialId: current.id, sourceVersionId: oldVersion.sourceVersionId, target,
        normalized: extractionInput, extraction: { text: extractionInput.text, pages: extractionInput.pages,
          status: 'ready', needsOcrPages: [], language: 'ru', parserVersion: extractionInput.parserVersion, warnings: [] } });
      const rejectedIds: string[] = [];
      await mutateState(state => {
        const material = state.materials.find(material => material.id === current.id)!;
        const variants = ['rawHash', 'captureHash', 'fingerprint', 'sha256', 'unavailable', 'legacy'] as const;
        for (const key of variants) {
          const version = structuredClone(currentVersion);
          version.version = material.versions.length + 1; version.id = `${material.id}-v${version.version}`;
          version.title = `Original ${key}`;
          version.extractionVersion = `${currentVersion.extractionVersion}:title-fixture-${key}`;
          version.fragments = version.fragments.map((fragment, index) => ({ ...fragment, id: `${version.id}-f${index}`, extractionVersion: version.extractionVersion }));
          const metadata = version.metadata!;
          if (key === 'legacy') delete metadata.pageReviewTitle;
          else if (key === 'unavailable') metadata.pageReview = { ...(metadata.pageReview as object), status: 'unavailable' };
          else metadata.pageReviewTitle = { ...(metadata.pageReviewTitle as object), [key]: 'mismatched-binding' };
          material.versions.push(version); rejectedIds.push(version.id);
        }
      }, { scope: { materialIds: [current.id] } });
      const noArchive = titleTest.mock.method(storage, 'get', async () => { throw new Error('Non-PDF title list must not read archives'); });
      try {
        const list = (await getMaterial(current.id, { readingActor: actor }))!;
        assert.equal(list.title, 'Уточнённый ход строительства');
        assert.equal(list.versions.find(version => version.id === oldVersion.id)!.title, 'Ход строительства — первая публикация');
        assert.equal(list.versions.find(version => version.id === reextracted.materialVersionId)!.title, 'Уточнение сохранённой первой публикации', 'Successful extraction saves its own verified title without replacing current');
        for (const id of rejectedIds) assert.match(list.versions.find(version => version.id === id)!.title, /^Original /u);
        const historical = (await getMaterial(current.id, { versionId: oldVersion.sourceVersionId, readingActor: actor }))!;
        assert.equal(historical.title, 'Ход строительства — первая публикация');
        assert.equal(noArchive.mock.callCount(), 0);
      } finally { noArchive.mock.restore(); }
      const page = (await getMaterial(current.id, { versionId: oldVersion.id, readingActor: actor, includeReading: true }))!;
      const reading = page.versions.find(version => version.id === oldVersion.id)!.metadata?.materialReading as { title: string };
      assert.equal(reading.title, page.title, 'MaterialPage receives the same selected-version title as the list DTO');
      assert.doesNotMatch(JSON.stringify(await getMaterial(current.id)), /pageReviewTitle/u, 'Staff title metadata is not a public projection');
      const unverifiedDocument = document(`<main><p>${text}</p></main>`, 'unverified-semantic-title');
      const unverified = normalize(unverifiedDocument, text);
      unverified.metadata.pageReviewTitle = currentVersion.metadata!.pageReviewTitle;
      const unverifiedSaved = await ingestSourceRecord({ normalized: unverified, document: unverifiedDocument });
      const unverifiedMaterial = (await readState({ materialIds: [unverifiedSaved.materialId] })).materials[0]!;
      assert.equal(unverifiedMaterial.versions[0]!.metadata?.pageReviewTitle, undefined);
      const pdf = await collect('PDF', 'Сведения о строительстве из PDF', true);
      await mutateState(state => {
        const material = state.materials.find(material => material.id === pdf.saved.materialId)!;
        const version = structuredClone(material.versions.find(version => version.id === material.currentVersionId)!);
        version.version = material.versions.length + 1; version.id = `${material.id}-v${version.version}`; version.title = 'legacy-file.pdf';
        version.extractionVersion = `${version.extractionVersion}:title-fixture-legacy-pdf`;
        delete version.metadata!.pageReviewTitle;
        version.fragments = version.fragments.map((fragment, index) => ({ ...fragment, id: `${version.id}-f${index}`, extractionVersion: version.extractionVersion }));
        material.versions.push(version); material.currentVersionId = version.id;
      }, { scope: { materialIds: [pdf.saved.materialId] } });
      assert.equal((await getMaterial(pdf.saved.materialId, { readingActor: actor }))!.title, 'Сведения о строительстве из PDF');
    });
    if (process.env.SAQ_MATERIAL_TITLE_ONLY === '1') return;

    await t.test('native Google JSON enters ordinary deferred reading without granting a project or gallery image', async () => {
      const google = createSources().find(item => item.id === 'google-ads')!;
      google.config = { ...google.config, automatedCollection: true, aiUse: true, publicDisplay: false };
      await mutateState(state => { state.sources.push(google); }, { scope: { sourceIds: [google.id] } });
      const id = 'CR123456';
      const advertiserId = 'AR123456';
      const url = `https://adstransparency.google.com/advertiser/${advertiserId}/creative/${id}?region=KZ`;
      const lookup = 'https://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById?authuser=0';
      const copy = 'Продажа квартир. Рассрочка от застройщика.';
      const original = { ...document(JSON.stringify({ '1': { '1': advertiserId, '2': id,
        '5': [{ '3': { '2': `<p>${copy}</p><img src="https://tpc.googlesyndication.com/archive/simgad/123456">` } }],
        '17': [{ '1': 2398 }] } }), 'google', 'application/json'), url: lookup, requestedUrl: lookup };
      const record = { externalId: id, url, data: { transport: 'google-native-http', verifiedFilters: { country: 'KZ' },
        googleNative: { lookupResponseSha256: contentHashes(original.body, {}).rawHash },
        advertisement: { id, advertiserId, url, text: copy, creativeText: copy, destinationUrls: [],
          provenance: { sourceUrl: lookup, locator: `json:1[id=${id}]/native-creative` } } }, document: original };
      const adapter = getAdapter('google-ads')!;
      const permissions = { automatedCollection: true, aiUse: true, publicDisplay: false };
      const normalized = await adapter.normalize(await adapter.fetch(record, { permissions }), { permissions });
      const beforeCalls = calls;
      const deferred = await processCollectedMaterial({ source: google, context, normalized, document: original, deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value, document: original }) });
      assert.equal(calls, beforeCalls, 'Deferred reading must not invoke a model');
      assert.equal(deferred.capture?.text, copy);
      assert.equal(normalized.metadata.materialReadingApplicable, true);
      assert.equal(normalized.metadata.materialReadingPending, true);
      assert.ok(normalized.metadata.materialInputStorageKey);
      assert.ok(normalized.imageCandidates?.every(image => image.placement === 'advertisement'));
      const state = await readState({ materialIds: [deferred.saved.materialId] });
      const material = state.materials.find(item => item.id === deferred.saved.materialId)!;
      assert.deepEqual(material.links, []);
      assert.equal(material.versions.find(version => version.id === material.currentVersionId)?.metadata?.materialReadingApplicable, true);
      const read = await processCollectedMaterial({ source: google, normalized, document: original,
        context: { extractMaterial: async (input: PageReviewInput) => {
          const review = await extractMaterial(input);
          review.material.kind = 'advertisement';
          review.material.summary = copy;
          review.contentGroups = [{ label: 'Предложение', role: 'main', blockIndices: [0] }];
          review.statements = [{ index: 0, kind: 'offer', text: copy, subjectEntityIndices: [], objectEntityIndices: [],
            attributedToEntityIndex: null, dateIndices: [], evidence: [{ kind: 'block', index: 0, start: 0, end: copy.length, quote: copy }] }];
          return review;
        } },
        persist: value => ingestSourceRecord({ normalized: value, document: original }) });
      const dto = await getMaterial(read.saved.materialId, { includeReading: true, readingActor: { id: 'google-reader-fixture', role: 'analyst' } });
      assert.ok(dto);
      const reading = dto?.versions.find(version => version.id === dto.currentVersionId)?.metadata?.materialReading;
      assert.ok(reading && typeof reading === 'object' && 'summary' in reading);
      assert.equal(reading.summary, copy, 'Validated native Google JSON must reach the ordinary reader DTO');
      assert.ok('groups' in reading && Array.isArray(reading.groups));
      assert.ok(reading.groups.some(group => group.text === copy));
      assert.deepEqual(dto.links, [], 'Reading the offer does not confirm a project');
    });

    // Tool JSON is acquired post content, not a native registry response to skip.
    const postUrl = 'https://www.instagram.com/reel/DdjN9IPtfyW/';
    const postCaption = 'Концепт наших проектов. Несколько объектов без установленной принадлежности.';
    const postDocument: FetchedDocument = { ...document(JSON.stringify({
      schema: 'instagram-post-1', tool: 'yt-dlp', toolVersion: '2026.8.19', sourceUrl: postUrl,
      id: 'DdjN9IPtfyW', title: 'Video by publisher', caption: postCaption,
      channel: 'publisher', uploader: 'Publisher', uploaderId: '123456', timestamp: 1789995607,
      cover: { url: 'https://cdn.example.org/cover.jpg?signature=retained', width: 1080, height: 1920 },
    }), 'instagram', INSTAGRAM_POST_TYPE), url: postUrl, requestedUrl: postUrl,
      headers: { 'x-saq-capture-origin': 'yt-dlp', 'x-saq-status-origin': 'tool-success-not-publisher-http' } };
    const postRecord = { externalId: 'DdjN9IPtfyW', url: postUrl };
    const savePost = async () => {
      const postNormalized = await publicWebSearchAdapter.normalize({ record: postRecord, document: postDocument,
        access: { status: 'available', message: 'Retained tool snapshot fixture', checkedAt: postDocument.fetchedAt } },
        { permissions: { aiUse: true } });
      return processCollectedMaterial({ source, context, normalized: postNormalized,
        document: postDocument, persist: value => ingestSourceRecord({ normalized: value, document: postDocument }) });
    };
    const postSaved = await savePost();
    assert.equal(postSaved.capture?.text, postCaption);
    assert.equal(postSaved.capture?.images.length, 1);
    assert.equal(postSaved.review?.status, 'partial', 'A caption/cover capture cannot claim complete video or gallery content');
    assert.match(postSaved.review?.reason ?? '', /Only this post caption and cover were obtained/u);
    const savedPostState = await readState({ materialIds: [postSaved.saved.materialId] });
    const savedPost = savedPostState.materials.find(item => item.id === postSaved.saved.materialId)!;
    const savedPostVersion = savedPost.versions.find(item => item.id === savedPost.currentVersionId)!;
    assert.equal(savedPostVersion.metadata?.materialReadingApplicable, true);
    assert.ok(savedPostVersion.metadata?.materialInputStorageKey);
    assert.deepEqual(savedPost.links, []);
    const postArchive = await readArchivedMaterialReview(savedPostVersion.metadata!.pageReview);
    assert.equal(postArchive.capture.text, postCaption);
    assert.equal(postArchive.capture.origin.contentType, INSTAGRAM_POST_TYPE);
    const postRepeated = await savePost();
    assert.equal(postRepeated.saved.materialId, postSaved.saved.materialId);
    const repeatedPostState = await readState({ materialIds: [postRepeated.saved.materialId] });
    const repeatedPost = repeatedPostState.materials.find(item => item.id === postRepeated.saved.materialId)!;
    assert.equal(repeatedPost.currentVersionId, savedPost.currentVersionId);
    assert.equal(repeatedPost.versions.length, savedPost.versions.length);

    await t.test('retained Instagram worker extraction restores verified tool headers from the immutable capture', async () => {
      const retainedUrl = 'https://www.instagram.com/reel/RetainedWorker/';
      const retainedBody = { ...JSON.parse(Buffer.from(postDocument.body).toString('utf8')), sourceUrl: retainedUrl, id: 'RetainedWorker' };
      const retainedDocument = { ...postDocument, url: retainedUrl, requestedUrl: retainedUrl, body: Buffer.from(JSON.stringify(retainedBody)) };
      const retainedNormalized = await publicWebSearchAdapter.normalize({
        record: { externalId: 'RetainedWorker', url: retainedUrl }, document: retainedDocument,
        access: { status: 'available', message: 'Retained post worker fixture', checkedAt: retainedDocument.fetchedAt },
      }, { permissions: { aiUse: true } });
      const deferred = await processCollectedMaterial({ source, context, normalized: retainedNormalized,
        document: retainedDocument, deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value, document: retainedDocument }) });
      const beforeRetry = await readState({ materialIds: [deferred.saved.materialId] });
      const continuation = beforeRetry.jobs.find(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics'
        && job.payload.materialId === deferred.saved.materialId)!;
      assert.ok(continuation, 'Deferred post uses the existing retained-material extract job');
      await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = false; }, { scope: { sourceIds: [source.id] } });
      try {
        // Ordinary worker reloads original bytes, capture headers and normalized input.
        // AI is explicitly unavailable; this exercises reconstruction without a network/model substitute.
        await runCollectionJob(continuation.id);
        const afterRetry = await readState({ materialIds: [deferred.saved.materialId], jobIds: [continuation.id] });
        const workerJob = afterRetry.jobs.find(job => job.id === continuation.id)!;
        assert.equal(workerJob.stage, 'material_semantics_pending');
        assert.equal(workerJob.status, 'queued');
        const retainedMaterial = afterRetry.materials.find(item => item.id === deferred.saved.materialId)!;
        const retainedVersion = retainedMaterial.versions.find(item => item.id === retainedMaterial.currentVersionId)!;
        const retainedArchive = await readArchivedMaterialReview(retainedVersion.metadata!.pageReview);
        assert.equal(retainedArchive.capture.text, postCaption);
        assert.equal(retainedArchive.capture.origin.rawHash, retainedNormalized.rawHash);
        for (const header of ['x-saq-capture-origin', 'x-saq-status-origin']) {
          const marker = retainedArchive.capture.metadata.find(item => item.locator === `http:header:${header}`);
          assert.equal(marker?.rawValue, retainedDocument.headers[header]);
        }
      } finally {
        await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = true; }, { scope: { sourceIds: [source.id] } });
      }
    });

    await t.test('one retained reading job checks association first then atomically continues detailed semantics with the same ID', async () => {
      const body = `${text} Здесь описано строительство конкретного жилого комплекса и его собственного двора, а не соседнего объекта или совпавшего названия.`;
      const acquired = document(`<main><p>${body}</p></main>`,'two-phase-association');
      const candidate = normalize(acquired,body);
      const saved = await processCollectedMaterial({ source,context,normalized: candidate,document: acquired,target,deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value,document: acquired,target }) });
      const before = await readState({ materialIds: [saved.saved.materialId] });
      const reading = before.jobs.find(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics')!;
      const versions = structuredClone(before.materials.find(item => item.id === saved.saved.materialId)!.versions);
      const association = t.mock.method(materialRelevanceMatcher,'run',async (input: NormalizedSourceRecord) => ({
        status: 'matched' as const,subject: { type: 'project' as const,id: project.id },method: 'model' as const,
        evidence: [{ sourceUrl: acquired.url,locator: 'identity:recorded-passage',quote: input.text }],
        reasons: ['Recorded exact source-local project and address association'],
      }));
      const parser = t.mock.method(materialParser,'run',extractMaterial);
      try {
        await runCollectionJob(reading.id);
        const associated = await readState({ materialIds: [saved.saved.materialId],jobIds: [reading.id] });
        const pending = associated.jobs.find(job => job.id === reading.id)!;
        assert.equal(pending.status,'queued'); assert.equal(pending.finishedAt,null);
        assert.equal(pending.payload.materialRelevanceChecked,true);
        assert.equal(parser.mock.callCount(),0,'Association never performs the detailed reading');
        assert.equal(association.mock.callCount(),1);
        const linked = associated.materials.find(item => item.id === saved.saved.materialId)!;
        assert.ok(linked.links.some(link => link.confirmed && link.subject.id === project.id));
        assert.deepEqual(linked.versions,versions,'Association preserves the acquired version history');
        assert.equal(associated.jobs.filter(job => job.kind === 'extract' && job.payload.materialId === saved.saved.materialId).length,1);
        await runCollectionJob(reading.id);
        const completed = await readState({ materialIds: [saved.saved.materialId],jobIds: [reading.id] });
        assert.equal(completed.jobs.find(job => job.id === reading.id)!.status,'completed');
        assert.equal(parser.mock.callCount(),1,'Detailed reading runs only in the next execution');
        assert.equal(association.mock.callCount(),1,'The exact capture/target proof is reused');
      } finally { association.mock.restore(); parser.mock.restore(); }
    });
    await t.test('retained semantic progress continues beyond the attempt cap and stops without new coverage', async () => {
      const body = ['Первая сохранённая часть текста.','Вторая часть текста.','Третья часть текста.'].join('\n');
      const acquired = document(`<main>${body.split('\n').map(line => `<p>${line}</p>`).join('')}</main>`,'partial-reading-continuation');
      const candidate = normalize(acquired,body);
      const deferred = await processCollectedMaterial({ source,context,normalized: candidate,document: acquired,deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value,document: acquired }) });
      const initial = await readState({ materialIds: [deferred.saved.materialId] });
      const reading = initial.jobs.find(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics'
        && job.payload.materialId === deferred.saved.materialId)!;
      const partial = (input: PageReviewInput,covered: number): PageReviewResult => {
        const review = unavailablePageReview(input,'Fixture leaves later text unread.');
        review.status = 'partial'; review.modelObserved = PAGE_REVIEW_MODEL;
        review.coverage = { blocks: input.capture.blocks.map((block,index) => ({ index: block.index,
          status: index < covered ? 'processed' : 'unprocessed',reason: index < covered ? null : 'Fixture has not read this block.' })),
        unprocessedLinkIndices: [],unprocessedImageIndices: [],unprocessedAttachmentIndices: [],limitations: [] };
        return review;
      };
      const parser = t.mock.method(materialParser,'run',async (input: Parameters<typeof materialParser.run>[0]) => partial(input,1));
      try {
        await mutateState(state => { const job = state.jobs.find(item => item.id === reading.id)!; job.attempts = job.maxAttempts; },
          { scope: { jobIds: [reading.id] } });
        await runCollectionJob(reading.id);
        const progress = await readState({ materialIds: [deferred.saved.materialId],jobIds: [reading.id] });
        assert.equal(progress.jobs[0]!.status,'queued','A newly covered block permits continuation past the attempt cap');
        const progressMaterial = progress.materials.find(item => item.id === deferred.saved.materialId)!;
        const version = progressMaterial.versions.find(item => item.id === progressMaterial.currentVersionId)!;
        const archive = await readArchivedMaterialReview(version.metadata!.pageReview);
        assert.equal(archive.review.coverage.blocks.filter(block => block.status !== 'unprocessed').length,1);
        await mutateState(state => { const job = state.jobs.find(item => item.id === reading.id)!; job.attempts = job.maxAttempts; },
          { scope: { jobIds: [reading.id] } });
        await runCollectionJob(reading.id);
        const stalled = await readState({ jobIds: [reading.id] });
        assert.equal(stalled.jobs[0]!.status,'failed','The same coverage at the cap does not retry indefinitely');
      } finally { parser.mock.restore(); }
    });

    await t.test('cancelled retained semantic jobs do not enter continuation', async () => {
      const body = 'Сохранённый материал для проверки отмены.';
      const acquired = document(`<main><p>${body}</p></main>`,'cancelled-reading-continuation');
      const candidate = normalize(acquired,body);
      const deferred = await processCollectedMaterial({ source,context,normalized: candidate,document: acquired,deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value,document: acquired }) });
      const initial = await readState({ materialIds: [deferred.saved.materialId] });
      const reading = initial.jobs.find(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics'
        && job.payload.materialId === deferred.saved.materialId)!;
      await mutateState(state => { state.jobs.find(item => item.id === reading.id)!.cancelRequested = true; },
        { scope: { jobIds: [reading.id] } });
      assert.deepEqual(await runCollectionJob(reading.id),{ cancelled: true });
      assert.equal((await readState({ jobIds: [reading.id] })).jobs[0]!.status,'cancelled');
    });

    await t.test('native projection reuses the exact archived-capture proof in the same reading job', async () => {
      const nativeSource = createSources().find(item => item.id === 'meta-ads')!;
      nativeSource.schedule.minDelayMs = 0; nativeSource.config = { ...nativeSource.config, aiUse: true, publicDisplay: false };
      await mutateState(state => { state.sources.push(nativeSource); }, { scope: { sourceIds: [nativeSource.id] } });
      const projection = 'Опубликованы условия приобретения квартир и сведения о жилом комплексе. Дополнительные сведения доступны в заголовке публикации.';
      const quote = `${project.name}, ${project.city}, ${project.address}`;
      const row = { ad_archive_id: '123456', page_name: 'Observed publisher', snapshot: { body: { text: projection }, title: quote } };
      const acquired = { ...document(JSON.stringify({ data: { ad_library_main: { search_results_connection: { edges: [
        { node: { collated_results: [row] } },
      ] } } } }), 'native-capture-proof', 'application/json'), url: 'https://www.facebook.com/ads/library/?id=123456&country=KZ' };
      const candidate: NormalizedSourceRecord = { ...normalize(acquired, projection), sourceId: nativeSource.id, externalId: '123456', kind: 'advertisement',
        metadata: { aiUsePermitted: true, publicDisplayPermitted: false, transport: 'meta-ready-collector' } };
      const saved = await processCollectedMaterial({ source: nativeSource, context, normalized: candidate, document: acquired, target, deferSemantics: true,
        persist: value => ingestSourceRecord({ normalized: value, document: acquired, target }) });
      const before = await readState({ materialIds: [saved.saved.materialId] });
      const reading = before.jobs.find(job => job.kind === 'extract' && job.payload.materialId === saved.saved.materialId && job.payload.purpose === 'material_semantics')!;
      const association = t.mock.method(materialRelevanceMatcher, 'run', async (input: NormalizedSourceRecord) => {
        assert.ok(input.text.includes(quote)); assert.equal(projection.includes(quote), false);
        return { status: 'matched' as const, subject: { type: 'project' as const, id: project.id }, method: 'model' as const,
          evidence: [{ sourceUrl: acquired.url, locator: 'native:retained-title', quote }], reasons: ['Exact native title identifies the target'] };
      });
      const parser = t.mock.method(materialParser, 'run', extractMaterial);
      try {
        await runCollectionJob(reading.id);
        const pending = (await readState({ jobIds: [reading.id] })).jobs.find(job => job.id === reading.id)!;
        assert.equal(pending.stage, 'material_semantics_pending'); assert.equal(parser.mock.callCount(), 0);
        const snapshot = JSON.parse(Buffer.from(await storage.get(String(pending.payload.materialInputStorageKey))).toString('utf8')) as NormalizedSourceRecord;
        const { capture } = await readArchivedMaterialReview(snapshot.metadata.pageReview);
        assert.equal(snapshot.text.includes(quote), false); assert.ok(capture.text.includes(quote));
        const binding = { normalized: snapshot, target, capture, captureHash: capture.captureHash };
        assert.equal(confirmedMaterialRelevance(binding)?.status, 'matched');
        assert.equal(confirmedMaterialRelevance({ ...binding, captureHash: '0'.repeat(64) }), undefined);
        assert.equal(confirmedMaterialRelevance({ ...binding, target: { ...target, projectId: second.id } }), undefined);
        await runCollectionJob(reading.id);
        assert.equal((await readState({ jobIds: [reading.id] })).jobs.find(job => job.id === reading.id)!.status, 'completed');
        assert.equal(association.mock.callCount(), 1, 'Native capture proof must not repeat the short phase');
        assert.equal(parser.mock.callCount(), 1, 'The next execution performs detailed reading exactly once');
      } finally { association.mock.restore(); parser.mock.restore(); }
    });

    const unlinkedDocument = document('<main><p>Независимый материал без установленного субъекта.</p></main>', 'unlinked');
    const unlinked = normalize(unlinkedDocument, 'Независимый материал без установленного субъекта.');
    const retained = await processCollectedMaterial({ source, context: { extractMaterial: async () => { throw new Error('Offline model unavailable'); } }, normalized: unlinked, document: unlinkedDocument, target,
      persist: value => ingestSourceRecord({ normalized: value, document: unlinkedDocument, target }) });
    assert.ok(retained.review);
    assert.equal(retained.review.status, 'unavailable');
    const pending = await readState({ materialIds: [retained.saved.materialId] });
    assert.deepEqual(pending.materials.find(item => item.id === retained.saved.materialId)!.links, []);
    const retry = pending.jobs.find(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics')!;
    assert.ok(retry, 'Unavailable semantics has an existing durable extract consumer');
    await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = false; }, { scope: { sourceIds: [source.id] } });
    await runCollectionJob(retry.id);
    const retried = await readState({ jobIds: [retry.id], materialIds: [retained.saved.materialId] });
    assert.equal(retried.jobs.find(job => job.id === retry.id)!.stage, 'material_relevance_unconfirmed');
    assert.equal(retried.jobs.find(job => job.id === retry.id)!.status, 'needs_user_action', 'Insufficient association data ends visibly without a fake pending reading');
    await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = true; }, { scope: { sourceIds: [source.id] } });

    await t.test('research semantic continuation preserves company-only acquisition scope', async () => {
      const company = {
        id: 'material-company', name: 'ТОО «Корпоративный Сынақ»', formerNames: [], description: 'Isolated company scope fixture',
        legalEntities: [], relations: [], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [],
        report: { status: 'missing' as const, lastError: null, report: null, history: [] },
        dataset: 'production' as const, synthetic: false,
      };
      await mutateState(state => { state.companies.push(company); }, { forceDatabase: true });
      const companyTarget = { companyId: company.id, city: project.city, developerNames: [company.name] };
      const companyDocument = document('<main><p>Независимая публикация без подтвержденной связи с компанией.</p><img src="/candidate.jpg"></main>', 'company-candidate');
      const companyNormalized = normalize(companyDocument, 'Независимая публикация без подтвержденной связи с компанией.');
      const companyCapture = await processCollectedMaterial({
        source, context: { extractMaterial: async input => unavailablePageReview(input, 'Offline company reading') },
        normalized: companyNormalized, document: companyDocument, target: companyTarget,
        persist: value => ingestSourceRecord({ normalized: value, document: companyDocument, target: companyTarget }),
      });
      const captured = await readState({ materialIds: [companyCapture.saved.materialId] });
      const continuation = captured.jobs.find(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics')!;
      const originalVersion = structuredClone(captured.materials.find(item => item.id === companyCapture.saved.materialId)!.versions[0]!);
      const rootId = await mutateState(state => {
        const root = createJobInState(state, { kind: 'discovery', key: 'company-scope-root', subject: { type: 'project', id: project.id },
          regionId: project.cityId, payload: { operation: 'research-request', projectId: project.id } });
        state.jobs.find(job => job.id === continuation.id)!.payload.researchRequestId = root.id;
        return root.id;
      }, { scope: { jobIds: [continuation.id], projectIds: [project.id] } });
      await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = false; }, { scope: { sourceIds: [source.id] } });
      try {
        await runCollectionJob(continuation.id);
        const after = await readState({ materialIds: [companyCapture.saved.materialId] });
        const material = after.materials.find(item => item.id === companyCapture.saved.materialId)!;
        assert.deepEqual(material.versions.find(version => version.id === originalVersion.id), originalVersion, 'Acquisition remains immutable');
        const stopped = after.jobs.find(job => job.id === continuation.id)!;
        assert.deepEqual(stopped.payload.target,companyTarget,`Request ${rootId} cannot replace a company target with its project`);
        const retryInput = JSON.parse(Buffer.from(await storage.get(String(stopped.payload.materialInputStorageKey))).toString('utf8')) as NormalizedSourceRecord;
        assert.deepEqual(retryInput.metadata.target,companyTarget,'The association snapshot retains the company-only acquisition scope');
        assert.equal(material.links.some(link => link.confirmed && link.subject.type === 'project'), false);
        const imageJobs = await getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'operation'='image' AND payload->'payload'->>'sourceVersionId'=$1", [companyCapture.saved.sourceVersionId]);
        assert.equal(imageJobs.rowCount, 0, 'Company-only candidate images cannot acquire the root project through continuation');
      } finally {
        await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = true; }, { scope: { sourceIds: [source.id] } });
      }
    });

    await t.test('PDF association precedes detailed parsing without turning name admission into project identity', async caseTest => {
      let detailedCalls = 0;
      let relevanceCalls = 0;
      const spy = { extractMaterial: async (input: PageReviewInput) => {
        detailedCalls++;
        return unavailablePageReview(input, 'Offline detailed parse spy');
      } };
      const classifier = caseTest.mock.method(materialRelevanceMatcher, 'run', async (candidate: NormalizedSourceRecord) => {
        relevanceCalls++;
        const quote = candidate.text.includes('CRM HR')
          ? candidate.text.slice(0, candidate.text.indexOf('CRM HR') + 'CRM HR'.length)
          : candidate.text.slice(0, 200);
        return { status: 'unrelated' as const, subject: null, method: 'model' as const,
          evidence: [{ sourceUrl: candidate.url, locator: 'identity:p1', quote }],
          reasons: ['Собственный предмет документа — эксплуатация другого программного продукта, не ЖК или связанная компания.'] };
      });
      try {
        const body = 'Документация жизненного цикла программного обеспечения «CRM HR». Правообладатель ООО «Е-СОФТ».';
        const original = document('%PDF-offline-unrelated-software', 'software.pdf', 'application/pdf');
        const candidate = normalize(original, body); candidate.kind = 'document';
        const rejected = await processCollectedMaterial({ source, context: spy, normalized: candidate, document: original, target,
          persist: value => ingestSourceRecord({ normalized: value, document: original, target }) });
        assert.equal(relevanceCalls, 1);
        assert.equal(detailedCalls, 0, 'Explicit unrelated association cannot invoke the expensive PDF parser');
        assert.equal(candidate.identity?.status, 'unrelated');
        const state = await readState({ materialIds: [rejected.saved.materialId], projectIds: [project.id] });
        const retained = state.materials.find(material => material.id === rejected.saved.materialId)!;
        assert.deepEqual(await storage.get(retained.versions.find(version => version.id === retained.currentVersionId)!.storageKey!), original.body);
        assert.equal(state.jobs.some(job => job.kind === 'extract' && job.payload.materialId === retained.id), false, 'Terminal target rejection does not schedule a detailed-read retry');
        const root = createJobInState(state, { kind: 'discovery', key: 'unrelated-association-projection',
          subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id } });
        const projected = researchDetail({ state, root, project, jobs: [],
          request: { name: project.name, city: project.city, cityId: project.cityId, actorId: 'offline-fixture' },
          progress: { status: 'completed', firstResultAt: null, finishedAt: null, planned: true, expanded: true, materialIds: [retained.id] } });
        assert.deepEqual(projected.materials, [], 'Normal research/project candidate exposure honors the persisted unrelated outcome');

        const mixedDocument = document('%PDF-offline-existing-other-project-reading', 'other-project.pdf', 'application/pdf');
        const mixed = normalize(mixedDocument, `${body}\n${other}`); mixed.kind = 'document';
        const prior = await processCollectedMaterial({ source, context, normalized: mixed, document: mixedDocument,
          persist: value => ingestSourceRecord({ normalized: value, document: mixedDocument }) });
        const beforeRejection = (await readState({ materialIds: [prior.saved.materialId] })).materials.find(material => material.id === prior.saved.materialId)!;
        const oldPointer = structuredClone(beforeRejection.metadata.pageReview);
        assert.ok(beforeRejection.links.some(link => link.confirmed && link.subject.id === second.id));
        const mixedExtraction: DocumentExtraction = { text: mixed.text, pages: mixed.pages, status: 'ready',
          needsOcrPages: [], language: 'ru', parserVersion: mixed.parserVersion, warnings: [] };
        await processCollectedMaterial({ source, context: spy, normalized: mixed, document: mixedDocument, target,
          persist: value => saveMaterialExtraction({ materialId: prior.saved.materialId, sourceVersionId: prior.saved.sourceVersionId,
            normalized: value, extraction: mixedExtraction, target }) });
        const afterRejection = (await readState({ materialIds: [prior.saved.materialId] })).materials.find(material => material.id === prior.saved.materialId)!;
        assert.equal(detailedCalls, 0);
        assert.deepEqual(afterRejection.metadata.pageReview, oldPointer, 'Association-only rejection preserves the useful full semantic archive');
        assert.ok(afterRejection.links.some(link => link.confirmed && link.subject.id === second.id), 'Target-local rejection cannot erase a proved independent project mention');
        assert.equal((afterRejection.metadata.identityChecks as Record<string, { status: string }>)[`project:${project.id}`]?.status, 'unrelated');
        const checksBeforeReplay = relevanceCalls;
        await processCollectedMaterial({ source, context: spy, normalized: mixed, document: mixedDocument, extraction: mixedExtraction, target,
          persist: value => saveMaterialExtraction({ materialId: prior.saved.materialId, sourceVersionId: prior.saved.sourceVersionId,
            normalized: value, extraction: mixedExtraction, target }) });
        const afterReplay = (await readState({ materialIds: [prior.saved.materialId] })).materials.find(material => material.id === prior.saved.materialId)!;
        assert.equal(relevanceCalls, checksBeforeReplay, 'An exact target rejection is reused without another association call');
        assert.equal(detailedCalls, 0, 'Replaying the target-local rejection does not invoke the detailed parser');
        assert.deepEqual(afterReplay.metadata.pageReview, oldPointer, 'Replaying rejection preserves the validated full semantic archive');
        assert.ok(afterReplay.links.some(link => link.confirmed && link.subject.id === second.id), 'Replay preserves the independent project association');
        assert.equal((afterReplay.metadata.identityChecks as Record<string, { status: string }>)[`project:${project.id}`]?.status, 'unrelated');

        for (const [path, content, status] of [
          ['later-page', `${'Общие сведения об объекте. '.repeat(5)}\n${text}`, 'ready'],
          ['company-only', `${'Общие сведения о компании. '.repeat(5)}\nТОО «Fixture Builder»`, 'ready'],
          ['scanned', '', 'needs_ocr'],
          ['partial', body, 'partial'],
          ['titleless', 'Общие условия документа. '.repeat(5), 'ready'],
          ['oversized', 'Неидентифицированный документ. '.repeat(2_000), 'ready'],
        ] as const) {
          const doc = document(`%PDF-offline-${path}`, `${path}.pdf`, 'application/pdf');
          const normalized = normalize(doc, content); normalized.kind = 'document'; normalized.title = '';
          normalized.extractionStatus = status;
          if (path === 'scanned') normalized.pages = [];
          if (path === 'later-page') normalized.pages = [
            { number: 1, text: 'Общие сведения об объекте.', fragments: [] },
            { number: 2, text, fragments: [] },
          ];
          const beforeFull: number = detailedCalls;
          const beforeRelevance: number = relevanceCalls;
          if (path === 'titleless') classifier.mock.mockImplementation(async () => {
            relevanceCalls++;
            return { status: 'ambiguous' as const, subject: null, method: 'model' as const, evidence: [], reasons: ['Назначение и субъект не установлены.'] };
          });
          await processCollectedMaterial({ source, context: spy, normalized, document: doc,
            target: { ...target, companies: [{ id: 'fixture-builder', names: ['ТОО «Fixture Builder»'], bins: [] }] },
            persist: value => ingestSourceRecord({ normalized: value, document: doc, target }) });
          assert.equal(detailedCalls, beforeFull + 1, `${path}: ambiguous or admitted document retains the detailed visual path`);
          if (path !== 'titleless') assert.equal(relevanceCalls, beforeRelevance, `${path}: no absence-based classification of incomplete text or a literal target/company mention`);
          assert.notEqual(normalized.identity?.status, 'matched', 'Admission alone never establishes project ownership');
        }
      } finally { classifier.mock.restore(); }
    });

    await t.test('real retained CRM PDFs are rejected before the full-parse spy and genuine project PDF is admitted',
      { skip: !environment.SAQ_RELEVANCE_RETAINED_STORAGE_DIR }, async caseTest => {
      const root = environment.SAQ_RELEVANCE_RETAINED_STORAGE_DIR!;
      const fixtures = [
        { key: 'private/ad/ada9bb42f9e6ea0fbb36d371dd9f2a5ac7da8e1da7178ccb233b1ec4f65127f8', unrelated: true },
        { key: 'private/d4/d43fe1343c622a51d2c627f434454ce34b9b9dec036c6135b7174945c8d869c9', unrelated: true },
        { key: 'private/49/49cfcafdb25ea7257987b71dc77d425f49fc02b8482dcfb934271527cfa6a5b5', unrelated: false },
      ];
      let fullCalls = 0;
      const classifier = caseTest.mock.method(materialRelevanceMatcher, 'run', async (candidate: NormalizedSourceRecord) => {
        assert.ok(candidate.text.includes('CRM HR'), 'Real negative fixture identifies its own software product');
        const quote = candidate.text.slice(0, candidate.text.indexOf('CRM HR') + 'CRM HR'.length);
        return { status: 'unrelated' as const, subject: null, method: 'model' as const,
          evidence: [{ sourceUrl: candidate.url, locator: 'identity:p1', quote }],
          reasons: ['Собственное назначение и правообладатель исходного документа относятся к программному продукту CRM HR, не к целевому ЖК/подтверждённым компаниям.'] };
      });
      try {
        for (const fixture of fixtures) {
          const normalized = JSON.parse(await readFile(join(root, fixture.key), 'utf8')) as NormalizedSourceRecord;
          const realTarget = normalized.metadata.target as SourceTarget;
          const fixtureTarget = { ...realTarget, projectId: project.id };
          const bytes = await readFile(join(root, 'private', normalized.rawHash.slice(0, 2), normalized.rawHash));
          normalized.sourceId = source.id;
          const doc: FetchedDocument = { url: normalized.url, requestedUrl: normalized.url, body: bytes,
            contentType: 'application/pdf', fetchedAt: normalized.fetchedAt, headers: {}, status: 200 };
          const before = fullCalls;
          const result = await processCollectedMaterial({ source, normalized, document: doc, target: fixtureTarget,
            context: { extractMaterial: async input => { fullCalls++; return unavailablePageReview(input, 'Retained PDF full-parse spy'); } },
            persist: value => ingestSourceRecord({ normalized: value, document: doc, target: fixtureTarget }) });
          assert.equal(fullCalls, before + (fixture.unrelated ? 0 : 1), normalized.url);
          if (fixture.unrelated) {
            assert.equal(result.capture?.completeness.text, 'complete');
            assert.equal(normalized.identity?.status, 'unrelated');
            const state = await readState({ materialIds: [result.saved.materialId] });
            const retained = state.materials.find(material => material.id === result.saved.materialId)!;
            assert.equal(retained.metadata.identityChecks && (retained.metadata.identityChecks as Record<string, { status: string }>)[`project:${project.id}`]?.status, 'unrelated');
            assert.equal(retained.links.some(link => link.confirmed && link.subject.id === project.id), false);
            const rootJob = createJobInState(state, { kind: 'discovery', key: `retained-relevance-${normalized.rawHash}`,
              subject: { type: 'project', id: project.id }, payload: { operation: 'research-request', projectId: project.id } });
            const projected = researchDetail({ state, root: rootJob, project, jobs: [],
              request: { name: project.name, city: project.city, cityId: project.cityId, actorId: 'offline-fixture' },
              progress: { status: 'completed', firstResultAt: null, finishedAt: null, planned: true, expanded: true, materialIds: [retained.id] } });
            assert.deepEqual(projected.materials, [], 'The real retained CRM is absent from normal project/request materials');
          }
        }
      } finally { classifier.mock.restore(); }
    });

    const pdf = document('%PDF-offline-scanned-original', 'scan.pdf', 'application/pdf');
    const scan = normalize(pdf, ''); scan.kind = 'document'; scan.pages = []; scan.extractionStatus = 'needs_ocr';
    const initial = await processCollectedMaterial({ source, context: { extractMaterial: async input => unavailablePageReview(input, 'OCR pending') }, normalized: scan, document: pdf, target,
      persist: value => ingestSourceRecord({ normalized: value, document: pdf, target }) });
    const old = (await readState({ materialIds: [initial.saved.materialId] })).materials.find(item => item.id === initial.saved.materialId)!.versions[0]!;
    const oldSnapshot = structuredClone(old);
    const extraction: DocumentExtraction = { text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: 'page:1:ocr:line:1' }] }], status: 'ready', parserVersion: 'offline-ocr-1', needsOcrPages: [], warnings: [], language: 'ru' };
    Object.assign(scan, { text, pages: extraction.pages, parserVersion: extraction.parserVersion, extractionStatus: extraction.status });
    await processCollectedMaterial({ source, context, normalized: scan, document: pdf, extraction, target,
      persist: value => saveMaterialExtraction({ materialId: initial.saved.materialId, sourceVersionId: initial.saved.sourceVersionId, extraction, normalized: value, target }) });
    const late = (await readState({ materialIds: [initial.saved.materialId] })).materials.find(item => item.id === initial.saved.materialId)!;
    assert.deepEqual(late.versions.find(version => version.id === old.id), oldSnapshot);
    assert.notEqual(late.currentVersionId, old.id);
    assert.ok(late.links.some(link => link.confirmed && link.subject.id === project.id));
    assert.ok(late.versions.find(version => version.id === late.currentVersionId)!.fragments.every(fragment => !fragment.public));
    assert.deepEqual(scan.participants, []); assert.deepEqual(scan.dates, []);
    assert.equal((await readState({ projectIds: [project.id, second.id] })).projects.length, 2, 'Material extraction never creates other projects');

    // Exercise the real opt-in reader against archived captures, not a mocked DTO or an echoed pointer.
    const publicSource = structuredClone(source); publicSource.config.publicDisplay = true;
    await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.publicDisplay = true; }, { scope: { sourceIds: [source.id] } });
    const readableContext = { extractMaterial: async (input: PageReviewInput) => {
      const review = await extractMaterial(input);
      review.material.summary = input.capture.text.includes('Первое исходное изложение') ? 'Первая сохранённая сводка' : 'Новая сохранённая сводка';
      review.contentGroups = [{ label: 'Основной материал', role: 'main', blockIndices: input.capture.blocks.map(block => block.index) }];
      return review;
    } };
    const readableDocument = document('<main><p>Первое исходное изложение статьи.</p></main>', 'readable');
    const readableNormalized = normalize(readableDocument, 'Первое исходное изложение статьи.');
    readableNormalized.metadata.publicDisplayPermitted = true;
    const readable = await processCollectedMaterial({ source: publicSource, context: readableContext, normalized: readableNormalized, document: readableDocument,
      persist: value => ingestSourceRecord({ normalized: value, document: readableDocument }) });
    const publicMaterial = await getMaterial(readable.saved.materialId, { includeReading: true });
    assert.equal(publicMaterial!.rights, 'public');
    const firstReadingVersion = publicMaterial!.currentVersionId;
    const firstReading = publicMaterial!.versions.find(version => version.id === firstReadingVersion)!.metadata!.materialReading as { status: string; summary: string; groups: { label: string; text: string }[] };
    assert.equal(firstReading.status, 'reviewed');
    assert.equal(firstReading.summary, 'Первая сохранённая сводка');
    assert.doesNotMatch(JSON.stringify(publicMaterial), /pageReview|captureHash|instructionFingerprint|private\//u);
    assert.ok(publicMaterial!.versions.every(version => version.storageKey === null && version.publicStorageKey === null));
    assert.equal((await getMaterial(readable.saved.materialId))!.versions.some(version => version.metadata?.materialReading !== undefined), false, 'Ordinary reads do not load or expose the private semantic archive');

    const changedDocument = document('<main><p>Новое исходное изложение статьи.</p></main>', 'readable');
    const changedNormalized = normalize(changedDocument, 'Новое исходное изложение статьи.'); changedNormalized.metadata.publicDisplayPermitted = true;
    await processCollectedMaterial({ source: publicSource, context: readableContext, normalized: changedNormalized, document: changedDocument,
      persist: value => ingestSourceRecord({ normalized: value, document: changedDocument }) });
    const currentReadingMaterial = await getMaterial(readable.saved.materialId, { includeReading: true });
    const currentReading = currentReadingMaterial!.versions.find(version => version.id === currentReadingMaterial!.currentVersionId)!.metadata!.materialReading as { summary: string };
    assert.equal(currentReading.summary, 'Новая сохранённая сводка');
    const historical = await getMaterial(readable.saved.materialId, { versionId: firstReadingVersion, includeReading: true });
    const historicalReading = historical!.versions.find(version => version.id === firstReadingVersion)!.metadata!.materialReading as { summary: string; groups: { text: string }[] };
    assert.equal(historicalReading.summary, 'Первая сохранённая сводка');

    const apiDocument = document('{"internalRegistryField":"DO_NOT_RENDER_API_ROW","count":12}', 'readable-api', 'application/json');
    const apiNormalized = normalize(apiDocument, 'Публичная сводка реестра.'); apiNormalized.metadata.publicDisplayPermitted = true;
    const apiMaterial = await processCollectedMaterial({ source: publicSource, context: readableContext, normalized: apiNormalized, document: apiDocument,
      persist: value => ingestSourceRecord({ normalized: value, document: apiDocument }) });
    const apiPublic = await getMaterial(apiMaterial.saved.materialId, { includeReading: true });
    assert.equal(apiPublic!.versions.find(version => version.id === apiPublic!.currentVersionId)!.metadata?.materialReading, undefined,
      'Structured API records are not submitted for a duplicate semantic reading');
    assert.doesNotMatch(JSON.stringify(apiPublic), /DO_NOT_RENDER_API_ROW|internalRegistryField|pageReview|captureHash|instructionFingerprint|private\//u);

    const quotationSource = structuredClone(publicSource);
    quotationSource.config.publicFacts = false; quotationSource.config.publicQuotations = true;
    await mutateState(state => {
      const configured = state.sources.find(item => item.id === source.id)!;
      configured.config.publicFacts = false; configured.config.publicQuotations = true;
    }, { scope: { sourceIds: [source.id] } });
    const publishedQuote = 'Краткая разрешённая цитата статьи.';
    const privateParagraph = `PRIVATE_FULL_ARTICLE_ONLY. ${'Закрытый контекст исходной публикации. '.repeat(24)}`.trimEnd();
    const quotedDocument = document(`<main><p>${publishedQuote}</p><p>${privateParagraph}</p></main>`, 'quoted-reading');
    const quotedNormalized = normalize(quotedDocument, `${publishedQuote}\n${privateParagraph}`);
    quotedNormalized.metadata.rawPublicDisplay = false;
    quotedNormalized.metadata.publicProjection = { kind: 'quotation', text: publishedQuote, basis: 'Explicit isolated quotation permission; the full publisher article remains private' };
    const quoted = await processCollectedMaterial({ source: quotationSource, context: readableContext, normalized: quotedNormalized, document: quotedDocument,
      persist: value => ingestSourceRecord({ normalized: value, document: quotedDocument }) });
    const quotedState = await readState({ materialIds: [quoted.saved.materialId] });
    const quotedVersion = quotedState.materials.find(material => material.id === quoted.saved.materialId)!.versions.find(version => version.id === quotedState.materials.find(material => material.id === quoted.saved.materialId)!.currentVersionId)!;
    const privateQuotedReading = await readArchivedMaterialReview(quotedVersion.metadata!.pageReview);
    assert.ok(privateQuotedReading.capture.text.includes(privateParagraph), 'The complete private paragraph was actually captured and assigned to the processed semantic group');
    assert.ok(privateQuotedReading.review.contentGroups.some(group => group.blockIndices.length > 1));
    const quotedPublic = await getMaterial(quoted.saved.materialId, { includeReading: true });
    assert.equal(quotedPublic!.rights, 'public', 'This exercises partial publication, not the blanket restricted-rights branch');
    const visibleQuotedVersion = quotedPublic!.versions.find(version => version.id === quotedPublic!.currentVersionId)!;
    const quotedReading = visibleQuotedVersion.metadata!.materialReading as { summary: string; groups: { text: string }[] };
    assert.equal(quotedReading.summary, 'Новая сохранённая сводка');
    assert.equal(visibleQuotedVersion.fragments.some(fragment => fragment.text.includes(privateParagraph)), false);
    assert.doesNotMatch(JSON.stringify(quotedPublic), /PRIVATE_FULL_ARTICLE_ONLY|Закрытый контекст|pageReview|captureHash|instructionFingerprint|private\//u, 'Semantic groups cannot republish the private full article behind a public quotation');
    const restricted = await getMaterial(first.saved.materialId, { includeReading: true });
    assert.notEqual(restricted!.rights, 'public');
    assert.equal(restricted!.versions.some(version => version.metadata?.materialReading !== undefined), false, 'Restricted material does not gain a summary by opting into reading');
    assert.doesNotMatch(JSON.stringify(restricted), /pageReview|captureHash|instructionFingerprint|private\//u);
  } finally {
    await closeQueues?.();
    await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end(); process.env = environment; await rm(directory, { recursive: true, force: true });
  }
});
