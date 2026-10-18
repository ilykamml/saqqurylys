import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { contentHashes } from '../../../packages/connectors/src/hash.js';
import type { DocumentExtraction, FetchedDocument, NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import type { PageReviewInput, PageReviewResult } from '../../../packages/connectors/src/page-review.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../analysis/src/page-review-contracts.js';
import { INSTAGRAM_POST_TYPE } from '../../../packages/analysis-contracts/src/structured-facts.js';
import { publicWebSearchAdapter } from '../../../packages/connectors/src/adapters/public-web.js';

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
    const { storage } = await import('../../../packages/db/src/storage.js');
    const { getMaterial } = await import('../../../packages/db/src/service.js');
    const { processCollectedMaterial } = await import('./context.js');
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
    assert.equal(retried.jobs.find(job => job.id === retry.id)!.stage, 'material_semantics_pending');
    assert.equal(retried.jobs.find(job => job.id === retry.id)!.status, 'queued', 'The consumer cannot fake successful parsing while unavailable');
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
        const current = material.versions.find(version => version.id === material.currentVersionId)!;
        assert.deepEqual(current.metadata?.target, companyTarget, `Request ${rootId} cannot replace a company target with its project`);
        assert.equal(material.links.some(link => link.confirmed && link.subject.type === 'project'), false);
        const imageJobs = await getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'operation'='image' AND payload->'payload'->>'sourceVersionId'=$1", [companyCapture.saved.sourceVersionId]);
        assert.equal(imageJobs.rowCount, 0, 'Company-only candidate images cannot acquire the root project through continuation');
      } finally {
        await mutateState(state => { state.sources.find(item => item.id === source.id)!.config.aiUse = true; }, { scope: { sourceIds: [source.id] } });
      }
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
    assert.ok(firstReading.groups.some(group => group.text.includes('Первое исходное изложение статьи.')));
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
    assert.ok(historicalReading.groups.some(group => group.text.includes('Первое исходное изложение')));
    assert.equal(historicalReading.groups.some(group => group.text.includes('Новое исходное изложение')), false, 'Historical reads cannot borrow the new capture or semantic result');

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
    assert.ok(quotedReading.groups.some(group => group.text.includes(publishedQuote)), 'Already published source blocks remain readable');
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
