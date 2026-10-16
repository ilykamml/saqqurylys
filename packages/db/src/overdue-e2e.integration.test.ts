import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { MockAgent } from 'undici';
import type { DurableJob, Material, MaterialVersion, Project, SourceVersion } from '../../domain/src/index.js';
import type { AnalysisRunner, EvidenceCitation, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import { overdueDeadlineEnd } from '../../analysis-contracts/src/overdue-factors.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import { recordedResult } from './test-support/recovery-fixture.js';
import { withRiskE2e } from './test-support/risk-e2e-fixture.js';
import type { RiskE2eFixture } from './test-support/risk-e2e-fixture.js';

const API = 'https://api.homeportal.kz';
const CITY = 'oskemen';
const CITY_ID = 73;
const ADMIN = { id: 'overdue-e2e-admin', role: 'admin' as const };
const runner: AnalysisRunner = {
  id: 'recorded-overdue-transport', version: '1',
  async run(_request, prepared) { return recordedResult(prepared, 'overdue-neutral-narrative'); },
};

interface NativeCard {
  id: number;
  name: string;
  address: string;
  planned: string;
  actual?: string | null;
  city?: { id: number; name: string };
  apartments?: Record<string, unknown>[];
}


/** These IDs and URLs exist only inside external responses, never in the research/collection input. */
function nativeResponses(agent: MockAgent, name: string, cards: NativeCard[], reversed = false, initiallyFirstOnly = false) {
  const pool = agent.get(API);
  const bodies = new Map<number, string>();
  const listings: string[] = [];
  const rows = [
    { id: cards[0]!.id + 90_000, name: 'Совершенно другой комплекс', address: 'Алматы, ул. Чужая, 90' },
    ...(initiallyFirstOnly ? cards.slice(0, 1) : cards).map(card => ({ id: card.id, name: card.name, address: card.address })),
  ];
  if (reversed) rows.reverse();
  pool.intercept({ method: 'POST', path: '/api/v1/getobjects?page=1', body: body => {
    const input = JSON.parse(String(body)) as Record<string, unknown>;
    if (input.search !== name) return false;
    assert.equal(input.city_id, CITY_ID);
    assert.equal(input.is_paginate, 1);
    assert.deepEqual(Object.keys(input).sort(), ['city_id', 'is_paginate', 'search']);
    listings.push(String(body));
    return true;
  } }).reply(200, () => JSON.stringify({ success: true, data: { objects: { data: rows, current_page: 1, last_page: 1 } } }), { headers: { 'content-type': 'application/json' } }).persist();
  for (const card of cards) {
    const body = JSON.stringify({ success: true, data: { basicData: {
      name: card.name, address: card.address, city: card.city ?? { id: CITY_ID, name: 'Оскемен' },
      commissioning_date: card.planned, ...(Object.hasOwn(card, 'actual') ? { act_date: card.actual } : {}),
    }, apartmentData: card.apartments ?? [{ spot_number: 'Дом А' }], companyData: {} } });
    bodies.set(card.id, body);
    pool.intercept({ method: 'GET', path: `/api/v1/objects-detail/${card.id}` })
      .reply(200, body, { headers: { 'content-type': 'application/json' } }).persist();
    pool.intercept({ method: 'GET', path: `/api/v1/public/objects/${card.id}/reports/files` })
      .reply(200, { data: [] }, { headers: { 'content-type': 'application/json' } }).persist();
  }
  return { bodies, listings, rows };
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function assertCitation(citation: EvidenceCitation, version: MaterialVersion): void {
  const fragment = version.fragments.find(fragment => fragment.id === citation.evidenceId);
  assert.ok(fragment, 'A risk citation must resolve to the exact saved extraction fragment');
  assert.equal(fragment.sourceVersionId, version.sourceVersionId);
  assert.equal(fragment.extractionVersion, version.extractionVersion);
  assert.equal(fragment.public, true);
  assert.equal(citation.sourceVersionId, version.sourceVersionId);
  assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
  assert.ok(citation.quote.length > 0, 'An explicitly blank source field is provenance, never a fabricated empty quotation');
}

interface DiscoveredProject {
  project: Project;
  material: Material;
  version: MaterialVersion;
  capture: SourceVersion;
}

/** The entire user input is name+city. Native IDs, address, dates and part names must be discovered. */
async function discoverProject(f: RiskE2eFixture, name: string): Promise<DiscoveredProject> {
  const accepted = await f.createResearchRequest(ADMIN, { name, cityId: CITY });
  const pending = await f.readResearchRequest(accepted.id);
  assert.ok(pending?.projectId);
  const initial = await f.readState({ subjects: [{ type: 'project', id: pending.projectId }], expandSubjects: true });
  const blank = initial.projects.find(project => project.id === pending.projectId);
  assert.ok(blank);
  assert.equal(blank.identityStatus, 'needs_review');
  assert.equal(blank.stage, 'unknown');
  assert.equal(blank.address, '');
  assert.deepEqual(blank.sourceUrls, []);
  assert.deepEqual(blank.deadlines, []);
  assert.deepEqual(blank.parts, []);
  assert.deepEqual(initial.riskFacts, []);
  await f.runCollectionJob(accepted.id);
  const jobs = await f.getPool().query<{ payload: DurableJob }>(
    "SELECT payload FROM jobs WHERE dataset='production' AND source_id='homeportal-search' AND payload->'payload'->>'operation'='research-source' AND payload->'payload'->>'researchRequestId'=$1",
    [accepted.id],
  );
  assert.equal(jobs.rows.length, 1);
  await f.runCollectionJob(jobs.rows[0]!.payload.id);
  const state = await f.readState({ subjects: [{ type: 'project', id: pending.projectId }], expandSubjects: true });
  const project = state.projects.find(project => project.id === pending.projectId);
  assert.ok(project);
  assert.equal(project.identityStatus, 'confirmed', 'Only the actual native name+city identity bridge may confirm the research project');
  const bound = state.materials.filter(material => material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
  assert.equal(bound.length, 1);
  const material = bound[0]!;
  assert.equal(material.sourceId, 'homeportal-search');
  assert.equal(material.rights, 'public');
  assert.deepEqual(project.sourceUrls, [material.url]);
  const version = material.versions.find(version => version.id === material.currentVersionId);
  assert.ok(version);
  const capture = state.sourceVersions.find(capture => capture.id === version.sourceVersionId);
  assert.ok(capture?.storageKey);
  assert.equal(capture.sourceId, 'homeportal-search');
  assert.equal(capture.rawHash, version.rawHash);
  assert.equal(version.extractionStatus, 'ready');
  assert.equal(version.fragments.length, 1);
  assert.ok(version.fragments.every(fragment => fragment.public && fragment.sourceVersionId === capture.id && fragment.extractionVersion === version.extractionVersion));
  return { project, material, version, capture };
}

async function assertPublished(f: RiskE2eFixture, projectId: string, expectedScore: number) {
  const published = await f.publishProject(projectId, runner);
  const project = await f.getProject(projectId);
  assert.ok(project?.risk);
  assert.equal(project.risk.score, expectedScore);
  assert.equal(project.score, expectedScore);
  const factors = project.risk.factors.filter(factor => factor.code === 'R6' && factor.state === 'confirmed');
  assert.equal(factors.length, expectedScore === 5 ? 1 : 0);
  if (expectedScore === 5) assert.equal(factors[0]!.weight, 5);
  const report = await f.getReport(published.report.id);
  assert.ok(report?.body.riskAssessment);
  assert.equal(report.body.riskAssessment.score, expectedScore);
  assert.equal(report.body.riskAssessment.factors.filter(factor => factor.code === 'R6' && factor.state === 'confirmed').length, factors.length);
  assert.equal(project.report.report?.id, report.id);
  assert.deepEqual(report.body.sourceFacts, published.body.source_facts);
  assert.ok(published.prepared.context.riskFacts.every(fact => fact.factor !== 'R6' || fact.verifiedBy === 'deterministic'));
  assert.ok(!published.body.findings.some(finding => /R6|просроч|останов/u.test(`${finding.title} ${finding.explanation}`)),
    'The recorded model narrative never supplies or echoes the expected calendar risk');
  return { ...published, project };
}

async function assertCalendarLineage(f: RiskE2eFixture, discovered: DiscoveredProject, card: NativeCard, original: string, expected: { planned: string; deadline: string; asOf?: string; days?: number }): Promise<VerifiedRiskFact> {
  const state = await f.readState({ subjects: [{ type: 'project', id: discovered.project.id }], expandSubjects: true });
  const rows = state.riskFacts.filter(row => row.subject.type === 'project' && row.subject.id === discovered.project.id && row.fact.factor === 'R6');
  assert.equal(rows.length, 1, 'One automatically verified calendar factor per exact scope, not per capture');
  const fact = rows[0]!.fact;
  assert.equal(fact.verifiedBy, 'deterministic');
  assert.deepEqual(fact.scope, { projectId: discovered.project.id, partIds: [], companyBins: [] });
  assert.deepEqual(rows[0]!.sourceVersionIds, [discovered.capture.id]);
  const details = fact.details!;
  assert.equal(details.verificationMethod, 'verified_calendar_overdue_v1');
  assert.equal(details.plannedCompletion, expected.planned);
  assert.equal(details.deadlineEnd, expected.deadline);
  assert.equal(details.actualCommissioningDate, null);
  assert.equal(details.deadlineDisagreement, false);
  assert.match(String(details.asOf), /^\d{4}-\d{2}-\d{2}$/);
  if (expected.asOf) assert.equal(details.asOf, expected.asOf);
  const days = (Date.parse(`${details.asOf}T00:00:00Z`) - Date.parse(`${expected.deadline}T00:00:00Z`)) / 86_400_000;
  assert.equal(details.delayDays, days);
  if (expected.days !== undefined) assert.equal(details.delayDays, expected.days);
  assert.ok(days >= 1);
  assert.match(fact.explanation, /отсутств|не указан/u);
  assert.equal(fact.evidence.length, 1);
  assert.ok(fact.evidence[0]!.quote.includes(card.planned));
  assertCitation(fact.evidence[0]!, discovered.version);
  const dependencies = details.sourceDependencies as {
    materialId: string; materialVersionId: string; sourceVersionId: string; extractionVersion: string; rawHash: string; significantHash: string;
    planned: { value: string; raw: string; provenance: unknown };
    actual: { state: string; value: null; raw: string | null; provenance: unknown };
    plannedEvidence: EvidenceCitation[]; actualEvidence: EvidenceCitation[];
  }[];
  assert.equal(dependencies.length, 1);
  const dependency = dependencies[0]!;
  assert.deepEqual({
    materialId: dependency.materialId, materialVersionId: dependency.materialVersionId, sourceVersionId: dependency.sourceVersionId,
    extractionVersion: dependency.extractionVersion, rawHash: dependency.rawHash, significantHash: dependency.significantHash,
  }, {
    materialId: discovered.material.id, materialVersionId: discovered.version.id, sourceVersionId: discovered.capture.id,
    extractionVersion: discovered.version.extractionVersion, rawHash: sha256(original), significantHash: discovered.capture.significantHash,
  });
  const sourceUrl = `${API}/api/v1/objects-detail/${card.id}`;
  assert.deepEqual(dependency.planned, { value: expected.planned, raw: card.planned,
    provenance: { sourceUrl, locator: 'json:$.data.basicData.commissioning_date', quote: card.planned } });
  assert.deepEqual(dependency.actual, { state: 'absent', value: null, raw: card.actual ?? null,
    provenance: { sourceUrl, locator: 'json:$.data.basicData.act_date', quote: card.actual === null ? 'null' : card.actual } });
  assert.deepEqual(dependency.plannedEvidence, fact.evidence);
  assert.deepEqual(dependency.actualEvidence, []);
  const bytes = await f.storage.get(discovered.capture.storageKey!);
  assert.equal(Buffer.from(bytes).toString(), original);
  assert.equal(sha256(bytes), discovered.capture.rawHash);
  assert.equal(sha256(original), discovered.version.rawHash);
  assert.equal(discovered.capture.url, `https://homeportal.kz/ru/projects/${card.id}`);
  return fact;
}

async function assertNoCalendarRisk(f: RiskE2eFixture, projectId: string): Promise<void> {
  await f.requestRefresh(ADMIN, { subject: { type: 'project', id: projectId }, reason: 'Повторная автоматическая оценка обнаруженных исходных сведений' });
  const state = await f.readState({ subjects: [{ type: 'project', id: projectId }], expandSubjects: true });
  assert.deepEqual(state.riskFacts.filter(row => row.subject.type === 'project' && row.subject.id === projectId && row.fact.factor === 'R6'), []);
  await assertPublished(f, projectId, 0);
}

test('R6 name+city research discovers native calendar evidence and persists the real scored report', {
  skip: process.env.SAQ_OVERDUE_E2E_INTEGRATION !== '1',
}, async t => {
  await withRiskE2e('overdue', ['homeportal-search'], async f => {
    const { agent, lookups } = mockPublicHttp(t);
    // This module imports DB/storage state: load it only after the helper has installed the
    // disposable DATABASE_URL and STORAGE_DIR, not while importing the test file.
    const { calendarAssessmentDay, refreshDueOverdueProjects, refreshProjectOverdueFacts } = await import('./overdue-facts.js');
    const year = Number(calendarAssessmentDay().slice(0, 4));
    const elapsedYear = year - 2;
    const futureYear = year + 2;

    await t.test('positive: discovered DD.MM.YYYY plus explicitly blank act_date gives exactly R6 +5 with immutable original/version/fragment lineage', async () => {
      const name = 'Календарный Берег';
      const card: NativeCard = { id: 761101, name, address: 'г. Оскемен, ул. Источниковая, 28', planned: `31.12.${elapsedYear}`, actual: '' };
      const otherCity: NativeCard = { id: 761102, name: `${name} Запад`, address: 'г. Алматы, ул. Другая, 29',
        city: { id: 2, name: 'Алматы' }, planned: `31.12.${elapsedYear}`, actual: `15.01.${elapsedYear + 1}` };
      const external = nativeResponses(agent, name, [card, otherCity]);
      const discovered = await discoverProject(f, name);
      assert.equal(discovered.project.stage, 'unknown', 'An elapsed plan does not invent an official construction stage');
      assert.ok(external.listings.length > 0, 'The native listing must actually be searched from the project name');
      assert.ok(lookups.includes('api.homeportal.kz'), 'Mocking the transport must not bypass real SafeHttp DNS validation');
      assert.equal(discovered.capture.externalId, String(card.id));
      const decoyRows = await f.getPool().query<{ payload: Material }>(
        "SELECT payload FROM materials WHERE dataset='production' AND payload->>'url'=$1", [`https://homeportal.kz/ru/projects/${otherCity.id}`],
      );
      assert.equal(decoyRows.rows.length, 1, 'The near-name other-city candidate was fetched, not removed by the transport fixture');
      assert.ok(!decoyRows.rows[0]!.payload.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === discovered.project.id));
      // Ingest runs before research's first identity confirmation. The ordinary user refresh is
      // the existing automatic bridge; no VerifiedRiskFact or source/date is supplied to it.
      await f.requestRefresh(ADMIN, { subject: { type: 'project', id: discovered.project.id }, reason: 'Оценить автоматически найденные сведения' });
      const fact = await assertCalendarLineage(f, discovered, card, external.bodies.get(card.id)!, {
        planned: `${elapsedYear}-12-31`, deadline: `${elapsedYear}-12-31`,
      });
      const published = await assertPublished(f, discovered.project.id, 5);
      assert.deepEqual(published.prepared.context.riskFacts.filter(item => item.factor === 'R6'), [fact]);
      assert.deepEqual(published.report.body.riskAssessment!.factors.find(factor => factor.code === 'R6')!.evidenceIds, fact.evidence.map(citation => citation.evidenceId));
      const planned = published.report.body.sourceFacts!.find(sourceFact => sourceFact.key === 'planned_completion');
      assert.ok(planned);
      assert.equal(planned.value, card.planned);
      assert.equal(planned.materialId, discovered.material.id);
      assert.equal(planned.materialVersionId, discovered.version.id);
      assert.equal(planned.sourceVersionId, discovered.capture.id);
      assert.equal(planned.extractionVersion, discovered.version.extractionVersion);
      planned.evidence.forEach(citation => assertCitation(citation, discovered.version));
      assert.equal(published.report.body.riskAssessment!.factors.find(factor => factor.code === 'R6')!.explanation, fact.explanation);
      const before = await f.getPool().query<{ payload: SourceVersion }>(
        "SELECT payload FROM source_versions WHERE id=$1", [discovered.capture.id],
      );
      const repeat = await f.collectOnce({ sourceId: 'homeportal-search', projectId: discovered.project.id });
      assert.equal(repeat.access.status, 'available');
      assert.equal(repeat.discovered, 2);
      assert.equal(repeat.changed, 0, 'A repeated byte-identical discovery cannot manufacture a new current capture');
      const repeatedState = await f.readState({ subjects: [{ type: 'project', id: discovered.project.id }], expandSubjects: true });
      assert.deepEqual(repeatedState.materials.find(material => material.id === discovered.material.id)!.versions, discovered.material.versions);
      assert.deepEqual(repeatedState.riskFacts.filter(row => row.fact.factor === 'R6').map(row => row.fact), [fact]);
      const after = await f.getPool().query<{ payload: SourceVersion }>(
        "SELECT payload FROM source_versions WHERE id=$1", [discovered.capture.id],
      );
      assert.deepEqual(after.rows, before.rows, 'Analysis and repeated collection never rewrite the saved original capture');
      await assertPublished(f, discovered.project.id, 5);
    });

    await t.test('positive: independently discovered native quarter and explicit null become one-day R6 only after valid quarter-end midnight in Almaty', async () => {
      const name = 'Квартальный Сад';
      const quarterYear = year - 1;
      const card: NativeCard = { id: 761201, name, address: 'г. Оскемен, ул. Квартальная, 14', planned: `II квартал ${quarterYear}`, actual: null };
      const external = nativeResponses(agent, name, [card], true);
      const discovered = await discoverProject(f, name);
      const lastQuarterMoment = new Date(`${quarterYear}-06-30T18:59:59.999Z`);
      const firstOverdueMoment = new Date(`${quarterYear}-06-30T19:00:00.000Z`);
      assert.equal(calendarAssessmentDay(lastQuarterMoment), `${quarterYear}-06-30`);
      assert.equal(calendarAssessmentDay(firstOverdueMoment), `${quarterYear}-07-01`);
      assert.deepEqual([1, 2, 3, 4].map(quarter => overdueDeadlineEnd(`${quarterYear}-Q${quarter}`)), [
        `${quarterYear}-03-31`, `${quarterYear}-06-30`, `${quarterYear}-09-30`, `${quarterYear}-12-31`,
      ], 'Quarter precision must use real month ends, never invalid June/September day 31');
      await refreshProjectOverdueFacts(discovered.project.id, lastQuarterMoment);
      await f.worker.scheduleDueJobs(lastQuarterMoment);
      let state = await f.readState({ subjects: [{ type: 'project', id: discovered.project.id }], expandSubjects: true });
      assert.deepEqual(state.riskFacts.filter(row => row.fact.factor === 'R6'), [], 'The final local day of the quarter is not overdue');
      await assertPublished(f, discovered.project.id, 0);
      // Only the production calendar bridge receives a clock argument. Date, PG leases, Redis,
      // capture timestamps and publication clocks remain real and are never globally mocked.
      // Use a completed historical quarter: a future report cutoff would correctly fail the
      // production generated_at >= observation_cutoff_at validator.
      await f.worker.scheduleDueJobs(firstOverdueMoment);
      const fact = await assertCalendarLineage(f, discovered, card, external.bodies.get(card.id)!, {
        planned: `${quarterYear}-Q2`, deadline: `${quarterYear}-06-30`, asOf: `${quarterYear}-07-01`, days: 1,
      });
      const published = await assertPublished(f, discovered.project.id, 5);
      assert.deepEqual(published.prepared.context.riskFacts.filter(item => item.factor === 'R6'), [fact]);
      assert.equal(published.body.observation_cutoff_at, discovered.capture.fetchedAt, 'The report retains the real immutable capture cutoff, not a global fake clock');
      await refreshDueOverdueProjects(new Date(`${quarterYear}-07-03T07:00:00Z`));
      state = await f.readState({ subjects: [{ type: 'project', id: discovered.project.id }], expandSubjects: true });
      assert.deepEqual(state.riskFacts.filter(row => row.fact.factor === 'R6').map(row => row.fact), [fact],
        'An unchanged capture keeps the exact original assessment day and does not accrue repeated points');
      await assertPublished(f, discovered.project.id, 5);
    });

    await t.test('negative: a genuinely future native plan and blank actual date publish no calendar risk', async () => {
      const name = 'Будущий План';
      nativeResponses(agent, name, [{ id: 761301, name, address: 'г. Оскемен, ул. Будущая, 16', planned: `31.12.${futureYear}`, actual: '' }]);
      const discovered = await discoverProject(f, name);
      assert.ok(discovered.project.deadlines.some(deadline => deadline.kind === 'project' && deadline.date.value === `${futureYear}-12-31`));
      await assertNoCalendarRisk(f, discovered.project.id);
    });

    await t.test('negative: an exact published commissioning date defeats an elapsed plan rather than being read as absence', async () => {
      const name = 'Фактически Сданный';
      const card: NativeCard = { id: 761401, name, address: 'г. Оскемен, ул. Фактическая, 18', planned: `31.12.${elapsedYear}`, actual: `15.01.${elapsedYear + 1}` };
      nativeResponses(agent, name, [card], true);
      const discovered = await discoverProject(f, name);
      assert.ok(discovered.project.deadlines.some(deadline => deadline.kind === 'actual' && deadline.date.value === `${elapsedYear + 1}-01-15`));
      await assertNoCalendarRisk(f, discovered.project.id);
      const project = await f.getProject(discovered.project.id);
      assert.ok(project?.report.report?.body.sourceFacts?.some(fact => fact.key === 'commissioning_act_date' && fact.value === card.actual));
    });

    for (const absentState of ['missing', 'unparseable-nonempty'] as const) {
      await t.test(`negative: ${absentState} act_date is unavailable, never explicit absence`, async () => {
        const name = absentState === 'missing' ? 'Дата Не Указана' : 'Дата Не Разобрана';
        const card: NativeCard = { id: absentState === 'missing' ? 761501 : 761502, name, address: 'г. Оскемен, ул. Проверочная, 20',
          planned: `31.12.${elapsedYear}`, ...(absentState === 'missing' ? {} : { actual: 'дата уточняется' }) };
        const external = nativeResponses(agent, name, [card]);
        const discovered = await discoverProject(f, name);
        await assertNoCalendarRisk(f, discovered.project.id);
        assert.equal(Buffer.from(await f.storage.get(discovered.capture.storageKey!)).toString(), external.bodies.get(card.id));
      });
    }

    await t.test('negative: an elapsed apartment/other-part deadline does not replace the future whole-card plan or create another part delay', async () => {
      const name = 'Разные Очереди';
      const card: NativeCard = { id: 761601, name, address: 'г. Оскемен, ул. Поочередная, 22', planned: `31.12.${futureYear}`, actual: '',
        apartments: [{ spot_number: 'Первая очередь', commissioning_date: `31.12.${elapsedYear}` },
          { spot_number: 'Вторая очередь', commissioning_date: `31.12.${futureYear}` }] };
      const external = nativeResponses(agent, name, [card], true);
      const discovered = await discoverProject(f, name);
      assert.deepEqual(new Set(discovered.project.parts.map(part => part.name)), new Set(['Первая очередь', 'Вторая очередь']));
      assert.ok(discovered.project.parts.every(part => part.deadlines.length === 0),
        'Current native apartment labels are descriptive, not a verified material-to-part binding');
      assert.equal(discovered.project.deadlines.length, 1);
      assert.equal(discovered.project.deadlines[0]!.date.value, `${futureYear}-12-31`);
      assert.deepEqual(discovered.project.deadlines[0]!.partIds, []);
      assert.equal(Buffer.from(await f.storage.get(discovered.capture.storageKey!)).toString(), external.bodies.get(card.id));
      await assertNoCalendarRisk(f, discovered.project.id);
    });

    for (const form of ['incomparable-date-list', 'mixed-part-quarter-prose'] as const) {
      await t.test(`negative: native ${form} remains original source text, not one convenient deadline or sequential revisions`, async () => {
        const name = form === 'incomparable-date-list' ? 'Несопоставимые Сроки' : 'Смешанные Кварталы';
        const card: NativeCard = { id: form === 'incomparable-date-list' ? 761701 : 761702, name, address: 'г. Оскемен, ул. Сопоставления, 24', actual: '',
          planned: form === 'incomparable-date-list' ? `31.12.${elapsedYear} / 31.12.${futureYear}` :
            `1 очередь — IV квартал ${elapsedYear}; 2 очередь — IV квартал ${futureYear}` };
        const external = nativeResponses(agent, name, [card]);
        const discovered = await discoverProject(f, name);
        assert.deepEqual(discovered.project.deadlines, [], 'An incomparable current field does not establish a canonical project deadline');
        assert.equal(Buffer.from(await f.storage.get(discovered.capture.storageKey!)).toString(), external.bodies.get(card.id));
        await assertNoCalendarRisk(f, discovered.project.id);
      });
    }

    await t.test('negative: newly discovered conflicting current future date withdraws R6, keeps both independent assertions, never fabricates a revised deadline', async () => {
      const name = 'Текущие Противоречия';
      const cards: NativeCard[] = [
        { id: 761801, name, address: 'г. Оскемен, ул. Сверочная, 26', planned: `31.12.${elapsedYear}`, actual: '' },
        { id: 761802, name, address: 'г. Оскемен, ул. Сверочная, 26', planned: `IV квартал ${futureYear}`, actual: null },
      ];
      const external = nativeResponses(agent, name, cards, false, true);
      const discovered = await discoverProject(f, name);
      await f.requestRefresh(ADMIN, { subject: { type: 'project', id: discovered.project.id }, reason: 'Первичная автоматическая календарная оценка' });
      await assertCalendarLineage(f, discovered, cards[0]!, external.bodies.get(cards[0]!.id)!, {
        planned: `${elapsedYear}-12-31`, deadline: `${elapsedYear}-12-31`,
      });
      await assertPublished(f, discovered.project.id, 5);
      external.rows.unshift({ id: cards[1]!.id, name, address: cards[1]!.address });
      const collected = await f.collectOnce({ sourceId: 'homeportal-search', projectId: discovered.project.id });
      assert.equal(collected.access.status, 'available');
      assert.equal(collected.discovered, 2);
      assert.equal(collected.materials.length, 2);
      assert.ok(external.listings.length >= 2, 'The later contradictory card must be found through a fresh native search, never a seeded object ID');
      const state = await f.readState({ subjects: [{ type: 'project', id: discovered.project.id }], expandSubjects: true });
      const project = state.projects.find(project => project.id === discovered.project.id)!;
      assert.equal(project.deadlines.length, 2);
      assert.deepEqual(project.deadlines.map(deadline => deadline.date.value).sort(), [`${elapsedYear}-12-31`, `${futureYear}-Q4`]);
      assert.ok(project.deadlines.every(deadline => deadline.kind === 'project' && deadline.supersedesId === null && deadline.partIds.length === 0));
      assert.deepEqual(state.riskFacts.filter(row => row.fact.factor === 'R6'), [], 'Current counterevidence must remove, not merely hide, the old automatic factor');
      const published = await assertPublished(f, discovered.project.id, 0);
      assert.equal(published.report.body.sourceFacts!.filter(fact => fact.key === 'planned_completion').length, 2);
      assert.ok(published.report.body.timeline.every(event => !/перенес|продл[её]н|новый срок/u.test(`${event.title} ${event.description}`)),
        'Independent current source captures do not establish a legally or chronologically ordered revision chain');
    });
    // Scope limitation: R6 currently has a calendar-only automatic bridge. This suite does not
    // claim an official documented standstill verifier, native project stage inference from a
    // missing act, or automatic apartment-label-to-part mapping. Both positive forms enter
    // through actual native name+city discovery, not preverified facts or direct object URLs.
  });
});
