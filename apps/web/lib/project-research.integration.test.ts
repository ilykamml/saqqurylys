import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { Worker } from 'bullmq';
import { chromium, type Browser } from 'playwright';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { krishaProjectsAdapter } from '../../../packages/connectors/src/adapters/krisha-projects.js';
import type { DiscoveryResult, DocumentByteAllowance, HttpClient, SourceTarget } from '../../../packages/connectors/src/types.js';
import { createDemoData } from '../../../packages/domain/src/demo.js';
import { createInternalAuthFixture } from '../../../packages/db/src/test-support/internal-auth-fixture.js';
import { hashAccessToken, withInternalStore } from '../../../packages/db/src/internal-store.js';
import { withRiskE2e } from '../../../packages/db/src/test-support/risk-e2e-fixture.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Authored native responses, not hand-written nativeIdentityVerified metadata.
// The ordinary parser must establish the captured catalogue/card/target binding.
async function nativeCapture(projectId: string) {
  const name = 'Fixture Archive';
  const url = 'https://krisha.kz/complex/show/ust-kamenogorsk/fixture-archive/';
  const city = { id: 224, alias: 'ust-kamenogorsk', name: 'Усть-Каменогорск', lat: 49.9838, lon: 82.5962, zoom: 10,
    hasChildren: false, hasComplexes: true, hasStreet: false, isBigCity: true, isVisible: true, type: 'city', parentId: 216, level: 3,
    osmId: 10062283, osmType: 'R', parents: [{ id: 216, name: 'Восточно-Казахстанская обл.' }] };
  const entry = { id: 90005993, key: 9005993, value: name };
  const native = { id: entry.id, name, region: city.name, address: 'Fixture address, 1', stateText: 'Строящийся', photos: [], layoutsPhotos: [], layouts: [] };
  const search = `<script>window.data = ${JSON.stringify({ search: { ids: [entry.id], store: { regionAlias: city.alias, mapComplexId: entry.key } } })};</script>
    <div class="complex-cards--search"><div class="complex-card complex-card--not-empty complex-card--with-result" data-complex-id="${entry.id}"
    data-complex-alias="ust-kamenogorsk/fixture-archive" data-name="${name}" data-complex-region="${city.name}">
    <a class="complex-card__main-block" data-complex-id="${entry.id}" href="${new URL(url).pathname}"><h2>${name}</h2></a></div></div>`;
  const card = `<html><head><link rel="canonical" href="${url}"></head><body><script>window.data = ${JSON.stringify({ complex: native })};</script>
    <div class="offer__content"><div class="complex-docs"><div class="complex-docs__title">Нет документов на ЖК</div>
    <div class="complex-docs__text">Fixture: сведения о документах отсутствуют</div></div></div></body></html>`;
  const http: HttpClient = { async request(requestUrl) {
    const parsed = new URL(requestUrl);
    assert.equal(parsed.origin, 'https://krisha.kz');
    const json = parsed.pathname === '/region/ajaxAutocomplete' ? [city] : parsed.pathname === '/complex/ajaxGetComplexesList' ? [entry] : undefined;
    assert.ok(json || parsed.pathname === '/complex/search' || requestUrl === url, 'Only the four recorded native response paths are allowed');
    const contentType = json ? 'application/json' : 'text/html';
    return { access: { status: 'available', checkedAt: new Date().toISOString(), message: 'Authored local fixture', httpStatus: 200 },
      document: { requestedUrl: requestUrl, url: requestUrl, body: new TextEncoder().encode(json ? JSON.stringify(json) : parsed.pathname === '/complex/search' ? search : card),
        contentType, fetchedAt: new Date().toISOString(), status: 200, headers: { 'content-type': contentType } } };
  } };
  const target: SourceTarget = { projectId, projectName: name, city: 'Оскемен' };
  const discovery = await krishaProjectsAdapter.discover({ target }, { http });
  assert.equal(discovery.records.length, 1);
  const fetched = await krishaProjectsAdapter.fetch(discovery.records[0]!, { http });
  assert.equal(fetched.access.status, 'available', fetched.access.message);
  assert.ok(fetched.document);
  const normalized = await krishaProjectsAdapter.normalize(fetched);
  assert.equal(normalized.metadata.nativeIdentityVerified, true);
  assert.equal(normalized.identity?.subject?.id, projectId);
  return { normalized, document: fetched.document, target };
}

test('5993: guarded browser stop/archive, retained shared history, fresh native identity, and atomic save/child cancellation', {
  skip: process.env.SAQ_PROJECT_RESEARCH_INTEGRATION !== '1', timeout: 120_000,
}, async t => {
  await withRiskE2e('project_control', ['krisha-projects', 'developer-page'], async fixture => {
    t.mock.method(fixture.SafeHttpClient.prototype, 'request', async () => { throw new Error('External HTTP is forbidden in the project-control fixture'); });
    await fixture.mutateState(state => {
      for (const source of state.sources) {
        source.enabled = source.id === 'krisha-projects'; source.discoveryEnabled = true;
        source.config.automatedCollection = true; source.config.aiUse = false;
        if (source.id === 'krisha-projects') source.config.regionalDiscovery = true;
      }
    }, { forceDatabase: true });
    const hook = registerHooks({ resolve(specifier, context, next) {
      return next(specifier, specifier === 'server-only' ? { ...context, conditions: [...context.conditions, 'react-server'] } : context);
    } });
    const [{ POST: adminPost }, { POST: researchPost }, authApi, { isAdminHost }, { ProjectResearchControls }, { ingestSourceRecord }, { prepareResearchNormalized }, { SignalDetails }, { dictionary }] = await Promise.all([
      import('../app/api/admin/[action]/route.js'), import('../app/api/research/route.js'), import('./auth.js'), import('./host-policy.js'),
      import('../components/project-research-controls.js'), import('../../../packages/db/src/ingest.js'), import('../../collector/src/research-requests.js'),
      import('../components/signal-details.js'), import('./i18n.js'),
    ]);
    let serverFailure: unknown;
    const stylesheet = await readFile(new URL('../app/globals.css', import.meta.url), 'utf8');
    const server = createServer(async (incoming, outgoing) => {
      try {
        const requestHeaders = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined) requestHeaders.set(key, Array.isArray(value) ? value.join(', ') : value);
        const requestUrl = `http://${incoming.headers.host}${incoming.url}`;
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const request = new Request(requestUrl, { method: incoming.method, headers: requestHeaders,
          ...(chunks.length ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}) });
        const path = new URL(requestUrl).pathname;
        const action = /^\/api\/admin\/(project-stop|project-archive)$/.exec(path)?.[1];
        let response: Response;
        if (request.method === 'POST' && action) response = await adminPost(request, { params: Promise.resolve({ action }) });
        else if (request.method === 'POST' && path === '/api/research') response = await researchPost(request);
        else if (request.method === 'GET' && path.startsWith('/projects/')) {
          const actor = await authApi.readRequestSession(request);
          const project = actor ? await fixture.getProject(decodeURIComponent(path.slice('/projects/'.length)), { readingActor: actor }) : null;
          response = !actor ? new Response('Unauthorized', { status: 401 }) : !project ? new Response('Not found', { status: 404 }) :
            new Response(`<!doctype html><html><head><style>${stylesheet}</style></head><body>${renderToStaticMarkup(createElement('main', { id: 'main', className: 'project-page' },
              createElement('h1', null, project.name), createElement(ProjectResearchControls, {
                canManage: actor.role === 'admin' && isAdminHost(request.headers), csrf: actor.csrf, projectId: project.id,
                archived: !!project.archivedAt, stopping: project.collectionStopping === true, returnTo: path, lang: 'ru', materialUrl: '/work/materials',
              })))}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        } else response = new Response('Not found', { status: 404 });
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) { serverFailure = error; outgoing.writeHead(500); outgoing.end('Isolated fixture failed'); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const origin = `http://localhost:${address.port}`, publicOrigin = `http://127.0.0.1:${address.port}`;
    delete process.env.ADMIN_ADDITIONAL_ORIGINS;
    const auth = createInternalAuthFixture(process.env.STORAGE_DIR!, { origin, publicOrigin });
    const actor = { id: auth.userId, role: 'admin' as const };
    const queue = fixture.queue.getQueue('collector');
    let worker: Worker | undefined;
    let browser: Browser | undefined;
    const released = latch(), entered = latch();
    let sourceRun: Promise<unknown> | undefined;
    // tsx preserves this repository's classic JSX transform; Next supplies its own runtime.
    const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
    Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
    try {
      const demo = createDemoData();
      for (const lang of ['ru', 'kz'] as const) {
        const signal = demo.signals[0]!;
        const markup = renderToStaticMarkup(createElement(SignalDetails, { signal, version: signal.versions[0]!, materials: demo.materials, lang }));
        assert.equal('signalDisclaimer' in dictionary(lang), false);
        assert.doesNotMatch(markup, /Подтверждение сигнала — решение|Автоматическая отправка государственным органам/u);
        await writeFile(`.omp/research/fin-morning-5960/signal-details-6118-${lang}.html`, markup, { mode: 0o600 });
      }
      worker = new Worker(queue.name, undefined, { connection: queue.opts.connection!, prefix: queue.opts.prefix, autorun: false, lockDuration: 120_000 });
      browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
      const submit = async (name: string) => {
        const response = await fetch(`${origin}/api/research`, { method: 'POST', headers: { origin, cookie: auth.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ name, cityId: 'oskemen', csrf: auth.csrf }) });
        const body = await response.json();
        assert.equal(response.status, 202, JSON.stringify(body));
        return body as { id: string; projectId: string; projectUrl: string };
      };
      const accepted = await submit('Fixture Archive');
      const token = randomUUID();
      const rootDelivery = await worker.getNextJob(token); assert.equal(rootDelivery?.id, accepted.id);
      await rootDelivery!.moveToCompleted(await fixture.runCollectionJob(accepted.id), token, false);
      const sourceDelivery = await worker.getNextJob(token); assert.ok(sourceDelivery);
      const sourceJobId = sourceDelivery.id!;
      const capture = await nativeCapture(accepted.projectId);
      await prepareResearchNormalized(capture.normalized, { requestId: accepted.id, sourceJobId, regionId: 'oskemen', target: capture.target });
      const retained = await ingestSourceRecord({ ...capture, projectId: accepted.projectId, regionId: 'oskemen', research: { requestId: accepted.id, sourceJobId } });
      const discoveryMock = t.mock.method(krishaProjectsAdapter, 'discover', async () => {
        entered.resolve(); await released.promise;
        return { records: [], coverage: { complete: false, description: 'Only recorded local fixture results', limitations: ['No external acquisition'] },
          access: { status: 'available', message: 'Local fixture completed after operator cancellation', checkedAt: new Date().toISOString() } } satisfies DiscoveryResult;
      });
      sourceRun = fixture.runCollectionJob(sourceJobId, t.signal);
      // This is a real running handler, paused at its recorded acquisition boundary.
      await Promise.race([entered.promise, sourceRun.then(() => assert.fail('The real source handler must reach its paused acquisition'))]);
      const other = await fixture.createResearchRequest(actor, { name: 'Other independent fixture', cityId: 'oskemen' });
      const company = createDemoData().companies[0]!;
      Object.assign(company, { id: `company-${randomUUID()}`, dataset: 'production', synthetic: false, legalEntities: [], relations: [], projects: [], projectIds: [], materialIds: [],
        report: { status: 'missing', lastError: null, report: null, history: [] }, risk: null, score: null, zone: null });
      const jobs = await fixture.mutateState(state => {
        state.companies.push(company);
        const project = state.projects.find(project => project.id === accepted.projectId)!;
        project.companyId = company.id; project.companyName = company.name;
        const material = state.materials.find(material => material.id === retained.materialId)!;
        const link = material.links.find(link => link.subject.type === 'project' && link.subject.id === project.id)!;
        assert.ok(link);
        material.links.push({ ...structuredClone(link), subject: { type: 'project', id: other.projectId }, confirmed: false });
        const own = fixture.queue.createJobInState(state, { kind: 'fetch', key: randomUUID(), sourceId: 'krisha-projects', subject: { type: 'project', id: project.id },
          payload: { researchRequestId: accepted.id, researchSourceJobId: sourceJobId } });
        const sharedCompany = fixture.queue.createJobInState(state, { kind: 'analysis', key: randomUUID(), subject: { type: 'company', id: company.id }, payload: { researchRequestId: accepted.id } });
        const sharedMaterial = fixture.queue.createJobInState(state, { kind: 'analysis', key: randomUUID(), subject: { type: 'material', id: material.id }, payload: { researchRequestId: accepted.id } });
        const sharedRequests = fixture.queue.createJobInState(state, { kind: 'extract', key: randomUUID(), subject: { type: 'material', id: material.id }, payload: { researchRequestId: accepted.id, researchRequestIds: [accepted.id, other.id] } });
        return { own, untouched: [sharedCompany, sharedMaterial, sharedRequests, state.jobs.find(job => job.id === other.id)!] };
      }, { scope: { projectIds: [accepted.projectId, other.projectId], materialIds: [retained.materialId], jobIds: [other.id] } });
      await queue.add('fixture-pending', { jobId: jobs.own.id }, { jobId: jobs.own.id });
      const beforeUntouched = jobs.untouched.map(job => structuredClone(job));
      const projectPath = `/projects/${accepted.projectId}`;
      const form = (csrf = auth!.csrf) => new URLSearchParams({ projectId: accepted.projectId, reason: '5993 isolated operator acceptance', csrf, returnTo: projectPath, lang: 'ru' });
      const post = (headers: Record<string, string>, csrf?: string, base = origin) => fetch(`${base}/api/admin/project-stop`, {
        method: 'POST', redirect: 'manual', headers: { origin: base, ...headers }, body: form(csrf),
      });
      assert.equal((await post({})).status, 401);
      assert.equal((await post({ cookie: auth.cookie }, 'wrong-csrf')).status, 403);
      assert.equal((await post({ cookie: auth.cookie, origin: 'https://foreign.example.test' })).status, 403);
      assert.equal((await post({ cookie: auth.cookie }, auth.csrf, publicOrigin)).status, 404);
      await assert.rejects(fixture.service.controlProjectResearch({ id: 'fixture-analyst', role: 'analyst' }, { projectId: accepted.projectId, action: 'stop', reason: 'Must not mutate' }), /доступ|прав|администратор/i);
      const analyst = withInternalStore(store => {
        const id = `analyst-${randomUUID()}`;
        const invitation = store.createOperatorInvitation({ purpose: 'signup', id, name: 'Fixture analyst', email: 'analyst@example.test', role: 'analyst' });
        const browserHash = hashAccessToken(randomUUID());
        const challenge = store.createChallenge({ purpose: 'registration', challenge: randomUUID(), browserHash, userId: id, invitationId: invitation.invitation.id, sessionHash: null });
        return store.completeRegistration({ challengeId: challenge.id, browserHash, origin: publicOrigin, credential: { id: randomUUID(), rpId: '127.0.0.1', publicKey: new Uint8Array([1]), counter: 0, transports: [], deviceType: 'singleDevice', backedUp: false, label: 'Isolated analyst fixture' } });
      });
      assert.ok([401, 403].includes((await post({ cookie: `saq_session=${analyst.token}` })).status));
      const analystPage = await fetch(`${publicOrigin}${projectPath}`, { headers: { cookie: `saq_session=${analyst.token}` } });
      assert.equal(analystPage.status, 200); assert.doesNotMatch(await analystPage.text(), /project-stop|project-archive/);
      const context = await browser.newContext();
      await context.route('**/*', route => [origin, publicOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
      const separator = auth.cookie.indexOf('=');
      await context.addCookies([{ name: auth.cookie.slice(0, separator), value: auth.cookie.slice(separator + 1), url: origin }]);
      const page = await context.newPage(); const navigation = await page.goto(`${origin}${projectPath}`);
      const sanitizedHtml = await page.evaluate(() => {
        const clone = document.documentElement.cloneNode(true);
        if (!(clone instanceof Element)) throw new Error('Missing fixture document');
        for (const input of clone.querySelectorAll('[name="csrf"]')) input.setAttribute('value', '[redacted]');
        return clone.outerHTML;
      });
      await page.screenshot({ path: '.omp/research/fin-morning-5960/project-controls-5993-before-stop.png', fullPage: true });
      await writeFile('.omp/research/fin-morning-5960/project-controls-5993-before-stop.html', sanitizedHtml, { mode: 0o600 });
      assert.equal(navigation?.status(), 200, serverFailure instanceof Error ? serverFailure.message : `Unexpected fixture response at ${new URL(page.url()).pathname}`);
      assert.equal(await page.locator('textarea[name="reason"]').count(), 0, 'Ordinary opening must not expose a large administrative textarea');
      const stopReason = page.locator('form[action="/api/admin/project-stop"] input[name="reason"]');
      const archiveReason = page.locator('form[action="/api/admin/project-archive"] input[name="reason"]');
      assert.equal(await stopReason.isVisible(), false);
      assert.equal(await archiveReason.isVisible(), false);
      assert.equal(await page.getByRole('link', { name: 'Добавить материал', exact: true }).count(), 1);
      const dock = await page.locator('.project-action-dock').boundingBox();
      assert.ok(dock && dock.y > page.viewportSize()!.height / 2, 'Initial actions belong at the side/bottom, not above the overview');
      await page.getByText('Убрать', { exact: true }).click();
      assert.equal(await archiveReason.isVisible(), true);
      await page.getByText('Пауза', { exact: true }).click();
      assert.equal(await stopReason.isVisible(), true);
      assert.equal(await archiveReason.isVisible(), false, 'Native exclusive disclosures must keep only the selected action open');
      await page.setViewportSize({ width: 390, height: 844 });
      await stopReason.focus();
      const mobileReason = await stopReason.boundingBox();
      assert.ok(mobileReason && mobileReason.x >= 0 && mobileReason.x + mobileReason.width <= 390 &&
        mobileReason.y + mobileReason.height < 422, 'A focused compact field stays in the upper half of a narrow viewport');
      await page.screenshot({ path: '.omp/research/fin-morning-5960/project-controls-6114-mobile.png', fullPage: true });
      await page.setViewportSize({ width: 1280, height: 720 });
      await stopReason.fill('Остановка собственного исследования — изолированная проверка');
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.getByRole('button', { name: 'Остановить сбор', exact: true }).click()]);
      assert.equal(new URL(page.url()).searchParams.get('notice'), 'saved');
      await page.getByText('Пауза', { exact: true }).click(); // A fresh SSR response intentionally collapses the action again.
      assert.equal(await page.getByRole('button', { name: 'Остановить сбор', exact: true }).isDisabled(), true);
      assert.match(await page.locator('[role="status"]').innerText(), /Остановка запрошена/);
      await page.screenshot({ path: '.omp/research/fin-morning-5960/project-controls-5993.png', fullPage: true });
      const stopped = await fixture.readState({ jobIds: [accepted.id, sourceJobId, jobs.own.id, ...jobs.untouched.map(job => job.id)] });
      assert.equal(stopped.jobs.find(job => job.id === sourceJobId)?.status, 'running');
      assert.equal(stopped.jobs.find(job => job.id === sourceJobId)?.cancelRequested, true);
      assert.equal(stopped.jobs.find(job => job.id === jobs.own.id)?.status, 'cancelled');
      assert.equal(await queue.getJob(jobs.own.id), undefined);
      for (const before of beforeUntouched) assert.deepEqual(stopped.jobs.find(job => job.id === before.id), before, `Unrelated/shared job ${before.id} must not change`);
      assert.equal((await fixture.readResearchRequest(accepted.id))?.stopping, true);
      released.resolve(); await sourceRun;
      await sourceDelivery.moveToCompleted({ cancelled: true }, token, false);
      discoveryMock.mock.restore();
      assert.equal((await fixture.service.getJob(sourceJobId))?.status, 'cancelled');
      assert.equal((await fixture.getProject(accepted.projectId))?.collectionStopping, false);
      const protectedRows = async () => Promise.all(['companies', 'materials', 'material_versions', 'source_records', 'source_versions', 'report_versions'].map(async table =>
        (await fixture.getPool().query<{ digest: string }>(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY id)::text,'[]')) AS digest FROM ${table} t`)).rows[0]!.digest));
      const historyBefore = await protectedRows();
      // The authenticated catalogue includes drafts, but unlike admin management excludes archives.
      const catalogue = () => fixture.service.getCatalog({ q: 'Fixture Archive', includeHistory: true }, { includeDrafts: true });
      assert.ok((await catalogue()).items.some(project => project.id === accepted.projectId), 'The ordinary authenticated catalogue must contain the active project before archive');
      assert.ok((await fixture.service.getAdminProjects(actor)).items.some(project => project.id === accepted.projectId));
      await page.reload();
      await page.getByText('Убрать', { exact: true }).click();
      await page.locator('form[action="/api/admin/project-archive"] input[name="reason"]').fill('Мягкая архивация только текущего ЖК — изолированная проверка');
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.getByRole('button', { name: 'Убрать ЖК из каталога', exact: true }).click()]);
      assert.equal(new URL(page.url()).searchParams.get('notice'), 'saved');
      assert.ok((await fixture.getProject(accepted.projectId))?.archivedAt);
      assert.equal((await catalogue()).items.some(project => project.id === accepted.projectId), false, 'Archive must hide the project from the ordinary authenticated catalogue');
      assert.ok((await fixture.service.getAdminProjects(actor)).items.some(project => project.id === accepted.projectId), 'Admin management must retain access to the archived project and its history');
      assert.equal((await fixture.service.getCompany(company.id))?.projectIds.includes(accepted.projectId), false);
      assert.deepEqual(await protectedRows(), historyBefore, 'Archive must preserve exact materials, captures, reports, provenance and company rows');
      assert.equal(await page.getByRole('button', { name: 'Остановить сбор', exact: true }).count(), 0);
      const replacement = await submit('Fixture Archive');
      assert.notEqual(replacement.id, accepted.id); assert.notEqual(replacement.projectId, accepted.projectId);
      const fresh = await nativeCapture(replacement.projectId);
      const refreshedTarget = await prepareResearchNormalized(fresh.normalized, { requestId: replacement.id, sourceJobId: replacement.id, regionId: 'oskemen', target: fresh.target });
      assert.equal(refreshedTarget.projectId, replacement.projectId, 'Retained native-ID history must not reattach an archived project');
      assert.equal((await fixture.getProject(replacement.projectId))?.redirectedTo, null);
      // The deterministic regional root must likewise find the current replacement, not its archived predecessor.
      const regional = await fixture.research.createRegionalResearchRequest(fresh.normalized, 'oskemen');
      await fixture.service.controlProjectResearch(actor, { projectId: regional.projectId, action: 'archive', reason: 'Isolated regional replacement' });
      const regionalNext = await fixture.research.createRegionalResearchRequest(fresh.normalized, 'oskemen');
      assert.notEqual(regionalNext.id, regional.id); assert.notEqual(regionalNext.projectId, regional.projectId);
      const projectIds = async () => (await fixture.getPool().query<{ id: string }>('SELECT id FROM projects ORDER BY id')).rows.map(project => project.id);
      const projectsBeforeRepeat = await projectIds();
      const regionalRepeated = await fixture.research.createRegionalResearchRequest(fresh.normalized, 'oskemen');
      assert.equal(regionalRepeated.projectId, regionalNext.projectId, 'The same native identity must reuse the current active project');
      assert.deepEqual(await projectIds(), projectsBeforeRepeat, 'Repeating the native identity must not create another project');
      await context.close();

      // Stop wins the root lock before the collector save: no new version or report may commit afterwards.
      const saving = await fixture.createResearchRequest(actor, { name: 'Fixture save race', cityId: 'oskemen' });
      await fixture.runCollectionJob(saving.id);
      const saveSource = (await fixture.research.loadResearchSnapshot(saving.id))!.jobs.find(job => job.payload.operation === 'research-source')!;
      const locker = await fixture.getPool().connect();
      let committed = false;
      try {
        await locker.query('BEGIN'); await locker.query('SELECT id FROM jobs WHERE id=$1 FOR UPDATE', [saving.id]);
        const pid = (await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        const waitBlocked = async (count: number) => {
          type LockWaiter = { pid: number; blockers: number[]; waitType: string | null; waitEvent: string | null; rootDependent: boolean };
          let lastWaiters: LockWaiter[] = [];
          for (let attempt = 0; attempt < 500; attempt++) {
            // PostgreSQL can queue the second writer behind the first, not directly behind our locker.
            lastWaiters = (await fixture.getPool().query<LockWaiter>(`
              WITH RECURSIVE activity AS MATERIALIZED (
                SELECT pid, pg_blocking_pids(pid) AS blockers, wait_event_type, wait_event
                FROM pg_stat_activity WHERE datname = current_database()
              ), descendants(pid) AS (
                SELECT $1::integer
                UNION
                SELECT a.pid FROM activity a JOIN descendants d ON d.pid = ANY(a.blockers)
              )
              SELECT a.pid, a.blockers, a.wait_event_type AS "waitType", a.wait_event AS "waitEvent",
                EXISTS (SELECT 1 FROM descendants d WHERE d.pid = a.pid AND d.pid <> $1) AS "rootDependent"
              FROM activity a WHERE a.pid = $1 OR cardinality(a.blockers) > 0
              ORDER BY a.pid
            `, [pid])).rows;
            if (lastWaiters.filter(waiter => waiter.rootDependent).length >= count) return;
            await sleep(10);
          }
          assert.fail(`Expected ${count} direct/transitive root-lock waiters behind PID ${pid}; observed ${JSON.stringify(lastWaiters)}`);
        };
        const stopping = fixture.service.controlProjectResearch(actor, { projectId: saving.projectId, action: 'stop', reason: 'Root-lock stop/save race' })
          .then(() => null, error => error as Error);
        await waitBlocked(1);
        const beforeSave = await protectedRows();
        const savingResult = ingestSourceRecord({ ...capture, projectId: saving.projectId, regionId: 'oskemen', research: { requestId: saving.id, sourceJobId: saveSource.id } })
          .then(() => null, error => error as Error);
        await waitBlocked(2); await locker.query('COMMIT'); committed = true;
        assert.equal(await stopping, null); assert.match((await savingResult)?.message ?? '', /Исследование остановлено оператором/);
        assert.deepEqual(await protectedRows(), beforeSave);
      } finally { if (!committed) await locker.query('ROLLBACK'); locker.release(); }

      // Pause after the existing pre-save read, inside capture serialization, to exercise the NEW locked child fence.
      const scheduling = await fixture.createResearchRequest(actor, { name: 'Fixture child race', cityId: 'oskemen' });
      const scheduleJob = await fixture.mutateState(state => {
        const source = state.sources.find(source => source.id === 'developer-page')!; source.enabled = true;
        const job = fixture.queue.createJobInState(state, { kind: 'discovery', key: randomUUID(), sourceId: source.id, regionId: 'oskemen', subject: { type: 'project', id: scheduling.projectId },
          payload: { researchRequestId: scheduling.id, target: { projectId: scheduling.projectId, projectName: 'Fixture child race', city: 'Оскемен' } } });
        job.payload.researchSourceJobId = job.id; return job;
      }, { scope: { sourceIds: ['developer-page'], jobIds: [scheduling.id] } });
      const { getAdapter } = await import('../../../packages/connectors/src/index.js');
      const adapter = getAdapter('developer-page'); assert.ok(adapter);
      const bytes = new TextEncoder().encode('5993 exact discovery capture latch');
      const discoveredUrl = 'https://fixture.example.test/child';
      const enteredCapture = latch(), releaseCapture = latch();
      const originalPut = fixture.storage.put.bind(fixture.storage);
      const storageMock = t.mock.method(fixture.storage, 'put', async (body: Uint8Array, visibility?: 'private' | 'public', options?: DocumentByteAllowance) => {
        if (Buffer.compare(body, bytes) === 0) { enteredCapture.resolve(); await releaseCapture.promise; }
        return originalPut(body, visibility, options);
      });
      const discoverMock = t.mock.method(adapter, 'discover', async () => ({ records: [{ externalId: 'fixture-child', url: discoveredUrl,
        document: { url: discoveredUrl, requestedUrl: discoveredUrl, body: bytes, contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} } }],
        coverage: { complete: false, description: 'Only the recorded fixture page', limitations: ['No external acquisition'] },
        access: { status: 'available', message: 'Authored local discovery', checkedAt: new Date().toISOString() } } satisfies DiscoveryResult));
      const schedulingResult = fixture.runCollectionJob(scheduleJob.id).then(() => null, error => error as Error);
      try {
        await Promise.race([enteredCapture.promise, schedulingResult.then(error => assert.fail(error?.message || 'The discovery must reach capture serialization'))]);
        await fixture.service.controlProjectResearch(actor, { projectId: scheduling.projectId, action: 'stop', reason: 'Stop between preflight and child transaction' });
      } finally { releaseCapture.resolve(); }
      assert.match((await schedulingResult)?.message ?? '', /Исследование остановлено оператором/);
      storageMock.mock.restore(); discoverMock.mock.restore();
      const children = await fixture.getPool().query("SELECT id FROM jobs WHERE payload#>>'{payload,discoveryJobId}'=$1", [scheduleJob.id]);
      assert.equal(children.rowCount, 0, 'A stopped discovery must not enqueue its next child');
      await fixture.runCollectionJob(scheduleJob.id); // The cancelled delivery is now acknowledged, not reported stopped at click time.
      assert.equal((await fixture.service.getJob(scheduleJob.id))?.status, 'cancelled');
      assert.equal(serverFailure, undefined);
    } finally {
      released.resolve(); await sourceRun?.catch(() => undefined);
      await browser?.close(); await worker?.close();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      auth.cleanup(); hook.deregister();
      if (previousReact) Object.defineProperty(globalThis, 'React', previousReact);
      else Reflect.deleteProperty(globalThis, 'React');
    }
  });
});
