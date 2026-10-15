import test from "node:test";
import assert from "node:assert/strict";
import { createPageAdapter } from "./adapters/page.js";
import type { ConnectorContext, HttpClient, SourceTarget } from "./types.js";

const fetchedAt = "2026-10-15T09:00:00Z";
const target: SourceTarget = { projectId: "project-synaq", projectName: "Сынақ", city: "Астана" };

function pageHttp(pages: Record<string, string>, onRequest?: (url: string) => void): HttpClient {
  return { async request(url) {
    onRequest?.(url);
    const html = pages[url];
    if (html === undefined) return { access: { status: "not_found", message: "HTTP 404", checkedAt: fetchedAt } };
    return { access: { status: "available", message: "OK", checkedAt: fetchedAt }, document: { url, requestedUrl: url, fetchedAt, status: 200, headers: {},
      contentType: "text/html", body: new TextEncoder().encode(html) } };
  } };
}

test("developer discovery follows bounded same-domain news/project/PDF links and preserves queued target snapshots", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], seedUrls: ["https://example.com/"], kind: "news" });
  let calls = 0;
  const http = pageHttp({
    "https://example.com/": `<title>Компания</title><main>Наши проекты <a href="/project/synaq">Сынақ</a><a href="/news/update">29.09.2026 Строительная площадка</a><a href="/contract.pdf">Договор</a><a href="https://other.example.com/document.pdf">Не разрешен</a><a href="/login">Войти</a></main>`,
    "https://example.com/news/update": "<title>Сынақ</title><article><h1>ЖК Сынақ</h1><p>Строительство в Астане. Условия рассрочки: 30%.</p></article>",
  }, () => { calls += 1; });
  const context: ConnectorContext = { http };
  const discovered = await adapter.discover({ target, limit: 4 }, context);
  assert.equal(discovered.access.status, "available");
  assert.equal(calls, 1);
  assert.deepEqual(discovered.records.map((record) => record.url), ["https://example.com/", "https://example.com/contract.pdf", "https://example.com/news/update", "https://example.com/project/synaq"]);
  assert.equal(discovered.records[1]!.kind, "document");
  for (const record of discovered.records) assert.deepEqual(record.data?.target, target);
  const snapshot = discovered.records[0]!;
  const retained = await adapter.fetch(snapshot, { http: { async request() { throw new Error("Queued snapshot must not refetch"); } } });
  assert.equal(retained.document, snapshot.document);
  const article = discovered.records.find((record) => record.url.endsWith("/news/update"))!;
  const fetched = await adapter.fetch(article, context);
  const normalized = await adapter.normalize(fetched, context);
  assert.match(normalized.text, /Условия рассрочки: 30%/);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
  const listedDate = normalized.dates.find((date) => date.kind === "listed_date")!;
  assert.equal(listedDate.value, "2026-09-29");
  assert.equal(listedDate.provenance.sourceUrl, "https://example.com/");
  assert.match(listedDate.provenance.quote!, /Строительная площадка/);
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
});

test("developer JavaScript shells require an explicitly scoped permitted browser and normalize its actual capture", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const http = pageHttp({ "https://example.com/": "<title>Компания</title><div id='app'></div><script src='/app.js'></script>" });
  assert.equal((await adapter.discover({ url: "https://example.com/" }, { http })).access.status, "needs_configuration");
  const context: ConnectorContext = { http, settings: { renderJavaScript: true }, permissions: { automatedCollection: true }, browser: {
    securityPolicy: "public-network-only", async capture(input) {
      assert.equal(input.purpose, "official_document");
      assert.equal(input.url, "https://example.com/");
      return { finalUrl: input.url, html: "<title>Компания</title><main>ЖК Сынақ. Рассрочка 20%.</main>", capturedAt: fetchedAt, verifiedFilters: {},
        access: { status: "available", message: "Rendered page", checkedAt: fetchedAt } };
    },
  } };
  const result = await adapter.discover({ url: "https://example.com/", target }, context);
  assert.equal(result.access.status, "available");
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, context), context);
  assert.equal(normalized.text, "ЖК Сынақ. Рассрочка 20%.");
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
  context.permissions!.automatedCollection = false;
  assert.equal((await adapter.discover({ url: "https://example.com/" }, context)).access.status, "permission_required");
});

test("developer embedded structured article text and dates are extracted without executing JavaScript", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const http = pageHttp({ "https://example.com/news/article": `<title>Новость</title><main></main><script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org", "@type": "NewsArticle", headline: "Строительство ЖК Сынақ", articleBody: "На площадке ЖК Сынақ ведутся работы.",
    datePublished: "2026-10-02", dateModified: "2026-10-03",
  })}</script><script>throw new Error('must not execute');</script>` });
  const result = await adapter.discover({ url: "https://example.com/news/article", target }, { http });
  assert.equal(result.access.status, "available");
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, { http }), { http });
  assert.match(normalized.text, /На площадке ЖК Сынақ ведутся работы/);
  assert.equal(normalized.text.includes("must not execute"), false);
  assert.equal(normalized.extractionStatus, "ready");
  assert.equal(normalized.dates.find((date) => date.kind === "published_at")?.value, "2026-10-02");
  assert.equal(normalized.dates.find((date) => date.kind === "source_modified_at")?.value, "2026-10-03");
  assert.ok(normalized.provenance.some((provenance) => provenance.locator.includes("jsonld")));
  assert.equal(normalized.identity?.status, "ambiguous");
});

test("developer progress month headings never consume the preceding carousel count as a day", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const http = pageHttp({ "https://example.com/project/progress": "<main><h1>ЖК Сынақ</h1><div>2</div><h4>май 2026 W Towers 2</h4><div>1</div><h4>март 2026 W Towers 1</h4></main>" });
  const result = await adapter.discover({ url: "https://example.com/project/progress" }, { http });
  const normalized = await adapter.normalize(await adapter.fetch(result.records[0]!, { http }), { http });
  assert.equal(normalized.dates.some((date) => date.precision === "day"), false);
  assert.deepEqual(normalized.dates.map((date) => [date.value, date.precision]), [["2026-05", "month"], ["2026-03", "month"]]);
  assert.deepEqual(normalized.dates.map((date) => date.provenance.quote), ["май 2026", "март 2026"]);
});

test("developer failures and changed source domains are explicit, never successful empty documents", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const blocked: HttpClient = { async request() { return { access: { status: "forbidden", message: "HTTP 403", httpStatus: 403, checkedAt: fetchedAt } }; } };
  assert.equal((await adapter.discover({ url: "https://example.com/" }, { http: blocked })).access.status, "forbidden");
  assert.equal((await adapter.discover({ url: "https://other.example.com/" }, { http: blocked })).access.status, "error");
  const context: ConnectorContext = { settings: { domains: ["other.example.com"] }, http: pageHttp({ "https://other.example.com/": "<main>Фактический материал источника</main>" }) };
  assert.equal((await adapter.discover({ url: "https://other.example.com/" }, context)).access.status, "available");
  assert.equal((await adapter.discover({ url: "https://example.com/" }, context)).access.status, "error");
});

test("a textless developer PDF embed is queued and its real PDF text is normalized", async () => {
  const content = "BT /F1 12 Tf 36 760 Td (Project Synaq. Completion 02.10.2026.) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const http: HttpClient = { async request(url) {
    return { access: { status: "available", message: "OK", checkedAt: fetchedAt }, document: { url, requestedUrl: url, fetchedAt, status: 200, headers: {},
      contentType: url.endsWith("/download/42") ? "application/pdf" : "text/html",
      body: new TextEncoder().encode(url.endsWith("/download/42") ? pdf : "<object type='application/pdf' data='/download/42'></object>") } };
  } };
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const discovery = await adapter.discover({ url: "https://example.com/documents", target }, { http });
  assert.equal(discovery.access.status, "available");
  assert.deepEqual(discovery.records.map((record) => record.url), ["https://example.com/download/42"]);
  assert.equal(discovery.records[0]!.kind, "document");
  assert.deepEqual(discovery.records[0]!.data?.target, target);
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, { http }), { http });
  assert.match(normalized.text, /Project Synaq/);
  assert.equal(normalized.dates.find((date) => date.value === "2026-10-02")?.precision, "day");
});

test("developer factual projection preserves price units and deadlines but excludes prose and personal fields", async () => {
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const context = { http: pageHttp({ "https://example.com/project": "<main>Самый красивый дом. Стоимость м2 - от 695 000 тг. Первоначальный взнос: 30%. Ввод: IV квартал 2027. ИИН 000101300001. Телефон +7 777 111 22 33.</main>" }) };
  const discovery = await adapter.discover({ url: "https://example.com/project" }, context);
  const normalized = await adapter.normalize(await adapter.fetch(discovery.records[0]!, context), context);
  const projection = normalized.metadata.publicProjection;
  assert.ok(projection && typeof projection === "object" && "kind" in projection && "text" in projection);
  assert.equal(projection.kind, "facts");
  const factualText = String(projection.text);
  assert.doesNotMatch(factualText, /Самый красивый|000101300001|777 111|Телефон|ИИН/);
  const factual = JSON.parse(factualText);
  assert.deepEqual(factual.commercial.map((entry: { value: number; unit: string }) => [entry.value, entry.unit]), [[695000, "KZT/m2"], [30, "%"]]);
  assert.ok(factual.dates.some((date: { value: string; kind: string }) => date.value === "2027-Q4" && date.kind === "planned_completion"));
  assert.equal(normalized.metadata.aiUsePermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
});
