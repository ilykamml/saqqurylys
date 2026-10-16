import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { khcEngineeringAdapter } from "./adapters/khc-engineering.js";
import type { KhcEngineeringPublication } from "./adapters/khc-engineering.js";
import { SafeHttpClient } from "./http.js";
import { mockPublicHttp } from "./test-support/http.js";
import type { ConnectorContext, DiscoveryInput } from "./types.js";

const ORIGIN = "https://khc.kz";
const CATALOG_PATH = "/ru/engineering-otchet/?city=40";
const PROJECT_PATH = "/ru/engineering-otchet/336/?city=40";
const TARGET: DiscoveryInput = { region: { id: "application-region-is-not-city40", externalIds: { "khc-progress": 40 } }, target: { projectId: "project", projectName: "ЖК «Жаным»", projectAliases: ["V-Club"], city: "Усть-Каменогорск" } };
const CATALOG_HTML = '<a class="section-item" href="/ru/engineering-otchet/336/?city=40"><div class="section-item__name"><h4>Жаным</h4></div></a><a class="section-item" href="/ru/engineering-otchet/335/?city=40"><div class="section-item__name">Sparkle Diamond</div></a>';
function section(title: string, reports: readonly [id: number, month: string][]): string {
  return `<div class="engineering-sections__item"><p class="engineering-sections__title">${title}</p><div class="engineering-list">${reports.map(([id, month]) => `<div class="engineering-list__item"><a class="engineering-list__item__link" href="/ru/engineering-otchet/336/${id}/?city=40">Отчет инжиниринговой компании за ${month} года</a></div>`).join("")}</div></div>`;
}
const PROJECT_HTML = `<div class="engineering-sections">${section("ЖК «Жаным» (V-Club)", [[3106, "февраль 2025"]])}${section("ЖК «Жаным» (Блок А) (V-Club)", [[3852, "декабрь 2025"], [3662, "сентябрь 2025"], [3119, "сентябрь 2025"]])}${section("ЖК «Жаным» (Блок Б) (V-Club)", [[3851, "декабрь 2025"]])}</div>`;
const reportPath = (id: number): string => `/ru/engineering-otchet/336/${id}/?city=40`;
const pdfPath = (id: number): string => `/upload/iblock/test/report${id}.pdf`;
const reportHtml = (id: number): string => `<a href="${pdfPath(id)}">Отчет</a><a href="${pdfPath(id)}"><img src="/pdf.svg"></a><a href="/photo.jpg">Фото</a>`;

function transport(t: TestContext) {
  const mock = mockPublicHttp(t);
  const http = new SafeHttpClient();
  const requests: string[] = [];
  const context: ConnectorContext = { http: { request(url, options) { requests.push(url); return http.request(url, { ...options, limits: { ...options?.limits, minIntervalMs: 0 } }); } } };
  return { ...mock, context, requests };
}

test("native traversal preserves unqualified, A and Б publications, original monthly periods and exact capture lineage before any PDF fetch", async t => {
  const { agent, context, requests } = transport(t);
  const source = agent.get(ORIGIN);
  source.intercept({ path: CATALOG_PATH }).reply(200, CATALOG_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }).times(2);
  source.intercept({ path: PROJECT_PATH }).reply(200, PROJECT_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }).times(2);
  for (const id of [3106, 3852, 3851, 3662, 3119]) source.intercept({ path: reportPath(id) }).reply(200, reportHtml(id), { headers: { "content-type": "text/html; charset=utf-8" } });
  const first = await khcEngineeringAdapter.discover({ ...TARGET, limit: 3 }, context);
  assert.equal(first.access.status, "available");
  assert.equal(first.records.length, 3);
  assert.ok(first.nextCursor);
  assert.equal(requests.length, 5, "Only regional catalog, one matched project and three report pages are acquired");
  const publications = first.records.map(record => record.data!.engineeringPublication as KhcEngineeringPublication);
  assert.deepEqual(publications.map(publication => publication.reportId), ["3106", "3852", "3851"]);
  assert.deepEqual(publications.map(publication => publication.period), ["2025-02", "2025-12", "2025-12"]);
  assert.deepEqual(publications.map(publication => publication.sectionTitle), ["ЖК «Жаным» (V-Club)", "ЖК «Жаным» (Блок А) (V-Club)", "ЖК «Жаным» (Блок Б) (V-Club)"]);
  for (const [index, publication] of publications.entries()) {
    assert.equal(publication.cityId, "40");
    assert.equal(publication.chain.catalog.url, ORIGIN + CATALOG_PATH);
    assert.equal(publication.chain.catalog.link.url, ORIGIN + PROJECT_PATH);
    assert.equal(publication.chain.project.link.url, ORIGIN + reportPath(Number(publication.reportId)));
    assert.equal(publication.chain.report.link.url, first.records[index]!.url);
    for (const capture of Object.values(publication.chain)) { assert.match(capture.rawHash, /^[a-f\d]{64}$/u); assert.ok(Number.isFinite(Date.parse(capture.fetchedAt))); assert.ok(capture.link.locator); }
  }
  const older = await khcEngineeringAdapter.discover({ ...TARGET, limit: 3, cursor: first.nextCursor }, context);
  assert.deepEqual(older.records.map(record => (record.data!.engineeringPublication as KhcEngineeringPublication).reportId), ["3662", "3119"]);
  assert.equal(older.nextCursor, undefined);
  assert.notEqual(older.records[0]!.externalId, older.records[1]!.externalId, "Two reports in the same section and month retain their own identities");
  assert.equal(requests.length, 9);

  const firstPdf = first.records[0]!;
  source.intercept({ path: pdfPath(3106) }).reply(200, Buffer.from("%PDF-1.7\nsource-byte-signature-test"), { headers: { "content-type": "application/octet-stream" } });
  const fetched = await khcEngineeringAdapter.fetch(firstPdf, context);
  assert.equal(fetched.access.status, "available");
  assert.equal(fetched.document!.contentType, "application/pdf");
  assert.equal(fetched.record, firstPdf);
  assert.equal((await khcEngineeringAdapter.fetch({ ...firstPdf, url: ORIGIN + pdfPath(9999) }, context)).access.status, "error");
  assert.equal((await khcEngineeringAdapter.fetch({ ...firstPdf, data: undefined }, context)).access.status, "error");
  assert.equal(requests.length, 10, "A direct PDF seed and a modified chain do not reach HTTP");
  agent.assertNoPendingInterceptors();
});

test("VKO requires the external source city40 and a single target, not application IDs, guessed project URLs or catalog-wide enumeration", async () => {
  const requests: string[] = [];
  const context: ConnectorContext = { http: { async request(url) { requests.push(url); throw new Error("configuration errors must not issue HTTP"); } } };
  for (const input of [
    { target: TARGET.target, region: { id: "40" } },
    { externalIds: { "khc-progress": "40" } },
    { externalIds: { "khc-progress": "40x" }, target: TARGET.target },
    { ...TARGET, limit: 0 },
  ]) assert.equal((await khcEngineeringAdapter.discover(input, context)).records.length, 0);
  assert.deepEqual(requests, []);
});

test("a blocked monthly report does not discard a separately acquired native PDF, and ambiguous report PDFs are not guessed", async t => {
  const { agent, context } = transport(t);
  const source = agent.get(ORIGIN);
  source.intercept({ path: CATALOG_PATH }).reply(200, CATALOG_HTML, { headers: { "content-type": "text/html" } });
  source.intercept({ path: PROJECT_PATH }).reply(200, PROJECT_HTML, { headers: { "content-type": "text/html" } });
  source.intercept({ path: reportPath(3106) }).reply(200, reportHtml(3106), { headers: { "content-type": "text/html" } });
  source.intercept({ path: reportPath(3852) }).reply(403, "forbidden", { headers: { "content-type": "text/html" } });
  source.intercept({ path: reportPath(3851) }).reply(200, `${reportHtml(3851)}<a href="${pdfPath(8888)}">Другой PDF</a>`, { headers: { "content-type": "text/html" } });
  const result = await khcEngineeringAdapter.discover({ ...TARGET, limit: 3 }, context);
  assert.equal(result.records.length, 1);
  assert.equal(result.access.status, "forbidden");
  assert.equal(result.records[0]!.url, ORIGIN + pdfPath(3106));
  assert.equal(result.coverage.complete, false);
  agent.assertNoPendingInterceptors();
});

test("HTML masquerading as a PDF is not captured, and outside-host PDF destinations are rejected", async t => {
  const { agent, context } = transport(t);
  const source = agent.get(ORIGIN);
  source.intercept({ path: CATALOG_PATH }).reply(200, CATALOG_HTML, { headers: { "content-type": "text/html" } });
  source.intercept({ path: PROJECT_PATH }).reply(200, PROJECT_HTML, { headers: { "content-type": "text/html" } });
  source.intercept({ path: reportPath(3106) }).reply(200, reportHtml(3106), { headers: { "content-type": "text/html" } });
  const result = await khcEngineeringAdapter.discover({ ...TARGET, limit: 1 }, context);
  source.intercept({ path: pdfPath(3106) }).reply(200, "<html>viewer</html>", { headers: { "content-type": "application/octet-stream" } });
  const fetched = await khcEngineeringAdapter.fetch(result.records[0]!, context);
  assert.equal(fetched.document, undefined);
  await assert.rejects(khcEngineeringAdapter.fetch({ ...result.records[0]!, url: "https://outside.example.test/engineering.pdf" }, context));
  agent.assertNoPendingInterceptors();
});
