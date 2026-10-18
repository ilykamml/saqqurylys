import test from "node:test";
import assert from "node:assert/strict";
import { govPublicationsAdapter } from "./adapters/gov-publications.js";
import type { ConnectorContext, HttpClient, HttpRequestOptions, HttpResult, SourceTarget } from "./types.js";

const ORIGIN = "https://www.gov.kz";
const NOW = "2026-10-15T09:30:00Z";
const TARGET: SourceTarget = { projectId: "park-line-56", projectName: 'ЖК «PARK LINE»', city: "Усть-Каменогорск", address: "Есенберлина 56",
  companies: [{ id: "mercury", names: ["Mercury Construction"], bins: ["220740026935"] }, { id: "elit", names: ["Elit Stroy group"], bins: ["190740008285"] }] };
const SETTINGS = { projectSlugs: ["vko-gask"], pageSize: 2, maxPagesPerRun: 2 };
const HISTORY = '<p>По результатам мониторинга в декабре прошлого года и январе текущего года привлечены к административной ответственности:</p><p>-ТОО «Elit Stroy Group» по ЖК «Park Line»;</p>';

function response(url: string, body: unknown, contentType = "application/json", status = 200, headers: Record<string, string> = {}): HttpResult {
  return { access: { status: "available", checkedAt: NOW, message: "OK", httpStatus: status }, document: { url, requestedUrl: url,
    body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)), contentType, status, fetchedAt: NOW, headers } };
}

function row(id: number, body: string, extra: Record<string, unknown> = {}) {
  return { id, title: "Долевое строительство", body, created_date: "2025-07-29T13:37:00.000+00:00", projects: "vko-gask", slug: "dolevoe-stroitelstvo", ...extra };
}

function fixture(pages: unknown[][], settings: ConnectorContext["settings"] = SETTINGS) {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const http: HttpClient = { async request(url, options) {
    requests.push({ url, options });
    if (url.endsWith("/_/c/k6")) return response(url, "", "application/octet-stream", 204,
      { "set-cookie": "other-session=do-not-retain; Path=/, _gk6=ephemeral-test-value; Path=/; Max-Age=180; HttpOnly; SameSite=Lax" });
    const page = Number(new URL(url).searchParams.get("page"));
    assert.ok(page >= 1, "API pages are 1-based; page 0 aliases page 1 on the live portal");
    return response(url, pages[page - 1] ?? [], "application/json", 200, { "set-cookie": "response-session=also-private; Path=/" });
  } };
  return { http, requests, context: { http, settings } satisfies ConnectorContext };
}

test("government discovery scans bounded authority pages using cleaned project identity, never a known article ID", async () => {
  const f = fixture([
    [row(70001, "<p>О другом доме в Усть-Каменогорске.</p>"), row(70002, "<p>ЖК Park Line, г. Алматы.</p>")],
    [row(70123, HISTORY), row(70124, "<p>ТОО «Mercury Construction» сообщает об обсуждении.</p>")],
  ]);
  const result = await govPublicationsAdapter.discover({ target: TARGET, limit: 10 }, f.context);
  assert.equal(govPublicationsAdapter.id, "gov-publications");
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records.map(record => record.externalId), ["70123", "70124"]);
  assert.equal(result.records[0]!.url, `${ORIGIN}/memleket/entities/vko-gask/press/news/details/70123?lang=ru`);
  assert.equal(result.records[0]!.kind, "official_notice");
  assert.ok(result.nextCursor, "a full last page must have an explicit continuation, not false completeness");
  const pageRequests = f.requests.filter(request => request.options?.method !== "POST");
  assert.deepEqual(pageRequests.map(request => new URL(request.url).searchParams.get("page")), ["1", "2"]);
  assert.ok(pageRequests.every(request => new URL(request.url).searchParams.get("projects") === "vko-gask"));
  assert.ok(pageRequests.every(request => new URL(request.url).searchParams.get("sort-by") === "created_date:DESC"));
  assert.deepEqual(f.requests.map(request => request.options?.method ?? "GET"), ["POST", "GET", "POST", "GET"], "each page needs a fresh ephemeral public ticket");
  assert.ok(f.requests.every(request => !request.url.includes("1042051")));
  assert.equal(result.coverage.complete, false);
});

test("public session cookie is origin-scoped authentication, never a public header or saved source field", async () => {
  const f = fixture([[row(71001, HISTORY)]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const handshake = f.requests[0]!;
  assert.equal(handshake.url, `${ORIGIN}/api/v1/public/_/c/k6`);
  assert.equal(handshake.options?.method, "POST");
  assert.equal(handshake.options?.authentication, undefined);
  assert.equal(handshake.options?.limits?.maxRedirects, 0);
  const request = f.requests[1]!;
  assert.deepEqual(request.options?.authentication, { origin: ORIGIN, headers: { cookie: "_gk6=ephemeral-test-value" } });
  assert.equal(request.options?.headers?.cookie, undefined);
  assert.deepEqual(request.options?.allowedHosts, ["www.gov.kz"]);
  assert.equal(request.options?.limits?.maxRedirects, 0);
  assert.doesNotMatch(JSON.stringify(result), /ephemeral-test-value|do-not-retain|also-private|set-cookie|_gk6/);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(result.records[0]!, f.context));
  assert.doesNotMatch(JSON.stringify(normalized), /ephemeral-test-value|do-not-retain|also-private|set-cookie|_gk6/);
});

test("captured publication is reused without a session or another network request", async () => {
  const f = fixture([[row(72001, HISTORY)]]);
  const discovered = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const count = f.requests.length;
  const noNetwork: HttpClient = { async request() { assert.fail("captured body must not be downloaded again"); } };
  const fetched = await govPublicationsAdapter.fetch(discovered.records[0]!, { http: noNetwork });
  assert.equal(fetched.access.status, "available");
  assert.equal(f.requests.length, count);
  assert.equal(fetched.document!.body, discovered.records[0]!.document!.body);
  assert.equal(fetched.document!.fetchedAt, NOW);
  assert.equal(fetched.document!.url, discovered.records[0]!.url);
  assert.deepEqual(fetched.document!.headers, {});
});

test("URL-only refresh preserves real article bytes and recovers exact API publication metadata without using fetch time", async () => {
  const id = "72002";
  const url = `${ORIGIN}/org/vko-gask/press/news/details/${id}?lang=ru`;
  const html = `<html><head><title>Долевое строительство</title></head><body><main>${HISTORY}</main></body></html>`;
  const f = fixture([[row(Number(id), HISTORY)]]);
  const http: HttpClient = { async request(requested, options) {
    return requested === url ? response(url, html, "text/html", 200, { "set-cookie": "private-not-retained" }) : f.http.request(requested, options);
  } };
  const fetched = await govPublicationsAdapter.fetch({ externalId: id, url, data: { target: TARGET } }, { ...f.context, http });
  assert.equal(fetched.access.status, "available");
  assert.equal(new TextDecoder().decode(fetched.document!.body), html);
  assert.deepEqual(fetched.document!.headers, {});
  const normalized = await govPublicationsAdapter.normalize(fetched);
  assert.equal(normalized.dates.find(date => date.kind === "published_at")?.value, "2025-07-29T13:37:00.000Z");
  assert.ok(normalized.dates.find(date => date.kind === "published_at")?.provenance.sourceUrl.includes("/api/v1/public/content-manager/news?"));
  assert.ok(normalized.text.includes("привлечены к административной ответственности"));
  assert.doesNotMatch(JSON.stringify(fetched), /private-not-retained|ephemeral-test-value/);
});

test("URL-only refresh never saves a shell or another article when the exact ID query does not match", async () => {
  const url = `${ORIGIN}/org/vko-gask/press/news/details/72003?lang=ru`;
  const f = fixture([[row(72004, HISTORY), row(72005, HISTORY)]], { ...SETTINGS, maxPagesPerRun: 1 });
  const http: HttpClient = { async request(requested, options) {
    return requested === url ? response(url, "<html><body><div id='app'></div></body></html>", "text/html") : f.http.request(requested, options);
  } };
  const fetched = await govPublicationsAdapter.fetch({ externalId: "72003", url }, { ...f.context, http });
  assert.equal(fetched.access.status, "no_coverage");
  assert.equal(fetched.document, undefined);
});

test("historical URL refresh recovers its own cross-posted publication date outside newest discovery pages", async () => {
  const id = "604957";
  const url = `${ORIGIN}/memleket/entities/astana/press/news/details/${id}?lang=ru`;
  const body = '<p>Исторический официальный перечень.</p>';
  const f = fixture([[row(Number(id), body, { projects: "astana;astana-uvp", created_date: "2023-08-18T17:44:39.000+00:00" })]],
    { projectSlugs: ["astana"], pageSize: 1, maxPagesPerRun: 1 });
  const http: HttpClient = { async request(requested, options) {
    if (requested === url) return response(url, "<html><body><div id='app'></div></body></html>", "text/html");
    const query = new URL(requested).searchParams;
    if (options?.method !== "POST" && query.get("id") !== `eq:${id}`) {
      return response(requested, JSON.stringify([row(999001, "<p>Новая публикация другого периода.</p>")]), "application/json");
    }
    return f.http.request(requested, options);
  } };
  const fetched = await govPublicationsAdapter.fetch({ externalId: id, url }, { ...f.context, http });
  assert.equal(fetched.access.status, "available");
  const normalized = await govPublicationsAdapter.normalize(fetched);
  assert.equal(normalized.text, "Исторический официальный перечень.");
  assert.equal(normalized.dates.find(date => date.kind === "published_at")?.value, "2023-08-18T17:44:39.000Z");
});

test("missing publication metadata cannot discard readable original article content", async () => {
  const id = "72006";
  const url = `${ORIGIN}/org/vko-gask/press/news/details/${id}?lang=ru`;
  const html = `<html><body><main>${HISTORY}</main></body></html>`;
  const f = fixture([[]]);
  const http: HttpClient = { async request(requested, options) {
    return requested === url ? response(url, html, "text/html") : f.http.request(requested, options);
  } };
  const fetched = await govPublicationsAdapter.fetch({ externalId: id, url }, { ...f.context, http });
  assert.equal(fetched.access.status, "available");
  assert.equal(new TextDecoder().decode(fetched.document!.body), html);
  const normalized = await govPublicationsAdapter.normalize(fetched);
  assert.ok(normalized.text.includes("привлечены к административной ответственности"));
  assert.equal(normalized.dates.some(date => date.kind === "published_at"), false);
});

test("publication timestamp stays separate from historical events and never becomes a current permit finding", async () => {
  const body = `${HISTORY}<p>Проверка проведена 09.10.2024. События опубликованы 13.02.2025.</p>`;
  const f = fixture([[row(73001, body)]]);
  const discovered = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(discovered.records[0]!));
  assert.deepEqual(normalized.dates.filter(date => date.kind === "published_at").map(date => date.value), ["2025-07-29T13:37:00.000Z"]);
  assert.ok(normalized.dates.some(date => date.value === "2024-10-09" && date.kind === "mentioned_at"));
  assert.ok(normalized.dates.some(date => date.value === "2025-02-13" && date.kind === "mentioned_at"));
  assert.equal(normalized.dates.find(date => date.kind === "published_at")!.provenance.sourceUrl, f.requests[1]!.url);
  assert.match(normalized.dates.find(date => date.kind === "published_at")!.provenance.locator, /created_date$/);
  assert.equal(normalized.dates.find(date => date.kind === "published_at")!.precision, "instant");
  assert.equal(normalized.project, undefined);
  assert.equal(normalized.metadata.status, undefined);
  assert.notEqual(normalized.identity?.status, "matched");
  assert.ok(normalized.warnings.some(warning => warning.includes("актуального разрешения")));
  assert.equal(normalized.text, "По результатам мониторинга в декабре прошлого года и январе текущего года привлечены к административной ответственности:\n\n-ТОО «Elit Stroy Group» по ЖК «Park Line»;\n\nПроверка проведена 09.10.2024. События опубликованы 13.02.2025.");
  assert.ok(normalized.provenance.some(entry => entry.locator.endsWith(".body")));
});

test("same project name and city cannot bind an historical notice to house 56 without that address", async () => {
  const f = fixture([[row(74001, '<p>ЖК «Park Line», г. Усть-Каменогорск. Сообщение о мониторинге.</p>')]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(result.records[0]!));
  assert.equal(normalized.identity?.status, "ambiguous");
  assert.equal(normalized.identity?.subject, null);
  assert.ok(normalized.identity?.reasons.some(reason => reason.includes("точный адрес")));
});

test("exact source house can identify the project but never implies its present permit status", async () => {
  const f = fixture([[row(74002, '<p>ЖК «Park Line», г. Усть-Каменогорск, пр. Есенберлина 56.</p>')]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(result.records[0]!));
  assert.deepEqual(normalized.identity?.subject, { type: "project", id: "park-line-56" });
  assert.equal(normalized.project, undefined);
  assert.equal(normalized.metadata.permitStatus, undefined);
});

test("an explicit object address inherits the sole named project's city only inside its original paragraph", async () => {
  const identity = 'Дольщики ЖК «Park Line» в городе Усть-Каменогорск направили совместное обращение о возврате денег за квартиры. Обращение подписали 14 человек.';
  for (const address of [TARGET.address!, `г. Усть-Каменогорск, ${TARGET.address}`]) {
    const paragraph = `${identity} Адрес объекта: ${address}.`;
    const f = fixture([[row(74003, `<p>Управление информирует о рассмотрении обращения.</p><p>${paragraph}</p>`)]]);
    const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
    assert.equal(found.records.length, 1);
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
    assert.ok(normalized.identity?.status === "matched");
    assert.deepEqual(normalized.identity.subject, { type: "project", id: TARGET.projectId! });
    assert.ok(normalized.text.includes(paragraph), "The captured publisher paragraph is not rewritten to repeat a city");
    const proof = normalized.identity.evidence.find(evidence => evidence.quote?.includes("Адрес объекта:"));
    assert.ok(proof?.quote, "The exact house must have its own source-backed proof");
    if (address === TARGET.address) assert.ok(proof.quote.includes(identity), "Anaphoric proof retains the actual named antecedent and its city");
    const range = /^text:offset:(\d+)-(\d+)$/u.exec(proof.locator);
    assert.ok(range);
    assert.equal(`${normalized.title}\n\n${normalized.text}`.slice(Number(range[1]), Number(range[2])), proof.quote);
  }
});

test("an object-address reference cannot borrow another project's city, paragraph or conflicting address", async () => {
  const identity = 'Дольщики ЖК «Park Line» в городе Усть-Каменогорск направили совместное обращение о возврате денег за квартиры. Обращение подписали 14 человек.';
  const address = `Адрес объекта: ${TARGET.address}.`;
  const cases = [
    { name: "another project in the same paragraph", body: `<p>${identity} Рассмотрено также обращение ЖК «Other Park». ${address}</p>` },
    { name: "another project owns the address paragraph", body: `<p>${identity}</p><p>ЖК «Other Park» направил обращение. ${address}</p>` },
    { name: "the same project in another city", body: `<p>${identity.replace("Усть-Каменогорск", "Алматы")} ${address}</p>` },
    { name: "a competing city in a later sentence", body: `<p>${identity} В Алматы рассматривается это обращение. ${address}</p>` },
    { name: "an unconfigured competing locality", body: `<p>${identity} В селе Кедровое находится объект. ${address}</p>` },
    { name: "an address in a different paragraph", body: `<p>${identity}</p><p>${address}</p>` },
    { name: "a conflicting street/address statement", body: `<p>${identity} Ранее указан адрес: ул. Чужая, 99. ${address}</p>` },
    { name: "a conflicting bare house on the same street", body: `<p>${identity} Ранее указывалась Есенберлина 86. ${address}</p>` },
    { name: "two competing object-address references", body: `<p>${identity} Адрес объекта: Есенберлина 86. ${address}</p>` },
    { name: "a different house suffix", body: `<p>${identity} Адрес объекта: Есенберлина 56а.</p>` },
    { name: "a different compound house number", body: `<p>${identity} Адрес объекта: Есенберлина 56/1.</p>` },
  ];
  for (const scenario of cases) {
    const f = fixture([[row(74004, scenario.body)]]);
    const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
    assert.equal(found.access.status, "available", scenario.name);
    for (const record of found.records) {
      const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(record));
      assert.notEqual(normalized.identity?.status, "matched", scenario.name);
      assert.equal(normalized.identity?.subject, null, scenario.name);
    }
  }
});

test("a different house and an unrelated same-name project are excluded, not given target identifiers", async () => {
  const f = fixture([[row(75001, '<p>ЖК «Park Line», г. Усть-Каменогорск, Есенберлина 86.</p>'),
    row(75002, '<p>ЖК «Park Line», г. Астана, застройщик «Other Developer».</p>')], []]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records.length, 0);
  assert.equal(result.nextCursor, undefined);
  assert.match(result.access.message, /правовой статус объекта не установлен/);
});

test("company BIN matches remain company evidence, even when no project is named", async () => {
  const f = fixture([[row(76001, '<p>ТОО «Mercury Construction», БИН 220740026935.</p>')]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(result.records[0]!));
  assert.deepEqual(normalized.identity?.subject, { type: "company", id: "mercury" });
  assert.equal(normalized.participants[0]!.bin, "220740026935");
  assert.equal(normalized.project, undefined);
});

test("official document links and source images keep original URLs and article provenance", async () => {
  const f = fixture([[row(77001, `${HISTORY}<p><a href="/uploads/2025/7/29/permit.docx">Приказ</a>
    <a href="https://files.gov.kz/uploads/original.pdf">Приложение</a>
    <a href="https://example.com/permit.pdf">Чужой узел</a></p>
    <img src="/uploads/2025/7/29/site.jpg" alt="Строительная площадка">`, { heropic: "/uploads/2025/7/29/official.jpeg" })]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(result.records[0]!));
  const documents = normalized.metadata.documents as { url: string; provenance: { sourceUrl: string } }[];
  assert.deepEqual(documents.map(document => document.url), [`${ORIGIN}/uploads/2025/7/29/permit.docx`, "https://files.gov.kz/uploads/original.pdf"]);
  assert.ok(documents.every(document => document.provenance.sourceUrl === result.records[0]!.url));
  assert.ok(normalized.imageCandidates?.some(image => image.url === `${ORIGIN}/uploads/2025/7/29/site.jpg`));
  assert.ok(normalized.imageCandidates?.some(image => image.url === `${ORIGIN}/uploads/2025/7/29/official.jpeg`));
  assert.equal(f.requests.length, 2, "linked hosts are not requested with the session cookie");
});

test("record limit resumes within an API page without losing candidates", async () => {
  const f = fixture([[row(78001, HISTORY), row(78002, HISTORY)], []]);
  const first = await govPublicationsAdapter.discover({ target: TARGET, limit: 1 }, f.context);
  const second = await govPublicationsAdapter.discover({ target: TARGET, limit: 1, cursor: first.nextCursor }, f.context);
  const third = await govPublicationsAdapter.discover({ target: TARGET, limit: 1, cursor: second.nextCursor }, f.context);
  assert.deepEqual(first.records.map(record => record.externalId), ["78001"]);
  assert.deepEqual(second.records.map(record => record.externalId), ["78002"]);
  assert.equal(third.records.length, 0);
  assert.equal(third.nextCursor, undefined);
  assert.equal(f.requests.filter(request => request.options?.method === "POST").length, 3, "sessions are not persisted between discovery calls");
});

test("bounded scan continues even when a page contains no matches", async () => {
  const f = fixture([[row(79001, "<p>Чужая публикация</p>"), row(79002, "<p>Другой объект</p>")], [row(79003, HISTORY)]], { ...SETTINGS, maxPagesPerRun: 1 });
  const first = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(first.records.length, 0);
  assert.ok(first.nextCursor);
  assert.equal(f.requests.length, 2);
  const second = await govPublicationsAdapter.discover({ target: TARGET, cursor: first.nextCursor }, f.context);
  assert.deepEqual(second.records.map(record => record.externalId), ["79003"]);
  assert.equal(second.nextCursor, undefined);
});

test("short pages advance to the next configured authority, not to the whole portal", async () => {
  const projects: string[] = [];
  const http: HttpClient = { async request(url, options) {
    if (options?.method === "POST") return response(url, "", "application/octet-stream", 204, { "set-cookie": "_gk6=public-session; Path=/" });
    const project = new URL(url).searchParams.get("projects")!;
    projects.push(project);
    return response(url, project === "vko-gask" ? [] : [row(80001, HISTORY, { projects: project })]);
  } };
  const result = await govPublicationsAdapter.discover({ target: TARGET }, { http, settings: { ...SETTINGS, projectSlugs: ["vko-gask", "vko-oskemen"] } });
  assert.deepEqual(projects, ["vko-gask", "vko-oskemen"]);
  assert.equal(result.records.length, 1);
  assert.match(result.records[0]!.url, /entities\/vko-oskemen\//);
  assert.equal(result.nextCursor, undefined);
});

test("Oskemen selects the four relevant public authorities, other cities require explicit configuration", async () => {
  const projects: string[] = [];
  const http: HttpClient = { async request(url, options) {
    if (options?.method === "POST") return response(url, "", "application/octet-stream", 204, { "set-cookie": "_gk6=public-session; Path=/" });
    projects.push(new URL(url).searchParams.get("projects")!);
    return response(url, []);
  } };
  const result = await govPublicationsAdapter.discover({ target: TARGET }, { http });
  assert.equal(result.access.status, "available");
  assert.deepEqual(projects, ["vko-gask", "vko-oskemen", "akimvko", "vko-tabigat"]);
  const other = await govPublicationsAdapter.discover({ target: { projectName: "Park Line", city: "Алматы" } }, { http });
  assert.equal(other.access.status, "needs_configuration");
  assert.equal(projects.length, 4);
});

test("cursor cannot be reused for another target or changed authority scope", async () => {
  const f = fixture([[row(81001, HISTORY), row(81002, HISTORY)]]);
  const first = await govPublicationsAdapter.discover({ target: TARGET, limit: 1 }, f.context);
  const count = f.requests.length;
  const different = await govPublicationsAdapter.discover({ target: { ...TARGET, projectName: "Different Complex" }, cursor: first.nextCursor }, f.context);
  assert.equal(different.access.status, "error");
  assert.equal(f.requests.length, count);
  const changed = await govPublicationsAdapter.discover({ target: TARGET, cursor: first.nextCursor }, { ...f.context, settings: { ...SETTINGS, projectSlugs: ["akimvko"] } });
  assert.equal(changed.access.status, "error");
  assert.equal(f.requests.length, count);
});

test("missing handshake cookie and access denial are surfaced without bypass or public credential storage", async () => {
  for (const mode of ["missing-cookie", "forbidden"] as const) {
    const requests: string[] = [];
    const http: HttpClient = { async request(url) {
      requests.push(url);
      if (mode === "forbidden") return { access: { status: "forbidden", checkedAt: NOW, message: "HTTP 403", httpStatus: 403 } };
      return response(url, "", "application/octet-stream", 204, {});
    } };
    const result = await govPublicationsAdapter.discover({ target: TARGET }, { http, settings: SETTINGS });
    assert.equal(result.access.status, mode === "missing-cookie" ? "needs_user_action" : "forbidden");
    assert.equal(requests.length, 1);
    assert.equal(result.records.length, 0);
    assert.ok(result.nextCursor, "access failure retains a resumable search position");
  }
});

test("a later page failure retains already acquired source records and the failed-page cursor", async () => {
  let calls = 0;
  const http: HttpClient = { async request(url, options) {
    if (options?.method === "POST") return response(url, "", "application/octet-stream", 204, { "set-cookie": "_gk6=public-session; Path=/" });
    calls += 1;
    if (calls === 1) return response(url, [row(82001, HISTORY), row(82002, "<p>Чужой объект.</p>")]);
    return { access: { status: "rate_limited", message: "HTTP 429", checkedAt: NOW, httpStatus: 429 } };
  } };
  const result = await govPublicationsAdapter.discover({ target: TARGET }, { http, settings: SETTINGS });
  assert.equal(result.access.status, "rate_limited");
  assert.deepEqual(result.records.map(record => record.externalId), ["82001"]);
  assert.ok(result.nextCursor);
  const cursor = JSON.parse(Buffer.from(result.nextCursor!, "base64url").toString("utf8")) as { page: number; offset: number };
  assert.equal(cursor.page, 2);
  assert.equal(cursor.offset, 0);
});

test("uncaptured selected article uses the real gov.kz page, follows its org redirect and strips cookies", async () => {
  const url = `${ORIGIN}/memleket/entities/vko-gask/press/news/details/83001?lang=ru`;
  const finalUrl = `${ORIGIN}/org/vko-gask/press/news/details/83001?lang=ru`;
  const http: HttpClient = { async request(requested, options) {
    assert.equal(requested, url);
    assert.equal(options?.authentication, undefined);
    assert.deepEqual(options?.allowedHosts, ["www.gov.kz"]);
    return response(finalUrl, `<html><head><title>Долевое строительство</title></head><body><main>${HISTORY}</main></body></html>`, "text/html", 200,
      { "set-cookie": "private-session=not-retained" });
  } };
  const fetched = await govPublicationsAdapter.fetch({ externalId: "83001", url, data: { target: TARGET,
    publication: { id: "83001", project: "vko-gask", bodyAvailable: false } } }, { http });
  assert.equal(fetched.access.status, "available");
  assert.equal(fetched.document!.url, finalUrl);
  assert.deepEqual(fetched.document!.headers, {});
  const normalized = await govPublicationsAdapter.normalize(fetched);
  assert.equal(normalized.url, url);
  assert.equal(normalized.metadata.finalUrl, finalUrl);
  assert.equal(normalized.dates.some(date => date.kind === "published_at"), false, "fetch time is not a publication date");
  assert.ok(normalized.warnings.some(warning => warning.includes("дату публикации")));
});

test("foreign origins and captured bodies of a different publication are rejected before network access", async () => {
  const noNetwork: HttpClient = { async request() { assert.fail("invalid records must be rejected before network access"); } };
  const foreign = await govPublicationsAdapter.fetch({ externalId: "1", url: "https://evil.example/press/news/details/1" }, { http: noNetwork });
  assert.equal(foreign.access.status, "error");
  const f = fixture([[row(84001, HISTORY)]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const record = result.records[0]!;
  const mismatch = await govPublicationsAdapter.fetch({ ...record, url: record.url.replace("84001", "84002") }, { http: noNetwork });
  assert.equal(mismatch.access.status, "error");
});

test("free-name queries work within configured authorities without requiring a BIN", async () => {
  const f = fixture([[row(85001, '<p>Информация о ЖК «Park Line».</p>')]]);
  const result = await govPublicationsAdapter.discover({ query: 'ЖК «Park Line»' }, f.context);
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records.map(record => record.externalId), ["85001"]);
});

test("legitimate absent or null API body on other publications does not stop target discovery", async () => {
  const f = fixture([
    [row(1078576, "", { title: "Поздравляем с Международным днём пожилых людей!", body: undefined }), row(1060466, "", { title: "Ответственность субъектов в строительстве", body: null })],
    [row(86001, HISTORY)],
  ]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(result.access.status, "available");
  assert.deepEqual(result.records.map(record => record.externalId), ["86001"]);
  assert.ok(result.records[0]!.document);
});

test("target publication without API body is acquired from its original HTML, never captured as empty content", async () => {
  const requests: { url: string; options?: HttpRequestOptions }[] = [];
  const html = `<html><head><title>ЖК Park Line: официальный материал</title></head><body><main>${HISTORY}</main></body></html>`;
  const http: HttpClient = { async request(url, options) {
    requests.push({ url, options });
    if (options?.method === "POST") return response(url, "", "application/octet-stream", 204, { "set-cookie": "_gk6=public-session; Path=/" });
    if (url.includes("/content-manager/news?")) return response(url, [row(87001, "", { title: "ЖК Park Line: официальный материал", body: undefined })]);
    assert.match(url, /\/press\/news\/details\/87001\?lang=ru$/);
    assert.equal(options?.authentication, undefined);
    return response(url, html, "text/html");
  } };
  const context = { http, settings: SETTINGS };
  const result = await govPublicationsAdapter.discover({ target: TARGET }, context);
  assert.equal(result.access.status, "available");
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.document, undefined);
  assert.equal(requests.length, 2);
  const fetched = await govPublicationsAdapter.fetch(result.records[0]!, context);
  assert.equal(fetched.access.status, "available");
  assert.equal(requests.length, 3);
  const normalized = await govPublicationsAdapter.normalize(fetched);
  assert.match(normalized.text, /Elit Stroy Group/);
  assert.ok(normalized.dates.some(date => date.kind === "published_at" && date.value === "2025-07-29T13:37:00.000Z"));
  assert.ok(normalized.warnings.some(warning => warning.includes("заголовок без body")));
  assert.equal(normalized.provenance.some(entry => entry.locator.endsWith(".body")), false, "no provenance to a nonexistent JSON body");
});

test("wrong-type body remains a schema error, not a successful empty result", async () => {
  const f = fixture([[row(88001, "", { title: "ЖК Park Line", body: { unexpected: "not HTML" } })]]);
  const result = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(result.access.status, "error");
  assert.equal(result.records.length, 0);
  assert.ok(result.nextCursor);
});

test("official attachments become bounded document records, deduplicated without inheriting project identity", async () => {
  const f = fixture([[row(89001, `${HISTORY}<p>
    <a href="/uploads/permit.pdf">Разрешение</a><a href="/uploads/permit.pdf">Повторная ссылка</a>
    <a href="https://files.gov.kz/uploads/appendix.txt">Приложение</a>
    <a href="/uploads/not-followed.docx">За пределом бюджета</a>
    <a href="https://other.example/foreign.pdf">Чужой</a><a href="/uploads/photo.jpg">Фото</a>
    <a href="/uploads/program.exe">Не документ</a></p>`)]], { ...SETTINGS, maxAttachmentsPerPublication: 2 });
  const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(found.access.status, "available");
  assert.deepEqual(found.records.map(record => record.kind), ["official_notice", "document", "document"]);
  assert.deepEqual(found.records.slice(1).map(record => record.url), [`${ORIGIN}/uploads/permit.pdf`, "https://files.gov.kz/uploads/appendix.txt"]);
  assert.equal(f.requests.length, 2, "discovery emits real follow-up records rather than downloading all linked files");
  const document = found.records[1]!;
  assert.equal(document.document, undefined);
  assert.ok(document.externalId.startsWith("attachment:"));
  const link = document.data!.attachment as { sourceUrl: string; locator: string; relationship: string };
  assert.equal(link.sourceUrl, found.records[0]!.url);
  assert.match(link.locator, /^html:a:/);
  assert.equal(link.relationship, "linked_document_candidate");
});

test("record limit continues between an article and its linked document without dropping either", async () => {
  const f = fixture([[row(89002, `${HISTORY}<a href="/uploads/permit.pdf">Разрешение</a>`)]]);
  const first = await govPublicationsAdapter.discover({ target: TARGET, limit: 1 }, f.context);
  assert.deepEqual(first.records.map(record => record.kind), ["official_notice"]);
  assert.ok(first.nextCursor);
  const second = await govPublicationsAdapter.discover({ target: TARGET, limit: 1, cursor: first.nextCursor }, f.context);
  assert.deepEqual(second.records.map(record => record.kind), ["document"]);
  assert.equal(second.records[0]!.url, `${ORIGIN}/uploads/permit.pdf`);
  assert.equal(second.nextCursor, undefined);
});

test("a discovered PDF is fetched without cookies and parsed through the ordinary document path", async () => {
  const f = fixture([[row(89003, `${HISTORY}<a href="https://files.gov.kz/uploads/permit.pdf">Документ</a>`)]]);
  const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const stream = "BT /F1 12 Tf 20 100 Td (OTHER PROJECT Astana. Permit KZ25PDD00004205.) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`];
  let pdf = "%PDF-1.7\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const http: HttpClient = { async request(url, options) {
    assert.equal(url, "https://files.gov.kz/uploads/permit.pdf");
    assert.equal(options?.authentication, undefined);
    assert.equal(options?.headers?.cookie, undefined);
    assert.deepEqual(options?.allowedHosts, ["files.gov.kz"]);
    assert.ok(options?.acceptedMediaTypes?.includes("application/pdf"));
    return response(url, pdf, "application/pdf", 200, { "set-cookie": "private-not-retained" });
  } };
  const fetched = await govPublicationsAdapter.fetch(found.records[1]!, { http });
  assert.equal(fetched.access.status, "available");
  assert.deepEqual(fetched.document!.headers, {});
  const normalized = await govPublicationsAdapter.normalize(fetched);
  assert.equal(normalized.kind, "document");
  assert.match(normalized.text, /OTHER PROJECT/);
  assert.equal(normalized.identity?.status, "unrelated", "a link from a matching article does not bind another project's permit");
  assert.equal(normalized.project, undefined);
  assert.equal(normalized.metadata.permitStatus, undefined);
  assert.equal(normalized.metadata.publicFactsPermitted, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.ok(normalized.provenance.some(entry => entry.sourceUrl === found.records[0]!.url && entry.locator.startsWith("html:a:")));
  assert.equal(normalized.dates.some(date => date.kind === "published_at"), false, "article date is not inherited by the attachment");
});

test("invalid official attachment origins are rejected before any credential-bearing or document request", async () => {
  const noNetwork: HttpClient = { async request() { assert.fail("invalid attachment must not be requested"); } };
  for (const url of ["http://files.gov.kz/uploads/permit.pdf", "https://gov.kz.evil.example/permit.pdf", "https://www.gov.kz/uploads/image.jpg"]) {
    const record = { externalId: "attachment:test", kind: "document" as const, url,
      data: { attachment: { sourceUrl: `${ORIGIN}/memleket/entities/vko-gask/press/news/details/89003?lang=ru`, url, locator: "html:a:0" } } };
    const fetched = await govPublicationsAdapter.fetch(record, { http: noNetwork });
    assert.equal(fetched.access.status, "error");
  }
});

test("actual departmental informational notice gets a text-only facts projection, never raw or image permission", async () => {
  const notice = `<p>ГУ «Управление государственного архитектурно-строительного контроля Восточно-Казахстанской области» сообщает о результатах мониторинга.</p>${HISTORY}<img src="/uploads/official.jpg">`;
  const f = fixture([[row(89004, notice, { mass_media_catalog: { items: [], content_type_slug: "spisok_smi_gosorgana" } })]]);
  const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!), { permissions: { publicDisplay: true } });
  assert.equal(normalized.metadata.publicFactsPermitted, true);
  assert.equal(normalized.metadata.rawPublicDisplay, false);
  assert.equal(normalized.metadata.publicDisplayPermitted, false);
  assert.match(String(normalized.metadata.publicFactsBasis), /8\(4\)/);
  const projection = normalized.metadata.publicProjection as { kind: string; text: string; sourceUrl: string; provenance: unknown[] };
  assert.equal(projection.kind, "facts");
  assert.equal(projection.text, normalized.text);
  assert.equal(projection.sourceUrl, normalized.url);
  assert.ok(projection.provenance.length > 0);
  assert.doesNotMatch(projection.text, /<img|official\.jpg|<p>/);
  assert.ok(normalized.imageCandidates?.length, "internal image candidates remain separate from public text-only permission");
});

test("translated departmental notices retain factual access without granting authored or cross-posted articles", async () => {
  const notices = [
    '<p>The local executive body reminds buyers about permits.</p><p>Additionally, we inform you that LLP \"Sample Builder\" (LCD \"Park Line\") was brought to administrative responsibility.</p>',
    '<p>Мемлекеттік сәулет-құрылыс бақылау басқармасы хабарлайды.</p><p>ЖК «Park Line» бойынша әкімшілік жауапкершілік туралы ақпарат.</p>',
  ];
  for (const body of notices) {
    const f = fixture([[row(89006, body)]]);
    const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
    assert.equal(normalized.metadata.publicFactsPermitted, true);
    const projection = normalized.metadata.publicProjection;
    assert.ok(projection && typeof projection === "object" && "text" in projection);
    assert.equal(projection.text, normalized.text);
    assert.equal(normalized.metadata.rawPublicDisplay, false);
    assert.equal(normalized.metadata.publicDisplayPermitted, false);
  }
  for (const extra of [
    { body: `${notices[0]}<p>Author: Independent journalist</p>` },
    { body: notices[0], mass_media_catalog: { items: ["third-party-publication"], content_type_slug: "spisok_smi_gosorgana" } },
    { body: notices[0], projects: "vko-gask;other-authority" },
  ]) {
    const f = fixture([[row(89007, "", extra)]]);
    const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
    assert.equal(normalized.metadata.publicFactsPermitted, false);
    assert.equal(normalized.metadata.publicProjection, undefined);
  }
});

test("authored third-party material or an unestablished notice type never gets blanket facts publication permission", async () => {
  const officialWords = `<p>Управление государственного архитектурно-строительного контроля сообщает о мониторинге.</p>${HISTORY}`;
  for (const extra of [{ body: `${officialWords}<p>Автор: Журналист третьей стороны</p>` },
    { body: officialWords, mass_media_catalog: { items: ["third-party-publication"], content_type_slug: "spisok_smi_gosorgana" } },
    { body: "<p>ЖК Park Line. Прекрасная архитектура города и взгляд автора.</p>" }]) {
    const f = fixture([[row(89005, "", extra)]]);
    const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
    assert.equal(normalized.metadata.publicProjection, undefined);
    assert.equal(normalized.metadata.publicFactsPermitted, false);
    assert.equal(normalized.metadata.rawPublicDisplay, false);
    assert.equal(normalized.metadata.publicDisplayPermitted, false);
  }
});

test("missing or invalid API publication dates cannot promote historical narrative publication events", async () => {
  for (const created_date of [undefined, "invalid-date"]) {
    const f = fixture([[row(89006, `${HISTORY}<p>Опубликовано 13.02.2025.</p>`, { created_date })]]);
    const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
    assert.equal(normalized.dates.some(date => date.kind === "published_at"), false);
    assert.ok(normalized.dates.some(date => date.kind === "mentioned_at" && date.value === "2025-02-13"));
    assert.equal(normalized.warnings.filter(warning => warning.includes("распознанную дату публикации")).length, 1);
  }
});

test("genuine HTML publication metadata and pubdate survive independently of narrative dates", async () => {
  for (const markup of ['<meta property="article:published_time" content="2025-07-29T13:37:00Z">',
    '<time pubdate datetime="2025-07-29">29 июля 2025</time>',
    '<span itemprop="datePublished" content="2025-07-29"></span>']) {
    const url = `${ORIGIN}/org/vko-gask/press/news/details/89007?lang=ru`;
    const http: HttpClient = { async request() { return response(url, `<html><head><title>Долевое строительство</title></head><body>${markup}<main>${HISTORY}<p>Опубликовано 13.02.2025.</p></main></body></html>`, "text/html"); } };
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch({ externalId: "89007", url, data: { target: TARGET } }, { http }));
    assert.ok(normalized.dates.some(date => date.kind === "published_at" && date.value.startsWith("2025-07-29")));
    assert.ok(normalized.dates.some(date => date.kind === "mentioned_at" && date.value === "2025-02-13"));
    assert.equal(normalized.warnings.some(warning => warning.includes("распознанную дату публикации")), false);
  }
});

test("semicolon-delimited cross-posted projects retain the requested authority and all source memberships", async () => {
  const projects = "abay-boroduliha;vko-altai;vko-densaulyk;vko-til;vko-enbek;vko-gask";
  const body = `<p>Управление государственного архитектурно-строительного контроля сообщает о мониторинге.</p>${HISTORY}`;
  const f = fixture([[row(90001, body, { projects })]]);
  const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(found.access.status, "available");
  assert.deepEqual(found.records.map(record => record.externalId), ["90001"]);
  assert.match(found.records[0]!.url, /entities\/vko-gask\/press\/news\/details\/90001/);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
  const publication = normalized.metadata.publication as { project: string; projectSlugs: string[] };
  assert.equal(publication.project, "vko-gask");
  assert.deepEqual(publication.projectSlugs, projects.split(";"));
  assert.equal(normalized.metadata.publicProjection, undefined, "cross-posting does not establish departmental authorship for blanket text reproduction");
});

test("project membership must be an exact slug, not a substring or an assumed API filter", async () => {
  const f = fixture([[row(90002, HISTORY, { projects: "vko-gask-other;akimvko" })]]);
  const found = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(found.access.status, "error");
  assert.equal(found.records.length, 0);
});

test("later malformed rows retain exact progress and resume without replaying already acquired records", async () => {
  const pages: unknown[][] = [[row(90003, HISTORY), row(90004, HISTORY, { body: 42 })], []];
  const f = fixture(pages);
  const failed = await govPublicationsAdapter.discover({ target: TARGET }, f.context);
  assert.equal(failed.access.status, "error");
  assert.deepEqual(failed.records.map(record => record.externalId), ["90003"]);
  assert.ok(failed.nextCursor);
  const cursor = JSON.parse(Buffer.from(failed.nextCursor!, "base64url").toString("utf8")) as { page: number; offset: number; member: number };
  assert.deepEqual({ page: cursor.page, offset: cursor.offset, member: cursor.member }, { page: 1, offset: 1, member: 0 });
  pages[0]![1] = row(90004, HISTORY);
  const resumed = await govPublicationsAdapter.discover({ target: TARGET, cursor: failed.nextCursor }, f.context);
  assert.equal(resumed.access.status, "available");
  assert.deepEqual(resumed.records.map(record => record.externalId), ["90004"]);
  assert.equal(resumed.nextCursor, undefined);
});

test("a matched official project row preserves its own quoted or bare company name without inventing developer status", async () => {
  const target: SourceTarget = { projectId: "project-viva", projectName: "ЖК «Viva Park»", city: "Оскемен" };
  for (const name of ["ТОО «Cronus Stroy»", "ТОО Cronus Stroy"]) {
    const body = `<p>Управление государственного архитектурно-строительного контроля сообщает о результатах мониторинга.</p>
      <p>Застройщик ТОО «Neighbor Builder», БИН 190740008285, по ЖК «Other Park»;</p>
      <p>-${name} по ЖК «Viva Park» в Оскемене;</p>
      <p>ТОО «Another Builder» по ЖК «Cristal»;</p>
      <p>Сведения по ЖК «Tumar Towers Oskemen».</p>
      <footer><p>Viva Park: оператор персональных данных ТОО «Privacy Company».</p></footer>`;
    const f = fixture([[row(92001, body)]]);
    const found = await govPublicationsAdapter.discover({ target }, f.context);
    const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
    assert.equal(normalized.identity?.status, "matched", "The target row establishes its own residential object and locality");
    assert.deepEqual(normalized.identity?.subject, { type: "project", id: target.projectId });
    const named = normalized.metadata.namedParticipants as typeof normalized.participants;
    assert.deepEqual(named.map(({ name, bin, role }) => ({ name, bin, role })), [{ name, bin: null, role: "mentioned" }]);
    assert.deepEqual(normalized.participants, named, "Neighbor BINs cannot bypass target scoping through ordinary ingestion");
    assert.equal(named[0]!.provenance.sourceUrl, normalized.url);
    assert.equal(named[0]!.provenance.quote, name);
    assert.match(named[0]!.provenance.locator, /^html:element:\d+:row:0:text:offset:1-\d+$/u);
    assert.doesNotMatch(JSON.stringify(named), /Neighbor|Another|Privacy|Other Park|Cristal/u);
  }
});

test("named company observations do not grant public prose rights or turn an ambiguous source into a project match", async () => {
  const body = '<p>ЖК «Viva Park» в Оскемене. ТОО «Cronus Stroy».</p><p>Авторское подробное описание.</p>';
  const f = fixture([[row(92002, body, { mass_media_catalog: { items: ["third-party"], content_type_slug: "spisok_smi_gosorgana" } })]]);
  const target: SourceTarget = { projectId: "project-viva", projectName: "Viva Park", city: "Оскемен" };
  const found = await govPublicationsAdapter.discover({ target }, f.context);
  const normalized = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
  assert.equal((normalized.metadata.namedParticipants as typeof normalized.participants)[0]!.provenance.quote, "ТОО «Cronus Stroy»");
  assert.equal(normalized.metadata.publicFactsPermitted, false);
  assert.equal(normalized.metadata.publicProjection, undefined);
  assert.doesNotMatch(JSON.stringify(normalized.metadata.namedParticipants), /Авторское|подробное/u);
  const ambiguous = await govPublicationsAdapter.normalize({
    ...await govPublicationsAdapter.fetch(found.records[0]!),
    record: { ...found.records[0]!, data: { ...found.records[0]!.data, target: { ...target, address: "ул. Сауран 17" } } },
  });
  assert.equal(ambiguous.identity?.status, "ambiguous");
  assert.deepEqual(ambiguous.metadata.namedParticipants, []);
});

test("government publications do not borrow authority geography or another object's city for a namesake hotel", async () => {
  const target: SourceTarget = { projectId: "cedar", projectName: "CEDAR CREST", city: "Оскемен" };
  const tourism = '<p>В Усть-Каменогорске состоялся брифинг о туризме.</p><p>В селе Кедровое строят ресторан при эко-отеле «Cedar Crest».</p>';
  const f = fixture([[row(93001, tourism), row(93002, `${tourism}<p>В Усть-Каменогорске проверили ЖК «Cedar Crest».</p>`)]]);
  const found = await govPublicationsAdapter.discover({ target }, f.context);
  assert.deepEqual(found.records.map(record => record.externalId), ["93002"]);
  const relevant = await govPublicationsAdapter.normalize(await govPublicationsAdapter.fetch(found.records[0]!));
  assert.deepEqual(relevant.identity?.subject, { type: "project", id: target.projectId });
  assert.ok(relevant.text.includes("эко-отеле"), "The original tourism context remains in the source, not silently removed");
  const hotel = await govPublicationsAdapter.normalize({
    ...await govPublicationsAdapter.fetch(found.records[0]!),
    record: { ...found.records[0]!, data: { ...found.records[0]!.data, target } },
    document: { ...found.records[0]!.document!, body: Buffer.from(`<title>Усть-Каменогорск — туризм</title><main>${tourism}</main>`) },
  });
  assert.equal(hotel.identity?.status, "unrelated");
  assert.equal(hotel.identity?.subject, null);
});
