import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import { SafeHttpClient } from '../../../packages/connectors/src/http.js';
import { extractHomeportalImageCandidates } from '../../../packages/connectors/src/image-candidates.js';
import type { NormalizedSourceRecord, SourceImageCandidate } from '../../../packages/connectors/src/types.js';
import { completeImageReview, type ImageOrigin } from '../../../packages/db/src/image-repository.js';
import { createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import type { ImageReviewResult, ImageReviewVerdict } from '../../analysis/src/image-review-contracts.js';
const execute = promisify(execFile);

// Real isolated SQL, storage and the ordinary scheduler/worker/reviewer path.
// Gateway replies are recorded fixtures, not evidence of a real model's relevance decision.
test('photo policy cutover revisits saved current native galleries without source rediscovery or stale acceptance',
  { skip: process.env.SAQ_IMAGES_INTEGRATION !== '1',timeout: 120_000 },async t => {

    const environment = { ...process.env };
    const databaseName = `saq_photo_cutover_${randomUUID().replaceAll('-','')}`;
    const directory = await mkdtemp(join(tmpdir(),'saq-photo-cutover-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${databaseName}`); created = true;
      const url = new URL(requireDatabaseUrl()); url.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = url.href;
      process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
      delete process.env.REDIS_URL;
      process.env.ANALYSIS_API_KEY = 'synthetic-policy-cutover-key';
      process.env.ANALYSIS_BASE_URL = 'https://model-fixture.example.org/v1';
      process.env.ANALYSIS_MODEL = 'gpt-6-luna';
      // Intentional module-loading boundary: static storage/worker imports would capture the caller's STORAGE_DIR before test isolation.
      const { migrate } = await import('../../../packages/db/src/migrate.js');
      const { getPool,closeDatabase: close } = await import('../../../packages/db/src/client.js');
      closeDatabase = close;
      const { mutateState } = await import('../../../packages/db/src/state.js');
      const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
      const { setJobState,createJobInState } = await import('../../../packages/db/src/queue.js');
      const { storage } = await import('../../../packages/db/src/storage.js');
      const { saveCanonicalImage,readImageJobOrigins,readImageDisplayDerivative,readPriorityNativeGalleryJobs,listAcceptedProjectImages,readPublicProjectImage,
        claimImageReview,failImageReview } = await import('../../../packages/db/src/image-repository.js');
      const { enqueueSavedNativeGalleryPolicyReviews,readSavedNativeGalleryPolicyReview } = await import('../../../packages/db/src/image-review-scheduling.js');
      const { scheduleDueJobs,runCollectionJob } = await import('./worker.js');
      const { collectImageJob } = await import('./images.js');
      const { enqueueImageCandidates } = await import('./images.js');
      const { IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION } = await import('../../analysis/src/image-review-contracts.js');
      await migrate();
      await mutateState(state => {
        state.regions.push(...createRegions().map(region => ({ ...region,publicEnabled: true,discoveryEnabled: true,schedulesEnabled: true })));
        const sources = createSources();
        const source = sources.find(source => source.id === 'homeportal-detail')!;
        source.config = { ...source.config,aiUse: true,publicImages: true,publicDisplay: true };
        const websiteSource = sources.find(source => source.id === 'public-web-search')!;
        websiteSource.config = { ...websiteSource.config,aiUse: true,publicImages: true,publicDisplay: true };
        state.sources.push(source,websiteSource);
      },{ forceDatabase: true });
      const bytes = (await execute('python3',['-c',
        'import io,sys; from PIL import Image,ImageDraw; im=Image.new("RGB",(800,600),(80,120,160)); d=ImageDraw.Draw(im); d.rectangle((150,100,600,550),fill=(190,180,150)); d.text((175,200),"FIXTURE",fill=(20,20,20)); out=io.BytesIO(); im.save(out,format="JPEG"); sys.stdout.buffer.write(out.getvalue())',
      ],{ encoding: 'buffer' })).stdout;
      const oldPolicy = 'image-review-1';
      const verdict = (policy: string,relevance: ImageReviewVerdict['relevance'] = 'project'): ImageReviewResult => ({
        model: IMAGE_REVIEW_MODEL,policyVersion: policy,reviewedAt: '2026-01-01T00:00:00.000Z',
        verdict: { relevance,category: 'render',displayQuality: 'usable',beautyScore: 85,confidence: 0.95,reason: 'Recorded policy-cutover fixture, not a model verdict' },
        usage: { inputTokens: null,outputTokens: null,costUsd: null },
      });
      const makePhoto = async (name: string,options: { duplicate?: boolean; placement?: SourceImageCandidate['placement']; current?: boolean; pending?: boolean } = {}) => {
        const text = `Recorded saved native gallery fixture ${name}`;
        const hash = createHash('sha256').update(text).digest('hex');
        const sourceUrl = `https://homeportal.kz/ru/projects/policy-cutover-${name}`;
        const normalized: NormalizedSourceRecord = { sourceId: 'homeportal-detail',externalId: name,url: sourceUrl,title: text,kind: 'project',
          fetchedAt: new Date().toISOString(),rawHash: hash,normalizedHash: hash,significantHash: hash,parserVersion: 'photo-cutover-fixture-1',
          text,pages: [],extractionStatus: 'ready',dates: [],participants: [],geometries: [],provenance: [],warnings: [],
          metadata: { aiUsePermitted: true,publicImagesPermitted: true,publicDisplayPermitted: options.pending === true },
          project: { name: text,address: 'Синтетическая улица, 10',stage: 'construction',parts: [] },
          // Match the observed Homeportal objects-detail gallery shape, not a manufactured publication grant.
          imageCandidates: extractHomeportalImageCandidates({ images: (options.duplicate ? ['first','second'] : ['first']).map(locator => ({
            image_link: `https://images.example.org/policy-cutover/${name}-${locator}.jpg`,caption: `Synthetic saved native gallery ${name}`,
            width: 800,height: 600,
          })) },sourceUrl).map(candidate => ({ ...candidate,placement: options.placement ?? candidate.placement })) };
        const saved = await ingestSourceRecord({ normalized,regionId: 'oskemen' });
        assert.ok(saved.projectId);
        await enqueueImageCandidates({ normalized,saved });
        const jobs = (await getPool().query<{ payload: DurableJob }>(
          "SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,operation}'='image'",[saved.projectId])).rows.map(row => row.payload);
        const origins: ImageOrigin[] = [];
        let assetId = '';
        for (const job of jobs) {
          const observed = await readImageJobOrigins(job.id);
          origins.push(...observed);
          assetId = (await saveCanonicalImage({ bytes,mediaType: 'image/jpeg',originIds: observed.map(origin => origin.id),anonymous: true })).asset.id;
          await setJobState(job.id,{ status: 'completed',result: { model: IMAGE_REVIEW_MODEL,policyVersion: oldPolicy,assetId,accepted: true } });
        }
        const addReview = async (policy: string,relevance: ImageReviewVerdict['relevance'] = 'project') => {
          const review = verdict(policy,relevance);
          await getPool().query(`INSERT INTO image_reviews(project_id,asset_id,model,policy_version,status,origin_id,relevance,category,beauty_score,confidence,result)
            VALUES($1,$2,$3,$4,'completed',$5,$6,$7,$8,$9,$10)`,
          [saved.projectId,assetId,review.model,review.policyVersion,origins[0]!.id,relevance,review.verdict.category,review.verdict.beautyScore,review.verdict.confidence,JSON.stringify(review)]);
          return review;
        };
        await addReview(oldPolicy);
        if (options.current) await addReview(IMAGE_REVIEW_POLICY_VERSION,'unrelated');
        return { normalized,saved,projectId: saved.projectId,assetId,jobs,origins,addReview };
      };
      const makeOwnSitePending = async () => {
        const base = await makePhoto('own-site-pending',{ pending: true });
        await getPool().query('UPDATE image_origins SET public_display_permitted=false WHERE project_id=$1',[base.projectId]);
        const sourceUrl = 'https://towers-oskemen.kz/projects/policy-cutover-own-site';
        const text = 'Тұрғын үй кешені: ресми жоба туралы ақпарат';
        const rawHash = createHash('sha256').update(text).digest('hex');
        const provenance = { sourceUrl,locator: 'html:main',quote: text };
        const normalized: NormalizedSourceRecord = {
          sourceId: 'public-web-search',externalId: 'policy-cutover-own-site',url: sourceUrl,title: text,kind: 'official_notice',
          fetchedAt: new Date().toISOString(),rawHash,normalizedHash: rawHash,significantHash: rawHash,parserVersion: 'photo-cutover-fixture-1',
          text,pages: [],extractionStatus: 'ready',dates: [],participants: [],geometries: [],provenance: [provenance],warnings: [],
          identity: { status: 'matched',method: 'programmatic',subject: { type: 'project',id: base.projectId },evidence: [provenance],reasons: [] },
          metadata: { aiUsePermitted: true,publicImagesPermitted: true,publicDisplayPermitted: true,websitePresence: {
            role: 'project',originRawHash: createHash('sha256').update('saved official project website capture').digest('hex'),provenance,
            selfIdentification: { sourceId: 'public-web-search',sourceUrl,rawHash,
              identity: { status: 'matched',subject: { type: 'project',id: base.projectId } },provenance: [provenance] },
          } },
          imageCandidates: [{ url: 'https://images.example.org/policy-cutover/own-site-pending.jpg',placement: 'project_gallery',
            provenance: { sourceUrl,locator: 'html:img:1',quote: 'Рендер проекта' },width: 800,height: 600 }],
        };
        const saved = await ingestSourceRecord({ normalized,projectId: base.projectId,regionId: 'oskemen' });
        await enqueueImageCandidates({ normalized,saved });
        const jobs = (await getPool().query<{ payload: DurableJob }>(
          "SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,operation}'='image' ORDER BY created_at DESC LIMIT 1",[base.projectId])).rows.map(row => row.payload);
        assert.equal(jobs.length,1);
        const origins = await readImageJobOrigins(jobs[0]!.id);
        assert.equal(origins.length,1);
        assert.equal(origins[0]!.sourceId,'public-web-search');
        assert.equal(origins[0]!.sourceVersionId,saved.sourceVersionId);
        assert.equal(origins[0]!.sourceUrl,sourceUrl);
        assert.equal(origins[0]!.nativeProjectGallery,true);
        assert.equal(origins[0]!.identityStatus,'matched');
        return { ...base,normalized,saved,jobs,origins };
      };
      const fastPending = await makeOwnSitePending();
      const fastFetch = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => ({
        access: { status: 'available' as const,message: 'Synthetic fast-path fixture',checkedAt: new Date().toISOString() },
        document: { url,requestedUrl: url,contentType: 'image/jpeg',body: bytes,fetchedAt: new Date().toISOString(),status: 200,headers: {} },
      }));
      try {
        await setJobState(fastPending.jobs[0]!.id,{ status: 'queued' });
        const result = await collectImageJob(fastPending.jobs[0]!) as { status: string;purpose: string;assetId: string;displayable: boolean };
        assert.deepEqual(result,{ status: 'completed',purpose: 'native_gallery_pending_review',assetId: fastPending.assetId,
          observedSha256: createHash('sha256').update(bytes).digest('hex'),displayable: true });
      } finally { fastFetch.mock.restore(); }
      const positive = await makePhoto('native-photo',{ duplicate: true });
      const banner = await makePhoto('native-banner');
      const current = await makePhoto('already-current',{ current: true });
      const revoked = await makePhoto('revoked');
      const historical = await makePhoto('historical');
      const nonNative = await makePhoto('unknown-placement',{ placement: 'unknown' });
      const revokeAfterEnqueue = await makePhoto('revoked-after-enqueue');
      const cachedAfterEnqueue = await makePhoto('current-after-enqueue');
      const corrupt = await makePhoto('corrupt-storage');
      const cancelled = await makePhoto('cancelled-review');
      await getPool().query('UPDATE image_origins SET public_display_permitted=false WHERE project_id=$1',[revoked.projectId]);
      const changed = { ...historical.normalized,text: `${historical.normalized.text} new captured card`,imageCandidates: [] };
      const changedHash = createHash('sha256').update(changed.text).digest('hex');
      await ingestSourceRecord({ normalized: { ...changed,rawHash: changedHash,normalizedHash: changedHash,significantHash: changedHash },projectId: historical.projectId,regionId: 'oskemen' });
      const immutableBefore = (await getPool().query('SELECT id,payload FROM source_versions ORDER BY id')).rows;
      const originsBefore = (await getPool().query('SELECT * FROM image_origins ORDER BY id')).rows;
      const currentBefore = (await getPool().query('SELECT result FROM image_reviews WHERE project_id=$1 AND policy_version=$2',[current.projectId,IMAGE_REVIEW_POLICY_VERSION])).rows[0]!.result;
      const sourceHttp = t.mock.method(SafeHttpClient.prototype,'request',async () => { throw new Error('Policy updates must not refetch saved image URLs'); });
      const modelCalls = new Map<string,number>();
      const gateway = t.mock.method(globalThis,'fetch',async (input: string | URL | Request,init?: RequestInit) => {
        assert.equal(String(input),'https://model-fixture.example.org/v1/chat/completions');
        const body = JSON.parse(String(init?.body)) as { messages: { role: string;content: { type: string;text?: string }[] }[] };
        const text = body.messages.find(message => message.role === 'user')!.content.find(part => part.type === 'text')!.text!;
        const context = JSON.parse(text.slice(text.indexOf('\n')+1,text.lastIndexOf('\n'))) as {
          project: { id: string };origin: { sourceId: string;placement: string;nativeProjectGallery: boolean;identityStatus: string };
        };
        assert.equal(context.origin.sourceId,context.project.id === fastPending.projectId ? 'public-web-search' : 'homeportal-detail');
        assert.equal(context.origin.placement,'project_gallery');
        assert.equal(context.origin.nativeProjectGallery,true); assert.equal(context.origin.identityStatus,'matched');
        assert.ok([positive.projectId,banner.projectId,fastPending.projectId].includes(context.project.id),'Only current eligible native photos reach the model');
        modelCalls.set(context.project.id,(modelCalls.get(context.project.id) ?? 0)+1);
        const result = verdict(IMAGE_REVIEW_POLICY_VERSION,
          [banner.projectId,fastPending.projectId].includes(context.project.id) ? 'unrelated' : 'project');
        return new Response(JSON.stringify({ id: 'synthetic-cutover-review',object: 'chat.completion',created: 0,model: IMAGE_REVIEW_MODEL,
          choices: [{ index: 0,finish_reason: 'stop',message: { role: 'assistant',content: JSON.stringify(result.verdict) } }],
          usage: { prompt_tokens: 100,completion_tokens: 50,total_tokens: 150 } }),{ headers: { 'content-type': 'application/json' } });
      });
      try {
        await t.test('a saved native derivative is visible even when its durable semantic review is cancelled, without publishing news',async () => {
          const gallery = await listAcceptedProjectImages(fastPending.projectId,{ publicOnly: true });
          assert.equal(gallery.total,1);
          assert.equal(gallery.items[0]?.reviewStatus,'pending');
          assert.equal(gallery.items[0]?.category,null,'Pending imagery carries no model category');
          const original = (await getPool().query<{ storage_key: string }>('SELECT storage_key FROM image_assets WHERE id=$1',[fastPending.assetId])).rows[0]!;
          assert.deepEqual(await storage.get(original.storage_key),bytes,'The display derivative must not replace retained source bytes');
          const observedSha256 = createHash('sha256').update(bytes).digest('hex');
          const derivative = (await getPool().query<{ observed_sha256: string;sha256: string;storage_key: string;media_type: string;byte_length: number }>(
            'SELECT observed_sha256,sha256,storage_key,media_type,byte_length FROM image_display_derivatives WHERE asset_id=$1',[fastPending.assetId])).rows[0]!;
          const origin = (await getPool().query<{ observed_sha256: string }>('SELECT observed_sha256 FROM image_origins WHERE job_id=$1',[fastPending.jobs[0]!.id])).rows[0]!;
          assert.equal(origin.observed_sha256,observedSha256);
          assert.equal(derivative.observed_sha256,origin.observed_sha256,'A display derivative is keyed to the exact observed source image');
          assert.equal(derivative.media_type,'image/jpeg');
          assert.ok(derivative.byte_length > 0 && derivative.byte_length <= 2 * 1024 * 1024,'The compressed JPEG display copy stays within its storage bound');
          assert.match(derivative.storage_key,/^private\//);
          assert.ok(Math.max(gallery.items[0]!.width,gallery.items[0]!.height)>=720,'The decoded display copy retains a long side of at least 720px');
          const displayed = await readPublicProjectImage(fastPending.projectId,fastPending.assetId);
          assert.ok(displayed);
          assert.equal(createHash('sha256').update(displayed.bytes).digest('hex'),derivative.sha256);
          assert.equal(Number((await getPool().query<{ count: string }>('SELECT count(*) AS count FROM image_reviews WHERE project_id=$1 AND policy_version=$2 AND relevance=$3',
            [fastPending.projectId,IMAGE_REVIEW_POLICY_VERSION,'news'])).rows[0]?.count),0,'News remains unpublished until a current visual verdict');
          const policyJob = (await getPool().query<{ id: string }>("SELECT id FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='image_policy_review'",
            [fastPending.projectId])).rows[0]!;
          await getPool().query("UPDATE jobs SET status='cancelled',cancel_requested=true,payload=jsonb_set(payload,'{cancelRequested}','true'::jsonb) WHERE id=$1",[policyJob.id]);
          assert.equal((await listAcceptedProjectImages(fastPending.projectId,{ publicOnly: true })).total,1,
            'Eligible native images publish before or despite the later semantic review');
          assert.ok(await readPublicProjectImage(fastPending.projectId,fastPending.assetId));
          await getPool().query("UPDATE jobs SET status='queued',cancel_requested=false,payload=jsonb_set(payload,'{cancelRequested}','false'::jsonb) WHERE id=$1",[policyJob.id]);
          assert.equal(Number((await getPool().query<{ count: string }>("SELECT count(*) AS count FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='image_policy_review'",
            [fastPending.projectId])).rows[0]?.count),1,'The completed fast path must enqueue its durable later review');
          assert.equal(gateway.mock.callCount(),0,'Pending publication completes before visual-model work');
        });
        await t.test('ordinary scheduling creates one policy-keyed image job per saved asset and preserves provenance',async () => {
          await scheduleDueJobs();
          assert.equal(await enqueueSavedNativeGalleryPolicyReviews(),0);
          const pending = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload#>>'{payload,purpose}'='image_policy_review' ORDER BY subject_id")).rows.map(row => row.payload);
          assert.equal(pending.length,7);
          assert.equal(pending.filter(job => job.subject?.id === positive.projectId).length,1,'Repeated native URLs sharing an asset do not multiply review');
          assert.ok(pending.some(job => job.subject?.id === fastPending.projectId),'Completed fast-path images must get a durable policy review job');
          assert.ok(pending.every(job => job.kind === 'fetch' && job.payload.operation === 'image' && job.idempotencyKey.includes(IMAGE_REVIEW_POLICY_VERSION)));
          assert.deepEqual((await getPool().query('SELECT * FROM image_origins ORDER BY id')).rows,originsBefore,'Scheduling must not clone or strengthen origin grants');
          assert.equal(gateway.mock.callCount(),0); assert.equal(sourceHttp.mock.callCount(),0);
        });
        const policyJob = async (projectId: string) => (await getPool().query<{ payload: DurableJob }>(
          "SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='image_policy_review'",[projectId])).rows[0]!.payload;
        await t.test('native policy work retains gallery priority but cannot borrow another project origin',async () => {
          const job = await policyJob(positive.projectId);
          assert.ok((await readPriorityNativeGalleryJobs()).has(job.id));
          const forged = await mutateState(state => createJobInState(state,{ kind: 'fetch',key: 'synthetic-forged-native-policy-origin',
            subject: { type: 'project',id: positive.projectId },sourceId: job.sourceId,regionId: job.regionId,inputVersionIds: job.inputVersionIds,
            payload: { ...job.payload,originId: banner.origins[0]!.id } }),{ scope: { jobIds: [] } });
          assert.equal((await readPriorityNativeGalleryJobs()).has(forged.id),false);
          assert.equal(await readSavedNativeGalleryPolicyReview(forged),null);
          assert.equal((await runCollectionJob(forged.id) as { status: string }).status,'needs_configuration');
          assert.equal(gateway.mock.callCount(),0);
        });
        await t.test('a persisted negative verdict withdraws a pending image without preparing another vision request',async () => {
          const claim = await claimImageReview(fastPending.projectId,fastPending.assetId,fastPending.origins[0]!.id,
            createHash('sha256').update('recorded negative withdrawal fixture').digest('hex'));
          assert.equal(claim.status,'claimed');
          if (claim.status !== 'claimed') throw new Error('Expected a newly claimed negative fixture review');
          await completeImageReview(fastPending.projectId,fastPending.assetId,claim.token,
            verdict(IMAGE_REVIEW_POLICY_VERSION,'unrelated'));
          const job = await policyJob(fastPending.projectId);
          const rejected = await runCollectionJob(job.id) as { accepted: boolean;reviewCached: boolean };
          assert.equal(rejected.accepted,false); assert.equal(rejected.reviewCached,true);
          assert.equal((await listAcceptedProjectImages(fastPending.projectId,{ publicOnly: true })).total,0);
          assert.equal(await readPublicProjectImage(fastPending.projectId,fastPending.assetId),null);
          assert.equal((await getPool().query('SELECT relevance FROM image_reviews WHERE project_id=$1 AND policy_version=$2',
            [fastPending.projectId,IMAGE_REVIEW_POLICY_VERSION])).rows[0]?.relevance,'unrelated');
          assert.equal(modelCalls.has(fastPending.projectId),false);
        });
        await t.test('saved bytes reach the common current reviewer and a banner stays excluded despite old acceptance',async () => {
          const job = await policyJob(positive.projectId);
          const reviewed = await runCollectionJob(job.id) as { accepted: boolean;reviewCached: boolean;policyVersion: string };
          assert.equal(reviewed.accepted,true); assert.equal(reviewed.reviewCached,false); assert.equal(reviewed.policyVersion,IMAGE_REVIEW_POLICY_VERSION);
          assert.equal((await listAcceptedProjectImages(positive.projectId,{ publicOnly: true })).total,1);
          assert.equal((await listAcceptedProjectImages(positive.projectId,{ publicOnly: true })).items[0]?.origins[0]?.sourceUrl,positive.normalized.url);
          const display = await readImageDisplayDerivative(positive.assetId,createHash('sha256').update(bytes).digest('hex'));
          assert.ok(display,'A canonical asset with a saved display derivative should retain its exact observed-image variant');
          assert.deepEqual((await readPublicProjectImage(positive.projectId,positive.assetId))?.bytes,display.bytes);
          assert.deepEqual(await runCollectionJob(job.id),reviewed);
          assert.equal(modelCalls.get(positive.projectId),1);
          const rejected = await runCollectionJob((await policyJob(banner.projectId)).id) as { accepted: boolean };
          assert.equal(rejected.accepted,false);
          assert.equal((await listAcceptedProjectImages(banner.projectId)).total,0);
          assert.equal(await readPublicProjectImage(banner.projectId,banner.assetId),null);
          assert.equal(modelCalls.has(banner.projectId),true);
          assert.equal(sourceHttp.mock.callCount(),0);
        });
        await t.test('execution rechecks a revoked confirmed link after enqueue without model calls',async () => {
          const job = await policyJob(revokeAfterEnqueue.projectId);
          await getPool().query('UPDATE material_links SET confirmed=false WHERE material_id=$1',[revokeAfterEnqueue.saved.materialId]);
          assert.equal((await readPriorityNativeGalleryJobs()).has(job.id),false);
          assert.equal((await runCollectionJob(job.id) as { status: string }).status,'needs_configuration');
          assert.equal(modelCalls.has(revokeAfterEnqueue.projectId),false);
        });
        await t.test('a current decision completed after scheduling remains unchanged and consumes no model call',async () => {
          const recorded = await cachedAfterEnqueue.addReview(IMAGE_REVIEW_POLICY_VERSION,'uncertain');
          const result = await runCollectionJob((await policyJob(cachedAfterEnqueue.projectId)).id) as { accepted: boolean;reviewCached: boolean };
          assert.equal(result.accepted,false); assert.equal(result.reviewCached,true);
          assert.equal(modelCalls.has(cachedAfterEnqueue.projectId),false);
          assert.deepEqual((await getPool().query('SELECT result FROM image_reviews WHERE project_id=$1 AND policy_version=$2',
            [cachedAfterEnqueue.projectId,IMAGE_REVIEW_POLICY_VERSION])).rows[0]!.result,recorded);
          assert.deepEqual((await getPool().query('SELECT result FROM image_reviews WHERE project_id=$1 AND policy_version=$2',
            [current.projectId,IMAGE_REVIEW_POLICY_VERSION])).rows[0]!.result,currentBefore);
        });
        await t.test('policy review preserves active leases and can reclaim an expired in-flight lease',async () => {
          const gatewayCallsBefore = gateway.mock.callCount();
          const contextHash = createHash('sha256').update('synthetic-policy-lease-context').digest('hex');
          const claim = () => claimImageReview(corrupt.projectId,corrupt.assetId,corrupt.origins[0]!.id,contextHash,{ reopenChangedContext: false });
          const first = await claim();
          assert.equal(first.status,'claimed');
          assert.equal((await claim()).status,'busy');
          await getPool().query("UPDATE image_reviews SET lease_until=now()-interval '1 second' WHERE project_id=$1 AND asset_id=$2 AND policy_version=$3",
            [corrupt.projectId,corrupt.assetId,IMAGE_REVIEW_POLICY_VERSION]);
          const recovered = await claim();
          assert.equal(recovered.status,'claimed');
          if (recovered.status !== 'claimed') throw new Error('Expected the expired image review lease');
          await failImageReview(corrupt.projectId,corrupt.assetId,recovered.token,'Recorded lease-recovery fixture');
          assert.equal(gateway.mock.callCount(),gatewayCallsBefore);
        });
        await t.test('corrupt saved bytes and operator cancellation cannot enter review or reopen the queue',async () => {
          const corruptJob = await policyJob(corrupt.projectId);
          const gatewayCallsBefore = gateway.mock.callCount();
          const read = t.mock.method(storage,'get',async () => new Uint8Array([0xff,0xd8,0xff,0]));
          try { await assert.rejects(runCollectionJob(corruptJob.id),/SHA-256/); }
          finally { read.mock.restore(); }
          const cancelledJob = await policyJob(cancelled.projectId);
          const reviewJobsBefore = (await getPool().query<{ count: string }>(
            "SELECT count(*) AS count FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='image_policy_review'",[cancelled.projectId])).rows[0]!.count;
          await getPool().query("UPDATE jobs SET cancel_requested=true,payload=jsonb_set(payload,'{cancelRequested}','true'::jsonb) WHERE id=$1",[cancelledJob.id]);
          await setJobState(cancelledJob.id,{ status: 'cancelled' });
          assert.deepEqual(await runCollectionJob(cancelledJob.id),{ cancelled: true });
          assert.equal((await getPool().query<{ status: string }>('SELECT status FROM jobs WHERE id=$1',[cancelledJob.id])).rows[0]?.status,'cancelled');
          assert.equal((await getPool().query<{ count: string }>(
            "SELECT count(*) AS count FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='image_policy_review'",[cancelled.projectId])).rows[0]!.count,reviewJobsBefore);
          assert.equal(Number((await getPool().query<{ count: string }>(
            'SELECT count(*) AS count FROM image_reviews WHERE project_id=$1 AND policy_version=$2',[cancelled.projectId,IMAGE_REVIEW_POLICY_VERSION])).rows[0]?.count),0);
          assert.equal(await enqueueSavedNativeGalleryPolicyReviews(),0);
          assert.equal(modelCalls.has(corrupt.projectId),false); assert.equal(modelCalls.has(cancelled.projectId),false);
          assert.equal(gateway.mock.callCount(),gatewayCallsBefore); assert.equal(sourceHttp.mock.callCount(),0);
          assert.deepEqual((await getPool().query('SELECT id,payload FROM source_versions ORDER BY id')).rows,immutableBefore);
          assert.deepEqual((await getPool().query('SELECT * FROM image_origins ORDER BY id')).rows,originsBefore);
          assert.equal((await getPool().query<{ relevance: string }>(
            'SELECT relevance FROM image_reviews WHERE project_id=$1 AND policy_version=$2',[cancelled.projectId,oldPolicy])).rows[0]?.relevance,'project');
        });
      } finally { sourceHttp.mock.restore(); gateway.mock.restore(); }
    } finally {
      await closeDatabase?.();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end();
      await rm(directory,{ recursive: true,force: true });
      for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
      Object.assign(process.env,environment);
    }
  });
