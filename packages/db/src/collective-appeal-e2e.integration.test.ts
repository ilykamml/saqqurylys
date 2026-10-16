import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { MockAgent } from 'undici';
import { ANALYSIS_VERSION, RULES_VERSION } from '../../analysis-contracts/src/types.js';
import type { AnalysisContext, AnalysisRunner, PreparedAnalysis, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import { mockPublicHttp } from '../../connectors/src/test-support/http.js';
import type { HttpRequestOptions, HttpResult } from '../../connectors/src/types.js';
import type { DurableJob, Material, MaterialVersion, Project, SourceVersion } from '../../domain/src/index.js';
import { recordedResult, recoveryLimits } from './test-support/recovery-fixture.js';
import { withRiskE2e } from './test-support/risk-e2e-fixture.js';
import type { RiskE2eFixture, RiskE2ePublication } from './test-support/risk-e2e-fixture.js';

const capturedAt = '2026-10-16T09:00:00.000Z';
const publisher = 'https://appeal-reporter.example.com';
const author = 'Редакция синтетических источников';
const authority = 'https://www.gov.kz';
const integration = process.env.SAQ_COLLECTIVE_APPEAL_E2E_INTEGRATION === '1';

function escape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function received(url: string, body: string, contentType = 'text/html', status = 200, headers: Record<string, string> = {}): HttpResult {
  return {
    access: { status: 'available', message: 'Synthetic external transport response', checkedAt: capturedAt, httpStatus: status },
    document: { url, requestedUrl: url, body: Buffer.from(body, 'utf8'), contentType, fetchedAt: capturedAt, status, headers },
  };
}

interface RawArticle {
  url: string;
  title: string;
  html: string;
}

/** The identity paragraph is public initially; the late appeal must pass real quotation admission separately. */
function article(name: string, slug: string, passage: string, options: {
  city?: string;
  ownCorrespondent?: boolean;
  author?: boolean;
  comments?: string;
  publishedAt?: string;
} = {}): RawArticle {
  const city = options.city ?? 'Усть-Каменогорск';
  const url = `${publisher}/${slug}`;
  const title = `История покупателей ЖК «${name}»`;
  const paragraphs = [
    `ЖК «${name}» находится в городе ${city}.`,
    options.ownCorrespondent === false
      ? 'Перепечатка сообщения другой редакции без ссылки на оригинал; авторы исходного сообщения не установлены.'
      : 'Об этом сообщает собственный корреспондент appeal-reporter.example.com.',
    ...Array.from({ length: 28 }, (_, index) => `Архивная часть ${index + 1}: редакция восстановила последовательность событий по сохраненным документам. Участники сверяли даты встреч и содержание полученных ответов. Публикация отделяет позиции сторон от собственных выводов журналиста и не считает заявления участников доказательством описанных обвинений.`),
    passage,
    'Редакционная пометка: сохраненный оригинал предназначен для проверки атрибуции, а не для полной публичной перепубликации.',
  ];
  return { url, title, html: `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><link rel="canonical" href="${url}">
    <script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: title, datePublished: options.publishedAt ?? '2022-04-12T10:00:00+05:00',
      ...(options.author === false ? {} : { author: { '@type': 'Organization', name: author } }) })}</script></head><body>
    <article itemprop="articleBody">${paragraphs.map(paragraph => `<p>${escape(paragraph)}</p>`).join('')}</article>
    ${options.comments ? `<section class="comments_box"><p>${escape(options.comments)}</p></section>` : ''}
    <footer>Контакты редакции: private-person@example.com; +7 777 123 45 67; ИИН 990101123456.</footer></body></html>` };
}

/** Listings deliberately lie about identity; the fetched publisher body is authoritative. */
function rss(name: string, pages: RawArticle[]): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Google News synthetic listing</title><language>ru</language>
    <copyright>Index grant is separate from publisher quotation rights</copyright>${pages.map(page => `<item>
    <title>${escape(`ЖК ${name} в Усть-Каменогорске — коллективное обращение`)}</title><link>${escape(page.url)}</link>
    <guid>${escape(page.url)}</guid><pubDate>Tue, 12 Apr 2022 05:00:00 GMT</pubDate>
    <description>${escape(`Индекс утверждает: покупатели ЖК ${name} направили коллективное обращение о возврате денег. Это не доказательство.`)}</description>
    <source url="${publisher}">Синтетическая редакция</source></item>`).join('')}</channel></rss>`;
}

function newsTransport(name: string, selected: RawArticle, selectedIndex = 1) {
  const wrongCity = article(name, `${new URL(selected.url).pathname.slice(1)}-other-city`,
    `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`, { city: 'Алматы' });
  const wrongName = article('Другой Двор', `${new URL(selected.url).pathname.slice(1)}-other-project`,
    'Дольщики ЖК «Другой Двор» направили коллективное обращение о возврате денежных средств покупателей за квартиры.');
  const pages = [wrongCity, wrongName];
  pages.splice(selectedIndex, 0, selected);
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  return {
    requests, decoys: [wrongCity, wrongName],
    async request(url: string, options?: HttpRequestOptions): Promise<HttpResult> {
      requests.push({ url, options });
      if (new URL(url).hostname === 'news.google.com') return received(url, rss(name, pages), 'application/xml');
      const page = pages.find(page => page.url === url);
      assert.ok(page, `Unexpected external HTTP request: ${url}`);
      return received(url, page.html);
    },
  };
}

function authorityRow(id: number, name: string, body: string) {
  return { id, title: `Ответ управления: ЖК «${name}»`, body, projects: 'vko-gask',
    created_date: '2022-04-14T05:00:00.000+00:00', slug: 'otvet-na-obraschenie', mass_media_catalog: { items: [] } };
}

function authorityTransport(name: string, passage: string, reverse = false) {
  const base = 85_000 + Number.parseInt(createHash('sha256').update(name).digest('hex').slice(0, 6), 16) % 900_000;
  const official = authorityRow(base, name, `<p>Управление государственного архитектурно-строительного контроля информирует о рассмотрении обращения.</p><p>${escape(passage)}</p>`);
  const wrongCity = authorityRow(base + 1, name, `<p>Управление информирует: ЖК «${name}» находится в Алматы.</p><p>Дольщики этого ЖК подали коллективное обращение о возврате денег за квартиры.</p>`);
  const wrongName = authorityRow(base + 2, 'Другой Двор', '<p>Управление информирует: ЖК «Другой Двор» находится в Усть-Каменогорске.</p><p>Дольщики этого ЖК подали коллективное обращение о возврате денег за квартиры.</p>');
  const rows = reverse ? [official, wrongName, wrongCity] : [wrongCity, official, wrongName];
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  return {
    requests, originalUrl: `${authority}/memleket/entities/vko-gask/press/news/details/${official.id}?lang=ru`,
    async request(url: string, options?: HttpRequestOptions): Promise<HttpResult> {
      requests.push({ url, options });
      if (url === `${authority}/api/v1/public/_/c/k6`) return received(url, '', 'application/octet-stream', 204, { 'set-cookie': '_gk6=synthetic-public-session; Path=/; HttpOnly' });
      const parsed = new URL(url);
      assert.equal(parsed.origin, authority);
      assert.equal(parsed.pathname, '/api/v1/public/content-manager/news');
      assert.equal(parsed.searchParams.get('projects'), 'vko-gask');
      assert.equal(options?.headers?.cookie, '_gk6=synthetic-public-session');
      return received(url, JSON.stringify(parsed.searchParams.get('page') === '1' ? rows : []), 'application/json');
    },
  };
}

function r4(context: AnalysisContext): VerifiedRiskFact | undefined {
  return context.riskFacts.find(fact => fact.factor === 'R4' && fact.state === 'confirmed');
}

interface NegativeArticleCase {
  title: string;
  name: string;
  slug: string;
  passage(name: string): string;
  articleName?: string;
  city?: string;
  comments?: (name: string) => string;
  ownCorrespondent?: boolean;
  author?: boolean;
  quotations?: boolean;
  identityRejected?: boolean;
  oversized?: boolean;
}

const negativeCases: readonly NegativeArticleCase[] = [
  {
    title: 'a same-name appeal from another city is rejected after fetching the original',
    name: 'Городская Граница', slug: 'different-city', city: 'Алматы',
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`,
    identityRejected: true,
  },
  {
    title: 'a different project in the right city cannot borrow the requested project identity from RSS',
    name: 'Именная Граница', articleName: 'Чужой Квартал', slug: 'different-project',
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`,
    identityRejected: true,
  },
  {
    title: 'an appeal posted only in reader comments is not article evidence',
    name: 'Граница Комментариев', slug: 'comments-only',
    passage: (name: string) => `Редакция изучила историю ЖК «${name}», но не располагает документами о поданном обращении покупателей.`,
    comments: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств за квартиры.`,
  },
  {
    title: 'a victim count is not the number of signatories of a joint appeal',
    name: 'Граница Подписантов', slug: 'victim-count',
    passage: (name: string) => `В истории ЖК «${name}» журналист насчитал 47 пострадавших покупателей, которые внесли деньги за квартиры. Один покупатель направил индивидуальное заявление о возврате денег.`,
  },
  {
    title: 'a real joint quality-only complaint does not establish a fundraising appeal',
    name: 'Граница Качества', slug: 'quality-only',
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение об устранении протечек и недостатков отделки квартир.`,
  },
  {
    title: 'a proposed future petition has not become a submitted collective appeal',
    name: 'Граница Намерений', slug: 'future-petition',
    passage: (name: string) => `Дольщики ЖК «${name}» планируют направить коллективное обращение о возврате денежных средств покупателей за квартиры.`,
  },
  {
    title: 'a repost without an identified primary origin is not an original collective-appeal source',
    name: 'Граница Перепечатки', slug: 'repost-no-origin', ownCorrespondent: false,
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`,
  },
  {
    title: 'unknown signatory count without literal collective wording cannot be invented from plural buyers',
    name: 'Граница Численности', slug: 'no-collective-wording',
    passage: (name: string) => `Покупатели ЖК «${name}» обсуждали возврат денежных средств за квартиры после встречи с журналистом.`,
  },
  {
    title: 'one explicit signatory contradicts the collective label',
    name: 'Граница Противоречия', slug: 'one-signatory',
    passage: (name: string) => `Коллективное обращение дольщиков ЖК «${name}» о возврате денег за квартиры направлено в управление. Обращение подписал 1 человек.`,
  },
  {
    title: 'an explicit denial of submission is not a confirmed appeal',
    name: 'Граница Отрицания', slug: 'denied-submission',
    passage: (name: string) => `Дольщики ЖК «${name}» не подали коллективное обращение о возврате денежных средств за квартиры.`,
  },
  {
    title: 'a single indivisible appeal over the 600-character public quotation cap stays unscored',
    name: 'Граница Цитирования', slug: 'over-quotation-cap',
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры, ${'приложив сохраненные копии платежных документов и указав обстоятельства их передачи застройщику, '.repeat(8)}потребовав официальный ответ на перечисленные вопросы.`,
    oversized: true,
  },
  {
    title: 'publisher quotation permission cannot be bypassed by a genuine appeal in the private capture',
    name: 'Граница Разрешения', slug: 'quotation-rights-denied', quotations: false,
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`,
  },
  {
    title: 'an unattributed publisher article cannot manufacture a public quotation grant',
    name: 'Граница Атрибуции', slug: 'missing-author', author: false,
    passage: (name: string) => `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`,
  },
];

interface ExternalTransport {
  request(url: string, options?: HttpRequestOptions): Promise<HttpResult>;
}

/** Only DNS answers and wire replies are synthetic: SafeHttpClient still admits every request. */
function wireTransport(agent: MockAgent, native: ExternalTransport, publication: ExternalTransport) {
  for (const origin of [publisher, authority, 'https://news.google.com', 'https://api.homeportal.kz']) {
    agent.get(origin).intercept({ method: /^(GET|POST)$/, path: /.*/ }).reply(async outgoing => {
      assert.ok(outgoing.method === 'GET' || outgoing.method === 'POST');
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(outgoing.headers ?? {})) if (typeof value === 'string') headers[key.toLowerCase()] = value;
      const body = typeof outgoing.body === 'string' ? outgoing.body : undefined;
      const options: HttpRequestOptions = { method: outgoing.method, headers, ...(body === undefined ? {} : { body }),
        ...(body && headers['content-type']?.includes('application/json') ? { json: JSON.parse(body) } : {}) };
      const result = await (origin === 'https://api.homeportal.kz' ? native : publication).request(`${origin}${outgoing.path}`, options);
      assert.ok(result.document);
      return { statusCode: result.document.status, data: Buffer.from(result.document.body),
        responseOptions: { headers: { 'content-type': result.document.contentType, ...result.document.headers } } };
    }).persist();
  }
}

function nativeTransport(name: string, completed = false, reverse = false, duplicateCityId: number | null = 1) {
  const id = 10_000 + Number.parseInt(createHash('sha256').update(name).digest('hex').slice(0, 6), 16) % 900_000;
  const address = `г. Усть-Каменогорск, ул. Архивная, д. ${id}`;
  const rows = [
    { id: id + 2, name: 'Другой Каталог', address: 'г. Усть-Каменогорск, ул. Чужая, д. 1' },
    { id, name, address },
    { id: id + 1, name, address: 'г. Алматы, ул. Чужая, д. 2' },
  ];
  if (reverse) rows.reverse();
  const originals = new Map<string, string>();
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  return {
    address, originals, requests,
    async request(url: string, options?: HttpRequestOptions): Promise<HttpResult> {
      requests.push({ url, options });
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v1/getobjects') {
        assert.deepEqual(options?.json, { city_id: 73, search: name, is_paginate: 1 });
        assert.equal(options.method, 'POST');
        return received(url, JSON.stringify({ success: true, data: { objects: { data: rows, current_page: 1, last_page: 1 } } }), 'application/json');
      }
      if (/\/reports\/files$/u.test(parsed.pathname)) return received(url, '{"data":[]}', 'application/json');
      const row = rows.find(row => parsed.pathname === `/api/v1/objects-detail/${row.id}`);
      assert.ok(row, `Unexpected native detail request: ${url}`);
      const body = JSON.stringify({ success: true, data: { basicData: {
        name: row.name, address: row.address, city: { id: row.id === id ? 73 : duplicateCityId, name: row.id === id ? 'Усть-Каменогорск' : 'Алматы' },
        ...(completed && row.id === id ? { act_number: 'Акт 37/К', act_date: '12.04.2022' } : {}),
      }, objectData: { no_of_houses: '1' }, apartmentData: [], companyData: {} } });
      originals.set(url, body);
      return received(url, body, 'application/json');
    },
  };
}

interface DiscoveredResearch {
  requestId: string;
  project: Project;
  materials: Material[];
  captures: SourceVersion[];
}

/** No addresses, URLs, identifiers, findings, risk facts or evidence links enter this request. */
async function discover(f: RiskE2eFixture, name: string, sourceId: 'google-news' | 'gov-publications', quotations = true): Promise<DiscoveredResearch> {
  await f.mutateState(state => {
    for (const source of state.sources) {
      source.discoveryEnabled = source.id === 'homeportal-search' || source.id === sourceId;
      if (source.id === 'google-news') source.config.publicQuotations = quotations;
      if (source.id === 'gov-publications') Object.assign(source.config, { projectSlugs: ['vko-gask'], pageSize: 10, maxPagesPerRun: 1 });
    }
  }, { scope: { sourceIds: ['homeportal-search', 'google-news', 'gov-publications'] } });
  const accepted = await f.createResearchRequest({ id: 'collective-appeal-e2e-admin', role: 'admin' }, { name, cityId: 'oskemen' });
  const pending = await f.readResearchRequest(accepted.id);
  assert.ok(pending?.projectId);
  const initial = await f.getProject(pending.projectId);
  assert.ok(initial);
  assert.equal(initial.stage, 'unknown');
  assert.equal(initial.identityStatus, 'needs_review');
  assert.equal(initial.address, '');
  assert.equal(initial.risk, null);
  assert.deepEqual(initial.sourceUrls, []);
  assert.deepEqual(initial.materialIds, []);
  assert.deepEqual(initial.parts, []);
  await f.runCollectionJob(accepted.id);
  for (const selected of ['homeportal-search', sourceId]) {
    const jobs = await f.getPool().query<{ payload: DurableJob }>(
      "SELECT payload FROM jobs WHERE dataset='production' AND source_id=$1 AND payload->'payload'->>'operation'='research-source' AND payload->'payload'->>'researchRequestId'=$2",
      [selected, accepted.id],
    );
    assert.equal(jobs.rows.length, 1);
    await f.runCollectionJob(jobs.rows[0]!.payload.id);
  }
  const state = await f.readState({ subjects: [{ type: 'project', id: pending.projectId }], expandSubjects: true });
  const project = state.projects.find(project => project.id === pending.projectId);
  assert.ok(project);
  assert.equal(project.identityStatus, 'confirmed');
  const materials = state.materials.filter(material => material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id));
  assert.equal(materials.filter(material => material.sourceId === 'homeportal-search').length, 1,
    'The matching native body must confirm identity, not either listing decoy.');
  assert.ok(materials.every(material => material.versions.some(version => version.significantHash === material.metadata.identityContentHash)));
  assert.equal(state.riskFacts.some(row => row.fact.factor === 'R4'), false, 'No verified appeal is seeded or supplied by the collector');
  return { requestId: accepted.id, project, materials, captures: state.sourceVersions };
}

function neutralRunner(before?: (prepared: PreparedAnalysis) => Promise<void>): AnalysisRunner {
  return {
    id: 'recorded-collective-appeal-transport', version: '1',
    async run(_request, prepared) {
      await before?.(prepared);
      return recordedResult(prepared, 'neutral-collective-appeal-narrative');
    },
  };
}

async function nextAnalysisJob(f: RiskE2eFixture, requestId: string): Promise<DurableJob> {
  const job = (await f.getPool().query<{ payload: DurableJob }>(`
    SELECT j.payload FROM jobs j WHERE j.dataset='production' AND j.kind='analysis' AND j.status='queued'
      AND j.payload->'payload'->>'researchRequestId'=$1 AND NOT j.cancel_requested
      AND NOT EXISTS (SELECT 1 FROM unnest(j.dependencies) d(id) LEFT JOIN jobs dependency ON dependency.id=d.id
        WHERE dependency.status IS DISTINCT FROM 'completed')
    ORDER BY (j.subject_type='material') DESC,j.created_at,j.id LIMIT 1`, [requestId])).rows[0]?.payload;
  assert.ok(job?.subject, 'The real coordinator supplies dependency-ready analysis, not a test-created job');
  return job;
}

async function materialPrerequisites(f: RiskE2eFixture, discovered: DiscoveredResearch, runner: AnalysisRunner): Promise<DurableJob> {
  while (true) {
    await f.reconcileResearchRequest(discovered.requestId);
    const job = await nextAnalysisJob(f, discovered.requestId);
    assert.ok(job.subject);
    if (job.subject.type === 'project') {
      assert.equal(job.subject.id, discovered.project.id);
      return job;
    }
    assert.equal(job.subject.type, 'material');
    await f.publish(job.subject, runner, job.inputVersionIds, job.id);
  }
}

async function publishResearch(f: RiskE2eFixture, discovered: DiscoveredResearch, runner: AnalysisRunner, score: number): Promise<RiskE2ePublication> {
  let job = await materialPrerequisites(f, discovered, runner);
  let published: RiskE2ePublication | undefined;
  while (true) {
    assert.ok(job.subject);
    const result = await f.publish(job.subject, runner, job.inputVersionIds, job.id);
    if (job.subject.type === 'project') published = result;
    await f.reconcileResearchRequest(discovered.requestId);
    const snapshot = await f.research.loadResearchSnapshot(discovered.requestId);
    assert.ok(snapshot);
    if (snapshot.progress.finishedAt) {
      assert.ok(published);
      assert.equal(snapshot.progress.reportId, published.report.id);
      break;
    }
    job = await nextAnalysisJob(f, discovered.requestId);
  }
  assert.ok(published);
  const readback = await f.getProject(discovered.project.id);
  const report = await f.getReport(published.report.id);
  assert.ok(readback?.risk && report?.body.riskAssessment);
  assert.equal(readback.score, score);
  assert.equal(readback.risk.score, score);
  assert.equal(report.body.riskAssessment.score, score);
  assert.equal(readback.report.report?.id, report.id);
  assert.deepEqual(readback.risk.factors, report.body.riskAssessment.factors);
  assert.equal(report.authoredFixture, false);
  assert.ok(!published.body.findings.some(finding => /R[1-6]|риск|коллективн/u.test(`${finding.title} ${finding.explanation}`)),
    'The model transport describes only a saved source fragment; it does not supply the expected risk code or conclusion');
  const detail = await f.readResearchRequest(discovered.requestId);
  assert.ok(detail?.reportUrl?.includes(report.id), 'The ordinary research service points at the actually published aggregate');
  const atomic = (await f.getPool().query<{ status: string; job_status: string; score: number; report_id: string; signal_report_id: string }>(
    `SELECT a.status,j.status AS job_status,k.score,p.report_id,v.report_version_id AS signal_report_id
     FROM analysis_runs a JOIN jobs j ON j.id=a.job_id JOIN report_versions r ON r.id=a.report_id
     JOIN risk_assessments k ON k.report_id=r.id JOIN published_reports p ON p.report_id=r.id
     JOIN signal_versions v ON v.report_version_id=r.id WHERE a.id=$1`, [published.runId],
  )).rows;
  assert.equal(atomic.length, 1);
  assert.deepEqual(atomic[0], { status: 'published', job_status: 'completed', score, report_id: report.id, signal_report_id: report.id });
  return published;
}

function assertSavedAppeal(fact: VerifiedRiskFact, prepared: PreparedAnalysis, material: Material, original: MaterialVersion, quote: string) {
  assert.equal(fact.factor, 'R4');
  assert.equal(fact.verifiedBy, 'deterministic');
  assert.equal(fact.criterion, 'verified_collective_appeal');
  assert.equal(fact.details?.verificationMethod, 'literal_collective_fundraising_appeal_v1');
  assert.ok(fact.evidence.some(citation => citation.quote === quote));
  for (const citation of fact.evidence) {
    const version = material.versions.find(version => version.fragments.some(fragment => fragment.id === citation.evidenceId));
    const fragment = version?.fragments.find(fragment => fragment.id === citation.evidenceId);
    assert.ok(version && fragment);
    assert.equal(fragment.public, true);
    assert.equal(citation.sourceVersionId, original.sourceVersionId);
    assert.equal(fragment.sourceVersionId, original.sourceVersionId);
    assert.equal(fragment.extractionVersion, version.extractionVersion);
    assert.equal(fragment.text.slice(citation.start, citation.end), citation.quote);
    assert.ok(prepared.context.evidence.some(selected => selected.id === fragment.id));
  }
  assert.match(quote, /(?:коллективн|совместн)/u);
  assert.match(quote, /(?:денег|денежных средств|денежные средства)/u);
}

test('R4 discovered collective fundraising appeals cross the real public quotation and atomic report path', { skip: !integration, timeout: 600_000 }, async t => {
  await withRiskE2e('appeal', ['homeportal-search', 'google-news', 'gov-publications'], async f => {
    await t.test('an own-correspondent original admits an exact late appeal before scoring, without inventing signatories', async sub => {
      const name = 'Совместный Исток';
      const quote = `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`;
      const page = article(name, 'own-correspondent-original', quote);
      const native = nativeTransport(name);
      const transport = newsTransport(name, page, 2);
      const { agent, lookups } = mockPublicHttp(sub);
      wireTransport(agent, native, transport);
      const discovered = await discover(f, name, 'google-news');
      const material = discovered.materials.find(material => material.url === page.url);
      assert.ok(material);
      const original = material.versions.find(version => version.id === material.currentVersionId);
      assert.ok(original);
      const capture = discovered.captures.find(capture => capture.id === original.sourceVersionId);
      assert.ok(capture?.storageKey);
      assert.equal(Buffer.from(await f.storage.get(capture.storageKey)).toString('utf8'), page.html);
      assert.equal(capture.rawHash, createHash('sha256').update(page.html).digest('hex'));
      const captureRow = (await f.getPool().query('SELECT * FROM source_versions WHERE id=$1', [capture.id])).rows;
      const originalSnapshot = structuredClone(original);
      const before = await f.analysisRepository.readAnalysisContext({ type: 'project', id: discovered.project.id });
      const reading = before.readingContexts.find(reading => reading.materialId === material.id);
      assert.ok(reading?.quotationPolicy);
      assert.ok(reading.text.includes(quote));
      assert.equal(reading.quotationPolicy.maxCharacters, 600);
      assert.equal(r4(before), undefined, 'A privately readable appeal is not yet verified public risk evidence');
      assert.ok(!before.evidence.some(fragment => fragment.text.includes(quote)));
      assert.ok(before.riskQuotationSelections?.some(selection => selection.quote === quote));
      let admittedBeforeModel = false;
      const runner = neutralRunner(async prepared => {
        if (admittedBeforeModel || !prepared.context.materials.some(selected => selected.id === material.id)) return;
        const fact = r4(prepared.context);
        assert.ok(fact, 'The pipeline must first admit a real public quote, then prepare narrative/scoring');
        const saved = await f.readState({ materialIds: [material.id] });
        const savedMaterial = saved.materials.find(saved => saved.id === material.id);
        assert.ok(savedMaterial?.versions.some(version => version.fragments.some(fragment => fragment.origin === 'article_quotation' && fragment.public && fragment.text === quote)));
        const project = await f.getProject(discovered.project.id);
        assert.ok(project);
        assert.equal(project.score, null, 'Quotation admission precedes any atomic project risk publication');
        assert.equal(project.report.report, null);
        admittedBeforeModel = true;
      });
      const published = await publishResearch(f, discovered, runner, 15);
      assert.ok(admittedBeforeModel);
      const state = await f.readState({ materialIds: [material.id] });
      const saved = state.materials.find(saved => saved.id === material.id);
      assert.ok(saved);
      assert.equal(saved.currentVersionId, original.id);
      assert.deepEqual(saved.versions.find(version => version.id === original.id), originalSnapshot);
      const selected = saved.versions.find(version => version.metadata?.publicQuotation);
      assert.ok(selected?.publicStorageKey);
      assert.equal(selected.text, quote);
      assert.ok(selected.text.length <= 600);
      assert.equal(selected.storageKey, null);
      assert.equal(selected.sourceVersionId, original.sourceVersionId);
      assert.equal(selected.rawHash, original.rawHash);
      assert.equal(selected.significantHash, original.significantHash);
      const binding = selected.metadata?.publicQuotation;
      assert.ok(binding && typeof binding === 'object' && 'materialVersionId' in binding && 'sourceVersionId' in binding && 'contentHash' in binding && 'extractionVersion' in binding);
      assert.equal(binding.materialVersionId, original.id);
      assert.equal(binding.sourceVersionId, original.sourceVersionId);
      assert.equal(binding.contentHash, reading.contentHash);
      assert.equal(binding.extractionVersion, reading.extractionVersion);
      const fact = r4(published.prepared.context);
      assert.ok(fact);
      assertSavedAppeal(fact, published.prepared, saved, original, quote);
      assert.equal(fact.details?.originKind, 'firsthand_publication');
      assert.equal(fact.details?.minimumParticipantCount, 2);
      assert.equal(fact.details?.participantCountBasis, 'explicit_collective_appeal');
      assert.equal(Object.hasOwn(fact.details!, 'participantCount'), false);
      assert.deepEqual(fact.scope, { projectId: discovered.project.id, partIds: [], companyBins: [] });
      assert.ok(selected.fragments.every(fragment => fragment.attribution?.sourceUrl === page.url && fragment.attribution.authors.includes(author)));
      assert.deepEqual((await f.getPool().query('SELECT * FROM source_versions WHERE id=$1', [capture.id])).rows, captureRow);
      assert.equal(Buffer.from(await f.storage.get(capture.storageKey)).toString('utf8'), page.html);
      const file = await f.service.getPublicMaterialFile(material.id, selected.id);
      assert.ok(file);
      assert.equal(Buffer.from(file.bytes).toString('utf8'), quote);
      const publicMaterial = await f.getMaterial(material.id);
      assert.ok(publicMaterial);
      assert.doesNotMatch(JSON.stringify(publicMaterial), /Архивная часть 20|private-person|990101123456|private\//u);
      const project = await f.getProject(discovered.project.id);
      const scored = project?.risk?.factors.find(factor => factor.code === 'R4');
      assert.equal(scored?.weight, 15);
      assert.deepEqual(scored?.evidenceIds, fact.evidence.map(citation => citation.evidenceId));
      assert.ok(transport.decoys.every(decoy => transport.requests.some(request => request.url === decoy.url)));
      assert.equal(discovered.materials.filter(material => material.sourceId === 'google-news').length, 1);
      assert.ok(lookups.includes('news.google.com') && lookups.includes('appeal-reporter.example.com'));
    });

    await t.test('a native official response establishes a submitted joint fundraising petition and exact signatory count', async sub => {
      const name = 'Официальный Голос';
      const native = nativeTransport(name, false, true);
      const quote = `Дольщики ЖК «${name}» в городе Усть-Каменогорск направили совместное обращение о возврате денег за квартиры.`;
      const transport = authorityTransport(name, `${quote} Обращение подписали 14 человек. Адрес объекта: ${native.address}.`, true);
      const { agent, lookups } = mockPublicHttp(sub);
      wireTransport(agent, native, transport);
      const discovered = await discover(f, name, 'gov-publications');
      const material = discovered.materials.find(material => material.url === transport.originalUrl);
      assert.ok(material);
      const original = material.versions.find(version => version.id === material.currentVersionId);
      assert.ok(original);
      assert.equal(material.rights, 'public', 'Only the adapter-established official informational-text grant is admitted');
      assert.equal(original.metadata?.publicTextOnly, true);
      const capture = discovered.captures.find(capture => capture.id === original.sourceVersionId);
      assert.ok(capture?.storageKey);
      const raw = await f.storage.get(capture.storageKey);
      assert.ok(Buffer.from(raw).toString('utf8').includes(quote));
      assert.equal(createHash('sha256').update(raw).digest('hex'), original.rawHash);
      const captureRow = (await f.getPool().query('SELECT * FROM source_versions WHERE id=$1', [capture.id])).rows;
      const published = await publishResearch(f, discovered, neutralRunner(), 15);
      const fact = r4(published.prepared.context);
      assert.ok(fact);
      assertSavedAppeal(fact, published.prepared, material, original, quote);
      assert.equal(fact.details?.originKind, 'authority_record');
      assert.equal(fact.details?.participantCount, 14);
      assert.equal(fact.details?.participantCountBasis, 'explicit_appeal_signatories');
      assert.ok(fact.evidence.some(citation => citation.quote === 'Обращение подписали 14 человек.'));
      assert.equal(original.sourceVersionId, fact.evidence[0]?.sourceVersionId);
      assert.deepEqual((await f.getPool().query('SELECT * FROM source_versions WHERE id=$1', [capture.id])).rows, captureRow);
      assert.equal(discovered.materials.filter(material => material.sourceId === 'gov-publications').length, 1);
      assert.ok(transport.requests.some(request => request.url.includes('/content-manager/news')));
      assert.ok(lookups.includes('www.gov.kz'));
      assert.doesNotMatch(JSON.stringify(await f.getMaterial(material.id)), /synthetic-public-session|set-cookie|private\//u);
    });

    await t.test('ordinarily discovered historical completion does not erase a genuine historical fundraising appeal', async sub => {
      const name = 'Архивный Берег';
      const quote = `Дольщики ЖК «${name}» направили коллективное обращение о возврате денежных средств покупателей за квартиры.`;
      const page = article(name, 'historical-completed-project', quote, { publishedAt: '2021-09-12T10:00:00+05:00' });
      const native = nativeTransport(name, true, true);
      const transport = newsTransport(name, page, 0);
      const { agent } = mockPublicHttp(sub);
      wireTransport(agent, native, transport);
      const discovered = await discover(f, name, 'google-news');
      assert.equal(discovered.project.stage, 'commissioned', 'The authoritative whole-card act, never a test mutation, supplies the completed stage');
      const official = discovered.materials.find(material => material.sourceId === 'homeportal-search');
      const officialVersion = official?.versions.find(version => version.id === official.currentVersionId);
      assert.ok(official && officialVersion);
      assert.ok(officialVersion.text.includes('Акт 37/К') && officialVersion.text.includes('12.04.2022'));
      const nativeCapture = discovered.captures.find(capture => capture.id === officialVersion.sourceVersionId);
      assert.ok(nativeCapture?.storageKey);
      assert.equal(Buffer.from(await f.storage.get(nativeCapture.storageKey)).toString('utf8'),
        native.originals.get(`https://api.homeportal.kz/api/v1/objects-detail/${nativeCapture.externalId}`));
      const published = await publishResearch(f, discovered, neutralRunner(), 15);
      const project = await f.getProject(discovered.project.id);
      assert.ok(project);
      assert.equal(project?.stage, 'commissioned');
      assert.equal(project.risk?.factors.find(factor => factor.code === 'R4')?.state, 'confirmed');
      assert.ok(r4(published.prepared.context)?.evidence.some(citation => citation.quote === quote));
      assert.equal(published.report.body.projectSnapshot?.stage, 'commissioned');
    });

    for (const [index, scenario] of negativeCases.entries()) await t.test(scenario.title, async sub => {
      const rawName = scenario.articleName ?? scenario.name;
      const quote = scenario.passage(rawName);
      const page = article(rawName, scenario.slug, quote, { city: scenario.city, ownCorrespondent: scenario.ownCorrespondent,
        author: scenario.author, comments: scenario.comments?.(rawName) });
      const native = nativeTransport(scenario.name, false, index % 2 === 1);
      const transport = newsTransport(scenario.name, page, index % 3);
      const { agent } = mockPublicHttp(sub);
      wireTransport(agent, native, transport);
      const discovered = await discover(f, scenario.name, 'google-news', scenario.quotations ?? true);
      const context = await f.analysisRepository.readAnalysisContext({ type: 'project', id: discovered.project.id });
      assert.equal(r4(context), undefined);
      if (scenario.identityRejected) assert.equal(discovered.materials.some(material => material.sourceId === 'google-news'), false);
      const material = discovered.materials.find(material => material.url === page.url);
      const reading = context.readingContexts.find(reading => reading.materialId === material?.id);
      if (scenario.comments) {
        assert.ok(reading);
        assert.ok(!reading.text.includes(scenario.comments(rawName)), 'Reader comments must not enter the private article body either');
      }
      if (scenario.oversized) {
        assert.ok(quote.length > 600);
        assert.equal(reading?.quotationPolicy?.maxCharacters, 600);
        assert.equal(context.riskQuotationSelections?.length, 0, 'Do not truncate a too-long claim into an apparently admissible shorter assertion');
      }
      if (scenario.quotations === false || scenario.author === false) {
        assert.ok(material);
        assert.notEqual(material.rights, 'public');
        assert.equal(reading, undefined);
        assert.ok(!context.sourceVersions.some(version => version.materialId === material.id));
      }
      const published = await publishResearch(f, discovered, neutralRunner(), 0);
      assert.equal(r4(published.prepared.context), undefined);
      const project = await f.getProject(discovered.project.id);
      assert.notEqual(project?.risk?.factors.find(factor => factor.code === 'R4')?.state, 'confirmed');
      if (material) {
        const saved = await f.readState({ materialIds: [material.id] });
        assert.ok(saved.materials.every(material => material.versions.every(version => !version.fragments.some(fragment => fragment.origin === 'article_quotation'))));
      }
      assert.ok(transport.requests.some(request => request.url === page.url), 'The original is actually fetched; a negative is not an unexercised fixture');
    });

    await t.test('an external access denial cannot turn a suggestive RSS item into a public appeal', async sub => {
      const name = 'Закрытая Публикация';
      const page = article(name, 'access-denied', `Дольщики ЖК «${name}» направили коллективное обращение о возврате денег за квартиры.`);
      const native = nativeTransport(name);
      const news = newsTransport(name, page);
      const { agent } = mockPublicHttp(sub);
      let deniedFetch = false;
      wireTransport(agent, native, { async request(url, options) {
        if (url === page.url) {
          deniedFetch = true;
          return received(url, '<title>Access denied</title><main>HTTP 403</main>', 'text/html', 403);
        }
        return news.request(url, options);
      } });
      const discovered = await discover(f, name, 'google-news');
      assert.ok(deniedFetch, 'The publisher denial, not just an empty listing, is actually exercised');
      const published = await publishResearch(f, discovered, neutralRunner(), 0);
      assert.equal(r4(published.prepared.context), undefined);
      assert.ok(!published.prepared.context.readingContexts.some(reading => reading.sourceUrl === page.url));
    });

    await t.test('private DNS is still refused by the real SafeHttp client before publisher capture', async sub => {
      const name = 'Сетевая Граница';
      const page = { ...article(name, 'dns-denied', `Дольщики ЖК «${name}» направили коллективное обращение о возврате денег за квартиры.`),
        url: 'https://private-relay.example.com/untrusted-publisher' };
      const native = nativeTransport(name);
      const transport = newsTransport(name, page);
      const { agent, lookups } = mockPublicHttp(sub, { 'private-relay.example.com': '10.0.0.7' });
      wireTransport(agent, native, transport);
      const discovered = await discover(f, name, 'google-news');
      const published = await publishResearch(f, discovered, neutralRunner(), 0);
      assert.equal(r4(published.prepared.context), undefined);
      assert.ok(lookups.includes('private-relay.example.com'));
      assert.ok(!transport.requests.some(request => request.url === page.url), 'No HTTP dispatch occurs after unsafe DNS resolution');
    });

    await t.test('a model transport failure after lawful admission publishes no partial project score, report or signal', async sub => {
      const name = 'Атомарная Граница';
      const quote = `Дольщики ЖК «${name}» направили коллективное обращение о возврате денег за квартиры.`;
      const page = article(name, 'atomic-failure', quote);
      const native = nativeTransport(name);
      const transport = newsTransport(name, page, 2);
      const { agent } = mockPublicHttp(sub);
      wireTransport(agent, native, transport);
      const discovered = await discover(f, name, 'google-news');
      const aggregate = await materialPrerequisites(f, discovered, neutralRunner());
      const before = await f.getProject(discovered.project.id);
      assert.equal(before?.score, null);
      const failing: AnalysisRunner = {
        id: 'recorded-interrupted-model-transport', version: '1',
        async run(_request, prepared) {
          assert.ok(r4(prepared.context)?.evidence.some(citation => citation.quote === quote));
          return { status: 'failed', code: 'synthetic_model_transport_failure', message: 'Recorded external model transport interruption' };
        },
      };
      const result = await f.processAnalysisJob({ jobId: aggregate.id, subject: { type: 'project', id: discovered.project.id },
        sourceVersionIds: aggregate.inputVersionIds, rulesVersion: RULES_VERSION, analysisVersion: ANALYSIS_VERSION },
      { repository: f.analysisRepository, runner: failing, model: 'gpt-6-luna', limits: recoveryLimits });
      assert.equal(result.status, 'failed');
      const project = await f.getProject(discovered.project.id);
      assert.equal(project?.risk, null);
      assert.equal(project?.score, null);
      assert.equal(project?.report.report, null);
      const counts = (await f.getPool().query<{ reports: string; risks: string; publications: string; signals: string }>(
        `SELECT (SELECT count(*) FROM report_versions WHERE subject_type='project' AND subject_id=$1) AS reports,
          (SELECT count(*) FROM risk_assessments WHERE project_id=$1) AS risks,
          (SELECT count(*) FROM published_reports WHERE subject_type='project' AND subject_id=$1) AS publications,
          (SELECT count(*) FROM signals WHERE project_id=$1) AS signals`, [discovered.project.id],
      )).rows[0];
      assert.deepEqual(counts, { reports: '0', risks: '0', publications: '0', signals: '0' });
    });
    await t.test('native city disambiguation never confirms unresolved same-name catalogue candidates', { timeout: 120_000 }, async t => {
      await f.mutateState(state => {
        for (const source of state.sources) source.discoveryEnabled = source.id === 'homeportal-search';
      }, { scope: { sourceIds: ['homeportal-search'] } });
      for (const scenario of [
        { title: 'two exact-name detail cards in the selected city remain unresolved', name: 'Двойной Исток', cityId: 73 },
        { title: 'a detail card without its own city ID prevents confirmation of its matching sibling', name: 'Неполный Исток', cityId: null },
      ]) await t.test(scenario.title, async sub => {
        const native = nativeTransport(scenario.name, false, true, scenario.cityId);
        const { agent } = mockPublicHttp(sub);
        wireTransport(agent, native, { async request() { throw new Error('Only native institutional discovery is enabled'); } });
        const accepted = await f.createResearchRequest({ id: 'collective-appeal-e2e-admin', role: 'admin' }, { name: scenario.name, cityId: 'oskemen' });
        await f.runCollectionJob(accepted.id);
        const child = (await f.getPool().query<{ payload: DurableJob }>(
          "SELECT payload FROM jobs WHERE source_id='homeportal-search' AND payload->'payload'->>'researchRequestId'=$1",
          [accepted.id],
        )).rows.find(row => row.payload.payload.operation === 'research-source')!.payload;
        await f.runCollectionJob(child.id);
        const detail = await f.readResearchRequest(accepted.id);
        assert.ok(detail?.projectId);
        const project = await f.getProject(detail.projectId);
        assert.ok(project);
        assert.equal(project.identityStatus, 'needs_review');
        assert.equal(project.address, '');
        assert.deepEqual(project.sourceUrls, []);
        assert.deepEqual(project.materialIds, []);
        assert.equal(project.risk, null);
        const candidates = (await f.getPool().query<{ payload: Material }>(
          "SELECT payload FROM materials WHERE source_id='homeportal-search' AND payload->'metadata'->>'researchRequestId'=$1", [accepted.id],
        )).rows.map(row => row.payload);
        assert.equal(candidates.length, 2, 'Both exact-name detail originals must be retained for review, not silently ignored');
        assert.ok(candidates.every(material => !material.links.some(link => link.confirmed && link.subject.type === 'project')));
      });
    });
  });
});
