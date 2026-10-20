import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { HomeportalRegistryCheck } from '../../analysis-contracts/src/types.js';
import { validateReport } from '../../analysis-contracts/src/validation.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import type { Material, SourceVersion } from '../../domain/src/index.js';
import type { NormalizedSourceRecord } from '../../connectors/src/types.js';
import { recordMaterialReading, withRiskE2e } from './test-support/risk-e2e-fixture.js';


/** Ordinary adapter→collector→private original→deterministic checkpoint, with controlled HTTP only. */
test('registry absence is provenance-backed, unscored, machine-only and version-local', {
  skip: process.env.SAQ_REGISTRY_CHECK_E2E_INTEGRATION !== '1', timeout: 180_000,
}, async t => {
  await withRiskE2e('registry_check', ['homeportal-search', 'gov-publications'], async f => {
    const developerName = 'ТОО «Синтетический застройщик»';
    const developerBin = '240140001299';
    const authorizedName = 'ТОО «Синтетический уполномоченный»';
    const authorizedBin = '050140003099';
    await recordMaterialReading(t, [{ kind: 'project', name: 'Синтетическая Проверка Реестра' }]);
    const { materialRelevanceMatcher } = await import('../../../apps/collector/src/context.js');
    const { agent } = mockPublicHttp(t);
    let mode: 'found' | 'empty' | 'incomplete' | 'blocked' | 'http404' | 'wrong-city' = 'found';
    const requests: { search?: string; city_id: number }[] = [];
    const api = agent.get('https://api.homeportal.kz');
    api.intercept({ path: '/api/v1/getobjects?page=1', method: 'POST' }).reply(options => {
      const request = JSON.parse(String(options.body));
      requests.push(request);
      if (mode === 'blocked' || mode === 'http404') return { statusCode: mode === 'blocked' ? 403 : 404, data: 'HTTP source access failure' };
      const rows = mode === 'found' ? [{ id: 9880001, name: 'ЖК «Синтетическая Проверка Реестра»', city_id: 73 }]
        : mode === 'wrong-city' ? [{ id: 9880002, name: 'ЖК «Синтетическая Проверка Реестра»', city_id: 1 }] : [];
      return { statusCode: 200, data: JSON.stringify({ suceess: 1, data: { objects: { current_page: 1, last_page: mode === 'incomplete' ? 2 : 1,
        total: mode === 'incomplete' ? 1 : rows.length, data: rows } } }), responseOptions: { headers: { 'content-type': 'application/json' } } };
    }).persist();
    api.intercept({ path: /^\/api\/v1\/objects-detail\/988000[12]$/ }).reply(200, options => {
      const otherCity = options.path.endsWith('2');
      return JSON.stringify({ data: { basicData: { name: 'ЖК «Синтетическая Проверка Реестра»', address: 'ул. Проверочная, 123',
        city: { id: otherCity ? 1 : 73, name: otherCity ? 'Алматы' : 'Оскемен' } }, apartmentData: [],
        companyData: { developerData: { name: developerName, bin: developerBin },
          authorizedData: { name: authorizedName, bin: authorizedBin } }, objectData: {}, locationData: {} } });
    }, { headers: { 'content-type': 'application/json' } }).persist();
    api.intercept({ path: /^\/api\/v1\/public\/objects\/988000[12]\/reports\/files$/ }).reply(200, { data: [] }, { headers: { 'content-type': 'application/json' } }).persist();
    const day = (time: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit' }).format(time);
    const now = Date.now();
    const period = `В период с ${day(now - 86_400_000).split('-').reverse().join('.')} по ${day(now + 86_400_000).split('-').reverse().join('.')}`;
    const gov = agent.get('https://www.gov.kz');
    gov.intercept({ path: '/api/v1/public/_/c/k6', method: 'POST' }).reply(204, '', { headers: { 'set-cookie': '_gk6=synthetic-public-session; Path=/; Secure' } }).persist();
    gov.intercept({ path: /^\/api\/v1\/public\/content-manager\/news\?/ }).reply(200, [{
      id: 9881001, title: 'Синтетический мониторинг: Синтетическая Проверка Реестра', projects: 'vko-gask', created_date: day(now),
      body: `<p>Управление государственного архитектурно-строительного контроля сообщает. Изолированный синтетический источник, не сведения о реальном объекте.</p><p>${period} ЖК «Синтетическая Проверка Реестра», г. Усть-Каменогорск, ул. Проверочная, 123, не имеет гарантии АО «КЖК» и разрешения МИО на привлечение денег дольщиков.</p>`,
    }], { headers: { 'content-type': 'application/json' } }).persist();

    const initial = await f.collectOnce({ sourceId: 'homeportal-search', regionId: 'oskemen', limit: 1, immediateAnalysis: true });
    assert.equal(initial.discovered, 1);
    const projectId = (await f.getPool().query<{ project_id: string }>("SELECT project_id FROM source_records WHERE source_id='homeportal-search' AND external_id='9880001'", [])).rows[0]!.project_id;
    assert.ok(projectId);
    const initialProject = await f.getProject(projectId);
    assert.ok(initialProject);
    assert.equal(initialProject.address, 'ул. Проверочная, 123');
    const developer = initialProject.participants.find(participant => participant.role === 'developer');
    const authorized = initialProject.participants.find(participant => participant.role === 'authorized_company');
    assert.equal(developer?.legalEntityName, developerName);
    assert.equal(developer?.bin, developerBin);
    assert.equal(authorized?.legalEntityName, authorizedName);
    assert.equal(authorized?.bin, authorizedBin);
    assert.ok(developer?.evidenceIds.length, 'The developer role cites this native record');
    assert.ok(authorized?.evidenceIds.length, 'The authorized-company role cites this native record');
    assert.equal(initialProject.companyName, developerName);
    assert.ok(initialProject.companyId, 'Only the developer BIN establishes the project company');
    const baseline = await f.publishProject(projectId);
    assert.equal(baseline.report.body.registryChecks?.[0]?.state, 'found');
    assert.equal(baseline.report.body.riskAssessment?.score, 0);
    const baselineRisk = baseline.report.body.riskAssessment!;

    mode = 'empty';
    const empty = await f.collectOnce({ sourceId: 'homeportal-search', projectId, limit: 1, immediateAnalysis: true });
    assert.equal(empty.access.status, 'available');
    assert.equal(empty.discovered, 0);
    assert.equal(requests.at(-1)?.search, 'Синтетическая Проверка Реестра');
    assert.equal(requests.at(-1)?.city_id, 73);
    await f.collectOnce({ sourceId: 'homeportal-search', projectId, limit: 1, immediateAnalysis: false });
    assert.equal((await f.getPool().query(
      "SELECT id FROM jobs WHERE kind='analysis' AND subject_type='project' AND subject_id=$1", [projectId],
    )).rowCount, 0, 'Registry acquisition must not enqueue project model work');
    const absent = await f.publishProject(projectId);
    const check = absent.report.body.registryChecks?.[0];
    assert.ok(check?.provenance);
    assert.equal(check.state, 'not_found');
    assert.equal(check.registry, 'khc_housing_portal');
    assert.equal(check.projectId, projectId);
    assert.equal(absent.report.body.riskAssessment?.score, baselineRisk.score);
    assert.equal(absent.report.body.riskAssessment?.zone, baselineRisk.zone);
    assert.deepEqual(absent.report.body.riskAssessment?.factors, baselineRisk.factors);
    assert.equal(absent.context.riskFacts.some(fact => fact.factor === 'R1' && fact.state === 'confirmed'), false);
    assert.deepEqual(absent.body.registry_checks, absent.context.registryChecks);
    assert.deepEqual(absent.report.body.registryChecks, absent.body.registry_checks);
    const original = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [check.provenance.sourceVersionId])).rows[0]!.payload;
    assert.ok(original.storageKey);
    const raw = await f.storage.get(original.storageKey);
    assert.equal(createHash('sha256').update(raw).digest('hex'), check.provenance.rawHash);
    assert.equal(JSON.parse(Buffer.from(raw).toString()).data.objects.total, 0);
    const privateMaterial = await f.getMaterial(check.provenance.materialId);
    assert.equal(privateMaterial?.rights, 'metadata_only');
    assert.equal(privateMaterial?.versions.find(version => version.id === check.provenance!.materialVersionId)?.publicStorageKey, null);
    assert.ok(privateMaterial?.links.some(link => link.basis.includes('Область поискового запроса')));
    assert.equal(absent.context.materials.some(material => material.id === check.provenance!.materialId), false);
    assert.equal(absent.context.sourceVersions.some(version => version.id === check.provenance!.sourceVersionId), false);
    const tampered = structuredClone(absent.body);
    tampered.registry_checks![0]!.state = 'found';
    assert.throws(() => validateReport(tampered, absent.context), /registry checks differ from the trusted machine snapshot/);

    mode = 'found';
    await f.collectOnce({ sourceId: 'homeportal-search', projectId, limit: 1, immediateAnalysis: true });
    const found = await f.publishProject(projectId);
    assert.equal(found.report.body.registryChecks?.[0]?.state, 'found');
    assert.deepEqual((await f.getReport(absent.report.id))?.body.registryChecks, absent.body.registry_checks);
    assert.equal((await f.getReport(absent.report.id))?.body.registryChecks?.[0]?.state, 'not_found');
    assert.equal(found.report.body.riskAssessment?.score, 0);
    for (const [scenario, expected] of [['incomplete', 'incomplete'], ['http404', 'failed'], ['blocked', 'blocked'], ['wrong-city', 'incomplete']] as const) {
      mode = scenario;
      await f.collectOnce({ sourceId: 'homeportal-search', projectId, limit: 1, immediateAnalysis: true });
      const result = await f.publishProject(projectId);
      assert.equal(result.report.body.registryChecks?.[0]?.state, expected);
      assert.equal(result.report.body.riskAssessment?.score, 0);
      assert.equal(result.report.body.riskAssessment?.zone, 'green');
    }
    mode = 'found';
    t.mock.method(materialRelevanceMatcher, 'run', async (candidate: NormalizedSourceRecord) => {
      assert.ok(candidate.text.includes('Синтетическая Проверка Реестра'));
      assert.ok(candidate.text.includes('ул. Проверочная, 123'));
      return { status: 'matched', subject: { type: 'project', id: projectId }, method: 'model',
        evidence: [{ sourceUrl: candidate.url, locator: 'html:synthetic-project-address', quote: candidate.text }],
        reasons: ['The acquired synthetic publication names this project and address.'] };
    });
    const alias = await f.createResearchRequest({ id: 'registry-test-admin', role: 'admin' }, { name: 'Синтетическая Проверка Реестра', cityId: 'oskemen' });
    const aliasBefore = await f.research.loadResearchSnapshot(alias.id);
    assert.ok(aliasBefore?.project);
    const aliasProjectId = aliasBefore.project.id;
    assert.notEqual(aliasProjectId, projectId);
    await f.runCollectionJob(alias.id);
    const plan = await f.research.loadResearchSnapshot(alias.id);
    const sourceJob = plan?.jobs.find(job => job.sourceId === 'homeportal-search' && job.payload.operation === 'research-source');
    assert.ok(sourceJob);
    await f.runCollectionJob(sourceJob.id);
    assert.equal((await f.research.loadResearchSnapshot(alias.id))?.root.payload.projectId, projectId);
    const aliasObservation = (await f.getPool().query<{ payload: Material }>(
      "SELECT m.payload FROM source_records r JOIN materials m ON m.id=r.material_id WHERE r.source_id='homeportal-search' AND r.external_id=$1",
      [`registry-lookup:${aliasProjectId}`],
    )).rows[0]?.payload;
    assert.ok(aliasObservation, 'The ordinary name+city source path must capture its own lookup');
    assert.equal(aliasObservation.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === projectId), false,
      'A query envelope cannot be re-matched as a source-published mention of a canonical project');
    const unperformed = await f.createResearchRequest({ id: 'registry-test-admin', role: 'admin' }, { name: 'Синтетический Ещё Не Проверенный', cityId: 'oskemen' });
    const pending = await f.research.loadResearchSnapshot(unperformed.id);
    assert.ok(pending?.project);
    const unknown = await f.analysisRepository.readAnalysisContext({ type: 'project', id: pending.project.id });
    assert.equal(unknown.registryChecks?.[0]?.state, 'not_checked');
    assert.equal(unknown.registryChecks?.[0]?.provenance, null);
    mode = 'empty';
    await f.collectOnce({ sourceId: 'homeportal-search', projectId, limit: 1, immediateAnalysis: true });
    const official = await f.collectOnce({ sourceId: 'gov-publications', projectId, limit: 1, immediateAnalysis: true });
    assert.equal(official.discovered, 1);
    for (let pass = 0; pass < 2; pass += 1) {
      const extractions = await f.getPool().query<{ id: string }>(
        "SELECT id FROM jobs WHERE kind='extract' AND status='queued' AND subject_type='material' AND subject_id=ANY($1::text[]) AND payload#>>'{payload,purpose}'='material_semantics'", [official.materials]);
      for (const extraction of extractions.rows) await f.runCollectionJob(extraction.id);
    }
    const confirmed = await f.publishProject(projectId);
    assert.equal(confirmed.report.body.registryChecks?.[0]?.state, 'not_found');
    assert.equal(confirmed.report.body.riskAssessment?.score, 35, 'The preliminary observation must not duplicate a legally confirmed R1');
    assert.equal(confirmed.report.body.riskAssessment?.factors.filter(factor => factor.code === 'R1' && factor.state === 'confirmed').length, 1);
    await f.mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.config.aiUse = false; }, { scope: { sourceIds: ['homeportal-search'] } });
    await f.collectOnce({ sourceId: 'homeportal-search', projectId: pending.project.id, limit: 1, immediateAnalysis: true });
    const machineOnly = await f.analysisRepository.readAnalysisContext({ type: 'project', id: pending.project.id });
    assert.equal(machineOnly.registryChecks?.[0]?.state, 'not_found');
    assert.equal(machineOnly.sourceVersions.length, 0, 'An AI-prohibited machine lookup remains outside model-selected inputs');
    assert.equal(machineOnly.materials.length, 0);
    await assert.rejects(() => f.analysisRepository.readAnalysisContext({ type: 'material', id: baseline.context.materials[0]!.id }),
      /ИИ не разрешена/u, 'The lookup exception must not relax the normal source permission gate');
    await f.mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.config.aiUse = true; }, { scope: { sourceIds: ['homeportal-search'] } });

    await f.mutateState(state => { state.sources.find(source => source.id === 'homeportal-search')!.config.publicFacts = false; }, { scope: { sourceIds: ['homeportal-search'] } });
    assert.equal((await f.getReport(absent.report.id))?.body.registryChecks, undefined);
    assert.equal((await f.getProject(projectId))?.report.report?.body.registryChecks, undefined);
    const archived = (await f.getPool().query<{ checks: HomeportalRegistryCheck[] }>("SELECT analysis_body->'registry_checks' AS checks FROM report_versions WHERE id=$1", [absent.report.id])).rows[0]!.checks;
    assert.deepEqual(archived, absent.body.registry_checks, 'Revocation hides projection, not frozen history');
    assert.equal((await f.analysisRepository.readAnalysisContext({ type: 'project', id: projectId })).registryChecks?.[0]?.state, 'not_checked');
  });
});
