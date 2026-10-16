import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AnalysisReport, AnalysisRunner, RiskAssessment } from '../../analysis-contracts/src/types.js';
import type { ProgressMeasurementCandidate } from '../../connectors/src/progress-facts.js';
import type { HttpRequestOptions, HttpResult } from '../../connectors/src/types.js';
import type { DurableJob, Material, MaterialVersion, Project, ReportVersion } from '../../domain/src/index.js';
import type { StoredAnalysisRun } from './state.js';
import { recordedResult } from './test-support/recovery-fixture.js';
import { withRiskE2e, type RiskE2ePublication } from './test-support/risk-e2e-fixture.js';

const fetchedAt = '2026-10-15T12:00:00.000Z';
const address = 'ул. Синтетическая, 17';

type Scenario = { id: string; form: 'two_sources' | 'inspection'; observedPart?: 'Б'; observedDate?: string; claim?: 'budget' | 'plan'; positive: boolean };
type Page = { html: string; statements: string[] };

/** Authored external website fixtures, not normalization results, expected metadata or pre-bound materials. */
function documents(scenario: Scenario, name: string): { pages: Map<string, Page>; hits: string[]; progressUrls: string[]; decoys: string[] } {
  const base = `https://synthetic-progress.example.org/${scenario.id}`;
  const catalog = `${base}/project`;
  const developer = `https://synthetic-developer.example.org/${scenario.id}/project`;
  const inspection = `https://www.gov.kz/synthetic-progress/${scenario.id}/inspection`;
  const decoys = [`${base}/other-project`, `${base}/other-city`];
  const pages = new Map<string, Page>();
  const page = (title: string, statement: string, ownSite = false): Page => ({
    html: `<html><head><title>${title}</title>${ownSite ? '' : '<meta name="author" content="Синтетическая независимая инспекция">'}</head><body>${ownSite ? '<main>' : '<article>'}<h1>${title}</h1><p>Искусственный документ интеграционного теста, не сведения о реальном объекте.</p><p id="measurement">${statement}</p>${ownSite ? '</main>' : '</article>'}</body></html>`,
    statements: [statement],
  });
  const object = `ЖК «${name}» в Оскемене, ${address}`;
  if (scenario.form === 'inspection') {
    const statement = `${object}, в целом. По состоянию на 01.10.2026 по заявлению застройщика строительная готовность составляет 80%. Независимая проверка установила на дату 10.10.2026: фактическая строительная готовность составляет 40%.`;
    pages.set(inspection, page(`Проверка ЖК «${name}» в Оскемене`, statement));
  } else {
    const claimedMetric = scenario.claim === 'budget' ? 'освоение бюджета составляет 80%' : scenario.claim === 'plan' ? 'плановая строительная готовность составляет 100%' : 'строительная готовность составляет 80%';
    const claimed = `${object}, ${scenario.observedPart ? 'блок А' : 'в целом'}: на дату 01.10.2026 ${claimedMetric}.`;
    const observed = `${object}, ${scenario.observedPart ? `блок ${scenario.observedPart}` : 'в целом'}. Независимая проверка на дату ${scenario.observedDate ?? '01.10.2026'} установила: строительная готовность составляет 40%.`;
    // Ownership is discovered from this real DOM anchor and the acquired dedicated destination, never configured by the test.
    pages.set(catalog, { html: `<html><head><title>ЖК «${name}» в Оскемене</title></head><body><main><h1>ЖК «${name}»</h1><p>${object}.</p><p>Адрес: ${address}.</p><a href="${developer}">Сайт ЖК «${name}»</a><p>Синтетический каталог интеграционного теста.</p></main></body></html>`, statements: [] });
    pages.set(developer, page(`ЖК «${name}» в Оскемене`, claimed, true));
    pages.set(inspection, page(`Проверка ЖК «${name}» в Оскемене`, observed));
  }
  pages.set(decoys[0]!, page('Проверка другого ЖК в Оскемене', 'ЖК «Чужой синтетический объект» в Оскемене, ул. Посторонняя, 99, в целом. По состоянию на 01.10.2026 по заявлению застройщика строительная готовность составляет 100%. Независимая проверка установила: строительная готовность составляет 0%.'));
  pages.set(decoys[1]!, page(`Проверка ЖК «${name}» в Алматы`, `ЖК «${name}» в Алматы, ул. Другая, 99, в целом. По состоянию на 01.10.2026 по заявлению застройщика строительная готовность составляет 100%. Независимая проверка установила: строительная готовность составляет 0%.`));
  return { pages, hits: [...(scenario.form === 'inspection' ? [inspection] : [catalog, inspection]), ...decoys],
    progressUrls: scenario.form === 'inspection' ? [inspection] : [developer, inspection], decoys };
}

/**
 * One owned PostgreSQL/Redis/storage fixture; external HTTP/model transport only, no paid model call.
 * Requires PostgreSQL CREATE DATABASE permission and Docker for the disposable bounded Redis container.
 * Run serially with sibling E2E files:
 * SAQ_PROGRESS_E2E_INTEGRATION=1 npx tsx --test --test-concurrency=1 packages/db/src/progress-e2e.integration.test.ts
 */
test('name and city discover synthetic original progress documents and publish cited R5 only for qualified comparable physical measurements', { skip: process.env.SAQ_PROGRESS_E2E_INTEGRATION !== '1', timeout: 240_000 }, async t => {
  await withRiskE2e('progress', ['homeportal-search', 'public-web-search'], async f => {
    // Explicit DOM anchors and literal measurements need no optional page-review model. No local key file or paid service is contacted.
    process.env.ANALYSIS_API_KEY = '';
    process.env.ANALYSIS_API_KEY_FILE = 'synthetic-progress-no-client-key';
    process.env.SAQ_ROOT_DIR = process.env.STORAGE_DIR;
    process.env.ANALYSIS_SERVICE_TOKEN = '';
    const scenarios: Scenario[] = [
      { id: 'two-qualified-sources', form: 'two_sources', positive: true },
      { id: 'explicit-inspection-comparison', form: 'inspection', positive: true },
      { id: 'different-part', form: 'two_sources', observedPart: 'Б', positive: false },
      { id: 'different-day', form: 'two_sources', observedDate: '02.10.2026', positive: false },
      { id: 'budget-not-physical', form: 'two_sources', claim: 'budget', positive: false },
      { id: 'plan-not-achieved', form: 'two_sources', claim: 'plan', positive: false },
    ];
    let invocations = 0;
    const runner: AnalysisRunner = { id: 'recorded-synthetic-progress', version: 'recorded-synthetic-progress-1', async run(_request, prepared, options) {
      invocations++;
      const fragment = prepared.context.evidence[0]!;
      // Bound only the recorded transport's exact quotation. The real prepared context/factors and pipeline allowlist stay untouched.
      const response = recordedResult({ ...prepared, context: { ...prepared.context, evidence: [{ ...fragment, text: fragment.text.slice(0, 64) }] } }, `synthetic-progress-${invocations}`);
      await options.onSession?.(response.sessionId);
      return response;
    } };
    for (const [index, scenario] of scenarios.entries()) await t.test(`synthetic ${scenario.positive ? 'positive' : 'negative'}: ${scenario.id}`, async () => {
      const name = `Синтетический прогресс ${scenario.id}`;
      const website = documents(scenario, name);
      const nativeId = String(980100 + index); // This ID exists only in the external registry reply, never in the research request.
      const participantBins = [`2401400012${String(index).padStart(2, '0')}`, `0501400030${String(index).padStart(2, '0')}`];
      const requests: { url: string; options?: HttpRequestOptions }[] = [];
      const nativeDetail = { success: true, data: { basicData: { name, address, city: { id: 73, name: 'Оскемен' } }, apartmentData: [],
        companyData: { developerData: { name: 'ТОО «Синтетический застройщик»', bin: participantBins[0] },
          technicalSupervisingData: { name: 'ТОО «Синтетический технический надзор»', bin: participantBins[1] } } } };
      const transport = t.mock.method(f.SafeHttpClient.prototype, 'request', async (url: string, options?: HttpRequestOptions): Promise<HttpResult> => {
        requests.push({ url, options });
        const parsed = new URL(url);
        let body: string;
        let contentType: string;
        if (parsed.hostname === 'api.homeportal.kz') {
          contentType = 'application/json';
          if (parsed.pathname === '/api/v1/getobjects') {
            assert.equal(options?.method, 'POST');
            assert.deepEqual(options.json, { city_id: 73, search: name, is_paginate: 1 });
            assert.equal(parsed.searchParams.get('page'), '1');
            body = JSON.stringify({ success: true, data: { objects: { data: [{ id: nativeId, name }, { id: '989999', name: 'Совсем другой синтетический комплекс' }], current_page: 1, last_page: 1 } } });
          } else if (parsed.pathname === `/api/v1/objects-detail/${nativeId}`) {
            body = JSON.stringify(nativeDetail);
          } else {
            assert.equal(parsed.pathname, `/api/v1/public/objects/${nativeId}/reports/files`);
            body = JSON.stringify({ success: true, data: [] });
          }
        } else if (parsed.hostname === 'lite.duckduckgo.com') {
          const query = new URLSearchParams(typeof options?.body === 'string' ? options.body : new TextDecoder().decode(options?.body)).get('q')!;
          assert.ok((query.includes(name) || query.includes(address)) && /Оскемен|Усть-Каменогорск/iu.test(query));
          contentType = 'text/html';
          // Even decoys have a convincing index title/snippet. Only acquired publisher bodies may establish identity or progress.
          body = `<html><body><table>${website.hits.map((url, position) => `<tr><td>${position + 1}.</td><td><a rel="nofollow" class="result-link" href="${url}">ЖК «${name}» в Оскемене</a></td></tr><tr><td></td><td class="result-snippet">ЖК «${name}» в Оскемене: заявлено 100%, проверкой установлено 0%. Искусственный индекс, не источник измерений.</td></tr>`).join('')}</table></body></html>`;
        } else {
          const page = website.pages.get(url);
          assert.ok(page, `Unexpected external URL: ${url}`);
          contentType = 'text/html; charset=utf-8';
          body = page.html;
        }
        return { access: { status: 'available', message: 'Authored synthetic HTTP response, no network request', checkedAt: fetchedAt, httpStatus: 200 },
          document: { url, requestedUrl: url, body: Buffer.from(body), contentType, fetchedAt, status: 200, headers: {} } };
      });
      try {
        // The ordinary user input contains ONLY the name and city; no URLs, IDs, company, parts, measurements or expected risk metadata.
        const accepted = await f.createResearchRequest({ id: 'synthetic-progress-admin', role: 'admin' }, { name, cityId: 'oskemen' });
        const pending = (await f.readResearchRequest(accepted.id))!;
        const initial = (await f.getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [pending.projectId])).rows[0]!.payload;
        assert.equal(initial.identityStatus, 'needs_review');
        assert.equal(initial.address, '');
        assert.deepEqual(initial.sourceUrls, []);
        assert.deepEqual(initial.parts, []);
        assert.deepEqual(initial.participants, []);
        assert.equal(initial.companyId, null);
        await f.runCollectionJob(accepted.id);
        const children = (await f.getPool().query<{ payload: DurableJob }>("SELECT payload FROM jobs WHERE payload->'payload'->>'researchRequestId'=$1 AND payload->'payload'->>'operation'='research-source'", [accepted.id])).rows.map(row => row.payload);
        assert.deepEqual(children.map(job => job.sourceId).sort(), ['homeportal-search', 'public-web-search']);
        for (const sourceId of ['homeportal-search', 'public-web-search']) {
          const child = children.find(job => job.sourceId === sourceId)!;
          let completed = false;
          // Resume the real bounded cursor, including decoy acquisition beyond the first four returned records.
          for (let pass = 0; pass < 4; pass++) {
            await f.runCollectionJob(child.id);
            const job = (await f.getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
            if (job.status === 'completed') { completed = true; break; }
            assert.equal(job.status, 'queued', JSON.stringify(job));
          }
          assert.ok(completed, `Real ${sourceId} discovery did not finish its bounded synthetic cursor`);
        }
        const research = (await f.readResearchRequest(accepted.id))!;
        const project = (await f.getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [research.projectId])).rows[0]!.payload;
        assert.equal(project.identityStatus, 'confirmed');
        assert.equal(project.name, name);
        assert.equal(project.address, address);
        assert.deepEqual(project.parts, []);
        assert.deepEqual(project.participants.filter(participant => participant.confirmed).map(participant => participant.bin).sort(), [...participantBins].sort());
        assert.ok(project.participants.every(participant => participant.validTo === null && participant.evidenceIds.length > 0));
        assert.ok(requests.some(request => new URL(request.url).pathname === '/api/v1/getobjects'));
        assert.ok(requests.some(request => new URL(request.url).hostname === 'lite.duckduckgo.com'));
        assert.ok(website.progressUrls.every(url => requests.some(request => request.url === url)));
        assert.ok(website.decoys.every(url => requests.some(request => request.url === url)));
        assert.equal(requests.some(request => request.url.includes('/objects-detail/989999')), false);

        const beforePublication = invocations;
        const publications: RiskE2ePublication[] = [];
        let finalReportId: string | undefined;
        // Material publication can enqueue dependent project analyses before the final aggregate.
        // Drain real dependency-ready research jobs, not an invented one-material/one-project schedule.
        for (let pass = 0; pass < 32; pass++) {
          await f.reconcileResearchRequest(accepted.id);
          const root = (await f.getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [accepted.id])).rows[0]!.payload;
          const progress = f.research.researchProgress(root);
          if (progress.finishedAt) { finalReportId = progress.reportId; break; }
          const queued = (await f.getPool().query<{ payload: DurableJob }>(
            "SELECT payload FROM jobs WHERE kind='analysis' AND status='queued' AND payload->'payload'->>'researchRequestId'=$1 ORDER BY CASE WHEN subject_type='material' THEN 0 ELSE 1 END,created_at,id", [accepted.id],
          )).rows.map(row => row.payload).filter(job => !job.cancelRequested && !job.payload.supersededByJobId);
          const dependencies = (await f.getPool().query<{ id: string; status: string }>(
            'SELECT id,status FROM jobs WHERE id=ANY($1::text[])', [queued.flatMap(job => job.dependencies)],
          )).rows;
          const completed = new Set(dependencies.filter(job => job.status === 'completed').map(job => job.id));
          const next = queued.find(job => job.dependencies.every(id => completed.has(id)));
          assert.ok(next?.subject, 'Research must have a real dependency-ready analysis until its report is finished');
          publications.push(await f.publish(next.subject, runner, next.inputVersionIds, next.id));
        }
        assert.ok(finalReportId, 'The ordinary research coordinator must finish with its published aggregate');
        const publication = publications.find(publication => publication.report.id === finalReportId);
        assert.ok(publication);
        const { report, body, runId, prepared } = publication;
        const finishedResearch = (await f.readResearchRequest(accepted.id))!;
        assert.ok(['completed', 'partial'].includes(finishedResearch.status));
        assert.ok(finishedResearch.finishedAt);
        assert.equal(finishedResearch.reportUrl, `/reports/${encodeURIComponent(report.id)}`);
        assert.equal(finishedResearch.projectUrl, `/projects/${encodeURIComponent(project.id)}`);
        const context = prepared.context;
        assert.ok(invocations - beforePublication >= context.materials.length + 1);
        assert.equal(context.materialReports.length, context.materials.length);
        assert.deepEqual([...context.scope.companyBins].sort(), [...participantBins].sort());
        assert.deepEqual(context.scope.partIds, []);
        assert.ok(context.sourceVersions.every(source => source.identityStatus === 'verified'));
        assert.ok(context.sourceVersions.every(source => !website.decoys.includes(source.sourceUrl ?? '')));
        const selectedIds = context.sourceVersions.map(source => source.id).sort();
        const materials = (await f.getPool().query<{ payload: Material }>('SELECT payload FROM materials WHERE id=ANY($1::text[])', [context.materials.map(material => material.id)])).rows.map(row => row.payload);
        assert.deepEqual(materials.map(material => material.versions.find(version => version.id === material.currentVersionId)!.sourceVersionId).sort(), selectedIds);
        const progressCaptures: { material: Material; version: MaterialVersion; measurements: ProgressMeasurementCandidate[] }[] = [];
        for (const url of website.progressUrls) {
          const material = materials.find(material => material.url === url)!;
          assert.ok(material, `The acquired source is absent from the selected aggregate: ${url}`);
          const version = material.versions.find(version => version.id === material.currentVersionId)!;
          const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
          assert.equal(links.length, 1);
          assert.deepEqual(links[0]!.subject, { type: 'project', id: project.id });
          assert.deepEqual(links[0]!.partIds, []);
          assert.ok(links[0]!.basis.startsWith('auto:source-identity:'));
          assert.equal(material.rights, 'public');
          assert.equal(version.metadata!.publicFactsPermitted, true);
          assert.equal(version.metadata!.rawPublicDisplay, false);
          assert.ok(version.storageKey);
          const raw = await f.storage.get(version.storageKey);
          assert.equal(Buffer.from(raw).toString('utf8'), website.pages.get(url)!.html);
          assert.equal(version.rawHash, createHash('sha256').update(raw).digest('hex'));
          const measurements = (version.metadata!.progressMeasurements ?? []) as ProgressMeasurementCandidate[];
          const projection = JSON.parse(version.text) as { sourceUrl: string; progressMeasurements?: ProgressMeasurementCandidate[] };
          assert.equal(projection.sourceUrl, url);
          assert.deepEqual(projection.progressMeasurements ?? [], measurements);
          const reading = context.readingContexts.find(reading => reading.materialId === material.id)!;
          assert.equal(reading.materialVersionId, version.id);
          assert.equal(reading.sourceVersionId, version.sourceVersionId);
          assert.ok(website.pages.get(url)!.statements.every(statement => reading.text.includes(statement)));
          for (const measurement of measurements) for (const proofs of Object.values(measurement.provenance)) {
            assert.deepEqual(proofs, [{ sourceUrl: url, page: 1, locator: 'html:id:measurement', quote: website.pages.get(url)!.statements[0] }]);
          }
          progressCaptures.push({ material, version, measurements });
        }
        const actualMeasurements = progressCaptures.flatMap(capture => capture.measurements);
        assert.deepEqual(actualMeasurements.map(measurement => [measurement.role, measurement.readyPercent, measurement.measuredAt, measurement.extent, measurement.partLabel]),
          scenario.form === 'inspection' ? [['developer_statement', 80, '2026-10-01', 'whole_project', null], ['independent_measurement', 40, '2026-10-10', 'whole_project', null]] :
            [...(scenario.claim ? [] : [['developer_statement', 80, '2026-10-01', scenario.observedPart ? 'part_set' : 'whole_project', scenario.observedPart ? 'блок А' : null]]),
              ['independent_measurement', 40, scenario.observedDate ? '2026-10-02' : '2026-10-01', scenario.observedPart ? 'part_set' : 'whole_project', scenario.observedPart ? 'блок Б' : null]], scenario.id);
        assert.ok(actualMeasurements.every(measurement => measurement.metricKind === 'overall_physical_readiness' && measurement.measurementBasisId === 'overall_physical_readiness'));
        if (scenario.form === 'two_sources') {
          const developer = progressCaptures[0]!;
          assert.ok(developer.version.metadata!.websitePresence);
          assert.equal(developer.version.metadata!.discoveredOn, website.hits[0]);
        }
        // Raw part labels remain source assertions. The product does not automatically assign partIds; never repair that gap in the test.
        if (scenario.observedPart) assert.deepEqual(actualMeasurements.map(measurement => measurement.partLabel), ['блок А', 'блок Б']);

        const stored = (await f.getPool().query<{ payload: ReportVersion; analysis_body: AnalysisReport }>('SELECT payload,analysis_body FROM report_versions WHERE id=$1', [report.id])).rows[0]!;
        const run = (await f.getPool().query<{ payload: StoredAnalysisRun }>('SELECT payload FROM analysis_runs WHERE id=$1', [runId])).rows[0]!.payload;
        assert.equal(run.status, 'published');
        assert.equal(run.reportId, report.id);
        assert.deepEqual(run.stages.prepared, prepared);
        const validated = run.stages.validated as { body: AnalysisReport; risk: RiskAssessment };
        assert.deepEqual(validated.body, stored.analysis_body);
        assert.deepEqual(body, stored.analysis_body);
        assert.deepEqual(await f.getReport(report.id), stored.payload);
        assert.deepEqual(report.inputVersionIds, selectedIds);
        assert.deepEqual(body.source_versions, selectedIds);
        assert.deepEqual(report.body.sourceFacts, context.sourceFacts);
        assert.deepEqual(body.source_facts, context.sourceFacts);
        const risk = report.body.riskAssessment!;
        const publicFactor = risk.factors.find(factor => factor.code === 'R5')!;
        const scoredFactor = validated.risk.factors.find(factor => factor.id === 'R5')!;
        const derived = context.riskFacts.filter(fact => fact.factor === 'R5');
        assert.equal(derived.length, scenario.positive ? 1 : 0, scenario.id);
        assert.equal(risk.score, scenario.positive ? 10 : 0, scenario.id);
        assert.deepEqual(risk.factors.filter(factor => factor.state === 'confirmed').map(factor => factor.code), scenario.positive ? ['R5'] : [], scenario.id);
        const consumer = (await f.getProject(project.id))!;
        assert.equal(consumer.score, risk.score);
        assert.equal(consumer.report.status, 'ready');
        assert.deepEqual(consumer.risk!.factors.find(factor => factor.code === 'R5'), publicFactor);
        const progressFacts = report.body.sourceFacts!.filter(fact => fact.key.startsWith('progress.'));
        assert.deepEqual(progressFacts.filter(fact => fact.key === 'progress.readyPercent').map(fact => fact.value).sort(), scenario.claim ? ['40'] : ['40', '80']);
        for (const { material, version, measurements } of progressCaptures) for (const [index, measurement] of measurements.entries()) {
          const source = context.sourceVersions.find(source => source.id === version.sourceVersionId)!;
          const fragment = version.fragments.find(fragment => fragment.public && fragment.text === version.text)!;
          const facts = progressFacts.filter(fact => fact.materialId === material.id && fact.group.kind === 'record' && fact.group.index === index);
          assert.deepEqual(Object.fromEntries(facts.map(fact => [fact.key, fact.value])), Object.fromEntries(
            ['readyPercent', 'measuredAt', 'metricLabel', 'denominatorLabel', 'objectLabel', 'partLabel', 'attributionLabel', 'role']
              .filter(key => measurement[key as keyof ProgressMeasurementCandidate] !== null)
              .map(key => [`progress.${key}`, String(measurement[key as keyof ProgressMeasurementCandidate])])));
          for (const fact of facts) {
            assert.equal(fact.sourceId, 'public-web-search');
            assert.equal(fact.materialVersionId, version.id);
            assert.equal(fact.sourceVersionId, version.sourceVersionId);
            assert.equal(fact.extractionVersion, version.extractionVersion);
            assert.deepEqual(fact.scope, source.scope);
            assert.ok(fact.evidence.length > 0, `A published ${fact.key} must retain its original proof`);
            for (const citation of fact.evidence) {
              assert.equal(citation.evidenceId, fragment.id);
              assert.equal(citation.sourceVersionId, source.id);
              assert.ok(citation.start >= 0 && citation.end > citation.start);
              assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
            }
          }
        }
        if (scenario.positive) {
          const fact = derived[0]!;
          assert.equal(fact.state, 'confirmed');
          assert.equal(fact.criterion, 'comparable_progress_gap');
          assert.equal(fact.verifiedBy, 'deterministic');
          // Legal participant BINs were acquired from the registry; a physical project comparison must not require publisher-company equality.
          assert.deepEqual(fact.scope, { projectId: project.id, partIds: [], companyBins: [] });
          const measurementSourceIds = [...new Set(progressCaptures.map(capture => capture.version.sourceVersionId))].sort();
          assert.deepEqual({ advertised: fact.details!.advertisedReadyPercent, observed: fact.details!.observedReadyPercent, advertisedAt: fact.details!.advertisedAt,
            observedAt: fact.details!.observedAt, comparable: fact.details!.comparable, metricKind: fact.details!.metricKind, measurementBasisId: fact.details!.measurementBasisId,
            method: fact.details!.verificationMethod, sourceVersionIds: [...fact.details!.sourceVersionIds as string[]].sort() },
          { advertised: 80, observed: 40, advertisedAt: '2026-10-01', observedAt: scenario.form === 'inspection' ? '2026-10-10' : '2026-10-01', comparable: true,
            metricKind: 'overall_physical_readiness', measurementBasisId: 'overall_physical_readiness', method: 'documented_readiness_pair_v1', sourceVersionIds: measurementSourceIds });
          assert.equal(typeof fact.details!.comparisonBasis, 'string');
          assert.ok((fact.details!.comparisonBasis as string).trim());
          const expectedLineage = progressCaptures.flatMap(({ material, version, measurements }) => measurements.map(measurement => {
            const source = context.sourceVersions.find(source => source.id === version.sourceVersionId)!;
            const fragment = version.fragments.find(fragment => fragment.public && fragment.text === version.text)!;
            const citations = fact.evidence.filter(citation => citation.evidenceId === fragment.id && citation.sourceVersionId === source.id);
            const originalValueQuote = measurement.provenance.value[0]!.quote;
            assert.ok(citations.some(citation => {
              try { return JSON.parse(citation.quote) === originalValueQuote; }
              catch { return citation.quote === originalValueQuote; }
            }), 'Every compared measurement needs its own original value quotation, not a copied JSON serialization');
            for (const citation of citations) {
              assert.ok(citation.start >= 0 && citation.end > citation.start);
              assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
            }
            return { id: measurement.id, role: measurement.role, materialId: material.id, materialVersionId: version.id, sourceVersionId: source.id,
              extractionVersion: version.extractionVersion, rawHash: version.rawHash, sourceUrl: source.sourceUrl, sourceScope: source.scope, measuredAt: measurement.measuredAt,
              extent: measurement.extent, objectLabel: measurement.objectLabel, partLabel: measurement.partLabel, provenance: measurement.provenance,
              ...(measurement.comparison ? { comparison: measurement.comparison } : {}) };
          }));
          assert.deepEqual([...new Set(fact.evidence.map(citation => citation.sourceVersionId))].sort(), measurementSourceIds);
          assert.deepEqual(fact.details!.progressMeasurements, expectedLineage);
          assert.deepEqual(scoredFactor.evidence, fact.evidence);
          assert.equal(scoredFactor.weight, 10);
          assert.equal(publicFactor.weight, 10);
          assert.equal(publicFactor.state, 'confirmed');
          assert.deepEqual(publicFactor.evidenceIds, fact.evidence.map(citation => citation.evidenceId));
          assert.equal(publicFactor.explanation, fact.explanation);
          assert.equal(scoredFactor.explanation, fact.explanation);
          assert.ok(publicFactor.explanation.includes('80%') && publicFactor.explanation.includes('40%'));
          assert.equal(new Set(expectedLineage.map(measurement => measurement.sourceVersionId)).size, scenario.form === 'inspection' ? 1 : 2);
        } else {
          assert.equal(publicFactor.state, 'unknown', scenario.id);
          assert.deepEqual(publicFactor.evidenceIds, []);
          assert.deepEqual(scoredFactor.evidence, []);
          assert.ok(validated.risk.unknownFactors.includes('R5'));
        }
      } finally {
        transport.mock.restore();
      }
    });
  });
});
