import test from "node:test";
import assert from "node:assert/strict";
import { createPageAdapter } from "./adapters/page.js";
import type { ConnectorContext, HttpClient, SourceTarget } from "./types.js";
import { MAX_DOCUMENT_BYTES } from "./documents.js";
import { pdfFixture } from "./test-support/pdf.js";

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
    "https://example.com/news/update": "<title>Сынақ</title><article><h1>ЖК Сынақ в Астане</h1><p>Строительство в Астане. Условия рассрочки: 30%.</p></article>",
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

async function normalizeTargetedPage(html: string, scope: SourceTarget) {
  const url = "https://example.com/news/project-participants";
  const adapter = createPageAdapter({ id: "developer-test", name: "Developer", domains: ["example.com"], kind: "news" });
  const context = { http: pageHttp({ [url]: html }) };
  const found = await adapter.discover({ url, target: scope }, context);
  assert.equal(found.access.status, "available");
  return adapter.normalize(await adapter.fetch(found.records[0]!, context), context);
}

test("generic project pages expose a target-row known-BIN mention without promoting the publisher", async () => {
  const scope: SourceTarget = { projectId: "project-viva", projectName: "Viva Park", city: "Оскемен" };
  const name = "ТОО «Cronus Stroy»";
  const normalized = await normalizeTargetedPage(`<title>Сообщение</title>
    <header>Застройщик ТОО «Publisher Builder», БИН 200140019001.</header>
    <main><p>Оскемен</p><p>${name}, БИН 190740008285, по ЖК «Viva Park» в Оскемене;</p></main>`, scope);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: scope.projectId });
  assert.deepEqual(normalized.participants.map(({ name, bin, role }) => ({ name, bin, role })),
    [{ name, bin: "190740008285", role: "mentioned" }]);
  assert.deepEqual(normalized.metadata.namedParticipants, normalized.participants);
  const participant = normalized.participants[0]!;
  assert.equal(participant.provenance.sourceUrl, normalized.url);
  assert.equal(participant.provenance.quote, name);
  assert.match(participant.provenance.locator, /^html:element:\d+:row:0:text:offset:0-\d+$/u);
  const projection = normalized.metadata.publicProjection as { text: string };
  assert.deepEqual(JSON.parse(projection.text).participants, [{ name, bin: "190740008285", role: "mentioned" }]);
  assert.doesNotMatch(projection.text, /Publisher|200140019001/u);
});

test("generic project matches never expose a company or BIN from a neighboring paragraph", async () => {
  const scope: SourceTarget = { projectId: "project-viva", projectName: "Viva Park", city: "Оскемен" };
  const normalized = await normalizeTargetedPage(`<title>Сообщение</title><main>
    <p>ЖК «Viva Park» в Оскемене.</p>
    <p>Застройщик ТОО «Neighbor Builder», БИН 190740008285, по ЖК «Other Park»;</p></main>`, scope);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: scope.projectId });
  assert.deepEqual(normalized.participants, []);
  assert.deepEqual(normalized.metadata.namedParticipants, []);
  assert.doesNotMatch(String(JSON.stringify(normalized.metadata.publicProjection)), /Neighbor|190740008285/u);
  assert.match(normalized.text, /Neighbor Builder/u, "Source text remains intact; only its target-scoped assertions are filtered");
});

test("generic HTML project list rows preserve only the target's own BIN and never inherit neighboring roles", async () => {
  const scope: SourceTarget = { projectId: "project-viva", projectName: "Viva Park", city: "Оскемен" };
  for (const row of [
    "ТОО Cronus Stroy по ЖК «Viva Park» в Оскемене;",
    "ТОО Cronus Stroy, БИН 200140019001, по ЖК «Viva Park» в Оскемене;",
  ]) {
    const normalized = await normalizeTargetedPage(`<title>Сообщение</title><main><p>Оскемен</p>
      <p>Застройщик ТОО «Neighbor Builder», БИН 190740008285, по ЖК «Other Park»;<br>${row}</p>
      <ul><li>Заказчик ТОО «Another Builder», БИН 210140019001, по ЖК «Foreign Park»;</li></ul>
      <p>Viva Park и ЖК «Foreign Park»: Застройщик ТОО «Ambiguous Builder».</p></main>`, scope);
    assert.equal(normalized.identity?.status, "matched");
    assert.deepEqual(normalized.participants.map(({ name, bin, role }) => ({ name, bin, role })),
      [{ name: "ТОО Cronus Stroy", bin: row.includes("БИН") ? "200140019001" : null, role: "mentioned" }]);
    assert.deepEqual(normalized.metadata.namedParticipants, normalized.participants);
    assert.equal(normalized.participants[0]!.provenance.quote, "ТОО Cronus Stroy");
    assert.match(normalized.participants[0]!.provenance.locator, /:row:1:text:offset:0-16$/u);
    assert.doesNotMatch(JSON.stringify(normalized.participants), /Neighbor|Another|Ambiguous|190740008285|210140019001/u);
  }
});

test("generic target-local named assertions preserve explicitly declared roles and minimal provenance", async () => {
  for (const [label, role] of [
    ["Застройщик", "developer"], ["Генподрядчик", "general_contractor"], ["Заказчик", "customer"], ["Уполномоченная компания", "authorized_company"],
  ]) {
    const name = "ТОО «Supported Builder»";
    const normalized = await normalizeTargetedPage(`<title>Сообщение</title><main>
      <p>ЖК Сынақ в Астане. Оригинальное авторское описание. ${label}: ${name}, БИН 190740008285.</p></main>`, target);
    assert.equal(normalized.identity?.status, "matched");
    assert.deepEqual(normalized.participants.map(({ name, bin, role }) => ({ name, bin, role })), [{ name, bin: "190740008285", role }]);
    assert.deepEqual(normalized.metadata.namedParticipants, normalized.participants);
    assert.equal(normalized.participants[0]!.provenance.sourceUrl, normalized.url);
    assert.equal(normalized.participants[0]!.provenance.quote, `${label}: ${name}`);
    assert.doesNotMatch(JSON.stringify(normalized.participants), /авторское/u);
  }
});

test("generic named assertions do not relax ambiguous or conflicting project identity", async () => {
  for (const location of ["", " в Алматы"]) {
    const normalized = await normalizeTargetedPage(`<title>Сообщение</title><main>
      <p>ЖК Сынақ${location}. Застройщик ТОО «Unbound Builder», БИН 190740008285.</p></main>`, target);
    assert.equal(normalized.identity?.status, location ? "unrelated" : "ambiguous");
    assert.deepEqual(normalized.participants, []);
    assert.deepEqual(normalized.metadata.namedParticipants, []);
  }
});

test("generic company-targeted pages keep company scope without inventing project assertions", async () => {
  const scope: SourceTarget = { companyId: "company-cronus", bins: ["190740008285"] };
  const normalized = await normalizeTargetedPage(`<title>Реестр компаний</title><main>
    <p>Застройщик ТОО «Cronus Stroy», БИН 190740008285.</p>
    <p>Заказчик ТОО «Neighbor Builder», БИН 200140019001.</p></main>`, scope);
  assert.equal(normalized.identity?.status, "matched");
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: scope.companyId });
  assert.deepEqual(normalized.participants.map(({ name, bin, role }) => ({ name, bin, role })),
    [{ name: "ТОО «Cronus Stroy»", bin: "190740008285", role: "mentioned" }]);
  assert.deepEqual(normalized.metadata.namedParticipants, []);
  assert.equal(normalized.participants[0]!.provenance.sourceUrl, normalized.url);
  assert.match(normalized.participants[0]!.provenance.quote!, /БИН 190740008285/u);
  assert.doesNotMatch(JSON.stringify(normalized.metadata.publicProjection), /Neighbor|200140019001/u);
});

test("configured developer pages recognize public Drive attachments without relaxing their exact-domain policy", async () => {
  const share = "https://drive.google.com/file/d/AbCdEfGhIjKlMnOpQrStUvWxYz012345/view?usp=sharing";
  const exported = "https://drive.google.com/uc?export=download&id=AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  const finalUrl = "https://drive.usercontent.google.com/download?id=AbCdEfGhIjKlMnOpQrStUvWxYz012345&export=download";
  const domains = ["example.com", "drive.google.com", "drive.usercontent.google.com"];
  const adapter = createPageAdapter({ id: "developer-drive", name: "Developer", domains, kind: "news" });
  const original = pdfFixture("Corporate portfolio. Past projects, not a construction permit.");
  let downloads = 0;
  const http: HttpClient = { async request(url, options) {
    if (url === "https://example.com/") return { access: { status: "available", message: "Parent page", checkedAt: fetchedAt }, document: {
      url, requestedUrl: url, fetchedAt, status: 200, headers: { "content-type": "text/html" }, contentType: "text/html",
      body: Buffer.from(`<main>Company portfolio<a href="${share}">Portfolio</a></main>`) } };
    assert.equal(url, exported); assert.deepEqual(options?.allowedHosts, domains);
    assert.equal(options?.documentMaxBytes, MAX_DOCUMENT_BYTES); downloads += 1;
    return { access: { status: "available", message: "Real PDF", checkedAt: fetchedAt }, document: {
      url: finalUrl, requestedUrl: url, fetchedAt, status: 200, headers: { "content-type": "application/octet-stream" }, contentType: "application/octet-stream", body: original } };
  } };
  const context = { http };
  const discovered = await adapter.discover({ url: "https://example.com/", target }, context);
  const attachment = discovered.records.find(record => record.url === share)!;
  assert.ok(attachment); assert.equal(attachment.kind, "document"); assert.equal(attachment.document, undefined);
  assert.deepEqual(attachment.data?.target, target);
  const fetched = await adapter.fetch(attachment, context);
  assert.equal(fetched.access.status, "available"); assert.equal(fetched.document?.body, original);
  assert.equal(fetched.document?.contentType, "application/pdf"); assert.equal(fetched.document?.requestedUrl, share);
  const normalized = await adapter.normalize(fetched, context);
  assert.equal(normalized.kind, "document"); assert.match(normalized.text, /Corporate portfolio/);
  assert.equal(normalized.metadata.discoveredOn, "https://example.com/");
  assert.equal(normalized.metadata.linkText, "Portfolio"); assert.equal(normalized.metadata.requestedUrl, share);
  assert.notEqual(normalized.identity?.status, "matched"); assert.equal(normalized.metadata.publicDisplayPermitted, false);
  const restricted = createPageAdapter({ id: "restricted-developer", name: "Developer", domains: ["example.com"], kind: "news" });
  const outside = await restricted.fetch(attachment, context);
  assert.equal(outside.access.status, "error"); assert.equal(outside.document, undefined); assert.equal(downloads, 1);
});

test("Drive viewer HTML is never a configured developer PDF or a reason to open an authenticated browser", async () => {
  const share = "https://drive.google.com/file/d/AbCdEfGhIjKlMnOpQrStUvWxYz012345/view";
  const domains = ["drive.google.com", "drive.usercontent.google.com"];
  const adapter = createPageAdapter({ id: "developer-viewer", name: "Developer", domains, kind: "news" });
  const viewer = { url: share, requestedUrl: share, fetchedAt, status: 200, headers: {}, contentType: "text/html", body: Buffer.from("<title>Sign in</title><main>Preview only</main>") };
  const context: ConnectorContext = { settings: { renderJavaScript: true }, permissions: { automatedCollection: true },
    http: { async request(url) { assert.match(url, /^https:\/\/drive\.google\.com\/uc\?/); return { access: { status: "available", message: "Viewer", checkedAt: fetchedAt }, document: viewer }; } },
    browser: { securityPolicy: "public-network-only", async capture() { throw new Error("A viewer/login/CAPTCHA cannot trigger a browser bypass"); } } };
  const record = { externalId: share, url: share, kind: "document" as const };
  for (const candidate of [record, { ...record, document: viewer }]) {
    const fetched = await adapter.fetch(candidate, context);
    assert.equal(fetched.access.status, "needs_user_action"); assert.equal(fetched.document, undefined);
    await assert.rejects(adapter.normalize(fetched, context), /Cannot normalize source access state/);
  }
});

test("generic pages reject a namesake hotel despite browser-title geography and retain genuine local residential mentions", async () => {
  const scope: SourceTarget = { projectId: "cedar", projectName: "CEDAR CREST", city: "Оскемен" };
  const tourism = '<p>Из аэропорта планируются рейсы в Усть-Каменогорск.</p><p>При эко-отеле «Cedar Crest» в селе Кедровое строят ресторан.</p>';
  const unrelated = await normalizeTargetedPage(`<title>Усть-Каменогорск — CEDAR CREST</title><main>${tourism}</main>`, scope);
  assert.equal(unrelated.identity?.status, "unrelated");
  assert.equal(unrelated.identity?.subject, null);
  const relevant = await normalizeTargetedPage(`<title>Городские проекты</title><main>${tourism}<p>В Усть-Каменогорске проверяют ЖК «CEDAR CREST».</p></main>`, scope);
  assert.deepEqual(relevant.identity?.subject, { type: "project", id: scope.projectId });
  const ambiguous = await normalizeTargetedPage('<title>Портал Оскемена</title><main><p>Оскемен</p><p>ЖК CEDAR CREST начал строительство.</p></main>', scope);
  assert.equal(ambiguous.identity?.status, "ambiguous", "A standalone city elsewhere cannot locate the object");
  assert.equal(ambiguous.identity?.subject, null);
});
