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
import { publicWebSearchAdapter } from '../../../packages/connectors/src/adapters/public-web.js';
import type { ConnectorContext, FetchedDocument } from '../../../packages/connectors/src/types.js';
import type { PageReviewInput } from '../../../packages/connectors/src/page-review.js';
import { INSTAGRAM_POST_TYPE } from '../../../packages/analysis-contracts/src/structured-facts.js';
import { PAGE_REVIEW_MODEL, unavailablePageReview } from '../../analysis/src/page-review-contracts.js';

const execute = promisify(execFile);

test('source-backed organic promotion persists and replays the same kind without granting ownership from a candidate', {
  skip: process.env.SAQ_SOCIAL_PROMOTION_INTEGRATION !== '1', timeout: 120_000,
}, async () => {
  const environment = { ...process.env };
  const name = `saq_promotion_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-promotion-'));
  const redisName = `saq-promotion-${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let created = false, redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); created = true;
    const url = new URL(requireDatabaseUrl()); url.pathname = `/${name}`;
    Object.assign(process.env, { DATABASE_URL: url.href, DEMO_MODE: 'false', STORAGE_DIR: directory });
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/); process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { closeDatabase: close } = await import('../../../packages/db/src/client.js'); closeDatabase = close;
    const { closeQueues: closeQueueConnections } = await import('../../../packages/db/src/queue.js'); closeQueues = closeQueueConnections;
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { ingestSourceRecord, readArchivedMaterialReview } = await import('../../../packages/db/src/ingest.js');
    const { getMaterial } = await import('../../../packages/db/src/service.js');
    const { loadTargetWebPresence } = await import('../../../packages/db/src/web-presence.js');
    const { processCollectedMaterial } = await import('./context.js');
    await migrate();
    const project = { ...structuredClone(createDemoData().projects[0]!), id: 'promotion-project', name: 'Лунный Берег', formerNames: [],
      city: 'Оскемен', cityId: 'oskemen', regionId: 'oskemen', address: 'ул. Абая, 10', materialIds: [] as string[], participants: [],
      companyId: null, dataset: 'production' as const, synthetic: false, geometries: [], parts: [], timeline: [], bases: [], deadlines: [],
      risk: null, sourceUrls: [], point: null, cadastralNumbers: [], redirectedTo: null,
      report: { status: 'missing' as const, report: null, history: [], lastError: null } };
    const source = createSources().find(item => item.id === 'public-web-search')!;
    source.config = { ...source.config, automatedCollection: true, aiUse: true, publicDisplay: false, confirmedDomains: ['builder.example.org'] };
    await mutateState(state => { state.regions.push(...createRegions()); state.sources.push(source); state.projects.push(project); }, { forceDatabase: true });
    const target = { projectId: project.id, projectName: project.name, city: project.city, address: project.address };
    const ownText = `ЖК «${project.name}» в Оскемене, ${project.address}. Строящийся комплекс: просторный двор и современные квартиры для вашей семьи.`;
    const context: ConnectorContext = { permissions: { automatedCollection: true, aiUse: true, publicDisplay: false },
      confirmedDomains: ['builder.example.org'], extractMaterial: async (input: PageReviewInput) => {
        const { capture } = input;
        const review = unavailablePageReview(input, 'Recorded offline semantics');
        review.status = 'reviewed'; review.reason = null; review.modelObserved = PAGE_REVIEW_MODEL;
        review.material.kind = capture.origin.contentType === INSTAGRAM_POST_TYPE ? 'social_media_post' : 'news';
        review.coverage.blocks = capture.blocks.map(block => ({ index: block.index, status: 'processed', reason: null }));
        const block = capture.blocks.find(block => capture.text.slice(block.start, block.end).includes(project.name))!;
        const proof = { kind: 'block' as const, index: block.index, start: 0, end: block.end - block.start, quote: capture.text.slice(block.start, block.end) };
        review.entities = [{ index: 0, kind: 'project', name: project.name, city: project.city, address: project.address, identifiers: [], evidence: [proof] }];
        review.contentGroups = [{ label: 'Презентация строящегося ЖК', role: capture.origin.contentType === INSTAGRAM_POST_TYPE ? 'project_presentation' : 'main', blockIndices: [block.index] }];
        return review;
      } };
    const website: FetchedDocument = { body: Buffer.from(`<main><p>${ownText}</p><a href="https://www.instagram.com/trustedbuilder/">Instagram</a></main>`),
      url: 'https://builder.example.org/project', requestedUrl: 'https://builder.example.org/project', contentType: 'text/html',
      fetchedAt: '2026-10-19T07:00:00Z', status: 200, headers: {} };
    const siteNormalized = await publicWebSearchAdapter.normalize({ document: website, record: { externalId: website.url, url: website.url, data: { target } },
      access: { status: 'available', message: 'Offline first-party website', checkedAt: website.fetchedAt } }, context);
    const site = await processCollectedMaterial({ source, context, normalized: siteNormalized, document: website, target,
      persist: normalized => ingestSourceRecord({ normalized, document: website, target }) });
    assert.equal((await loadTargetWebPresence(target)).socialProfileSources?.[0]?.sourceVersionId, site.saved.sourceVersionId);
    const savePost = async (id: string, username = 'trustedbuilder') => {
      const postUrl = `https://www.instagram.com/reel/${id}/`;
      const document: FetchedDocument = { ...website, url: postUrl, requestedUrl: postUrl, contentType: INSTAGRAM_POST_TYPE,
        headers: { 'x-saq-capture-origin': 'yt-dlp', 'x-saq-status-origin': 'tool-success-not-publisher-http' },
        body: Buffer.from(JSON.stringify({ schema: 'instagram-post-1', tool: 'yt-dlp', toolVersion: '2026.8.19', sourceUrl: postUrl,
          id, title: 'Native retained project post', caption: ownText, channel: username, uploader: username, uploaderId: username,
          timestamp: 1792393200, cover: { url: 'https://cdn.example.org/post.jpg', width: 1080, height: 1920 } })) };
      const normalized = await publicWebSearchAdapter.normalize({ document, record: { externalId: id, url: postUrl, data: { target } },
        access: { status: 'available', message: 'Offline native post', checkedAt: document.fetchedAt } }, context);
      // Neither an arbitrary queued candidate nor a supplied proof grants publisher ownership.
      normalized.metadata.linkedSocialProfile = { url: `https://instagram.com/${username}`, status: 'linked_candidate' };
      normalized.metadata.socialPromotionProof = { version: 1, profileUrl: `https://instagram.com/${username}` };
      return processCollectedMaterial({ source, context, normalized, document, target,
        persist: value => ingestSourceRecord({ normalized: value, document, target }) });
    };
    const first = await savePost('OwnedPresentation');
    const state = await readState({ materialIds: [first.saved.materialId] });
    const material = state.materials.find(item => item.id === first.saved.materialId)!;
    assert.equal(material.kind, 'advertisement', 'Organic first-party project presentation needs no purchase CTA');
    assert.ok(material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
    const version = material.versions.find(item => item.id === material.currentVersionId)!;
    const archive = await readArchivedMaterialReview(version.metadata!.pageReview);
    const proof = version.metadata!.socialPromotionProof as { account: { sourceVersionId: string }; promotion: { kind: string } };
    assert.equal(proof.account.sourceVersionId, site.saved.sourceVersionId); assert.equal(proof.promotion.kind, 'promotion');
    assert.equal(archive.review.material.kind, 'social_media_post', 'The immutable model review is not rewritten');
    const dto = await getMaterial(material.id, { includeReading: true, readingActor: { id: 'promotion-reader', role: 'analyst' } });
    assert.equal(dto?.kind, 'advertisement', 'DTO uses the same exact proof instead of changing ad back to news');
    const repeated = await savePost('OwnedPresentation');
    const after = await readState({ materialIds: [repeated.saved.materialId] });
    const retained = after.materials.find(item => item.id === material.id)!;
    assert.equal(retained.kind, 'advertisement'); assert.deepEqual(retained.versions, material.versions, 'Replay preserves immutable acquisition history');
    const outsider = await savePost('OtherPublisher', 'unconfirmedpublisher');
    assert.equal((await readState({ materialIds: [outsider.saved.materialId] })).materials.find(item => item.id === outsider.saved.materialId)!.kind, 'news');
    await mutateState(current => { for (const link of current.materials.find(item => item.id === site.saved.materialId)!.links) link.confirmed = false; }, { scope: { materialIds: [site.saved.materialId] } });
    const unowned = await savePost('RevokedWebsite');
    assert.equal((await readState({ materialIds: [unowned.saved.materialId] })).materials.find(item => item.id === unowned.saved.materialId)!.kind, 'news', 'A no-longer-confirmed website cannot issue new account attribution');
  } finally {
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end(); process.env = environment; await rm(directory, { recursive: true, force: true });
  }
});
