import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AnalysisRunner, EvidenceCitation, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import type { SourceVersion } from '../../domain/src/index.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import { recordMaterialReading, recordMetaCollection, withRiskE2e, type RiskE2eFixture, type RiskE2eCheckpoint } from './test-support/risk-e2e-fixture.js';

const runner: AnalysisRunner = {
  id: 'synthetic-source-transport', version: 'advertisement-source-transport-1',
  async run(_request, prepared) {
    const fragment = prepared.context.evidence[0];
    const quote = fragment?.text.slice(0, 240);
    const findings = fragment && quote ? [{ id: 'observed-source', type: 'source_fact' as const,
      subject: prepared.context.subject, scope: prepared.context.scope, event_at: null,
      title: 'Получен материал источника', explanation: 'Доступен сохранённый фрагмент материала.',
      evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start: 0, end: quote.length }],
      legal: [], legal_conclusion: false, extraction_confidence: 'high' as const }] : [];
    return { status: 'succeeded', model: 'gpt-6-luna', sessionId: 'synthetic-advertisement',
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1, toolCalls: 0 },
      narrative: { summary: findings.length ? [{ text: 'Сохранён материал внешнего источника.', finding_ids: ['observed-source'] }] : [],
        findings, timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
        coverage: { checked_source_version_ids: prepared.context.sourceVersions.map(source => source.id), earliest_event_at: null,
          gaps: [], extraction_complete: true, legal_corpus_complete: false } } };
  },
};

type AdvertisingCase = { name: string; id: number; stateText: string; creative?: string; duplicate?: boolean; news?: boolean; official?: boolean; gate?: 'forbidden'; wrong?: boolean };
const cards: AdvertisingCase[] = [
  { name: 'ЖК Нативная Реклама', id: 823101, stateText: 'Строящийся' },
  { name: 'ЖК Мета Два Источника', id: 823102, stateText: 'Строящийся', creative: 'Узнайте актуальные условия покупки квартир. Обратитесь в отдел продаж.' },
  { name: 'ЖК Пауза Источника', id: 823103, stateText: 'Приостановлен' },
  { name: 'ЖК Завершенная Реклама', id: 823104, stateText: 'Сдан в эксплуатацию', creative: 'Квартиры с ключами. Приходите на просмотр.' },
  { name: 'ЖК Редакционная Новость', id: 823105, stateText: 'Статус не указан', news: true },
  { name: 'ЖК Чужие Кандидаты', id: 823106, stateText: 'Статус не указан', wrong: true },
  { name: 'ЖК Повтор Рекламы', id: 823107, stateText: 'Строящийся', creative: 'Покажем квартиры и благоустройство. Запишитесь на экскурсию.', duplicate: true },
  { name: 'ЖК Раздельные Факторы', id: 823108, stateText: 'Строящийся', creative: 'Первоначальный взнос: 20%.' },
  { name: 'ЖК Акт Против Рекламы', id: 823109, stateText: 'Строящийся', creative: 'Выбирайте квартиру и планировку.', official: true },
  { name: 'ЖК Закрытый Доступ', id: 823110, stateText: 'Статус не указан', gate: 'forbidden' },
  { name: 'ЖК Права Сбора', id: 823111, stateText: 'Статус не указан', creative: 'Открыта запись на просмотр квартир.' },
  { name: 'ЖК Защита Адресов', id: 823112, stateText: 'Статус не указан', creative: 'Открыт отдел продаж квартир.' },
  { name: 'ЖК Неподтвержденная Стадия', id: 823113, stateText: 'Предположительно строящийся' },
];

async function discoverProject(f: RiskE2eFixture, card: AdvertisingCase): Promise<string> {
  const request = await f.createResearchRequest({ id: 'advertisement-e2e', role: 'admin' }, { name: card.name, cityId: 'oskemen' });
  await f.runCollectionJob(request.id);
  const planned = await f.research.loadResearchSnapshot(request.id);
  const native = planned?.jobs.find(job => job.sourceId === 'krisha-projects' && job.payload.operation === 'research-source');
  assert.ok(native);
  await f.runCollectionJob(native.id);
  const researched = await f.readResearchRequest(request.id);
  assert.ok(researched?.projectId);
  const project = await f.getProject(researched.projectId);
  assert.ok(project);
  assert.equal(project.identityStatus, 'confirmed');
  assert.equal(project.stage, 'unknown', 'Krisha claims must not silently promote the global project stage');
  return project.id;
}

async function assertLineage(f: RiskE2eFixture, publication: RiskE2eCheckpoint, citations: EvidenceCitation[]): Promise<SourceVersion[]> {
  const sources: SourceVersion[] = [];
  for (const citation of citations) {
    const fragment = publication.context.evidence.find(fragment => fragment.id === citation.evidenceId);
    assert.ok(fragment);
    assert.equal(fragment.sourceVersionId, citation.sourceVersionId);
    assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
    assert.ok(publication.report.inputVersionIds.includes(citation.sourceVersionId));
    const state = await f.readState({ materialIds: [fragment.materialId] });
    const material = state.materials.find(material => material.id === fragment.materialId)!;
    const version = material.versions.find(version => version.sourceVersionId === citation.sourceVersionId && version.extractionVersion === fragment.extractionVersion)!;
    if (material.sourceId === 'meta-ads' && fragment.id === `${version.id}-native-publisher-body`) {
      assert.ok(!version.fragments.some(original => original.id === fragment.id), 'Internal citation is not a new persisted/public material version');
      const reader = await f.getMaterial(material.id, { versionId: version.id, includeReading: true, readingActor: { id: 'advertisement-reader', role: 'analyst' } });
      const selected = reader!.versions.find(current => current.id === version.id)!;
      assert.equal(reader!.selectedVersionId, version.id);
      assert.equal(selected.fragments.find(original => original.id === fragment.id)?.text, fragment.text);
      assert.equal(selected.fragments.find(original => original.id === fragment.id)?.public, false);
      const reportMaterials = await f.getMaterialsForReport(publication.report.id, { id: 'advertisement-reader', role: 'analyst' });
      assert.equal(reportMaterials.find(current => current.id === material.id)?.versions.find(current => current.id === version.id)?.fragments.find(original => original.id === fragment.id)?.text, fragment.text);
      const persisted = await f.getReport(publication.report.id);
      assert.ok(persisted!.body.findings.some(finding => finding.evidenceCitations?.some(saved => saved.evidenceId === citation.evidenceId && saved.quote === citation.quote)));
      const guest = await f.getMaterial(material.id);
      assert.ok(!guest!.versions.some(current => current.fragments.some(original => original.id === fragment.id)));
    } else {
      assert.ok(version.fragments.some(original => original.public && original.id === fragment.id && original.text === fragment.text));
    }
    const source = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [citation.sourceVersionId])).rows[0]!.payload;
    assert.ok(source.storageKey);
    assert.ok(source.storageKey.startsWith('private/'));
    assert.equal(createHash('sha256').update(await f.storage.get(source.storageKey)).digest('hex'), source.rawHash);
    assert.equal(source.rawHash, version.rawHash);
    assert.ok(version.publicStorageKey);
    assert.equal(Buffer.from(await f.storage.get(version.publicStorageKey)).toString(), version.text);
    const publicMaterial = await f.getMaterial(material.id);
    assert.equal(publicMaterial!.versions.find(current => current.id === version.id)!.storageKey, null);
    assert.ok((await f.getMaterialsForReport(publication.report.id)).some(material => material.id === fragment.materialId));
    sources.push(source);
  }
  return sources;
}

async function assertAdvertising(f: RiskE2eFixture, projectId: string, score: number): Promise<{ publication: RiskE2eCheckpoint; fact: VerifiedRiskFact | undefined }> {
  // Collection commits a pending native capture; immediateAnalysis does not execute its separate mandatory reading job.
  const extractions = await f.getPool().query<{ id: string }>(
    "SELECT id FROM jobs WHERE kind='extract' AND status='queued' AND subject_type='material' AND payload#>>'{payload,purpose}'='material_semantics' AND payload#>>'{payload,target,projectId}'=$1", [projectId]);
  for (const extraction of extractions.rows) await f.runCollectionJob(extraction.id);
  const publication = await f.publishProject(projectId);
  const assessment = publication.report.body.riskAssessment!;
  assert.equal(assessment.score, score);
  assert.equal(assessment.factors.find(factor => factor.code === 'R3')!.state, score ? 'confirmed' : 'unknown');
  assert.equal(assessment.factors.find(factor => factor.code === 'R3')!.weight, 10);
  assert.equal((await f.getProject(projectId))!.score, score);
  const fact = publication.context.riskFacts.find(fact => fact.factor === 'R3');
  if (score) {
    assert.ok(fact);
    assert.match(fact.explanation, /заявление рекламного источника/);
    assert.match(fact.explanation, /не независимое официальное подтверждение/);
    assert.equal(fact.details?.verificationMethod, 'selected_native_advertising_stage_v1');
    await assertLineage(f, publication, fact.evidence);
  } else assert.equal(fact, undefined);
  return { publication, fact };
}

test('R3: independently acquired native/Meta advertising, exact stage lineage and non-advertising/access contradictions', {
  skip: process.env.SAQ_ADVERTISEMENT_E2E_INTEGRATION !== '1', timeout: 240_000,
}, async t => {
  const dns: Record<string, string> = {};
  const { agent, lookups } = mockPublicHttp(t, dns);
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { modelCalls++; throw new Error('Unexpected external/model fetch in deterministic advertising discovery'); });
  const advertisingQueries: string[] = [];
  const nativeRequests: string[] = [];
  const native = agent.get('https://krisha.kz');
  native.intercept({ path: /^\/region\/ajaxAutocomplete\?/ }).reply(200, JSON.stringify([
    { id: 75, alias: 'almaty', name: 'Алматы', type: 'city', hasComplexes: true },
    { id: 224, alias: 'ust-kamenogorsk', name: 'Усть-Каменогорск', type: 'city', hasComplexes: true },
  ]), { headers: { 'content-type': 'application/json' } }).persist();
  native.intercept({ path: /^\/complex\/ajaxGetComplexesList\?/ }).reply(200, JSON.stringify([
    { key: 999997, id: 999996, value: 'ЖК Чужая Очередь' },
    ...[...cards].reverse().map(card => ({ key: card.id + 50_000, id: card.id, value: card.name })),
  ]), { headers: { 'content-type': 'application/json' } }).persist();
  native.intercept({ path: /^\/complex\/search\?/ }).reply(200, options => {
    nativeRequests.push(String(options.path));
    const id = new URL(String(options.path), 'https://krisha.kz').searchParams.get('mapComplexId');
    const card = cards.find(card => String(card.id + 50_000) === id);
    assert.ok(card);
    const own = `<div class="complex-card" data-complex-id="${card.id}" data-name="${card.name}" data-complex-region="Усть-Каменогорск"><a class="complex-card__main-block" data-complex-id="${card.id}" href="https://krisha.kz/complex/show/ust-kamenogorsk/advertising-${card.id}/">${card.name}</a></div>`;
    const decoy = '<div class="complex-card" data-complex-id="999996" data-name="ЖК Чужая Очередь" data-complex-region="Алматы"><a class="complex-card__main-block" data-complex-id="999996" href="https://krisha.kz/complex/show/almaty/decoy/">Чужой</a></div>';
    return `<!doctype html><body><script>window.data=${JSON.stringify({ search: { ids: [999996, card.id] } })}</script><div class="complex-cards--search">${card.id % 2 ? decoy + own : own + decoy}</div></body>`;
  }, { headers: { 'content-type': 'text/html' } }).persist();
  for (const card of cards) {
    const path = `/complex/show/ust-kamenogorsk/advertising-${card.id}/`;
    native.intercept({ path }).reply(200, () => `<!doctype html><html><head><link rel="canonical" href="https://krisha.kz${path}"></head><body><h1>${card.name}</h1><script>window.data=${JSON.stringify({ complex: {
      id: card.id, name: card.name, region: 'Усть-Каменогорск', address: `Оскемен, улица Источников, ${card.id % 100}`,
      stateText: card.stateText, photos: [], layouts: [],
    } })}</script></body></html>`, { headers: { 'content-type': 'text/html' } }).persist();
  }
  recordMetaCollection(t, request => {
    advertisingQueries.push(request.query);
    const card = cards.find(card => card.name.replace(/^ЖК\s+/u, '') === request.query);
    assert.ok(card);
    if (card.gate) return { ads: [], error: 'Meta collector HTTP 403; redirects/authentication are not followed', httpStatus: 403 };
    const own = { id: card.id + 1_000_000, text: `${card.name} в Оскемене. ${card.creative ?? 'Выберите квартиру и планировку.'}` };
    const decoys = [
      { id: card.id + 2_000_000, text: 'ЖК Другая Река в Алматы. Внесите 500 000 тенге за бронь.' },
      { id: card.id + 3_000_000, text: `${card.name} в Алматы. Выберите квартиру.` },
    ];
    return { ads: [...(card.wrong ? decoys : card.id % 2 ? [...decoys, own] : [own, ...decoys]),
      ...(card.duplicate ? [{ id: card.id + 4_000_000, text: `${card.name} в Оскемене. ${card.creative}` }] : [])] };
  });
  const news = cards.find(card => card.news)!;
  let newsIndexFetched = false;
  let articleFetched = false;
  agent.get('https://api.gdeltproject.org').intercept({ path: /^\/api\/v2\/doc\/doc\?/ }).reply(200, options => {
    const query = new URL(String(options.path), 'https://api.gdeltproject.org').searchParams.get('query')!;
    assert.ok(query.includes(news.name.replace(/^ЖК\s+/u, '')));
    newsIndexFetched = true;
    return JSON.stringify({ articles: [
      { url: 'https://news.example.org/unrelated', title: 'ЖК Другая Река в Алматы', domain: 'news.example.org', seendate: '20260916T120000Z' },
      { url: 'https://news.example.org/construction-report', title: `${news.name} в Оскемене`, domain: 'news.example.org', seendate: '20260916T120000Z' },
    ] });
  }, { headers: { 'content-type': 'application/json' } }).persist();
  agent.get('https://news.example.org').intercept({ path: '/construction-report' }).reply(200, () => {
    articleFetched = true;
    return `<!doctype html><html><head><meta name="author" content="Редакция Тестовых Новостей"><meta property="article:published_time" content="2026-09-16T12:00:00Z"></head><body><article><h1>${news.name} в Оскемене</h1><p>${news.name} в Оскемене находится на стадии строительства. Редакция сообщает о плановом совещании и ходе работ, это новостной материал, а не рекламное предложение.</p></article></body></html>`;
  }, { headers: { 'content-type': 'text/html' } }).persist();
  agent.get('https://news.example.org').intercept({ path: '/unrelated' }).reply(200,
    '<!doctype html><body><article><h1>ЖК Другая Река в Алматы</h1><p>ЖК Другая Река в Алматы: редакция посетила другой объект строительства.</p></article></body>', { headers: { 'content-type': 'text/html' } }).persist();
  const official = cards.find(card => card.official)!;
  let officialSearch = false;
  agent.get('https://api.homeportal.kz').intercept({ path: '/api/v1/getobjects?page=1', method: 'POST' }).reply(200, options => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.search, official.name.replace(/^ЖК\s+/u, ''));
    assert.equal(body.city_id, 73);
    officialSearch = true;
    return JSON.stringify({ success: true, data: { objects: { current_page: 1, last_page: 1, data: [
      { id: 989898, name: 'ЖК Другое Завершение' }, { id: 923109, name: official.name },
    ] } } });
  }, { headers: { 'content-type': 'application/json' } }).persist();
  agent.get('https://api.homeportal.kz').intercept({ path: '/api/v1/objects-detail/923109' }).reply(200, JSON.stringify({ success: true, data: {
    basicData: { name: official.name, address: `Оскемен, улица Источников, ${official.id % 100}`, city: { id: 73, name: 'Оскемен' }, act_number: 'Акт-101', act_date: '2020-01-02' },
  } }), { headers: { 'content-type': 'application/json' } }).persist();
  agent.get('https://api.homeportal.kz').intercept({ path: '/api/v1/public/objects/923109/reports/files' }).reply(200,
    JSON.stringify({ success: true, data: [] }), { headers: { 'content-type': 'application/json' } }).persist();

  await withRiskE2e('advertising', ['krisha-projects', 'meta-ads', 'gdelt-news', 'homeportal-search'], async f => {
    await recordMaterialReading(t, cards.map(card => ({ kind: 'project', name: card.name.replace(/^ЖК\s+/u, '') })));
    await f.mutateState(state => {
      state.sources.find(source => source.id === 'meta-ads')!.config.browser = {
        ocr: false, ...(process.env.CONNECTOR_BROWSER_EXECUTABLE ? { executablePath: process.env.CONNECTOR_BROWSER_EXECUTABLE } : {}),
      };
    }, { scope: { sourceIds: ['meta-ads'] } });
    await t.test('native catalog and fetched project card qualify without price or payment', async () => {
      const card = cards[0]!;
      const projectId = await discoverProject(f, card);
      const { publication, fact } = await assertAdvertising(f, projectId, 10);
      assert.equal(publication.report.body.riskAssessment!.factors.find(factor => factor.code === 'R2')!.state, 'unknown');
      const sources = await assertLineage(f, publication, fact!.evidence);
      assert.ok(sources.every(source => source.sourceId === 'krisha-projects'));
      assert.ok(fact!.evidence.some(citation => citation.quote.includes('Строящийся')));
      assert.ok(Buffer.from(await f.storage.get(sources[0]!.storageKey!)).toString().includes('Строящийся'));
    });
    await t.test('Meta library acquisition keeps both advertising and native-stage capture lineages', async () => {
      const card = cards[1]!;
      const projectId = await discoverProject(f, card);
      const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5, immediateAnalysis: true });
      assert.equal(acquired.access.status, 'available');
      assert.equal(acquired.discovered, 3, 'The native page retains the exact matching ad and both identity decoys');
      const { publication, fact } = await assertAdvertising(f, projectId, 10);
      assert.equal(publication.report.body.riskAssessment!.factors.find(factor => factor.code === 'R2')!.state, 'unknown');
      const sources = await assertLineage(f, publication, fact!.evidence);
      assert.deepEqual([...new Set(sources.map(source => source.sourceId))].sort(), ['krisha-projects', 'meta-ads']);
      const stageClaim = fact!.details!.stageClaim;
      assert.ok(stageClaim && typeof stageClaim === 'object' && 'sourceVersionId' in stageClaim);
      assert.equal(stageClaim.sourceVersionId, sources.find(source => source.sourceId === 'krisha-projects')!.id);
      const metaCapture = publication.context.sourceVersions.find(source => source.sourceUrl
        && new URL(source.sourceUrl).searchParams.get('id') === String(card.id + 1_000_000));
      assert.ok(metaCapture, 'The exact matching native ad remains selected');
      const meta = publication.context.materials.find(material => material.id === metaCapture.materialId)!;
      const leaf = await f.publish({ type: 'material', id: meta.id }, runner, meta.sourceVersionIds);
      assert.equal(leaf.report.body.riskAssessment!.factors.find(factor => factor.code === 'R3')!.state, 'unknown', 'A Meta leaf cannot inherit an uncited sibling stage');
      const frozen = sources.map(source => ({ id: source.id, hash: source.rawHash, key: source.storageKey! }));
      card.stateText = 'Сдан в эксплуатацию';
      const changed = await f.collectOnce({ sourceId: 'krisha-projects', projectId, immediateAnalysis: true });
      assert.equal(changed.changed, 1);
      const current = await assertAdvertising(f, projectId, 0);
      assert.ok(!current.publication.context.sourceVersions.some(version => version.id === sources.find(source => source.sourceId === 'krisha-projects')!.id));
      const selectedOld = await f.analysisRepository.readAnalysisContext({ type: 'project', id: projectId }, publication.report.inputVersionIds);
      assert.ok(selectedOld.riskFacts.some(fact => fact.factor === 'R3'), 'Explicit historical selection uses its own captures, not an arbitrary latest native card');
      assert.equal((await f.getReport(publication.report.id))!.body.riskAssessment!.score, 10, 'The published old report remains immutable');
      for (const capture of frozen) assert.equal(createHash('sha256').update(await f.storage.get(capture.key)).digest('hex'), capture.hash);
      card.stateText = 'Строящийся';
    });
    await t.test('arbitrary construction prose is not an exact native stage value', async () => {
      const projectId = await discoverProject(f, cards[12]!);
      await assertAdvertising(f, projectId, 0);
    });
    await t.test('exact paused native status is construction advertising, not a global stage promotion', async () => {
      const projectId = await discoverProject(f, cards[2]!);
      const { fact } = await assertAdvertising(f, projectId, 10);
      assert.ok(fact!.evidence.some(citation => citation.quote.includes('Приостановлен')));
    });
    await t.test('already commissioned advertising does not qualify', async () => {
      const projectId = await discoverProject(f, cards[3]!);
      assert.equal((await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5 })).discovered, 3);
      await assertAdvertising(f, projectId, 0);
    });
    await t.test('discovered publisher news is not advertising even when it reports construction', async () => {
      const projectId = await discoverProject(f, news);
      const acquired = await f.collectOnce({ sourceId: 'gdelt-news', projectId, limit: 4, immediateAnalysis: true });
      assert.equal(acquired.access.status, 'available');
      assert.equal(acquired.discovered, 2);
      assert.ok(newsIndexFetched && articleFetched);
      const { publication } = await assertAdvertising(f, projectId, 0);
      const newsCapture = publication.context.sourceVersions.find(source => source.sourceUrl === 'https://news.example.org/construction-report');
      assert.ok(newsCapture, 'The exact fetched publication, not its search listing or city decoy, is selected');
      const material = await f.getMaterial(newsCapture.materialId);
      assert.equal(material!.kind, 'news');
      assert.ok(publication.context.materials.some(material => material.kind === 'news'));
      assert.ok(publication.context.readingContexts.some(reading => reading.text.includes('стадии строительства')));
    });
    await t.test('wrong project and same-name wrong city candidates never bind or become R3', async () => {
      const projectId = await discoverProject(f, cards[5]!);
      const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5 });
      assert.equal(acquired.discovered, 2);
      const state = await f.readState({ materialIds: acquired.materials, projectIds: [projectId] });
      const ads = state.materials.filter(material => material.sourceId === 'meta-ads');
      assert.deepEqual(ads.map(material => new URL(material.url!).searchParams.get('id')).sort(), [2_000_000, 3_000_000].map(offset => String(cards[5]!.id + offset)).sort());
      assert.ok(ads.every(material => !material.links.some(link => link.confirmed && link.subject.id === projectId)));
      await assertAdvertising(f, projectId, 0);
    });
    await t.test('distinct duplicate ads and recapture do not stack ten points', async () => {
      const projectId = await discoverProject(f, cards[6]!);
      const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5, immediateAnalysis: true });
      assert.equal(acquired.discovered, 4);
      const repeated = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5, immediateAnalysis: true });
      assert.equal(repeated.changed, 0);
      assert.equal(repeated.unchanged, 4);
      const { publication } = await assertAdvertising(f, projectId, 10);
      assert.equal(publication.context.riskFacts.filter(fact => fact.factor === 'R3').length, 1);
      assert.equal(publication.report.body.riskAssessment!.factors.find(factor => factor.code === 'R2')!.state, 'unknown');
    });
    await t.test('paid advertising keeps historical R2 after an ordinary no-payment recapture, without changing R3', async () => {
      const card = cards[7]!;
      const projectId = await discoverProject(f, card);
      const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5, immediateAnalysis: true });
      assert.equal(acquired.discovered, 3);
      const { publication, fact } = await assertAdvertising(f, projectId, 35);
      const payment = publication.context.riskFacts.find(fact => fact.factor === 'R2')!;
      assert.ok(payment);
      assert.equal(publication.report.body.riskAssessment!.factors.find(factor => factor.code === 'R2')!.weight, 25);
      assert.notEqual(payment.explanation, fact!.explanation);
      assert.ok(payment.evidence.some(citation => citation.quote.includes('Первоначальный взнос: 20%.')));
      const paymentSources = await assertLineage(f, publication, payment.evidence);
      assert.ok(paymentSources.every(source => source.sourceId === 'meta-ads'));
      const advertisingSources = await assertLineage(f, publication, fact!.evidence);
      assert.deepEqual([...new Set(advertisingSources.map(source => source.sourceId))].sort(), ['krisha-projects', 'meta-ads']);
      const frozen = [...paymentSources, ...advertisingSources].map(source => ({ hash: source.rawHash, key: source.storageKey! }));
      const before = new Map((await f.readState({ materialIds: acquired.materials })).materials.map(material =>
        [material.id, material.versions.find(version => version.id === material.currentVersionId)!]));
      card.creative = 'Новые квартиры и выбор планировок. Запишитесь на просмотр.';
      const changed = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5, immediateAnalysis: true });
      assert.equal(changed.changed, acquired.materials.length, 'Every native material retains the newly changed shared library response bytes');
      const after = (await f.readState({ materialIds: changed.materials })).materials;
      const semanticChanges: string[] = [];
      for (const material of after) {
        const version = material.versions.find(version => version.id === material.currentVersionId)!;
        assert.notEqual(version.rawHash, before.get(material.id)!.rawHash);
        if (version.significantHash !== before.get(material.id)!.significantHash) semanticChanges.push(material.id);
      }
      assert.equal(semanticChanges.length, 1, 'Only the selected publisher copy changed semantically, not the neighboring creatives');
      assert.equal(new URL(after.find(material => material.id === semanticChanges[0])!.url!).searchParams.get('id'), String(card.id + 1_000_000));
      assert.deepEqual(changed.materials, acquired.materials, 'The same discovered advertisement receives a second capture');
      const current = await assertAdvertising(f, projectId, 10);
      assert.ok(!current.publication.context.riskFacts.some(fact => fact.factor === 'R2'));
      assert.equal(current.publication.report.body.riskAssessment!.factors.find(factor => factor.code === 'R2')!.state, 'unknown');
      assert.ok(!current.publication.context.sourceVersions.some(source => paymentSources.some(previous => previous.id === source.id)));
      const selectedOld = await f.analysisRepository.readAnalysisContext({ type: 'project', id: projectId }, publication.report.inputVersionIds);
      assert.deepEqual(selectedOld.riskFacts.find(fact => fact.factor === 'R2'), payment,
        'Selecting the original capture restores its payment evidence independently of the current ingestion cache');
      assert.ok(selectedOld.riskFacts.some(fact => fact.factor === 'R3'));
      await assertLineage(f, publication, selectedOld.riskFacts.find(fact => fact.factor === 'R2')!.evidence);
      assert.equal((await f.getReport(publication.report.id))!.body.riskAssessment!.score, 35);
      assert.equal((await f.getProject(projectId))!.score, 10, 'Reading selected historical captures cannot replace the current projection');
      for (const capture of frozen) assert.equal(createHash('sha256').update(await f.storage.get(capture.key)).digest('hex'), capture.hash);
    });
    await t.test('automatically discovered actual commissioning contradicts the advertising source construction claim', async () => {
      const projectId = await discoverProject(f, official);
      await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5, immediateAnalysis: true });
      const before = await assertAdvertising(f, projectId, 10);
      const frozen = (await assertLineage(f, before.publication, before.fact!.evidence))
        .map(source => ({ hash: source.rawHash, key: source.storageKey! }));
      const completion = await f.collectOnce({ sourceId: 'homeportal-search', projectId, limit: 4, immediateAnalysis: true });
      assert.equal(completion.access.status, 'available');
      assert.equal(completion.materials.length, 1);
      assert.equal(officialSearch, true, 'Official ID/card URL must come from the real name/city search response');
      const { publication } = await assertAdvertising(f, projectId, 0);
      assert.ok(publication.context.sourceFacts!.some(fact => fact.key === 'commissioning_act_date' && fact.value === '2020-01-02'));
      assert.equal((await f.getProject(projectId))!.stage, 'commissioned', 'The selected official native capture may update the current project stage');
      const selectedOld = await f.analysisRepository.readAnalysisContext({ type: 'project', id: projectId }, before.publication.report.inputVersionIds);
      assert.ok(selectedOld.riskFacts.some(fact => fact.factor === 'R3'),
        'A later unselected official capture and its global stage cannot rewrite the selected old construction claim');
      assert.ok(!selectedOld.sourceVersions.some(source => completion.materials.includes(source.materialId)));
      await assertLineage(f, before.publication, selectedOld.riskFacts.find(fact => fact.factor === 'R3')!.evidence);
      assert.equal((await f.getReport(before.publication.report.id))!.body.riskAssessment!.score, 10);
      assert.equal((await f.getProject(projectId))!.score, 0, 'Historical selection must not replace the current commissioned projection');
      for (const capture of frozen) assert.equal(createHash('sha256').update(await f.storage.get(capture.key)).digest('hex'), capture.hash);
    });
    await t.test('a 403 acquisition is an access gate, never a successful negative ad or fabricated evidence', async () => {
      const projectId = await discoverProject(f, cards[9]!);
      const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5 });
      assert.equal(acquired.access.status, 'forbidden');
      assert.equal(acquired.access.httpStatus, 403);
      assert.equal(acquired.materials.length, 0);
      await assertAdvertising(f, projectId, 0);
    });
    await t.test('ordinary automated-collection permission still gates advertising discovery', async () => {
      const projectId = await discoverProject(f, cards[10]!);
      const before = advertisingQueries.length;
      await f.mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.automatedCollection = false; }, { scope: { sourceIds: ['meta-ads'] } });
      try {
        const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5 });
        assert.equal(acquired.access.status, 'permission_required');
        assert.equal(acquired.materials.length, 0);
        assert.equal(advertisingQueries.length, before, 'No source HTTP request bypasses the permission gate');
      } finally {
        await f.mutateState(state => { state.sources.find(source => source.id === 'meta-ads')!.config.automatedCollection = true; }, { scope: { sourceIds: ['meta-ads'] } });
      }
      await assertAdvertising(f, projectId, 0);
    });
    await t.test('a DNS-resolved private address cannot enter advertising evidence', async () => {
      const projectId = await discoverProject(f, cards[11]!);
      const before = advertisingQueries.length;
      dns['www.facebook.com'] = '127.0.0.1';
      try {
        const acquired = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 5 });
        assert.notEqual(acquired.access.status, 'available');
        assert.equal(acquired.materials.length, 0);
        assert.equal(advertisingQueries.length, before, 'Safe DNS rejection must happen before external HTTP dispatch');
      } finally { delete dns['www.facebook.com']; }
      await assertAdvertising(f, projectId, 0);
    });
    assert.equal(modelCalls, 0, 'No source identity or narrative transport may issue a paid model call');
    assert.ok(nativeRequests.length >= cards.length);
    assert.ok(lookups.includes('krisha.kz') && lookups.includes('www.facebook.com') && lookups.includes('news.example.org'));
  });
});
