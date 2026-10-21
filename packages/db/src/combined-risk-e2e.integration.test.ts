import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AnalysisRunner, RiskFactorId, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import type { DurableJob, Material, SourceVersion } from '../../domain/src/index.js';
import { recordMaterialReading, recordMetaCollection, withRiskE2e, type RiskE2eFixture, type RiskE2eCheckpoint } from './test-support/risk-e2e-fixture.js';

const actor = { id: 'combined-risk-e2e-admin', role: 'admin' as const };
const sourceIds = ['krisha-projects', 'homeportal-search', 'public-web-search', 'gov-publications', 'meta-ads'] as const;
const codes: RiskFactorId[] = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
const weights = { R1: 35, R2: 25, R3: 10, R4: 15, R5: 10, R6: 5 };
const localDay = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const printedDay = (day: string) => day.split('-').reverse().join('.');
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const nativeUrl = (id: number) => `https://homeportal.kz/ru/projects/${id}`;
const officialUrl = (id: number) => `https://www.gov.kz/memleket/entities/vko-gask/press/news/details/${id}?lang=ru`;

/** Recorded material narrative transport; project checkpoints never invoke this runner. */
const materialRunner: AnalysisRunner = {
  id: 'recorded-combined-material', version: '1',
  async run(request, prepared) {
    assert.equal(request.subject.type, 'material');
    const context = prepared.context;
    const fragment = context.evidence[0];
    assert.ok(fragment);
    const version = context.sourceVersions.find(version => version.id === fragment.sourceVersionId);
    assert.ok(version);
    const quote = fragment.text.slice(0, 240);
    return { status: 'succeeded', sessionId: `combined-material-${context.subject.id}`, model: 'gpt-6-luna',
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0 },
      narrative: {
        summary: [{ text: 'Сохранен фрагмент материала источника.', finding_ids: ['material-source'] }],
        findings: [{ id: 'material-source', type: 'source_fact', subject: context.subject,
          scope: { ...context.scope, projectId: version.scope.projectId,
            partIds: context.scope.partIds.filter(id => version.scope.partIds.includes(id)),
            companyBins: context.scope.companyBins.filter(bin => version.scope.companyBins.includes(bin)) },
          event_at: null, title: 'Фрагмент источника', explanation: 'Точная цитата сохраненного материала.',
          evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start: 0, end: quote.length }],
          legal: [], legal_conclusion: false, extraction_confidence: 'high' }],
        timeline: [], strengths: [], concerns: [], contradictions: [], changes_since_previous: [],
        unknowns: [{ text: 'Синтетический источник не устанавливает положение реального объекта.', finding_ids: ['material-source'] }],
        coverage: { checked_source_version_ids: context.sourceVersions.map(version => version.id), earliest_event_at: null,
          gaps: ['Изолированный записанный ответ материала.'], extraction_complete: true, legal_corpus_complete: false },
      } };
  },
};


async function discover(f: RiskE2eFixture, name: string): Promise<{ requestId: string; projectId: string }> {
  // The complete intake is name+city: no URL, native ID, address, participant, scope,
  // binding, factor, measurement or expected assessment is supplied by the requester.
  const accepted = await f.createResearchRequest(actor, { name, cityId: 'oskemen' });
  const initial = await f.research.loadResearchSnapshot(accepted.id);
  assert.ok(initial?.project);
  assert.equal(initial.project.identityStatus, 'needs_review');
  assert.equal(initial.project.stage, 'unknown');
  assert.equal(initial.project.address, '');
  assert.equal(initial.project.score, null);
  assert.deepEqual(initial.project.sourceUrls, []);
  assert.deepEqual(initial.project.materialIds, []);
  assert.deepEqual(initial.project.parts, []);
  assert.deepEqual(initial.project.participants, []);
  assert.deepEqual(initial.project.deadlines, []);
  await f.runCollectionJob(accepted.id);
  const planned = await f.research.loadResearchSnapshot(accepted.id);
  assert.deepEqual(planned!.jobs.filter(job => job.payload.operation === 'research-source').map(job => job.sourceId).sort(), [...sourceIds].sort());
  // Krisha confirms identity before the institutional card is ingested, so the real
  // ingestion/calendar bridge can operate without a test calling its guard afterwards.
  for (const sourceId of sourceIds) {
    await f.reconcileResearchRequest(accepted.id);
    const snapshot = await f.research.loadResearchSnapshot(accepted.id);
    const child = snapshot!.jobs.find(job => job.sourceId === sourceId && job.payload.operation === 'research-source');
    assert.ok(child);
    let completed = false;
    for (let pass = 0; pass < 8; pass++) {
      await f.runCollectionJob(child.id);
      const job: DurableJob = (await f.getPool().query<{ payload: DurableJob }>('SELECT payload FROM jobs WHERE id=$1', [child.id])).rows[0]!.payload;
      if (job.status === 'completed') { completed = true; break; }
      assert.equal(job.status, 'queued', `Real ${sourceId} discovery must resume its bounded cursor: ${job.error ?? job.status}`);
    }
    assert.ok(completed, `Real ${sourceId} discovery did not finish`);
  }
  await f.finishCollection(accepted.id);
  const detail = await f.readResearchRequest(accepted.id);
  assert.ok(detail?.projectId);
  const project = await f.getProject(detail.projectId);
  assert.ok(project);
  assert.equal(project.identityStatus, 'confirmed');
  assert.equal(project.name, name);
  return { requestId: accepted.id, projectId: detail.projectId };
}

async function publishResearch(f: RiskE2eFixture, requestId: string): Promise<RiskE2eCheckpoint> {
  await f.finishCollection(requestId);
  const snapshot = await f.research.loadResearchSnapshot(requestId);
  assert.ok(snapshot?.project);
  const detail = await f.readResearchRequest(requestId);
  assert.ok(detail?.finishedAt);
  assert.ok(detail.status === 'completed' || detail.status === 'partial');
  assert.equal(detail.projectUrl, `/projects/${encodeURIComponent(snapshot.project.id)}`);
  return f.publishProject(snapshot.project.id);
}

async function assertAssessment(f: RiskE2eFixture, publication: RiskE2eCheckpoint, confirmed: RiskFactorId[], score: number, zone: 'green' | 'yellow' | 'red') {
  const report = await f.getReport(publication.report.id);
  const project = await f.getProject(publication.report.subject.id);
  assert.ok(report?.body.riskAssessment && project?.risk);
  const risk = report.body.riskAssessment;
  assert.equal(risk.score, score, `Published factor breakdown: ${JSON.stringify({
    factors: risk.factors, sourceUrls: publication.context.sourceVersions.map(source => source.sourceUrl),
  })}`);
  assert.equal(risk.zone, zone);
  assert.equal(risk.unknownCount, codes.length - confirmed.length);
  assert.equal(risk.factors.length, 6);
  assert.equal(new Set(risk.factors.map(factor => factor.code)).size, 6);
  assert.deepEqual(risk.factors.filter(factor => factor.state === 'confirmed').map(factor => factor.code).sort(), [...confirmed].sort());
  for (const factor of risk.factors) assert.equal(factor.weight, weights[factor.code]);
  assert.equal(project.score, score);
  assert.equal(project.zone, zone);
  assert.equal(project.report.status, 'ready');
  assert.equal(project.report.report?.id, report.id);
  assert.deepEqual(project.risk.factors, risk.factors);
  assert.equal(project.risk.unknownCount, risk.unknownCount);
  assert.deepEqual(report.body.sourceFacts, publication.context.sourceFacts);
  assert.deepEqual([...report.inputVersionIds].sort(), publication.context.sourceVersions.map(version => version.id).sort());
  assert.deepEqual(report.body.source_versions, report.inputVersionIds);
  assert.equal(report.authoredFixture, false);
  assert.ok(publication.context.sourceVersions.every(version => version.identityStatus === 'verified'));
  const atomic = (await f.getPool().query<{ score: number; report_id: string; signal_report_id: string }>(`
    SELECT k.score,r.id AS report_id,v.report_version_id AS signal_report_id FROM report_versions r
      JOIN risk_assessments k ON k.report_id=r.id
      JOIN signal_versions v ON v.report_version_id=r.id WHERE r.id=$1`, [report.id])).rows;
  assert.deepEqual(atomic, [{ score, report_id: report.id, signal_report_id: report.id }]);
  return risk;
}

/** Resolve scored evidence through consumer-visible report/material/file services as well as
 * the exact immutable private capture. Neither private report serialization nor key order is an oracle.
 */
async function assertLineage(f: RiskE2eFixture, publication: RiskE2eCheckpoint, fact: VerifiedRiskFact, expectedUrls: string[]) {
  const context = publication.context;
  assert.equal(fact.verifiedBy, 'deterministic');
  assert.equal(fact.state, 'confirmed');
  assert.deepEqual(fact.scope, { projectId: publication.report.subject.id, partIds: [], companyBins: [] });
  const publicFactor = publication.report.body.riskAssessment!.factors.find(factor => factor.code === fact.factor)!;
  assert.deepEqual(publicFactor.evidenceIds, fact.evidence.map(citation => citation.evidenceId));
  assert.equal(publicFactor.explanation, fact.explanation);
  const reportMaterials = await f.getMaterialsForReport(publication.report.id);
  const publicCitations = [...publication.report.body.findings.flatMap(finding => finding.evidenceCitations ?? []),
    ...(publication.report.body.sourceFacts ?? []).flatMap(fact => fact.evidence)];
  const actualUrls = new Set<string>();
  for (const citation of fact.evidence) {
    const fragment = context.evidence.find(fragment => fragment.id === citation.evidenceId);
    assert.ok(fragment);
    assert.equal(fragment.sourceVersionId, citation.sourceVersionId);
    assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
    assert.ok(citation.quote.trim() && citation.start >= 0 && citation.end > citation.start);
    assert.ok(publicCitations.some(publicCitation => publicCitation.evidenceId === citation.evidenceId
      && publicCitation.sourceVersionId === citation.sourceVersionId && publicCitation.quote === citation.quote
      && publicCitation.start === citation.start && publicCitation.end === citation.end),
    'Exact scored quotations and offsets must reach public findings/source facts, not only private prepared state');
    assert.ok(publication.report.inputVersionIds.includes(citation.sourceVersionId));
    const material = await f.getMaterial(fragment.materialId, { versionId: citation.sourceVersionId });
    assert.ok(material);
    assert.equal(material.rights, 'public');
    assert.ok(material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === fact.scope.projectId));
    assert.ok(reportMaterials.some(selected => selected.id === material.id && selected.url === material.url));
    assert.ok(material.url);
    actualUrls.add(material.url);
    const version = material.versions.find(version => version.sourceVersionId === citation.sourceVersionId && version.extractionVersion === fragment.extractionVersion);
    assert.ok(version);
    const publicFragment = version.fragments.find(original => original.id === fragment.id);
    assert.ok(publicFragment?.public);
    assert.equal(publicFragment.sourceVersionId, citation.sourceVersionId);
    assert.equal(publicFragment.extractionVersion, version.extractionVersion);
    assert.equal(publicFragment.text.slice(citation.start, citation.end), citation.quote);
    const file = await f.service.getPublicMaterialFile(material.id, version.id);
    assert.ok(file);
    const publicText = Buffer.from(file.bytes).toString('utf8');
    assert.equal(publicText, version.text);
    assert.ok(publicText.includes(publicFragment.text));
    assert.equal(version.storageKey, null, 'Public proof must not disclose the copyrighted/private original');
    const source = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [citation.sourceVersionId])).rows[0]!.payload;
    assert.equal(source.sourceId, material.sourceId);
    assert.equal(source.url, material.url);
    assert.ok(source.storageKey && source.storageKey.startsWith('private/'));
    assert.equal(hash(await f.storage.get(source.storageKey)), source.rawHash);
    assert.equal(version.rawHash, source.rawHash);
  }
  assert.deepEqual([...actualUrls].sort(), [...expectedUrls].sort(), `${fact.factor} must retain its own independently acquired sources`);
}

test('combined autonomous discovery publishes all six independent risks, rejects decoys and withdraws only current contradicted facts', {
  skip: process.env.SAQ_COMBINED_RISK_E2E_INTEGRATION !== '1', timeout: 600_000,
}, async t => {
  await withRiskE2e('combined', sourceIds, async f => {
    process.env.ANALYSIS_API_KEY = '';
    process.env.ANALYSIS_API_KEY_FILE = 'synthetic-combined-no-client-key';
    process.env.ANALYSIS_SERVICE_TOKEN = '';
    await f.mutateState(state => {
      state.sources.find(source => source.id === 'meta-ads')!.config.browser = {
        ocr: false, ...(process.env.CONNECTOR_BROWSER_EXECUTABLE ? { executablePath: process.env.CONNECTOR_BROWSER_EXECUTABLE } : {}),
      };
      Object.assign(state.sources.find(source => source.id === 'gov-publications')!.config, { projectSlugs: ['vko-gask'], pageSize: 10, maxPagesPerRun: 1 });
    }, { scope: { sourceIds: ['meta-ads', 'gov-publications'] } });
    const { agent, lookups } = mockPublicHttp(t);
    let externalModelCalls = 0;
    t.mock.method(globalThis, 'fetch', async () => { externalModelCalls++; throw new Error('Unexpected external/model fetch in recorded combined acceptance'); });
    const now = new Date();
    const today = localDay(now);
    const from = localDay(new Date(now.getTime() - 86_400_000));
    const through = localDay(new Date(now.getTime() + 86_400_000));
    const measuredAt = localDay(new Date(now.getTime() - 7 * 86_400_000));
    const year = Number(today.slice(0, 4));
    const period = `В период с ${printedDay(from)} по ${printedDay(through)}`;
    const entries = [
      { name: 'Синтетический Совместный Берег', slug: 'combined', id: 914101, krishaId: 824101, address: 'ул. Сверочная, 17', positive: true },
      { name: 'Синтетический Спокойный Сад', slug: 'decoys-only', id: 914201, krishaId: 824201, address: 'ул. Сверочная, 27', positive: false },
    ];
    const selected = entries[0]!;
    const plan = `31.12.${year - 2}`;
    const permitNumber = 'KZ25PDD00008881';
    const actNumber = 'Акт-СБ-17';
    let commissioned = false;
    const nativeBodies = new Map<string, string>();
    const requests: string[] = [];
    const pages = new Map<string, string>();
    const decoyUrls: string[] = [];
    const catalogUrl = (slug: string) => `https://combined-catalog.example.org/${slug}/project`;
    const ownUrl = (slug: string) => `https://combined-developer.example.org/${slug}/project`;
    const inspectionUrl = (slug: string) => `https://www.gov.kz/synthetic-combined/${slug}/inspection`;
    await recordMaterialReading(t, entries.map(entry => ({ kind: 'project', name: entry.name })),
      Object.fromEntries(entries.map(entry => [ownUrl(entry.slug), 'developer'])));
    const legalId = selected.id + 10_000;
    const appealId = selected.id + 20_000;
    const denial = `${period} ЖК «${selected.name}», г. Усть-Каменогорск, ${selected.address}, не имеет гарантии АО «КЖК» и разрешения МИО на привлечение денег дольщиков.`;
    const appeal = `Дольщики ЖК «${selected.name}» в городе Усть-Каменогорск направили совместное обращение о возврате денег за квартиры.`;
    const claim = `ЖК «${selected.name}» в Оскемене, ${selected.address}, в целом: на дату ${printedDay(measuredAt)} строительная готовность составляет 80%.`;
    const observed = `ЖК «${selected.name}» в Оскемене, ${selected.address}, в целом. Независимая проверка на дату ${printedDay(measuredAt)} установила: строительная готовность составляет 40%.`;
    const page = (title: string, text: string, own = false) => `<!doctype html><html><head><title>${title}</title>${own ? '' : '<meta name="author" content="Синтетическая независимая инспекция">'}</head><body>${own ? '<main>' : '<article>'}<h1>${title}</h1><p>Искусственный документ интеграционного теста, не сведения о реальном объекте.</p><p id="measurement">${text}</p>${own ? '</main>' : '</article>'}</body></html>`;
    for (const entry of entries) {
      const object = `ЖК «${entry.name}» в Оскемене, ${entry.address}`;
      pages.set(catalogUrl(entry.slug), `<!doctype html><html><head><title>ЖК «${entry.name}» в Оскемене</title></head><body><main><h1>ЖК «${entry.name}»</h1><p>${object}.</p><p>Адрес: ${entry.address}.</p><a href="${ownUrl(entry.slug)}">Сайт ЖК «${entry.name}»</a><p>Синтетический каталог.</p></main></body></html>`);
      pages.set(ownUrl(entry.slug), page(`ЖК «${entry.name}» в Оскемене`, entry.positive ? claim : `${object}, в целом. На сайте размещены контакты отдела продаж.`, true));
      pages.set(inspectionUrl(entry.slug), page(`Проверка ЖК «${entry.name}» в Оскемене`, entry.positive ? observed : `${object}, в целом. Управление информирует о плановом совещании; измерение готовности не проводилось.`));
      for (const kind of ['other-city', 'other-project']) {
        const url = `https://combined-catalog.example.org/${entry.slug}/${kind}`;
        decoyUrls.push(url);
        pages.set(url, page(kind === 'other-city' ? `Проверка ЖК «${entry.name}» в Алматы` : 'Проверка другого ЖК в Оскемене',
          `ЖК «${kind === 'other-city' ? entry.name : 'Чужой Синтетический Квартал'}» в ${kind === 'other-city' ? 'Алматы' : 'Оскемене'}, ул. Посторонняя, 99, в целом. По состоянию на ${printedDay(measuredAt)} по заявлению застройщика строительная готовность составляет 100%. Независимая проверка установила: фактическая строительная готовность составляет 0%.`));
      }
    }
    // The appeal deliberately names its city before a later "Адрес объекта" sentence
    // in the same paragraph; acquisition must resolve that explicit reference safely.
    const publications = [
      { id: legalId, title: `Мониторинг ЖК «${selected.name}»`, body: `<p>Управление государственного архитектурно-строительного контроля сообщает. Изолированная синтетическая публикация.</p><p>${denial}</p>`, created_date: today, projects: 'vko-gask' },
      { id: appealId, title: `Ответ управления: ЖК «${selected.name}»`, body: `<p>Управление государственного архитектурно-строительного контроля информирует о рассмотрении обращения.</p><p>${appeal} Обращение подписали 14 человек. Адрес объекта: ${selected.address}.</p>`, created_date: today, projects: 'vko-gask' },
      ...entries.flatMap(entry => [
        { id: entry.id + 30_000, title: `Мониторинг ЖК «${entry.name}» в Алматы`, body: `<p>Управление сообщает: ${period} ЖК «${entry.name}», г. Алматы, ул. Посторонняя, 99, не имеет гарантии КЖК и разрешения МИО на привлечение денег дольщиков.</p><p>Дольщики этого ЖК направили коллективное обращение о возврате денег за квартиры.</p>`, created_date: today, projects: 'vko-gask' },
        { id: entry.id + 40_000, title: 'Мониторинг ЖК «Чужой Синтетический Квартал» в Оскемене', body: `<p>Управление сообщает: ${period} ЖК «Чужой Синтетический Квартал», г. Усть-Каменогорск, ул. Посторонняя, 99, не имеет гарантии КЖК и разрешения МИО на привлечение денег дольщиков.</p><p>Дольщики ЖК «Чужой Синтетический Квартал» направили коллективное обращение о возврате денег за квартиры.</p>`, created_date: today, projects: 'vko-gask' },
      ]),
    ];
    const homeportal = agent.get('https://api.homeportal.kz');
    homeportal.intercept({ path: '/api/v1/getobjects?page=1', method: 'POST' }).reply(200, options => {
      const input = JSON.parse(String(options.body)) as { search: string; city_id: number; is_paginate: number };
      const entry = entries.find(entry => entry.name === input.search);
      assert.ok(entry);
      assert.equal(input.city_id, 73);
      assert.equal(input.is_paginate, 1);
      requests.push(`https://api.homeportal.kz${options.path}`);
      return JSON.stringify({ success: true, data: { objects: { current_page: 1, last_page: 1, data: [
        { id: entry.id + 1, name: `${entry.name} Запад`, address: 'Алматы, ул. Посторонняя, 99' },
        { id: entry.id + 2, name: `${entry.name} Сосед`, address: 'Оскемен, ул. Посторонняя, 99' },
        { id: entry.id, name: entry.name, address: entry.address },
      ] } } });
    }, { headers: { 'content-type': 'application/json' } }).persist();
    homeportal.intercept({ path: /^\/api\/v1\/objects-detail\/\d+$/ }).reply(200, options => {
      const id = Number(options.path.split('/').at(-1));
      const entry = entries.find(entry => id >= entry.id && id <= entry.id + 2);
      assert.ok(entry);
      const main = id === entry.id;
      const changed = entry.positive && main && commissioned;
      const body = JSON.stringify({ success: true, data: { basicData: {
        name: main || id === entry.id + 1 ? entry.name : 'Чужой Синтетический Квартал',
        address: main ? entry.address : 'ул. Посторонняя, 99',
        city: { id: id === entry.id + 1 ? 2 : 73, name: id === entry.id + 1 ? 'Алматы' : 'Оскемен', name_ru: id === entry.id + 1 ? 'Алматы' : 'г. Усть-Каменогорск' },
        commissioning_date: main && !entry.positive ? `31.12.${year + 2}` : plan,
        act_date: changed ? printedDay(from) : null,
        ...(changed ? { act_number: actNumber, warranty_number: permitNumber, authority: { name: 'Разрешение МИО' }, issue_date: printedDay(from) } : {}),
      }, objectData: { no_of_houses: '1' }, apartmentData: [], companyData: {}, locationData: {} } });
      const url = `https://api.homeportal.kz${options.path}`;
      requests.push(url); nativeBodies.set(url, body);
      return body;
    }, { headers: { 'content-type': 'application/json' } }).persist();
    homeportal.intercept({ path: /^\/api\/v1\/public\/objects\/\d+\/reports\/files$/ }).reply(200, { data: [] }, { headers: { 'content-type': 'application/json' } }).persist();
    const krisha = agent.get('https://krisha.kz');
    krisha.intercept({ path: /^\/region\/ajaxAutocomplete\?/ }).reply(200, [
      { id: 75, alias: 'almaty', name: 'Алматы', type: 'city', hasComplexes: true },
      { id: 224, alias: 'ust-kamenogorsk', name: 'Усть-Каменогорск', type: 'city', hasComplexes: true },
    ], { headers: { 'content-type': 'application/json' } }).persist();
    krisha.intercept({ path: /^\/complex\/ajaxGetComplexesList\?/ }).reply(200, [
      { key: 999999, id: 999998, value: 'Чужой Синтетический Квартал' },
      ...[...entries].reverse().map(entry => ({ key: entry.krishaId + 50_000, id: entry.krishaId, value: entry.name })),
    ], { headers: { 'content-type': 'application/json' } }).persist();
    krisha.intercept({ path: /^\/complex\/search\?/ }).reply(200, options => {
      const entry = entries.find(entry => String(entry.krishaId + 50_000) === new URL(options.path, 'https://krisha.kz').searchParams.get('mapComplexId'));
      assert.ok(entry);
      requests.push(`https://krisha.kz${options.path}`);
      const card = (id: number, name: string, city: string, path: string) => `<div class="complex-card" data-complex-id="${id}" data-name="${name}" data-complex-region="${city}"><a class="complex-card__main-block" data-complex-id="${id}" href="https://krisha.kz/complex/show/${path}/">${name}</a></div>`;
      return `<!doctype html><body><script>window.data=${JSON.stringify({ search: { ids: [999997, 999998, entry.krishaId] } })}</script><div class="complex-cards--search">${card(999997, entry.name, 'Алматы', 'almaty/same-name-decoy')}${card(999998, 'Чужой Синтетический Квартал', 'Усть-Каменогорск', 'ust-kamenogorsk/other-project-decoy')}${card(entry.krishaId, entry.name, 'Усть-Каменогорск', `ust-kamenogorsk/${entry.slug}`)}</div></body>`;
    }, { headers: { 'content-type': 'text/html' } }).persist();
    for (const entry of entries) krisha.intercept({ path: `/complex/show/ust-kamenogorsk/${entry.slug}/` }).reply(200, options => {
      requests.push(`https://krisha.kz${options.path}`);
      return `<!doctype html><html><head><link rel="canonical" href="https://krisha.kz${options.path}"></head><body><h1>${entry.name}</h1><script>window.data=${JSON.stringify({ complex: {
        id: entry.krishaId, name: entry.name, region: 'Усть-Каменогорск', address: entry.address,
        stateText: entry.positive ? 'Строящийся' : 'Статус не указан', photos: [], layouts: [],
      } })}</script></body></html>`;
    }, { headers: { 'content-type': 'text/html' } }).persist();
    const government = agent.get('https://www.gov.kz');
    government.intercept({ path: '/api/v1/public/_/c/k6', method: 'POST' }).reply(204, '', { headers: { 'set-cookie': '_gk6=combined-recorded-public-session; Path=/; Secure' } }).persist();
    government.intercept({ path: /^\/api\/v1\/public\/content-manager\/news\?/ }).reply(200, options => {
      requests.push(`https://www.gov.kz${options.path}`);
      const url = new URL(options.path, 'https://www.gov.kz');
      assert.equal(url.searchParams.get('projects'), 'vko-gask');
      return JSON.stringify(url.searchParams.get('page') === '1' ? [...publications].reverse() : []);
    }, { headers: { 'content-type': 'application/json' } }).persist();
    agent.get('https://lite.duckduckgo.com').intercept({ path: /.*/, method: 'POST' }).reply(200, options => {
      const query = new URLSearchParams(String(options.body)).get('q')!;
      const entry = entries.find(entry => query.includes(entry.name) || query.includes(entry.address));
      assert.ok(entry);
      assert.match(query, /Оскемен|Усть-Каменогорск/iu);
      requests.push(`https://lite.duckduckgo.com/?q=${encodeURIComponent(query)}`);
      const hits = [catalogUrl(entry.slug), inspectionUrl(entry.slug), ...decoyUrls.filter(url => url.includes(`/${entry.slug}/`))];
      return `<!doctype html><html><body><table>${hits.map((url, index) => `<tr><td>${index + 1}.</td><td><a rel="nofollow" class="result-link" href="${url}">ЖК «${entry.name}» в Оскемене</a></td></tr><tr><td></td><td class="result-snippet">Индекс обещает 100% против 0%, но не является источником измерений.</td></tr>`).join('')}</table></body></html>`;
    }, { headers: { 'content-type': 'text/html' } }).persist();
    for (const [url, body] of pages) agent.get(new URL(url).origin).intercept({ path: new URL(url).pathname }).reply(200, () => {
      requests.push(url); return body;
    }, { headers: { 'content-type': 'text/html; charset=utf-8' } }).persist();
    const offer = 'Первоначальный взнос: 20%.';
    recordMetaCollection(t, request => {
      const entry = entries.find(entry => request.query === entry.name);
      assert.ok(entry);
      requests.push(`https://www.facebook.com/ads/library/?q=${encodeURIComponent(request.query)}`);
      const ad = (offset: number, text: string) => ({ id: entry.id + offset, text, pageId: '339900',
        pageName: 'ТОО «Синтетическая Витрина»', firstShownAt: `${today}T00:00:00.000Z` });
      const own = ad(1_000_000, `ЖК ${entry.name} в Оскемене. ${entry.positive ? offer : 'Выберите квартиру и запишитесь на просмотр.'}`);
      const duplicate = entry.positive ? [ad(2_000_000, `ЖК ${entry.name} в Оскемене. ${offer}`)] : [];
      const decoys = [ad(3_000_000, `ЖК ${entry.name} в Алматы. Внесите 500 000 тенге за бронь.`),
        ad(4_000_000, 'ЖК Чужой Синтетический Квартал в Оскемене. Внесите 500 000 тенге за бронь.')];
      if (!request.after) return { ads: decoys, after: 'recorded-next-native-page' };
      assert.equal(request.after, 'recorded-next-native-page');
      return { ads: [own, ...duplicate] };
    });

    const discovered = await discover(f, selected.name);
    const acquiredAppeal = (await f.getPool().query<{ payload: Material }>(
      "SELECT payload FROM materials WHERE dataset='production' AND payload->>'url'=$1", [officialUrl(appealId)],
    )).rows[0]?.payload;
    assert.ok(acquiredAppeal, 'Ordinary government discovery must capture the appeal alongside the legal notice');
    const appealVersion = acquiredAppeal.versions.find(version => version.id === acquiredAppeal.currentVersionId);
    assert.ok(appealVersion);
    assert.ok(acquiredAppeal.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === discovered.projectId),
      `The acquired appeal must establish its own exact house: ${JSON.stringify({ identityChecks: acquiredAppeal.metadata.identityChecks, target: appealVersion.metadata?.target })}`);
    assert.equal(acquiredAppeal.rights, 'public', 'The actual informational-notice text grant must admit the appeal');
    assert.ok(appealVersion.fragments.some(fragment => fragment.public && fragment.text.includes(appeal)));
    const first = await publishResearch(f, discovered.requestId);
    assert.ok(first.context.sourceVersions.some(version => version.id === appealVersion.sourceVersionId),
      'The coordinator must select the acquired appeal, not derive R4 from another document');
    await assertAssessment(f, first, codes, 100, 'red');
    const facts = first.context.riskFacts;
    assert.deepEqual(facts.map(fact => fact.factor).sort(), codes);
    const fact = (code: RiskFactorId) => { const result = facts.find(fact => fact.factor === code); assert.ok(result); return result; };
    const expectedAdIds = [1_000_000, 2_000_000].map(offset => String(selected.id + offset));
    const facebookAdId = (value: string): string | null => {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'www.facebook.com' && url.pathname === '/ads/library/'
        ? url.searchParams.get('id') : null;
    };
    const paymentUrl = first.context.sourceVersions.find(version => version.id === fact('R2').evidence[0]!.sourceVersionId)!.sourceUrl!;
    const advertisingUrls = [...new Set(fact('R3').evidence.map(citation => first.context.sourceVersions.find(version => version.id === citation.sourceVersionId)!.sourceUrl!))];
    const krishaUrl = `https://krisha.kz/complex/show/ust-kamenogorsk/${selected.slug}/`;
    const advertisingAdUrls = advertisingUrls.filter(url => url !== krishaUrl);
    assert.ok(expectedAdIds.includes(facebookAdId(paymentUrl) ?? ''), 'R2 must cite an independently acquired matching advertisement, not a city/project decoy');
    assert.equal(advertisingAdUrls.length, 1);
    assert.ok(expectedAdIds.includes(facebookAdId(advertisingAdUrls[0]!) ?? ''), 'R3 must cite a matching advertisement');
    assert.deepEqual(new Set(first.context.sourceVersions.flatMap(version => {
      const id = version.sourceUrl ? facebookAdId(version.sourceUrl) : null;
      return id && expectedAdIds.includes(id) ? [id] : [];
    })), new Set(expectedAdIds), 'Both genuine acquired advertisements must remain selected without duplicating their risk weight');
    await assertLineage(f, first, fact('R1'), [officialUrl(legalId)]);
    await assertLineage(f, first, fact('R2'), [paymentUrl]);
    await assertLineage(f, first, fact('R3'), [krishaUrl, advertisingAdUrls[0]!]);
    await assertLineage(f, first, fact('R4'), [officialUrl(appealId)]);
    await assertLineage(f, first, fact('R5'), [ownUrl(selected.slug), inspectionUrl(selected.slug)]);
    await assertLineage(f, first, fact('R6'), [nativeUrl(selected.id)]);
    assert.deepEqual(fact('R1').details?.absentRoutes, ['khc_guarantee', 'mio_bank_participation', 'mio_after_frame']);
    assert.equal(fact('R1').details?.alternativeBasisChecked, true);
    assert.ok(fact('R1').evidence.some(citation => citation.quote === denial));
    assert.equal(fact('R2').details?.verificationMethod, 'literal_first_party_payment_offer_v1');
    assert.ok(fact('R2').evidence.some(citation => citation.quote.includes(offer)));
    assert.equal(fact('R3').details?.verificationMethod, 'selected_native_advertising_stage_v1');
    assert.ok(fact('R3').evidence.some(citation => citation.quote.includes('Строящийся')));
    assert.notEqual(fact('R2').explanation, fact('R3').explanation);
    assert.equal(fact('R4').details?.originKind, 'authority_record');
    assert.equal(fact('R4').details?.participantCount, 14);
    assert.equal(fact('R4').details?.participantCountBasis, 'explicit_appeal_signatories');
    assert.ok(fact('R4').evidence.some(citation => citation.quote === appeal));
    assert.equal(fact('R5').details?.advertisedReadyPercent, 80);
    assert.equal(fact('R5').details?.observedReadyPercent, 40);
    assert.equal(fact('R5').details?.advertisedAt, measuredAt);
    assert.equal(fact('R5').details?.observedAt, measuredAt);
    assert.equal(fact('R5').details?.metricKind, 'overall_physical_readiness');
    assert.equal(fact('R5').details?.comparable, true);
    const progressFacts = first.report.body.sourceFacts!.filter(item => item.key === 'progress.readyPercent');
    assert.deepEqual(progressFacts.map(item => item.value).sort(), ['40', '80']);
    assert.equal(fact('R6').details?.plannedCompletion, `${year - 2}-12-31`);
    assert.equal(fact('R6').details?.actualCommissioningDate, null);
    assert.equal(fact('R6').details?.deadlineDisagreement, false);
    assert.ok(Number(fact('R6').details?.delayDays) > 0);
    const native = first.context.sourceVersions.find(version => version.sourceUrl === nativeUrl(selected.id))!;
    const originalNative = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [native.id])).rows[0]!.payload;
    assert.ok(originalNative.storageKey);
    const rawNative = Buffer.from(await f.storage.get(originalNative.storageKey)).toString('utf8');
    assert.equal(rawNative, nativeBodies.get(`https://api.homeportal.kz/api/v1/objects-detail/${selected.id}`));
    assert.equal(JSON.parse(rawNative).data.basicData.act_date, null, 'The explicit absence originates in the captured native field');
    const nativeMaterial = await f.getMaterial(native.materialId);
    assert.ok(nativeMaterial);
    const nativeVersion = nativeMaterial.versions.find(version => version.sourceVersionId === native.id)!;
    const dependencies = fact('R6').details?.sourceDependencies as { sourceVersionId: string; actual: { state: string; raw: unknown; provenance: { locator: string; quote: string } } }[];
    assert.equal(dependencies.length, 1);
    assert.equal(dependencies[0]!.sourceVersionId, native.id);
    assert.deepEqual(dependencies[0]!.actual, { state: 'absent', value: null, raw: null, provenance: {
      sourceUrl: `https://api.homeportal.kz/api/v1/objects-detail/${selected.id}`, locator: 'json:$.data.basicData.act_date', quote: 'null',
    } });
    const ownMaterial = (await f.getMaterialsForReport(first.report.id)).find(material => material.url === ownUrl(selected.slug));
    const ownVersion = ownMaterial?.versions.find(version => version.id === ownMaterial.currentVersionId);
    assert.ok(ownVersion, 'The independently discovered developer source must remain in the public report materials');
    const catalogueRequest = requests.indexOf(catalogUrl(selected.slug));
    const developerRequest = requests.indexOf(ownUrl(selected.slug));
    assert.ok(catalogueRequest >= 0 && developerRequest > catalogueRequest,
      'The developer page is absent from search results and must be acquired after following its real catalogue anchor');
    assert.equal(Buffer.from(await f.storage.get((await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [ownVersion.sourceVersionId])).rows[0]!.payload.storageKey!)).toString('utf8'), pages.get(ownUrl(selected.slug)));

    const assertDecoysExcluded = async (publication: RiskE2eCheckpoint, entry: typeof selected) => {
      const current = publication.context;
      const forbidden = [nativeUrl(entry.id + 1), nativeUrl(entry.id + 2), ...decoyUrls,
        ...entries.flatMap(other => [officialUrl(other.id + 30_000), officialUrl(other.id + 40_000),
          `https://www.facebook.com/ads/library/?id=${other.id + 3_000_000}`, `https://www.facebook.com/ads/library/?id=${other.id + 4_000_000}`])];
      assert.ok(current.sourceVersions.every(version => !forbidden.includes(version.sourceUrl ?? '')));
      for (const item of current.riskFacts) for (const citation of item.evidence) {
        assert.ok(current.sourceVersions.some(version => version.id === citation.sourceVersionId && !forbidden.includes(version.sourceUrl ?? '')));
      }
      const candidates = (await f.getPool().query<{ payload: Material }>("SELECT payload FROM materials WHERE dataset='production' AND payload->>'url'=ANY($1::text[])", [[nativeUrl(entry.id + 1), nativeUrl(entry.id + 2)]])).rows.map(row => row.payload);
      assert.ok([entry.id + 1, entry.id + 2].every(id => requests.includes(`https://api.homeportal.kz/api/v1/objects-detail/${id}`)),
        'Both misleading near-name native bodies must actually be acquired, whether discarded or retained as unconfirmed candidates');
      assert.ok(candidates.every(material => !material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === publication.report.subject.id)));
      assert.ok(decoyUrls.filter(url => url.includes(`/${entry.slug}/`)).every(url => requests.includes(url)), 'Search decoys must be fetched, not removed by the recording');
      assert.equal(current.sourceFacts?.some(item => item.key === 'progress.readyPercent' && ['100', '0'].includes(item.value)), false);
      assert.ok(current.sourceVersions.filter(version => version.sourceUrl?.startsWith('https://www.facebook.com/')).every(version => {
        const material = publication.context.materials.find(material => material.id === version.materialId);
        return material?.projectIds.length === 1 && material.projectIds[0] === publication.report.subject.id;
      }));
    };
    await assertDecoysExcluded(first, selected);
    const immutableFirst = structuredClone(await f.getReport(first.report.id));
    const firstPublicFile = await f.service.getPublicMaterialFile(native.materialId, nativeVersion.id);
    assert.ok(firstPublicFile);
    const initialDeadline = (await f.getProject(discovered.projectId))!.deadlines;
    assert.equal(initialDeadline.length, 1);
    assert.equal(initialDeadline[0]!.date.value, `${year - 2}-12-31`);

    // Ordinary collection acquires a changed institutional original. The construction ad is
    // intentionally left unchanged: the official whole-card act must defeat that stale claim.
    commissioned = true;
    const collected = await f.collectOnce({ sourceId: 'homeportal-search', projectId: discovered.projectId, regionId: 'oskemen', immediateAnalysis: true });
    assert.equal(collected.access.status, 'available');
    assert.equal(collected.changed, 1);
    const materialJob = await f.requestRefresh(actor, { subject: { type: 'material', id: native.materialId }, reason: 'Опубликовать обновленный документ найденного источника' });
    assert.ok(materialJob.subject);
    const materialPublication = await f.publish(materialJob.subject, materialRunner, materialJob.inputVersionIds, materialJob.id);
    assert.ok(materialPublication.prepared.context.sourceVersions.some(version => version.sourceUrl === nativeUrl(selected.id) && version.id !== native.id));
    const second = await f.publishProject(discovered.projectId);
    const currentRisk = await assertAssessment(f, second, ['R2', 'R4', 'R5'], 50, 'yellow');
    assert.notEqual(second.report.id, first.report.id);
    for (const code of ['R1', 'R3', 'R6']) {
      const withdrawn = currentRisk.factors.find(factor => factor.code === code)!;
      assert.equal(withdrawn.state, 'unknown', 'Contradiction/commissioning withdraws confirmation; it does not prove general safety');
      assert.deepEqual(withdrawn.evidenceIds, []);
    }
    const newNative = second.context.sourceVersions.find(version => version.sourceUrl === nativeUrl(selected.id))!;
    assert.notEqual(newNative.id, native.id);
    assert.ok(!second.report.inputVersionIds.includes(native.id));
    assert.equal(newNative.issuedAt, from);
    const newCapture = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [newNative.id])).rows[0]!.payload;
    assert.ok(newCapture.storageKey);
    const changedRaw = Buffer.from(await f.storage.get(newCapture.storageKey)).toString('utf8');
    assert.equal(changedRaw, nativeBodies.get(`https://api.homeportal.kz/api/v1/objects-detail/${selected.id}`));
    assert.equal(hash(changedRaw), newCapture.rawHash);
    assert.notEqual(newCapture.rawHash, originalNative.rawHash);
    const changedBasic = JSON.parse(changedRaw).data.basicData;
    assert.equal(changedBasic.warranty_number, permitNumber);
    assert.equal(changedBasic.act_number, actNumber);
    assert.equal(changedBasic.act_date, printedDay(from));
    assert.equal(changedBasic.commissioning_date, plan, 'An actual commissioning act is not a fabricated deadline revision');
    const currentNative = await f.getMaterial(native.materialId);
    const currentVersion = currentNative!.versions.find(version => version.id === currentNative!.currentVersionId)!;
    assert.notEqual(currentVersion.id, nativeVersion.id);
    assert.ok(currentVersion.text.includes(permitNumber) && currentVersion.text.includes(actNumber));
    const publicFacts = second.report.body.sourceFacts!;
    assert.ok(publicFacts.some(item => item.sourceVersionId === newNative.id && item.value === permitNumber));
    assert.ok(publicFacts.some(item => item.key === 'commissioning_act_date' && item.sourceVersionId === newNative.id && [printedDay(from), from].includes(item.value)));
    const datedDenial = fact('R1').evidence.find(citation => citation.quote === denial)!;
    assert.ok(second.context.evidence.some(fragment => fragment.sourceVersionId === datedDenial.sourceVersionId &&
      fragment.text.slice(datedDenial.start, datedDenial.end) === denial),
    'The conflicting dated denial remains available from its exact historical source, without requiring model-generated findings');
    const currentProject = (await f.getProject(discovered.projectId))!;
    assert.deepEqual(currentProject.deadlines.filter(deadline => deadline.kind === 'project').map(deadline => deadline.date.value),
      [`${year - 2}-12-31`], 'The unchanged plan is retained once, not replaced with the commissioning date');
    assert.deepEqual(currentProject.deadlines.filter(deadline => deadline.kind === 'actual').map(deadline => deadline.date.value),
      [from], 'The independently acquired act records actual commissioning separately from the plan');
    assert.ok(currentProject.deadlines.every(deadline => deadline.supersedesId === null && deadline.partIds.length === 0));
    assert.ok(second.report.body.timeline.every(event => !/перенес|продл[её]н|новый срок/iu.test(`${event.title} ${event.description}`)));
    for (const code of ['R2', 'R4', 'R5'] as const) {
      const surviving = second.context.riskFacts.filter(fact => fact.factor === code);
      assert.equal(surviving.length, 1, 'Duplicate ads and repeated captures must never stack a factor');
      assert.deepEqual(surviving[0]!.evidence, fact(code).evidence, 'Unchanged independent evidence keeps its original version and exact quotations');
      const expected = code === 'R2' ? [paymentUrl]
        : code === 'R4' ? [officialUrl(appealId)] : [ownUrl(selected.slug), inspectionUrl(selected.slug)];
      await assertLineage(f, second, surviving[0]!, expected);
    }
    const refreshedState = await f.readState({ subjects: [{ type: 'project', id: discovered.projectId }], expandSubjects: true });
    assert.equal(refreshedState.riskFacts.some(row => row.subject.type === 'project' && row.subject.id === discovered.projectId && row.fact.factor === 'R6'), false);
    const repeated = await f.collectOnce({ sourceId: 'homeportal-search', projectId: discovered.projectId, regionId: 'oskemen' });
    assert.equal(repeated.changed, 0);
    assert.deepEqual(await f.getReport(first.report.id), immutableFirst, 'Later counterevidence must not rewrite the first 100-point report');
    assert.equal(hash(await f.storage.get(originalNative.storageKey)), originalNative.rawHash);
    assert.deepEqual(await f.service.getPublicMaterialFile(native.materialId, nativeVersion.id), firstPublicFile);
    assert.ok(currentProject.report.history.some(report => report.id === first.report.id));
    await assertDecoysExcluded(second, selected);

    // A separate ordinary intake sees equally alarming wrong-project/wrong-city candidates
    // but no matching positive facts. This prevents a combined score from merely borrowing
    // the first project's evidence or index claims after several reports already exist.
    const neutral = entries[1]!;
    const neutralResearch = await discover(f, neutral.name);
    assert.notEqual(neutralResearch.projectId, discovered.projectId);
    const neutralReport = await publishResearch(f, neutralResearch.requestId);
    const neutralRisk = await assertAssessment(f, neutralReport, [], 0, 'green');
    assert.ok(neutralRisk.factors.every(factor => factor.state === 'unknown' && factor.evidenceIds.length === 0));
    assert.deepEqual(neutralReport.context.riskFacts, []);
    await assertDecoysExcluded(neutralReport, neutral);
    const firstIds = new Set(first.report.inputVersionIds);
    assert.ok(neutralReport.report.inputVersionIds.every(id => !firstIds.has(id)));
    assert.deepEqual(await f.getReport(first.report.id), immutableFirst);
    assert.equal(externalModelCalls, 0, 'No live paid narrative/discovery model may participate');
    for (const host of ['krisha.kz', 'api.homeportal.kz', 'www.gov.kz', 'lite.duckduckgo.com', 'combined-catalog.example.org', 'combined-developer.example.org', 'www.facebook.com']) {
      assert.ok(lookups.includes(host), `Recorded HTTP transport must retain actual SafeHttp DNS admission for ${host}`);
    }
  });
});

// Serial opt-in: SAQ_COMBINED_RISK_E2E_INTEGRATION=1 npx tsx --test --test-concurrency=1 packages/db/src/combined-risk-e2e.integration.test.ts
// Requires administrative DATABASE_URL, Docker and the pinned HTML extraction runtime; Meta's external native bridge is recorded.
// Synthetic acquisition proves these supported derivations together, not live-source coverage,
// complete legal-corpus coverage or automatic part-scope mapping. Documented standstill semantics
// are covered separately without model, network or database calls.
