import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server';
import { requireDatabaseUrl } from '../../config/src/index.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import type { Company, Dataset, MaterialLink, Participation, Project } from '../../domain/src/index.js';
import type { RelationshipGraph } from './relationship-graph.js';

interface TestKey { id: string; handle: string; privateKey: KeyObject; cose: Uint8Array<ArrayBuffer> }
interface RegistrationOptions { challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }
interface AuthenticationOptions { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }
interface HttpRoute { GET?: (request: Request) => Promise<Response>; POST?: (request: Request) => Promise<Response> }
function registration(key: TestKey, challenge: string, origin: string): RegistrationResponseJSON {
  const length = Buffer.alloc(2); length.writeUInt16BE(Buffer.from(key.id, 'base64url').length);
  const authData = Buffer.concat([createHash('sha256').update(new URL(origin).hostname).digest(), Buffer.from([0x5d]), Buffer.alloc(4), Buffer.alloc(16), length, Buffer.from(key.id, 'base64url'), key.cose]);
  const attestation = isoCBOR.encode(new Map<string, string | Uint8Array<ArrayBuffer> | Map<string, never>>([['fmt', 'none'], ['attStmt', new Map<string, never>()], ['authData', authData]]));
  return { id: key.id, rawId: key.id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false })).toString('base64url'), attestationObject: Buffer.from(attestation).toString('base64url'), transports: ['internal'] } };
}
function authentication(key: TestKey, challenge: string, origin: string): AuthenticationResponseJSON {
  const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
  const counter = Buffer.alloc(4); counter.writeUInt32BE(1);
  const authData = Buffer.concat([createHash('sha256').update(new URL(origin).hostname).digest(), Buffer.from([0x1d]), counter]);
  return { id: key.id, rawId: key.id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: client.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: sign('sha256', Buffer.concat([authData, createHash('sha256').update(client).digest()]), key.privateKey).toString('base64url'), userHandle: key.handle } };
}
function company(id: string, bin: string, dataset: Dataset = 'production', synthetic = false): Company {
  const legalEntityId = `${id}-legal`;
  return { id, name: `Искусственная компания ${id}`, formerNames: [], description: '', legalEntities: [{ id: legalEntityId, bin, name: `Искусственное юрлицо ${id}`, formerNames: [], registrationEvents: [], dataset }], relations: [{ legalEntityId, role: 'Отдельный юридический профиль', validFrom: null, validTo: null, basis: 'Изолированная проверка', evidenceIds: [], confirmed: true }], projectIds: [], projects: [], timeline: [], materialIds: [], metrics: [], report: { status: 'missing', lastError: null, report: null, history: [] }, synthetic, dataset };
}
function document(sourceId: string, externalId: string, url: string, text: string): NormalizedSourceRecord {
  const hash = createHash('sha256').update(text).digest('hex');
  return { sourceId, externalId, url, title: 'Одинаковый заголовок искусственного документа', kind: 'document', fetchedAt: new Date().toISOString(), rawHash: hash, normalizedHash: hash, significantHash: hash, parserVersion: 'relationship-graph-fixture-1', text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: `page:1:text:0-${text.length}` }] }], extractionStatus: 'ready', dates: [], participants: [], geometries: [], provenance: [], metadata: { publicDisplayPermitted: true, aiUsePermitted: false }, warnings: [] };
}
function link(id: string, type: 'project' | 'company', subjectId: string, confirmed = true): MaterialLink {
  return { id, subject: { type, id: subjectId }, confirmed, partIds: [], legalEntityId: null, basis: 'Изолированная проверка фактических прикреплений', validFrom: null, validTo: null };
}

/** Opt-in, synthetic SQL fixture only; real WebAuthn, real route, real loopback HTTP consumer. No collection root. */
test('global graph preserves visibility, exact role provenance and shared-publication identity through the authorized HTTP consumer',
  { skip: process.env.SAQ_RELATIONSHIP_GRAPH_INTEGRATION !== '1', timeout: 90_000 }, async t => {
    const originalEnvironment = { ...process.env };
    const baseUrl = requireDatabaseUrl();
    assert.ok(process.env.SAQ_GRAPH_TEST_BASE_DATABASE, 'Explicit source-database preflight is required');
    assert.equal(new URL(baseUrl).pathname, `/${process.env.SAQ_GRAPH_TEST_BASE_DATABASE}`);
    const databaseName = `saq_graph_test_${randomUUID().replaceAll('-', '')}`;
    assert.match(databaseName, /^saq_graph_test_[a-f0-9]{32}$/u);
    const directory = await mkdtemp(join(tmpdir(), 'saq-graph-test-')); await chmod(directory, 0o700);
    const preflight = new pg.Client({ connectionString: baseUrl, options: '-c default_transaction_read_only=on' });
    const admin = new pg.Client({ connectionString: baseUrl });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    const routes: Record<string, HttpRoute> = {};
    const server = createServer(async (incoming, outgoing) => {
      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) for (const item of Array.isArray(value) ? value : value ? [value] : []) headers.append(key, item);
        const path = incoming.url ?? '/'; const route = routes[new URL(path, 'http://localhost').pathname];
        const handler = incoming.method === 'POST' ? route?.POST : incoming.method === 'GET' ? route?.GET : undefined;
        if (!handler) { outgoing.writeHead(404); outgoing.end(); return; }
        const body: Buffer[] = []; for await (const chunk of incoming) body.push(Buffer.from(chunk));
        const response = await handler(new Request(`http://127.0.0.1${path}`, { method: incoming.method, headers, ...(incoming.method === 'POST' ? { body: Buffer.concat(body) } : {}) }));
        outgoing.statusCode = response.status;
        for (const [key, value] of response.headers) if (key !== 'set-cookie') outgoing.setHeader(key, value);
        if (response.headers.getSetCookie().length) outgoing.setHeader('set-cookie', response.headers.getSetCookie());
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch { outgoing.writeHead(500); outgoing.end('Owned graph HTTP harness failure'); }
    });
    let hook: { deregister(): void } | undefined;
    let blockedNetworkCalls = 0;
    let receipt: Record<string, unknown> | undefined;
    const originalFetch = globalThis.fetch;
    try {
      await preflight.connect();
      const sourceIdentity = (await preflight.query("SELECT current_database() AS name,current_schema() AS schema,current_setting('default_transaction_read_only') AS readonly,to_regclass('public.projects') AS project_schema")).rows[0];
      assert.equal(sourceIdentity.name, process.env.SAQ_GRAPH_TEST_BASE_DATABASE); assert.equal(sourceIdentity.schema, 'public'); assert.equal(sourceIdentity.readonly, 'on'); assert.ok(sourceIdentity.project_schema);
      await preflight.end();
      await admin.connect(); await admin.query(`CREATE DATABASE ${databaseName}`); created = true;
      const ownUrl = new URL(baseUrl); ownUrl.pathname = `/${databaseName}`;
      const ownedPreflight = new pg.Client({ connectionString: ownUrl.href, options: '-c default_transaction_read_only=on' });
      await ownedPreflight.connect();
      try { const identity = (await ownedPreflight.query('SELECT current_database() AS name,current_schema() AS schema')).rows[0]; assert.equal(identity.name, databaseName); assert.equal(identity.schema, 'public'); }
      finally { await ownedPreflight.end(); }
      const listening = Promise.withResolvers<void>(); server.listen(0, '127.0.0.1', listening.resolve); await listening.promise;
      const address = server.address(); assert.ok(address && typeof address !== 'string');
      const origin = `http://localhost:${address.port}`, adminOrigin = 'https://graph-admin.example.test';
      // Before the first application/DB import: no working auth, storage, cache or source environment can escape into this fixture.
      Object.assign(process.env, { DATABASE_URL: ownUrl.href, DEMO_MODE: 'false', STORAGE_DIR: join(directory, 'storage'), INTERNAL_DB_PATH: join(directory, 'auth', 'internal.sqlite'), APP_ORIGIN: origin, ADMIN_ORIGIN: adminOrigin, XDG_CACHE_HOME: join(directory, 'cache'), XDG_DATA_HOME: join(directory, 'data'), XDG_CONFIG_HOME: join(directory, 'config') });
      delete process.env.REDIS_URL; delete process.env.ADMIN_ADDITIONAL_ORIGINS;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== `http://127.0.0.1:${address.port}`) { blockedNetworkCalls++; throw new Error('Graph fixture forbids source/model requests'); }
        return originalFetch(input, init);
      }) as typeof fetch;
      hook = registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(specifier, specifier === 'server-only' ? { ...context, conditions: [...context.conditions, 'react-server'] } : context); } });
      // These tests intentionally exercise the module-loading boundary: static DB/storage imports would capture the source environment before owned isolation.
      const { migrate } = await import('./migrate.js');
      const { getPool, closeDatabase: close } = await import('./client.js'); closeDatabase = close;
      const { mutateState } = await import('./state.js');
      const { createProject, DataError } = await import('./service.js');
      const { ingestSourceRecord } = await import('./ingest.js');
      const { readRelationshipGraph } = await import('./relationship-graph.js');
      const { setDemoVisibility } = await import('./demo-visibility.js');
      const { initializeInternalStore, withInternalStore } = await import('./internal-store.js');
      await migrate();
      const identity = (await getPool().query("SELECT current_database() AS name,to_regclass('public.projects') AS project_schema")).rows[0];
      assert.equal(identity.name, databaseName); assert.ok(identity.project_schema);
      assert.equal(new URL(process.env.DATABASE_URL!).pathname, `/${databaseName}`);
      initializeInternalStore(process.env.INTERNAL_DB_PATH!);
      const routeModules = await Promise.all([
        import('../../../apps/web/app/api/relationship-graph/route.js'), import('../../../apps/web/app/api/auth/registration/options/route.js'),
        import('../../../apps/web/app/api/auth/registration/verify/route.js'), import('../../../apps/web/app/api/auth/authentication/options/route.js'),
        import('../../../apps/web/app/api/auth/authentication/verify/route.js'), import('../../../apps/web/app/api/auth/session/route.js'),
        import('../../../apps/web/app/api/admin/access/invitations/route.js'),
      ]);
      ['/api/relationship-graph', '/api/auth/registration/options', '/api/auth/registration/verify', '/api/auth/authentication/options', '/api/auth/authentication/verify', '/api/auth/session', '/api/admin/access/invitations'].forEach((path, index) => { routes[path] = routeModules[index]!; });
      // The native HTTP client preserves virtual-host authority exactly, as the ordinary reverse proxy does.
      const send = (path: string, body?: unknown, cookie = '', requestOrigin = origin): Promise<Response> => {
        const { promise, resolve, reject } = Promise.withResolvers<Response>();
        const request = httpRequest({ hostname: '127.0.0.1', port: address.port, path, method: body === undefined ? 'GET' : 'POST',
          headers: { host: new URL(requestOrigin).host, origin: requestOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', cookie } }, incoming => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) for (const item of Array.isArray(value) ? value : value ? [value] : []) headers.append(key, item);
          const chunks: Buffer[] = [];
          incoming.on('data', chunk => chunks.push(Buffer.from(chunk)));
          incoming.once('error', reject);
          incoming.once('end', () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers })));
        });
        request.once('error', reject);
        request.end(body === undefined ? undefined : JSON.stringify(body));
        return promise;
      };
      const cookiePair = (response: Response, suffix: 'session' | 'challenge') => { const value = response.headers.getSetCookie().find(cookie => cookie.startsWith(`saq_${suffix}=`) || cookie.startsWith(`__Host-saq_${suffix}=`)); assert.ok(value); return value.split(';', 1)[0]!; };
      const enroll = async (requestOrigin: string, token: string) => {
        const response = await send('/api/auth/registration/options', { token }, '', requestOrigin); assert.equal(response.status, 200);
        const options = await response.json() as RegistrationOptions;
        const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }); const jwk = publicKey.export({ format: 'jwk' });
        const key: TestKey = { id: randomBytes(32).toString('base64url'), handle: options.options.user.id, privateKey, cose: isoCBOR.encode(new Map<number, number | Uint8Array<ArrayBuffer>>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]])) };
        const verified = await send('/api/auth/registration/verify', { challengeId: options.challengeId, label: 'Owned graph fixture ES256 key', response: registration(key, options.options.challenge, requestOrigin) }, cookiePair(response, 'challenge'), requestOrigin);
        assert.equal(verified.status, 200); return { key, cookie: cookiePair(verified, 'session') };
      };
      const bootstrap = withInternalStore(store => store.createOperatorInvitation({ purpose: 'bootstrap', id: 'graph-admin', name: 'Graph fixture admin', email: 'graph-admin@example.test' }));
      const owner = await enroll(adminOrigin, bootstrap.token);
      const ownerSession = await (await send('/api/auth/session', undefined, owner.cookie, adminOrigin)).json();
      const issued = await send('/api/admin/access/invitations', { name: 'Graph fixture analyst', email: 'graph-analyst@example.test', role: 'analyst', csrf: ownerSession.identity.csrf }, owner.cookie, adminOrigin); assert.equal(issued.status, 200);
      const invitation = await issued.json(); const analyst = await enroll(origin, new URLSearchParams(new URL(invitation.invitationURL).hash.slice(1)).get('token')!);
      const loginResponse = await send('/api/auth/authentication/options', {}); assert.equal(loginResponse.status, 200);
      const login = await loginResponse.json() as AuthenticationOptions;
      const loggedIn = await send('/api/auth/authentication/verify', { challengeId: login.challengeId, response: authentication(analyst.key, login.options.challenge, origin) }, cookiePair(loginResponse, 'challenge')); assert.equal(loggedIn.status, 200);
      const analystCookie = cookiePair(loggedIn, 'session');
      assert.equal((await (await send('/api/auth/session', undefined, analystCookie)).json()).identity.role, 'analyst');
      const actor = { id: 'graph-fixture-analyst', role: 'analyst' as const };
      const a = company('graph-company-a', '000000000001'), b = company('graph-company-b', '000000000002'), assignment = company('graph-company-assignment', '000000000003');
      const hiddenCompany = company('graph-hidden-company', '000000000004'), orphan = company('graph-unattached-company', '000000000005');
      const crossLegal = company('graph-cross-legal', '000000000006'); crossLegal.legalEntities[0]!.dataset = 'demo';
      const unconfirmed = company('graph-unconfirmed-identity', '000000000007'); unconfirmed.legalEntities = []; unconfirmed.relations[0]!.legalEntityId = a.legalEntities[0]!.id; unconfirmed.relations[0]!.confirmed = false;
      const demoAlias = company('graph-demo-alias', '000000000008', 'demo', true); demoAlias.legalEntities = []; demoAlias.relations[0]!.legalEntityId = a.legalEntities[0]!.id;
      await mutateState(state => { state.regions.push(...createRegions()); state.sources.push(...createSources().filter(source => ['official-page', 'public-web-search', 'project-documents'].includes(source.id)).map(source => ({ ...source, coverage: [], config: { ...source.config, aiUse: false } }))); state.companies.push(a, b, assignment, hiddenCompany, orphan, crossLegal, unconfirmed, demoAlias); }, { forceDatabase: true });
      const makeProject = (name: string, companyId?: string) => createProject(actor, { name: `Искусственный ${name}`, address: 'Искусственный адрес графа', regionId: 'vko', cityId: 'oskemen', companyId, reason: 'Изолированная проверка readonly графа' });
      const first = await makeProject('ЖК А', a.id), second = await makeProject('ЖК Б', a.id), isolated = await makeProject('ЖК без роли', assignment.id);
      const hidden = await makeProject('закрытый ЖК', hiddenCompany.id), archived = await makeProject('архивный ЖК'), redirected = await makeProject('объединённый ЖК'), draft = await makeProject('черновой ЖК'), history = await makeProject('завершённый ЖК');
      const firstCapture = await ingestSourceRecord({ normalized: document('official-page', 'shared-first', 'https://example.test/shared?utm_source=first#capture', 'GRAPH_PRIVATE_BODY_CANARY old capture'), projectId: first.id, immediateAnalysis: false });
      const oldEvidence = (await getPool().query<{ id: string; material_version_id: string }>('SELECT id,material_version_id FROM evidence_fragments WHERE source_version_id=$1 ORDER BY id', [firstCapture.sourceVersionId])).rows[0]!; assert.ok(oldEvidence);
      const currentCapture = await ingestSourceRecord({ normalized: document('official-page', 'shared-first', 'https://example.test/shared?utm_source=first#capture', 'GRAPH_PRIVATE_BODY_CANARY current capture'), projectId: first.id, immediateAnalysis: false });
      assert.equal(currentCapture.materialId, firstCapture.materialId); assert.notEqual(currentCapture.sourceVersionId, firstCapture.sourceVersionId);
      const duplicate = await ingestSourceRecord({ normalized: document('public-web-search', 'shared-duplicate', 'https://example.test/shared?utm_source=duplicate', 'GRAPH_PRIVATE_BODY_CANARY adapter capture'), immediateAnalysis: false });
      const sameBytes = await ingestSourceRecord({ normalized: document('project-documents', 'shared-bytes', 'https://example.test/shared-copy', 'GRAPH_PRIVATE_BODY_CANARY current capture'), immediateAnalysis: false });
      const sameTitle = await ingestSourceRecord({ normalized: document('official-page', 'different-publication', 'https://example.test/different', 'GRAPH_PRIVATE_BODY_CANARY different publication'), immediateAnalysis: false });
      const ownBuilderPair = await ingestSourceRecord({ normalized: document('official-page', 'builder-pair', 'https://example.test/pair', 'GRAPH_PRIVATE_BODY_CANARY two destinations'), immediateAnalysis: false });
      const hiddenThird = await ingestSourceRecord({ normalized: document('official-page', 'hidden-third', 'https://example.test/hidden-third?api_key=GRAPH_URL_SECRET_CANARY', 'GRAPH_PRIVATE_BODY_CANARY hidden destination'), immediateAnalysis: false });
      const repost = await ingestSourceRecord({ normalized: document('official-page', 'explicit-repost', 'https://example.test/repost', 'GRAPH_PRIVATE_BODY_CANARY explicit repost'), immediateAnalysis: false });
      const participation = (id: string, project: Project, owner: Company, role: Participation['role'], confirmed = true): Participation => ({ id, projectId: project.id, legalEntityId: owner.legalEntities[0]!.id, legalEntityName: owner.legalEntities[0]!.name, bin: owner.legalEntities[0]!.bin, role, partIds: [], validFrom: '2026-01-01', validTo: null, evidenceIds: [oldEvidence.id], basis: 'Искусственная строка проверки источника', confirmed });
      await mutateState(state => {
        const firstProject = state.projects.find(project => project.id === first.id)!; const secondProject = state.projects.find(project => project.id === second.id)!;
        firstProject.parts.push({ id: 'graph-part-a', name: 'Искусственное здание 1', stage: 'construction', deadlines: [], bases: [], geometries: [] });
        const firstRole = participation('graph-role-developer', first, a, 'developer'); firstRole.partIds = ['graph-part-a'];
        firstProject.participants.push(firstRole, participation('graph-role-authorized', first, b, 'authorized_company'), participation('graph-role-unconfirmed', first, b, 'customer', false), participation('graph-role-cross-dataset', first, crossLegal, 'technical_supervisor'));
        secondProject.participants.push(participation('graph-role-contractor', second, a, 'general_contractor'));
        for (const project of state.projects) project.identityStatus = 'confirmed';
        state.projects.find(project => project.id === archived.id)!.archivedAt = new Date().toISOString();
        state.projects.find(project => project.id === redirected.id)!.redirectedTo = first.id;
        state.projects.find(project => project.id === draft.id)!.identityStatus = 'draft';
        state.projects.find(project => project.id === history.id)!.stage = 'commissioned';
        const city = state.regions.find(region => region.id === 'oskemen')!;
        state.regions.push({ ...city, id: 'graph-disabled-city', name: 'Искусственный закрытый город', publicEnabled: false });
        state.projects.find(project => project.id === hidden.id)!.cityId = 'graph-disabled-city';
        const material = (id: string) => state.materials.find(item => item.id === id)!;
        material(firstCapture.materialId).links = [link('graph-shared-project', 'project', first.id), link('graph-shared-company-a', 'company', a.id)];
        material(duplicate.materialId).links = [link('graph-duplicate-company-b', 'company', b.id)];
        material(sameBytes.materialId).links = [link('graph-bytes-company-b', 'company', b.id)];
        material(sameTitle.materialId).links = [link('graph-other-project', 'project', second.id), link('graph-other-a', 'company', a.id), link('graph-other-b', 'company', b.id)];
        const pairAgain = link('graph-pair-project-again', 'project', first.id); pairAgain.partIds = ['graph-part-a']; pairAgain.legalEntityId = a.legalEntities[0]!.id;
        material(ownBuilderPair.materialId).links = [link('graph-pair-project', 'project', first.id), pairAgain, link('graph-pair-company', 'company', a.id), link('graph-pair-unconfirmed', 'company', b.id, false)];
        material(hiddenThird.materialId).links = [link('graph-hidden-first', 'project', first.id), link('graph-hidden-a', 'company', a.id), link('graph-hidden-company', 'company', hiddenCompany.id)];
        material(repost.materialId).originalPublicationId = firstCapture.materialId; material(repost.materialId).links = [link('graph-repost-b', 'company', b.id)];
      }, { forceDatabase: true });
      const demoCompany = company('graph-demo-company', '000000000009', 'demo', true);
      const demoProject: Project = { ...isolated, id: 'graph-demo-project', name: 'Искусственный демо-ЖК', dataset: 'demo', synthetic: true, identityStatus: 'confirmed', companyId: demoCompany.id, companyName: demoCompany.name, parts: [], participants: [] };
      await mutateState(state => { state.companies.push(demoCompany); state.projects.push(demoProject); }, { dataset: 'demo', forceDatabase: true });
      await setDemoVisibility(false);
      const fingerprint = async () => {
        const result: Record<string, string> = {};
        for (const table of ['projects', 'companies', 'materials', 'material_versions', 'source_records', 'source_versions', 'material_links', 'participations', 'brand_relations', 'jobs']) result[table] = (await getPool().query<{ hash: string }>(`SELECT md5(COALESCE(string_agg(row_to_json(t)::text,'' ORDER BY t.id),'')) AS hash FROM ${table} t`)).rows[0]!.hash;
        return result;
      };
      const readonly = async (enabled: boolean) => { assert.match(databaseName, /^saq_graph_test_[a-f0-9]{32}$/u); await admin.query(`ALTER DATABASE ${databaseName} ${enabled ? "SET default_transaction_read_only=on" : 'RESET default_transaction_read_only'}`); await close(); };
      const before = await fingerprint(); await readonly(true);
      assert.equal((await getPool().query("SELECT current_setting('default_transaction_read_only') AS readonly")).rows[0].readonly, 'on');
      const read = async (query = ''): Promise<RelationshipGraph> => { const response = await send(`/api/relationship-graph${query}`, undefined, analystCookie); assert.equal(response.status, 200, await response.clone().text()); assert.equal(response.headers.get('cache-control'), 'private, no-store'); return response.json() as Promise<RelationshipGraph>; };
      let acceptedGraph: RelationshipGraph | undefined;
      const checks: string[] = [];
      await t.test('anonymous, forged cookie and unauthorized direct service access fail closed', async () => {
        for (const cookie of ['', `saq_session=${randomBytes(32).toString('base64url')}`]) { const response = await send('/api/relationship-graph?includeSharedMaterials=true', undefined, cookie); assert.equal(response.status, 401); assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.deepEqual(Object.keys(await response.json()), ['error']); }
        await assert.rejects(readRelationshipGraph(undefined as never), error => error instanceof DataError && error.status === 403);
        checks.push('staff session and anonymous denial');
      });
      await t.test('global consumer keeps one shared company, precise roles, scoped evidence and real saved assignment', async () => {
        const graph = await read('?dataset=demo'); acceptedGraph = graph;
        assert.equal(graph.dataset, 'production'); assert.equal(graph.counts.projects, 3); assert.equal(graph.counts.participations, 3); assert.equal(graph.counts.projectAssignments, 3);
        assert.equal(graph.nodes.filter(node => node.id === `company:${a.id}`).length, 1);
        const roleEdges = graph.edges.filter(edge => edge.kind === 'participation');
        assert.deepEqual(roleEdges.filter(edge => edge.to === `company:${a.id}`).map(edge => [edge.from, edge.role]).sort(), [[`project:${first.id}`, 'developer'], [`project:${second.id}`, 'general_contractor']].sort());
        assert.equal(roleEdges.some(edge => ['graph-role-cross-dataset', 'graph-role-unconfirmed'].includes(edge.participationId)), false);
        assert.equal(roleEdges.some(edge => edge.to === `company:${demoAlias.id}` || edge.to === `company:${unconfirmed.id}`), false);
        const developer = roleEdges.find(edge => edge.participationId === 'graph-role-developer')!;
        assert.deepEqual(developer.partIds, ['graph-part-a']); assert.equal(developer.validFrom, '2026-01-01');
        assert.deepEqual(developer.sources, [{ evidenceId: oldEvidence.id, materialId: firstCapture.materialId, materialVersionId: oldEvidence.material_version_id, sourceVersionId: firstCapture.sourceVersionId }]);
        assert.notEqual(developer.sources[0]!.sourceVersionId, currentCapture.sourceVersionId, 'Historical evidence is not rebound to the current capture');
        const savedAssignments = graph.edges.filter(edge => edge.kind === 'project_company');
        assert.deepEqual(savedAssignments.map(edge => [edge.from, edge.to]).sort(), [[`project:${first.id}`, `company:${a.id}`], [`project:${second.id}`, `company:${a.id}`], [`project:${isolated.id}`, `company:${assignment.id}`]].sort());
        for (const edge of savedAssignments) { assert.equal('role' in edge, false); assert.deepEqual(edge.provenance, { projectId: edge.from.slice('project:'.length), field: 'companyId' }); }
        assert.ok(graph.nodes.some(node => node.id === `company:${orphan.id}`));
        for (const excluded of [hidden.id, archived.id, redirected.id, draft.id, history.id, demoProject.id]) assert.equal(graph.nodes.some(node => node.id === `project:${excluded}`), false);
        assert.equal(graph.nodes.some(node => node.id === `company:${hiddenCompany.id}`), false);
        assert.equal(graph.nodes.some(node => node.kind === 'material'), false);
        const ids = new Set(graph.nodes.map(node => node.id)); assert.equal(ids.size, graph.nodes.length); for (const edge of graph.edges) { assert.ok(ids.has(edge.from)); assert.ok(ids.has(edge.to)); }
        checks.push('global roles, visibility, scoped historical provenance and saved assignment');
      });
      await t.test('canonical URL, exact bytes and saved repost identity collapse publications, not equal titles or versions', async () => {
        const graph = await read('?includeSharedMaterials=true'); acceptedGraph = graph;
        const materials = graph.nodes.filter(node => node.kind === 'material'); assert.equal(materials.length, 2); assert.equal(graph.counts.sharedPublications, 2);
        const shared = materials.find(node => node.sources.some(source => source.materialId === firstCapture.materialId))!;
        assert.deepEqual(shared.sources.map(source => source.materialId).sort(), [firstCapture.materialId, duplicate.materialId, sameBytes.materialId, repost.materialId].sort());
        assert.equal(shared.destinationCount, 3); assert.equal(shared.sources.filter(source => source.materialId === firstCapture.materialId).length, 1);
        assert.equal(shared.sources.find(source => source.materialId === firstCapture.materialId)!.sourceVersionId, currentCapture.sourceVersionId);
        assert.equal(materials[0]!.name, materials[1]!.name, 'Equal titles remain distinct publications');
        for (const excluded of [ownBuilderPair.materialId, hiddenThird.materialId]) assert.equal(materials.some(node => node.sources.some(source => source.materialId === excluded)), false);
        const targets = graph.edges.filter(edge => edge.kind === 'material_link' && edge.from === shared.id).map(edge => edge.to).sort();
        assert.deepEqual(targets, [`project:${first.id}`, `company:${a.id}`, `company:${b.id}`].sort());
        const serialized = JSON.stringify(graph); for (const forbidden of ['GRAPH_PRIVATE_BODY_CANARY', 'GRAPH_URL_SECRET_CANARY', 'storageKey', 'rawHash', 'text_content', 'metadata']) assert.equal(serialized.includes(forbidden), false);
        assert.deepEqual(await read('?includeSharedMaterials=true'), graph, 'Repeated consumer reads retain stable IDs and ordering');
        checks.push('canonical publications, exact-capture duplicates and meaningful destinations');
      });
      await t.test('ordinary search, region/history scope and demo visibility stay authoritative', async () => {
        assert.equal((await read(`?q=${encodeURIComponent('ЖК А')}`)).counts.projects, 1);
        assert.equal((await read('?cityId=graph-disabled-city')).nodes.length, 0);
        assert.equal((await read('?stage=commissioned')).nodes.filter(node => node.kind === 'project').length, 1);
        assert.equal((await read('?includeHistory=true')).counts.projects, 4);
        const scoped = await read('?regionId=vko'); assert.equal(scoped.nodes.some(node => node.id === `company:${orphan.id}`), false);
        process.env.DEMO_MODE = 'true'; const demo = await read('?includeSharedMaterials=true'); assert.equal(demo.dataset, 'demo'); assert.equal(demo.nodes.length, 0); process.env.DEMO_MODE = 'false';
        checks.push('catalogue filters, history and hidden demo dataset');
      });
      assert.deepEqual(await fingerprint(), before, 'Authorized graph HTTP reads do not mutate saved entities, roles, versions or jobs');
      assert.equal(blockedNetworkCalls, 0);
      await readonly(false); await setDemoVisibility(true); process.env.DEMO_MODE = 'true';
      const visibleDemo = await read(); assert.ok(visibleDemo.nodes.some(node => node.id === `project:${demoProject.id}`)); assert.equal(visibleDemo.nodes.some(node => node.id === `project:${first.id}`), false); process.env.DEMO_MODE = 'false';
      await t.test('scope caps return explicit413 instead of a plausible incomplete global graph', async () => {
        await mutateState(state => { for (let index = 0; index < 200; index++) state.projects.push({ ...isolated, id: `graph-cap-${index}`, name: `Искусственный ScopeCap ${index}`, identityStatus: 'confirmed' }); }, { forceDatabase: true });
        const boundary = await read('?q=ScopeCap'); assert.equal(boundary.counts.projects, 200);
        await mutateState(state => { state.projects.push({ ...isolated, id: 'graph-cap-over', name: 'Искусственный ScopeCap overflow', identityStatus: 'confirmed' }); }, { forceDatabase: true });
        await readonly(true);
        const response = await send('/api/relationship-graph?q=ScopeCap', undefined, analystCookie); assert.equal(response.status, 413); assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.deepEqual(Object.keys(await response.json()), ['error']);
        checks.push('200-project boundary and explicit413 beyond the cap');
      });
      assert.equal(blockedNetworkCalls, 0); assert.ok(acceptedGraph);
      assert.equal(checks.length, 5, 'A failed subtest must never produce a passed receipt');
      receipt = { passed: true, checks, capturedAt: new Date().toISOString(), databaseName, sourceDatabaseReadOnlyPreflight: true, actualLoopbackHttp: true, ordinaryEs256RegistrationAndLogin: true, analystAuthorized: true, anonymousStatus: 401, capStatus: 413, projectionUnderDatabaseReadonly: true, savedRowsUnchanged: true, blockedNetworkCalls, rootsStarted: 0, workingDatabaseWrites: 0, counts: acceptedGraph.counts, graph: acceptedGraph };
    } finally {
      globalThis.fetch = originalFetch;
      const stopped = Promise.withResolvers<void>(); server.close(() => stopped.resolve()); await stopped.promise;
      hook?.deregister(); await closeDatabase?.();
      if (created) { assert.match(databaseName, /^saq_graph_test_[a-f0-9]{32}$/u); await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`); }
      await admin.end(); await preflight.end().catch(() => undefined); await rm(directory, { recursive: true, force: true }); process.env = originalEnvironment;
    }
    if (receipt && process.env.SAQ_GRAPH_TEST_RECEIPT) await writeFile(process.env.SAQ_GRAPH_TEST_RECEIPT, JSON.stringify({ ...receipt, ownedFixtureRemoved: true }, null, 2));
  });
