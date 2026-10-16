import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AnalysisRunner, EvidenceCitation } from '../../analysis-contracts/src/types.js';
import type { SourceVersion } from '../../domain/src/index.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import { withRiskE2e, type RiskE2eFixture, type RiskE2ePublication } from './test-support/risk-e2e-fixture.js';

const runner: AnalysisRunner = {
  id: 'synthetic-source-transport', version: 'payment-source-transport-1',
  async run(_request, prepared) {
    const fragment = prepared.context.evidence[0];
    const quote = fragment?.text.slice(0, 240);
    const findings = fragment && quote ? [{ id: 'observed-source', type: 'source_fact' as const,
      subject: prepared.context.subject, scope: prepared.context.scope, event_at: null,
      title: 'Получен материал источника', explanation: 'Содержание проверяется по сохранённому фрагменту.',
      evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start: 0, end: quote.length }],
      legal: [], legal_conclusion: false, extraction_confidence: 'high' as const }] : [];
    return { status: 'succeeded', model: 'gpt-6-luna', sessionId: 'synthetic-payment',
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1, toolCalls: 0 },
      narrative: { summary: findings.length ? [{ text: 'Сохранён материал внешнего источника.', finding_ids: ['observed-source'] }] : [],
        findings, timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
        coverage: { checked_source_version_ids: prepared.context.sourceVersions.map(source => source.id), earliest_event_at: null,
          gaps: [], extraction_complete: true, legal_corpus_complete: false } } };
  },
};

type PaymentCase = { label: string; name: string; id: number; offer: string; payment: boolean; identity?: 'other_project' | 'other_city' | 'advertiser_only' };
const cases: PaymentCase[] = [
  { label: 'initial deposit percentage', name: 'ЖК Алтын Пайыз', id: 812101, offer: 'Первоначальный взнос: 20%.', payment: true },
  { label: 'priced booking in tenge', name: 'ЖК Самал Бронь', id: 812102, offer: 'Бронь квартиры — 100 000 тенге.', payment: true },
  { label: 'nonzero installment instruction', name: 'ЖК Арман Рассрочка', id: 812103, offer: 'Рассрочка: внесите 120 000 тенге в качестве первого платежа.', payment: true },
  { label: 'current quoted offer', name: 'ЖК Арай Цитата', id: 812104, offer: 'Действующее предложение: «Внесите 100 000 тенге за бронь».', payment: true },
  { label: 'current offer after explicitly archived one', name: 'ЖК Болашак Сейчас', id: 812105, offer: 'Архивное предложение 2024 года: «Внесите 100 000 тенге за бронь». Сейчас внесите первоначальный взнос 15%.', payment: true },
  { label: 'free booking', name: 'ЖК Еркин Бронь', id: 812106, offer: 'Бесплатная бронь квартиры.', payment: false },
  { label: 'zero deposit next to nonzero apartment price', name: 'ЖК Ноль Депозит', id: 812107, offer: 'Внесите депозит 0,00 тенге, цена квартиры 30 000 000 тенге.', payment: false },
  { label: 'zero priced booking despite paid wording', name: 'ЖК Ноль Бронь', id: 812108, offer: 'Платная бронь квартиры — 0 ₸.', payment: false },
  { label: 'apartment price is not a paid booking', name: 'ЖК Цена Квартиры', id: 812109, offer: 'Забронируйте квартиру, цена 30 000 000 тенге.', payment: false },
  { label: 'explicitly archived dated offer', name: 'ЖК Прошлое Предложение', id: 812110, offer: 'Архивное предложение 2024 года: «Внесите 100 000 тенге за бронь».', payment: false },
  { label: 'past customer payment is not an invitation', name: 'ЖК История Покупателя', id: 812111, offer: 'Покупатель внес первоначальный взнос 20% в 2024 году.', payment: false },
  { label: 'different project candidate', name: 'ЖК Собственный Объект', id: 812112, offer: 'Внесите 100 000 тенге за бронь.', payment: false, identity: 'other_project' },
  { label: 'same project name in a different city', name: 'ЖК Одноименный Объект', id: 812113, offer: 'Внесите первоначальный взнос 20%.', payment: false, identity: 'other_city' },
  { label: 'same-named advertiser is not the residential project', name: 'ЖК Техника Сосед', id: 812114, offer: 'Внесите 100 000 тенге за оборудование.', payment: false, identity: 'advertiser_only' },
  { label: 'zero percentage deposit', name: 'ЖК Ноль Процентов', id: 812115, offer: 'Первоначальный взнос: 0%.', payment: false },
  { label: 'current offer merely mentions an old project date', name: 'ЖК История И Продажи', id: 812116, offer: 'Проект основан в 2024 году, внесите первоначальный взнос 20%.', payment: true },
  { label: 'current offer after punctuation inside the archived quote', name: 'ЖК Цитата И Продажи', id: 812117, offer: 'Архивное предложение 2024 года: «Внесите 100 000 тенге за бронь.» Сейчас внесите первоначальный взнос 15%.', payment: true },
  { label: 'multi-sentence archived quoted offer remains inactive', name: 'ЖК Архив Несколько Фраз', id: 812118, offer: 'Архивное предложение 2024 года: «Выберите квартиру. Внесите 100 000 тенге за бронь».', payment: false },
  { label: 'current offer after a closed multi-sentence archived quote', name: 'ЖК Архив И Новый Взнос', id: 812119, offer: 'Архивное предложение 2024 года: «Выберите квартиру. Внесите 100 000 тенге за бронь». Сейчас внесите первоначальный взнос 15%.', payment: true },
  { label: 'zero scaled booking next to a nonzero apartment price', name: 'ЖК Нулевой Масштаб Брони', id: 812120, offer: 'Платная бронь — 0млн тенге, цена квартиры 25 млн тенге.', payment: false },
  { label: 'positive scaled booking', name: 'ЖК Положительный Масштаб Брони', id: 812121, offer: 'Платная бронь — 0,1млн тенге.', payment: true },
];

async function discoverProject(f: RiskE2eFixture, entry: PaymentCase): Promise<string> {
  const request = await f.createResearchRequest({ id: 'payment-e2e', role: 'admin' }, { name: entry.name, cityId: 'oskemen' });
  await f.runCollectionJob(request.id);
  const planned = await f.research.loadResearchSnapshot(request.id);
  const native = planned?.jobs.find(job => job.sourceId === 'krisha-projects' && job.payload.operation === 'research-source');
  assert.ok(native, 'The real coordinator must schedule native discovery from name and city');
  await f.runCollectionJob(native.id);
  const researched = await f.readResearchRequest(request.id);
  assert.ok(researched?.projectId);
  const project = await f.getProject(researched.projectId);
  assert.ok(project);
  assert.equal(project.identityStatus, 'confirmed');
  assert.equal(project.stage, 'unknown', 'A neutral native card must not inject a construction stage');
  assert.equal(project.name, entry.name);
  return project.id;
}

async function assertCitationLineage(f: RiskE2eFixture, publication: RiskE2ePublication, citation: EvidenceCitation): Promise<void> {
  const context = publication.prepared.context;
  const fragment = context.evidence.find(fragment => fragment.id === citation.evidenceId);
  assert.ok(fragment);
  assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
  assert.equal(fragment.sourceVersionId, citation.sourceVersionId);
  assert.ok(publication.body.source_versions.includes(citation.sourceVersionId));
  const state = await f.readState({ materialIds: [fragment.materialId] });
  const material = state.materials.find(material => material.id === fragment.materialId)!;
  const version = material.versions.find(version => version.sourceVersionId === citation.sourceVersionId && version.extractionVersion === fragment.extractionVersion)!;
  assert.ok(version.fragments.some(original => original.public && original.id === fragment.id && original.text === fragment.text));
  const source = (await f.getPool().query<{ payload: SourceVersion }>('SELECT payload FROM source_versions WHERE id=$1', [citation.sourceVersionId])).rows[0]!.payload;
  assert.ok(source.storageKey);
  assert.ok(source.storageKey?.startsWith('private/'));
  assert.equal(source.rawHash, version.rawHash);
  const original = await f.storage.get(source.storageKey);
  assert.equal(createHash('sha256').update(original).digest('hex'), source.rawHash);
  assert.match(Buffer.from(original).toString(), /ID Библиотеки/);
  assert.ok(version.publicStorageKey);
  assert.ok(version.publicStorageKey?.startsWith('public/'));
  assert.equal(Buffer.from(await f.storage.get(version.publicStorageKey)).toString(), version.text);
  const publicMaterial = await f.getMaterial(material.id);
  assert.ok(publicMaterial);
  assert.equal(publicMaterial.versions.find(current => current.id === version.id)?.storageKey, null, 'Public service does not expose copyrighted original HTML');
  assert.ok((await f.getMaterialsForReport(publication.report.id)).some(material => material.id === fragment.materialId));
}

test('R2: name/city advertising discovery, literal nonzero payments and rejected lookalikes', {
  skip: process.env.SAQ_PAYMENT_E2E_INTEGRATION !== '1', timeout: 240_000,
}, async t => {
  const { agent, lookups } = mockPublicHttp(t);
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { modelCalls++; throw new Error('Unexpected external/model fetch in deterministic payment discovery'); });
  const nativeRequests: string[] = [];
  const advertisingQueries: string[] = [];
  const native = agent.get('https://krisha.kz');
  native.intercept({ path: /^\/region\/ajaxAutocomplete\?/ }).reply(200, options => {
    nativeRequests.push(String(options.path));
    return JSON.stringify([{ id: 75, alias: 'almaty', name: 'Алматы', type: 'city', hasComplexes: true },
      { id: 224, alias: 'ust-kamenogorsk', name: 'Усть-Каменогорск', type: 'city', hasComplexes: true }]);
  }, { headers: { 'content-type': 'application/json' } }).persist();
  native.intercept({ path: /^\/complex\/ajaxGetComplexesList\?/ }).reply(200, options => {
    nativeRequests.push(String(options.path));
    return JSON.stringify([{ key: 999999, id: 999998, value: 'ЖК Чужой Каталог' },
      ...[...cases].reverse().map(entry => ({ key: entry.id + 50_000, id: entry.id, value: entry.name }))]);
  }, { headers: { 'content-type': 'application/json' } }).persist();
  native.intercept({ path: /^\/complex\/search\?/ }).reply(200, options => {
    const url = new URL(String(options.path), 'https://krisha.kz');
    const entry = cases.find(entry => String(entry.id + 50_000) === url.searchParams.get('mapComplexId'));
    assert.ok(entry);
    nativeRequests.push(String(options.path));
    return `<!doctype html><body><script>window.data=${JSON.stringify({ search: { ids: [999999, entry.id] } })}</script><div class="complex-cards--search">
      <div class="complex-card" data-complex-id="999999" data-name="ЖК Чужой Каталог" data-complex-region="Алматы"><a class="complex-card__main-block" data-complex-id="999999" href="https://krisha.kz/complex/show/almaty/decoy/">Чужой</a></div>
      <div class="complex-card" data-complex-id="${entry.id}" data-name="${entry.name}" data-complex-region="Усть-Каменогорск"><a class="complex-card__main-block" data-complex-id="${entry.id}" href="https://krisha.kz/complex/show/ust-kamenogorsk/payment-${entry.id}/">${entry.name}</a></div></div></body>`;
  }, { headers: { 'content-type': 'text/html' } }).persist();
  for (const entry of cases) {
    const path = `/complex/show/ust-kamenogorsk/payment-${entry.id}/`;
    native.intercept({ path }).reply(200, `<!doctype html><html><head><link rel="canonical" href="https://krisha.kz${path}"></head><body><h1>${entry.name}</h1><script>window.data=${JSON.stringify({ complex: {
      id: entry.id, name: entry.name, region: 'Усть-Каменогорск', address: `Оскемен, улица Тестовая, ${entry.id % 100}`,
      stateText: 'Статус не указан', photos: [], layouts: [],
    } })}</script></body></html>`, { headers: { 'content-type': 'text/html' } }).persist();
  }
  agent.get('https://www.facebook.com').intercept({ path: /^\/ads\/library\/\?/ }).reply(200, options => {
    const query = new URL(String(options.path), 'https://www.facebook.com').searchParams.get('q');
    advertisingQueries.push(query ?? '');
    const entry = cases.find(entry => entry.name.replace(/^ЖК\s+/u, '') === query);
    assert.ok(entry, `The advertising adapter must search the stored project name, got ${query}`);
    const project = entry.identity === 'other_project' ? 'ЖК Совсем Другой' : entry.name;
    const city = entry.identity === 'other_city' ? 'Алматы' : 'Оскемене';
    const advertiser = entry.identity === 'advertiser_only' ? `ТОО «${entry.name.replace(/^ЖК\s+/u, '')}»` : 'ТОО «Каталог Жилья»';
    const creative = entry.identity === 'advertiser_only' ? `Магазин бытовой техники в Оскемене. ${entry.offer}` : `${project} в ${city}. ${entry.offer}`;
    const selected = `<article><div>ID Библиотеки: <span>${entry.id + 1_000_000}</span></div><p>Показ начат 16 сен 2026 г.</p><a href="/119900">${advertiser}</a><p>Sponsored</p><p>${creative}</p></article>`;
    const decoy = `<article><div>ID Библиотеки: <span>${entry.id + 2_000_000}</span></div><p>Показ начат 16 сен 2026 г.</p><a href="/119901">ТОО «Чужой Рекламодатель»</a><p>Sponsored</p><p>ЖК Дальний Берег в Алматы. Внесите 500 000 тенге за бронь.</p></article>`;
    return `<!doctype html><html><body><button>Kazakhstan</button>${entry.id % 2 ? decoy + selected : selected + decoy}</body></html>`;
  }, { headers: { 'content-type': 'text/html; charset=utf-8' } }).persist();

  await withRiskE2e('payment', ['krisha-projects', 'meta-ads'], async f => {
    await f.mutateState(state => {
      const meta = state.sources.find(source => source.id === 'meta-ads')!;
      meta.config.browser = { ocr: false, ...(process.env.CONNECTOR_BROWSER_EXECUTABLE ? { executablePath: process.env.CONNECTOR_BROWSER_EXECUTABLE } : {}) };
    }, { scope: { sourceIds: ['meta-ads'] } });
    for (const entry of cases) await t.test(entry.label, async () => {
      const projectId = await discoverProject(f, entry);
      const collected = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 4, immediateAnalysis: true });
      assert.equal(collected.access.status, 'available');
      assert.equal(collected.discovered, 2, 'Real advertising extraction sees both the candidate and the differently ordered decoy');
      const state = await f.readState({ projectIds: [projectId] });
      const ads = state.materials.filter(material => material.sourceId === 'meta-ads' && material.links.some(link => link.confirmed && link.subject.id === projectId));
      assert.equal(ads.length, entry.identity ? 0 : 1, 'Unrelated project/city/advertiser candidates cannot acquire a confirmed project link');
      assert.equal(collected.materials.length, entry.identity ? 0 : 1);
      const publication = await f.publishProject(projectId, runner);
      const assessment = publication.report.body.riskAssessment!;
      assert.equal(assessment.score, entry.payment ? 25 : 0, entry.label);
      assert.equal(assessment.factors.find(factor => factor.code === 'R2')!.state, entry.payment ? 'confirmed' : 'unknown');
      assert.equal(assessment.factors.find(factor => factor.code === 'R3')!.state, 'unknown', 'Payment is not evidence of construction-stage advertising');
      assert.equal((await f.getProject(projectId))!.score, assessment.score);
      const payment = publication.prepared.context.riskFacts.find(fact => fact.factor === 'R2');
      if (entry.payment) {
        assert.ok(payment);
        assert.equal(assessment.factors.find(factor => factor.code === 'R2')!.weight, 25);
        assert.equal(payment.details?.verificationMethod, 'literal_first_party_payment_offer_v1');
        const version = ads[0]!.versions.find(version => version.id === ads[0]!.currentVersionId)!;
        const offer = JSON.parse(version.text).paymentOffer.quote as string;
        assert.ok(entry.offer.includes(offer), 'The real advertising normalizer extracts its own literal payment clause');
        if (entry.label.startsWith('current offer after')) assert.equal(offer, 'Сейчас внесите первоначальный взнос 15%.');
        assert.ok(payment.evidence.some(citation => citation.quote.includes(offer)));
        for (const citation of payment.evidence) await assertCitationLineage(f, publication, citation);
        const original = Buffer.from(await f.storage.get(version.storageKey!)).toString();
        assert.ok(original.includes(entry.offer), 'Raw source capture, not a fixture-injected paymentOffer, contains the payment');
      } else {
        assert.equal(payment, undefined);
        for (const ad of ads) assert.equal(JSON.parse(ad.versions.find(version => version.id === ad.currentVersionId)!.text).paymentOffer, undefined);
      }
      assert.equal(publication.prepared.context.materialReports.length, publication.prepared.context.materials.length, 'The real material prerequisites were published before the project report');
      assert.equal(modelCalls, 0, 'Exact native/publication identities must not require paid model discovery');
    });
    assert.equal(advertisingQueries.length, cases.length);
    assert.ok(nativeRequests.some(path => path.startsWith('/complex/ajaxGetComplexesList?')));
    assert.ok(nativeRequests.some(path => path.startsWith('/complex/search?')));
    assert.ok(lookups.includes('krisha.kz'));
    assert.ok(lookups.includes('www.facebook.com'));
  });
});
