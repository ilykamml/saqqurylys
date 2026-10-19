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
import type { DocumentExtraction, HttpRequestOptions, NormalizedSourceRecord, SourceImageCandidate } from '../../../packages/connectors/src/types.js';
import { SafeHttpClient } from '../../../packages/connectors/src/http.js';
import { contentHashes } from '../../../packages/connectors/src/hash.js';
import { extractAdvertisementImageCandidates } from '../../../packages/connectors/src/image-candidates.js';
import { advertisementCreativeImageIdentity } from '../../../packages/connectors/src/advertising-image-identity.js';
import { buildMaterialCapture } from '../../../packages/connectors/src/material-capture.js';
import { capturedSubjectReview } from './test-support/material-review.js';
import type { CanonicalImageResult, ImageOrigin } from '../../../packages/db/src/image-repository.js';
import { createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import { createInternalAuthFixture } from '../../../packages/db/src/test-support/internal-auth-fixture.js';
import type { ImageReviewResult, ImageReviewVerdict } from '../../analysis/src/image-review-contracts.js';
import type { OcrEngine } from '../../analysis/src/ocr.js';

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
    elif transform in ('ad-first','ad-second'):
        d = ImageDraw.Draw(im)
        d.rectangle((20,650,600,700),fill=(245,245,245))
        d.text((30,660),'PUBLIC OFFER ALPHA 12 MONTHS' if transform == 'ad-first' else 'PUBLIC OFFER BETA 24 MONTHS',fill=(10,20,30))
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
test('image lifecycle preserves origins, verifies transformations before another binary, caches verdicts and exposes sorted accepted metadata',
  { skip: process.env.SAQ_IMAGES_INTEGRATION !== '1', timeout: 240_000 }, async t => {
    const originalEnvironment = { ...process.env };
    const databaseName = `saq_images_${randomUUID().replaceAll('-','')}`;
    const directory = await mkdtemp(join(tmpdir(),'saq-images-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    let cleanupAccess: (() => void) | undefined;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = databaseUrl.href;
      process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
      assert.equal(new URL(process.env.DATABASE_URL).pathname,`/${databaseName}`);
      process.env.SAQ_IMAGE_FIXTURE_TOKEN = 'synthetic-image-bearer-never-forwarded';
      process.env.SAQ_IMAGE_FIXTURE_COOKIE = 'synthetic-image-cookie-never-forwarded';
      delete process.env.REDIS_URL; // Enqueueing images must not require Redis or await model work.
      const access = createInternalAuthFixture(directory);cleanupAccess = access.cleanup;
      // Module-loading boundary: LocalStorage captures STORAGE_DIR at import, so static imports would touch the caller's storage.
      const { migrate } = await import('../../../packages/db/src/migrate.js');
      const { getPool, closeDatabase: close } = await import('../../../packages/db/src/client.js');
      const { mutateState } = await import('../../../packages/db/src/state.js');
      const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
      const { storage,LocalStorage } = await import('../../../packages/db/src/storage.js');
      assert.ok(storage instanceof LocalStorage);
      assert.equal(storage.root,directory,'Image fixtures must use only disposable storage');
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
      const names = ['original','exact','mirror','crop','colour','beautiful','beautiful-tie','rejected','uncertain','failure','quota','race-original','race-mirror'];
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
        ['quota',113,'original'],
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
        assert.equal((await stat(join(directory,original.asset.storageKey))).mode & 0o777,0o600);
      });
      const fixtureContext = createHash('sha256').update('recorded-invariant-image-context').digest('hex');
      const approve = async (result: PersistedFixtureImage, relevance: ImageReviewVerdict['relevance'], beautyScore: number) => {
        const claim = await claimImageReview(projectId,result.asset.id,result.origins[0]!.id,fixtureContext);
        assert.equal(claim.status,'claimed');
        if (claim.status !== 'claimed') throw new Error('Expected a review claim');
        const review: ImageReviewResult = { model: IMAGE_REVIEW_MODEL, policyVersion: IMAGE_REVIEW_POLICY_VERSION, reviewedAt: new Date().toISOString(),
          verdict: { relevance, category: 'construction', beautyScore, confidence: 0.95, displayQuality: 'usable', reason: 'Recorded invariant-test verdict, not a model invocation' },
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
          await getPool().query("UPDATE jobs SET cancel_requested=true,status='cancelled',payload=jsonb_set(jsonb_set(payload,'{cancelRequested}','true'::jsonb),'{status}','\"cancelled\"'::jsonb) WHERE id=$1",[byName.exact!.id]);
          await setJobState(byName.exact!.id,{ status: 'cancelled' });
          assert.deepEqual(await runCollectionJob(byName.exact!.id),{ cancelled: true });
          assert.deepEqual(await collectImageJob(byName.exact!),{ status: 'cancelled' });
          assert.equal(request.mock.callCount(),3, 'Operator cancellation never reopens collection');
          await getPool().query("UPDATE jobs SET cancel_requested=false,status='completed',payload=jsonb_set(jsonb_set(payload,'{cancelRequested}','false'::jsonb),'{status}','\"completed\"'::jsonb) WHERE id=$1",[byName.exact!.id]);
          await setJobState(byName.exact!.id,{ status: 'completed',result });
        } finally { request.mock.restore(); }
      });
      const beautiful = await persist('beautiful');
      const tie = await persist('beautiful-tie');
      await approve(beautiful,'project',95); await approve(tie,'project',95);
      await t.test('accepted unique metadata is sorted by descending beauty with stable ties and pagination', async () => {
        const result = await listAcceptedProjectImages(projectId);
        const sortedTies = [beautiful.asset.id,tie.asset.id].sort();
        assert.deepEqual(result.items.map(image => image.id),[...sortedTies,original.asset.id]);
        assert.deepEqual(result.items.map(image => image.beautyScore),[95,95,80]);
        assert.equal(result.total,3);
        assert.ok(result.items.every(image => image.origins.every(origin => origin.sourceUrl?.includes('ref=gallery') && !origin.sourceUrl.includes('signature'))));
        const serialized = JSON.stringify(result);
        for (const forbidden of ['storageKey','fingerprint','image_url','images.example.org','synthetic-contact','synthetic-expiring-signature']) assert.equal(serialized.includes(forbidden),false);
        assert.deepEqual((await listAcceptedProjectImages(projectId,{ page: 1,pageSize: 2 })).items.map(image => image.id),sortedTies);
        assert.deepEqual((await listAcceptedProjectImages(projectId,{ page: 2,pageSize: 2 })).items.map(image => image.id),[original.asset.id]);
      });
      await t.test('gallery subjects exclude material illustrations without losing object imagery or retained originals',async () => {
        const parameters = [projectId,beautiful.asset.id,IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION];
        const reviewSql = 'SELECT * FROM image_reviews WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4';
        const retained = (await getPool().query(reviewSql,parameters)).rows[0]!;
        const origins = (await getPool().query('SELECT * FROM image_origins WHERE asset_id=$1 ORDER BY id',[beautiful.asset.id])).rows;
        const allowed: ImageReviewVerdict['category'][] = ['construction','completed','render','floorplan','interior','map'];
        const excluded: ImageReviewVerdict['category'][] = ['person','logo','other'];
        try {
          for (const category of [...allowed,...excluded]) {
            const result = { ...retained.result,verdict: { ...retained.result.verdict,category } };
            await getPool().query('UPDATE image_reviews SET category=$5,result=$6 WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4',
              [...parameters,category,JSON.stringify(result)]);
            const beforeRead = (await getPool().query(reviewSql,parameters)).rows[0];
            const expected = allowed.includes(category);
            for (const publicOnly of [false,true]) {
              const gallery = await listAcceptedProjectImages(projectId,{ publicOnly });
              assert.equal(gallery.items.some(image => image.id === beautiful.asset.id),expected,category);
              assert.equal(gallery.total,expected ? 3 : 2,category);
              const cover = await listAcceptedProjectImages(projectId,{ publicOnly,pageSize: 1 });
              assert.equal(cover.total,gallery.total);
              assert.equal(cover.items.some(image => image.id === beautiful.asset.id),expected && beautiful.asset.id < tie.asset.id);
            }
            const references = await readImageReferenceAssets(projectId,'not-an-asset');
            assert.equal(references.some(image => image.id === beautiful.asset.id),expected,category);
            const publicImage = await readPublicProjectImage(projectId,beautiful.asset.id);
            if (expected) assert.deepEqual(publicImage?.bytes,images.beautiful);
            else assert.equal(publicImage,null,category);
            assert.deepEqual((await readPublicProjectImage(projectId,beautiful.asset.id,{ id: 'image-category-reader',role: 'analyst' }))?.bytes,images.beautiful);
            assert.deepEqual((await getPool().query(reviewSql,parameters)).rows[0],beforeRead,'Read projections must not rewrite the verdict');
            assert.deepEqual((await getPool().query('SELECT * FROM image_origins WHERE asset_id=$1 ORDER BY id',[beautiful.asset.id])).rows,origins);
          }
        } finally {
          await getPool().query('UPDATE image_reviews SET category=$5,result=$6 WHERE project_id=$1 AND asset_id=$2 AND model=$3 AND policy_version=$4',
            [...parameters,retained.category,JSON.stringify(retained.result)]);
        }
        assert.deepEqual((await getPool().query(reviewSql,parameters)).rows[0],retained);
      });
      await t.test('authenticated image reads preserve retained bytes regardless source and origin publication flags', async () => {
        const hooks = registerHooks({ resolve(specifier,context,nextResolve) {
          return specifier === 'server-only' ? { url: 'data:text/javascript,export {}',shortCircuit: true } : nextResolve(specifier,context);
        } });
        // Load after the server-only marker hook; static imports cannot run this route outside Next.
        const { GET } = await import('../../web/app/api/images/[projectId]/[imageId]/route.js').finally(() => hooks.deregister());
        const request = new Request(`${access.origin}/api/images/${projectId}/${original.asset.id}`,{ headers: access.headers });
        const params = { params: Promise.resolve({ projectId, imageId: original.asset.id }) };
        assert.equal((await GET(new Request(`${access.origin}/api/images/${projectId}/${original.asset.id}`,{ headers: { host: access.host } }),params)).status,401);
        const assertRetainedImage = async () => {
          const response = await GET(request,params);
          assert.equal(response.status,200);
          assert.equal(response.headers.get('content-type'),original.asset.mediaType);
          const bytes = Buffer.from(await response.arrayBuffer());
          assert.deepEqual(bytes,images.original!);
          assert.equal(createHash('sha256').update(bytes).digest('hex'),original.asset.sha256);
        };
        await assertRetainedImage();
        assert.equal((await GET(request,{ params: Promise.resolve({ projectId,imageId: 'image-unrelated-retained-asset' }) })).status,404);
        try {
          await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = true; },{ scope: { sourceIds: ['homeportal-detail'] } });
          await assertRetainedImage();
          await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = false; },{ scope: { sourceIds: ['homeportal-detail'] } });
          await getPool().query('UPDATE image_origins SET public_display_permitted=false WHERE asset_id=$1',[original.asset.id]);
          await assertRetainedImage();
          assert.deepEqual(await storage.get(original.asset.storageKey),images.original!,'Reading never changes the retained canonical binary');
          await getPool().query("UPDATE material_links SET confirmed=false WHERE material_id=$1 AND subject_type='project' AND subject_id=$2",[saved.materialId,projectId]);
          await assertRetainedImage();
          assert.ok((await listAcceptedProjectImages(projectId)).items.find(image => image.id === original.asset.id)?.imageUrl,
            'An independently accepted photograph remains readable while the containing page association is unresolved');
        } finally {
          await getPool().query("UPDATE material_links SET confirmed=true WHERE material_id=$1 AND subject_type='project' AND subject_id=$2",[saved.materialId,projectId]);
          await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = false; },{ scope: { sourceIds: ['homeportal-detail'] } });
        }
      });
      await t.test('disabling the parent region hides image metadata even while the city remains public', async () => {
        const hooks = registerHooks({ resolve(specifier,context,nextResolve) {
          if (specifier === 'server-only') return { url: 'data:text/javascript,export {}',shortCircuit: true };
          return nextResolve(specifier,context);
        } });
        // Run the real server route and database outside Next, isolating only its compile-time server marker.
        const { GET } = await import('../../web/app/api/images/[projectId]/route.js').finally(() => hooks.deregister());
        const request = new Request(`${access.origin}/api/images/${projectId}`,{ headers: access.headers });
        const params = { params: Promise.resolve({ projectId }) };
        assert.equal((await GET(new Request(`${access.origin}/api/images/${projectId}`,{ headers: { host: access.host } }),params)).status,401);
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
      await t.test('provider quota blocks publication without losing bytes and permits only an operator retry', async () => {
        const environment = { key: process.env.ANALYSIS_API_KEY,model: process.env.ANALYSIS_MODEL };
        process.env.ANALYSIS_API_KEY = 'synthetic-offline-quota-key';
        process.env.ANALYSIS_MODEL = IMAGE_REVIEW_MODEL;
        const request = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => ({
          access: { status: 'available' as const,message: 'Recorded synthetic image',checkedAt: new Date().toISOString() },
          document: { url,requestedUrl: url,contentType: 'image/jpeg',body: images.quota!,fetchedAt: new Date().toISOString(),status: 200,headers: {} },
        }));
        const provider = t.mock.method(globalThis,'fetch',async () => new Response(JSON.stringify({
          error: { type: 'usage_limit_reached',message: 'Recorded provider quota refusal' },
        }),{ status: 429,headers: { 'content-type': 'application/json' } }));
        try {
          const result = await collectImageJob(byName.quota!) as { status: string;code: string;retryable: boolean };
          assert.deepEqual(result,{ status: 'needs_configuration',code: 'model_provider_quota_exhausted',retryable: true });
          const job = (await getPool().query('SELECT status,stage,error FROM jobs WHERE id=$1',[byName.quota!.id])).rows[0]!;
          assert.equal(job.status,'needs_configuration'); assert.equal(job.stage,'image_provider_quota');
          assert.match(job.error,/квота.*исчерпана/);
          const origin = (await getPool().query('SELECT status,asset_id FROM image_origins WHERE job_id=$1',[byName.quota!.id])).rows[0]!;
          assert.equal(origin.status,'blocked'); assert.ok(origin.asset_id);
          const asset = (await getPool().query('SELECT storage_key FROM image_assets WHERE id=$1',[origin.asset_id])).rows[0]!;
          assert.deepEqual(await storage.get(asset.storage_key),images.quota!,'The acquired original survives provider refusal');
          assert.equal((await listAcceptedProjectImages(projectId)).total,3,'An unreviewed image never replaces the cover');
          assert.equal(provider.mock.callCount(),1,'Quota refusal is not automatically retried');
          const { retryJob } = await import('../../../packages/db/src/service.js');
          await retryJob({ id: 'image-quota-test-operator',role: 'admin' },byName.quota!.id,'Provider access restored; operator retry');
          assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[byName.quota!.id])).rows[0]!.status,'queued');
          assert.equal(provider.mock.callCount(),1,'Requesting an operator retry does not itself call the model');
        } finally {
          request.mock.restore(); provider.mock.restore();
          if (environment.key === undefined) delete process.env.ANALYSIS_API_KEY; else process.env.ANALYSIS_API_KEY = environment.key;
          if (environment.model === undefined) delete process.env.ANALYSIS_MODEL; else process.env.ANALYSIS_MODEL = environment.model;
        }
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
              relevance,category: 'construction',beautyScore: 80,confidence: 0.95,displayQuality: 'usable',reason: 'Recorded origin-evidence fixture, not a model verdict',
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
          for (const refusal of [401,403] as const) {
            gatewayFailure = refusal;
            await assert.rejects(repeatCollection());
            assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[evidenceJob.id])).rows[0]!.status,'failed');
          }
          gatewayFailure = 'quota';
          assert.deepEqual(await repeatCollection(),{ status: 'needs_configuration',code: 'model_provider_quota_exhausted',retryable: true });
          assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[evidenceJob.id])).rows[0]!.status,'needs_configuration');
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
      await t.test('authenticated native ad reads bind exact retained capture and version without granting public HTML or gallery access',async t => {
        const { AD_PREVIEW_POLICY_VERSION } = await import('../../analysis/src/ad-preview-contracts.js');
        const { claimNativeAdPreviewReview,completeNativeAdPreviewReview,listMaterialAdvertisementImages,readNativeAdPreviewJobContext } = await import('../../../packages/db/src/image-repository.js');
        const { getPublicMaterialFile } = await import('../../../packages/db/src/service.js');
        const nativeProject = record('native-ad-preview-project',[]);
        const project = await ingestSourceRecord({ normalized: nativeProject,regionId: 'oskemen' });
        assert.ok(project.projectId);
        const adProjectId = project.projectId;
        await mutateState(state => {
          const source = createSources().find(source => source.id === 'meta-ads')!;
          source.enabled = true; source.coverage = [];
          source.config = { ...source.config,aiUse: true,publicDisplay: false };
          delete source.config.credentialsEnv; delete source.config.publicImages;
          state.sources.push(source);
          for (const region of state.regions) if (region.id === 'oskemen' || region.id === 'east-kazakhstan') region.publicEnabled = true;
        },{ forceDatabase: true });
        const imageUrl = (id: string,signature = 'synthetic') => `https://scontent.example.fbcdn.net/v/t39.35426-6/${id}_456_789_n.jpg?oh=${signature}`;
        const capture = async (id: string,nonce: string,legacy = false,textSuffix = '',signature = 'synthetic') => {
          const url = `https://www.facebook.com/ads/library/?id=${id}&country=KZ`;
          const text = `${nativeProject.project!.name}, Оскемен. Synthetic public advertisement.${textSuffix}`;
          const html = `<html><body><div data-saq-advertisement-id="${id}" data-capture="${nonce}">Library ID: ${id}<div data-testid="ad-library-dynamic-content-container"><p>${text}</p><img src="${imageUrl(id,signature)}"></div></div></body></html>`;
          const ad = { id,url,text,creativeText: text,advertiserId: 'synthetic-advertiser',destinationUrls: [],provenance: { sourceUrl: url,locator: `html:library-id:${id}`,quote: text } };
          const candidates = extractAdvertisementImageCandidates(html,url,ad).map(candidate => legacy
            ? { ...candidate,provenance: { ...candidate.provenance,locator: candidate.provenance.locator.replace(/:native-creative:capture-sha256:[a-f0-9]{64}/u,'') } }
            : candidate);
          assert.equal(candidates.length,1);
          const identities = [advertisementCreativeImageIdentity('meta-ads',imageUrl(id,signature))];
          const normalized: NormalizedSourceRecord = { sourceId: 'meta-ads',externalId: id,url,title: 'Synthetic native creative',kind: 'advertisement',
            fetchedAt: new Date().toISOString(),...contentHashes(Buffer.from(html),legacy ? { id,text } : { id,text,creativeImageIdentities: identities }),parserVersion: legacy ? 'advertising-6' : 'advertising-7',
            text,pages: [{ number: 1,text,fragments: [{ text,start: 0,end: text.length,locator: ad.provenance.locator }] }],
            extractionStatus: 'ready',dates: [],participants: [],geometries: [],provenance: [ad.provenance],warnings: [],imageCandidates: candidates,
            identity: { status: 'matched',subject: { type: 'project',id: adProjectId },method: 'programmatic',evidence: [ad.provenance],reasons: [] },
            metadata: { id,...(legacy ? {} : { creativeImageIdentities: identities }),creativeImageStatus: 'source_candidates',transport: 'browser',verifiedFilters: { country: 'KZ' },
              target: {projectId:adProjectId,projectName:nativeProject.project!.name,city:'Оскемен'},
              aiUsePermitted: true,publicDisplayPermitted: false } };
          const saved = await ingestSourceRecord({ normalized,regionId: 'oskemen',
            target: { projectId: adProjectId,projectName: nativeProject.project!.name,city: 'Оскемен' },
            document: { requestedUrl: url,url,status: 200,headers: {},contentType: 'text/html',body: Buffer.from(html),fetchedAt: normalized.fetchedAt } });
          await enqueueImageCandidates({ normalized,saved,target: { projectId: adProjectId } });
          const job = (await getPool().query<{ payload: DurableJob }>(`SELECT j.payload FROM jobs j JOIN image_origins o ON o.job_id=j.id
            WHERE o.source_id='meta-ads' AND o.provenance->>'locator'=$1 LIMIT 1`,[candidates[0]!.provenance.locator])).rows[0]!.payload;
          const versionId = (await getPool().query('SELECT current_version_id FROM materials WHERE id=$1',[saved.materialId])).rows[0]!.current_version_id as string;
          return { normalized,saved,job,versionId,origins: await readImageJobOrigins(job.id) };
        };
        await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.publicImages = false; },{ scope: { sourceIds: ['meta-ads'] } });
        const legacy = await capture('123456','legacy-without-native-proof',true);
        const privateCapture = await capture('123456','first-private-capture');
        await mutateState(state => { delete state.sources.find(source => source.id === 'meta-ads')!.config.publicImages; },{ scope: { sourceIds: ['meta-ads'] } });
        const current = await capture('123456','current-public-capture');
        assert.equal(current.saved.sourceVersionId,privateCapture.saved.sourceVersionId);
        assert.notEqual(current.normalized.rawHash,privateCapture.normalized.rawHash);
        assert.equal((await getPool().query("SELECT payload->>'rawHash' AS raw_hash FROM source_versions WHERE id=$1",[current.saved.sourceVersionId])).rows[0]!.raw_hash,privateCapture.normalized.rawHash);
        assert.ok(await readNativeAdPreviewJobContext(current.job.id,current.origins.map(origin => origin.id)));
        const creative = await saveCanonicalImage({ bytes: images.crop!,mediaType: 'image/jpeg',originIds: current.origins.map(origin => origin.id),anonymous: true });
        assert.equal(creative.asset.id,original.asset.id);
        const observedSha256 = createHash('sha256').update(images.crop!).digest('hex');
        const finish = async (fixture: typeof current,assetId: string,sha: string,safe: boolean,confidence = 0.95) => {
          const claim = await claimNativeAdPreviewReview(adProjectId,assetId,fixture.origins[0]!.id,sha);
          assert.equal(claim.status,'claimed');
          if (claim.status !== 'claimed') throw new Error('Expected the independent ad privacy review claim');
          await completeNativeAdPreviewReview(adProjectId,assetId,claim.token,{ model: IMAGE_REVIEW_MODEL,policyVersion: AD_PREVIEW_POLICY_VERSION,
            observedSha256: sha,reviewedAt: new Date().toISOString(),verdict: { safeForPublicAdPreview: safe,confidence,reason: 'Recorded privacy fixture, not a model invocation' },
            usage: { inputTokens: null,outputTokens: null,costUsd: null } });
        };
        await finish(current,creative.asset.id,observedSha256,true);
        const transport = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => ({
          access: { status: 'available' as const,message: 'Synthetic anonymous image transport',checkedAt: new Date().toISOString() },
          document: { requestedUrl: url,url,status: 200,headers: {},contentType: 'image/jpeg',body: images.crop!,fetchedAt: new Date().toISOString() },
        }));
        const noRemote = t.mock.method(globalThis,'fetch',async () => { throw new Error('Public reads and cached privacy reviews must never invoke a remote model or fetch'); });
        try {
          const completed = await collectImageJob(current.job);
          assert.equal((completed as { policyVersion: string }).policyVersion,AD_PREVIEW_POLICY_VERSION);
          assert.deepEqual(await collectImageJob(current.job),completed);
          assert.equal(transport.mock.callCount(),1);
          assert.equal(noRemote.mock.callCount(),0);
          const hooks = registerHooks({ resolve(specifier,context,nextResolve) {
            return specifier === 'server-only' ? { url: 'data:text/javascript,export {}',shortCircuit: true } : nextResolve(specifier,context);
          } });
          let GET: typeof import('../../web/app/api/materials/[id]/advertisement-images/[versionId]/[imageId]/route.js').GET;
          try { ({ GET } = await import('../../web/app/api/materials/[id]/advertisement-images/[versionId]/[imageId]/route.js')); }
          finally { hooks.deregister(); }
          const api = (materialId = current.saved.materialId,versionId = current.versionId,imageId = creative.asset.id) =>
            GET(new Request(`${access.origin}/api/materials/${materialId}/advertisement-images/${versionId}/${imageId}?url=${encodeURIComponent(imageUrl('123456'))}&purpose=project_gallery`,{ headers: access.headers }),
              { params: Promise.resolve({ id: materialId,versionId,imageId }) });
          const anonymous = await GET(new Request(`${access.origin}/api/materials/${current.saved.materialId}/advertisement-images/${current.versionId}/${creative.asset.id}`,{ headers: { host: access.host } }),
            { params: Promise.resolve({ id: current.saved.materialId,versionId: current.versionId,imageId: creative.asset.id }) });
          assert.equal(anonymous.status,401);
          const response = await api();
          assert.equal(response.status,200);
          const bytes = Buffer.from(await response.arrayBuffer());
          assert.equal(bytes.byteLength,images.crop!.byteLength);
          assert.equal(Number(response.headers.get('content-length')),images.crop!.byteLength);
          assert.equal(response.headers.get('content-type'),'image/jpeg');
          assert.deepEqual(bytes,images.crop!);
          assert.equal(createHash('sha256').update(bytes).digest('hex'),observedSha256);
          assert.notEqual(observedSha256,original.asset.sha256);
          assert.deepEqual(await storage.get(original.asset.storageKey),images.original!);
          assert.equal((await listMaterialAdvertisementImages(current.saved.materialId,current.versionId)).length,1);
          assert.equal(await getPublicMaterialFile(current.saved.materialId,current.versionId),null);
          assert.equal((await listAcceptedProjectImages(adProjectId)).total,0);
          assert.equal(await readPublicProjectImage(adProjectId,creative.asset.id),null);
          const otherPrivate = await persist('rejected');
          assert.equal((await api(current.saved.materialId,current.versionId,otherPrivate.asset.id)).status,404);
          assert.equal((await api(project.materialId,current.versionId)).status,404);
          assert.equal((await api(current.saved.materialId,legacy.versionId)).status,404);
          assert.equal((await api(current.saved.materialId,`${current.versionId}-different`)).status,404);
          await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.publicImages = false; },{ scope: { sourceIds: ['meta-ads'] } });
          const sourceRestricted = await api();assert.equal(sourceRestricted.status,200);
          assert.deepEqual(Buffer.from(await sourceRestricted.arrayBuffer()),images.crop!,'Source publication flags do not revoke the retained exact variant');
          await mutateState(state => { delete state.sources.find(source => source.id === 'meta-ads')!.config.publicImages; },{ scope: { sourceIds: ['meta-ads'] } });
          assert.equal((await api()).status,200);
          await mutateState(state => { state.regions.find(region => region.id === 'oskemen')!.publicEnabled = false; },{ forceDatabase: true });
          assert.equal((await api()).status,200,'A historical region publication flag does not revoke authenticated retained content');
          await mutateState(state => { state.regions.find(region => region.id === 'oskemen')!.publicEnabled = true; },{ forceDatabase: true });
          await getPool().query('UPDATE fetch_observations SET raw_hash=$2 WHERE source_version_id=$1 AND raw_hash=$3',[current.saved.sourceVersionId,'0'.repeat(64),current.normalized.rawHash]);
          assert.equal((await api()).status,404,'A canonical source hash cannot substitute for the actual observed capture');
          await getPool().query('UPDATE fetch_observations SET raw_hash=$2 WHERE source_version_id=$1 AND raw_hash=$3',[current.saved.sourceVersionId,current.normalized.rawHash,'0'.repeat(64)]);
          await getPool().query('UPDATE image_origins SET public_display_permitted=false WHERE job_id=$1',[current.job.id]);
          assert.equal((await api()).status,200,'Origin publication flags do not revoke retained material-owned images');
          await getPool().query('UPDATE image_origins SET public_display_permitted=true WHERE job_id=$1',[current.job.id]);
          await mutateState(state => { for (const link of state.materials.find(material => material.id === current.saved.materialId)!.links) link.confirmed = false; },{ scope: { materialIds: [current.saved.materialId] } });
          const unconfirmed = await api();assert.equal(unconfirmed.status,200);
          assert.deepEqual(Buffer.from(await unconfirmed.arrayBuffer()),images.crop!,'Unconfirming the project link does not change material-owned bytes');
          const unsafe = await capture('123457','private-document-fixture');
          const unsafeImage = await saveCanonicalImage({ bytes: images.rejected!,mediaType: 'image/jpeg',originIds: unsafe.origins.map(origin => origin.id),anonymous: true });
          await finish(unsafe,unsafeImage.asset.id,createHash('sha256').update(images.rejected!).digest('hex'),false);
          const unsafeResponse = await api(unsafe.saved.materialId,unsafe.versionId,unsafeImage.asset.id);
          assert.equal(unsafeResponse.status,200);
          assert.deepEqual(Buffer.from(await unsafeResponse.arrayBuffer()),images.rejected!,'A public-preview verdict does not restrict authenticated retained content');
          const row = (await getPool().query("SELECT relevance,category,beauty_score,confidence FROM image_reviews WHERE project_id=$1 AND asset_id=$2 AND policy_version=$3",
            [adProjectId,unsafeImage.asset.id,AD_PREVIEW_POLICY_VERSION])).rows[0]!;
          assert.deepEqual(row,{ relevance: null,category: null,beauty_score: null,confidence: null });
          const uncertain = await capture('123458','uncertain-privacy-fixture');
          const uncertainImage = await saveCanonicalImage({ bytes: images.uncertain!,mediaType: 'image/jpeg',originIds: uncertain.origins.map(origin => origin.id),anonymous: true });
          await finish(uncertain,uncertainImage.asset.id,createHash('sha256').update(images.uncertain!).digest('hex'),true,0.4);
          const uncertainResponse = await api(uncertain.saved.materialId,uncertain.versionId,uncertainImage.asset.id);
          assert.equal(uncertainResponse.status,200);
          assert.deepEqual(Buffer.from(await uncertainResponse.arrayBuffer()),images.uncertain!);
          assert.equal(noRemote.mock.callCount(),0);
          await t.test('similar native ad JPEGs with different offer text preserve their own bytes, privacy decisions and exact repeat cache',async () => {
            const { computeImageFingerprint,findVisualMatches,verifyVisualDuplicate } = await import('../../../packages/images/src/index.js');
            const { retryJob } = await import('../../../packages/db/src/service.js');
            const first = await capture('123459','distinct-first-offer');
            const second = await capture('123460','distinct-second-offer');
            const frames = await Promise.all(['ad-first','ad-second'].map(async transform =>
              (await execute('python3',['-c',fixtureImage,'313',transform],{ encoding: 'buffer',maxBuffer: 20*1024*1024 })).stdout));
            const hashes = frames.map(frame => createHash('sha256').update(frame).digest('hex'));
            assert.notEqual(hashes[0],hashes[1]);
            const fingerprints = await Promise.all(frames.map(frame => computeImageFingerprint(frame)));
            const hypotheses = await findVisualMatches(fingerprints[1]!,[{ id: 'same-underlying-photo',fingerprint: fingerprints[0]! }]);
            assert.ok(hypotheses.length);
            assert.equal((await verifyVisualDuplicate(frames[1]!,frames[0]!,hypotheses[0]!)).duplicate,true,
              'Photo deduplication would combine these frames, but their independent native advertising text must survive');
            const fixtures = [first,second];
            const bodies = new Map(fixtures.map((fixture,index) => [fixture.origins[0]!.imageUrl,frames[index]!]));
            const acquire = t.mock.method(SafeHttpClient.prototype,'request',async (url: string,options?: HttpRequestOptions) => {
              assert.equal(options?.authentication,undefined);
              const body = bodies.get(url);assert.ok(body);
              return { access: { status: 'available' as const,message: 'Recorded anonymous native JPEG transport',checkedAt: new Date().toISOString() },
                document: { requestedUrl: url,url,status: 200,headers: {},contentType: 'image/jpeg',body,fetchedAt: new Date().toISOString() } };
            });
            try {
              // A real current AI revocation stops before model invocation, but must not collapse already downloaded distinct creative bytes.
              await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.aiUse = false; },{ scope: { sourceIds: ['meta-ads'] } });
              for (const fixture of fixtures) assert.equal((await collectImageJob(fixture.job) as { status: string }).status,'needs_configuration');
              const assets = (await getPool().query<{ id: string;sha256: string;storage_key: string }>(
                'SELECT id,sha256,storage_key FROM image_assets WHERE sha256=ANY($1::text[]) ORDER BY sha256',[hashes])).rows;
              assert.equal(assets.length,2);
              for (const [index,fixture] of fixtures.entries()) {
                const id = `image-${hashes[index]}`;
                const stored = assets.find(asset => asset.id===id);assert.ok(stored);
                assert.deepEqual(await storage.get(stored.storage_key),frames[index]);
                const retained = await api(fixture.saved.materialId,fixture.versionId,id);
                assert.equal(retained.status,200,'Downloaded retained bytes remain readable before public-preview review');
                assert.deepEqual(Buffer.from(await retained.arrayBuffer()),frames[index]);
              }
              await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.aiUse = true; },{ scope: { sourceIds: ['meta-ads'] } });
              for (const [index,fixture] of fixtures.entries()) {
                const id = `image-${hashes[index]}`;
                await finish(fixture,id,hashes[index]!,true);
                await retryJob({ id: 'native-ad-test-operator',role: 'admin' },fixture.job.id,'Recorded restored AI permission');
                const completed = await collectImageJob(fixture.job) as { status: string;assetId: string;reviewCached: boolean };
                assert.equal(completed.status,'completed');assert.equal(completed.assetId,id);assert.equal(completed.reviewCached,true);
                const beforeRepeat = (await getPool().query('SELECT attempts,finished_at FROM jobs WHERE id=$1',[fixture.job.id])).rows[0];
                assert.deepEqual(await collectImageJob(fixture.job),completed);
                assert.deepEqual((await getPool().query('SELECT attempts,finished_at FROM jobs WHERE id=$1',[fixture.job.id])).rows[0],beforeRepeat);
                const response = await api(fixture.saved.materialId,fixture.versionId,id);
                assert.equal(response.status,200);
                const actual = Buffer.from(await response.arrayBuffer());
                assert.deepEqual(actual,frames[index]);
                assert.equal(actual.byteLength,frames[index]!.byteLength);
                assert.equal(createHash('sha256').update(actual).digest('hex'),hashes[index]);
                assert.equal((await api(fixture.saved.materialId,fixture.versionId,`image-${hashes[1-index]}`)).status,404);
                assert.equal(await readPublicProjectImage(adProjectId,id),null);
              }
              assert.equal(acquire.mock.callCount(),4);
              const unauthorized = await GET(new Request(`${access.origin}/api/materials/${first.saved.materialId}/advertisement-images/${first.versionId}/image-${hashes[0]}`,{ headers: { host: access.host } }),
                { params: Promise.resolve({ id: first.saved.materialId,versionId: first.versionId,imageId: `image-${hashes[0]}` }) });
              assert.equal(unauthorized.status,401);
              assert.equal((await listAcceptedProjectImages(adProjectId)).total,0);
              await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.publicImages = false; },{ scope: { sourceIds: ['meta-ads'] } });
              for (const [index,fixture] of fixtures.entries()) {
                const retained = await api(fixture.saved.materialId,fixture.versionId,`image-${hashes[index]}`);
                assert.equal(retained.status,200);
                assert.deepEqual(Buffer.from(await retained.arrayBuffer()),frames[index]);
              }
              assert.equal(noRemote.mock.callCount(),0);
            } finally {
              acquire.mock.restore();
              await mutateState(state => {
                const source = state.sources.find(source => source.id === 'meta-ads')!;source.config.aiUse = true;delete source.config.publicImages;
              },{ scope: { sourceIds: ['meta-ads'] } });
            }
          });
          await t.test('ordinary cached native images ingest the recorded actual OCR as a private reading and an exact bounded R2 report, with live revocation and historical allowances',async () => {
            // Dynamic imports preserve this test's isolated DB/storage module-loading boundary.
            const { NativeAdImageOcrEngine } = await import('../../analysis/src/ocr.js');
            const { getAdapter } = await import('../../../packages/connectors/src/index.js');
            const { collectOnce } = await import('./worker.js');
            const { saveMaterialExtraction } = await import('../../../packages/db/src/ingest.js');
            const { analysisRepository } = await import('../../../packages/db/src/analysis-repository.js');
            const { getMaterial,getReport } = await import('../../../packages/db/src/service.js');
            const { readJob,readMaterial } = await import('../../../packages/db/src/reads.js');
            const { processAnalysisJob } = await import('../../analysis/src/pipeline.js');
            const { recordedResult,recoveryLimits } = await import('../../../packages/db/src/test-support/recovery-fixture.js');
            const { RULES_VERSION,ANALYSIS_VERSION } = await import('../../../packages/analysis-contracts/src/types.js');
            const { readNativeAdImageOcrContexts,nativeAdImageOcrReadings } = await import('../../../packages/db/src/image-repository.js');
            const { enqueueNativeAdImageOcr } = await import('./images.js');
            const sourceBefore=(await getPool().query("SELECT payload FROM sources WHERE id='meta-ads'")).rows[0]!.payload;
            await mutateState(state=>{
              const source=state.sources.find(source=>source.id==='meta-ads')!;
              source.config.publicQuotations=true;source.config.aiUse=true;delete source.config.publicImages;
            },{scope:{sourceIds:['meta-ads']}});
            // Exact unmodified 84-character transcription from the blind 2026-10-17 receipt.
            // Transport uses a generated JPEG; this is a regression fixture, not live-image/model acceptance.
            const text='TŪMAR\ngroup\nКВАРТИРА\nС ВИДОМ ★ БИЗНЕС\nКЛАСС\nНА ГОРОД\nс первоначальным\nвзносом от 30%';
            assert.equal(text.length,84);
            assert.equal(createHash('sha256').update(text).digest('hex'),'2e43b162bc4823b26668f20fc7302c1eef53e864b4955c3ab1f3ca6bba9e38ec');
            const quote=text.slice(53,84);
            const bounds:[number,number,number,number][]=[
              [37,51,99,66],[81,65,101,71],[38,133,208,160],[38,163,281,190],
              [225,178,278,193],[38,192,198,220],[38,233,170,246],[38,250,152,263],
            ];
            let offset=0;
            const fragments=text.split('\n').map((line,index)=>{
              const start=offset;offset+=line.length+1;
              return {text:line,start,end:start+line.length,bounds:bounds[index]!};
            });
            const fixture=await capture('123466','cached-before-image-ocr');
            const binary=images.beautiful!;
            const sha=createHash('sha256').update(binary).digest('hex');
            const image=await saveCanonicalImage({bytes:binary,mediaType:'image/jpeg',originIds:fixture.origins.map(origin=>origin.id),anonymous:true,deduplication:'exact-sha256'});
            await finish(fixture,image.asset.id,sha,true);
            await setImageOriginStatus(fixture.job.id,'reviewed');
            const cachedImageResult={status:'completed',purpose:'advertisement_preview',assetId:image.asset.id,observedSha256:sha,
              accepted:true,model:IMAGE_REVIEW_MODEL,policyVersion:AD_PREVIEW_POLICY_VERSION};
            await setJobState(fixture.job.id,{status:'completed',result:cachedImageResult});
            const original=(await readMaterial(fixture.saved.materialId))!;
            const historical=structuredClone(original.versions);
            const extraction:DocumentExtraction={status:'ready',text,pages:[{number:1,width:image.asset.width,height:image.asset.height,text,fragments}],
              needsOcrPages:[],language:'unknown',parserVersion:'native-ad-image-ocr-1',warnings:[]};
            let revokeDuringOcr=false;
            const extract:OcrEngine['extract']=async input=>{
              assert.equal(createHash('sha256').update(input.bytes).digest('hex'),sha);
              if(revokeDuringOcr)await mutateState(state=>{state.sources.find(source=>source.id==='google-ads')!.config.publicImages=false;},
                {scope:{sourceIds:['google-ads']}});
              return {status:'ready' as const,parserVersion:'native-ad-image-ocr-1',warnings:[],pages:extraction.pages};
            };
            const engine=t.mock.method(NativeAdImageOcrEngine.prototype,'extract',extract);
            const adapter=getAdapter('meta-ads')!;
            const sourceDocument={url:fixture.normalized.url,requestedUrl:fixture.normalized.url,status:200,headers:{},contentType:'text/html',
              body:await storage.get(`private/${fixture.normalized.rawHash.slice(0,2)}/${fixture.normalized.rawHash}`),fetchedAt:fixture.normalized.fetchedAt};
            const sourceRecord={externalId:fixture.normalized.externalId,url:fixture.normalized.url,kind:'advertisement' as const};
            const accessResult={status:'available' as const,message:'Recorded native refresh, no external request',checkedAt:fixture.normalized.fetchedAt};
            const discover=t.mock.method(adapter,'discover',async()=>({access:accessResult,records:[sourceRecord]}));
            const fetchSource=t.mock.method(adapter,'fetch',async()=>({access:accessResult,record:sourceRecord,document:sourceDocument}));
            const sourceCapture=await buildMaterialCapture({document:sourceDocument,normalized:fixture.normalized});
            const sourceReview=capturedSubjectReview({capture:sourceCapture},[{kind:'project',name:nativeProject.project!.name}]);
            const normalize=t.mock.method(adapter,'normalize',async()=>({
              ...structuredClone(fixture.normalized),metadata:{...structuredClone(fixture.normalized.metadata),pageReview:sourceReview},
            }));
            const ocrJobs=async(materialId:string)=>(await getPool().query<{payload:DurableJob}>(
              "SELECT payload FROM jobs WHERE kind='extract' AND payload#>>'{payload,purpose}'='native_ad_image_quotation' AND subject_id=$1 ORDER BY created_at,id",[materialId])).rows.map(row=>row.payload);
            const redisName=`saq-image-ocr-${randomUUID().replaceAll('-','')}`;
            // Keep queue imports behind the isolated database/storage setup above.
            const {closeQueues}=await import('../../../packages/db/src/queue.js');
            let redisCreated=false;
            try{
              await execute('docker',['run','--detach','--rm','--name',redisName,'--publish','127.0.0.1::6379','redis:7.4-alpine','redis-server','--save','','--appendonly','no']);
              redisCreated=true;
              const port=(await execute('docker',['inspect','--format','{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}',redisName])).stdout.trim();
              assert.match(port,/^\d+$/u);process.env.REDIS_URL=`redis://127.0.0.1:${port}/0`;
              const refreshed=await collectOnce({sourceId:'meta-ads',projectId:adProjectId,limit:1});
              assert.deepEqual(refreshed.materials,[fixture.saved.materialId]);
              const refreshedMaterial=(await readMaterial(fixture.saved.materialId))!;
              const refreshedVersion=refreshedMaterial.versions.find(version=>version.id===refreshedMaterial.currentVersionId)!;
              assert.equal(refreshedVersion.sourceVersionId,fixture.saved.sourceVersionId);
              assert.equal(refreshedVersion.rawHash,fixture.normalized.rawHash);
              for(const archived of historical)assert.deepEqual(refreshedMaterial.versions.find(version=>version.id===archived.id),archived);
              const queued=(await ocrJobs(fixture.saved.materialId))[0]!;
              assert.ok(queued);assert.equal(queued.status,'queued');assert.equal(engine.mock.callCount(),0);
              assert.equal(await enqueueNativeAdImageOcr(fixture.saved.materialId,fixture.saved.sourceVersionId),0);
              assert.deepEqual(await collectImageJob(fixture.job),cachedImageResult);
              assert.equal(transport.mock.callCount(),1,'Refreshing a completed image uses its reviewed bytes without another download');
              // A wrong observed image is stopped before transcription, not accepted by visual similarity.
              await mutateState(state=>{state.jobs.find(job=>job.id===queued.id)!.payload.imageId='image-'+'0'.repeat(64);},
                {scope:{materialIds:[fixture.saved.materialId]}});
              assert.deepEqual(await runCollectionJob(queued.id),{status:'needs_configuration'});
              assert.equal(engine.mock.callCount(),0);
              await mutateState(state=>{state.jobs.find(job=>job.id===queued.id)!.payload.imageId=image.asset.id;},
                {scope:{materialIds:[fixture.saved.materialId]}});
              await mutateState(state=>{state.sources.find(source=>source.id==='meta-ads')!.config.publicQuotations=false;},{scope:{sourceIds:['meta-ads']}});
              assert.deepEqual(await runCollectionJob(queued.id),{status:'needs_configuration'});
              assert.equal(engine.mock.callCount(),0,'Revoked quotation permission stops before transcription');
              await mutateState(state=>{state.sources.find(source=>source.id==='meta-ads')!.config.publicQuotations=true;},{scope:{sourceIds:['meta-ads']}});
              await setJobState(queued.id,{status:'queued'});
              const saved=await runCollectionJob(queued.id) as {materialVersionId:string;analysisJobId:string|null};
              assert.equal(engine.mock.callCount(),1);assert.ok(saved.analysisJobId);
              const internal=(await readMaterial(fixture.saved.materialId))!;
              assert.deepEqual(internal.versions.slice(0,historical.length),historical);
              assert.notEqual(saved.materialVersionId,original.currentVersionId);
              const derived=internal.versions.find(version=>version.id===saved.materialVersionId)!;
              const reading=nativeAdImageOcrReadings(derived.metadata)[0]!;
              assert.equal(reading.materialVersionId,derived.id);assert.equal(reading.parentMaterialVersionId,queued.payload.materialVersionId);
              assert.equal(reading.observedSha256,sha);assert.equal(reading.rawOcrHash,createHash('sha256').update(text).digest('hex'));
              assert.deepEqual(reading.quote,{policyVersion:'native-ad-image-quotation-1',text:quote,start:53,end:84,bbox:[38,233,170,263]});
              assert.equal(Buffer.from(await storage.get(reading.storageKey)).toString('utf8'),text);
              assert.equal(derived.publicStorageKey,null);assert.equal(derived.text.includes(text),false);
              const publicMaterial=(await getMaterial(internal.id,{versionId:derived.id}))!;
              const publicVersion=publicMaterial.versions.find(version=>version.id===derived.id)!;
              assert.ok(publicVersion.fragments.some(fragment=>fragment.text===quote&&fragment.attribution?.title.includes('распознанный')));
              for(const hidden of [text,'nativeAdImageOcr','rawOcrHash','private/'])assert.equal(JSON.stringify(publicMaterial).includes(hidden),false);
              assert.equal(await getPublicMaterialFile(internal.id,derived.id),null);
              assert.equal(JSON.stringify(await readJob(queued.id)).includes(text),false);
              const subject={type:'material' as const,id:internal.id};
              const context=await analysisRepository.readAnalysisContext(subject);
              const factor=context.riskFacts.find(fact=>fact.factor==='R2')!;
              assert.ok(factor);assert.equal(factor.criterion,'direct_payment_offer');assert.equal(factor.evidence[0]!.quote,quote);
              assert.ok(context.evidence.some(fragment=>fragment.id===factor.evidence[0]!.evidenceId&&fragment.bbox?.join(',')==='38,233,170,263'));
              let reportCalls=0;
              const published=await processAnalysisJob({jobId:saved.analysisJobId!,subject,sourceVersionIds:[fixture.saved.sourceVersionId],
                rulesVersion:RULES_VERSION,analysisVersion:ANALYSIS_VERSION},{repository:analysisRepository,model:IMAGE_REVIEW_MODEL,limits:recoveryLimits,
                runner:{id:'recorded-native-image-quotation',version:'recorded-native-image-quotation-1',async run(_request,prepared){
                  reportCalls++;return recordedResult(prepared);
                }}});
              assert.equal(published.status,'published');assert.equal(reportCalls,1);
              assert.ok('reportId'in published);
              const report=await getReport(published.reportId);
              assert.equal(report?.body.riskAssessment?.factors.find(factor=>factor.code==='R2')?.weight,25);
              assert.equal(report?.body.riskAssessment?.factors.find(factor=>factor.code==='R2')?.state,'confirmed');
              const count=internal.versions.length;
              assert.equal((await collectOnce({sourceId:'meta-ads',projectId:adProjectId,limit:1})).unchanged,1);
              assert.equal((await readMaterial(internal.id))!.currentVersionId,derived.id);
              assert.equal((await readMaterial(internal.id))!.versions.length,count);
              assert.equal((await ocrJobs(internal.id)).length,1);assert.equal(engine.mock.callCount(),1);
              assert.deepEqual(await runCollectionJob(queued.id),saved);
              const binding={materialVersionId:String(queued.payload.materialVersionId),imageId:image.asset.id,observedSha256:sha,
                model:IMAGE_REVIEW_MODEL,policyVersion:'native-ad-image-ocr-1',jobId:queued.id};
              assert.deepEqual(await saveMaterialExtraction({materialId:internal.id,sourceVersionId:fixture.saved.sourceVersionId,extraction,nativeAdImage:binding}),
                {materialVersionId:derived.id,analysisJobId:null});
              // All four independently revocable grants are checked after save, for public and R2 consumers.
              for(const flag of ['publicImages','publicQuotations','aiUse'] as const){
                await mutateState(state=>{state.sources.find(source=>source.id==='meta-ads')!.config[flag]=false;},{scope:{sourceIds:['meta-ads']}});
                assert.equal((await getMaterial(internal.id))!.versions.find(version=>version.id===derived.id)!.fragments.some(fragment=>fragment.text===quote),false);
                if(flag==='aiUse')await assert.rejects(analysisRepository.readAnalysisContext(subject),/ИИ|разреш/);
                else{
                  const denied=await analysisRepository.readAnalysisContext(subject);
                  assert.equal(denied.evidence.some(fragment=>fragment.text===quote),false);
                  assert.equal(denied.riskFacts.some(fact=>fact.factor==='R2'),false);
                  assert.equal(denied.previousReport,null,'A revoked image citation must not re-enter through a previous report');
                }
                await assert.rejects(saveMaterialExtraction({materialId:internal.id,sourceVersionId:fixture.saved.sourceVersionId,extraction,nativeAdImage:binding}),/NOT_ADMITTED/);
                await mutateState(state=>{state.sources.find(source=>source.id==='meta-ads')!.config[flag]=true;},{scope:{sourceIds:['meta-ads']}});
              }
              const nativeOrigin=(await getPool().query<{provenance:SourceImageCandidate['provenance']}>(
                'SELECT provenance FROM image_origins WHERE id=$1',[reading.originId])).rows[0];
              assert.ok(nativeOrigin);
              assert.match(nativeOrigin.provenance.locator,/^html:library-id:123466:/u);
              for(const revoke of ['native','review'] as const){
                if(revoke==='native')await getPool().query('UPDATE image_origins SET provenance=jsonb_set(provenance,\'{locator}\',to_jsonb($2::text)) WHERE id=$1',
                  [reading.originId,nativeOrigin.provenance.locator.replace('123466','999999')]);
                else await getPool().query("UPDATE image_reviews SET result=jsonb_set(result,'{verdict,safeForPublicAdPreview}','false'::jsonb) WHERE project_id=$1 AND asset_id=$2 AND policy_version=$3",
                  [adProjectId,image.asset.id,AD_PREVIEW_POLICY_VERSION]);
                assert.deepEqual(await readNativeAdImageOcrContexts({materialId:internal.id,sourceVersionId:fixture.saved.sourceVersionId,
                  materialVersionIds:[derived.id]}),[],'The persisted wrong native ID or revoked privacy review must fail actual origin admission');
                assert.equal((await getMaterial(internal.id))!.versions.find(version=>version.id===derived.id)!.fragments.some(fragment=>fragment.text===quote),false);
                assert.equal((await analysisRepository.readAnalysisContext(subject)).riskFacts.some(fact=>fact.factor==='R2'),false);
                if(revoke==='native')await getPool().query('UPDATE image_origins SET provenance=$2::jsonb WHERE id=$1',[reading.originId,JSON.stringify(nativeOrigin.provenance)]);
                else await getPool().query("UPDATE image_reviews SET result=jsonb_set(result,'{verdict,safeForPublicAdPreview}','true'::jsonb) WHERE project_id=$1 AND asset_id=$2 AND policy_version=$3",
                  [adProjectId,image.asset.id,AD_PREVIEW_POLICY_VERSION]);
              }
              // Historical accounting uses public fragments even when a later model/policy descriptor is absent or obsolete.
              await mutateState(state=>{
                const material=state.materials.find(material=>material.id===internal.id)!;
                const version=material.versions.find(version=>version.id===derived.id)!;
                const number=material.versions.length+1;const id=`${material.id}-v${number}`;
                material.versions.push({...structuredClone(version),id,version:number,extractionVersion:'historical-image-model-policy-99',
                  metadata:{...version.metadata,nativeAdImageOcr:[]},fragments:Array.from({length:10},(_,index)=>{
                    const historicalSha=createHash('sha256').update(`historical-image-${index}`).digest('hex');
                    return {id:`${id}-history-${index}`,materialId:material.id,sourceVersionId:version.sourceVersionId,extractionVersion:'historical-image-model-policy-99',
                      page:1,locator:`public-native-ad-image-quotation:image-${historicalSha}:${historicalSha}:text:0-90`,text:String(index).repeat(90),public:true};
                  })});
              },{scope:{materialIds:[internal.id]}});
              const otherText='Первоначальный взнос от 45% при покупке квартиры по действующему договору.';
              assert.ok(otherText.length<=90&&otherText.length+quote.length+2>90);
              const changedExtraction:DocumentExtraction={...extraction,text:otherText,pages:[{...extraction.pages[0]!,text:otherText,
                fragments:[{text:otherText,start:0,end:otherText.length,bounds:[1,1,300,40] as [number,number,number,number]}]}]};
              const exhausted=await saveMaterialExtraction({materialId:internal.id,sourceVersionId:fixture.saved.sourceVersionId,extraction:changedExtraction,nativeAdImage:binding});
              assert.equal(nativeAdImageOcrReadings((await readMaterial(internal.id))!.versions.find(version=>version.id===exhausted.materialVersionId)!.metadata)[0]!.quote,null,
                'A changed raw OCR hash or MV does not reset the same-image lifetime allowance');
              const next=await capture('123466','later-signed-native-refresh',false,' Later native observation.');
              const nextBinary=images['beautiful-tie']!;const nextSha=createHash('sha256').update(nextBinary).digest('hex');
              const nextAsset=await saveCanonicalImage({bytes:nextBinary,mediaType:'image/jpeg',originIds:next.origins.map(origin=>origin.id),anonymous:true,deduplication:'exact-sha256'});
              await finish(next,nextAsset.asset.id,nextSha,true);await setImageOriginStatus(next.job.id,'reviewed');
              await setJobState(next.job.id,{status:'completed',result:{...cachedImageResult,assetId:nextAsset.asset.id,observedSha256:nextSha}});
              assert.equal((await getMaterial(internal.id,{versionId:derived.id}))!.versions.find(version=>version.id===derived.id)!.fragments.some(fragment=>fragment.text===quote),false,
                'Historical image quotations stay archived but a different current native source capture cannot authorize them');
              await enqueueImageCandidates({normalized:next.normalized,saved:next.saved,target:{projectId:adProjectId}});
              const nextJob=(await ocrJobs(internal.id)).find(job=>job.inputVersionIds.includes(next.saved.sourceVersionId))!;
              assert.ok(nextJob);assert.ok(900+quote.length+otherText.length>1000);
              const totalExhausted=await saveMaterialExtraction({materialId:internal.id,sourceVersionId:next.saved.sourceVersionId,extraction:changedExtraction,
                nativeAdImage:{materialVersionId:String(nextJob.payload.materialVersionId),imageId:nextAsset.asset.id,observedSha256:nextSha,
                  model:IMAGE_REVIEW_MODEL,policyVersion:'native-ad-image-ocr-1',jobId:nextJob.id}});
              assert.equal(nativeAdImageOcrReadings((await readMaterial(internal.id))!.versions.find(version=>version.id===totalExhausted.materialVersionId)!.metadata)[0]!.quote,null,
                'A later source version/image URL does not reset the native-ad lifetime allowance');
              const beforeSigned=(await readMaterial(internal.id))!.versions.length;
              const rotated=await capture('123466','rotated-signature',false,' Later native observation.','synthetic-refreshed');
              assert.equal(rotated.saved.sourceVersionId,next.saved.sourceVersionId);
              assert.notEqual(rotated.normalized.rawHash,next.normalized.rawHash);
              assert.equal((await readMaterial(internal.id))!.versions.length,beforeSigned);
              await saveCanonicalImage({bytes:nextBinary,mediaType:'image/jpeg',originIds:rotated.origins.map(origin=>origin.id),anonymous:true,deduplication:'exact-sha256'});
              await setImageOriginStatus(rotated.job.id,'reviewed');
              await setJobState(rotated.job.id,{status:'completed',result:{...cachedImageResult,assetId:nextAsset.asset.id,observedSha256:nextSha}});
              await enqueueImageCandidates({normalized:rotated.normalized,saved:rotated.saved,target:{projectId:adProjectId}});
              assert.equal((await ocrJobs(internal.id)).length,2,'Signed URL rotation retains the source/native/image work key and consumed historical allowance');
              const cancelled=await capture('123467','cancelled-ocr-never-resurrected');
              const cancelledAsset=await saveCanonicalImage({bytes:binary,mediaType:'image/jpeg',originIds:cancelled.origins.map(origin=>origin.id),anonymous:true,deduplication:'exact-sha256'});
              // Reuse a valid exact-SHA review; no new visual or transcription model is called.
              await setImageOriginStatus(cancelled.job.id,'reviewed');
              await setJobState(cancelled.job.id,{status:'completed',result:cachedImageResult});
              await enqueueImageCandidates({normalized:cancelled.normalized,saved:cancelled.saved,target:{projectId:adProjectId}});
              const cancelledJob=(await ocrJobs(cancelled.saved.materialId))[0]!;
              assert.ok(cancelledJob);assert.equal(cancelledAsset.asset.id,image.asset.id);
              await getPool().query("UPDATE jobs SET cancel_requested=true,status='cancelled',payload=jsonb_set(jsonb_set(payload,'{cancelRequested}','true'::jsonb),'{status}','\"cancelled\"'::jsonb) WHERE id=$1",[cancelledJob.id]);
              await enqueueImageCandidates({normalized:cancelled.normalized,saved:cancelled.saved,target:{projectId:adProjectId}});
              assert.equal((await ocrJobs(cancelled.saved.materialId)).length,1);
              const cancelledState=(await readJob(cancelledJob.id))!;
              assert.equal(cancelledState.status,'cancelled');
              assert.equal(cancelledState.cancelRequested,true);
              assert.deepEqual(await runCollectionJob(cancelledJob.id),{cancelled:true});
              assert.equal((await readJob(cancelledJob.id))!.status,'cancelled','An ordinary refresh and worker attempt must not resurrect a cancelled durable OCR job');
              assert.equal(engine.mock.callCount(),1);assert.equal(noRemote.mock.callCount(),0);
              assert.ok((await readNativeAdImageOcrContexts({materialId:next.saved.materialId,sourceVersionId:next.saved.sourceVersionId})).length);
              // The same image-purpose path admits a Google native Lookup observation, not only Meta HTML.
              await mutateState(state=>{
                const source=createSources().find(source=>source.id==='google-ads')!;
                source.enabled=true;source.coverage=[];source.config={...source.config,aiUse:true,publicQuotations:true,publicDisplay:false};
                delete source.config.credentialsEnv;delete source.config.publicImages;state.sources.push(source);
              },{scope:{sourceIds:['google-ads']}});
              const googleId='CR998877',googleUrl=`https://adstransparency.google.com/advertiser/AR776655/creative/${googleId}?region=KZ`;
              const lookupUrl='https://adstransparency.google.com/anji/_/rpc/LookupService/GetCreativeById?authuser=0';
              const googleImage='https://tpc.googlesyndication.com/simgad/998877';
              const googleBody=Buffer.from(JSON.stringify({'1':{'1':'AR776655','2':googleId,'5':[{'3':{'2':`<img src="${googleImage}">`}}],'17':[{'1':2398}]}}));
              const hashes=contentHashes(googleBody,{id:googleId,image:googleImage});
              const candidate:SourceImageCandidate={url:googleImage,placement:'advertisement',provenance:{sourceUrl:lookupUrl,quote:googleImage,
                locator:`json:creative:${googleId}:native-creative:1.5[*].3.2:capture-sha256:${hashes.rawHash}:[data-saq-image-region]:0:img`}};
              const googleNormalized:NormalizedSourceRecord={...structuredClone(fixture.normalized),...hashes,sourceId:'google-ads',externalId:googleId,url:googleUrl,
                imageCandidates:[candidate],metadata:{...fixture.normalized.metadata,id:googleId,transport:'google-native-http',
                  creativeImageIdentities:[advertisementCreativeImageIdentity('google-ads',googleImage)]}};
              const googleSaved=await ingestSourceRecord({normalized:googleNormalized,regionId:'oskemen',target:{projectId:adProjectId},
                document:{url:lookupUrl,requestedUrl:lookupUrl,contentType:'application/json',status:200,headers:{},body:googleBody,fetchedAt:googleNormalized.fetchedAt}});
              await enqueueImageCandidates({normalized:googleNormalized,saved:googleSaved,target:{projectId:adProjectId}});
              const googleImageJob=(await getPool().query<{payload:DurableJob}>(
                "SELECT payload FROM jobs WHERE source_id='google-ads' AND payload#>>'{payload,operation}'='image' AND $1=ANY(input_version_ids)",[googleSaved.sourceVersionId])).rows[0]!.payload;
              const googleOrigins=await readImageJobOrigins(googleImageJob.id);
              await saveCanonicalImage({bytes:binary,mediaType:'image/jpeg',originIds:googleOrigins.map(origin=>origin.id),anonymous:true,deduplication:'exact-sha256'});
              await setImageOriginStatus(googleImageJob.id,'reviewed');
              await setJobState(googleImageJob.id,{status:'completed',result:cachedImageResult});
              await enqueueImageCandidates({normalized:googleNormalized,saved:googleSaved,target:{projectId:adProjectId}});
              const googleJob=(await ocrJobs(googleSaved.materialId))[0]!;
              assert.ok(googleJob);
              const googleGrant=(await readNativeAdImageOcrContexts({materialId:googleSaved.materialId,sourceVersionId:googleSaved.sourceVersionId}))[0];
              assert.ok(googleGrant);
              assert.equal(googleOrigins[0]!.sourceUrl,lookupUrl,'The stored origin URL identifies the native RPC capture');
              assert.equal(googleGrant.sourceUrl,googleUrl,'OCR attribution identifies the native creative, not its different capture RPC URL');
              const beforeGoogle=(await readMaterial(googleSaved.materialId))!.versions.length;
              revokeDuringOcr=true;
              await assert.rejects(runCollectionJob(googleJob.id),/NOT_ADMITTED/);
              assert.equal((await readMaterial(googleSaved.materialId))!.versions.length,beforeGoogle,'Revocation during OCR prevents saving or publishing its output');
              assert.equal(JSON.stringify(await readJob(googleJob.id)).includes(text),false);
              revokeDuringOcr=false;
              await mutateState(state=>{state.sources.find(source=>source.id==='google-ads')!.config.publicImages=true;},{scope:{sourceIds:['google-ads']}});
              await setJobState(googleJob.id,{status:'queued'});
              const googleResult=await runCollectionJob(googleJob.id) as {materialVersionId:string};
              const googleVersion=(await readMaterial(googleSaved.materialId))!.versions.find(version=>version.id===googleResult.materialVersionId)!;
              assert.equal(nativeAdImageOcrReadings(googleVersion.metadata)[0]!.nativeId,googleId);
              assert.equal(nativeAdImageOcrReadings(googleVersion.metadata)[0]!.sourceId,'google-ads');
              assert.equal((await analysisRepository.readAnalysisContext({type:'material',id:googleSaved.materialId})).riskFacts.find(fact=>fact.factor==='R2')?.evidence[0]!.quote,quote);
              assert.ok((await getMaterial(googleSaved.materialId))!.versions.find(version=>version.id===googleVersion.id)!.fragments.some(fragment=>fragment.text===quote));
              assert.equal(engine.mock.callCount(),3);assert.equal(noRemote.mock.callCount(),0);
              const refreshedBody=Buffer.from(JSON.stringify({revision:2,creative:JSON.parse(googleBody.toString('utf8'))}));
              const refreshedHashes=contentHashes(refreshedBody,{id:googleId,image:googleImage,revision:2});
              const refreshedGoogle={...googleNormalized,...refreshedHashes,imageCandidates:[{...candidate,provenance:{...candidate.provenance,
                locator:candidate.provenance.locator.replace(hashes.rawHash,refreshedHashes.rawHash)}}]};
              const cachedSource=await ingestSourceRecord({normalized:refreshedGoogle,regionId:'oskemen',target:{projectId:adProjectId},
                document:{url:lookupUrl,requestedUrl:lookupUrl,contentType:'application/json',status:200,headers:{},body:refreshedBody,fetchedAt:googleNormalized.fetchedAt}});
              await enqueueImageCandidates({normalized:refreshedGoogle,saved:cachedSource,target:{projectId:adProjectId}});
              const cachedImageJob=(await getPool().query<{payload:DurableJob}>(
                "SELECT payload FROM jobs WHERE source_id='google-ads' AND payload#>>'{payload,operation}'='image' AND $1=ANY(input_version_ids)",[cachedSource.sourceVersionId])).rows[0]!.payload;
              const cachedOrigins=await readImageJobOrigins(cachedImageJob.id);
              await saveCanonicalImage({bytes:binary,mediaType:'image/jpeg',originIds:cachedOrigins.map(origin=>origin.id),anonymous:true,deduplication:'exact-sha256'});
              await setImageOriginStatus(cachedImageJob.id,'reviewed');await setJobState(cachedImageJob.id,{status:'completed',result:cachedImageResult});
              await enqueueImageCandidates({normalized:refreshedGoogle,saved:cachedSource,target:{projectId:adProjectId}});
              const cachedOcrJob=(await ocrJobs(googleSaved.materialId)).find(job=>job.inputVersionIds.includes(cachedSource.sourceVersionId))!;
              assert.ok(cachedOcrJob);
              const cachedOcrResult=await runCollectionJob(cachedOcrJob.id) as {materialVersionId:string};
              const cachedVersion=(await readMaterial(googleSaved.materialId))!.versions.find(version=>version.id===cachedOcrResult.materialVersionId)!;
              assert.equal(nativeAdImageOcrReadings(cachedVersion.metadata)[0]!.rawOcrHash,reading.rawOcrHash);
              assert.equal(nativeAdImageOcrReadings(cachedVersion.metadata)[0]!.quote?.text,quote);
              assert.equal(engine.mock.callCount(),3,'A new source observation with the same native ID/image SHA reuses the archived OCR without a model call or renewed quote allowance');
              assert.equal((await getMaterial(googleSaved.materialId,{versionId:googleVersion.id}))!.versions.find(version=>version.id===googleVersion.id)!.fragments.some(fragment=>fragment.text===quote),false);
            }finally{
              discover.mock.restore();fetchSource.mock.restore();normalize.mock.restore();engine.mock.restore();
              await mutateState(state=>{const source=state.sources.find(source=>source.id==='meta-ads')!;source.config=sourceBefore.config;},
                {scope:{sourceIds:['meta-ads']}});
              await closeQueues();delete process.env.REDIS_URL;
              if(redisCreated)await execute('docker',['rm','--force',redisName]);
            }
          });
          await t.test('verified native ad dispatch prioritizes eligible origins within the shared batch without promoting blocked or terminal jobs',async () => {
            const redisName = `saq-adpriority-${randomUUID().replaceAll('-','')}`;
            const { cancelJob } = await import('../../../packages/db/src/service.js');
            const { createJobInState,dispatchPendingJobs,getQueue,closeQueues } = await import('../../../packages/db/src/queue.js');
            const { readPriorityNativeAdPreviewJobs } = await import('../../../packages/db/src/image-repository.js');
            let redisCreated = false;
            try {
              await execute('docker',['run','--detach','--rm','--name',redisName,'--publish','127.0.0.1::6379','redis:7.4-alpine','redis-server','--save','','--appendonly','no']);
              redisCreated = true;
              const port = (await execute('docker',['inspect','--format','{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}',redisName])).stdout.trim();
              assert.match(port,/^\d+$/u);process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
              const stale = await capture('123461','stale-priority-origin');
              const replacement = await capture('123461','current-priority-origin',false,' Updated independently captured offer.');
              assert.notEqual(stale.saved.sourceVersionId,replacement.saved.sourceVersionId);
              await cancelJob({ id: 'native-ad-priority-operator',role: 'admin' },replacement.job.id,'Synthetic superseding capture control');
              await mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.publicImages = false; },{ scope: { sourceIds: ['meta-ads'] } });
              const restricted = await capture('123462','private-priority-origin');
              await mutateState(state => { delete state.sources.find(source => source.id === 'meta-ads')!.config.publicImages; },{ scope: { sourceIds: ['meta-ads'] } });
              const blocked = await capture('123463','dependency-blocked-priority-origin');
              await getPool().query(`UPDATE jobs SET dependencies=ARRAY['missing-native-ad-prerequisite'],
                payload=jsonb_set(payload,'{dependencies}','["missing-native-ad-prerequisite"]'::jsonb) WHERE id=$1`,[blocked.job.id]);
              const failed = await capture('123465','failed-priority-origin');
              await setJobState(failed.job.id,{ status: 'failed',error: 'Synthetic terminal failure' });
              const old = '2000-01-01T00:00:00.000Z';
              // Real captured templates retain their current-version and private-origin failures before the candidate limit.
              await getPool().query(`INSERT INTO jobs(id,dataset,kind,status,idempotency_key,subject_type,subject_id,source_id,region_id,input_version_ids,
                attempts,max_attempts,progress,stage,error,created_at,started_at,finished_at,next_run_at,cancel_requested,dependencies,cost_usd,payload)
                SELECT 'job-ad-priority-ineligible-'||n.number,job.dataset,job.kind,'queued','ad-priority-ineligible-'||n.number,
                  job.subject_type,job.subject_id,job.source_id,job.region_id,job.input_version_ids,
                  0,job.max_attempts,0,NULL,NULL,$3::timestamptz,NULL,NULL,$3::timestamptz,false,ARRAY[]::text[],NULL,
                  job.payload||jsonb_build_object('id','job-ad-priority-ineligible-'||n.number,'idempotencyKey','ad-priority-ineligible-'||n.number,
                    'status','queued','attempts',0,'progress',0,'stage',NULL,'error',NULL,'result',NULL,'createdAt',$3::text,'startedAt',NULL,
                    'finishedAt',NULL,'nextRunAt',$3::text,'cancelRequested',false,'dependencies','[]'::jsonb)
                FROM generate_series(1,1030) n(number) JOIN jobs job ON job.id=CASE WHEN n.number%2=0 THEN $1 ELSE $2 END`,
              [stale.job.id,restricted.job.id,old]);
              await getPool().query(`INSERT INTO image_origins(id,job_id,project_id,source_id,source_version_id,asset_id,source_url,image_url,provenance,placement,
                caption,alt,author,declared_width,declared_height,identity_status,native_project_gallery,ai_use_permitted,public_display_permitted,observed_sha256,status,observed_at)
                SELECT 'image-origin-ad-priority-ineligible-'||n.number,'job-ad-priority-ineligible-'||n.number,
                  origin.project_id,origin.source_id,origin.source_version_id,NULL,origin.source_url,origin.image_url,origin.provenance,origin.placement,
                  origin.caption,origin.alt,origin.author,origin.declared_width,origin.declared_height,origin.identity_status,origin.native_project_gallery,
                  origin.ai_use_permitted,origin.public_display_permitted,NULL,'queued',$3::timestamptz
                FROM generate_series(1,1030) n(number) JOIN image_origins origin ON origin.job_id=CASE WHEN n.number%2=0 THEN $1 ELSE $2 END`,
              [stale.job.id,restricted.job.id,old]);
              const eligible = await capture('123464','late-eligible-priority-origin');
              assert.equal((await getPool().query('SELECT asset_id FROM image_origins WHERE job_id=$1',[eligible.job.id])).rows[0]!.asset_id,null);
              const urgency = await readPriorityNativeAdPreviewJobs();
              assert.deepEqual([...urgency],[eligible.job.id],'First-time preparation cannot require an already accepted JPEG; unsuitable origins must not consume the candidate limit');
              const controls = await mutateState(state => ({
                document: createJobInState(state,{ kind: 'fetch',key: 'ad-priority-document-control',payload: { operation: 'image',purpose: 'document_preview' } }),
                interactive: createJobInState(state,{ kind: 'fetch',key: 'ad-priority-interactive-control',payload: { operation: 'image',critical: true } }),
              }),{ forceDatabase: true });
              const queue = getQueue('images');
              await queue.add(eligible.job.kind,{ jobId: eligible.job.id },{ jobId: eligible.job.id,priority: 100 });
              const dispatch = await dispatchPendingJobs();assert.ok(dispatch.dispatched>0 && dispatch.dispatched<=1000);
              assert.equal((await queue.getJob(eligible.job.id))!.priority,5);
              assert.equal((await queue.getJob(controls.document.id))!.priority,1);
              assert.equal((await queue.getJob(controls.interactive.id))!.priority,1);
              const queued = await queue.getPrioritized(0,999);
              const position = (id: string) => queued.findIndex(job => job.id===id);
              assert.ok(position(controls.document.id)<position(eligible.job.id));
              assert.ok(position(controls.interactive.id)<position(eligible.job.id));
              assert.deepEqual(queued.filter(job => job.priority===5).map(job => job.id),[eligible.job.id]);
              assert.ok(queued.filter(job => job.id?.startsWith('job-ad-priority-ineligible-')).length>900);
              for (const job of queued) if (job.id?.startsWith('job-ad-priority-ineligible-')) assert.equal(job.priority,100);
              assert.equal(await queue.getJob(blocked.job.id),undefined);
              assert.equal(await queue.getJob(replacement.job.id),undefined);
              assert.equal(await queue.getJob(failed.job.id),undefined);
              assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[replacement.job.id])).rows[0]!.status,'cancelled');
              assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1',[failed.job.id])).rows[0]!.status,'failed');
              assert.equal(noRemote.mock.callCount(),0);
            } finally {
              await closeQueues();delete process.env.REDIS_URL;
              if (redisCreated) await execute('docker',['rm','--force',redisName]);
            }
          });
        } finally { transport.mock.restore(); noRemote.mock.restore(); }
      });
      await t.test('retained cover pagination includes high-ranked images regardless historical publication flags',async () => {
        await mutateState(state => {
          const source = state.sources.find(source => source.id === 'homeportal-detail')!;
          source.config.aiUse = true;source.config.publicImages = true;delete source.config.credentialsEnv;
        },{ scope: { sourceIds: ['homeportal-detail'] } });
        const frames = ['original','beautiful','beautiful-tie','rejected','uncertain','failure','race-original'].map(name => images[name]!);
        for (const seed of [211,223,227]) frames.push((await execute('python3',['-c',fixtureImage,String(seed),'original'],{ encoding: 'buffer',maxBuffer: 20*1024*1024 })).stdout);
        const privateRecord = record('cover-selection-private',[]);
        privateRecord.metadata.publicImagesPermitted = false;
        privateRecord.imageCandidates = frames.slice(0,9).map((_bytes,index) => ({
          url: `https://images.example.org/cover-selection/private-${index}.jpg`,placement: 'project_gallery',
          provenance: { sourceUrl: privateRecord.url,locator: `gallery:private-${index}` },
        }));
        const privateSaved = await ingestSourceRecord({ normalized: privateRecord,regionId: 'oskemen' });assert.ok(privateSaved.projectId);
        const coverProjectId = privateSaved.projectId;
        assert.equal(await enqueueImageCandidates({ normalized: privateRecord,saved: privateSaved }),9);
        const publicRecord = record('cover-selection-public',[]);
        publicRecord.project = privateRecord.project;
        publicRecord.identity = { status: 'matched',subject: { type: 'project',id: coverProjectId },method: 'programmatic',evidence: [],reasons: ['Synthetic confirmed project identity'] };
        publicRecord.imageCandidates = [{ url: 'https://images.example.org/cover-selection/public.jpg',placement: 'project_gallery',
          provenance: { sourceUrl: publicRecord.url,locator: 'gallery:public' } }];
        const publicSaved = await ingestSourceRecord({ normalized: publicRecord,projectId: coverProjectId,regionId: 'oskemen' });
        assert.equal(await enqueueImageCandidates({ normalized: publicRecord,saved: publicSaved }),1);
        const candidates = [...privateRecord.imageCandidates,...publicRecord.imageCandidates];
        const coverJobs = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,operation}'='image'",[coverProjectId])).rows.map(row => row.payload);
        const assetIds: string[] = [];
        for (const [index,candidate] of candidates.entries()) {
          const job = coverJobs.find(job => job.payload.imageUrl===candidate.url)!;
          const origins = await readImageJobOrigins(job.id);
          const saved = await saveCanonicalImage({ bytes: frames[index]!,mediaType: 'image/jpeg',originIds: origins.map(origin => origin.id),anonymous: true });
          assetIds.push(saved.asset.id);
          const claim = await claimImageReview(coverProjectId,saved.asset.id,origins[0]!.id,fixtureContext);
          assert.equal(claim.status,'claimed');if (claim.status !== 'claimed') throw new Error('Expected independent synthetic cover review');
          await completeImageReview(coverProjectId,saved.asset.id,claim.token,{ model: IMAGE_REVIEW_MODEL,policyVersion: IMAGE_REVIEW_POLICY_VERSION,
            reviewedAt: new Date().toISOString(),verdict: { relevance: 'project',category: 'construction',beautyScore: index < 9 ? 99-index : 10,
              confidence: 0.95,displayQuality: 'usable',reason: 'Recorded cover-selection fixture, not a model invocation' },usage: { inputTokens: null,outputTokens: null,costUsd: null } });
          await setImageOriginStatus(job.id,'reviewed');
        }
        assert.equal(new Set(assetIds).size,10,'Ten real distinct assets must exercise the page boundary');
        const diagnostic = await listAcceptedProjectImages(coverProjectId,{ pageSize: 8 });
        assert.equal(diagnostic.total,10);assert.equal(diagnostic.items.length,8);
        assert.deepEqual(diagnostic.items.map(item => item.id),assetIds.slice(0,8));
        const cover = await listAcceptedProjectImages(coverProjectId,{ pageSize: 1,publicOnly: true });
        assert.equal(cover.total,10);assert.equal(cover.items.length,1);assert.equal(cover.items[0]!.id,assetIds[0]);assert.ok(cover.items[0]!.imageUrl);
        const next = await listAcceptedProjectImages(coverProjectId,{ page: 2,pageSize: 1,publicOnly: true });
        assert.equal(next.total,10);assert.deepEqual(next.items.map(item => item.id),[assetIds[1]]);
        const hooks = registerHooks({ resolve(specifier,context,nextResolve) {
          return specifier === 'server-only' ? { url: 'data:text/javascript,export {}',shortCircuit: true } : nextResolve(specifier,context);
        } });
        let GET: typeof import('../../web/app/api/images/[projectId]/[imageId]/route.js').GET;
        try { ({ GET } = await import('../../web/app/api/images/[projectId]/[imageId]/route.js')); }
        finally { hooks.deregister(); }
        const api = (imageId: string) => GET(new Request(`${access.origin}/api/images/${coverProjectId}/${imageId}`,{ headers: access.headers }),
          { params: Promise.resolve({ projectId: coverProjectId,imageId }) });
        const response = await api(assetIds[9]!);assert.equal(response.status,200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()),frames[9]);
        const higherRanked = await api(assetIds[0]!);assert.equal(higherRanked.status,200);
        assert.deepEqual(Buffer.from(await higherRanked.arrayBuffer()),frames[0]);
        await mutateState(state => { state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = false; },{ scope: { sourceIds: ['homeportal-detail'] } });
        const retained = await listAcceptedProjectImages(coverProjectId,{ pageSize: 1,publicOnly: true });
        assert.equal(retained.total,10);assert.equal(retained.items[0]!.id,assetIds[0]);
        const stillReadable = await api(assetIds[9]!);assert.equal(stillReadable.status,200);
        assert.deepEqual(Buffer.from(await stillReadable.arrayBuffer()),frames[9]);
        assert.equal((await listAcceptedProjectImages(coverProjectId)).total,10);
      });
    } finally {
      cleanupAccess?.();
      await closeDatabase?.();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end();
      await rm(directory,{ recursive: true,force: true });
      for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
      Object.assign(process.env,originalEnvironment);
    }
  });

test('same-day image reconfirmation requires a fresh anonymous observation',
  { skip: process.env.SAQ_IMAGES_INTEGRATION !== '1',timeout: 120_000 },async t => {
    // Keep storage's import-time singleton separate from the larger lifecycle test's deleted directory.
    if (process.env.SAQ_IMAGE_RECONFIRMATION_CHILD !== '1') {
      const childEnvironment: NodeJS.ProcessEnv = { ...process.env,SAQ_IMAGE_RECONFIRMATION_CHILD: '1' };
      delete childEnvironment.NODE_TEST_CONTEXT;
      await execute(process.execPath,['--import','tsx','--test','--test-name-pattern=^same-day image reconfirmation',new URL(import.meta.url).pathname],
        { env: childEnvironment,timeout: 110_000 });
      return;
    }
    const originalEnvironment = { ...process.env };
    const databaseName = `saq_image_reconfirmation_${randomUUID().replaceAll('-','')}`;
    const directory = await mkdtemp(join(tmpdir(),'saq-image-reconfirmation-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${databaseName}`);created = true;
      const databaseUrl = new URL(requireDatabaseUrl());databaseUrl.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = databaseUrl.href;process.env.DEMO_MODE = 'false';process.env.STORAGE_DIR = directory;
      assert.equal(new URL(process.env.DATABASE_URL).pathname,`/${databaseName}`);
      // Module-loading boundary: storage captures STORAGE_DIR at import; load only after selecting disposable storage.
      const { migrate } = await import('../../../packages/db/src/migrate.js');
      const { getPool,closeDatabase: close } = await import('../../../packages/db/src/client.js');
      closeDatabase = close;
      const { mutateState } = await import('../../../packages/db/src/state.js');
      const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
      const {storage,LocalStorage}=await import('../../../packages/db/src/storage.js');
      assert.ok(storage instanceof LocalStorage);
      assert.equal(storage.root,directory,'Reconfirmation must use only disposable storage');
      const { claimImageReview,completeImageReview,readImageJobOrigins,readPublicProjectImage,saveCanonicalImage } = await import('../../../packages/db/src/image-repository.js');
      const { IMAGE_REVIEW_MODEL,IMAGE_REVIEW_POLICY_VERSION } = await import('../../analysis/src/image-review-contracts.js');
      const { collectImageJob,enqueueImageCandidates } = await import('./images.js');
      await migrate();
      await mutateState(state => {
        state.regions.push(...createRegions());
        state.sources.push(...createSources().filter(source => source.id === 'homeportal-detail').map(source => ({
          ...source,coverage: [],config: { aiUse: true,publicImages: true,publicDisplay: false },
        })));
      },{ forceDatabase: true });
      const normalized = record('reconfirmation',[{ url: 'https://images.example.org/reconfirmation.jpg',placement: 'project_gallery',
        provenance: { sourceUrl: 'https://homeportal.kz/ru/projects/reconfirmation',locator: 'gallery:0' } }]);
      const saved = await ingestSourceRecord({ normalized,regionId: 'oskemen' });
      assert.ok(saved.projectId);
      assert.equal(await enqueueImageCandidates({ normalized,saved }),1);
      const job = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload#>>'{payload,operation}'='image'")).rows[0]!.payload;
      const bytes = (await execute('python3',['-c',fixtureImage,'7','original'],{ encoding: 'buffer',maxBuffer: 20*1024*1024 })).stdout;
      const origins = await readImageJobOrigins(job.id);
      const canonical = await saveCanonicalImage({ bytes,mediaType: 'image/jpeg',originIds: origins.map(origin => origin.id),anonymous: true });
      // Recorded verdict exercises the real review persistence boundary without a model call.
      const claim = await claimImageReview(saved.projectId,canonical.asset.id,origins[0]!.id,createHash('sha256').update('recorded reconfirmation review').digest('hex'));
      assert.equal(claim.status,'claimed');
      if (claim.status !== 'claimed') throw new Error('Expected review claim');
      await completeImageReview(saved.projectId,canonical.asset.id,claim.token,{
        model: IMAGE_REVIEW_MODEL,policyVersion: IMAGE_REVIEW_POLICY_VERSION,reviewedAt: new Date().toISOString(),
        verdict: { relevance: 'project',category: 'construction',beautyScore: 80,confidence: 0.95,displayQuality: 'usable',reason: 'Recorded test verdict, not model evidence' },
        usage: { inputTokens: null,outputTokens: null,costUsd: null },
      });
      const transport = t.mock.method(SafeHttpClient.prototype,'request',async (url: string,options?: HttpRequestOptions) => {
        assert.equal(options?.authentication,undefined);
        return { access: { status: 'available' as const,message: 'Recorded anonymous transport fixture',checkedAt: new Date().toISOString() },
          document: { url,requestedUrl: url,contentType: 'image/jpeg',body: bytes,fetchedAt: new Date().toISOString(),status: 200,headers: {} } };
      });
      try {
        assert.equal((await collectImageJob(job) as { reviewCached: boolean }).reviewCached,true);
        assert.ok(await readPublicProjectImage(saved.projectId,canonical.asset.id));
        assert.equal(await enqueueImageCandidates({ normalized: { ...normalized,
          identity: { status: 'ambiguous',subject: null,method: 'programmatic',evidence: [],reasons: ['Identity reconsidered'] } },saved }),1);
        const retained = await readPublicProjectImage(saved.projectId,canonical.asset.id);
        assert.equal(retained ? createHash('sha256').update(retained.bytes).digest('hex') : null,canonical.asset.sha256,
          'A separate ambiguous observation does not revoke retained confirmed bytes');
        assert.equal(await enqueueImageCandidates({ normalized,saved }),1);
        assert.equal((await readPublicProjectImage(saved.projectId,canonical.asset.id)) === null,true,'Confirmation alone cannot publish cached bytes');
        const pending = (await getPool().query('SELECT observed_sha256,status FROM image_origins WHERE job_id=$1',[job.id])).rows;
        assert.ok(pending.every(origin => origin.observed_sha256 === null && origin.status === 'queued'));
        assert.equal((await collectImageJob(job) as { reviewCached: boolean }).reviewCached,true);
        assert.equal(transport.mock.callCount(),2,'Reconfirmation must download again instead of returning a terminal result');
        assert.ok(await readPublicProjectImage(saved.projectId,canonical.asset.id));
        assert.equal(await enqueueImageCandidates({ normalized,saved }),0,'Unchanged confirmation stays idempotent');
      } finally { transport.mock.restore(); }
    } finally {
      await closeDatabase?.();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end();
      await rm(directory,{ recursive: true,force: true });
      for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
      Object.assign(process.env,originalEnvironment);
    }
  });
