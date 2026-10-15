import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { Worker } from 'bullmq';
import Redis from 'ioredis';
import pg from 'pg';
import { requireDatabaseUrl } from '../../../packages/config/src/index.js';
import type { DurableJob, Project } from '../../../packages/domain/src/index.js';
import type { DiscoveryInput, DiscoveryResult, FetchResult, SourceRecord } from '../../../packages/connectors/src/types.js';
import { createDemoData, createRegions } from '../../../packages/domain/src/demo.js';
import { createSources } from '../../../packages/domain/src/sources.js';
import type { ResearchProgress } from '../../../packages/db/src/research-requests.js';

const execute = promisify(execFile);

/** Captured source responses; real adapters' normalization, PostgreSQL, storage, queue delivery and coordinator. */
test('admin research without a preexisting project persists first native material before other sources and analyses it immediately; target budgets resume their cursor', { skip: process.env.SAQ_COLLECTOR_INTEGRATION !== '1', timeout: 120_000 }, async t => {
  const environment = { ...process.env };
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `saq_research_${suffix}`;
  const redisName = `saq-research-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), 'saq-research-'));
  const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
  let databaseCreated = false; let redisCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  let closeQueues: (() => Promise<void>) | undefined;
  let connection: Redis | undefined; let collectorClaim: Worker | undefined; let analysisClaim: Worker | undefined;
  try {
    await admin.connect(); await admin.query(`CREATE DATABASE ${databaseName}`); databaseCreated = true;
    const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.href; process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
    await execute('docker', ['run', '--detach', '--rm', '--name', redisName, '--publish', '127.0.0.1::6379', 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no']);
    redisCreated = true;
    const port = (await execute('docker', ['inspect', '--format', '{{(index (index .NetworkSettings.Ports "6379/tcp") 0).HostPort}}', redisName])).stdout.trim();
    assert.match(port, /^\d+$/); process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    // These imports intentionally test the module-loading boundary: storage captures STORAGE_DIR once, after isolation.
    const { migrate } = await import('../../../packages/db/src/migrate.js');
    const { getPool, closeDatabase: closeDb } = await import('../../../packages/db/src/client.js');
    const { mutateState, readState } = await import('../../../packages/db/src/state.js');
    const { closeQueues: closeQueueConnections, createJobInState, dispatchPendingJobs, getQueue } = await import('../../../packages/db/src/queue.js');
    const { createResearchRequest, readResearchRequest } = await import('../../../packages/db/src/research-requests.js');
    const { getAdapter } = await import('../../../packages/connectors/src/index.js');
    const { runCollectionJob, enqueueCollection, scheduleDueJobs } = await import('./worker.js');
    closeDatabase = closeDb; closeQueues = closeQueueConnections;
    await migrate();
    connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    await connection.ping();
    const { reconcileResearchRequest } = await import('./research-requests.js');
    const { storage } = await import('../../../packages/db/src/storage.js');
    collectorClaim = new Worker(getQueue('collector').name, undefined, { connection, autorun: false });
    analysisClaim = new Worker(getQueue('analysis').name, undefined, { connection, autorun: false });
    await mutateState(state => {
      state.regions.push(...createRegions());
      for (const source of createSources().filter(source => ['homeportal-search', 'developer-page'].includes(source.id))) {
        source.enabled = true; source.discoveryEnabled = true;
        source.schedule.minDelayMs = 0; source.schedule.maxRequestsPerRun = 12;
        if (source.id === 'developer-page') source.config = { ...source.config, searchable: true, automatedCollection: true, aiUse: false, domains: ['example.org'], seedUrls: ['https://example.org/project'], publicDisplay: true, renderJavaScript: false };
        state.sources.push(source);
      }
    }, { forceDatabase: true });
    assert.equal((await getPool().query('SELECT id FROM projects')).rowCount, 0);
    const background = await mutateState(state => createJobInState(state, { kind: 'discovery', key: 'old-fifo-work', sourceId: 'developer-page', regionId: 'oskemen' }), { scope: {} });
    await getQueue('collector').add('discovery', { jobId: background.id }, { jobId: background.id });
    const name = 'Неподготовленная Набережная 728';
    const accepted = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, knownFacts: 'Непроверенный адрес: ул. Выдуманная, 999; БИН 999999999999', website: 'https://example.org/project' });
    assert.equal(accepted.statusUrl, `/api/admin/research/${accepted.id}`);
    const before = await readResearchRequest(accepted.id);
    assert.equal(before?.status, 'queued'); assert.equal(before?.materialCount, 0); assert.equal(before?.firstResultAt, null);
    const pending = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [before!.projectId])).rows[0]!.payload;
    assert.equal(pending.name, name); assert.equal(pending.address, ''); assert.equal(pending.identityStatus, 'needs_review');
    assert.deepEqual(pending.participants, []); assert.deepEqual(pending.sourceUrls, []); assert.equal(pending.companyId, null);
    assert.equal(JSON.stringify(pending).includes('Выдуманная'), false);
    await assert.rejects(createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name, cityId: 'almaty' }), /мониторинг выключен/);
    await assert.rejects(createResearchRequest({ id: 'analyst', role: 'analyst' }, { name }), /администратора/);
    await dispatchPendingJobs();
    const rootDelivery = await collectorClaim.getNextJob('research-root-claim');
    assert.equal(rootDelivery?.id, accepted.id, 'interactive intake must be claimed ahead of older FIFO background work');
    await rootDelivery!.moveToCompleted(await runCollectionJob(accepted.id), 'research-root-claim', false);
    const children = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [accepted.id])).rows.map(row => row.payload);
    assert.equal(children.length, 2);
    const nativeJob = children.find(job => job.sourceId === 'homeportal-search')!;
    const slowJob = children.find(job => job.sourceId === 'developer-page')!;
    assert.equal(slowJob.status, 'waiting'); assert.equal(slowJob.stage, 'waiting-native');
    const nativeDelivery = await collectorClaim.getNextJob('research-native-claim');
    assert.equal(nativeDelivery?.id, nativeJob.id, 'native discovery must also beat the still-unclaimed legacy sweep');
    const native = getAdapter('homeportal-search')!;
    const url = 'https://homeportal.kz/ru/projects/872812';
    const payload = { success: true, data: { basicData: { name, address: 'ул. Источниковая, 28', city: { id: 73, name: 'Оскемен' } }, apartmentData: [{ spot_number: 'Дом А' }], companyData: { developerData: { name: 'ТОО Источниковый Застройщик', bin: '123456789012' } } } };
    t.mock.method(native, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
      assert.equal(input.target?.projectName, payload.data.basicData.name); assert.equal(input.target?.address, undefined); assert.deepEqual(input.target?.bins, []);
      return { access: { status: 'available', message: 'Captured native response', checkedAt: new Date().toISOString() }, records: [{ externalId: '872812', url, title: payload.data.basicData.name, kind: 'project' }], coverage: { complete: false, description: 'Captured native response', limitations: [] } };
    });
    t.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ access: { status: 'available', message: 'Captured native card', checkedAt: new Date().toISOString() }, record,
      document: { body: new TextEncoder().encode(JSON.stringify(payload)), url: 'https://api.homeportal.kz/api/v1/objects-detail/872812', requestedUrl: 'https://api.homeportal.kz/api/v1/objects-detail/872812', contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }));
    const startedAt = Date.now();
    await nativeDelivery!.moveToCompleted(await runCollectionJob(nativeJob.id), 'research-native-claim', false);
    const partial = await readResearchRequest(accepted.id);
    assert.equal(partial?.status, 'collecting'); assert.equal(partial?.materialCount, 1); assert.ok(partial?.firstResultAt);
    assert.ok(Date.parse(partial!.firstResultAt!) >= startedAt);
    assert.equal(partial?.sources.find(source => source.id === 'developer-page')?.status, 'queued');
    assert.equal(partial?.sources.find(source => source.id === 'homeportal-search')?.count, 1);
    assert.equal(partial?.materials[0]?.association, 'confirmed'); assert.match(partial?.materials[0]?.excerpt ?? '', /Источниковая/);
    const materials = await getPool().query<{ material_id: string; project_id: string; storage_key: string }>('SELECT r.material_id,r.project_id,v.storage_key FROM source_records r JOIN source_versions v ON v.source_record_id=r.id WHERE r.source_id=$1', ['homeportal-search']);
    assert.equal(materials.rowCount, 1); assert.equal(materials.rows[0]!.material_id, partial!.materials[0]!.id); assert.ok(materials.rows[0]!.storage_key);
    const savedProject = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [partial!.projectId])).rows[0]!.payload;
    assert.equal(savedProject.identityStatus, 'confirmed'); assert.equal(savedProject.address, 'ул. Источниковая, 28');
    assert.deepEqual(savedProject.parts.map(part => part.name), ['Дом А']);
    assert.deepEqual(savedProject.participants.map(person => person.bin), ['123456789012']);
    const analysis = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE kind='analysis' AND subject_type='material' AND subject_id=$1", [partial!.materials[0]!.id])).rows.map(row => row.payload);
    assert.equal(analysis.length, 1); assert.equal(analysis[0]!.status, 'queued'); assert.ok(Date.parse(analysis[0]!.nextRunAt) <= Date.now());
    assert.equal(analysis[0]!.payload.critical, true); assert.equal(analysis[0]!.payload.researchRequestId, accepted.id);
    await dispatchPendingJobs();
    const analysisDelivery = await analysisClaim.getNextJob('research-analysis-claim');
    assert.equal(analysisDelivery?.id, analysis[0]!.id, 'material analysis is claimable now, not delayed to the nightly window');
    await analysisDelivery!.moveToCompleted({ deliveryObserved: true }, 'research-analysis-claim', false);
    const resumed = await readResearchRequest(accepted.id);
    assert.deepEqual(resumed?.materials, partial?.materials); assert.equal(resumed?.firstResultAt, partial?.firstResultAt);
    await runCollectionJob(nativeJob.id); // Finished source delivery is idempotent.
    assert.equal((await readResearchRequest(accepted.id))?.materialCount, 1);

    await t.test('source-backed native ID reuses the same real object even after its actual source name changes', async st => {
      const renamed = `${name} новое имя`;
      st.mock.method(native, 'discover', async (): Promise<DiscoveryResult> => ({ access: { status: 'available', message: 'Captured renamed source object', checkedAt: new Date().toISOString() },
        records: [{ externalId: '872812', url, title: renamed, kind: 'project' }], coverage: { complete: false, description: 'Captured source rename', limitations: [] } }));
      st.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ access: { status: 'available', message: 'Captured renamed source object', checkedAt: new Date().toISOString() }, record,
        document: { body: new TextEncoder().encode(JSON.stringify({ ...payload, data: { ...payload.data, basicData: { ...payload.data.basicData, name: renamed } } })), url: 'https://api.homeportal.kz/api/v1/objects-detail/872812', requestedUrl: url, contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }));
      const second = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: renamed });
      await runCollectionJob(second.id);
      const job = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='homeportal-search' AND payload->'payload'->>'researchRequestId'=$1", [second.id])).rows[0]!.payload;
      await runCollectionJob(job.id);
      const detail = await readResearchRequest(second.id);
      assert.equal(detail?.projectId, partial?.projectId);
      assert.equal((await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [detail!.projectId])).rows[0]!.payload.name, renamed);
      const roots = await getPool().query<{ payload: Project }>("SELECT payload FROM projects WHERE id<>$1", [partial!.projectId]);
      assert.ok(roots.rows.some(row => row.payload.redirectedTo === partial!.projectId));
      payload.data.basicData.name = renamed;
    });

    await t.test('admin history resumes every bounded page instead of permanently dropping results after the first four', async st => {
      await mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = false; }, { scope: { sourceIds: ['homeportal-search'] } });
      try {
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: 'Неподготовленный Архивный Берег' });
        await runCollectionJob(request.id);
        const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rows[0]!.payload;
        const page = getAdapter('developer-page')!;
        const cursors: (string | undefined)[] = [];
        st.mock.method(page, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
          cursors.push(input.cursor);
          const start = input.cursor === 'archive-page-3' ? 8 : input.cursor === 'archive-page-2' ? 4 : 0;
          return { access: { status: 'available', message: 'Captured archive page', checkedAt: new Date().toISOString() },
            records: Array.from({ length: start === 8 ? 2 : 4 }, (_, offset) => ({ externalId: `https://example.org/archive/${request.id}/${start + offset}`, url: `https://example.org/archive/${request.id}/${start + offset}`, kind: 'document' as const })),
            ...(start < 8 ? { nextCursor: start === 0 ? 'archive-page-2' : 'archive-page-3' } : {}), coverage: { complete: false, description: 'Captured archive history', limitations: [] } };
        });
        st.mock.method(page, 'fetch', async (record: SourceRecord): Promise<FetchResult> => {
          const index = Number(record.url.split('/').at(-1));
          return { access: { status: 'available', message: 'Captured archive article', checkedAt: new Date().toISOString() }, record,
            document: { body: new TextEncoder().encode(`<html><h1>Архивная публикация ${index}</h1><article>ЖК Неподготовленный Архивный Берег в Оскемене. Цена от ${500000 + index} тенге за м2.</article></html>`),
              url: record.url, requestedUrl: record.url, contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
        });
        await runCollectionJob(child.id);
        const first = await readResearchRequest(request.id);
        assert.equal(first?.materialCount, 4); assert.ok(first?.firstResultAt);
        assert.equal(first?.status, 'collecting'); assert.deepEqual(cursors, [undefined]);
        assert.equal((await getPool().query('SELECT status FROM jobs WHERE id=$1', [child.id])).rows[0]!.status, 'queued');
        await runCollectionJob(child.id); // Fresh durable reads, as after a worker restart.
        assert.equal((await readResearchRequest(request.id))?.materialCount, 8);
        await runCollectionJob(child.id);
        const last = await readResearchRequest(request.id);
        assert.deepEqual(cursors, [undefined, 'archive-page-2', 'archive-page-3']);
        assert.equal(last?.materialCount, 10); assert.equal(last?.firstResultAt, first?.firstResultAt);
        assert.equal(last?.sources[0]?.status, 'completed'); assert.equal(last?.sources[0]?.count, 10);
        assert.equal((await getPool().query("SELECT id FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rowCount, 1);
      } finally {
        await mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.discoveryEnabled = true; }, { scope: { sourceIds: ['homeportal-search'] } });
      }
    });

    await t.test('native uniqueness is decided across all resumed pages, never from the first saved candidate', async st => {
      for (const duplicate of [false, true]) await st.test(duplicate ? 'two exact source objects stay separate candidates' : 'one exact object is promoted only after the final page', async pageTest => {
        const requestedName = duplicate ? 'Новый Двойной Берег 882' : 'Новый Единственный Берег 881';
        const base = duplicate ? 882000 : 881000;
        const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: requestedName });
        await runCollectionJob(request.id);
        const child = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='homeportal-search' AND payload->'payload'->>'researchRequestId'=$1", [request.id])).rows[0]!.payload;
        const cursors: (string | undefined)[] = [];
        pageTest.mock.method(native, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
          cursors.push(input.cursor);
          return { access: { status: 'available', message: 'Captured paginated native search', checkedAt: new Date().toISOString() },
            records: input.cursor ? duplicate ? [{ externalId: String(base + 9), url: `https://homeportal.kz/ru/projects/${base + 9}`, title: requestedName, kind: 'project' }] : []
              : Array.from({ length: 8 }, (_, index) => ({ externalId: String(base + index + 1), url: `https://homeportal.kz/ru/projects/${base + index + 1}`, title: index === 0 ? requestedName : `Похожий объект ${base + index + 1}`, kind: 'project' as const })),
            ...(input.cursor ? {} : { nextCursor: 'native-last-page' }), coverage: { complete: false, description: 'Captured native pagination', limitations: [] } };
        });
        pageTest.mock.method(native, 'fetch', async (record: SourceRecord): Promise<FetchResult> => ({ access: { status: 'available', message: 'Captured native card', checkedAt: new Date().toISOString() }, record,
          document: { body: new TextEncoder().encode(JSON.stringify({ success: true, data: { basicData: { name: record.title, address: `ул. Источниковая, ${record.externalId}`, city: { id: 73, name: 'Оскемен' } } } })),
            url: `https://api.homeportal.kz/api/v1/objects-detail/${record.externalId}`, requestedUrl: record.url, contentType: 'application/json', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }));
        await runCollectionJob(child.id);
        const first = await readResearchRequest(request.id);
        assert.equal(first?.materialCount, 8); assert.ok(first?.firstResultAt); assert.ok(first?.materials.every(material => material.association === 'candidate'));
        assert.equal((await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [first!.projectId])).rows[0]!.payload.identityStatus, 'needs_review');
        assert.deepEqual(cursors, [undefined]);
        await runCollectionJob(child.id);
        const last = await readResearchRequest(request.id);
        assert.deepEqual(cursors, [undefined, 'native-last-page']); assert.equal(last?.firstResultAt, first?.firstResultAt);
        const project = (await getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [last!.projectId])).rows[0]!.payload;
        assert.equal(project.identityStatus, duplicate ? 'needs_review' : 'confirmed');
        assert.equal(last?.materials.filter(material => material.association === 'confirmed').length, duplicate ? 0 : 1);
        if (duplicate) { assert.equal(project.address, ''); assert.equal(last?.materialCount, 9); }
        else { assert.equal(project.address, `ул. Источниковая, ${base + 1}`); assert.equal(last?.materialCount, 8); }
      });
    });

    await t.test('public web research admits only source-side candidates and revalidates canonical identity', async st => {
      const source = createSources().find(source => source.id === 'public-web-search')!;
      source.enabled = true; source.discoveryEnabled = true; source.schedule.minDelayMs = 0;
      source.config = { ...source.config, automatedCollection: true, aiUse: false };
      await mutateState(state => { state.sources.push(source); }, { scope: {} });
      try {
        for(const sample of [
          {id:'plausible index but unrelated fetched document',identity:'unrelated',title:'Шкода Јети — Википедија',text:'Шкода Јети се произведува во Оскемен, Казахстан. Ова е автомобил.'},
          {id:'genuinely ambiguous same-name document',identity:'ambiguous',title:'Riverside',text:'Riverside — жилой комплекс. Город и точный адрес не указаны.'},
          {id:'relevant fetched project document',identity:'matched',title:'Riverside',text:'Riverside в Оскемене — жилой комплекс. Цена от 650000 тенге за м2.'},
        ])await st.test(sample.id,async caseTest=>{
          const request=await createResearchRequest({id:'integration-admin',role:'admin'},{name:'Riverside',cityId:'oskemen'});
          await runCollectionJob(request.id);
          assert.equal((await readResearchRequest(request.id))!.projectUrl,null,'A submitted name is not yet a publicly confirmed project');
          const child=(await getPool().query<{payload:DurableJob}>("SELECT payload FROM jobs WHERE source_id=$1 AND payload->'payload'->>'researchRequestId'=$2 AND payload->'payload'->>'operation'='research-source'",[source.id,request.id])).rows[0]!.payload;
          const articleUrl=sample.identity==='unrelated'
            ? 'https://mk.wikipedia.org/wiki/%D0%A8%D0%BA%D0%BE%D0%B4%D0%B0_%D0%88%D0%B5%D1%82%D0%B8'
            : `https://example.org/research/${request.id}`;
          const html=`<html><title>${sample.title}</title><main>${sample.text}</main></html>`;
          const web=getAdapter(source.adapterId)!;
          const discover=web.discover.bind(web);const fetch=web.fetch.bind(web);
          const requests:string[]=[];
          const http={async request(url:string){
            requests.push(url);
            const host=new URL(url).hostname;
            const lite=host==='lite.duckduckgo.com';const index=host==='www.bing.com';
            assert.ok(lite||index||url===articleUrl,'The fixture cannot issue unplanned network requests');
            const body=lite?'<html><body><div class="no-results">No results found</div></body></html>'
              :index?`<rss version="2.0"><channel><title>Search</title><item><title>Riverside в Оскемене</title><link>${articleUrl}</link><description>Riverside в Оскемене. INDEX_ONLY_FORECAST</description></item></channel></rss>`:html;
            const fetchedAt=new Date().toISOString();
            return {access:{status:'available' as const,message:'Captured index or actual document',checkedAt:fetchedAt,httpStatus:200},
              document:{body:new TextEncoder().encode(body),url,requestedUrl:url,contentType:index?'text/xml':'text/html',fetchedAt,status:200,headers:{}}};
          }};
          caseTest.mock.method(web,'discover',async(input:DiscoveryInput={})=>{
            assert.equal(input.target?.projectName,'Riverside');assert.equal(input.target?.city,'Оскемен');assert.deepEqual(input.target?.bins,[]);
            return discover(input,{http,settings:{maxQueries:1}});
          });
          caseTest.mock.method(web,'fetch',async(record:SourceRecord)=>fetch(record,{http}));
          await runCollectionJob(child.id);
          const detail=await readResearchRequest(request.id);
          const sourceResult=detail!.sources.find(item=>item.id===source.id)!;
          assert.equal(detail!.projectUrl,sample.identity==='matched'?`/projects/${detail!.projectId}`:null,'A fetched source can establish the project without a Homeportal listing; an ambiguous or unrelated page cannot');
          assert.equal(requests.filter(url=>url===articleUrl).length,1,'Identity is checked against an actually fetched document');
          const rows=await getPool().query<{project_id:string|null;material_id:string}>('SELECT project_id,material_id FROM source_records WHERE source_id=$1 AND normalized_url=$2',[source.id,articleUrl]);
          if(sample.identity==='unrelated'){
            assert.equal(rows.rowCount,0);assert.equal((await getPool().query('SELECT id FROM materials WHERE url=$1',[articleUrl])).rowCount,0);
            assert.equal(detail?.materialCount,0);assert.deepEqual(detail?.materials,[]);assert.equal(detail?.firstResultAt,null);assert.equal(detail?.reportUrl,null);
            assert.equal(sourceResult.status,'no_results');assert.equal(sourceResult.count,0);assert.equal(sourceResult.error,undefined);
            const sourceJob=(await readState({jobIds:[child.id]})).jobs.find(job=>job.id===child.id)!;
            assert.equal(sourceJob.status,'completed');
          }else{
            assert.equal(rows.rowCount,1);assert.equal(rows.rows[0]!.project_id,sample.identity==='matched'?detail!.projectId:null);
            assert.equal(detail?.materialCount,1);assert.ok(detail?.firstResultAt);assert.equal(sourceResult.status,'completed');assert.equal(sourceResult.count,1);
            const material=detail!.materials[0]!;
            assert.equal(material.title,sample.title);assert.equal(material.association,sample.identity==='matched'?'confirmed':'candidate');
            const versions=await getPool().query<{storage_key:string}>('SELECT v.storage_key FROM source_versions v JOIN source_records r ON r.id=v.source_record_id WHERE r.material_id=$1',[material.id]);
            assert.equal(new TextDecoder().decode(await storage.get(versions.rows[0]!.storage_key)),html,'Capture provenance retains the actual page, not its plausible index text');
            const identity=await getPool().query<{status:string}>("SELECT payload->'metadata'->'identityChecks'->$1->>'status' AS status FROM materials WHERE id=$2",[`project:${detail!.projectId}`,material.id]);
            assert.equal(identity.rows[0]!.status,sample.identity);
            if(sample.identity==='ambiguous')await caseTest.test('historical request visibility uses only a valid current per-target unrelated decision',async()=>{
              const stored=(await readState({materialIds:[material.id]})).materials.find(item=>item.id===material.id)!;
              const originalMetadata=structuredClone(stored.metadata);
              const hash=stored.versions.find(version=>version.id===stored.currentVersionId)!.significantHash;
              const key=`project:${detail!.projectId}`;
              const unrelated={status:'unrelated',subject:null,method:'programmatic',evidence:[],reasons:['Captured legacy source decision']};
              // Isolated legacy metadata fixtures: never delete records or rewrite captured versions.
              try{
                for(const variant of [
                  {name:'current unrelated',hash,checks:{[key]:unrelated},count:0},
                  {name:'current ambiguous',hash,checks:{[key]:{...unrelated,status:'ambiguous'}},count:1},
                  {name:'stale unrelated',hash:'0'.repeat(64),checks:{[key]:unrelated},count:1},
                  {name:'unknown target decision',hash,checks:{source:unrelated},count:1},
                  {name:'malformed unrelated decision',hash,checks:{[key]:{status:'unrelated'}},count:1},
                ]){
                  await mutateState(state=>{
                    const current=state.materials.find(item=>item.id===material.id)!;
                    current.metadata={...current.metadata,identityContentHash:variant.hash,identityChecks:variant.checks};
                  },{scope:{materialIds:[material.id]}});
                  const projected=(await readResearchRequest(request.id))!;
                  assert.equal(projected.materialCount,variant.count,variant.name);
                  assert.equal(projected.materials.length,variant.count,variant.name);
                  assert.equal(projected.sources.find(item=>item.id===source.id)!.count,variant.count,variant.name);
                  assert.equal(projected.sources.find(item=>item.id===source.id)!.status,variant.count?'completed':'no_results',variant.name);
                  if(variant.count)assert.equal(projected.materials[0]!.association,'candidate',variant.name);
                  assert.equal((await getPool().query('SELECT id FROM materials WHERE id=$1',[material.id])).rowCount,1,'Projection does not delete historical evidence');
                }
              }finally{
                await mutateState(state=>{state.materials.find(item=>item.id===material.id)!.metadata=originalMetadata;},{scope:{materialIds:[material.id]}});
              }
            });
          }
        });
        for (const race of ['fetch', 'commit'] as const) await st.test(race, async raceTest => {
          const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: payload.data.basicData.name });
          const pendingId = (await readResearchRequest(request.id))!.projectId!;
          await runCollectionJob(request.id);
          const jobs = (await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [request.id])).rows.map(row => row.payload);
          const webJob = jobs.find(job => job.sourceId === source.id)!;
          const nativeJob = jobs.find(job => job.sourceId === 'homeportal-search')!;
          const web = getAdapter(source.adapterId)!;
          const articleUrl = `https://example.org/${race}/${request.id}`;
          const html = `<html><h1>${payload.data.basicData.name}</h1><article>ЖК ${payload.data.basicData.name} в Оскемене, адрес: ул. Источниковая, 28. Цена от 650000 тенге за м2.</article></html>`;
          let reached!: () => void; let release!: () => void;
          const checkpoint = new Promise<void>(resolve => { reached = resolve; });
          const resume = new Promise<void>(resolve => { release = resolve; });
          let fetches = 0;
          raceTest.mock.method(web, 'discover', async (): Promise<DiscoveryResult> => ({ access: { status: 'available', message: 'Captured web index', checkedAt: new Date().toISOString() },
            records: [{ externalId: articleUrl, url: articleUrl, kind: 'news' }], coverage: { complete: false, description: 'Captured web discovery', limitations: [] } }));
          raceTest.mock.method(web, 'fetch', async (record: SourceRecord): Promise<FetchResult> => {
            fetches++;
            const target = record.data?.target;
            assert.ok(target && typeof target === 'object' && 'projectId' in target);
            assert.equal(target.projectId, pendingId);
            if (race === 'fetch') { reached(); await resume; }
            return { access: { status: 'available', message: 'Captured actual publisher HTML', checkedAt: new Date().toISOString() }, record,
              document: { body: new TextEncoder().encode(html), url: articleUrl, requestedUrl: articleUrl, contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} } };
          });
          if (race === 'commit') {
            const put = storage.put.bind(storage); let blocked = false;
            raceTest.mock.method(storage, 'put', async (bytes: Uint8Array, visibility: 'private' | 'public') => {
              if (!blocked && visibility === 'private' && new TextDecoder().decode(bytes) === html) { blocked = true; reached(); await resume; }
              return put(bytes, visibility);
            });
          }
          const collecting = runCollectionJob(webJob.id);
          await Promise.race([checkpoint, collecting.then(() => { throw new Error('Source finished before the intended identity-race checkpoint'); })]);
          try {
            await runCollectionJob(nativeJob.id);
            assert.equal((await readResearchRequest(request.id))!.projectId, partial!.projectId);
          } finally { release(); await collecting; }
          const detail = await readResearchRequest(request.id);
          const saved = detail!.materials.find(material => material.url === articleUrl)!;
          assert.equal(saved.association, 'confirmed'); assert.equal(fetches, 1, 'redirect correction reuses captured bytes, never refetches or retries generically');
          assert.equal((await getPool().query("SELECT id FROM material_links WHERE material_id=$1 AND subject_type='project' AND subject_id=$2 AND confirmed", [saved.id, pendingId])).rowCount, 0);
          assert.equal((await getPool().query("SELECT id FROM material_links WHERE material_id=$1 AND subject_type='project' AND subject_id=$2 AND confirmed", [saved.id, partial!.projectId])).rowCount, 1);
        });
      } finally {
        await mutateState(state => { const current = state.sources.find(item => item.id === source.id)!; current.enabled = false; current.discoveryEnabled = false; }, { scope: { sourceIds: [source.id] } });
      }
    });

    await t.test('final coordinator surfaces superseded replacement failure, not a prior overlapping report', async () => {
      const request = await createResearchRequest({ id: 'integration-admin', role: 'admin' }, { name: payload.data.basicData.name });
      const nativeMaterial = (await getPool().query<{ id: string }>('SELECT material_id AS id FROM source_records WHERE source_id=$1 AND external_id=$2', ['homeportal-search', '872812'])).rows[0]!.id;
      const addedMaterial = (await getPool().query<{ id: string }>("SELECT material_id AS id FROM source_records WHERE source_id='public-web-search' ORDER BY first_seen_at DESC LIMIT 1")).rows[0]!.id;
      // Captured final analysis states: the original was superseded after an additional genuine ingestion.
      await mutateState(state => {
        const root = state.jobs.find(job => job.id === request.id)!;
        root.payload.projectId = partial!.projectId;
        state.projects.find(project => project.id === root.subject!.id)!.redirectedTo = partial!.projectId;
        const project = state.projects.find(project => project.id === partial!.projectId)!;
        const nativeVersion = state.materials.find(material => material.id === nativeMaterial)!.versions.at(-1)!;
        const report = structuredClone(createDemoData().projects[0]!.report.report!);
        report.id = randomUUID(); report.dataset = 'production'; report.authoredFixture = false; report.subject = { type: 'project', id: project.id }; report.body.subject = report.subject;
        report.inputVersionIds = [nativeVersion.sourceVersionId]; report.body.source_versions = report.inputVersionIds;
        report.publishedAt = '2025-01-01T00:00:00.000Z';
        state.reportArchive.push(report); project.report = { status: 'ready', lastError: null, report, history: [{ id: report.id, version: report.version, publishedAt: report.publishedAt }] };
        const aggregate = createJobInState(state, { kind: 'analysis', key: `captured-superseded-${request.id}`, subject: report.subject, payload: { critical: true, researchRequestId: request.id } });
        const replacement = createJobInState(state, { kind: 'analysis', key: `captured-replacement-${request.id}`, subject: report.subject, payload: { critical: true, researchRequestId: request.id } });
        aggregate.status = 'completed'; aggregate.result = { status: 'superseded', reportId: report.id }; aggregate.payload.supersededByJobId = replacement.id;
        replacement.status = 'failed'; replacement.error = 'Captured provider failure after the newly collected source';
        root.status = 'waiting'; root.result = { status: 'analysing', firstResultAt: root.createdAt, finishedAt: null, planned: true, expanded: true,
          materialIds: [nativeMaterial, addedMaterial], aggregateJobId: aggregate.id } satisfies ResearchProgress;
      }, { scope: { jobIds: [request.id], projectIds: [partial!.projectId!], materialIds: [nativeMaterial, addedMaterial] } });
      await reconcileResearchRequest(request.id);
      const detail = await readResearchRequest(request.id);
      assert.equal(detail?.status, 'partial'); assert.ok(detail?.finishedAt);
      assert.equal(detail?.reportUrl, null); assert.match(detail?.error ?? '', /provider failure/);
      assert.equal(detail?.materialCount, 2);
    });

    await t.test('targeted discovery resumes unfinished source+target cursor on the next scheduled bounded run', async () => {
      await mutateState(state => { state.sources.find(source => source.id === 'developer-page')!.schedule.maxRequestsPerRun = 2; }, { scope: { sourceIds: ['developer-page'] } });
      const page = getAdapter('developer-page')!;
      const cursors: (string | undefined)[] = [];
      t.mock.method(page, 'discover', async (input: DiscoveryInput = {}): Promise<DiscoveryResult> => {
        cursors.push(input.cursor);
        return { access: { status: 'available', message: 'Captured bounded pages', checkedAt: new Date().toISOString() },
          records: (input.cursor ? ['last'] : ['first', 'second']).map(id => ({ externalId: `https://example.org/${id}`, url: `https://example.org/${id}`, kind: 'news' as const })),
          ...(input.cursor ? {} : { nextCursor: 'resume-page-2' }), coverage: { complete: false, description: 'Captured pagination', limitations: [] } };
      });
      const now = new Date();
      const first = await enqueueCollection({ projectId: partial!.projectId!, sourceIds: ['developer-page'], limit: 2 }, now);
      await runCollectionJob(first.jobs[0]!.id);
      const afterFirst = await readState({ sourceIds: ['developer-page'], jobIds: [first.jobs[0]!.id] });
      assert.deepEqual(afterFirst.sources.find(source => source.id === 'developer-page')!.config.discoveryCursors, { [`project:${partial!.projectId}`]: 'resume-page-2' });
      const pageJobs = await getPool().query("SELECT id FROM jobs WHERE kind='discovery' AND payload->'payload'->>'cursor'='resume-page-2'");
      assert.equal(pageJobs.rowCount, 0, 'budget exhaustion must persist the cursor without creating an over-budget child');
      await scheduleDueJobs(new Date(now.getTime() + 25 * 3_600_000));
      const scheduled = await getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE source_id='developer-page' AND kind='discovery' AND subject_id=$1 AND payload->'payload'->>'cursor'='resume-page-2'", [partial!.projectId]);
      assert.equal(scheduled.rowCount, 1);
      const laterJob = scheduled.rows[0]!.payload;
      assert.equal(laterJob.payload.cursor, 'resume-page-2');
      assert.equal(laterJob.payload.limit, 2); assert.equal(laterJob.payload.remaining, 2);
      await runCollectionJob(laterJob.id);
      assert.deepEqual(cursors, [undefined, 'resume-page-2']);
      const afterLast = await readState({ sourceIds: ['developer-page'] });
      assert.deepEqual(afterLast.sources.find(source => source.id === 'developer-page')!.config.discoveryCursors, {});
    });
  } finally {
    await collectorClaim?.close(); await analysisClaim?.close(); await connection?.quit();
    await closeQueues?.(); await closeDatabase?.();
    if (redisCreated) await execute('docker', ['stop', redisName]);
    if (databaseCreated) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end(); await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
  }
});
