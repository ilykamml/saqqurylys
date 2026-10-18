import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import type { DurableJob } from '../../../packages/domain/src/index.js';
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, HttpResult, SourceRecord, SourceTarget } from '../../../packages/connectors/src/types.js';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import { createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import { queuedRecordSchema, sourceTargetSchema, storedDiscoveryDocumentSchema } from './targets.js';
import { contentHashes } from '../../../packages/connectors/src/hash.js';
import { capturedSubjectReview } from './test-support/material-review.js';

const execute = promisify(execFile);

/** Synthetic discovery responses; real fetch/normalize adapters, CLI, durable queues, storage and SQL. */
test('normal CLI and worker preserve targets, source snapshots, matched-only links and durable slot deduplication', { skip: process.env.SAQ_COLLECTOR_INTEGRATION !== '1', timeout: 120_000 }, async t => {
  const originalEnvironment = { ...process.env };
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `saq_collector_${suffix}`;
  const redisName = `saq-collector-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-collector-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let databaseCreated = false;
  let redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    databaseCreated = true;
    const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.href;
    process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
    process.env.SAQ_COLLECTOR_FIXTURE_TOKEN = 'synthetic-token-never-persisted';
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/);
    process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    // Storage and all its consumers capture configuration only after isolation is established.
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { getPool, closeDatabase: closeDb } = await import('../../../packages/db/src/client.js');
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { closeQueues: closeQueueConnections, createJobInState } = await import('../../../packages/db/src/queue.js');
    const { ingestSourceRecord } = await import('../../../packages/db/src/ingest.js');
    const { storage } = await import('../../../packages/db/src/storage.js');
    const { getAdapter, SafeHttpClient } = await import('../../../packages/connectors/src/index.js');
    const { collectOnce, enqueueCollection, runCollectionJob, scheduleDueJobs } = await import('./worker.js');
    const { createConnectorContext, withTargetWebPresence } = await import('./context.js');
    const { materialParser } = await import('./context.js');
    // Acquisition deliberately defers semantics; exercise its already-persisted reading jobs
    // before asserting relationships, rather than assuming fetch still performs an eager review.
    const completeSavedReadings = async (sourceId:string,externalId?:string) => {
      const pending=await getPool().query<{payload:DurableJob}>(`
        SELECT j.payload FROM jobs j
        WHERE j.source_id=$1 AND j.kind='extract' AND j.status='queued'
          AND j.payload->'payload'->>'purpose'='material_semantics'
          AND ($2::text IS NULL OR EXISTS(
            SELECT 1 FROM source_records r WHERE r.source_id=$1 AND r.external_id=$2
              AND r.material_id=j.payload->'payload'->>'materialId'))
        ORDER BY j.created_at,j.id`,[sourceId,externalId??null]);
      for(const {payload:reading} of pending.rows)await runCollectionJob(reading.id);
    };
    // These literals are declared by the captured documents below, not read from targets or database entities.
    const sourceSubjects = [
      'Коллектор Тестовый Берег', 'Коллектор Следующий Квартал', 'Коллектор Речной Квартал',
      'Коллектор Сосновый Квартал', 'Коллектор Лесной Квартал', 'CEDAR CREST',
    ].map(name => ({ kind: 'project' as const, name }));
    const semanticReviewMock=t.mock.method(materialParser, 'run', async (input: Parameters<typeof materialParser.run>[0]) => capturedSubjectReview(input, sourceSubjects));
    const { analysisRepository } = await import('../../../packages/db/src/analysis-repository.js');
    const { createProject, getMaterial, getProject, getPublicMaterialFile } = await import('../../../packages/db/src/service.js');
    closeDatabase = closeDb; closeQueues = closeQueueConnections;
    await migrate();
    await mutateState(state => {
      state.regions.push(...createRegions());
      const sources = createSources().filter(source => ['homeportal-detail', 'developer-page'].includes(source.id));
      for (const source of sources) {
        source.enabled = source.id === 'developer-page'; source.discoveryEnabled = source.id === 'developer-page';
        source.schedule.minDelayMs = 0; source.schedule.maxRequestsPerRun = 5;
        source.config = { collectionScope: source.id === 'developer-page' ? 'project' : 'region', automatedCollection: true, aiUse: false, publicDisplay: false,
          domains: ['example.org'], seedUrls: ['https://example.org/projects/collector-fixture'], externalIds: { fixture: 'public-id' }, credentialsEnv: { bearerToken: 'SAQ_COLLECTOR_FIXTURE_TOKEN' } };
      }
      state.sources.push(...sources);
    }, { forceDatabase: true });
    const url = 'https://homeportal.kz/ru/projects/918273';
    const payload = { success: true, data: { basicData: { name: 'Коллектор Тестовый Берег', address: 'ул. Абая, 10', city: { id: 73 } }, companyData: { developerData: { name: 'Тестовый Коллектор Застройщик', bin: '123456789012' } } } };
    const homeportal = getAdapter('homeportal-detail')!;
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const normalized = await homeportal.normalize({ access: { status: 'available', message: 'Synthetic integration fixture', checkedAt: new Date().toISOString() }, record: { externalId: '918273', url, kind: 'project' }, document: { body, url, requestedUrl: url, contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } });
    const established = await ingestSourceRecord({ normalized, regionId: 'oskemen' });
    assert.ok(established.projectId);
    const projectId = established.projectId;
    const cli = (args: string[]) => execute(resolve('node_modules/.bin/tsx'), [resolve('apps/collector/src/index.ts'), ...args], { env: process.env, timeout: 30_000 });
    const args = ['--enqueue', '--project', projectId, '--sources', 'developer-page', '--limit', '5'];
    await cli(args);
    const initial = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND kind='discovery'");
    assert.equal(initial.rowCount, 1);
    const discovery = initial.rows[0]!.payload;
    const target = sourceTargetSchema.parse(discovery.payload.target);
    assert.deepEqual(discovery.subject, { type: 'project', id: projectId });
    assert.equal(target.projectName, 'Коллектор Тестовый Берег');
    assert.ok(target.companies?.some(company => company.bins.includes('123456789012')));
    assert.equal(JSON.stringify(discovery).includes(process.env.SAQ_COLLECTOR_FIXTURE_TOKEN!), false);
    await cli(args);
    const now = new Date();
    await scheduleDueJobs(now);
    assert.equal(await scheduleDueJobs(now), 0);
    assert.equal((await getPool().query("SELECT id FROM jobs WHERE source_id='developer-page' AND kind='discovery'")).rowCount, 1);

    const cases = [
      { id: 'matched-project', text: 'Коллектор Тестовый Берег в Оскемене расположен по адресу ул. Абая, 10. Строительные работы продолжаются.', expected: null as 'project' | 'company' | null },
      { id: 'unrelated', text: 'Жилой комплекс Другой в Алматы расположен по адресу ул. Сатпаева, 99. Это совершенно другой объект.', expected: null },
      { id: 'ambiguous', text: 'Коллектор Тестовый Берег: источник сообщает о ходе работ, но не указывает город, адрес и конкретное юридическое лицо.', expected: null },
      { id: 'company-only', text: 'Тестовый Коллектор Застройщик, БИН 123456789012, сообщает о корпоративном договоре. Конкретный жилой комплекс не назван.', expected: null },
    ];
    const records:SourceRecord[]=cases.map(sample=>{
      const articleUrl=`https://example.org/articles/collector-${sample.id}`;
      const bytes=new TextEncoder().encode(`<html><head><title>Синтетическая публикация ${sample.id}</title></head><body><main><p>${sample.text}</p></main></body></html>`);
      return {externalId:articleUrl,url:articleUrl,kind:'news',document:{body:bytes,url:articleUrl,requestedUrl:articleUrl,contentType:'text/html',fetchedAt:new Date().toISOString(),status:200,headers:{}}};
    });
    const pageAdapter=getAdapter('developer-page')!;
    const discoveryMock=t.mock.method(pageAdapter,'discover',async(input:DiscoveryInput={}):Promise<DiscoveryResult>=>{
      const offset=input.cursor?2:0;
      return {access:{status:'available',message:'Synthetic captured discovery fixture',checkedAt:new Date().toISOString()},records:records.slice(offset,offset+2),
        ...(offset?{}:{nextCursor:'second-page'}),coverage:{complete:false,description:'Isolated fixture',limitations:[]}};
    });
    await runCollectionJob(discovery.id);
    const pages=await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE source_id='developer-page' AND kind='discovery' AND id<>$1",[discovery.id]);
    assert.equal(pages.rowCount,1);
    assert.deepEqual(pages.rows[0]!.payload.subject,discovery.subject);
    assert.deepEqual(pages.rows[0]!.payload.payload.target,target);
    assert.equal(pages.rows[0]!.payload.payload.remaining,3);
    await runCollectionJob(pages.rows[0]!.payload.id);
    const fetches=await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE source_id='developer-page' AND kind='fetch'");
    assert.equal(fetches.rowCount,4);
    for (const sample of cases) await t.test(sample.id, async () => {
      const articleUrl = `https://example.org/articles/collector-${sample.id}`;
      const job=fetches.rows.map(row=>row.payload).find(candidate=>queuedRecordSchema.parse(candidate.payload.record).url===articleUrl)!;
      assert.deepEqual(job.subject,discovery.subject);
      assert.deepEqual(job.payload.target,target);
      assert.equal(JSON.stringify(job).includes(process.env.SAQ_COLLECTOR_FIXTURE_TOKEN!),false);
      const stored=storedDiscoveryDocumentSchema.parse(job.payload.discoveryDocument);
      const saved = await runCollectionJob(job.id);
      assert.deepEqual(await runCollectionJob(job.id), saved);
      const row = await getPool().query<{ project_id: string | null; material_id: string }>('SELECT project_id,material_id FROM source_records WHERE source_id=$1 AND external_id=$2', ['developer-page', articleUrl]);
      assert.equal(row.rowCount, 1);
      assert.equal(row.rows[0]!.project_id, sample.expected === 'project' ? projectId : null);
      const links = await getPool().query<{ subject_type: string; subject_id: string }>('SELECT subject_type,subject_id FROM material_links WHERE material_id=$1 AND confirmed', [row.rows[0]!.material_id]);
      if (sample.expected) assert.ok(links.rows.some(link => link.subject_type === sample.expected));
      else assert.deepEqual(links.rows, []);
      if (sample.expected === 'company') assert.equal(links.rows.some(link => link.subject_type === 'project'), false);
      const version = await getPool().query<{ storage_key: string }>('SELECT v.storage_key FROM source_versions v JOIN source_records r ON r.id=v.source_record_id WHERE r.material_id=$1', [row.rows[0]!.material_id]);
      assert.deepEqual(await storage.get(version.rows[0]!.storage_key), await storage.get(stored.storageKey));
      const storedState = await readState({ jobIds: [job.id] });
      assert.equal(storedState.jobs.find(candidate => candidate.id === job.id)?.status, 'completed');
    });
    const repeated=await collectOnce({sourceId:'developer-page',projectId,limit:5});
    assert.equal(repeated.changed,0);
    assert.equal(repeated.unchanged,2);
    assert.equal(repeated.materials.length,2);
    assert.equal(repeated.access.status,'available');
    await t.test('ordinary untargeted collection still saves a globally collected source without target identity', async () => {
      const articleUrl='https://example.org/articles/collector-global-unrelated';
      const record={...records[1]!,externalId:articleUrl,url:articleUrl,document:{...records[1]!.document!,url:articleUrl,requestedUrl:articleUrl}};
      discoveryMock.mock.mockImplementation(async():Promise<DiscoveryResult>=>({
        access:{status:'available',message:'Untargeted captured source',checkedAt:new Date().toISOString()},
        records:[record],coverage:{complete:false,description:'Global collection',limitations:[]},
      }));
      const global=await collectOnce({sourceId:'developer-page',limit:5,immediateAnalysis:false});
      assert.equal(global.access.status,'available');assert.equal(global.changed,1);assert.equal(global.materials.length,1);
      const stored=await getPool().query<{project_id:string|null;material_id:string}>('SELECT project_id,material_id FROM source_records WHERE source_id=$1 AND external_id=$2',['developer-page',articleUrl]);
      assert.equal(stored.rowCount,1);assert.equal(stored.rows[0]!.project_id,null);assert.equal(stored.rows[0]!.material_id,global.materials[0]);
    });
    await t.test('partial discovery saves valid material and keeps the failed portion visible in direct and queued collection', async () => {
      await mutateState(state => { state.sources.find(source => source.id === 'developer-page')!.config.aiUse = true; }, { scope: { sourceIds: ['developer-page'] } });
      const captured = (url:string):SourceRecord => ({...records[0]!,externalId:url,url,
        document:{...records[0]!.document!,url,requestedUrl:url}});
      let partialRecord=captured('https://example.org/articles/partial-direct');
      discoveryMock.mock.mockImplementation(async():Promise<DiscoveryResult>=>({
        access:{status:'error',message:'One requested company failed at the provider',checkedAt:new Date().toISOString()},
        records:[partialRecord],nextCursor:'after-partial',coverage:{complete:false,description:'Partial provider response',limitations:[]},
      }));
      const direct=await collectOnce({sourceId:'developer-page',projectId,limit:5,immediateAnalysis:false});
      assert.equal(direct.changed,1);assert.equal(direct.access.status,'error');
      const directState=await readState({sourceIds:['developer-page']});
      assert.equal(directState.sources.find(source=>source.id==='developer-page')?.access,'error');
      partialRecord=captured('https://example.org/articles/partial-queued');
      let partialJobId='';
      await mutateState(current=>{
        partialJobId=createJobInState(current,{kind:'discovery',key:`partial-${suffix}`,subject:discovery.subject,sourceId:'developer-page',regionId:'oskemen',
          payload:{target,limit:5},nextRunAt:new Date().toISOString()}).id;
      },{scope:{sourceIds:['developer-page']}});
      await runCollectionJob(partialJobId);
      const partialState=await readState({jobIds:[partialJobId]});
      assert.equal(partialState.jobs.find(job=>job.id===partialJobId)?.status,'failed');
      const children=await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE kind='fetch' AND payload->'payload'->>'discoveryJobId'=$1",[partialJobId]);
      assert.equal(children.rowCount,1);
      await runCollectionJob(children.rows[0]!.payload.id);
      await completeSavedReadings('developer-page',partialRecord.externalId);
      const saved=await getPool().query<{project_id:string}>("SELECT project_id FROM source_records WHERE source_id='developer-page' AND external_id=$1",[partialRecord.externalId]);
      assert.equal(saved.rows[0]!.project_id,projectId);
      const continuations=await getPool().query("SELECT id FROM jobs WHERE source_id='developer-page' AND kind='discovery' AND payload->'payload'->>'cursor'='after-partial'");
      assert.equal(continuations.rowCount,0);
    });
    await t.test('rate-limited partial discovery saves its material, delays the parent and retries without duplicate fetches', async () => {
      const captured = (url:string):SourceRecord => ({...records[0]!,externalId:url,url,
        document:{...records[0]!.document!,url,requestedUrl:url}});
      const partialRecord=captured('https://example.org/articles/rate-limited-partial');
      const remainingRecord=captured('https://example.org/articles/rate-limited-recovered');
      let attempts=0;
      discoveryMock.mock.mockImplementation(async():Promise<DiscoveryResult>=>{
        attempts++;
        return attempts===1
          ? {access:{status:'rate_limited',message:'Provider requests a pause after one valid result',retryAfterSeconds:90,checkedAt:new Date().toISOString()},
            records:[partialRecord],nextCursor:'must-not-continue',coverage:{complete:false,description:'Partial rate limit',limitations:[]}}
          : {access:{status:'available',message:'Provider recovered',checkedAt:new Date().toISOString()},
            records:[partialRecord,remainingRecord],coverage:{complete:false,description:'Recovered batch',limitations:[]}};
      });
      let jobId='';
      await mutateState(current=>{
        jobId=createJobInState(current,{kind:'discovery',key:`rate-limited-${suffix}`,subject:discovery.subject,sourceId:'developer-page',regionId:'oskemen',
          payload:{target,limit:5},nextRunAt:new Date().toISOString()}).id;
      },{scope:{sourceIds:['developer-page']}});
      const startedAt=Date.now();
      await assert.rejects(runCollectionJob(jobId),/rate_limited: Provider requests a pause/);
      const queued=(await readState({jobIds:[jobId]})).jobs.find(job=>job.id===jobId)!;
      assert.equal(queued.status,'queued');
      assert.equal(queued.error,'Provider requests a pause after one valid result');
      assert.ok(Date.parse(queued.nextRunAt)>=startedAt+90_000);
      assert.ok(Date.parse(queued.nextRunAt)<=Date.now()+90_000);
      const children=await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE kind='fetch' AND payload->'payload'->>'discoveryJobId'=$1",[jobId]);
      assert.equal(children.rowCount,1);
      assert.equal(children.rows[0]!.payload.status,'queued');
      await runCollectionJob(children.rows[0]!.payload.id);
      await completeSavedReadings('developer-page',partialRecord.externalId);
      const saved=await getPool().query<{project_id:string;text_content:string}>(
        "SELECT r.project_id,v.text_content FROM source_records r JOIN materials m ON m.id=r.material_id JOIN material_versions v ON v.id=m.current_version_id WHERE r.source_id='developer-page' AND r.external_id=$1",[partialRecord.externalId]);
      assert.equal(saved.rowCount,1);
      assert.equal(saved.rows[0]!.project_id,projectId);
      assert.match(saved.rows[0]!.text_content,/Строительные работы продолжаются/);
      assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='discovery' AND payload->'payload'->>'cursor'='must-not-continue'")).rowCount,0);
      // Invoke the same durable parent on its next attempt; its previously saved child stays deduplicated.
      await runCollectionJob(jobId);
      const retried=(await readState({jobIds:[jobId]})).jobs.find(job=>job.id===jobId)!;
      assert.equal(retried.status,'completed');
      assert.equal(retried.attempts,2);
      const recovered=await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE kind='fetch' AND payload->'payload'->>'discoveryJobId'=$1",[jobId]);
      assert.equal(recovered.rowCount,2);
      for(const {payload:child} of recovered.rows)await runCollectionJob(child.id);
      await completeSavedReadings('developer-page',remainingRecord.externalId);
      const materials=await getPool().query<{external_id:string;project_id:string;text_content:string}>(
        "SELECT r.external_id,r.project_id,v.text_content FROM source_records r JOIN materials m ON m.id=r.material_id JOIN material_versions v ON v.id=m.current_version_id WHERE r.source_id='developer-page' AND r.external_id=ANY($1::text[]) ORDER BY r.external_id",
        [[partialRecord.externalId,remainingRecord.externalId]]);
      assert.equal(materials.rowCount,2);
      for(const material of materials.rows){
        assert.equal(material.project_id,projectId);
        assert.match(material.text_content,/Строительные работы продолжаются/);
      }
      assert.equal(attempts,2);
    });
    await t.test('no_coverage for one object leaves the city active and the next object collectible', async () => {
      const secondUrl='https://homeportal.kz/ru/projects/918274';
      const secondPayload={...payload,data:{...payload.data,basicData:{...payload.data.basicData,name:'Коллектор Следующий Квартал',address:'ул. Абая, 20'}}};
      const secondNormalized=await homeportal.normalize({
        access:{status:'available',message:'Second project fixture',checkedAt:new Date().toISOString()},
        record:{externalId:'918274',url:secondUrl,kind:'project'},
        document:{body:new TextEncoder().encode(JSON.stringify(secondPayload)),url:secondUrl,requestedUrl:secondUrl,contentType:'application/json',fetchedAt:new Date().toISOString(),status:200,headers:{}},
      });
      const second=await ingestSourceRecord({normalized:secondNormalized,regionId:'oskemen'});
      assert.ok(second.projectId);assert.notEqual(second.projectId,projectId);
      const articleUrl='https://example.org/articles/after-empty-object';
      const articleText='Коллектор Следующий Квартал в Оскемене расположен по адресу ул. Абая, 20. Строительные работы продолжаются.';
      const nextRecord:SourceRecord={externalId:articleUrl,url:articleUrl,kind:'news',document:{
        body:new TextEncoder().encode(`<html><head><title>Следующий объект</title></head><body><main><p>${articleText}</p></main></body></html>`),
        url:articleUrl,requestedUrl:articleUrl,contentType:'text/html',fetchedAt:new Date().toISOString(),status:200,headers:{},
      }};
      const requestedProjects:(string|undefined)[]=[];
      discoveryMock.mock.mockImplementation(async(input:DiscoveryInput={}):Promise<DiscoveryResult>=>{
        requestedProjects.push(input.target?.projectId);
        const empty=input.target?.projectId===projectId;
        return {access:{status:empty?'no_coverage':'available',message:empty?'This object has no results':'Next object found',checkedAt:new Date().toISOString()},
          records:empty?[]:[nextRecord],coverage:{complete:false,description:'Object-scoped lookup',limitations:[]}};
      });
      const direct=await collectOnce({sourceId:'developer-page',projectId,limit:5,immediateAnalysis:false});
      assert.equal(direct.access.status,'no_coverage');assert.deepEqual(direct.materials,[]);
      let emptyJobId='';
      await mutateState(current=>{
        emptyJobId=createJobInState(current,{kind:'discovery',key:`no-coverage-${suffix}`,subject:discovery.subject,sourceId:'developer-page',regionId:'oskemen',
          payload:{target,limit:5},nextRunAt:new Date().toISOString()}).id;
      },{scope:{sourceIds:['developer-page']}});
      await runCollectionJob(emptyJobId);
      const afterEmpty=await readState({jobIds:[emptyJobId],sourceIds:['developer-page'],regionIds:['oskemen']});
      assert.equal(afterEmpty.jobs.find(job=>job.id===emptyJobId)?.status,'waiting');
      assert.equal(afterEmpty.regions.find(region=>region.id==='oskemen')?.discoveryEnabled,true);
      assert.equal(afterEmpty.regions.find(region=>region.id==='oskemen')?.schedulesEnabled,true);
      assert.equal(afterEmpty.sources.find(source=>source.id==='developer-page')?.coverage.find(coverage=>coverage.regionId==='oskemen')?.supported,true);
      const next=await enqueueCollection({projectId:second.projectId,sourceIds:['developer-page'],limit:5});
      assert.equal(next.jobs.length,1);
      await runCollectionJob(next.jobs[0]!.id);
      const children=await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE kind='fetch' AND payload->'payload'->>'discoveryJobId'=$1",[next.jobs[0]!.id]);
      assert.equal(children.rowCount,1);
      await runCollectionJob(children.rows[0]!.payload.id);
      await completeSavedReadings('developer-page',articleUrl);
      const saved=await getPool().query<{project_id:string;text_content:string}>(
        "SELECT r.project_id,v.text_content FROM source_records r JOIN materials m ON m.id=r.material_id JOIN material_versions v ON v.id=m.current_version_id WHERE r.source_id='developer-page' AND r.external_id=$1",[articleUrl]);
      assert.equal(saved.rowCount,1);
      assert.equal(saved.rows[0]!.project_id,second.projectId);
      assert.match(saved.rows[0]!.text_content,/Коллектор Следующий Квартал/);
      assert.deepEqual(requestedProjects,[projectId,projectId,second.projectId]);
    });
    await t.test('news refresh preserves full publisher evidence, recovers a legacy index revision and still applies current permissions and genuine source changes', async sub => {
      const firstProject = (await readState({ projectIds: [projectId] })).projects.find(project => project.id === projectId)!;
      const secondProject = await createProject({ id: 'capture-regression', role: 'admin' }, {
        name: 'Коллектор Речной Квартал', address: 'ул. Туран, 20', regionId: firstProject.regionId, cityId: firstProject.cityId,
      });
      const secondTarget: SourceTarget = { projectId: secondProject.id, projectName: secondProject.name, city: secondProject.city, address: secondProject.address };
      await mutateState(current => {
        current.sources.push(createSources().find(source => source.id === 'google-news')!);
      }, { scope: { sourceIds: ['google-news'] } });
      const news = getAdapter('google-news')!;
      const articleUrl = 'https://example.org/news/retained-publisher';
      const capturedAt = '2026-10-15T07:00:00.000Z';
      let checkedAt = capturedAt;
      let blocked = false;
      let revised = false;
      let guid = 'retained-publisher';
      let indexTitle = `${firstProject.name} в Оскемене`;
      const firstOpening = `${firstProject.name} в Оскемене расположен по адресу ${firstProject.address}.`;
      const secondOpening = `${secondProject.name} в Оскемене расположен по адресу ${secondProject.address}.`;
      const details = Array.from({ length: 18 }, (_, index) => `Редакционный эпизод ${index + 1}: участники обсуждения представили документы и пояснения. Публикация описывает последовательность проверки и различает позиции участников и подтвержденные сведения.`).join('\n\n');
      const articleText = () => `${revised ? '' : `${firstOpening}\n\n`}${secondOpening}\n\n${details}${revised ? '\n\nРедакция опубликовала новое пояснение по второму объекту.' : ''}`;
      const response = (url: string, body: string, contentType: string): HttpResult => ({
        access: { status: 'available', message: 'Synthetic publisher transport', checkedAt, httpStatus: 200 },
        document: { url, requestedUrl: url, body: Buffer.from(body), contentType, fetchedAt: checkedAt, status: 200, headers: {} },
      });
      sub.mock.method(SafeHttpClient.prototype, 'request', async (url: string): Promise<HttpResult> => {
        if (new URL(url).hostname === 'news.google.com') return response(url,
          `<rss><channel><language>ru</language><item><title>${indexTitle}</title><link>${articleUrl}</link><guid>${guid}</guid><description>Короткая аннотация поискового индекса.</description><source url="https://example.org">Тестовое издание</source><pubDate>Tue, 21 Oct 2025 07:00:00 GMT</pubDate></item></channel></rss>`, 'application/xml');
        assert.equal(url, articleUrl);
        if (blocked) return { access: { status: 'forbidden', message: 'Publisher HTTP 403; no bypass', checkedAt, httpStatus: 403 } };
        return response(url, `<title>Городские строительные новости</title><meta name="author" content="Автор исходной статьи"><article>${articleText().split('\n\n').map(paragraph => `<p>${paragraph}</p>`).join('')}</article>`, 'text/html');
      });
      const original = await collectOnce({ sourceId: 'google-news', projectId, limit: 1, immediateAnalysis: false });
      assert.equal(original.materials.length, 1);
      const materialId = original.materials[0]!;
      await completeSavedReadings('google-news');
      const subject = { type: 'material' as const, id: materialId };
      const full = (await readState({ materialIds: [materialId] })).materials.find(material => material.id === materialId)!;
      const fullVersion = full.versions.find(version => version.id === full.currentVersionId)!;
      const originalContext = await analysisRepository.readAnalysisContext(subject);
      assert.equal(originalContext.readingContexts[0]!.text, articleText());
      assert.ok(fullVersion.text.length <= articleText().length * 0.2);
      const originalSource = (await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [fullVersion.sourceVersionId])).rows;
      const originalSemanticCalls=semanticReviewMock.mock.calls.length;
      blocked = true;
      checkedAt = '2026-10-15T08:00:00.000Z';
      indexTitle = 'Городские строительные новости без названий проектов';
      const repeated = await collectOnce({ sourceId: 'google-news', projectId, limit: 1, immediateAnalysis: false });
      assert.deepEqual(repeated.materials, [materialId]);
      assert.equal(repeated.changed, 0);
      assert.deepEqual((await analysisRepository.readAnalysisContext(subject)).readingContexts, originalContext.readingContexts);
      assert.ok((await getProject(projectId))!.materialIds.includes(materialId));
      const second = await collectOnce({ sourceId: 'google-news', target: secondTarget, limit: 1, immediateAnalysis: false });
      assert.deepEqual(second.materials, [materialId], 'The new target is checked against retained publisher text, not the unrelated index title');
      assert.ok((await getProject(projectId))!.materialIds.includes(materialId));
      assert.ok((await getProject(secondProject.id))!.materialIds.includes(materialId));
      assert.equal(semanticReviewMock.mock.calls.length,originalSemanticCalls,'A new target reuses the validated full reading without another semantic call');
      const afterRepeat = await readState({ materialIds: [materialId] });
      const retained = afterRepeat.materials.find(material => material.id === materialId)!;
      const retainedVersion = retained.versions.find(version => version.id === retained.currentVersionId)!;
      assert.equal(retainedVersion.sourceVersionId, fullVersion.sourceVersionId);
      assert.equal(retainedVersion.fetchedAt, capturedAt);
      assert.equal(afterRepeat.sourceVersions.filter(version => version.externalId === afterRepeat.records.find(record => record.materialId === materialId)!.externalId).length, 1);
      assert.deepEqual(retained.versions.find(version => version.id === fullVersion.id), fullVersion);
      assert.equal(afterRepeat.sources.find(source => source.id === 'google-news')!.lastError, 'Publisher HTTP 403; no bypass');
      const observation = (await getPool().query<{ status: string; source_version_id: string | null; raw_hash: string | null; http_status: number; last_seen_at: Date; last_successful_check_at: Date }>(
        `SELECT o.status,o.source_version_id,o.raw_hash,o.http_status,r.last_seen_at,r.last_successful_check_at
         FROM fetch_observations o JOIN source_records r ON r.id=o.source_record_id
         WHERE r.material_id=$1 ORDER BY o.observed_at DESC LIMIT 1`, [materialId],
      )).rows[0]!;
      assert.equal(observation.status, 'forbidden');
      assert.equal(observation.http_status, 403);
      assert.equal(observation.source_version_id, null);
      assert.equal(observation.raw_hash, null);
      assert.equal(observation.last_seen_at.toISOString(), checkedAt);
      assert.equal(observation.last_successful_check_at.toISOString(), capturedAt);
      const publicMaterial = (await getMaterial(materialId))!;
      const publicCurrent = publicMaterial.versions.find(version => version.id === publicMaterial.currentVersionId)!;
      assert.ok(publicCurrent.text.includes(secondProject.name));
      assert.equal(publicCurrent.fetchedAt, capturedAt);
      assert.equal(publicCurrent.metadata?.analysisInput, undefined);
      assert.equal(JSON.stringify(publicMaterial).includes(details), false);
      assert.ok(retainedVersion.publicStorageKey,'The authorized quotation remains durably stored separately from its publisher original');
      assert.equal(Buffer.from(await storage.get(retainedVersion.publicStorageKey)).toString('utf8'),publicCurrent.text);
      assert.notEqual(contentHashes(await storage.get(retainedVersion.publicStorageKey),{},{}).rawHash,retainedVersion.rawHash);
      assert.equal(await getPublicMaterialFile(materialId,publicCurrent.id),null,'The original-file endpoint must not present quotation bytes as the publisher original');
      const originalFile=await getPublicMaterialFile(materialId,publicCurrent.id,{id:'retained-capture-reader',role:'admin'});
      assert.ok(originalFile,'Authorized staff can still retrieve the immutable publisher original');
      assert.deepEqual(originalFile.bytes,await storage.get(afterRepeat.sourceVersions.find(version=>version.id===retainedVersion.sourceVersionId)!.storageKey!));
      assert.equal(contentHashes(originalFile.bytes,{},{}).rawHash,retainedVersion.rawHash);

      // Recreate a pre-fix index-only revision in this disposable database using the real adapter output.
      const source = afterRepeat.sources.find(source => source.id === 'google-news')!;
      const context = createConnectorContext(source);
      const discovery = await news.discover({ target: secondTarget, limit: 1 }, context);
      const indexFetch = await news.fetch(discovery.records[0]!, context);
      const index = await news.normalize(indexFetch, context);
      assert.equal(index.metadata.articleTextAvailable, false);
      const legacy = await ingestSourceRecord({ normalized: index, document: indexFetch.document, target: secondTarget, materialId, immediateAnalysis: false });
      const legacyState = await readState({ materialIds: [materialId] });
      const legacyVersions = structuredClone(legacyState.materials.find(material => material.id === materialId)!.versions);
      assert.notEqual(legacy.sourceVersionId, fullVersion.sourceVersionId);
      assert.equal((await analysisRepository.readAnalysisContext(subject)).readingContexts.length, 0);
      const recovered = await collectOnce({ sourceId: 'google-news', projectId, limit: 1, immediateAnalysis: false });
      assert.deepEqual(recovered.materials, [materialId]);
      assert.equal(recovered.changed, 1, 'Reselecting a retained full extraction repairs the current consumer view');
      const recoveredContext = await analysisRepository.readAnalysisContext(subject);
      assert.equal(recoveredContext.readingContexts[0]!.text, originalContext.readingContexts[0]!.text);
      assert.equal(recoveredContext.readingContexts[0]!.sourceVersionId, fullVersion.sourceVersionId);
      assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [fullVersion.sourceVersionId])).rows, originalSource);
      const recoveredState = await readState({ materialIds: [materialId] });
      for (const version of legacyVersions) assert.deepEqual(recoveredState.materials.find(material => material.id === materialId)!.versions.find(candidate => candidate.id === version.id), version);
      assert.ok(recoveredState.sourceVersions.some(version => version.id === legacy.sourceVersionId), 'The bad historical index revision is not deleted or rewritten');

      await mutateState(current => { current.sources.find(source => source.id === 'google-news')!.config.aiUse = false; }, { scope: { sourceIds: ['google-news'] } });
      await collectOnce({ sourceId: 'google-news', projectId, limit: 1, immediateAnalysis: false });
      await assert.rejects(analysisRepository.readAnalysisContext(subject), /ИИ|разреш/u);
      await mutateState(current => { current.sources.find(source => source.id === 'google-news')!.config.aiUse = true; }, { scope: { sourceIds: ['google-news'] } });
      blocked = false;
      revised = true;
      checkedAt = '2026-10-15T10:00:00.000Z';
      const changed = await collectOnce({ sourceId: 'google-news', target: secondTarget, limit: 1, immediateAnalysis: false });
      await completeSavedReadings('google-news');
      assert.equal(changed.changed, 1);
      const changedContext = await analysisRepository.readAnalysisContext(subject);
      assert.equal(changedContext.readingContexts[0]!.text, articleText());
      assert.notEqual(changedContext.readingContexts[0]!.sourceVersionId, fullVersion.sourceVersionId);
      assert.equal((await getProject(projectId))!.materialIds.includes(materialId), false, 'A genuine publisher revision invalidates the prior target decision');
      assert.ok((await getProject(secondProject.id))!.materialIds.includes(materialId));
      assert.equal((await analysisRepository.readAnalysisContext(subject, [fullVersion.sourceVersionId])).readingContexts[0]!.text, originalContext.readingContexts[0]!.text);

      blocked = true;
      guid = 'never-readable-publisher';
      indexTitle = `${firstProject.name} в Оскемене`;
      checkedAt = '2026-10-15T11:00:00.000Z';
      const candidate = await collectOnce({ sourceId: 'google-news', projectId, limit: 1, immediateAnalysis: false });
      await completeSavedReadings('google-news');
      assert.equal(candidate.materials.length, 1);
      assert.notEqual(candidate.materials[0], materialId);
      const candidateState = await readState({ materialIds: candidate.materials });
      const candidateMaterial = candidateState.materials.find(material => material.id === candidate.materials[0])!;
      const candidateVersion = candidateMaterial.versions.find(version => version.id === candidateMaterial.currentVersionId)!;
      assert.equal(candidateVersion.metadata?.articleTextAvailable, false);
      assert.equal(candidateVersion.metadata?.analysisInput, undefined);
      assert.equal(candidateVersion.extractionStatus, 'partial');
      assert.equal(candidateMaterial.links.some(link => link.confirmed), false);
      assert.equal(candidateState.jobs.some(job => job.kind === 'analysis' && job.subject?.id === candidateMaterial.id), false);
      assert.equal((await getMaterial(candidateMaterial.id))!.versions[0]!.text, '', 'An initially inaccessible article remains an honest index candidate, not public publisher text');
    });
    await t.test('saved news publisher HTML reparses an obsolete index snapshot without a new acquisition; index-only stays partial', async sub => {
      const news=getAdapter('google-news')!;
      const capturedAt='2026-10-15T13:00:00.000Z';
      const indexUrl='https://news.google.com/rss/search?q=collector-retained';
      const indexTitle='Архивная заметка городского издания';
      const paragraph='ЖК «Коллектор Тестовый Берег» в Оскемене расположен по адресу ул. Абая, 10. Редакция изучила разрешение на строительство и опубликовала пояснения участников проверки.';
      const details='В публикации отдельно приведены сведения из документов, ответы участников и последовательность проверки. Эти сведения относятся к названному жилому комплексу, а не к поисковой аннотации.';
      const html=`<!doctype html><html><head><title>Городская проверка строительства</title><meta property="article:published_time" content="2026-10-14T09:00:00Z"><meta name="author" content="Автор сохранённой статьи"></head><body>
        <!--$?--><template id="B:0"></template><!--/$-->
        <div hidden id="S:0"><article><h1>Городская проверка строительства</h1><p>${paragraph}</p><p>${details}</p></article></div>
        <div hidden id="S:99"><p>UNCONFIRMED_HIDDEN_SENTINEL</p></div><script>$RC("B:0","S:0")</script></body></html>`;
      const http=sub.mock.method(SafeHttpClient.prototype,'request',async(url:string):Promise<HttpResult>=>{
        if(url==='https://example.org/news/saved-retry-index')return {access:{status:'forbidden',message:'Original publisher HTTP 403',checkedAt:capturedAt,httpStatus:403}};
        throw new Error('Saved publisher extraction must never request the network');
      });
      for(const transport of ['publisher','index'] as const){
        const articleUrl=`https://example.org/news/saved-retry-${transport}`;
        const item={provider:'rss',indexUrl,indexLocator:'rss:channel:item:0',query:'collector-retained',
          guid:`saved-retry-${transport}`,title:indexTitle,link:articleUrl,publisher:'Городское издание',publisherUrl:'https://example.org',
          authors:[],publishedRaw:'Tue, 21 Oct 2025 07:00:00 GMT',dateKind:'published_at',description:'Краткая индексная аннотация.',
          copyright:null,storyId:null,language:'ru',sourceCountry:null};
        const publisherAccess={status:transport==='publisher'?'unsupported' as const:'forbidden' as const,
          message:transport==='publisher'?'Publisher response exposed no readable article body; index metadata is not an updated publisher article.':'Original publisher HTTP 403',
          checkedAt:capturedAt,httpStatus:transport==='publisher'?200:403};
        const document={body:Buffer.from(transport==='publisher'?html:JSON.stringify(item)),
          url:transport==='publisher'?articleUrl:indexUrl,requestedUrl:transport==='publisher'?articleUrl:indexUrl,
          contentType:transport==='publisher'?'text/html':'application/json',fetchedAt:capturedAt,status:200,headers:{}};
        const record:SourceRecord={externalId:`saved-retry-${transport}-${suffix}`,url:articleUrl,kind:'news',data:{news:item,target}};
        // Seed the historical parser failure with real index normalization on the original bytes.
        // A retained publisher URL/HTTP 200 can coexist with the old parser's derived unsupported status.
        const legacy=await news.normalize({access:{status:'available',message:'Retained original',checkedAt:capturedAt},record,document,
          payload:{transport:'index',publisherAccess,resolutionMethod:'direct'}});
        legacy.parserVersion='programmatic-news-4';
        legacy.metadata={...legacy.metadata,target,publisherArticleUrl:transport==='publisher'?articleUrl:null,
          discoveredOn:indexUrl,linkLocator:item.indexLocator,linkText:item.title};
        if(transport==='publisher')for(const key of ['publisherUrl','indexAuthors','copyright','storyId','language','sourceCountry'])delete legacy.metadata[key];
        if(transport==='index'){
          const stored=await storage.put(document.body,'private');
          let fetchId='';
          await mutateState(current=>{
            fetchId=createJobInState(current,{kind:'fetch',key:`saved-news-index-${suffix}`,sourceId:'google-news',regionId:'oskemen',
              subject:{type:'project',id:projectId},payload:{target,record,discoveryDocument:{storageKey:stored.key,url:document.url,
                requestedUrl:document.requestedUrl,contentType:document.contentType,fetchedAt:capturedAt,status:200,headers:{}}}}).id;
          },{scope:{sourceIds:['google-news']}});
          await runCollectionJob(fetchId);
          const row=(await getPool().query<{material_id:string}>("SELECT material_id FROM source_records WHERE source_id='google-news' AND external_id=$1",[record.externalId])).rows[0]!;
          const state=await readState({materialIds:[row.material_id]});
          const material=state.materials.find(value=>value.id===row.material_id)!;
          const version=material.versions.find(value=>value.id===material.currentVersionId)!;
          const capture=state.sourceVersions.find(value=>value.id===version.sourceVersionId)!;
          assert.equal(version.metadata?.articleTextAvailable,false);
          assert.equal(version.metadata?.textOrigin,'news_index');
          assert.equal(version.extractionStatus,'partial');
          assert.equal(version.text,[item.title,item.description].join('\n\n'),'An index candidate retains its own title and description, never invented publisher text');
          assert.equal(version.text.includes(paragraph),false);
          assert.equal(version.text.includes(details),false);
          assert.equal(material.links.some(link=>link.confirmed),false);
          assert.equal(capture.rawHash,legacy.rawHash);
          assert.deepEqual(await storage.get(capture.storageKey!),document.body);
          assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='extract' AND payload->'payload'->>'materialId'=$1",[material.id])).rowCount,0);
          assert.equal((await analysisRepository.readAnalysisContext({type:'material',id:material.id})).readingContexts.length,0);
          assert.equal(http.mock.calls.length,1,'Only the ordinary index control attempts its publisher; retained publisher replay never fetches');
          continue;
        }
        const snapshot=await storage.put(Buffer.from(JSON.stringify(legacy)),'private');
        legacy.metadata.materialInputStorageKey=snapshot.key;
        const saved=await ingestSourceRecord({normalized:legacy,document,target,regionId:'oskemen',immediateAnalysis:false});
        const before=await readState({materialIds:[saved.materialId]});
        const capture=before.sourceVersions.find(version=>version.id===saved.sourceVersionId)!;
        assert.equal(capture.rawHash,contentHashes(document.body,{},{}).rawHash);
        const originalSource=(await getPool().query('SELECT payload FROM source_versions WHERE id=$1',[saved.sourceVersionId])).rows;
        let extractId='';
        await mutateState(current=>{
          extractId=createJobInState(current,{kind:'extract',key:`saved-news-retry-${transport}-${suffix}`,
            sourceId:'google-news',regionId:'oskemen',subject:{type:'material',id:saved.materialId},
            payload:{purpose:'material_semantics',materialId:saved.materialId,sourceVersionId:saved.sourceVersionId,
              storageKey:capture.storageKey,contentType:document.contentType,rawHash:capture.rawHash,
              materialInputStorageKey:snapshot.key,target,record:{externalId:record.externalId,url:articleUrl,kind:'news'}}}).id;
        },{scope:{sourceIds:['google-news'],materialIds:[saved.materialId]}});
        await runCollectionJob(extractId);
        const after=await readState({materialIds:[saved.materialId],jobIds:[extractId]});
        const material=after.materials.find(value=>value.id===saved.materialId)!;
        const current=material.versions.find(version=>version.id===material.currentVersionId)!;
        const replay=JSON.parse(Buffer.from(await storage.get(String(current.metadata?.materialInputStorageKey))).toString('utf8')) as typeof legacy;
        assert.equal(after.jobs.find(job=>job.id===extractId)?.status,'completed');
        assert.equal(current.sourceVersionId,saved.sourceVersionId);
        assert.equal(current.rawHash,capture.rawHash);
        assert.equal(current.fetchedAt,capturedAt);
        assert.equal(replay.normalizedHash,legacy.normalizedHash);
        assert.equal(replay.significantHash,legacy.significantHash);
        assert.equal(replay.externalId,record.externalId);
        assert.equal(replay.url,legacy.url);
        assert.deepEqual(replay.metadata.publisherAccess,publisherAccess);
        assert.deepEqual(replay.metadata.target,target);
        assert.equal(replay.metadata.indexPublishedRaw,item.publishedRaw);
        assert.deepEqual(replay.dates.filter(date=>date.kind==='index_published_at'),legacy.dates.filter(date=>date.kind==='index_published_at'));
        assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE id=$1',[saved.sourceVersionId])).rows,originalSource);
        assert.equal(after.sourceVersions.filter(version=>version.externalId===record.externalId).length,1);
        assert.deepEqual(await storage.get(capture.storageKey!),document.body);
        assert.equal(contentHashes(await storage.get(capture.storageKey!),{},{}).rawHash,capture.rawHash);
        assert.equal(http.mock.calls.length,0,'Retained publisher retry reads only saved bytes');
        assert.equal(replay.metadata.articleTextAvailable,true);
        assert.equal(replay.metadata.textOrigin,'publisher_article');
        assert.ok(replay.text.includes(paragraph));
        assert.ok(replay.text.includes(details));
        assert.equal(replay.text.includes('UNCONFIRMED_HIDDEN_SENTINEL'),false);
        assert.equal(replay.text.includes(item.description),false);
        assert.ok(replay.dates.some(date=>date.kind==='published_at'&&date.value.startsWith('2026-10-14')));
        assert.ok(replay.provenance.some(proof=>proof.sourceUrl===articleUrl&&proof.quote?.includes('разрешение на строительство')));
        assert.equal(replay.metadata.discoveredOn,indexUrl);
        assert.equal(replay.metadata.linkLocator,item.indexLocator);
        assert.ok(material.links.some(link=>link.confirmed&&link.subject.id===projectId));
      }
    });
    await t.test('normal rediscovery withdraws an existing hotel misbinding without admitting unrelated spam or rewriting capture history', async sub => {
      const first = (await readState({ projectIds: [projectId] })).projects.find(project => project.id === projectId)!;
      const hotelProject = await createProject({ id: 'identity-regression', role: 'admin' }, {
        name: 'CEDAR CREST', address: 'ул. Кедровая, 17', regionId: first.regionId, cityId: first.cityId,
      });
      const otherProject = await createProject({ id: 'identity-regression', role: 'admin' }, {
        name: 'Коллектор Сосновый Квартал', address: 'ул. Сосновая, 23', regionId: first.regionId, cityId: first.cityId,
      });
      const hotelTarget: SourceTarget = { projectId: hotelProject.id, projectName: hotelProject.name, city: hotelProject.city, address: hotelProject.address };
      const otherTarget: SourceTarget = { projectId: otherProject.id, projectName: otherProject.name, city: otherProject.city, address: otherProject.address };
      const articleUrl = 'https://example.org/news/namesake-tourism';
      const hotel = 'Строительство ресторана на территории эко-отеля «Cedar Crest» в селе Кедровое.';
      const residential = `В Оскемене проверили ЖК «${otherProject.name}» по адресу ${otherProject.address}.`;
      const text = `В области развивают туристические маршруты.\n\nИз нового аэропорта планируются рейсы в Усть-Каменогорск.\n\n${hotel}\n\n${residential}`;
      const html = `<title>Усть-Каменогорск — туристические проекты</title><main><div class="article_content">${text.split('\n\n').map(paragraph => `<p>${paragraph}</p>`).join('')}</div><section class="socials">Читайте новости Усть-Каменогорска</section><div class="comments_box"><p>Мнение читателя об отелях.</p></div></main>`;
      let guid = 'namesake-tourism';
      sub.mock.method(SafeHttpClient.prototype, 'request', async (url: string): Promise<HttpResult> => ({
        access: { status: 'available', message: 'Captured identity regression', checkedAt: '2026-10-15T12:00:00Z', httpStatus: 200 },
        document: { url, requestedUrl: url, contentType: new URL(url).hostname === 'news.google.com' ? 'application/xml' : 'text/html',
          body: Buffer.from(new URL(url).hostname === 'news.google.com'
            ? `<rss><channel><item><title>Усть-Каменогорск — CEDAR CREST</title><link>${articleUrl}</link><guid>${guid}</guid><description>Кандидат поискового индекса.</description><source url="https://example.org">Городское издание</source></item></channel></rss>`
            : html), fetchedAt: '2026-10-15T12:00:00Z', status: 200, headers: {} },
      }));
      const source = (await readState({ sourceIds: ['google-news'] })).sources.find(item => item.id === 'google-news')!;
      const context = createConnectorContext(source);
      const news = getAdapter('google-news')!;
      const discovery = await news.discover({ target: hotelTarget, limit: 1 }, context);
      const fetched = await news.fetch(discovery.records[0]!, context);
      const current = await news.normalize(fetched, context);
      assert.equal(current.identity?.status, 'unrelated');
      const other = await news.normalize({ ...fetched, record: { ...fetched.record, data: { ...fetched.record.data, target: otherTarget } } }, context);
      assert.equal(other.identity?.status, 'matched');
      // Simulate the actual legacy failure: full text was seen, but the model bound an eco-hotel to a ЖК.
      const legacyText = `${text}\n\nЧитайте новости Усть-Каменогорска\n\nМнение читателя об отелях.`;
      const legacy = { ...current, text: legacyText, parserVersion: 'programmatic-news-1',
        ...contentHashes(fetched.document!.body, { text: legacyText }, { text: legacyText }),
        identity: { status: 'matched' as const, subject: { type: 'project' as const, id: hotelProject.id }, method: 'model' as const,
          evidence: [{ sourceUrl: articleUrl, locator: 'identity:p1', quote: hotel }], reasons: ['Одноимённый объект ошибочно принят за ЖК.'] } };
      const saved = await ingestSourceRecord({ normalized: legacy, document: fetched.document, target: hotelTarget, immediateAnalysis: false });
      await ingestSourceRecord({ normalized: { ...legacy, identity: other.identity }, document: fetched.document, target: otherTarget, materialId: saved.materialId, immediateAnalysis: false });
      const independentUrl = 'https://example.org/projects/cedar-independent';
      const independentDocument = { ...fetched.document!, url: independentUrl, requestedUrl: independentUrl,
        body: Buffer.from(`<main><p>ЖК «CEDAR CREST» в Оскемене по адресу ${hotelProject.address}.</p></main>`) };
      const independent = await pageAdapter.normalize({ access: { status: 'available', message: 'Independent developer source', checkedAt: fetched.document!.fetchedAt },
        record: { externalId: independentUrl, url: independentUrl, kind: 'news', data: { target: hotelTarget } }, document: independentDocument });
      const independentSaved = await ingestSourceRecord({ normalized: independent, document: independentDocument, target: hotelTarget, immediateAnalysis: false });
      const manualId = `manual-${suffix}`;
      await mutateState(state => {
        state.materials.find(item => item.id === saved.materialId)!.links.push({ id: manualId, subject: { type: 'project', id: first.id }, partIds: [], legalEntityId: null,
          basis: 'Ручная аналитическая связь, не принадлежащая источниковому сопоставлению', confirmed: true, validFrom: null, validTo: null });
        state.projects.find(item => item.id === first.id)!.materialIds.push(saved.materialId);
      }, { scope: { materialIds: [saved.materialId], projectIds: [first.id] } });
      const before = await readState({ materialIds: [saved.materialId] });
      const oldVersions = structuredClone(before.materials.find(item => item.id === saved.materialId)!.versions);
      const oldSource = (await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [saved.sourceVersionId])).rows;
      const original = await storage.get(before.sourceVersions.find(item => item.id === saved.sourceVersionId)!.storageKey!);
      // collectOnce supplies neither materialId nor recordId: rediscovery must find its owned saved capture by source key.
      const refreshed = await collectOnce({ sourceId: 'google-news', target: hotelTarget, limit: 1, immediateAnalysis: false });
      await completeSavedReadings('google-news',current.externalId);
      assert.deepEqual(refreshed.materials, [saved.materialId], 'An unrelated source capture remains retained while its automatic association is withdrawn');
      const after = await readState({ materialIds: [saved.materialId], projectIds: [hotelProject.id, otherProject.id, first.id] });
      const material = after.materials.find(item => item.id === saved.materialId)!;
      assert.equal(material.links.some(link => link.confirmed && link.subject.id === hotelProject.id), false);
      assert.equal(material.links.some(link => link.confirmed && link.subject.id === otherProject.id), true, 'The target-free parse independently re-establishes the real residential subject, never the namesake hotel');
      assert.ok(material.links.some(link => link.id === manualId && link.confirmed));
      assert.equal(after.projects.find(item => item.id === hotelProject.id)!.materialIds.includes(saved.materialId), false);
      assert.ok(after.projects.find(item => item.id === hotelProject.id)!.materialIds.includes(independentSaved.materialId), 'Independent-source claims are not withdrawn');
      for (const id of first.materialIds) assert.ok(after.projects.find(item => item.id === first.id)!.materialIds.includes(id));
      for (const version of oldVersions) assert.deepEqual(material.versions.find(item => item.id === version.id), version);
      assert.deepEqual((await getPool().query('SELECT payload FROM source_versions WHERE id=$1', [saved.sourceVersionId])).rows, oldSource);
      assert.deepEqual(await storage.get(before.sourceVersions.find(item => item.id === saved.sourceVersionId)!.storageKey!), original);
      assert.equal(Buffer.from(original).toString('utf8'), html);
      assert.equal((await getPool().query("SELECT id FROM jobs WHERE kind='analysis' AND subject_type='project' AND subject_id=$1", [hotelProject.id])).rowCount, 0, 'Material identity changes update live project risk without enqueueing a project model report');
      const rechecked = await collectOnce({ sourceId: 'google-news', target: otherTarget, limit: 1, immediateAnalysis: false });
      assert.deepEqual(rechecked.materials, [saved.materialId], 'The other project must re-establish its genuine residential evidence from current source text');
      assert.ok((await getProject(otherProject.id))!.materialIds.includes(saved.materialId));
      guid = 'new-unrelated-namesake-tourism';
      const newCandidate = await collectOnce({ sourceId: 'google-news', target: hotelTarget, limit: 1, immediateAnalysis: false });
      assert.equal(newCandidate.materials.length, 1, 'Unlinked original captures remain durably retained');
      assert.equal((await getPool().query("SELECT id FROM source_records WHERE source_id='google-news' AND external_id<>$1 AND normalized_url=$2", [current.externalId, articleUrl])).rowCount, 1,
        'A new source capture is retained privately without borrowing a target association');
    });
    await t.test('unchanged public-web bytes retain both verified target links and a real changed document withdraws the old decision', async sub => {
      const first = (await readState({ projectIds: [projectId] })).projects.find(project => project.id === projectId)!;
      const second = await createProject({ id: 'capture-regression', role: 'admin' }, {
        name: 'Коллектор Лесной Квартал', address: 'ул. Лесная, 25', regionId: first.regionId, cityId: first.cityId,
      });
      await mutateState(current => { current.sources.push(createSources().find(source => source.id === 'public-web-search')!); }, { scope: { sourceIds: ['public-web-search'] } });
      const pageUrl = 'https://example.org/projects/verified-portfolio';
      const firstText = `${first.name} в Оскемене, ${first.address}, плановый ввод 02.10.2027.`;
      const secondText = `${second.name} в Оскемене, ${second.address}, плановый ввод 15.12.2030.`;
      let body = `<title>Портфель проектов</title><main><p>${firstText}</p><p>${secondText}</p></main>`;
      sub.mock.method(SafeHttpClient.prototype, 'request', async (url: string): Promise<HttpResult> => {
        assert.equal(url, pageUrl);
        const at = '2026-10-15T12:00:00.000Z';
        return { access: { status: 'available', message: 'Synthetic actual portfolio page', checkedAt: at }, document: {
          url, requestedUrl: url, body: Buffer.from(body), contentType: 'text/html', fetchedAt: at, status: 200, headers: {},
        } };
      });
      const collect = (id: string) => collectOnce({ sourceId: 'public-web-search', projectId: id, url: pageUrl, limit: 1, immediateAnalysis: false });
      const firstResult = await collect(first.id);
      await completeSavedReadings('public-web-search');
      assert.equal(firstResult.materials.length, 1);
      const materialId = firstResult.materials[0]!;
      const original = await readState({ materialIds: [materialId] });
      const sourceVersionId = original.materials.find(material => material.id === materialId)!.versions[0]!.sourceVersionId;
      const web = getAdapter('public-web-search')!;
      const context = createConnectorContext(original.sources.find(source => source.id === 'public-web-search')!);
      const firstTarget: SourceTarget = { projectId: first.id, projectName: first.name, city: first.city, address: first.address };
      const discovery = await web.discover({ url: pageUrl, target: firstTarget, limit: 1 }, context);
      const fetched = await web.fetch(discovery.records[0]!, context);
      const legacy = await web.normalize(fetched, context);
      // The previous adapter used this scoped normalized projection as significance.
      const legacySaved = await ingestSourceRecord({ normalized: { ...legacy, significantHash: legacy.normalizedHash }, document: fetched.document, target: firstTarget, immediateAnalysis: false });
      assert.equal(legacySaved.materialId, materialId);
      assert.notEqual(legacySaved.sourceVersionId, sourceVersionId);
      for (const project of [second, first]) {
        const semanticCalls=semanticReviewMock.mock.calls.length;
        const collected = await collect(project.id);
        await completeSavedReadings('public-web-search');
        assert.equal(semanticReviewMock.mock.calls.length,semanticCalls,'Target-local dates/projection are rebuilt without repeating the full semantic reading');
        assert.deepEqual(collected.materials, [materialId]);
        for (const linked of [first, second]) assert.ok((await getProject(linked.id))!.materialIds.includes(materialId));
        const selected = await readState({ materialIds: [materialId] });
        const material = selected.materials.find(material => material.id === materialId)!;
        const current = material.versions.find(version => version.id === material.currentVersionId)!;
        const context = await analysisRepository.readAnalysisContext({ type: 'project', id: project.id });
        const reading = context.readingContexts.find(reading => reading.materialId === materialId);
        assert.ok(reading, 'An allowed full reading accompanies the selected target-local public facts');
        assert.equal(reading.text, legacy.text);
        assert.ok(reading.text.includes(firstText) && reading.text.includes(secondText));
        assert.equal(reading.materialVersionId, current.id);
        assert.equal(reading.sourceVersionId, current.sourceVersionId);
        assert.ok([sourceVersionId, legacySaved.sourceVersionId].includes(reading.sourceVersionId));
        const capture = selected.sourceVersions.find(version => version.id === reading.sourceVersionId)!;
        assert.equal(capture.rawHash, current.rawHash);
        assert.equal(capture.significantHash, current.significantHash);
        assert.equal(reading.sourceUrl, pageUrl);
        assert.equal(Buffer.from(await storage.get(capture.storageKey!)).toString('utf8'), body);
        const evidence = context.evidence.filter(fragment => fragment.materialId === materialId);
        assert.deepEqual(evidence.map(fragment => fragment.text), [current.text]);
        assert.ok(evidence.every(fragment => fragment.sourceVersionId === reading.sourceVersionId));
        const projection = JSON.parse(evidence[0]!.text) as { sourceUrl: string; dates: { kind: string; value: string }[] };
        assert.equal(projection.sourceUrl, pageUrl);
        assert.deepEqual(projection.dates.map(date => [date.kind, date.value]),
          [['planned_completion', project.id === first.id ? '2027-10-02' : '2030-12-15']]);
      }
      const unchanged = await readState({ materialIds: [materialId] });
      const captures = unchanged.sourceVersions.filter(version => version.sourceId === 'public-web-search');
      assert.equal(captures.length, 2, 'Legacy scoped hash and stable source hash remain in history, without another revision for each target');
      assert.equal(new Set(captures.map(version => version.rawHash)).size, 1);
      const beforeChange = structuredClone(unchanged.materials.find(material => material.id === materialId)!.versions);
      body = `<title>Портфель проектов</title><main><p>${secondText.replace('15.12.2030', '15.12.2031')}</p></main>`;
      const changed = await collect(second.id);
      await completeSavedReadings('public-web-search');
      assert.equal(changed.changed, 1);
      assert.equal((await getProject(first.id))!.materialIds.includes(materialId), false);
      assert.ok((await getProject(second.id))!.materialIds.includes(materialId));
      const revisedState = await readState({ materialIds: [materialId] });
      const revisedMaterial = revisedState.materials.find(material => material.id === materialId)!;
      assert.notEqual(revisedMaterial.versions.find(version => version.id === revisedMaterial.currentVersionId)!.sourceVersionId, sourceVersionId);
      for (const version of beforeChange) assert.deepEqual(revisedMaterial.versions.find(candidate => candidate.id === version.id), version);
    });
    await t.test('stored website trust is subject-scoped, current and revocable; linked social profiles remain candidates', async () => {
      const { loadTargetWebPresence } = await import('../../../packages/db/src/web-presence.js');
      const ownUrl = 'https://builder.example/projects/verified';
      const unrelated = { projectId: 'unrelated-website-subject', developerNames: [] };
      const capture = async (social: boolean) => {
        const document = { url: ownUrl, requestedUrl: ownUrl, contentType: 'text/html', fetchedAt: new Date().toISOString(),
          status: 200, headers: {}, body: Buffer.from(`<title>${target.projectName}</title><main><p>${target.projectName} в Оскемене, ул. Абая, 10.</p></main><footer>${social ? '<a href="https://t.me/verified_builder">Telegram</a>' : ''}</footer>`) };
        const normalized = await pageAdapter.normalize({ record: { externalId: ownUrl, url: ownUrl, kind: 'project', data: { target } },
          access: { status: 'available', message: 'Captured synthetic website', checkedAt: document.fetchedAt }, document },
          { permissions: { automatedCollection: true, aiUse: false, publicDisplay: false } });
        assert.equal(normalized.identity?.status, 'matched');
        return ingestSourceRecord({ normalized, document, target, regionId: 'oskemen' });
      };
      const saved = await capture(true);
      assert.deepEqual(await loadTargetWebPresence(target), { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] });
      await mutateState(current => {
        current.sources.find(source => source.id === 'developer-page')!.config.confirmedDomains = ['builder.example'];
      }, { scope: { sourceIds: ['developer-page'] } });
      const presence = await loadTargetWebPresence(target);
      assert.deepEqual(presence.domains, ['builder.example']);
      assert.deepEqual(presence.websiteUrls, [ownUrl]);
      assert.deepEqual(presence.documentIdentifiers, []);
      assert.deepEqual(presence.socialProfiles.map(profile => [profile.url, profile.status]), [['https://t.me/verified_builder', 'linked_candidate']]);
      const source = (await readState({ sourceIds: ['developer-page'] })).sources.find(candidate => candidate.id === 'developer-page')!;
      source.config = { ...source.config, domains: [], renderJavaScript: true };
      const baseContext = createConnectorContext(source);
      assert.equal(baseContext.browser, undefined, 'An unconfigured source does not get arbitrary browser navigation');
      const enriched = await withTargetWebPresence(baseContext, source, target);
      assert.equal(enriched.browser?.securityPolicy, 'public-network-only', 'Stored exact project hosts configure the dedicated page browser');
      assert.deepEqual(enriched.settings?.targetWebsiteUrls, [ownUrl]);
      assert.deepEqual(await loadTargetWebPresence(unrelated), { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] });
      await capture(false);
      assert.deepEqual(await loadTargetWebPresence(target), { domains: ['builder.example'], socialProfiles: [], websiteUrls: [ownUrl], documentIdentifiers: [] });
      await mutateState(current => {
        current.sources.find(source => source.id === 'developer-page')!.config.confirmedDomains = [];
      }, { scope: { sourceIds: ['developer-page'] } });
      assert.deepEqual(await loadTargetWebPresence(target), { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] });
      await mutateState(current => {
        current.sources.find(source => source.id === 'developer-page')!.config.confirmedDomains = ['builder.example'];
        const material = current.materials.find(material => material.id === saved.materialId)!;
        material.links = material.links.map(link => ({ ...link, confirmed: false }));
      }, { scope: { sourceIds: ['developer-page'], materialIds: [saved.materialId] } });
      assert.deepEqual(await loadTargetWebPresence(target), { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] });
    });
    await t.test('SQL scheduler repeats bounded batches within one slot, survives restart and preserves spacing and terminal roots', async () => {
      const original = (await readState({ projectIds: [projectId] })).projects.find(project => project.id === projectId)!;
      const targetIds: string[] = [];
      for (let index = 0; index < 7; index++) {
        const project = await createProject({ id: 'scheduler-regression', role: 'admin' }, {
          name: `Планировщик Квартал ${index + 1}`, address: `ул. Плановая, ${index + 1}`, regionId: original.regionId, cityId: original.cityId,
        });
        targetIds.push(project.id);
      }
      await mutateState(current => {
        for (const source of current.sources) source.enabled = source.id === 'developer-page';
        const source = current.sources.find(source => source.id === 'developer-page')!;
        source.discoveryEnabled = true;
        source.schedule.minDelayMs = 2_000;
        source.schedule.intervalHours = 24;
        source.config = { ...source.config, collectionScope: 'project', targetIds, maxTargetsPerRun: 2, targetCursor: undefined, discoveryCursors: {} };
      }, { scope: { sourceIds: ['developer-page', 'homeportal-detail', 'public-web-search', 'google-news'] } });
      const now = new Date('2033-01-15T09:00:00.000Z');
      assert.equal(await scheduleDueJobs(now), 2);
      await closeDb();
      assert.equal(await scheduleDueJobs(now), 2, 'Restart does not restore the old daily batch cap');
      const firstRoots = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND subject_id=ANY($1::text[]) ORDER BY next_run_at,id", [targetIds]);
      const terminalIds = firstRoots.rows.slice(0, 2).map(row => row.payload.id);
      await mutateState(current => {
        const cancelled = current.jobs.find(job => job.id === terminalIds[0])!;
        cancelled.status = 'cancelled'; cancelled.cancelRequested = true;
        current.jobs.find(job => job.id === terminalIds[1])!.status = 'completed';
      }, { scope: { jobIds: terminalIds } });
      assert.equal(await scheduleDueJobs(now), 2);
      assert.equal(await scheduleDueJobs(now), 1);
      assert.equal(await scheduleDueJobs(now), 0);
      const allRoots = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND subject_id=ANY($1::text[]) ORDER BY next_run_at,id", [targetIds]);
      assert.equal(allRoots.rowCount, 7);
      assert.equal(new Set(allRoots.rows.map(row => row.payload.subject?.id)).size, 7);
      const times = allRoots.rows.map(row => Date.parse(row.payload.nextRunAt));
      assert.equal(times[0], now.getTime());
      for (let index = 1; index < times.length; index++) assert.ok(times[index]! - times[index - 1]! >= 2_000);
      assert.ok(times.at(-1)! < now.getTime() + 60_000, 'A bounded batch is not spread across the entire daily slot');
      assert.equal(allRoots.rows.find(row => row.payload.id === terminalIds[0])!.payload.cancelRequested, true);
      assert.equal(allRoots.rows.find(row => row.payload.id === terminalIds[1])!.payload.status, 'completed');
    });
  } finally {
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end(); await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  }
});
