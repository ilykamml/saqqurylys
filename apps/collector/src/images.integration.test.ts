import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import type { HttpRequestOptions, NormalizedSourceRecord, SourceImageCandidate } from '../../../packages/connectors/src/types.js';
import { SafeHttpClient } from '../../../packages/connectors/src/http.js';
import type { CanonicalImageResult, ImageOrigin } from '../../../packages/db/src/image-repository.js';
import { createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import type { ImageReviewResult, ImageReviewVerdict } from '../../analysis/src/image-review-contracts.js';

interface PersistedFixtureImage extends CanonicalImageResult { origins: ImageOrigin[] }

const execute = promisify(execFile);
const fixtureImage = String.raw`
import io, random, sys
from PIL import Image, ImageDraw, ImageEnhance, ImageOps, ImageFilter
seed, transform = int(sys.argv[1]), sys.argv[2]
rng = random.Random(seed)
w, h = 960, 720
im = Image.frombytes('RGB',(w,h),rng.randbytes(w*h*3)).filter(ImageFilter.GaussianBlur(1.2))
d = ImageDraw.Draw(im)
for n in range(300):
    x,y = rng.randrange(w),rng.randrange(h)
    size = rng.randrange(5,65)
    color = tuple(rng.randrange(256) for _ in range(3))
    d.rectangle((x,y,x+size,y+size),outline=color,width=rng.randrange(1,5))
for row in range(10):
    for col in range(14):
        x,y = 115+col*46,100+row*46
        d.rectangle((x,y,x+25,y+30),outline=(220,220,220),width=2)
        d.line((x,y+15,x+25,y+15),fill=(20,30,40),width=2)
d.text((20,20),'SYNTHETIC BUILDING IMAGE '+str(seed),fill=(245,245,245))
original = io.BytesIO()
im.save(original,format='JPEG',quality=94)
im = Image.open(io.BytesIO(original.getvalue())).convert('RGB')
if transform == 'original':
    sys.stdout.buffer.write(original.getvalue())
else:
    if transform == 'mirror': im = ImageOps.mirror(im)
    elif transform == 'crop': im = im.crop((120,90,880,650)).resize((960,720))
    elif transform == 'colour': im = ImageEnhance.Brightness(ImageEnhance.Color(im).enhance(0.45)).enhance(1.12)
    else: raise ValueError('unknown fixture transformation')
    output = io.BytesIO()
    im.save(output,format='JPEG',quality=72)
    sys.stdout.buffer.write(output.getvalue())
`;

function record(externalId: string, candidates: SourceImageCandidate[]): NormalizedSourceRecord {
  const text = `Искусственный объект для проверки изображений ${externalId}`;
  const hash = createHash('sha256').update(text).digest('hex');
  return { sourceId: 'homeportal-detail', externalId, url: `https://homeportal.kz/ru/projects/${externalId}`, title: text, kind: 'project',
    fetchedAt: new Date().toISOString(), rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: 'image-invariant-fixture-1',
    text, pages: [], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], warnings: [], metadata: { aiUsePermitted: true, publicDisplayPermitted: false },
    project: { name: text, address: 'Искусственная улица, 10', stage: 'construction', parts: [] }, imageCandidates: candidates };
}

/** Real SQL, private storage and OpenCV matching; recorded verdicts exercise only the review persistence boundary, never pretend to be model evidence. */
test('image lifecycle preserves origins, verifies transformations before another binary, caches verdicts and exposes only sorted accepted metadata',
  { skip: process.env.SAQ_IMAGES_INTEGRATION !== '1', timeout: 240_000 }, async t => {
    const originalEnvironment = { ...process.env };
    const databaseName = `saq_images_${randomUUID().replaceAll('-','')}`;
    const directory = await mkdtemp(join(tmpdir(),'saq-images-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = databaseUrl.href;
      process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
      process.env.SAQ_IMAGE_FIXTURE_TOKEN = 'synthetic-image-bearer-never-forwarded';
      process.env.SAQ_IMAGE_FIXTURE_COOKIE = 'synthetic-image-cookie-never-forwarded';
      delete process.env.REDIS_URL; // Enqueueing images must not require Redis or await model work.
      // Module-loading boundary: LocalStorage captures STORAGE_DIR at import, so static imports would touch the caller's storage.
      const { migrate } = await import('../../../packages/db/src/migrate.js');
      const { getPool, closeDatabase: close } = await import('../../../packages/db/src/client.js');
      const { mutateState } = await import('../../../packages/db/src/state.js');
      const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
      const { storage } = await import('../../../packages/db/src/storage.js');
      const { setJobState } = await import('../../../packages/db/src/queue.js');
      const { claimImageReview, completeImageReview, failImageReview, listAcceptedProjectImages, readImageCollectionContext, readImageJobOrigins, readImageReferenceAssets, readPublicProjectImage, saveCanonicalImage, setImageOriginStatus } = await import('../../../packages/db/src/image-repository.js');
      const { IMAGE_REVIEW_MODEL, IMAGE_REVIEW_POLICY_VERSION } = await import('../../analysis/src/image-review-contracts.js');
      const { collectImageJob, enqueueImageCandidates, isImageCollectionJob } = await import('./images.js');
      const { runCollectionJob } = await import('./worker.js');
      closeDatabase = close;
      await migrate();
      await mutateState(state => {
        state.regions.push(...createRegions());
        state.sources.push(...createSources().filter(source => source.id === 'homeportal-detail').map(source => ({ ...source, coverage: [], config: { ...source.config, aiUse: true, publicDisplay: false, publicImages: false,
          credentialsEnv: { bearerToken: 'SAQ_IMAGE_FIXTURE_TOKEN',cookie: 'SAQ_IMAGE_FIXTURE_COOKIE' } } })));
      },{ forceDatabase: true });
      const names = ['original','exact','mirror','crop','colour','beautiful','beautiful-tie','rejected','uncertain','failure','race-original','race-mirror'];
      const candidate = (name: string, locator = `gallery:${name}`): SourceImageCandidate => ({ url: `https://images.example.org/image-invariants/${name}.jpg`, placement: 'project_gallery',
        provenance: { sourceUrl: 'https://homeportal.kz/ru/projects/image-invariants?signature=synthetic-expiring-signature&ref=gallery', locator },
        caption: 'Закрытая подпись: synthetic-contact@example.org', author: 'Искусственный фотограф' });
      const normalized = record('image-invariants',[...names.map(name => candidate(name)),candidate('original','gallery:second-locator')]);
      const saved = await ingestSourceRecord({ normalized, regionId: 'oskemen' });
      assert.ok(saved.projectId);
      const projectId = saved.projectId;
      assert.equal(await enqueueImageCandidates({ normalized,saved }),names.length);
      assert.equal(await enqueueImageCandidates({ normalized,saved }),0);
      const jobs = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'operation'='image' ORDER BY id")).rows.map(row => row.payload);
      assert.equal(jobs.length,names.length);
      assert.ok(jobs.every(isImageCollectionJob));
      const byName = Object.fromEntries(names.map(name => [name,jobs.find(job => String(job.payload.imageUrl).endsWith(`/${name}.jpg`))!]));
      const images: Record<string,Uint8Array> = {};
      for (const [name,seed,transform] of [
        ['original',7,'original'],['mirror',7,'mirror'],['crop',7,'crop'],['colour',7,'colour'],
        ['beautiful',31,'original'],['beautiful-tie',47,'original'],['rejected',59,'original'],['uncertain',71,'original'],['failure',83,'original'],
        ['race-original',97,'original'],['race-mirror',97,'mirror'],
      ] as const) {
        images[name] = (await execute('python3',['-c',fixtureImage,String(seed),transform],{ encoding: 'buffer', maxBuffer: 20*1024*1024 })).stdout;
      }
      images.exact = images.original!;
      const persist = async (name: string) => {
        const origins = await readImageJobOrigins(byName[name]!.id);
        const result = await saveCanonicalImage({ bytes: images[name]!, mediaType: 'image/jpeg', originIds: origins.map(origin => origin.id), anonymous: true });
        return { ...result, origins };
      };
      const original = await persist('original');
      await t.test('exact, mirror, crop and colour/JPEG changes retain one binary and all locators', async () => {
        assert.equal(original.duplicate,false);
        assert.equal(original.origins.length,2);
        const duplicates = await Promise.all(['exact','mirror','crop','colour'].map(persist));
        assert.ok(duplicates.every(result => result.duplicate && result.asset.id === original.asset.id));
        assert.equal((await getPool().query('SELECT id FROM image_assets')).rowCount,1);
        assert.equal((await getPool().query('SELECT id FROM image_origins WHERE asset_id=$1',[original.asset.id])).rowCount,6);
        assert.equal((await getPool().query('SELECT sha256 FROM image_asset_hashes WHERE asset_id=$1',[original.asset.id])).rowCount,4);
        for (const name of ['mirror','crop','colour']) {
          const hash = createHash('sha256').update(images[name]!).digest('hex');
          await assert.rejects(storage.get(`private/${hash.slice(0,2)}/${hash}`),{ code: 'ENOENT' });
        }
        assert.equal((await stat(join(directory,original.asset.storageKey))).mode & 0o777,0o600);
      });
      const fixtureContext = createHash('sha256').update('recorded-invariant-image-context').digest('hex');
      const approve = async (result: PersistedFixtureImage, relevance: ImageReviewVerdict['relevance'], beautyScore: number) => {
        const claim = await claimImageReview(projectId,result.asset.id,result.origins[0]!.id,fixtureContext);
        assert.equal(claim.status,'claimed');
        if (claim.status !== 'claimed') throw new Error('Expected a review claim');
        const review: ImageReviewResult = { model: IMAGE_REVIEW_MODEL, policyVersion: IMAGE_REVIEW_POLICY_VERSION, reviewedAt: new Date().toISOString(),
          verdict: { relevance, category: 'construction', beautyScore, confidence: 0.95, reason: 'Recorded invariant-test verdict, not a model invocation' },
          usage: { inputTokens: null, outputTokens: null, costUsd: null } };
        await completeImageReview(projectId,result.asset.id,claim.token,review);
        const job = jobs.find(item => item.payload.imageUrl === result.origins[0]!.imageUrl)!;
        await setImageOriginStatus(job.id,'reviewed');
        return review;
      };
      const originalVerdict = await approve(original,'project',80);
      await t.test('verified duplicates reuse the exact verdict, including rejected or uncertain decisions', async () => {
        const origins = await readImageJobOrigins(byName.crop!.id);
        const cached = await claimImageReview(projectId,original.asset.id,origins[0]!.id,fixtureContext);
        assert.deepEqual(cached,{ status: 'cached', result: originalVerdict });
        for (const name of ['rejected','uncertain'] as const) {
          const result = await persist(name);
          const verdict = await approve(result,name === 'rejected' ? 'unrelated' : 'uncertain',100);
          assert.deepEqual(await claimImageReview(projectId,result.asset.id,result.origins[0]!.id,fixtureContext),{ status: 'cached', result: verdict });
        }
      });
      await t.test('the collector download lifecycle attaches duplicate origins and completes from the cached verdict without model work', async () => {
        const request = t.mock.method(SafeHttpClient.prototype,'request',async (url: string, options?: HttpRequestOptions) => {
          assert.equal(url,byName.exact!.payload.imageUrl);
          assert.equal(options?.authentication,undefined);
          assert.equal(options?.headers?.cookie,undefined); assert.equal(options?.headers?.authorization,undefined);
          return { access: { status: 'available' as const, message: 'Synthetic HTTP transport fixture', checkedAt: new Date().toISOString() },
            document: { url, requestedUrl: url, contentType: 'image/jpeg', body: images.original!, fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
        });
        try {
          const result = await collectImageJob(byName.exact!) as { status: string; reviewCached: boolean; assetId: string; accepted: boolean };
          assert.equal(result.status,'completed'); assert.equal(result.reviewCached,true);
          assert.equal(result.assetId,original.asset.id); assert.equal(result.accepted,true);
          assert.equal(request.mock.callCount(),1);
          assert.deepEqual(await collectImageJob(byName.exact!),result);
          assert.equal(request.mock.callCount(),1);
          for (const stale of [
            { ...result, model: IMAGE_REVIEW_MODEL, policyVersion: 'image-review-1' },
            { ...result, model: 'previous-image-model', policyVersion: IMAGE_REVIEW_POLICY_VERSION },
          ]) {
            await setJobState(byName.exact!.id,{ status: 'completed',result: stale });
            const refreshed = await runCollectionJob(byName.exact!.id);
            assert.deepEqual(refreshed,result, 'A stale terminal job must reach the current review cache, not return its old policy/model');
          }
          assert.equal(request.mock.callCount(),3);
          await setJobState(byName.exact!.id,{ status: 'cancelled',cancelRequested: true });
          assert.deepEqual(await runCollectionJob(byName.exact!.id),{ cancelled: true });
          assert.deepEqual(await collectImageJob(byName.exact!),{ status: 'cancelled' });
          assert.equal(request.mock.callCount(),3, 'Operator cancellation never reopens collection');
          await setJobState(byName.exact!.id,{ status: 'completed',cancelRequested: false,result });
        } finally { request.mock.restore(); }
      });
      const beautiful = await persist('beautiful');
      const tie = await persist('beautiful-tie');
      await approve(beautiful,'project',95); await approve(tie,'project',95);
      await t.test('only accepted unique metadata is public, descending beauty with stable ties and pagination', async () => {
        const result = await listAcceptedProjectImages(projectId);
        const sortedTies = [beautiful.asset.id,tie.asset.id].sort();
        assert.deepEqual(result.items.map(image => image.id),[...sortedTies,original.asset.id]);
        assert.deepEqual(result.items.map(image => image.beautyScore),[95,95,80]);
        assert.equal(result.total,3);
        assert.ok(result.items.every(image => image.publication === 'metadata_only'));
        assert.ok(result.items.every(image => image.origins.every(origin => origin.sourceUrl?.includes('ref=gallery') && !origin.sourceUrl.includes('signature'))));
        const serialized = JSON.stringify(result);
        for (const forbidden of ['storageKey','fingerprint','image_url','images.example.org','synthetic-contact','synthetic-expiring-signature']) assert.equal(serialized.includes(forbidden),false);
        assert.deepEqual((await listAcceptedProjectImages(projectId,{ page: 1,pageSize: 2 })).items.map(image => image.id),sortedTies);
        assert.deepEqual((await listAcceptedProjectImages(projectId,{ page: 2,pageSize: 2 })).items.map(image => image.id),[original.asset.id]);
      });
      await t.test('a matched public gallery grants only the exact image without opening HTML, with live and per-origin revocation', async () => {
        const { GET } = await import('../../web/app/api/images/[projectId]/[imageId]/route.js');
        const request = new Request(`https://example.test/api/images/${projectId}/${original.asset.id}`);
        const params = { params: Promise.resolve({ projectId, imageId: original.asset.id }) };
        assert.equal((await GET(request,params)).status,404);
        try {
          await mutateState(state => {
            const source = state.sources.find(source => source.id === 'homeportal-detail')!;
            source.config.publicImages = true;
            delete source.config.credentialsEnv;
          },{ scope: { sourceIds: ['homeportal-detail'] } });
          await getPool().query('UPDATE image_origins SET public_display_permitted=true WHERE job_id=$1',[byName.crop!.id]);
          assert.equal((await GET(request,params)).status,404);
          const cropOrigins = await readImageJobOrigins(byName.crop!.id);
          await saveCanonicalImage({ bytes: images.crop!,mediaType: 'image/jpeg',originIds: cropOrigins.map(origin => origin.id),anonymous: true });
          const cropResponse = await GET(request,params);
          assert.equal(cropResponse.status,200);
          const observedBytes = Buffer.from(await cropResponse.arrayBuffer());
          const observedHash = createHash('sha256').update(observedBytes).digest('hex');
          assert.deepEqual(observedBytes,Buffer.from(images.crop!));
          assert.equal(observedHash,createHash('sha256').update(images.crop!).digest('hex'));
          assert.notEqual(observedHash,original.asset.sha256, 'A public crop never returns the private canonical original');
          assert.deepEqual(await storage.get(original.asset.storageKey),images.original!, 'The original private binary remains unchanged');
          await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = false; },{ scope: { sourceIds: ['homeportal-detail'] } });
          assert.equal((await GET(request,params)).status,404);
          await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = true; },{ scope: { sourceIds: ['homeportal-detail'] } });
          assert.equal((await GET(request,params)).status,200);
          await getPool().query('UPDATE image_origins SET public_display_permitted=false WHERE job_id=$1',[byName.crop!.id]);
          assert.equal((await GET(request,params)).status,404, 'Withdrawing the crop cannot fall back to the unlicensed original');
          const publishedCapture = { ...normalized, metadata: { ...normalized.metadata, publicDisplayPermitted: false },
            imageCandidates: normalized.imageCandidates!.filter(candidate => candidate.url === byName.original!.payload.imageUrl) };
          await enqueueImageCandidates({ normalized: publishedCapture, saved });
          const publicJob = (await getPool().query<{ payload: DurableJob }>(
            'SELECT j.payload FROM jobs j JOIN image_origins o ON o.job_id=j.id WHERE o.project_id=$1 AND o.source_version_id=$2 AND o.image_url=$3 AND o.public_display_permitted LIMIT 1',
            [projectId,saved.sourceVersionId,byName.original!.payload.imageUrl])).rows[0]?.payload;
          assert.ok(publicJob, 'The same-day capture must observe the newly enabled public-gallery policy');
          const transport = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => ({
            access: { status: 'available' as const, message: 'Synthetic HTTP transport fixture', checkedAt: new Date().toISOString() },
            document: { url, requestedUrl: url, contentType: 'image/jpeg', body: images.original!, fetchedAt: new Date().toISOString(), status: 200, headers: {} },
          }));
          try { await collectImageJob(publicJob); }
          finally { transport.mock.restore(); }
          const response = await GET(request,params);
          assert.equal(response.status,200);
          assert.equal(response.headers.get('content-type'),original.asset.mediaType);
          assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.from(images.original!));
          const metadata = (await listAcceptedProjectImages(projectId)).items.find(image => image.id === original.asset.id)!;
          assert.equal(metadata.imageUrl,`/api/images/${projectId}/${original.asset.id}`);
          await mutateState(state => { state.regions.find(region => region.id === 'vko')!.publicEnabled = false; },{ scope: { regionIds: ['vko'] } });
          assert.equal((await GET(request,params)).status,404);
          await mutateState(state => { state.regions.find(region => region.id === 'vko')!.publicEnabled = true; state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = false; },{ scope: { regionIds: ['vko'],sourceIds: ['homeportal-detail'] } });
          assert.equal((await GET(request,params)).status,404);
          assert.equal((await listAcceptedProjectImages(projectId)).items.find(image => image.id === original.asset.id)!.imageUrl,null);
          await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = true; },{ scope: { sourceIds: ['homeportal-detail'] } });
          assert.equal((await GET(request,params)).status,200);
          await getPool().query("UPDATE material_links SET confirmed=false WHERE material_id=$1 AND subject_id=$2",[saved.materialId,projectId]);
          assert.equal((await GET(request,params)).status,404);
          await getPool().query("UPDATE material_links SET confirmed=true WHERE material_id=$1 AND subject_id=$2",[saved.materialId,projectId]);
          assert.equal((await GET(request,params)).status,200);
          const publicOrigins = await readImageJobOrigins(publicJob.id);
          await saveCanonicalImage({ bytes: images.original!,mediaType: 'image/jpeg',originIds: publicOrigins.map(origin => origin.id),anonymous: false });
          assert.equal((await GET(request,params)).status,404, 'Authenticated bytes cannot retain a public-original grant');
          await enqueueImageCandidates({ normalized: { ...publishedCapture,imageCandidates: [{ ...publishedCapture.imageCandidates![0]!,
            provenance: { ...publishedCapture.imageCandidates![0]!.provenance,locator: 'gallery:new-locator-without-anonymous-fetch' } }] },saved });
          assert.equal((await GET(request,params)).status,404, 'A new locator cannot reopen cached authenticated bytes');
          await enqueueImageCandidates({ normalized: { ...publishedCapture, metadata: { ...publishedCapture.metadata, publicImagesPermitted: false } }, saved });
          assert.equal((await GET(request,params)).status,404);
        } finally {
          await mutateState(state => {
            state.regions.find(region => region.id === 'vko')!.publicEnabled = true;
            const source = state.sources.find(source => source.id === 'homeportal-detail')!;
            source.config.publicImages = false;
            source.config.credentialsEnv = { bearerToken: 'SAQ_IMAGE_FIXTURE_TOKEN',cookie: 'SAQ_IMAGE_FIXTURE_COOKIE' };
          },{ scope: { regionIds: ['vko'],sourceIds: ['homeportal-detail'] } });
          await getPool().query('UPDATE image_origins SET public_display_permitted=false WHERE asset_id=$1',[original.asset.id]);
        }
      });
      await t.test('disabling the parent region hides image metadata even while the city remains public', async () => {
        const hooks = registerHooks({ resolve(specifier,context,nextResolve) {
          if (specifier === 'server-only') return { url: 'data:text/javascript,export {}',shortCircuit: true };
          return nextResolve(specifier,context);
        } });
        // Run the real server route and database outside Next, isolating only its compile-time server marker.
        const { GET } = await import('../../web/app/api/images/[projectId]/route.js').finally(() => hooks.deregister());
        const request = new Request(`https://example.test/api/images/${projectId}`);
        const params = { params: Promise.resolve({ projectId }) };
        assert.equal((await GET(request,params)).status,200);
        await mutateState(state => { state.regions.find(region => region.id === 'vko')!.publicEnabled = false; },{ scope: { regionIds: ['vko'] } });
        try {
          assert.equal((await getPool().query('SELECT public_enabled FROM regions WHERE id=$1',['oskemen'])).rows[0]!.public_enabled,true);
          assert.equal((await GET(request,params)).status,404);
        } finally {
          await mutateState(state => { state.regions.find(region => region.id === 'vko')!.publicEnabled = true; },{ scope: { regionIds: ['vko'] } });
        }
      });
      await t.test('concurrent transformed insertions coordinate before a second binary is saved', async () => {
        const [left,right] = await Promise.all([persist('race-original'),persist('race-mirror')]);
        assert.equal(left.asset.id,right.asset.id);
        assert.equal(Number(left.duplicate)+Number(right.duplicate),1);
        assert.equal((await getPool().query('SELECT id FROM image_origins WHERE asset_id=$1',[left.asset.id])).rowCount,2);
      });
      await t.test('a claimed image MIME with non-image bytes fails visibly before saving a binary or reviewing', async () => {
        const request = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => ({
          access: { status: 'available' as const,message: 'Synthetic invalid MIME fixture',checkedAt: new Date().toISOString() },
          document: { url,requestedUrl: url,contentType: 'image/jpeg',body: Buffer.from('<html>not an image</html>'),fetchedAt: new Date().toISOString(),status: 200,headers: {} },
        }));
        try {
          await assert.rejects(collectImageJob(byName.failure!),/MIME/);
          const origin = (await getPool().query('SELECT status,asset_id FROM image_origins WHERE job_id=$1',[byName.failure!.id])).rows[0]!;
          assert.equal(origin.status,'failed'); assert.equal(origin.asset_id,null);
          assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[byName.failure!.id])).rows[0]!.status,'failed');
        } finally { request.mock.restore(); }
      });
      await t.test('in-flight claims do not duplicate model work; explicit failures are retryable and never accepted', async () => {
        const failure = await persist('failure');
        const claim = await claimImageReview(projectId,failure.asset.id,failure.origins[0]!.id,fixtureContext);
        assert.equal(claim.status,'claimed');
        if (claim.status !== 'claimed') throw new Error('Expected an initial review claim');
        assert.equal((await claimImageReview(projectId,failure.asset.id,failure.origins[0]!.id,fixtureContext)).status,'busy');
        await failImageReview(projectId,failure.asset.id,claim.token,'Synthetic explicit failure');
        await setImageOriginStatus(byName.failure!.id,'failed','Synthetic explicit failure');
        const retry = await claimImageReview(projectId,failure.asset.id,failure.origins[0]!.id,fixtureContext);
        assert.equal(retry.status,'claimed');
        assert.equal((await listAcceptedProjectImages(projectId)).total,3);
        assert.equal((await getPool().query("SELECT status FROM image_origins WHERE job_id=$1",[byName.failure!.id])).rows[0]!.status,'failed');
      });
      await t.test('an ambiguous source can enqueue only for a real target, while known unrelated material cannot', async () => {
        const ambiguous = { ...normalized, identity: { status: 'ambiguous' as const, subject: null, method: 'programmatic' as const, evidence: [], reasons: ['Recorded uncertain source'] },
          imageCandidates: [candidate('ambiguous')] };
        assert.equal(await enqueueImageCandidates({ normalized: ambiguous,saved: { ...saved,projectId: null } }),0);
        assert.equal(await enqueueImageCandidates({ normalized: ambiguous,saved: { ...saved,projectId: null },target: { projectId: 'not-persisted' } }),0);
        assert.equal(await enqueueImageCandidates({ normalized: { ...ambiguous,identity: { ...ambiguous.identity,status: 'unrelated' } },saved,target: { projectId } }),0);
        assert.equal(await enqueueImageCandidates({ normalized: ambiguous,saved: { ...saved,projectId: null },target: { projectId } }),1);
        const ambiguousOrigin = (await getPool().query("SELECT identity_status,native_project_gallery FROM image_origins WHERE image_url LIKE '%/ambiguous.jpg'")).rows[0]!;
        assert.equal(ambiguousOrigin.identity_status,'ambiguous'); assert.equal(ambiguousOrigin.native_project_gallery,false);
      });
      await t.test('a second project has its own verdict, while the canonical binary stays global', async () => {
        const second = record('image-invariants-second',[candidate('original')]);
        const secondSaved = await ingestSourceRecord({ normalized: second,regionId: 'oskemen' });
        assert.ok(secondSaved.projectId);
        assert.notEqual(secondSaved.projectId,projectId);
        assert.equal(await enqueueImageCandidates({ normalized: second,saved: secondSaved }),1);
        const secondJob = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE subject_id=$1 AND payload->'payload'->>'operation'='image'",[secondSaved.projectId])).rows[0]!.payload;
        const secondOrigins = await readImageJobOrigins(secondJob.id);
        const canonical = await saveCanonicalImage({ bytes: images.original!,mediaType: 'image/jpeg',originIds: secondOrigins.map(origin => origin.id),anonymous: true });
        assert.equal(canonical.asset.id,original.asset.id); assert.equal(canonical.duplicate,true);
        const claim = await claimImageReview(secondSaved.projectId,canonical.asset.id,secondOrigins[0]!.id,fixtureContext);
        assert.equal(claim.status,'claimed');
        if (claim.status !== 'claimed') throw new Error('Expected a project-specific review');
        await completeImageReview(secondSaved.projectId,canonical.asset.id,claim.token,{ ...originalVerdict,verdict: { ...originalVerdict.verdict,relevance: 'unrelated' } });
        assert.equal((await listAcceptedProjectImages(secondSaved.projectId)).total,0);
        assert.equal((await listAcceptedProjectImages(projectId)).total,3);
      });
      await t.test('the same source version and URLs get a fresh durable collection slot on the next day', async () => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.now()+86_400_000 });
        try { assert.equal(await enqueueImageCandidates({ normalized,saved }),names.length); }
        finally { t.mock.timers.reset(); }
      });
      await t.test('new identifying context reopens an uncertain verdict but unchanged context remains cached', async () => {
        const uncertain = await persist('uncertain');
        const changedContext = createHash('sha256').update('new-confirmed-gallery-and-caption').digest('hex');
        const claim = await claimImageReview(projectId,uncertain.asset.id,uncertain.origins[0]!.id,changedContext);
        assert.equal(claim.status,'claimed');
        if(claim.status !== 'claimed')throw new Error('New identifying evidence must reopen the uncertain decision');
        const verified: ImageReviewResult = { ...originalVerdict, verdict: { ...originalVerdict.verdict,relevance: 'project',beautyScore: 81 } };
        await completeImageReview(projectId,uncertain.asset.id,claim.token,verified);
        assert.deepEqual(await claimImageReview(projectId,uncertain.asset.id,uncertain.origins[0]!.id,changedContext),{ status: 'cached',result: verified });
        assert.equal((await listAcceptedProjectImages(projectId)).items.find(image=>image.id===uncertain.asset.id)?.beautyScore,81);
      });
      await t.test('collector combines only permitted origin text, keeps reordered evidence cached and reopens uncertainty for a new caption', async () => {
        const sourceUrl = 'https://homeportal.kz/ru/projects/image-origin-evidence';
        const evidenceCandidate = (locator: string, caption?: string, alt?: string): SourceImageCandidate => ({
          url: candidate('origin-evidence').url, placement: 'unknown', provenance: { sourceUrl,locator },
          ...(caption ? { caption } : {}), ...(alt ? { alt } : {}),
        });
        const evidenceRecord = record('image-origin-evidence',[evidenceCandidate('meta:og:image')]);
        const evidenceSaved = await ingestSourceRecord({ normalized: evidenceRecord,regionId: 'oskemen' });
        assert.ok(evidenceSaved.projectId);
        assert.equal(await enqueueImageCandidates({ normalized: evidenceRecord,saved: evidenceSaved }),1);
        const evidenceJob = (await getPool().query<{ payload: DurableJob }>(
          "SELECT payload FROM jobs WHERE subject_id=$1 AND payload->'payload'->>'operation'='image'",[evidenceSaved.projectId])).rows[0]!.payload;
        const readContextHash = async () => (await getPool().query<{ context_hash: string }>(
          'SELECT context_hash FROM image_reviews WHERE project_id=$1',[evidenceSaved.projectId])).rows[0]!.context_hash;
        const repeatCollection = async () => {
          await setJobState(evidenceJob.id,{ status: 'queued' });
          return collectImageJob(evidenceJob) as Promise<{ assetId: string; reviewCached: boolean; accepted: boolean; duplicate: boolean }>;
        };
        process.env.ANALYSIS_API_KEY = 'synthetic-origin-evidence-key';
        process.env.ANALYSIS_BASE_URL = 'https://model-fixture.example.org/v1';
        process.env.ANALYSIS_MODEL = IMAGE_REVIEW_MODEL;
        const modelOrigins: { caption?: string; alt?: string; sourceUrl: string; placement: string; nativeProjectGallery: boolean }[] = [];
        let relevance: ImageReviewVerdict['relevance'] = 'uncertain';
        let gatewayFailure: 'network' | 'quota' | 401 | 403 | 502 | 503 | 504 | undefined = 'network';
        const request = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => {
          assert.equal(url,evidenceJob.payload.imageUrl);
          return { access: { status: 'available' as const,message: 'Synthetic origin evidence transport',checkedAt: new Date().toISOString() },
            document: { url,requestedUrl: url,contentType: 'image/jpeg',body: images.original!,fetchedAt: new Date().toISOString(),status: 200,headers: {} } };
        });
        // Exercise the real collector/hash/model-request path with a recorded gateway response, not real model evidence.
        const gateway = t.mock.method(globalThis,'fetch',async (input: string | URL | Request, init?: RequestInit) => {
          if (gatewayFailure === 'network') throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
          if (gatewayFailure !== undefined) return new Response(JSON.stringify({ error: { code: gatewayFailure === 'quota' ? 'insufficient_quota' : 'service_unavailable', message: 'Synthetic gateway refusal' } }),
            { status: gatewayFailure === 'quota' ? 503 : gatewayFailure, headers: { 'content-type': 'application/json' } });
          assert.equal(String(input),'https://model-fixture.example.org/v1/chat/completions');
          const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: { type: string; text?: string }[] }[] };
          const text = body.messages.find(message => message.role === 'user')!.content.find(part => part.type === 'text')!.text!;
          assert.equal(text.includes('Forbidden origin'),false);
          const context = JSON.parse(text.slice(text.indexOf('\n')+1,text.lastIndexOf('\n'))) as { origin: typeof modelOrigins[number] };
          modelOrigins.push(context.origin);
          return new Response(JSON.stringify({ id: 'synthetic-origin-review',object: 'chat.completion',created: 0,model: IMAGE_REVIEW_MODEL,
            choices: [{ index: 0,finish_reason: 'stop',message: { role: 'assistant',content: JSON.stringify({
              relevance,category: 'construction',beautyScore: 80,confidence: 0.95,reason: 'Recorded origin-evidence fixture, not a model verdict',
            }) } }],usage: { prompt_tokens: 100,completion_tokens: 50,total_tokens: 150 } }),{ headers: { 'content-type': 'application/json' } });
        });
        try {
          const stopping = new AbortController();
          stopping.abort(new Error('Image worker stopping'));
          await assert.rejects(collectImageJob(evidenceJob,stopping.signal));
          const interrupted = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1',[evidenceJob.id])).rows[0]!.payload;
          assert.equal(interrupted.status,'queued'); assert.equal(interrupted.cancelRequested,false);
          assert.equal(gateway.mock.callCount(),0);
          await assert.rejects(repeatCollection());
          const unavailable = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1',[evidenceJob.id])).rows[0]!.payload;
          assert.equal(unavailable.id,evidenceJob.id);
          assert.equal(unavailable.status,'queued'); assert.equal(unavailable.cancelRequested,false);
          assert.ok(Date.parse(unavailable.nextRunAt)>Date.now());
          assert.equal(gateway.mock.callCount(),1);
          for (const status of [502,503,504] as const) {
            gatewayFailure = status;
            await assert.rejects(repeatCollection());
            const pending = (await getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1',[evidenceJob.id])).rows[0]!.payload;
            assert.equal(pending.status,'queued'); assert.equal(pending.cancelRequested,false);
          }
          for (const refusal of [401,403,'quota'] as const) {
            gatewayFailure = refusal;
            await assert.rejects(repeatCollection());
            assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[evidenceJob.id])).rows[0]!.status,'failed');
          }
          gatewayFailure = undefined;
          gateway.mock.resetCalls();
          const baseline = await repeatCollection();
          assert.equal(baseline.accepted,false); assert.equal(baseline.reviewCached,false);
          assert.equal(baseline.assetId,original.asset.id); assert.equal(baseline.duplicate,true);
          assert.equal(modelOrigins[0]!.caption,undefined);
          const baselineHash = await readContextHash();
          const permitted = [
            evidenceCandidate('figure:zeta','Zeta caption','Zulu alt'),
            evidenceCandidate('figure:alpha','Alpha caption','Alpha alt'),
            evidenceCandidate('figure:duplicate','Alpha caption','Zulu alt'),
          ];
          const forbidden = evidenceCandidate('figure:forbidden','Forbidden origin caption','Forbidden origin alt');
          forbidden.provenance.sourceUrl = 'https://homeportal.kz/Forbidden origin';
          const enriched = { ...evidenceRecord,imageCandidates: [...evidenceRecord.imageCandidates!,...permitted,forbidden] };
          assert.equal(await enqueueImageCandidates({ normalized: enriched,saved: evidenceSaved }),0);
          await getPool().query(
            "UPDATE image_origins SET ai_use_permitted=false,native_project_gallery=true WHERE job_id=$1 AND provenance->>'locator'='figure:forbidden'",[evidenceJob.id]);
          assert.equal((await readImageJobOrigins(evidenceJob.id))[0]!.aiUsePermitted,false);
          const enrichedResult = await repeatCollection();
          assert.equal(enrichedResult.accepted,false); assert.equal(enrichedResult.reviewCached,false);
          assert.equal(enrichedResult.assetId,baseline.assetId);
          assert.equal(modelOrigins[1]!.caption,'Alpha caption\nZeta caption');
          assert.equal(modelOrigins[1]!.alt,'Alpha alt\nZulu alt');
          assert.equal(modelOrigins[1]!.sourceUrl,sourceUrl);
          assert.equal(modelOrigins[1]!.placement,'unknown'); assert.equal(modelOrigins[1]!.nativeProjectGallery,false);
          const enrichedHash = await readContextHash();
          assert.notEqual(enrichedHash,baselineHash);
          assert.equal(await enqueueImageCandidates({ normalized: { ...enriched,imageCandidates: [...enriched.imageCandidates].reverse() },saved: evidenceSaved }),0);
          assert.equal((await repeatCollection()).reviewCached,true);
          assert.equal(await readContextHash(),enrichedHash);
          assert.equal(gateway.mock.callCount(),2);
          const identified = { ...enriched,imageCandidates: [...enriched.imageCandidates,evidenceCandidate('figure:new','New identifying caption')] };
          assert.equal(await enqueueImageCandidates({ normalized: identified,saved: evidenceSaved }),0);
          relevance = 'project';
          const accepted = await repeatCollection();
          assert.equal(accepted.accepted,true); assert.equal(accepted.reviewCached,false);
          assert.equal(accepted.assetId,baseline.assetId); assert.equal(accepted.duplicate,true);
          assert.equal(modelOrigins[2]!.caption,'Alpha caption\nNew identifying caption\nZeta caption');
          assert.notEqual(await readContextHash(),enrichedHash);
          assert.equal(await enqueueImageCandidates({ normalized: {
            ...identified,imageCandidates: [...identified.imageCandidates,evidenceCandidate('figure:accepted-extra','Another caption after acceptance')],
          },saved: evidenceSaved }),0);
          const cached = await repeatCollection();
          assert.equal(cached.accepted,true); assert.equal(cached.reviewCached,true);
          assert.equal(gateway.mock.callCount(),3);
          await getPool().query('UPDATE image_origins SET ai_use_permitted=false WHERE job_id=$1',[evidenceJob.id]);
          await setJobState(evidenceJob.id,{ status: 'queued' });
          assert.equal((await collectImageJob(evidenceJob) as { status: string }).status,'needs_configuration');
          assert.equal(gateway.mock.callCount(),3);
        } finally {
          request.mock.restore(); gateway.mock.restore();
        }
      });
      await t.test('confirmed canonical redirects preserve queued and reviewed photos without letting aliases override a canonical rejection', async () => {
        const middleRecord = record('image-alias-middle',[candidate('original')]);
        const middle = await ingestSourceRecord({ normalized: middleRecord,regionId: 'oskemen' });
        const canonical = await ingestSourceRecord({ normalized: record('image-alias-canonical',[]),regionId: 'oskemen' });
        assert.ok(middle.projectId); assert.ok(canonical.projectId);
        await enqueueImageCandidates({ normalized: middleRecord,saved: middle });
        const middleJob = (await getPool().query<{ id: string }>(
          "SELECT id FROM jobs WHERE subject_id=$1 AND payload->'payload'->>'operation'='image'",[middle.projectId])).rows[0]!;
        const middleOrigins = await readImageJobOrigins(middleJob.id);
        await saveCanonicalImage({ bytes: images.original!,mediaType: 'image/jpeg',originIds: middleOrigins.map(origin => origin.id),anonymous: true });
        const aliasClaim = await claimImageReview(middle.projectId,original.asset.id,middleOrigins[0]!.id,fixtureContext);
        assert.equal(aliasClaim.status,'claimed');
        if (aliasClaim.status !== 'claimed') throw new Error('Expected the pre-merge alias review');
        await completeImageReview(middle.projectId,original.asset.id,aliasClaim.token,{
          ...originalVerdict,verdict: { ...originalVerdict.verdict,relevance: 'unrelated' },
        });
        await mutateState(state => {
          state.projects.find(project => project.id === projectId)!.redirectedTo = middle.projectId;
          state.projects.find(project => project.id === middle.projectId)!.redirectedTo = canonical.projectId;
          state.sources.find(source => source.id === normalized.sourceId)!.config.publicImages = true;
        },{ scope: { projectIds: [projectId,middle.projectId,canonical.projectId],sourceIds: [normalized.sourceId] } });
        assert.equal(await readImageCollectionContext(projectId,normalized.sourceId,saved.sourceVersionId),null);
        assert.equal((await listAcceptedProjectImages(canonical.projectId)).total,0);
        await mutateState(state => {
          for (const material of state.materials.filter(material => [saved.materialId,middle.materialId].includes(material.id))) for (const link of material.links) {
            if (link.subject.type === 'project' && [projectId,middle.projectId].includes(link.subject.id)) link.subject.id = canonical.projectId!;
          }
        },{ scope: { materialIds: [saved.materialId,middle.materialId] } });
        await getPool().query('UPDATE image_origins SET public_display_permitted=true WHERE job_id=$1',[byName.original!.id]);
        assert.equal((await readImageCollectionContext(projectId,normalized.sourceId,saved.sourceVersionId))?.project.id,canonical.projectId);
        const gallery = await listAcceptedProjectImages(canonical.projectId);
        assert.equal(gallery.total,4);
        assert.equal(gallery.items.filter(image => image.id === original.asset.id).length,1);
        assert.equal(gallery.items.find(image => image.id === original.asset.id)?.imageUrl,`/api/images/${canonical.projectId}/${original.asset.id}`);
        assert.deepEqual((await readPublicProjectImage(canonical.projectId,original.asset.id))?.bytes,images.original);
        assert.equal((await listAcceptedProjectImages(projectId)).total,0);
        assert.equal(await readPublicProjectImage(projectId,original.asset.id),null);
        assert.deepEqual((await readImageReferenceAssets(canonical.projectId,'not-an-asset')).map(image => image.id),[beautiful.asset.id,tie.asset.id].sort());
        const transport = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => ({
          access: { status: 'available' as const,message: 'Synthetic redirected-image transport',checkedAt: new Date().toISOString() },
          document: { url,requestedUrl: url,contentType: 'image/jpeg',body: images.original!,fetchedAt: new Date().toISOString(),status: 200,headers: {} },
        }));
        const forbiddenGateway = t.mock.method(globalThis,'fetch',async () => { throw new Error('A confirmed photo must retain its cached verdict'); });
        try {
          await setJobState(byName.original!.id,{ status: 'queued' });
          assert.equal((await collectImageJob(byName.original!) as { accepted: boolean }).accepted,true);
          assert.equal(forbiddenGateway.mock.callCount(),0);
        } finally { transport.mock.restore(); forbiddenGateway.mock.restore(); }
        const canonicalClaim = await claimImageReview(canonical.projectId,original.asset.id,original.origins[0]!.id,fixtureContext);
        assert.equal(canonicalClaim.status,'claimed');
        if (canonicalClaim.status !== 'claimed') throw new Error('Expected a canonical decision');
        await completeImageReview(canonical.projectId,original.asset.id,canonicalClaim.token,{
          ...originalVerdict,verdict: { ...originalVerdict.verdict,relevance: 'unrelated' },
        });
        assert.equal((await listAcceptedProjectImages(canonical.projectId)).items.some(image => image.id === original.asset.id),false);
        assert.equal(await readPublicProjectImage(canonical.projectId,original.asset.id),null);
        await mutateState(state => {
          for (const link of state.materials.find(material => material.id === saved.materialId)!.links) link.confirmed = false;
        },{ scope: { materialIds: [saved.materialId] } });
        assert.equal(await readImageCollectionContext(projectId,normalized.sourceId,saved.sourceVersionId),null);
        assert.equal((await listAcceptedProjectImages(canonical.projectId)).total,0);
        assert.deepEqual(await readImageReferenceAssets(canonical.projectId,'not-an-asset'),[]);
      });
    } finally {
      await closeDatabase?.();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end();
      await rm(directory,{ recursive: true,force: true });
      for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
      Object.assign(process.env,originalEnvironment);
    }
  });
