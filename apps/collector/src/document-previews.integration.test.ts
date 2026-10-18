import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { Worker } from 'bullmq';
import Redis from 'ioredis';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import type { NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import { SafeHttpClient } from '../../../packages/connectors/src/http.js';
import { capturePublicDocumentPermission } from '../../../packages/connectors/src/public-documents.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { createRegions } from '../../../packages/domain/src/demo.js';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import { createInternalAuthFixture } from '../../../packages/db/src/test-support/internal-auth-fixture.js';

const execute = promisify(execFile);

function twoPagePdf(label: string): Buffer {
  const content = (page: number) => `BT /F1 24 Tf 40 740 Td (${label} PAGE ${page}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${content(1).length} >>\nstream\n${content(1)}\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    `<< /Length ${content(2).length} >>\nstream\n${content(2)}\nendstream`];
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [0];
  let size = chunks[0]!.length;
  for (const [index,object] of objects.entries()) {
    offsets.push(size);
    const bytes = Buffer.from(`${index+1} 0 obj\n${object}\nendobj\n`);
    chunks.push(bytes);size += bytes.length;
  }
  chunks.push(Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF`));
  return Buffer.concat(chunks);
}
function record(sourceId: string,externalId: string,text: string): NormalizedSourceRecord {
  const hash = createHash('sha256').update(text).digest('hex');
  return { sourceId,externalId,url: `https://www.gov.kz/uploads/${externalId}.pdf`,title: 'Synthetic public construction notice',kind: 'document',
    fetchedAt: new Date().toISOString(),rawHash: hash,normalizedHash: hash,significantHash: hash,parserVersion: 'document-preview-fixture-1',
    text,pages: [{ number: 1,text,fragments: [{ text,start: 0,end: text.length,locator: `page:1:text:0-${text.length}` }] }],
    extractionStatus: 'ready',dates: [],participants: [],geometries: [],provenance: [],metadata: { aiUsePermitted: false,publicDisplayPermitted: false },warnings: [] };
}

test('public document pages preserve the admitted immutable original, resume actual artifacts and revoke cached HTTP bytes',
  { skip: process.env.SAQ_DOCUMENT_PREVIEWS_INTEGRATION !== '1',timeout: 120_000 },async t => {
    const originalEnvironment = { ...process.env };
    const databaseName = `saq_docpages_${randomUUID().replaceAll('-','')}`;
    const redisName = `saq-docpages-${randomUUID().replaceAll('-','')}`;
    const directory = await mkdtemp(join(tmpdir(),'saq-docpages-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    let redisCreated = false;
    let closeQueues: (() => Promise<void>) | undefined;
    let cleanupAccess: (() => void) | undefined;
    try {
      await admin.connect();await admin.query(`CREATE DATABASE ${databaseName}`);created = true;
      const databaseUrl = new URL(requireDatabaseUrl());databaseUrl.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = databaseUrl.href;process.env.DEMO_MODE = 'false';process.env.STORAGE_DIR = directory;delete process.env.REDIS_URL;
      const access = createInternalAuthFixture(directory);cleanupAccess = access.cleanup;
      await execute('docker',['run','--detach','--rm','--name',redisName,'--publish','127.0.0.1::6379','redis:7.4-alpine','redis-server','--save','','--appendonly','no']);
      redisCreated = true;
      const redisPort = (await execute('docker',['inspect','--format','{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}',redisName])).stdout.trim();
      assert.match(redisPort,/^\d+$/u);process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}/0`;
      const { migrate } = await import('../../../packages/db/src/migrate.js');
      const { getPool,closeDatabase: close } = await import('../../../packages/db/src/client.js');closeDatabase = close;
      const { mutateState } = await import('../../../packages/db/src/state.js');
      const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
      const { getMaterial,getPublicMaterialFile,getPublicMaterialFileMetadata } = await import('../../../packages/db/src/service.js');
      const { getPublicDocumentPreview,readPublicDocumentPreviewPage,enqueuePublicDocumentPreview,enqueueSelectedPublicDocumentPreview,
        getDocumentPreview,readDocumentPreviewPage,enqueueSelectedDocumentPreview,documentPreviewManifestSchema } = await import('../../../packages/db/src/document-previews.js');
      const { readJob } = await import('../../../packages/db/src/reads.js');
      const { setJobState,createJobInState,dispatchPendingJobs,getQueue,closeQueues: closeQueueConnections } = await import('../../../packages/db/src/queue.js');
      closeQueues = closeQueueConnections;
      const { collectImageJob,enqueueImageCandidates } = await import('./images.js');
      const { jpegPageSize } = await import('./document-previews.js');
      const { collectOnce,runCollectionJob } = await import('./worker.js');
      const hooks = registerHooks({ resolve(specifier,context,nextResolve) {
        return specifier === 'server-only' ? { url: 'data:text/javascript,export {}',shortCircuit: true } : nextResolve(specifier,context);
      } });
      let pageRoute: typeof import('../../web/app/api/materials/[id]/document-pages/[versionId]/[pageNumber]/route.js');
      try { pageRoute = await import('../../web/app/api/materials/[id]/document-pages/[versionId]/[pageNumber]/route.js'); }
      finally { hooks.deregister(); }
      await migrate();
      await mutateState(state => {
        state.regions.push(...createRegions());
        state.sources.push(...createSources().map(source => ({ ...source,enabled: true,coverage: [],config: { ...source.config,
          aiUse: false,publicDisplay: false,publicFacts: false,publicQuotations: false } })));
      },{ forceDatabase: true });
      const native = { ...record('homeportal-detail','preview-project','Synthetic preview project'),kind: 'project' as const,
        project: { name: 'Synthetic preview project',address: 'Synthetic street 10',stage: 'construction' as const,parts: [] } };
      const project = await ingestSourceRecord({ normalized: native,regionId: 'oskemen' });assert.ok(project.projectId);
      const pdf = twoPagePdf('PUBLIC VERSION ONE');
      const normalized = record('gov-publications','preview-public','Public construction notice.');
      normalized.rawHash = createHash('sha256').update(pdf).digest('hex');
      normalized.metadata = { ...normalized.metadata,requestedUrl: normalized.url,finalUrl: normalized.url,filename: 'Public notice.pdf',target: { projectId: project.projectId } };
      const fetched = { body: pdf,url: normalized.url,requestedUrl: normalized.url,contentType: 'application/pdf',fetchedAt: normalized.fetchedAt,status: 200,headers: {} };
      normalized.metadata.publicDocument = capturePublicDocumentPermission(normalized,fetched);
      const saved = await ingestSourceRecord({ normalized,document: fetched,projectId: project.projectId });
      const material = (await getMaterial(saved.materialId))!;const versionId = material.currentVersionId;
      const original = (await getPublicMaterialFileMetadata(material.id,versionId))!;
      const originalStat = await stat(join(directory,original.storageKey));
      const api = (version: string,number: string,id = material.id) => pageRoute.GET(new Request(`${access.origin}/api/materials/${id}/document-pages/${version}/${number}`,{ headers: access.headers }),
        { params: Promise.resolve({ id,versionId: version,pageNumber: number }) });
      const noRemote = t.mock.method(globalThis,'fetch',async () => { throw new Error('Document page reads must not fetch or call a model'); });
      try {
        await t.test('reads before ordinary enqueue do not create work or fabricate pending pages',async () => {
          const anonymous = await pageRoute.GET(new Request(`${access.origin}/api/materials/${material.id}/document-pages/${versionId}/1`,{ headers: { host: access.host } }),
            { params: Promise.resolve({ id: material.id,versionId,pageNumber: '1' }) });
          assert.equal(anonymous.status,401,'An anonymous caller must fail authentication before document admission');
          assert.deepEqual(await getPublicDocumentPreview(material.id,versionId),{ status: 'unavailable',pageCount: null,pages: [] });
          assert.equal((await api(versionId,'1')).status,404);
          assert.equal((await getPool().query("SELECT id FROM jobs WHERE payload#>>'{payload,purpose}'='document_preview'")).rowCount,0);
          const versions = await getPool().query('SELECT id,raw_hash FROM source_versions ORDER BY id');
          assert.equal((await enqueueSelectedPublicDocumentPreview(material.id,versionId)).created,true);
          assert.deepEqual((await getPool().query('SELECT id,raw_hash FROM source_versions ORDER BY id')).rows,versions.rows);
          assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='analysis'")).rowCount,0);
          assert.equal(await enqueueImageCandidates({ normalized,saved }),0,'Document jobs are not a count of project photographs');
        });
        const job = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='document_preview'",[material.id])).rows[0]!.payload;
        await t.test('the ordinary job renders both real pages and the API serves their exact small JPEG bytes',async () => {
          assert.deepEqual(await getPublicDocumentPreview(material.id,versionId),{ status: 'pending',pageCount: null,pages: [] });
          const result = documentPreviewManifestSchema.parse(await collectImageJob(job));
          assert.equal(result.status,'ready');assert.equal(result.pageCount,2);assert.deepEqual(result.pages.map(page => page.pageNumber),[1,2]);
          assert.equal(normalized.pages.length,1,'The text extraction is not a complete page inventory');
          assert.notEqual(result.pages[0]!.sha256,result.pages[1]!.sha256);
          const view = await getPublicDocumentPreview(material.id,versionId);assert.equal(view.status,'ready');assert.equal(view.pages.length,2);
          for (const page of result.pages) {
            const response = await api(versionId,String(page.pageNumber));assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'image/jpeg');
            const bytes = Buffer.from(await response.arrayBuffer());assert.equal(bytes.length,page.byteLength);assert.equal(createHash('sha256').update(bytes).digest('hex'),page.sha256);
            assert.deepEqual(jpegPageSize(bytes),{ width: page.width,height: page.height });assert.equal(Math.max(page.width,page.height),1280);
            assert.ok(bytes.length < 100_000);assert.deepEqual(Buffer.from((await readPublicDocumentPreviewPage(material.id,versionId,page.pageNumber))!.bytes),bytes);
            assert.equal((await stat(join(directory,`private/${page.sha256.slice(0,2)}/${page.sha256}`))).mode & 0o777,0o600);
            assert.throws(() => jpegPageSize(bytes.subarray(0,bytes.length-2)));assert.throws(() => jpegPageSize(Buffer.from('not a JPEG')));
          }
          assert.deepEqual(Buffer.from((await getPublicMaterialFile(material.id,versionId))!.bytes),pdf);
          const after = await stat(join(directory,original.storageKey));assert.equal(after.ino,originalStat.ino);assert.equal(after.mtimeMs,originalStat.mtimeMs);
          assert.equal((await getPool().query('SELECT id FROM image_assets')).rowCount,0,'Page artifacts never enter the project image gallery');
        });
        await t.test('a persisted actual first-page checkpoint is partial, resumes all pages and caches the completed immutable result',async () => {
          const ready = documentPreviewManifestSchema.parse((await readJob(job.id))!.result);
          await setJobState(job.id,{ status: 'queued',result: { ...ready,status: 'pending',pages: [ready.pages[0]!] } });
          const partial = await getPublicDocumentPreview(material.id,versionId);assert.equal(partial.status,'pending');assert.equal(partial.pageCount,2);assert.equal(partial.pages.length,1);
          assert.equal((await api(versionId,'1')).status,200);assert.equal((await api(versionId,'2')).status,404);
          await collectImageJob(job);
          const resumed = (await readJob(job.id))!;assert.deepEqual(documentPreviewManifestSchema.parse(resumed.result).pages,ready.pages);
          await collectImageJob(job);assert.deepEqual(await readJob(job.id),resumed,'A completed cache hit does not restart preparation or update the durable job');
          assert.equal(await enqueuePublicDocumentPreview(material.id,saved.sourceVersionId),false);
        });
        await t.test('version aliases, other materials, nonexistent pages and a changed original hash cannot borrow a cached page',async () => {
          for (const number of ['0','-1','3','1.5','NaN']) assert.equal((await api(versionId,number)).status,404);
          assert.equal((await api(saved.sourceVersionId,'1')).status,404);assert.equal((await api(`${versionId}-missing`,'1')).status,404);
          assert.equal((await api(versionId,'1',project.materialId)).status,404);
          const before = (await readJob(job.id))!;
          await setJobState(job.id,{ result: { ...documentPreviewManifestSchema.parse(before.result),originalSha256: 'f'.repeat(64) } });
          assert.equal((await api(versionId,'1')).status,404);
          await setJobState(job.id,{ result: before.result });assert.equal((await api(versionId,'1')).status,200);
        });
        await t.test('publication and collection switches do not revoke retained authenticated staff reading',async () => {
          for (const revoke of ['documents','source','city'] as const) {
            await mutateState(state => {
              if (revoke === 'documents') state.sources.find(source => source.id === 'gov-publications')!.config.publicDocuments = false;
              if (revoke === 'source') state.sources.find(source => source.id === 'gov-publications')!.enabled = false;
              if (revoke === 'city') state.regions.find(region => region.id === 'oskemen')!.publicEnabled = false;
            },{ scope: { sourceIds: ['gov-publications'],regionIds: ['oskemen'] } });
            assert.equal((await api(versionId,'1')).status,200,revoke);
            assert.deepEqual((await getPublicDocumentPreview(material.id,versionId)).pages,[]);
            await mutateState(state => {
              state.sources.find(source => source.id === 'gov-publications')!.config.publicDocuments = true;
              state.sources.find(source => source.id === 'gov-publications')!.enabled = true;
              state.regions.find(region => region.id === 'oskemen')!.publicEnabled = true;
            },{ scope: { sourceIds: ['gov-publications'],regionIds: ['oskemen'] } });
            assert.equal((await api(versionId,'1')).status,200);
          }
        });
        await t.test('private PDF pages are available only through authenticated internal admission, never a public grant',async () => {
          const privateRecord = { ...normalized,externalId: 'preview-private',url: normalized.url.replace('preview-public','preview-private'),
            metadata: { ...normalized.metadata,private: true,publicDocument: undefined } };
          const privateSaved = await ingestSourceRecord({ normalized: privateRecord,document: { ...fetched,url: privateRecord.url,requestedUrl: privateRecord.url },projectId: project.projectId });
          const privateVersion = (await getMaterial(privateSaved.materialId))!.currentVersionId;
          assert.equal(await enqueuePublicDocumentPreview(privateSaved.materialId,privateSaved.sourceVersionId),false);
          assert.equal((await api(privateVersion,'1',privateSaved.materialId)).status,404);
          const actor = { id: 'internal-document-reader',role: 'analyst' as const };
          await assert.rejects(getDocumentPreview(privateSaved.materialId,privateVersion,{ id: '',role: 'analyst' }));
          const prepared = await enqueueSelectedDocumentPreview(privateSaved.materialId,privateVersion,actor);
          const privateJob = (await readJob(prepared.jobId))!;
          assert.equal(privateJob.payload.audience,'internal');
          await collectImageJob(privateJob);
          const internal = await getDocumentPreview(privateSaved.materialId,privateVersion,actor);
          assert.equal(internal.pageCount,2);assert.equal(internal.pages.length,2);assert.equal(internal.limitedToPages,undefined);
          assert.deepEqual((await getPublicDocumentPreview(privateSaved.materialId,privateVersion)).pages,[]);
          assert.equal(await readPublicDocumentPreviewPage(privateSaved.materialId,privateVersion,2),null);
          assert.ok(await readDocumentPreviewPage(privateSaved.materialId,privateVersion,2,actor));
          assert.equal((await api(privateVersion,'2',privateSaved.materialId)).status,200);
          await mutateState(state => { state.materials.find(item => item.id === privateSaved.materialId)!.rights = 'restricted'; },
            { scope: { materialIds: [privateSaved.materialId] } });
          assert.equal((await api(privateVersion,'2',privateSaved.materialId)).status,200,'Publication rights are not an employee ACL');
        });
        await t.test('new immutable original bytes do not replace old pages and operator cancellation stays terminal',async () => {
          const nextPdf = twoPagePdf('PUBLIC VERSION TWO');
          const next = { ...normalized,text: 'Updated public construction notice.',rawHash: createHash('sha256').update(nextPdf).digest('hex'),normalizedHash: 'b'.repeat(64),significantHash: 'b'.repeat(64) };
          const nextFetched = { ...fetched,body: nextPdf };next.metadata = { ...normalized.metadata,publicDocument: capturePublicDocumentPermission(next,nextFetched) };
          const refreshed = await ingestSourceRecord({ normalized: next,document: nextFetched,projectId: project.projectId });
          const nextVersion = (await getMaterial(material.id))!.currentVersionId;assert.notEqual(nextVersion,versionId);
          assert.equal((await api(versionId,'1')).status,200);assert.equal((await api(nextVersion,'1')).status,404);
          assert.equal(await enqueuePublicDocumentPreview(material.id,refreshed.sourceVersionId),true);
          const nextJob = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,materialVersionId}'=$2",[material.id,nextVersion])).rows[0]!.payload;
          await getPool().query("UPDATE jobs SET cancel_requested=true,status='cancelled',payload=jsonb_set(jsonb_set(payload,'{cancelRequested}','true'::jsonb),'{status}','\"cancelled\"'::jsonb) WHERE id=$1",[nextJob.id]);
          assert.deepEqual(await collectImageJob(nextJob),{ status: 'cancelled' });assert.equal((await readJob(nextJob.id))!.attempts,0);
          assert.equal(await enqueuePublicDocumentPreview(material.id,refreshed.sourceVersionId),false);assert.equal((await readJob(nextJob.id))!.status,'cancelled');
        });
        await t.test('ordinary collection automatically queues an admitted PDF, and dispatch upgrades legacy previews ahead of background images',async () => {
          const autoPdf = twoPagePdf('Synthetic preview project Oskemen');
          const autoUrl = 'https://www.gov.kz/uploads/preview-automatic.pdf';
          const request = t.mock.method(SafeHttpClient.prototype,'request',async (url: string) => {
            assert.equal(url,autoUrl);
            return { access: { status: 'available' as const,message: 'Recorded anonymous official PDF transport',checkedAt: new Date().toISOString(),httpStatus: 200 },
              document: { body: autoPdf,url,requestedUrl: url,contentType: 'application/pdf',fetchedAt: new Date().toISOString(),status: 200,headers: {} } };
          });
          let autoMaterialId: string;
          try {
            const collected = await collectOnce({ sourceId: 'project-documents',projectId: project.projectId!,externalId: 'preview-automatic',url: autoUrl,limit: 1 });
            assert.equal(collected.access.status,'available');assert.equal(collected.materials.length,1);
            assert.equal(request.mock.callCount(),1);autoMaterialId = collected.materials[0]!;
          } finally { request.mock.restore(); }
          const autoMaterial = (await getMaterial(autoMaterialId))!;
          assert.ok(await getPublicMaterialFileMetadata(autoMaterialId,autoMaterial.currentVersionId),'The normally collected original must actually be admitted');
          const automatic = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE subject_id=$1 AND payload#>>'{payload,purpose}'='document_preview'",[autoMaterialId]);
          assert.equal(automatic.rowCount,1,'Normal collection must enqueue without the operator command or any GET');
          const automaticJob = automatic.rows[0]!.payload;
          assert.equal(automaticJob.attempts,0);assert.equal(automaticJob.payload.critical,undefined);
          assert.deepEqual(await getPublicDocumentPreview(autoMaterialId,autoMaterial.currentVersionId),{ status: 'pending',pageCount: null,pages: [] });

          const imagesQueue = getQueue('images');
          await imagesQueue.add(automaticJob.kind,{ jobId: automaticJob.id },{ jobId: automaticJob.id,priority: 100 });
          const cancelled = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE cancel_requested AND payload#>>'{payload,purpose}'='document_preview'")).rows[0]!.payload;
          await imagesQueue.add(cancelled.kind,{ jobId: cancelled.id },{ jobId: cancelled.id,priority: 100 });
          const controls = await mutateState(state => ({
            background: createJobInState(state,{ kind: 'fetch',key: 'document-preview-background-image',payload: { operation: 'image' } }),
            interactive: createJobInState(state,{ kind: 'fetch',key: 'document-preview-interactive-control',payload: { critical: true } }),
          }),{ forceDatabase: true });
          await dispatchPendingJobs();
          const upgraded = (await imagesQueue.getJob(automaticJob.id))!;
          const background = (await imagesQueue.getJob(controls.background.id))!;
          const interactive = (await getQueue('collector').getJob(controls.interactive.id))!;
          assert.ok(upgraded.priority<=interactive.priority);
          assert.ok(upgraded.priority<background.priority);
          assert.equal(background.priority,100);assert.equal((await imagesQueue.getJob(cancelled.id))!.priority,100);
          assert.equal((await readJob(cancelled.id))!.status,'cancelled');assert.equal((await readJob(cancelled.id))!.cancelRequested,true);
          const prioritized = await imagesQueue.getPrioritized();
          assert.ok(prioritized.findIndex(job => job.id===automaticJob.id)<prioritized.findIndex(job => job.id===controls.background.id));

          const connection = new Redis(process.env.REDIS_URL!,{ maxRetriesPerRequest: null });
          const consumer = new Worker(imagesQueue.name,undefined,{ connection,autorun: false });
          try {
            const token = 'document-preview-automatic-claim';
            const claimed = await consumer.getNextJob(token);
            assert.ok(claimed);assert.equal(claimed.data.jobId,automaticJob.id,'An existing background image backlog must not take the next preview slot');
            const rendered = documentPreviewManifestSchema.parse(await runCollectionJob(claimed.data.jobId));
            assert.equal(rendered.status,'ready');assert.equal(rendered.pageCount,2);
            await claimed.moveToCompleted(rendered,token,false);
            const response = await pageRoute.GET(new Request(`${access.origin}/api/materials/${autoMaterialId}/document-pages/${autoMaterial.currentVersionId}/1`,{ headers: access.headers }),
              { params: Promise.resolve({ id: autoMaterialId,versionId: autoMaterial.currentVersionId,pageNumber: '1' }) });
            assert.equal(response.status,200);
            assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'),rendered.pages[0]!.sha256);
            assert.deepEqual(Buffer.from((await getPublicMaterialFile(autoMaterialId,autoMaterial.currentVersionId))!.bytes),autoPdf);
            const beforeRepeat = (await readJob(automaticJob.id))!;
            assert.equal((await enqueueSelectedPublicDocumentPreview(autoMaterialId,autoMaterial.currentVersionId)).created,false);
            assert.deepEqual(documentPreviewManifestSchema.parse(await runCollectionJob(automaticJob.id)),rendered);
            await dispatchPendingJobs();
            assert.equal(await (await imagesQueue.getJob(automaticJob.id))!.getState(),'completed');
            assert.equal((await readJob(automaticJob.id))!.attempts,beforeRepeat.attempts);
          } finally { await consumer.close();await connection.quit(); }
        });
        await t.test('current confirmed native galleries upgrade legacy queued photos without promoting stale, non-gallery or terminal work',async () => {
          await mutateState(state => {
            state.sources.find(source => source.id === 'homeportal-detail')!.config.aiUse = true;
          },{ scope: { sourceIds: ['homeportal-detail'] } });
          const seed = async (id: string,names: { name: string;placement: 'project_gallery' | 'article' | 'advertisement' }[],publicImagesPermitted = true) => {
            const url = `https://homeportal.kz/ru/projects/${id}`;
            const normalized = { ...record('homeportal-detail',id,`${native.text} ${id}`),url,kind: 'project' as const,project: native.project,
              metadata: { aiUsePermitted: true,publicDisplayPermitted: false,publicImagesPermitted },
              imageCandidates: names.map(item => ({ url: `https://images.example.org/native-priority/${item.name}.jpg`,placement: item.placement,
                provenance: { sourceUrl: url,locator: `gallery:${item.name}` } })) };
            const saved = await ingestSourceRecord({ normalized,projectId: project.projectId!,regionId: 'oskemen' });
            assert.equal(await enqueueImageCandidates({ normalized,saved }),names.length);
            const jobs = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='homeportal-detail' AND payload#>>'{payload,operation}'='image' AND $1=ANY(input_version_ids)",[saved.sourceVersionId])).rows.map(row => row.payload);
            return { normalized,saved,jobs };
          };
          const current = await seed('priority-native',[
            { name: 'current',placement: 'project_gallery' },{ name: 'news',placement: 'article' },{ name: 'ad',placement: 'advertisement' },
            { name: 'cancelled',placement: 'project_gallery' },{ name: 'failed',placement: 'project_gallery' },
          ]);
          const byName = (name: string) => current.jobs.find(job => job.payload.imageUrl===`https://images.example.org/native-priority/${name}.jpg`)!;
          const accepted = byName('current');const cancelled = byName('cancelled');const failed = byName('failed');
          await (await import('../../../packages/db/src/service.js')).cancelJob({ id: 'native-priority-fixture',role: 'admin' },cancelled.id,'Synthetic operator cancellation');
          await setJobState(failed.id,{ status: 'failed',error: 'Synthetic terminal failure' });
          const stale = await seed('priority-stale',[{ name: 'stale',placement: 'project_gallery' }]);
          const updatedText = `${stale.normalized.text} updated`;
          const updatedHash = createHash('sha256').update(updatedText).digest('hex');
          await ingestSourceRecord({ normalized: { ...stale.normalized,text: updatedText,rawHash: updatedHash,normalizedHash: updatedHash,significantHash: updatedHash },
            projectId: project.projectId!,regionId: 'oskemen' });
          const restricted = await seed('priority-private',[{ name: 'private',placement: 'project_gallery' }],false);
          const unlinked = await seed('priority-unlinked',[{ name: 'unlinked',placement: 'project_gallery' }]);
          await mutateState(state => {
            const material = state.materials.find(material => material.id===unlinked.saved.materialId)!;
            material.links.forEach(link => { if (link.subject.id===project.projectId) link.confirmed = false; });
          },{ scope: { materialIds: [unlinked.saved.materialId] } });
          const controls = await mutateState(state => ({
            document: createJobInState(state,{ kind: 'fetch',key: 'native-priority-document-control',payload: { operation: 'image',purpose: 'document_preview' } }),
            interactive: createJobInState(state,{ kind: 'fetch',key: 'native-priority-interactive-control',payload: { operation: 'image',critical: true } }),
            background: createJobInState(state,{ kind: 'fetch',key: 'native-priority-background-control',payload: { operation: 'image' } }),
          }),{ forceDatabase: true });
          const imagesQueue = getQueue('images');
          await imagesQueue.add(accepted.kind,{ jobId: accepted.id },{ jobId: accepted.id,priority: 100 });
          assert.equal((await getPool().query('SELECT asset_id,observed_sha256 FROM image_origins WHERE job_id=$1',[accepted.id])).rows[0]!.asset_id,null);
          await dispatchPendingJobs();
          const priority = async (id: string) => (await imagesQueue.getJob(id))!.priority;
          assert.equal(await priority(accepted.id),10,'An actual queued native origin must not need a downloaded public variant before receiving review priority');
          assert.equal(await priority(controls.document.id),1);assert.equal(await priority(controls.interactive.id),1);
          for (const job of [byName('news'),byName('ad'),stale.jobs[0]!,restricted.jobs[0]!,unlinked.jobs[0]!,controls.background]) assert.equal(await priority(job.id),100);
          assert.equal(await imagesQueue.getJob(cancelled.id),undefined);assert.equal(await imagesQueue.getJob(failed.id),undefined);
          assert.equal((await readJob(cancelled.id))!.status,'cancelled');assert.equal((await readJob(failed.id))!.status,'failed');
          const ordered = (await imagesQueue.getPrioritized()).map(job => job.id);
          assert.ok(ordered.indexOf(controls.document.id)<ordered.indexOf(accepted.id));
          assert.ok(ordered.indexOf(controls.interactive.id)<ordered.indexOf(accepted.id));
          assert.ok(ordered.indexOf(accepted.id)<ordered.indexOf(controls.background.id));
          await mutateState(state => {
            state.sources.find(source => source.id === 'homeportal-detail')!.config.publicImages = false;
          },{ scope: { sourceIds: ['homeportal-detail'] } });
          await dispatchPendingJobs();
          assert.equal(await priority(accepted.id),100,'Current source revocation also removes legacy queued photo priority');
        });
        assert.equal(noRemote.mock.callCount(),0);
      } finally { noRemote.mock.restore(); }
    } finally {
      cleanupAccess?.();
      await closeQueues?.();await closeDatabase?.();if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);await admin.end();
      if (redisCreated) await execute('docker',['rm','--force',redisName]);
      await rm(directory,{ recursive: true,force: true });
      for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];Object.assign(process.env,originalEnvironment);
    }
  });
