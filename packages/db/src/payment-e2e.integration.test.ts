import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { EvidenceCitation } from '../../analysis-contracts/src/types.js';
import type { SourceVersion } from '../../domain/src/index.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import { recordMetaCollection, withRiskE2e, type RiskE2eFixture, type RiskE2eCheckpoint } from './test-support/risk-e2e-fixture.js';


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

async function assertCitationLineage(f: RiskE2eFixture, publication: RiskE2eCheckpoint, citation: EvidenceCitation): Promise<void> {
  const context = publication.context;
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
  recordMetaCollection(t, request => {
    advertisingQueries.push(request.query);
    const entry = cases.find(entry => entry.name.replace(/^ЖК\s+/u, '') === request.query);
    assert.ok(entry, `The advertising adapter must search the stored project name, got ${request.query}`);
    const project = entry.identity === 'other_project' ? 'ЖК Совсем Другой' : entry.name;
    const city = entry.identity === 'other_city' ? 'Алматы' : 'Оскемене';
    const advertiser = entry.identity === 'advertiser_only' ? `ТОО «${entry.name.replace(/^ЖК\s+/u, '')}»` : 'ТОО «Каталог Жилья»';
    const creative = entry.identity === 'advertiser_only' ? `Магазин бытовой техники в Оскемене. ${entry.offer}` : `${project} в ${city}. ${entry.offer}`;
    const selected = { id: entry.id + 1_000_000, pageId: '119900', pageName: advertiser, text: creative };
    const decoy = { id: entry.id + 2_000_000, pageId: '119901', pageName: 'ТОО «Чужой Рекламодатель»', text: 'ЖК Дальний Берег в Алматы. Внесите 500 000 тенге за бронь.' };
    return { ads: entry.id % 2 ? [decoy, selected] : [selected, decoy] };
  });

  await withRiskE2e('payment', ['krisha-projects', 'meta-ads'], async f => {
    await f.mutateState(state => {
      const meta = state.sources.find(source => source.id === 'meta-ads')!;
      meta.config.browser = { ocr: false, ...(process.env.CONNECTOR_BROWSER_EXECUTABLE ? { executablePath: process.env.CONNECTOR_BROWSER_EXECUTABLE } : {}) };
    }, { scope: { sourceIds: ['meta-ads'] } });
    for (const entry of cases) await t.test(entry.label, async () => {
      const projectId = await discoverProject(f, entry);
      const requestsBefore = advertisingQueries.length;
      const collected = await f.collectOnce({ sourceId: 'meta-ads', projectId, limit: 4, immediateAnalysis: true });
      assert.equal(collected.access.status, 'available');
      assert.equal(advertisingQueries.length, requestsBefore + 1, 'Each selected case executes exactly one bounded native acquisition');
      assert.equal(collected.discovered, 2, 'Real advertising extraction sees both the candidate and the differently ordered decoy');
      const state = await f.readState({ materialIds: collected.materials, projectIds: [projectId] });
      const ads = state.materials.filter(material => material.sourceId === 'meta-ads' && material.links.some(link => link.confirmed && link.subject.id === projectId));
      assert.equal(ads.length, entry.identity ? 0 : 1, 'Unrelated project/city/advertiser candidates cannot acquire a confirmed project link');
      assert.deepEqual(state.materials.filter(material => material.sourceId === 'meta-ads').map(material => new URL(material.url!).searchParams.get('id')).sort(),
        [1_000_000, 2_000_000].map(offset => String(entry.id + offset)).sort(), 'Both native IDs survive acquisition without granting decoys a confirmed binding');
      const publication = await f.publishProject(projectId);
      const assessment = publication.report.body.riskAssessment!;
      assert.equal(assessment.score, entry.payment ? 25 : 0, entry.label);
      assert.equal(assessment.factors.find(factor => factor.code === 'R2')!.state, entry.payment ? 'confirmed' : 'unknown');
      assert.equal(assessment.factors.find(factor => factor.code === 'R3')!.state, 'unknown', 'Payment is not evidence of construction-stage advertising');
      assert.equal((await f.getProject(projectId))!.score, assessment.score);
      const payment = publication.context.riskFacts.find(fact => fact.factor === 'R2');
      if (entry.payment) {
        assert.ok(payment);
        assert.equal(assessment.factors.find(factor => factor.code === 'R2')!.weight, 25);
        assert.equal(payment.details?.verificationMethod, 'literal_first_party_payment_offer_v1');
        const version = ads[0]!.versions.find(version => version.id === ads[0]!.currentVersionId)!;
        const paymentCitation = payment.evidence.find(citation => {
          try { return typeof JSON.parse(`{${citation.quote}}`).quote === 'string'; }
          catch { return entry.offer.includes(citation.quote); }
        });
        assert.ok(paymentCitation, 'The factor must retain captured payment evidence');
        let offer = paymentCitation.quote;
        try { offer = JSON.parse(`{${offer}}`).quote; } catch { /* Plain-text capture. */ }
        assert.ok(entry.offer.includes(offer), 'Decoded structured evidence must be a literal clause from the captured creative');
        if (entry.label.startsWith('current offer after')) assert.equal(offer, 'Сейчас внесите первоначальный взнос 15%.');
        for (const citation of payment.evidence) await assertCitationLineage(f, publication, citation);
        const original = JSON.parse(Buffer.from(await f.storage.get(version.storageKey!)).toString());
        const rows = original.data.ad_library_main.search_results_connection.edges.flatMap((edge: { node: { collated_results: { ad_archive_id: string; snapshot: { body: { text: string } } }[] } }) => edge.node.collated_results);
        assert.ok(rows.some((row: { ad_archive_id: string; snapshot: { body: { text: string } } }) =>
          row.ad_archive_id === String(entry.id + 1_000_000) && row.snapshot.body.text.includes(entry.offer)), 'The exact native ad capture contains the payment, not a fixture-injected paymentOffer');
      } else {
        assert.equal(payment, undefined);
      }
      assert.equal(modelCalls, 0, 'Exact native/publication identities must not require paid model discovery');
    });
    assert.ok(nativeRequests.some(path => path.startsWith('/complex/ajaxGetComplexesList?')));
    assert.ok(nativeRequests.some(path => path.startsWith('/complex/search?')));
    assert.ok(lookups.includes('krisha.kz'));
    assert.ok(lookups.includes('www.facebook.com'));
  });
});
