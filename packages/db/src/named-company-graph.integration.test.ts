import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { dataEgovAdapter } from '../../connectors/src/adapters/permits.js';
import { publicWebSearchAdapter } from '../../connectors/src/adapters/public-web.js';
import { canonicalUrl } from '../../connectors/src/hash.js';
import type { FetchedDocument, HttpClient, NormalizedSourceRecord, SourceParticipant } from '../../connectors/src/types.js';
import { createRegions } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import type { Company, Project, ReportVersion } from '../../domain/src/index.js';
import { namedCompanyClaims } from './named-company-resolution.js';
import type { NamedCompanyClaim, NamedRegistrationReference } from './named-company-resolution.js';
import type { IngestSourceResult } from './ingest.js';
import { projectTarget } from '../../../apps/collector/src/targets.js';

interface NamedGraphWebCapture { normalized: NormalizedSourceRecord; document: FetchedDocument }
interface NamedGraphLineage { requestId: string; sourceJobId: string; registryJobId: string }
interface NamedGraphSourceProof extends NamedGraphWebCapture {
  saved: IngestSourceResult; claims: NamedCompanyClaim[]; html: string; sourceUrl: string;
}

async function webCapture(url: string, html: string, data: Record<string, unknown>, requestedUrl = url): Promise<NamedGraphWebCapture> {
  const document: FetchedDocument = { body: new TextEncoder().encode(html), url, requestedUrl,
    contentType: 'text/html', fetchedAt: new Date().toISOString(), status: 200, headers: {} };
  const normalized = await publicWebSearchAdapter.normalize({ access: { status: 'available', message: 'Preserved synthetic HTML', checkedAt: document.fetchedAt },
    record: { externalId: canonicalUrl(url), url: canonicalUrl(url), kind: 'news', data }, document },
  { permissions: { publicDisplay: true, aiUse: false } });
  return { normalized, document };
}

/** Real normalization, immutable captures and ordinary SQL graph reads in an owned disposable database. */
test('named-company graph follows current source assertions without erasing manual or independent support',
  { skip: process.env.SAQ_NAMED_GRAPH_INTEGRATION !== '1', timeout: 60_000 }, async t => {
    const originalEnvironment = { ...process.env };
    const databaseName = `saq_named_graph_${randomUUID().replaceAll('-', '')}`;
    const directory = await mkdtemp(join(tmpdir(), 'saq-named-graph-'));
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(requireDatabaseUrl()); url.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = url.href; process.env.DEMO_MODE = 'false'; process.env.STORAGE_DIR = directory;
      delete process.env.REDIS_URL;
      // Storage-dependent modules must load after the disposable environment is selected.
      const { migrate } = await import('./migrate.js');
      const { getPool, closeDatabase: close } = await import('./client.js');
      const { mutateState, readState } = await import('./state.js');
      const { createJobInState } = await import('./queue.js');
      const { createProject, getCompany } = await import('./service.js');
      const { ingestSourceRecord, resolveNamedResearchCompany, saveMaterialExtraction } = await import('./ingest.js');
      const { analysisRepository } = await import('./analysis-repository.js');
      const { recordResearchMaterial } = await import('./research-requests.js');
      closeDatabase = close;
      await migrate();
      await mutateState(state => {
        state.regions.push(...createRegions());
        state.sources.push(...createSources().filter(source => ['public-web-search', 'official-page', 'data-egov', 'homeportal-detail'].includes(source.id))
          .map(source => ({ ...source, coverage: [], config: { ...source.config, aiUse: source.id === 'data-egov', publicDisplay: true, publicFacts: true } })));
      }, { forceDatabase: true });
      const actor = { id: 'named-graph-admin', role: 'admin' as const };
      const targetFor = (project: Project) => ({ projectId: project.id, projectName: project.name, city: project.city });
      const newProject = (label: string, companyId?: string) => createProject(actor, {
        name: `Граф ${label}`, address: `Искусственная улица ${label}`, regionId: 'vko', cityId: 'oskemen', companyId,
        reason: 'Изолированная проверка жизненного цикла связей источника',
      });
      const loadProject = async (id: string) => {
        const state = await readState({ projectIds: [id] });
        return { state, project: state.projects.find(project => project.id === id)! };
      };
      const lineage = (project: Project): Promise<NamedGraphLineage> => mutateState(state => {
        const subject = { type: 'project' as const, id: project.id };
        const root = createJobInState(state, { kind: 'discovery', key: `named-graph-root-${project.id}`, subject,
          payload: { operation: 'research-request', projectId: project.id } });
        const source = createJobInState(state, { kind: 'discovery', key: `named-graph-source-${project.id}`, subject, sourceId: 'public-web-search',
          payload: { operation: 'research-source', researchRequestId: root.id } });
        const registry = createJobInState(state, { kind: 'discovery', key: `named-graph-registry-${project.id}`, subject, sourceId: 'data-egov',
          payload: { operation: 'research-source', researchRequestId: root.id } });
        return { requestId: root.id, sourceJobId: source.id, registryJobId: registry.id };
      }, { scope: { projectIds: [project.id] } });
      const registrationFor = async (name: string, bin: string): Promise<NamedRegistrationReference> => {
        const http: HttpClient = { async request(url) {
          const fetchedAt = new Date().toISOString();
          return { access: { status: 'available', message: 'Complete bounded synthetic registry response', checkedAt: fetchedAt }, document: {
            body: new TextEncoder().encode(JSON.stringify([{ bin, nameru: name, id: bin, statusru: 'Зарегистрирован' }])),
            url, requestedUrl: url, contentType: 'application/json', fetchedAt, status: 200, headers: {},
          } };
        } };
        const found = await dataEgovAdapter.discover({ query: name, limit: 5 }, { http, credentials: { apiKey: 'synthetic-fixture-key' } });
        assert.equal(found.access.status, 'available'); assert.equal(found.records.length, 1);
        const fetched = await dataEgovAdapter.fetch(found.records[0]!);
        const normalized = await dataEgovAdapter.normalize(fetched);
        const saved = await ingestSourceRecord({ normalized, document: fetched.document });
        const capture = { materialId: saved.materialId, sourceVersionId: saved.sourceVersionId, rawHash: normalized.rawHash, significantHash: normalized.significantHash };
        return { ...capture, name, bin, lookup: [capture] };
      };
      const sourceClaim = async (project: Project, jobs: NamedGraphLineage, sourceUrl: string, html: string, developerLinks: unknown[] = []): Promise<NamedGraphSourceProof> => {
        const captured = await webCapture(sourceUrl, html, { target: targetFor(project), developerLinks });
        assert.equal(captured.normalized.identity?.status, 'matched');
        const saved = await ingestSourceRecord({ ...captured, target: targetFor(project), research: { requestId: jobs.requestId, sourceJobId: jobs.sourceJobId } });
        const state = await readState({ jobIds: [jobs.sourceJobId] });
        const claims = namedCompanyClaims(state.jobs.find(job => job.id === jobs.sourceJobId)!).filter(claim => claim.materialId === saved.materialId);
        assert.equal(claims.length, 1, 'Exactly one target-local assertion is preserved by the real normalizer');
        return { ...captured, saved, claims, html, sourceUrl };
      };
      const fixture = async (label: string, bin: string, options: { companyId?: string; name?: string; corporate?: boolean } = {}) => {
        const project = await newProject(label, options.companyId);
        const name = options.name ?? `ТОО «Компания Граф ${label}»`;
        const jobs = await lineage(project);
        const sourceUrl = `https://project.example/named-graph/${encodeURIComponent(label)}`;
        let corporate: NamedGraphWebCapture & { materialId: string } | undefined;
        const developerLinks: unknown[] = [];
        let html = `<html><title>${project.name}</title><main><h1>ЖК ${project.name}</h1><p>Застройщик ${name} по ЖК «${project.name}» в Оскемене.</p></main></html>`;
        if (options.corporate) {
          const requested = `https://builder.example/${encodeURIComponent(label)}/redirect`;
          const final = `https://builder.example/${encodeURIComponent(label)}/about?utm_source=project`;
          const captured = await webCapture(final, `<html><title>О компании</title><main><p>Самостоятельная корпоративная страница.</p></main><footer><p>${name}</p></footer></html>`,
            { publisherIdentificationOnly: true }, requested);
          assert.ok(captured.normalized.metadata.selfIdentification);
          const saved = await ingestSourceRecord(captured);
          corporate = { ...captured, materialId: saved.materialId };
          developerLinks.push({ url: requested, relation: 'developer', provenance: { sourceUrl, locator: 'html:a:0', quote: 'О застройщике' },
            selfIdentification: captured.normalized.metadata.selfIdentification });
          html = `<html><title>${project.name}</title><main><h1>ЖК ${project.name}</h1><p>ЖК ${project.name} в Оскемене.</p></main><footer><a href="${requested}">О застройщике</a></footer></html>`;
        }
        const proof = await sourceClaim(project, jobs, sourceUrl, html, developerLinks);
        const registration = await registrationFor(name, bin);
        const materialIds = [proof.saved.materialId, registration.materialId, ...(corporate ? [corporate.materialId] : [])];
        const resolved = await resolveNamedResearchCompany({ requestId: jobs.requestId, sourceJobId: jobs.registryJobId, query: name, registration, claims: proof.claims, materialIds });
        assert.ok(resolved.companyId); assert.deepEqual(resolved.claimIds, proof.claims.map(claim => claim.id));
        const current = await loadProject(project.id);
        assert.equal(current.project.participants.filter(participant => participant.confirmed).length, 1);
        return { ...current, jobs, proof, registration, name, bin, materialIds, corporate, companyId: resolved.companyId! };
      };
      const withdraw = async (item: { project: Project; proof: NamedGraphSourceProof }, proof = item.proof) => {
        const captured = await webCapture(proof.sourceUrl, '<html><title>Иной объект</title><main><p>Страница теперь относится к другому объекту в другом городе.</p></main></html>', { target: targetFor(item.project) });
        assert.notEqual(captured.normalized.identity?.status, 'matched');
        return ingestSourceRecord({ ...captured, target: targetFor(item.project) });
      };

      await t.test('private captures keep their source, project link and named observation without automatic unpublishable analysis', async () => {
        const project = await newProject('ЧастныйИсточник');
        const jobs = await lineage(project);
        const target = targetFor(project);
        const captured = await webCapture('https://project.example/named-graph/private-capture',
          `<html><title>${project.name}</title><main><p>ТОО «Частная Компания Графа» по ЖК «${project.name}» в Оскемене.</p></main></html>`, { target });
        captured.normalized.metadata = { ...captured.normalized.metadata, aiUsePermitted: true, publicDisplayPermitted: false,
          publicFactsPermitted: false, publicProjection: undefined };
        await mutateState(state => { state.sources.find(source => source.id === 'public-web-search')!.config.aiUse = true; },
          { scope: { sourceIds: ['public-web-search'] } });
        try {
          const saved = await ingestSourceRecord({ ...captured, target, immediateAnalysis: true,
            research: { requestId: jobs.requestId, sourceJobId: jobs.sourceJobId } });
          assert.equal(saved.analysisJobId, null, 'A first private extraction cannot produce a public material report');
          await recordResearchMaterial(jobs.requestId, jobs.sourceJobId, saved);
          const state = await readState({ materialIds: [saved.materialId], jobIds: [jobs.sourceJobId] });
          const material = state.materials.find(material => material.id === saved.materialId)!;
          const current = material.versions.find(version => version.id === material.currentVersionId)!;
          assert.equal(material.rights, 'metadata_only');
          assert.ok(current.fragments.length);
          assert.equal(current.fragments.some(fragment => fragment.public), false);
          const privateContext = await analysisRepository.readAnalysisContext({ type: 'material', id: material.id });
          assert.deepEqual(privateContext.evidence, [], 'Closed source text cannot be offered to the model or read_material as public citation evidence');
          assert.equal(current.text, captured.normalized.text);
          assert.ok(current.storageKey);
          assert.ok(state.sourceVersions.some(version => version.id === saved.sourceVersionId));
          assert.equal(state.records.find(record => record.materialId === saved.materialId)!.projectId, project.id);
          assert.ok(material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
          assert.equal(namedCompanyClaims(state.jobs.find(job => job.id === jobs.sourceJobId)!).length, 1);
          assert.equal(state.jobs.some(job => job.kind === 'analysis' && job.subject?.type === 'material' && job.subject.id === material.id), false);
          const extracted = await saveMaterialExtraction({ materialId: material.id, sourceVersionId: saved.sourceVersionId,
            extraction: { text: captured.normalized.text, pages: captured.normalized.pages, status: 'ready', needsOcrPages: [], language: 'ru',
              parserVersion: `${captured.normalized.parserVersion}:private-reextraction`, warnings: [] } });
          assert.equal(extracted.analysisJobId, null, 'Re-extraction cannot bypass the automatic public-evidence guard');
          const restored = await ingestSourceRecord({ ...captured, target, immediateAnalysis: true });
          assert.equal(restored.extractionChanged, true);
          assert.equal(restored.analysisJobId, null, 'Restoring an existing private extraction must also skip automatic analysis');
          const publicCapture = await webCapture('https://project.example/named-graph/public-capture',
            `<html><title>${project.name}</title><main><p>ТОО «Публичная Компания Графа» по ЖК «${project.name}» в Оскемене.</p></main></html>`, { target });
          publicCapture.normalized.metadata.aiUsePermitted = true;
          const publicSaved = await ingestSourceRecord({ ...publicCapture, target, immediateAnalysis: true });
          assert.ok(publicSaved.analysisJobId, 'Eligible public evidence still schedules normal automatic analysis');
        } finally {
          await mutateState(state => { state.sources.find(source => source.id === 'public-web-search')!.config.aiUse = false; },
            { scope: { sourceIds: ['public-web-search'] } });
        }
      });

      await t.test('generic whole-body mentioned rows cannot create a neighbor company or project membership, while scoped BINs and native roles work', async () => {
        const project = await newProject('Соседи'); const target = targetFor(project);
        const localName = 'ТОО «Локальная Компания Графа»'; const neighborName = 'ТОО «Соседняя Компания Графа»';
        const localBin = '220740008001'; const neighborBin = '220740008002';
        const capture = await webCapture('https://www.gov.kz/named-graph-neighbors',
          `<html><title>Строительство в Оскемене</title><main><p>${localName}, БИН ${localBin}, по ЖК «${project.name}» в Оскемене.</p><p>${neighborName}, БИН ${neighborBin}, по ЖК «Соседний Объект» в Оскемене.</p></main></html>`, { target });
        const observations = capture.normalized.metadata.namedParticipants as SourceParticipant[];
        const local = observations.find(participant => participant.bin === localBin)!;
        assert.ok(local); assert.equal(local.role, 'mentioned');
        // Recreate the old generic adapter contract at the ingestion boundary, even after that adapter is fixed.
        capture.normalized.participants = [local, { name: neighborName, bin: neighborBin, role: 'mentioned',
          provenance: { sourceUrl: capture.normalized.url, locator: 'normalized:whole-body', quote: neighborName } }];
        await ingestSourceRecord({ ...capture, target });
        const { state, project: current } = await loadProject(project.id);
        assert.deepEqual(current.participants.map(participant => participant.bin), [localBin]);
        assert.ok(state.companies.find(company => company.legalEntities.some(entity => entity.bin === localBin))!.projectIds.includes(project.id));
        assert.equal((await getPool().query('SELECT id FROM legal_entities WHERE bin=$1', [neighborBin])).rowCount, 0, 'Rejected participants never create a company in the first place');
        const text = 'Застройщик ТОО «Нативная Компания Графа», БИН 220740008003';
        const hash = createHash('sha256').update(text).digest('hex');
        const native: NormalizedSourceRecord = { sourceId: 'homeportal-detail', externalId: `native-${project.id}`, url: 'https://homeportal.kz/native-graph', title: project.name,
          kind: 'project', fetchedAt: new Date().toISOString(), rawHash: hash, significantHash: hash, normalizedHash: hash, parserVersion: 'native-graph-fixture-1', text,
          pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length }] }], extractionStatus: 'ready', dates: [], geometries: [], warnings: [], metadata: {}, provenance: [],
          participants: [{ name: 'ТОО «Нативная Компания Графа»', bin: '220740008003', role: 'developer', provenance: { sourceUrl: 'https://homeportal.kz/native-graph', locator: 'json:developer', quote: text } }] };
        await ingestSourceRecord({ normalized: native, projectId: project.id });
        const after = await loadProject(project.id);
        assert.equal(after.project.participants.some(participant => participant.confirmed && participant.role === 'developer' && participant.bin === '220740008003'), true);
        assert.ok(after.project.companyId);
        const unrelated = await webCapture(capture.normalized.url,
          '<html><title>Другой объект</title><main><p>Прежний участник больше не указан.</p></main></html>', { target });
        await ingestSourceRecord({ ...unrelated, target });
        const withdrawn = await loadProject(project.id);
        assert.equal(withdrawn.project.participants.find(participant => participant.bin === localBin)!.confirmed, false);
        assert.equal(withdrawn.project.participants.find(participant => participant.bin === '220740008003')!.confirmed, true,
          'Withdrawing a scoped mentioned BIN must not retract a native explicit developer');
        assert.equal(withdrawn.project.companyId, after.project.companyId);
      });

      await t.test('scoped mentioned BINs own independent source proofs and withdraw without rewriting captures or claims', async () => {
        const project = await newProject('УпоминаниеБИН'); const jobs = await lineage(project);
        const name = 'ТОО «Упомянутая Компания Графа»'; const bin = '220740008004';
        const sourceUrl = 'https://project.example/named-graph/mentioned-bin';
        const html = `<html><title>${project.name}</title><main><p>${name}, БИН ${bin}, по ЖК «${project.name}» в Оскемене.</p></main></html>`;
        const first = await sourceClaim(project, jobs, sourceUrl, html);
        const second = await sourceClaim(project, jobs, `${sourceUrl}/independent`, html);
        let current = await loadProject(project.id);
        const company = current.state.companies.find(company => company.legalEntities.some(entity => entity.bin === bin))!;
        assert.equal(current.project.participants.filter(participant => participant.confirmed).length, 2);
        assert.ok(current.project.participants.every(participant => participant.role === 'mentioned'
          && participant.basis.startsWith('auto:named-company-bin:')));
        assert.deepEqual(projectTarget(current.project, current.state.companies).bins, [bin]);
        const materialIds = [first.saved.materialId, second.saved.materialId];
        const versionsBefore = await getPool().query('SELECT id,payload FROM material_versions WHERE material_id=ANY($1::text[]) ORDER BY id', [materialIds]);
        const claimsBefore = namedCompanyClaims((await readState({ jobIds: [jobs.sourceJobId] })).jobs.find(job => job.id === jobs.sourceJobId)!);
        await withdraw({ project, proof: first });
        current = await loadProject(project.id);
        assert.equal(current.project.participants.filter(participant => participant.confirmed).length, 1);
        assert.ok(current.state.companies.find(item => item.id === company.id)!.projectIds.includes(project.id),
          'The second material must be loaded from its owned proof, not lost when another source refreshes');
        const removed = await webCapture(second.sourceUrl,
          `<html><title>${project.name}</title><main><p>${name} по ЖК «${project.name}» в Оскемене. БИН больше не указан.</p></main></html>`, { target: targetFor(project) });
        assert.equal(removed.normalized.identity?.status, 'matched');
        assert.ok(removed.normalized.text.includes(name), 'The named mention remains, but its only preserved BIN proof was withdrawn');
        assert.equal((removed.normalized.metadata.namedParticipants as SourceParticipant[])[0]!.bin, null);
        await ingestSourceRecord({ ...removed, target: targetFor(project) });
        current = await loadProject(project.id);
        assert.equal(current.project.participants.some(participant => participant.confirmed), false);
        assert.deepEqual(projectTarget(current.project, current.state.companies).bins, []);
        const savedCompany = (await getPool().query<{ payload: Company }>('SELECT payload FROM companies WHERE id=$1', [company.id])).rows[0]!.payload;
        assert.equal(savedCompany.projectIds.includes(project.id), false);
        assert.equal((await getPool().query('SELECT id FROM participations WHERE project_id=$1 AND confirmed', [project.id])).rowCount, 0);
        assert.deepEqual((await getPool().query('SELECT id,payload FROM material_versions WHERE id=ANY($1::text[]) ORDER BY id',
          [versionsBefore.rows.map(row => row.id)])).rows, versionsBefore.rows);
        assert.deepEqual(namedCompanyClaims((await readState({ jobIds: [jobs.sourceJobId] })).jobs.find(job => job.id === jobs.sourceJobId)!), claimsBefore);
        await ingestSourceRecord({ normalized: first.normalized, document: first.document, target: targetFor(project) });
        await mutateState(state => {
          const current = state.projects.find(item => item.id === project.id)!;
          const participant = current.participants.find(item => item.confirmed)!;
          current.participants.push({ ...structuredClone(participant), id: randomUUID(), basis: 'Явная ручная связь с упомянутым юридическим лицом', evidenceIds: [] });
        }, { scope: { projectIds: [project.id] } });
        await withdraw({ project, proof: first });
        current = await loadProject(project.id);
        assert.equal(current.project.participants.filter(participant => participant.confirmed).length, 1);
        assert.equal(current.project.participants.find(participant => participant.confirmed)!.basis, 'Явная ручная связь с упомянутым юридическим лицом');
        assert.deepEqual(projectTarget(current.project, current.state.companies).bins, [bin]);
      });

      await t.test('withdrawing the sole current source removes automatic graph attribution but preserves immutable captures, claims and report history', async () => {
        const item = await fixture('Отзыв', '220740008011');
        assert.equal(item.project.namedCompanyPrimaryClaimId, item.proof.claims[0]!.id);
        const now = new Date().toISOString();
        await mutateState(state => {
          const project = state.projects.find(project => project.id === item.project.id)!;
          const { report: _report, ...snapshot } = structuredClone(project);
          const report: ReportVersion = { id: `named-graph-report-${project.id}`, subject: { type: 'project', id: project.id }, version: Math.max(0,...project.report.history.map(item=>item.version))+1,
            inputVersionIds: [item.proof.saved.sourceVersionId], rulesVersion: 'named-graph-fixture', runnerVersion: 'authored-fixture', generatedAt: now, publishedAt: now,
            observationCutoffAt: now, authoredFixture: true, dataset: 'production', body: { subject: { type: 'project', id: project.id }, scope: { partIds: [], legalEntityIds: project.participants.map(participant => participant.legalEntityId) },
              summary: 'Историческое подтверждение источником', findings: [], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
              coverage: { checkedSources: ['public-web-search'], earliestEventAt: null, checkedAt: now, gaps: [], period: 'Тест', complete: false }, source_versions: [item.proof.saved.sourceVersionId],
              generated_at: now, observation_cutoff_at: now, language: 'ru', availableLanguages: ['ru'], projectSnapshot: snapshot } };
          state.reportArchive.push(report);
          project.report = { status: 'ready', lastError: null, report, history: [...project.report.history,{ id: report.id, version: report.version, publishedAt: now }] };
        }, { scope: { projectIds: [item.project.id] } });
        const capturesBefore = await getPool().query('SELECT id,payload FROM source_versions WHERE id=$1', [item.proof.saved.sourceVersionId]);
        const versionsBefore = await getPool().query('SELECT id,payload FROM material_versions WHERE material_id=$1 ORDER BY version', [item.proof.saved.materialId]);
        const reportsBefore = await getPool().query('SELECT id,payload FROM report_versions WHERE subject_id=$1 ORDER BY id', [item.project.id]);
        const historyBefore = (await loadProject(item.project.id)).project.report.history;
        await withdraw(item);
        const { state, project } = await loadProject(item.project.id);
        assert.equal(project.participants.some(participant => participant.confirmed), false);
        assert.equal(project.participants.length, 1, 'The old automatic relation remains as unconfirmed history');
        assert.equal(project.companyId, null); assert.equal(project.companyName, 'Компания не установлена');
        assert.equal(project.namedCompanyPrimaryClaimId, undefined);
        const company = (await getPool().query<{ payload: Company }>('SELECT payload FROM companies WHERE id=$1', [item.companyId])).rows[0]!.payload;
        assert.equal(company.projectIds.includes(project.id), false);
        assert.deepEqual(projectTarget(project, [company]).bins, []);
        assert.equal((await getCompany(item.companyId))!.projectIds.includes(project.id), false);
        assert.equal((await readState({ collectionSubject: { type: 'company', id: item.companyId } })).projects.some(project => project.id === item.project.id), false);
        const companyContext = await analysisRepository.readAnalysisContext({ type: 'company', id: item.companyId });
        assert.equal(companyContext.projects.some(project => project.id === item.project.id), false);
        assert.equal(companyContext.materials.some(material => material.id === item.proof.saved.materialId), false);
        const projectContext = await analysisRepository.readAnalysisContext({ type: 'project', id: project.id });
        assert.equal(projectContext.materials.some(material => material.id === item.registration.materialId), false, 'A withdrawn participant no longer imports its company registry into the project aggregate');
        assert.equal((await getPool().query<{ confirmed: boolean }>('SELECT confirmed FROM participations WHERE project_id=$1', [project.id])).rows[0]!.confirmed, false);
        assert.deepEqual((await getPool().query('SELECT id,payload FROM source_versions WHERE id=$1', [item.proof.saved.sourceVersionId])).rows, capturesBefore.rows);
        assert.deepEqual((await getPool().query('SELECT id,payload FROM material_versions WHERE id=ANY($1::text[]) ORDER BY version', [versionsBefore.rows.map(row => row.id)])).rows, versionsBefore.rows);
        assert.deepEqual((await getPool().query('SELECT id,payload FROM report_versions WHERE id=ANY($1::text[]) ORDER BY id', [reportsBefore.rows.map(row=>row.id)])).rows, reportsBefore.rows);
        assert.deepEqual(project.report.history.filter(item=>historyBefore.some(previous=>previous.id===item.id)), historyBefore);
        assert.deepEqual(namedCompanyClaims(state.jobs.find(job => job.id === item.jobs.sourceJobId)!), item.proof.claims);
        assert.equal(item.proof.claims[0]!.bin, null);
      });

      await t.test('independent source claims survive one withdrawal and explicitly selected manual primary survives all automatic withdrawals', async () => {
        const item = await fixture('Независимые', '220740008021');
        const second = await sourceClaim(item.project, item.jobs, `${item.proof.sourceUrl}/second`, item.proof.html);
        await resolveNamedResearchCompany({ requestId: item.jobs.requestId, sourceJobId: item.jobs.registryJobId, query: item.name, registration: item.registration,
          claims: second.claims, materialIds: [...item.materialIds, second.saved.materialId] });
        assert.equal((await loadProject(item.project.id)).project.participants.filter(participant => participant.confirmed).length, 2);
        await withdraw(item);
        const after = await loadProject(item.project.id);
        assert.equal(after.project.participants.filter(participant => participant.confirmed).length, 1);
        assert.equal(after.project.companyId, item.companyId);
        assert.equal(after.project.namedCompanyPrimaryClaimId, second.claims[0]!.id);
        assert.deepEqual(projectTarget(after.project, after.state.companies).bins, [item.bin]);
        const manual = await fixture('Ручная', item.bin, { companyId: item.companyId, name: item.name });
        assert.equal(manual.project.namedCompanyPrimaryClaimId, undefined, 'Resolving a source must not claim an already selected manual primary');
        await withdraw(manual);
        const manualAfter = await loadProject(manual.project.id);
        assert.equal(manualAfter.project.participants.some(participant => participant.confirmed), false);
        assert.equal(manualAfter.project.companyId, item.companyId);
        assert.ok(manualAfter.state.companies.find(company => company.id === item.companyId)!.projectIds.includes(manual.project.id));
        await mutateState(state => {
          const project = state.projects.find(project => project.id === item.project.id)!;
          const participant = project.participants.find(participant => participant.confirmed)!;
          project.participants.push({ ...structuredClone(participant), id: randomUUID(), basis: 'Явная независимая привязка сотрудником', evidenceIds: [] });
        }, { scope: { projectIds: [item.project.id] } });
        await withdraw(item, second);
        const manualParticipant = await loadProject(item.project.id);
        assert.equal(manualParticipant.project.participants.filter(participant => participant.confirmed).length, 1);
        assert.equal(manualParticipant.project.companyId, item.companyId);
        assert.equal(manualParticipant.project.namedCompanyPrimaryClaimId, undefined);
        assert.deepEqual(projectTarget(manualParticipant.project, manualParticipant.state.companies).bins, [item.bin]);
      });

      await t.test('a new raw capture with the same explicit local company and role keeps the relation, but loss of that assertion does not', async () => {
        const item = await fixture('Редакция', '220740008031');
        const before = item.state.materials.find(material => material.id === item.proof.saved.materialId)!.versions;
        const originalSubject = await newProject('БывшийПредмет');
        await mutateState(state => {
          for (const id of [item.jobs.requestId, item.jobs.sourceJobId]) state.jobs.find(job => job.id === id)!.subject = { type: 'project', id: originalSubject.id };
        }, { scope: { jobIds: [item.jobs.requestId, item.jobs.sourceJobId] } });
        const updated = await webCapture(item.proof.sourceUrl, item.proof.html.replace('<main>', '<main><div></div>'), { target: targetFor(item.project) });
        assert.notEqual(updated.normalized.rawHash, item.proof.normalized.rawHash);
        const saved = await ingestSourceRecord({ ...updated, target: targetFor(item.project) });
        assert.equal(saved.sourceVersionId, item.proof.saved.sourceVersionId, 'Incidental DOM bytes do not create a new significant source version');
        const continued = await loadProject(item.project.id);
        assert.equal(continued.project.participants.filter(participant => participant.confirmed).length, 1);
        assert.equal(continued.project.companyId, item.companyId);
        assert.deepEqual(continued.state.materials.find(material => material.id === saved.materialId)!.versions.slice(0, before.length), before);
        const withoutCompany = await webCapture(item.proof.sourceUrl,
          `<html><title>${item.project.name}</title><main><h1>ЖК ${item.project.name}</h1><p>ЖК ${item.project.name} в Оскемене. Участник проекта больше не указан.</p></main></html>`, { target: targetFor(item.project) });
        assert.equal(withoutCompany.normalized.identity?.status, 'matched', 'The project remains identified; only the participant assertion is withdrawn');
        await ingestSourceRecord({ ...withoutCompany, target: targetFor(item.project) });
        const withdrawn = await loadProject(item.project.id);
        assert.equal(withdrawn.project.participants.some(participant => participant.confirmed), false);
        assert.equal(withdrawn.project.companyId, null);
      });

      await t.test('another target scoped to shared source preserves the original proof on incidental raw refresh but retracts genuine removal', async () => {
        const a = await newProject('ОбщийПервый'); const b = await newProject('ОбщийВторой');
        const aJobs = await lineage(a); const bJobs = await lineage(b);
        const aName = 'ТОО «Первая Компания Общего Графа»'; const bName = 'ТОО «Вторая Компания Общего Графа»';
        const url = 'https://project.example/named-graph/shared-source';
        const aAssertion = `<p>Застройщик ${aName} по ЖК «${a.name}» в Оскемене.</p>`;
        const bAssertion = `<p>Застройщик ${bName} по ЖК «${b.name}» в Оскемене.</p>`;
        const html = `<html><title>Строительство в Оскемене</title><main>${aAssertion}${bAssertion}</main></html>`;
        const aProof = await sourceClaim(a, aJobs, url, html);
        const aRegistration = await registrationFor(aName, '220740008032');
        const aResolved = await resolveNamedResearchCompany({ requestId: aJobs.requestId, sourceJobId: aJobs.registryJobId, query: aName,
          registration: aRegistration, claims: aProof.claims, materialIds: [aProof.saved.materialId, aRegistration.materialId] });
        assert.ok(aResolved.companyId);
        const bProof = await sourceClaim(b, bJobs, url, html);
        assert.equal(bProof.saved.materialId, aProof.saved.materialId);
        const bRegistration = await registrationFor(bName, '220740008033');
        const bResolved = await resolveNamedResearchCompany({ requestId: bJobs.requestId, sourceJobId: bJobs.registryJobId, query: bName,
          registration: bRegistration, claims: bProof.claims, materialIds: [bProof.saved.materialId, bRegistration.materialId] });
        assert.ok(bResolved.companyId);
        const versionsBefore = await getPool().query('SELECT id,payload FROM material_versions WHERE material_id=$1 ORDER BY version', [aProof.saved.materialId]);
        const refresh = await webCapture(url, html.replace('<main>', '<main><div></div>'), { target: targetFor(b) });
        assert.notEqual(refresh.normalized.rawHash, aProof.normalized.rawHash);
        assert.equal(refresh.normalized.significantHash, aProof.normalized.significantHash);
        assert.ok(refresh.normalized.text.includes(aName));
        assert.deepEqual((refresh.normalized.metadata.namedParticipants as SourceParticipant[]).map(participant => participant.name), [bName]);
        const refreshed = await ingestSourceRecord({ ...refresh, target: targetFor(b) });
        assert.equal(refreshed.sourceVersionId, aProof.saved.sourceVersionId);
        const continued = await loadProject(a.id);
        assert.equal(continued.project.participants.find(participant => participant.confirmed)!.bin, aRegistration.bin);
        assert.equal(continued.project.companyId, aResolved.companyId);
        assert.equal((await loadProject(b.id)).project.companyId, bResolved.companyId);
        const removed = await webCapture(url, html.replace(aAssertion, `<p>ЖК «${a.name}» в Оскемене. Застройщик больше не указан.</p>`), { target: targetFor(b) });
        assert.equal(removed.normalized.identity?.status, 'matched');
        assert.equal(removed.normalized.text.includes(aName), false, 'The current captured body genuinely loses A, not just its B-scoped observation list');
        assert.notEqual(removed.normalized.significantHash, aProof.normalized.significantHash);
        await ingestSourceRecord({ ...removed, target: targetFor(b) });
        const withdrawn = await loadProject(a.id);
        assert.equal(withdrawn.project.participants.some(participant => participant.confirmed), false);
        assert.equal(withdrawn.project.companyId, null);
        assert.equal((await loadProject(b.id)).project.companyId, bResolved.companyId);
        assert.equal((await getPool().query('SELECT id FROM participations WHERE project_id=$1 AND confirmed', [a.id])).rowCount, 0);
        assert.deepEqual((await getPool().query('SELECT id,payload FROM material_versions WHERE id=ANY($1::text[]) ORDER BY version',
          [versionsBefore.rows.map(row => row.id)])).rows, versionsBefore.rows);
        assert.deepEqual(namedCompanyClaims((await readState({ jobIds: [aJobs.sourceJobId] })).jobs.find(job => job.id === aJobs.sourceJobId)!), aProof.claims);
      });

      await t.test('corporate replacement retracts DOM attribution after another target refreshes the shared parent capture', async () => {
        const a = await newProject('ОбщийИздательПервый'); const b = await newProject('ОбщийИздательВторой');
        const jobs = await lineage(a);
        const name = 'ТОО «Первый Общий Издатель Графа»';
        const corporateUrl = 'https://builder.example/named-graph/shared-parent/about';
        const corporate = await webCapture(corporateUrl,
          `<html><title>О компании</title><main><p>Корпоративная страница.</p></main><footer><p>${name}</p></footer></html>`,
          { publisherIdentificationOnly: true });
        assert.ok(corporate.normalized.metadata.selfIdentification);
        const corporateSaved = await ingestSourceRecord(corporate);
        const url = 'https://project.example/named-graph/shared-dom-parent';
        const developerLinks = [{ url: corporateUrl, relation: 'developer',
          provenance: { sourceUrl: url, locator: 'html:a:0', quote: 'О застройщике' },
          selfIdentification: corporate.normalized.metadata.selfIdentification }];
        const html = `<html><title>Строительство в Оскемене</title><main><p>ЖК «${a.name}» в Оскемене.</p><p>ЖК «${b.name}» в Оскемене.</p></main><footer><a href="${corporateUrl}">О застройщике</a></footer></html>`;
        const proof = await sourceClaim(a, jobs, url, html, developerLinks);
        assert.ok(proof.claims[0]!.selfIdentification);
        const registration = await registrationFor(name, '220740008034');
        const resolved = await resolveNamedResearchCompany({ requestId: jobs.requestId, sourceJobId: jobs.registryJobId,
          query: name, registration, claims: proof.claims, materialIds: [proof.saved.materialId, corporateSaved.materialId, registration.materialId] });
        assert.ok(resolved.companyId);
        const refresh = await webCapture(url, html.replace('<main>', '<main><div></div>'), { target: targetFor(b), developerLinks });
        assert.equal(refresh.normalized.identity?.status, 'matched');
        assert.notEqual(refresh.normalized.rawHash, proof.normalized.rawHash);
        assert.equal(refresh.normalized.significantHash, proof.normalized.significantHash);
        await ingestSourceRecord({ ...refresh, target: targetFor(b) });
        assert.equal((await loadProject(a.id)).project.companyId, resolved.companyId);
        const parentBefore = await getPool().query('SELECT id,payload FROM material_versions WHERE material_id=$1 ORDER BY version', [proof.saved.materialId]);
        const replacement = await webCapture(corporateUrl,
          '<html><title>О компании</title><main><p>Корпоративная страница.</p></main><footer><p>ТОО «Другой Общий Издатель Графа»</p></footer></html>',
          { publisherIdentificationOnly: true });
        assert.notEqual(replacement.normalized.rawHash, corporate.normalized.rawHash);
        await ingestSourceRecord(replacement);
        const withdrawn = await loadProject(a.id);
        assert.equal(withdrawn.project.participants.some(participant => participant.confirmed), false);
        assert.equal(withdrawn.project.companyId, null);
        assert.equal((await getPool().query('SELECT id FROM participations WHERE project_id=$1 AND confirmed', [a.id])).rowCount, 0);
        assert.deepEqual((await getPool().query('SELECT id,payload FROM material_versions WHERE material_id=$1 ORDER BY version', [proof.saved.materialId])).rows,
          parentBefore.rows, 'Corporate replacement must invalidate the graph without refreshing or rewriting its B-scoped parent');
        assert.deepEqual(namedCompanyClaims((await readState({ jobIds: [jobs.sourceJobId] })).jobs.find(job => job.id === jobs.sourceJobId)!), proof.claims);
      });

      await t.test('redirected corporate self-proof tolerates unchanged publisher identity but removes its owned company link and project attribution on replacement', async () => {
        const item = await fixture('Издатель', '220740008041', { corporate: true });
        const corporate = item.corporate!;
        const before = (await readState({ materialIds: [corporate.materialId] })).materials.find(material => material.id === corporate.materialId)!;
        assert.equal(before.url, canonicalUrl(corporate.document.url));
        assert.notEqual(before.url, corporate.document.url, 'Literal tracking provenance and canonical material identity remain distinct');
        assert.equal(before.links.some(link => link.confirmed && link.subject.type === 'company' && link.subject.id === item.companyId), true);
        const technical = await webCapture(corporate.document.url.replace('utm_source=project', 'utm_source=refresh'),
          `<html><title>О компании</title><main><p>Обновленное оформление корпоративной страницы.</p></main><footer><p>${item.name}</p></footer></html>`,
          { publisherIdentificationOnly: true }, corporate.document.requestedUrl);
        // A project query may still be unrelated to a corporate page; its own publisher identity is independent.
        technical.normalized.identity = { status: 'unrelated', subject: null, method: 'programmatic', evidence: [], reasons: ['Corporate page is not a project page'] };
        await ingestSourceRecord({ ...technical, target: targetFor(item.project) });
        assert.equal((await loadProject(item.project.id)).project.participants.some(participant => participant.confirmed), true);
        const retained = (await readState({ materialIds: [corporate.materialId] })).materials.find(material => material.id === corporate.materialId)!;
        assert.equal(retained.links.some(link => link.confirmed && link.subject.type === 'company' && link.subject.id === item.companyId), true);
        const changed = await webCapture(corporate.document.url,
          '<html><title>О компании</title><main><p>Корпоративная страница другого юридического лица.</p></main><footer><p>ТОО «Другой Издатель Графа»</p></footer></html>',
          { publisherIdentificationOnly: true }, corporate.document.requestedUrl);
        await ingestSourceRecord(changed);
        const { project } = await loadProject(item.project.id);
        assert.equal(project.participants.some(participant => participant.confirmed), false);
        assert.equal(project.companyId, null);
        const current = (await readState({ materialIds: [corporate.materialId] })).materials.find(material => material.id === corporate.materialId)!;
        assert.equal(current.links.some(link => link.confirmed && link.subject.type === 'company' && link.subject.id === item.companyId), false, 'Publisher self-proof replacement cannot keep the previous company material link');
        assert.deepEqual(current.versions.slice(0, before.versions.length), before.versions);
        const company = (await getPool().query<{ payload: Company }>('SELECT payload FROM companies WHERE id=$1', [item.companyId])).rows[0]!.payload;
        assert.equal(company.projectIds.includes(project.id), false);
        assert.equal(company.materialIds.includes(corporate.materialId), false);
        assert.deepEqual(projectTarget(project, [company]).bins, []);
      });
    } finally {
      await closeDatabase?.();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
      for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
      Object.assign(process.env, originalEnvironment);
    }
  });
