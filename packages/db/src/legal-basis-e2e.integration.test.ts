import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AnalysisRunner, EvidenceCitation, Finding, AnalysisContext } from '../../analysis-contracts/src/types.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import type { DurableJob, MaterialVersion, Project, SourceVersion } from '../../domain/src/index.js';
import { recordedResult } from './test-support/recovery-fixture.js';
import { recordMaterialReading, withRiskE2e } from './test-support/risk-e2e-fixture.js';
import type { RiskE2eFixture, RiskE2eCheckpoint } from './test-support/risk-e2e-fixture.js';

interface Publication { id: number; title: string; body?: string; created_date: string; projects: string }
interface Scenario {
  name: string;
  address: string;
  nativeId: number;
  publications: Publication[];
  permit?: { number: string; issuedAt: string };
  deniedArticleId?: number;
}
const actor = { id: 'synthetic-legal-basis-admin', role: 'admin' as const };
const routes = ['khc_guarantee', 'mio_bank_participation', 'mio_after_frame'];
const noticeIntro = 'Управление государственного архитектурно-строительного контроля сообщает. Изолированная синтетическая публикация, не сведения о реальном объекте.';
const officialUrl = (id: number) => `https://www.gov.kz/memleket/entities/vko-gask/press/news/details/${id}?lang=ru`;
const nativeUrl = (id: number) => `https://homeportal.kz/ru/projects/${id}`;
const localDay = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const printedDay = (value: string) => value.split('-').reverse().join('.');

/** Model transport only: reproduce every actual bounded source line, without reading riskFacts,
 * deciding a legal route, manufacturing an event date or returning any factor/score in the narrative.
 */
const runner: AnalysisRunner = {
  id: 'recorded-synthetic-legal-basis', version: 'recorded-synthetic-legal-basis-1',
  async run(_request, prepared, options) {
    const result = recordedResult(prepared, `synthetic-legal-basis-${prepared.context.subject.id}`);
    const context = prepared.context;
    const findings: Finding[] = context.evidence.flatMap((fragment, fragmentIndex) => {
      const version = context.sourceVersions.find(version => version.id === fragment.sourceVersionId)!;
      return [...fragment.text.matchAll(/[^\n]+/gu)].filter(match => match[0].trim()).map((match, lineIndex) => {
        const quote = match[0].trim();
        assert.ok(quote.length <= 600, 'Synthetic report lines must remain public exact quotations, not clipped source text');
        const start = match.index! + match[0].indexOf(quote);
        return { id: `source-${fragmentIndex}-${lineIndex}`, type: 'source_fact', subject: context.subject,
          scope: { ...version.scope, partIds: context.scope.partIds.filter(id => version.scope.partIds.includes(id)),
            companyBins: context.scope.companyBins.filter(bin => version.scope.companyBins.includes(bin)) },
          event_at: version.eventAt ?? version.issuedAt, title: 'Сведения сохраненного источника',
          explanation: 'Точная цитата; дата публикации и дата получения не подменяют дату события.',
          evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start, end: start + quote.length }],
          legal: [], legal_conclusion: false, extraction_confidence: 'high' };
      });
    });
    assert.ok(findings.length);
    result.narrative = { ...result.narrative,
      summary: [{ text: 'Сохранены фактические утверждения синтетических источников; их правовая оценка не выводится моделью.', finding_ids: findings.map(finding => finding.id) }],
      findings,
      timeline: findings.filter(finding => finding.event_at).map(finding => ({ event_at: finding.event_at,
        text: 'Дата указана в сохраненном источнике.', finding_ids: [finding.id], resolves_finding_id: null })),
      unknowns: [{ text: 'Изолированные синтетические источники не устанавливают текущий статус реального объекта.', finding_ids: findings.map(finding => finding.id) }],
      coverage: { ...result.narrative.coverage, earliest_event_at: findings.flatMap(finding => finding.event_at ? [finding.event_at] : []).sort()[0] ?? null },
    };
    await options.onSession?.(result.sessionId);
    return result;
  },
};

/** Refresh the real current evidence checkpoint after ordinary source collection. */
async function publishResearch(f: RiskE2eFixture, requestId: string): Promise<RiskE2eCheckpoint> {
  await f.finishCollection(requestId);
  const snapshot = await f.research.loadResearchSnapshot(requestId);
  assert.ok(snapshot?.project);
  assert.ok(snapshot.progress.finishedAt, 'Collection must finish without waiting for material or project reports');
  return f.publishProject(snapshot.project.id);
}

async function assertPublishedRisk(f: RiskE2eFixture, publication: RiskE2eCheckpoint, projectId: string, state: 'confirmed' | 'unknown', score: number) {
  const risk = publication.report.body.riskAssessment;
  assert.ok(risk);
  assert.equal(risk.score, score);
  assert.equal(risk.zone, score ? 'yellow' : 'green');
  assert.equal(risk.unknownCount, state === 'unknown' ? 6 : 5);
  const factor = risk.factors.find(factor => factor.code === 'R1');
  assert.ok(factor);
  assert.equal(factor.state, state);
  assert.equal(factor.weight, 35);
  assert.ok(risk.factors.filter(factor => factor.code !== 'R1').every(factor => factor.state === 'unknown'), 'No unrelated score may be donated by discovery decoys or native identity fields');
  const project = await f.getProject(projectId);
  assert.ok(project);
  assert.equal(project.score, score);
  assert.equal(project.risk?.factors.find(factor => factor.code === 'R1')?.state, state);
  assert.equal(project.report.report?.id, publication.report.id);
  assert.equal(project.report.status, 'ready');
  assert.deepEqual((await f.getReport(publication.report.id))?.body.riskAssessment, risk);
  assert.deepEqual(new Set(publication.report.inputVersionIds), new Set(publication.context.sourceVersions.map(version => version.id)));
  assert.deepEqual(publication.body.source_versions, publication.report.inputVersionIds);
  assert.equal(publication.body.observation_cutoff_at, publication.context.observationCutoffAt);
  assert.deepEqual(factor.evidenceIds, publication.context.riskFacts.find(fact => fact.factor === 'R1')?.evidence.map(citation => citation.evidenceId) ?? []);
  if (state === 'unknown') {
    assert.deepEqual(factor.evidenceIds, [], 'No previous denial may survive as confirmed evidence after an incomplete or contradictory check');
    assert.equal(publication.context.riskFacts.some(fact => fact.factor === 'R1'), false);
    assert.match(factor.explanation, /недостаточно/iu);
  }
  return factor;
}

async function assertCitation(f: RiskE2eFixture, publication: Pick<RiskE2eCheckpoint, 'report' | 'context'>, citation: EvidenceCitation, projectId: string, sourceId: string, expectedUrl: string) {
  const row = (await f.getPool().query<{
    material_id: string; material_version_id: string; extraction_version: string; text_content: string;
    public: boolean; source_id: string; project_id: string; normalized_url: string; current_version_id: string;
  }>(`SELECT e.material_id,e.material_version_id,e.extraction_version,e.text_content,e.public,
       s.source_id,s.project_id,s.normalized_url,m.current_version_id
      FROM evidence_fragments e JOIN source_versions v ON v.id=e.source_version_id
      JOIN source_records s ON s.id=v.source_record_id JOIN materials m ON m.id=e.material_id
      WHERE e.id=$1 AND v.id=$2`, [citation.evidenceId, citation.sourceVersionId])).rows[0];
  assert.ok(row);
  assert.equal(row.source_id, sourceId);
  assert.equal(row.normalized_url, expectedUrl);
  assert.equal(row.project_id, projectId);
  assert.equal(row.public, true);
  assert.equal(row.current_version_id, row.material_version_id);
  assert.equal(row.text_content.slice(citation.start, citation.end), citation.quote);
  assert.equal(publication.context.evidence.find(fragment => fragment.id === citation.evidenceId)?.extractionVersion, row.extraction_version);
  const material = await f.getMaterial(row.material_id);
  assert.ok(material);
  assert.equal(material.url, expectedUrl);
  assert.equal(material.sourceId, sourceId);
  assert.ok(material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === projectId));
  const publicCitations = publication.report.body.findings.flatMap(finding => finding.evidenceCitations ?? []);
  assert.ok(publicCitations.some(actual => actual.evidenceId === citation.evidenceId && actual.sourceVersionId === citation.sourceVersionId
    && actual.start === citation.start && actual.end === citation.end && actual.quote === citation.quote), 'A reader must receive the exact dated source passage, not just an opaque risk evidence ID');
}

/** Opt-in permanent synthetic discovery→publication regression, not acceptance of any real ЖК.
 * Run serially with the other risk E2Es: SAQ_LEGAL_BASIS_E2E_INTEGRATION=1 npx tsx --test --test-concurrency=1 packages/db/src/legal-basis-e2e.integration.test.ts
 * Requires the usual administrative DATABASE_URL and Docker (owned bounded redis:7.4-alpine).
 */
test('name and city discover dated official legal-route evidence before publishing current project risk', {
  skip: process.env.SAQ_LEGAL_BASIS_E2E_INTEGRATION !== '1', timeout: 240_000,
}, async t => {
  await withRiskE2e('legal_basis', ['homeportal-search', 'gov-publications'], async f => {
    process.env.ANALYSIS_API_KEY = '';
    process.env.ANALYSIS_API_KEY_FILE = 'synthetic-legal-basis-no-client-key';
    process.env.ANALYSIS_SERVICE_TOKEN = '';
    const { agent, lookups } = mockPublicHttp(t);
    const sourceSubjects: { kind: 'project'; name: string }[] = [];
    await recordMaterialReading(t, sourceSubjects);
    // This is source fixture time, not a replacement of Date or the PostgreSQL lease clock.
    // The explicit short validity interval covers a midnight crossing during collection.
    const now = new Date();
    const publishedDay = localDay(now);
    const from = localDay(new Date(now.getTime() - 86_400_000));
    const through = localDay(new Date(now.getTime() + 86_400_000));
    const period = `В период с ${printedDay(from)} по ${printedDay(through)}`;
    let active: Scenario;
    const searches: { name: string; cityId: number; path: string }[] = [];
    const officialSearches: string[] = [];
    const articleFetches: number[] = [];
    const api = agent.get('https://api.homeportal.kz');
    api.intercept({ path: '/api/v1/getobjects?page=1', method: 'POST' }).reply(200, options => {
      const input = JSON.parse(String(options.body)) as { search: string; city_id: number };
      searches.push({ name: input.search, cityId: input.city_id, path: options.path });
      return JSON.stringify({ data: { objects: [
        { id: 99990001, name: 'Другой Синтетический Объект', city_id: 73 },
        { id: active.nativeId, name: active.name, city_id: 73 },
      ] } });
    }, { headers: { 'content-type': 'application/json' } }).persist();
    api.intercept({ path: /^\/api\/v1\/objects-detail\/\d+$/ }).reply(200, options => {
      assert.equal(Number(options.path.split('/').at(-1)), active.nativeId, 'The first unrelated search link must never be fetched as this project');
      return JSON.stringify({ data: { basicData: { name: active.name, address: active.address,
        city: { id: 73, name: 'Оскемен', name_ru: 'г. Усть-Каменогорск' },
        ...(active.permit ? { warranty_number: active.permit.number, authority: { name: 'Разрешение МИО' }, issue_date: active.permit.issuedAt } : {}) },
        companyData: {}, apartmentData: [], objectData: {}, locationData: {} } });
    }, { headers: { 'content-type': 'application/json' } }).persist();
    api.intercept({ path: /^\/api\/v1\/public\/objects\/\d+\/reports\/files$/ }).reply(200, { data: [] }, { headers: { 'content-type': 'application/json' } }).persist();
    const gov = agent.get('https://www.gov.kz');
    gov.intercept({ path: '/api/v1/public/_/c/k6', method: 'POST' }).reply(204, '', { headers: { 'set-cookie': '_gk6=synthetic-public-session; Path=/; Secure' } }).persist();
    gov.intercept({ path: /^\/api\/v1\/public\/content-manager\/news\?/ }).reply(200, options => {
      officialSearches.push(options.path);
      const url = new URL(options.path, 'https://www.gov.kz');
      assert.equal(url.searchParams.get('page'), '1');
      if (url.searchParams.get('projects') !== 'vko-gask') return '[]';
      const decoys: Publication[] = [
        { id: 99991001, title: 'Синтетический другой объект', created_date: publishedDay, projects: 'vko-gask',
          body: `<p>${noticeIntro}</p><p>${period} ЖК «Совсем Иной», г. Усть-Каменогорск, ул. Резервная, 999, не имеет гарантии КЖК и разрешения МИО на привлечение денег дольщиков.</p>` },
        { id: 99991002, title: `${active.name} в Алматы`, created_date: publishedDay, projects: 'vko-gask',
          body: `<p>${noticeIntro}</p><p>${period} ЖК «${active.name}», г. Алматы, ул. Несовпадающая, 909, не имеет гарантии КЖК и разрешения МИО на привлечение денег дольщиков.</p>` },
      ];
      return JSON.stringify([...decoys, ...active.publications]);
    }, { headers: { 'content-type': 'application/json' } }).persist();
    gov.intercept({ path: /^\/memleket\/entities\/vko-gask\/press\/news\/details\/\d+\?lang=ru$/ }).reply(options => {
      const id = Number(new URL(options.path, 'https://www.gov.kz').pathname.split('/').at(-1));
      articleFetches.push(id);
      assert.equal(id, active.deniedArticleId, 'Only a discovered missing-body candidate requires original HTML transport');
      return { statusCode: 403, data: 'Synthetic access denied; not a finding about a legal basis', responseOptions: { headers: { 'content-type': 'text/html' } } };
    }).persist();

    let ordinal = 0;
    const scenario = (label: string): Scenario => ({ name: `Синтетический ${label}`, address: `ул. Проверочная, ${200 + ++ordinal}`,
      nativeId: 99000000 + ordinal, publications: [] });
    const publication = (scenario: Scenario, lines: string[], date = publishedDay): Publication => ({ id: 99100000 + scenario.nativeId - 99000000,
      title: `Синтетический мониторинг: ${scenario.name}`, body: `<p>${noticeIntro}</p>${lines.map(line => `<p>${line}</p>`).join('')}`,
      created_date: date, projects: 'vko-gask' });
    const deniedAll = (scenario: Scenario, dated = period) => `${dated} ЖК «${scenario.name}», г. Усть-Каменогорск, ${scenario.address}, не имеет гарантии АО «КЖК» и разрешения МИО на привлечение денег дольщиков.`;
    const discover = async (input: Scenario) => {
      active = input;
      sourceSubjects.push({ kind: 'project', name: input.name });
      const accepted = await f.createResearchRequest(actor, { name: input.name, cityId: 'oskemen' });
      const before = await f.research.loadResearchSnapshot(accepted.id);
      assert.ok(before?.project);
      assert.equal(before.project.address, '');
      assert.deepEqual(before.project.sourceUrls, []);
      assert.deepEqual(before.project.materialIds, []);
      assert.deepEqual(before.project.participants, []);
      assert.equal(before.project.identityStatus, 'needs_review');
      assert.equal(before.project.score, null);
      await f.runCollectionJob(accepted.id);
      let snapshot = await f.research.loadResearchSnapshot(accepted.id);
      const native = snapshot?.jobs.find(job => job.sourceId === 'homeportal-search' && job.payload.operation === 'research-source');
      assert.ok(native);
      await f.runCollectionJob(native.id);
      snapshot = await f.research.loadResearchSnapshot(accepted.id);
      assert.equal(snapshot?.project?.identityStatus, 'confirmed');
      assert.equal(snapshot.project.address, input.address);
      assert.deepEqual(snapshot.project.participants, []);
      assert.ok(snapshot.project.sourceUrls.includes(nativeUrl(input.nativeId)));
      const official = snapshot.jobs.find(job => job.sourceId === 'gov-publications' && job.payload.operation === 'research-source');
      assert.ok(official);
      await f.runCollectionJob(official.id);
      const detail = await f.readResearchRequest(accepted.id);
      assert.ok(detail?.projectId);
      const decoys = await f.getPool().query("SELECT id FROM source_records WHERE source_id='gov-publications' AND external_id=ANY($1::text[])", [['99991001', '99991002']]);
      assert.equal(decoys.rowCount, 0, 'Wrong-name and wrong-city denials must neither bind nor enter selected evidence');
      assert.equal(searches.at(-1)?.name, input.name);
      assert.equal(searches.at(-1)?.cityId, 73);
      assert.ok(officialSearches.some(path => new URL(path, 'https://www.gov.kz').searchParams.get('projects') === 'vko-gask'));
      return { requestId: accepted.id, projectId: detail.projectId };
    };

    const positiveForms = [
      { label: 'Янтарь', lines: (s: Scenario) => [deniedAll(s)] },
      { label: 'Гранит', lines: (s: Scenario) => [
        `${period} гарантия КЖК и разрешение на привлечение денег дольщиков отсутствуют у следующих жилых комплексов:`,
        '1. ЖК «Не Этот Объект»;', `2. ЖК «${s.name}», г. Усть-Каменогорск, ${s.address};`,
        'Неполный пакет документов на строительство имеют:', '1. ЖК «Иной Список».',
      ] },
      { label: 'Кварц', lines: (s: Scenario) => [
        `${period} ЖК «${s.name}», г. Усть-Каменогорск, ${s.address}, не имеет разрешения на привлечение денег дольщиков.`,
        `${period} на территории города Усть-Каменогорск гарантия АО «КЖК» имеется только по ЖК «Другой Гарантированный».`,
      ] },
    ];
    for (const form of positiveForms) await t.test(`synthetic positive: ${form.label}`, async () => {
      const input = scenario(form.label);
      const lines = form.lines(input);
      const notice = publication(input, lines);
      input.publications = [notice];
      const found = await discover(input);
      const published = await publishResearch(f, found.requestId);
      const publicFactor = await assertPublishedRisk(f, published, found.projectId, 'confirmed', 35);
      const fact = published.context.riskFacts.find(fact => fact.factor === 'R1');
      assert.ok(fact);
      assert.equal(fact.criterion, 'all_applicable_legal_routes_absent');
      assert.equal(fact.verifiedBy, 'deterministic');
      assert.deepEqual(fact.scope, { projectId: found.projectId, partIds: [], companyBins: [] });
      assert.deepEqual(fact.details?.applicableRoutes, routes);
      assert.deepEqual(fact.details?.absentRoutes, routes);
      assert.equal(fact.details?.alternativeBasisChecked, true);
      assert.equal(fact.details?.assessmentAt, localDay(new Date(published.report.observationCutoffAt)));
      const checkedSourceVersionIds = fact.details?.checkedSourceVersionIds;
      assert.ok(Array.isArray(checkedSourceVersionIds));
      assert.deepEqual(new Set(checkedSourceVersionIds), new Set(published.report.inputVersionIds));
      assert.deepEqual(fact.details?.presentAlternativeBases, []);
      const expectedQuotes = form.label === 'Гранит' ? lines.slice(0, 1).concat(lines[2]!) : lines;
      assert.deepEqual(fact.evidence.map(citation => citation.quote), expectedQuotes);
      assert.deepEqual(fact.details?.findingPeriods, expectedQuotes.length === 2 && form.label === 'Кварц'
        ? [{ state: 'absent', from, through, sourceVersionIds: [fact.evidence[0]!.sourceVersionId] }, { state: 'absent', from, through, sourceVersionIds: [fact.evidence[1]!.sourceVersionId] }]
        : [{ state: 'absent', from, through, sourceVersionIds: [fact.evidence[0]!.sourceVersionId] }]);
      assert.deepEqual(publicFactor.evidenceIds, fact.evidence.map(citation => citation.evidenceId));
      assert.equal(publicFactor.explanation, fact.explanation);
      assert.match(publicFactor.explanation, /гарантии КЖК.*разрешения МИО.*обоим способам.*период/iu);
      for (const citation of fact.evidence) await assertCitation(f, published, citation, found.projectId, 'gov-publications', officialUrl(notice.id));
      const capture = (await f.getPool().query<{ source: SourceVersion; version: MaterialVersion }>(`
        SELECT sv.payload AS source,mv.payload AS version FROM source_versions sv
        JOIN source_records sr ON sr.id=sv.source_record_id JOIN material_versions mv ON mv.source_version_id=sv.id
        JOIN materials m ON m.current_version_id=mv.id WHERE sr.source_id='gov-publications' AND sr.external_id=$1`, [String(notice.id)])).rows[0];
      assert.ok(capture?.source.storageKey);
      const raw = await f.storage.get(capture.source.storageKey);
      assert.match(Buffer.from(raw).toString('utf8'), /<main>/u);
      for (const line of lines) assert.ok(Buffer.from(raw).toString('utf8').includes(line), 'Every asserted fact/date must originate in captured raw HTML');
      assert.equal(createHash('sha256').update(raw).digest('hex'), capture.source.rawHash);
      assert.equal(capture.version.publishedAt.value, publishedDay);
      assert.equal(capture.source.publishedAt.value, publishedDay);
      assert.equal(capture.version.metadata?.publicFactsPermitted, true);
      const materials = await f.getMaterialsForReport(published.report.id);
      assert.ok(materials.some(material => material.url === officialUrl(notice.id)));
      assert.ok(materials.some(material => material.url === nativeUrl(input.nativeId)));
    });

    const negatives = [
      { label: 'ПустаяВыдача', lines: (_s: Scenario) => [] },
      { label: 'НетСведений', lines: (s: Scenario) => [`${period} у ЖК «${s.name}», г. Усть-Каменогорск, ${s.address}, нет сведений о гарантии КЖК и разрешении на привлечение денег дольщиков.`] },
      { label: 'ТолькоБанк', lines: (s: Scenario) => [`${period} ЖК «${s.name}», г. Усть-Каменогорск, ${s.address}, не имеет гарантии КЖК и разрешения на привлечение денег дольщиков с участием БВУ.`] },
      { label: 'ДругойРаздел', lines: (s: Scenario) => [
        `${period} гарантия КЖК и разрешение на привлечение денег дольщиков отсутствуют у следующих жилых комплексов:`,
        '1. ЖК «Иной Должник»;', 'Неполный пакет документов на строительство имеют:',
        `1. ЖК «${s.name}», г. Усть-Каменогорск, ${s.address}.`,
      ] },
    ];
    for (const negative of negatives) await t.test(`synthetic negative: ${negative.label}`, async () => {
      const input = scenario(negative.label);
      const lines = negative.lines(input);
      if (lines.length) input.publications = [publication(input, lines)];
      const found = await discover(input);
      const published = await publishResearch(f, found.requestId);
      await assertPublishedRisk(f, published, found.projectId, 'unknown', 0);
      assert.equal(published.context.sourceVersions.some(version => version.sourceUrl === officialUrl(input.publications[0]?.id ?? 0)), lines.length > 0);
      assert.ok(published.report.body.unknowns.length, 'Zero points must not be represented as an established absence of risk');
    });

    await t.test('a discovered original page denied by HTTP 403 is not evidence of missing permission', async () => {
      const input = scenario('ОтказДоступа');
      const notice = publication(input, []);
      delete notice.body;
      notice.title = `ЖК «${input.name}», г. Усть-Каменогорск, ${input.address}: синтетический официальный мониторинг`;
      input.publications = [notice]; input.deniedArticleId = notice.id;
      const found = await discover(input);
      assert.ok(articleFetches.includes(notice.id), 'The actual discovered original candidate must be fetched before its denial is recorded');
      const published = await publishResearch(f, found.requestId);
      await assertPublishedRisk(f, published, found.projectId, 'unknown', 0);
      assert.deepEqual(published.context.sourceVersions.map(version => version.sourceUrl), [nativeUrl(input.nativeId)]);
      const detail = await f.readResearchRequest(found.requestId);
      assert.equal(detail?.sources.find(source => source.id === 'gov-publications')?.status, 'needs_user_action');
      assert.equal((await f.getPool().query("SELECT id FROM source_records WHERE source_id='gov-publications' AND external_id=$1", [String(notice.id)])).rowCount, 0);
    });

    await t.test('a freshly discovered 18 August 2023 denial retains its historical date without becoming current absence', async () => {
      const input = scenario('ИсторическийАрхив');
      const historical = deniedAll(input, 'По состоянию на 18.08.2023');
      const notice = publication(input, [historical], '2023-08-18');
      input.publications = [notice];
      const found = await discover(input);
      const published = await publishResearch(f, found.requestId);
      await assertPublishedRisk(f, published, found.projectId, 'unknown', 0);
      const version = published.context.sourceVersions.find(version => version.sourceUrl === officialUrl(notice.id));
      assert.ok(version);
      assert.equal(version.publishedAt, '2023-08-18');
      assert.ok(localDay(new Date(version.fetchedAt)) > '2023-08-18');
      assert.equal(published.report.observationCutoffAt, [...published.context.sourceVersions.map(version => version.fetchedAt)].sort().at(-1));
      const material = await f.getMaterial(version.materialId);
      assert.equal(material?.versions.find(capture => capture.sourceVersionId === version.id)?.publishedAt.value, '2023-08-18');
      assert.equal(published.report.body.riskAssessment?.factors.find(factor => factor.code === 'R1')?.state, 'unknown');
      // The ordinary service has no historical-report assessment mode. This test deliberately
      // proves the real current cutoff boundary; it does not fake a positive assessment in 2023.
    });

    await t.test('the same dated denial plus a real discovered applicable PDD permit removes the current factor without rewriting history', async () => {
      const input = scenario('РазрешеннаяАльтернатива');
      const denial = deniedAll(input);
      const notice = publication(input, [denial]); input.publications = [notice];
      const found = await discover(input);
      const first = await publishResearch(f, found.requestId);
      await assertPublishedRisk(f, first, found.projectId, 'confirmed', 35);
      const archived = structuredClone(await f.getReport(first.report.id));
      const denialCitation = first.context.riskFacts.find(fact => fact.factor === 'R1')?.evidence.find(citation => citation.quote === denial);
      assert.ok(denialCitation);
      const denialSource = first.context.sourceVersions.find(source => source.id === denialCitation.sourceVersionId);
      assert.ok(denialSource);
      const denialMaterial = await f.getMaterial(denialSource.materialId);
      assert.ok(denialMaterial);
      const archivedDenialVersion = structuredClone(denialMaterial.versions.find(version => version.id === denialMaterial.currentVersionId));
      assert.ok(archivedDenialVersion);
      // The number and issue date enter only as raw institutional card fields, never as a VerifiedRiskFact.
      input.permit = { number: 'KZ25PDD00009991', issuedAt: printedDay(from) };
      const refreshed = await f.collectOnce({ sourceId: 'homeportal-search', projectId: found.projectId, regionId: 'oskemen' });
      assert.ok(refreshed);
      const context = await f.analysisRepository.readAnalysisContext({ type: 'project', id: found.projectId });
      const permit = context.sourceVersions.find(version => version.sourceUrl === nativeUrl(input.nativeId));
      assert.ok(permit);
      assert.equal(permit.issuedAt, from);
      const leaf = await f.publish({ type: 'material', id: permit.materialId }, runner, [permit.id]);
      const permitFactor = leaf.prepared.context.riskFacts.find(fact => fact.factor === 'R1');
      assert.ok(permitFactor, 'The independent native card must establish an applicable alternative, not merely cancel a denial by string matching');
      assert.equal(permitFactor.state, 'not_confirmed');
      assert.deepEqual(permitFactor.details?.presentAlternativeBases, ['mio_unspecified']);
      assert.deepEqual(permitFactor.details?.absentRoutes, []);
      assert.equal(leaf.report.body.riskAssessment?.factors.find(factor => factor.code === 'R1')?.state, 'refuted');
      assert.equal(leaf.report.body.riskAssessment?.score, 0);
      assert.ok(permitFactor.evidence.some(citation => citation.quote === `basicData.warranty_number: ${input.permit!.number}`));
      for (const citation of permitFactor.evidence) await assertCitation(f, { report: leaf.report, context: leaf.prepared.context }, citation, found.projectId, 'homeportal-search', nativeUrl(input.nativeId));
      const current = await f.publishProject(found.projectId);
      await assertPublishedRisk(f, current, found.projectId, 'unknown', 0);
      assert.notEqual(current.report.id, first.report.id);
      assert.ok(current.report.inputVersionIds.includes(permit.id));
      assert.ok(current.report.inputVersionIds.includes(denialCitation.sourceVersionId),
        'The contradictory official original remains admitted to the current checkpoint, not silently discarded');
      const retainedDenial = current.context.evidence.find(fragment => fragment.id === denialCitation.evidenceId
        && fragment.sourceVersionId === denialCitation.sourceVersionId);
      assert.ok(retainedDenial);
      assert.equal(retainedDenial.text.slice(denialCitation.start, denialCitation.end), denial);
      assert.deepEqual(current.report.body.sourceFacts, current.context.sourceFacts);
      const permitSourceFact = current.report.body.sourceFacts?.find(fact => fact.sourceVersionId === permit.id
        && fact.key === 'basicData.warranty_number' && fact.value === input.permit!.number);
      assert.ok(permitSourceFact, 'The contrary lawful basis remains visible as an attributed deterministic source fact');
      for (const citation of permitSourceFact.evidence) {
        const fragment: AnalysisContext['evidence'][number] | undefined = current.context.evidence.find(fragment => fragment.id === citation.evidenceId && fragment.sourceVersionId === permit.id);
        assert.ok(fragment);
        assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
      }
      const admittedMaterials = await f.getMaterialsForReport(current.report.id);
      const admittedDenial = admittedMaterials.find(material => material.id === denialMaterial.id);
      assert.ok(admittedDenial);
      assert.equal(admittedDenial.sourceId, 'gov-publications');
      assert.equal(admittedDenial.url, officialUrl(notice.id));
      assert.deepEqual(admittedDenial.versions.find(version => version.id === archivedDenialVersion.id), archivedDenialVersion,
        'Counterevidence must preserve the original attributed material extraction unchanged');
      assert.deepEqual(await f.getReport(first.report.id), archived, 'New counterevidence must not rewrite the previously published assessment');
      const project = (await f.getPool().query<{ payload: Project }>('SELECT payload FROM projects WHERE id=$1', [found.projectId])).rows[0]!.payload;
      assert.equal(project.report.report?.id, current.report.id);
      assert.ok(project.report.history.some(version => version.id === first.report.id));
      const rawPermit = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [permit.id])).rows[0]!.payload;
      assert.ok(rawPermit.storageKey);
      const raw = JSON.parse(Buffer.from(await f.storage.get(rawPermit.storageKey)).toString('utf8'));
      assert.equal(raw.data.basicData.warranty_number, input.permit.number);
      assert.equal(raw.data.basicData.issue_date, input.permit.issuedAt);
    });
    assert.ok(lookups.includes('api.homeportal.kz') && lookups.includes('www.gov.kz'), 'Discovery traverses the actual SafeHttp DNS/access boundary beneath recorded source transport');
  });
});
